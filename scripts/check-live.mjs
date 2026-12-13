#!/usr/bin/env node
// After a deploy: every sitemap URL answers 200, canonicals point at the live host, noindex is what we chose,
// /test-404-check returns 404 (not soft-404 200), navbar logo link is valid & live, and /api/contact answers 400 on empty POST.
//   node check-live.mjs sites/<slug> https://<host>
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { decode } from "./lib/html.mjs";

export const sitemapUrls = (xml) => [...xml.matchAll(/<loc>([\s\S]*?)<\/loc>/gi)].map((m) => decode(m[1].trim()));

const cancelBody = async (r) => { try { await r?.body?.cancel?.(); } catch {} };

const DEFAULT_TIMEOUT_MS = 10_000;
const HREF_ATTR_RE = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const SKIP_LINK_RE = /\bskip[-_\s]?(?:to[-_\s]?(?:main|content)|link|nav)\b/i;
const LOGO_BRAND_RE = /\b(logo|brand)\b/i;
const HOME_ATTR_RE = /\bhome\b/i;
const VISUAL_LOGO_RE = /<(img|svg)\b/i;
const CONTACT_CTA_RE = /^(?:tel|mailto):/i;

function parseAnchors(htmlChunk, { markNav = false } = {}) {
  const navRanges = markNav
    ? [...htmlChunk.matchAll(/<nav\b[\s\S]*?<\/nav>/gi)].map((m) => [m.index, m.index + m[0].length])
    : [];
  return [...htmlChunk.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)]
    .map((m) => {
      const attrs = m[1];
      const inner = m[2];
      const hrefMatch = attrs.match(HREF_ATTR_RE);
      const href = hrefMatch ? decode((hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "").trim()) : null;
      const nonHrefAttrs = attrs.replace(HREF_ATTR_RE, " ");
      const inNav = navRanges.some(([start, end]) => m.index >= start && m.index < end);
      return { attrs, nonHrefAttrs, inner, href, inNav };
    })
    .filter((a) => !SKIP_LINK_RE.test(`${a.nonHrefAttrs} ${a.inner}`));
}

const isContactCta = (a) => typeof a.href === "string" && CONTACT_CTA_RE.test(a.href);

function selectLogoAnchor(anchors, { allowGenericFallback }) {
  // 1. Explicit logo/brand signal on anchor attrs or inner <img>/<svg> attrs (e.g. alt="Acme Logo", src="/logo.svg").
  const explicit = anchors.find(
    (a) => LOGO_BRAND_RE.test(a.nonHrefAttrs) || (VISUAL_LOGO_RE.test(a.inner) && LOGO_BRAND_RE.test(a.inner)),
  );
  if (explicit) return explicit;
  // 2. Visual <img>/<svg> logo anchor (prefer header chrome outside <nav>, excluding tel:/mailto: CTAs).
  const visual =
    anchors.find((a) => !a.inNav && VISUAL_LOGO_RE.test(a.inner) && !isContactCta(a)) ||
    anchors.find((a) => VISUAL_LOGO_RE.test(a.inner) && !isContactCta(a));
  if (visual) return visual;
  // 3. Explicit home attribute (prefer outside <nav> so nav "Home" links don't shadow header brand links).
  const home =
    anchors.find((a) => !a.inNav && HOME_ATTR_RE.test(a.nonHrefAttrs)) ||
    anchors.find((a) => HOME_ATTR_RE.test(a.nonHrefAttrs));
  if (home) return home;
  if (!allowGenericFallback) return null;
  // 4. Generic fallback inside <header>: prefer non-CTA anchor outside <nav>, then any non-CTA anchor.
  return (
    anchors.find((a) => !a.inNav && !isContactCta(a)) ||
    anchors.find((a) => !isContactCta(a)) ||
    anchors[0] ||
    null
  );
}

export function extractNavbarLogoHref(html) {
  // Strip body/footer chrome so <article><header> and <footer><nav> are never treated as the site navbar.
  const chromeHtml = html
    .replace(/<footer\b[\s\S]*?<\/footer>/gi, "")
    .replace(/<article\b[\s\S]*?<\/article>/gi, "")
    .replace(/<main\b[\s\S]*?<\/main>/gi, "");

  const headers = [...chromeHtml.matchAll(/<header\b[\s\S]*?<\/header>/gi)].map((m) => m[0]);
  const headerAnchors = headers.flatMap((h) => parseAnchors(h, { markNav: true }));
  if (headerAnchors.length) {
    const logo = selectLogoAnchor(headerAnchors, { allowGenericFallback: true });
    return { present: true, href: logo ? logo.href : null };
  }

  // No anchors inside <header> (or no <header>): inspect top-level <nav> outside headers, requiring a logo signal.
  const navs = [...chromeHtml.replace(/<header\b[\s\S]*?<\/header>/gi, "").matchAll(/<nav\b[\s\S]*?<\/nav>/gi)].map((m) => m[0]);
  const navAnchors = navs.flatMap(parseAnchors);
  if (navAnchors.length) {
    const logo = selectLogoAnchor(navAnchors, { allowGenericFallback: false });
    if (logo) return { present: true, href: logo.href };
  }

  return { present: false, href: null };
}

function validateLogoHref(href, baseUrl) {
  if (href === null || href === "" || href.startsWith("#") || /^javascript:/i.test(href)) {
    return { ok: false, error: href === null ? "missing href" : `href="${href}"` };
  }
  let resolved;
  try { resolved = new URL(href, baseUrl); } catch {
    return { ok: false, error: `invalid URL "${href}"` };
  }
  if (!/^https?:$/i.test(resolved.protocol)) {
    return { ok: false, error: `non-HTTP(S) scheme "${resolved.protocol}" in "${href}"` };
  }
  return { ok: true, target: resolved };
}

export function checkNavbarLogoLink({ url, html }) {
  const logo = extractNavbarLogoHref(html);
  if (!logo.present) return [];
  const check = validateLogoHref(logo.href, url);
  return check.ok ? [] : [`${url}: broken navbar logo link (${check.error})`];
}

export async function checkSoft404({ base, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const probeUrl = new URL("/test-404-check", base);
  let r;
  try {
    r = await fetchImpl(probeUrl.href, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    if (r.status === 404) return [];
    if (r.status === 200) return [`/test-404-check: soft 404 (HTTP 200, must return 404)`];
    return [`/test-404-check: HTTP ${r.status} (must return 404)`];
  } catch (err) {
    return [`/test-404-check: fetch error (${err?.message || err})`];
  } finally {
    await cancelBody(r);
  }
}

export function checkLivePage({ url, status, html, expectNoindex, host }) {
  const f = [];
  if (status !== 200) return [`${url}: HTTP ${status}`];
  const canon = (html.match(/<link rel="canonical" href="([^"]+)"/i) || [])[1] || "";
  let canonHost = "";
  try { canonHost = new URL(canon).host; } catch {}
  if (canonHost !== host) f.push(`${url}: canonical "${canon}" is not on ${host}`);
  const hasNoindex = /<meta name="robots" content="[^"]*noindex/i.test(html);
  if (hasNoindex !== expectNoindex) f.push(`${url}: ${expectNoindex ? "noindex missing (staging must stay out of Google)" : "noindex present on a live launch"}`);
  f.push(...checkNavbarLogoLink({ url, html }));
  return f;
}

export async function runLiveChecks({ site, base, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const host = new URL(base).host;
  const failures = [];
  let urls = [];
  let sm;
  try {
    sm = await fetchImpl(new URL("/sitemap.xml", base).href, { signal: AbortSignal.timeout(timeoutMs) });
    if (sm.ok) {
      urls = sitemapUrls(await sm.text());
    } else {
      await cancelBody(sm);
      failures.push(`sitemap.xml: HTTP ${sm.status}`);
    }
  } catch (err) {
    await cancelBody(sm);
    failures.push(`sitemap.xml: fetch error (${err?.message || err})`);
  }
  if (urls.length !== site.pages.length) failures.push(`sitemap lists ${urls.length} URLs, the site has ${site.pages.length} pages`);
  const okLivePaths = new Set();
  const logoTargets = new Map();
  for (const u of urls) {
    let live;
    try {
      live = new URL(new URL(u).pathname, base).href; // fetch on the host we deployed to, even if the sitemap names another
    } catch {
      failures.push(`${u}: invalid sitemap URL`);
      continue;
    }
    let r;
    let html = "";
    try {
      r = await fetchImpl(live, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      if (r.status === 200) {
        html = await r.text();
        okLivePaths.add(new URL(live).pathname);
      } else {
        await cancelBody(r);
      }
    } catch (err) {
      await cancelBody(r);
      failures.push(`${live}: fetch error (${err?.message || err})`);
      continue;
    }
    failures.push(...checkLivePage({ url: live, status: r.status, html, expectNoindex: site.noindex, host }));
    if (r.status === 200) {
      const logo = extractNavbarLogoHref(html);
      if (logo.present) {
        const check = validateLogoHref(logo.href, live);
        if (check.ok && !logoTargets.has(check.target.href)) {
          logoTargets.set(check.target.href, live);
        }
      }
    }
  }
  for (const [targetHref, sourceUrl] of logoTargets) {
    const targetUrl = new URL(targetHref);
    if (targetUrl.host === host && okLivePaths.has(targetUrl.pathname)) continue;
    let r;
    try {
      r = await fetchImpl(targetHref, { redirect: "follow", signal: AbortSignal.timeout(timeoutMs) });
      if (!r.ok) failures.push(`${sourceUrl}: broken navbar logo link "${targetHref}" returned HTTP ${r.status}`);
    } catch (err) {
      failures.push(`${sourceUrl}: broken navbar logo link "${targetHref}" fetch error (${err?.message || err})`);
    } finally {
      await cancelBody(r);
    }
  }
  failures.push(...await checkSoft404({ base, fetchImpl, timeoutMs }));
  let form;
  try {
    form = await fetchImpl(new URL("/api/contact", base).href, {
      method: "POST",
      body: new URLSearchParams(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (form.status !== 400) failures.push(`/api/contact: empty POST answered ${form.status} (want 400: is the Pages Function deployed?)`);
  } catch (err) {
    failures.push(`/api/contact: fetch error (${err?.message || err})`);
  } finally {
    await cancelBody(form);
  }
  return { urls, failures };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const [siteDir, base] = process.argv.slice(2);
  if (!siteDir || !base) { console.error("usage: node check-live.mjs sites/<slug> https://<host>"); process.exit(1); }
  const site = JSON.parse(fs.readFileSync(path.join(siteDir, "site/src/data/site.json"), "utf8"));
  const { urls, failures } = await runLiveChecks({ site, base });
  const lines = [`# Live check: ${base}`, "", `${urls.length} URLs checked, noindex expected: ${site.noindex}`, "",
    ...(failures.length ? failures.map((f) => `- FAIL ${f}`) : ["All pass."]), ""];
  fs.mkdirSync(path.join(siteDir, "audits"), { recursive: true });
  fs.writeFileSync(path.join(siteDir, "audits/live-check.md"), lines.join("\n"));
  console.log(lines.join("\n"));
  process.exitCode = failures.length ? 1 : 0;
}
