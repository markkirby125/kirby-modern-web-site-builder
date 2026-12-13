import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { findSkills, readEnvKeys } from "../scripts/doctor.mjs";
import { assertFalUrl, generateImage, runBatch } from "../scripts/fal-image.mjs";
import { crawlSite, isRobotsAllowed, parseRobotsDisallow } from "../scripts/crawl.mjs";
import { validateJsonLd } from "../scripts/validate-jsonld.mjs";
import { checkLivePage, checkNavbarLogoLink, checkSoft404, runLiveChecks } from "../scripts/check-live.mjs";

test("doctor.findSkills follows symlinks and guards against cycles/broken links", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-skills-"));
  try {
    const realSkill = path.join(tmp, "real", "demo-skill");
    fs.mkdirSync(realSkill, { recursive: true });
    fs.writeFileSync(path.join(realSkill, "SKILL.md"), "---\nname: demo-skill\n---\n");

    const rootsDir = path.join(tmp, "roots");
    fs.mkdirSync(rootsDir, { recursive: true });
    fs.symlinkSync(realSkill, path.join(rootsDir, "demo-skill"), "dir");
    fs.symlinkSync(path.join(tmp, "does-not-exist"), path.join(rootsDir, "broken-skill"), "dir");
    fs.symlinkSync(rootsDir, path.join(realSkill, "loop"), "dir");

    const found = findSkills([rootsDir], ["demo-skill", "missing-skill"]);
    assert.equal(found["demo-skill"], path.join(rootsDir, "demo-skill", "SKILL.md"));
    assert.equal(found["missing-skill"], null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("doctor.readEnvKeys handles export statements and comments without leaking values", () => {
  const keys = readEnvKeys(
    ["FAL_KEY", "RESEND_API_KEY"],
    "# FAL_KEY=commented\nexport FAL_KEY=secret123\n",
    {},
  );
  assert.deepEqual(keys, { FAL_KEY: true, RESEND_API_KEY: false });
});

test("doctor.mjs does not invoke remote npx -y downloads", () => {
  const src = fs.readFileSync(new URL("../scripts/doctor.mjs", import.meta.url), "utf8");
  assert.equal(/\bnpx["']?\s*,\s*\[[^\]]*["']-y["']/.test(src), false);
});

test("fal-image rejects untrusted URLs, non-OK image responses, and batch path traversal", async () => {
  assert.throws(() => assertFalUrl("http://queue.fal.run/foo"), /Untrusted fal URL/);
  assert.throws(() => assertFalUrl("https://evil.example/foo"), /Untrusted fal URL/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fal-test-"));
  try {
    await assert.rejects(
      () => runBatch({ slotsText: "../escape|landscape_4_3|test", outDir: tmp, key: "k" }),
      /Invalid batch slot id/,
    );

    const mockFetch = async (url) => {
      if (url === "https://queue.fal.run/status/r1") {
        return { ok: true, json: async () => ({ status: "COMPLETED" }) };
      }
      if (url === "https://queue.fal.run/resp/r1") {
        return { ok: true, json: async () => ({ images: [{ url: "https://v3.fal.media/files/out.png", width: 100, height: 100 }] }) };
      }
      if (url.startsWith("https://queue.fal.run/")) {
        return {
          ok: true,
          json: async () => ({
            request_id: "r1",
            status_url: "https://queue.fal.run/status/r1",
            response_url: "https://queue.fal.run/resp/r1",
          }),
        };
      }
      if (url === "https://v3.fal.media/files/out.png") {
        return { ok: false, status: 502, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      throw new Error(`unexpected url ${url}`);
    };

    const out = path.join(tmp, "hero.png");
    await assert.rejects(
      () => generateImage({ prompt: "hero", out, id: "hero", key: "k", fetchImpl: mockFetch, pollMs: 0 }),
      /image download failed \(502\)/,
    );
    assert.equal(fs.existsSync(out), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("crawl respects robots.txt Disallow rules and caps oversized streaming responses", async () => {
  const disallowed = parseRobotsDisallow("User-agent: *\nDisallow: /private/\n# Disallow: /ok/\n");
  assert.deepEqual(disallowed, ["/private/"]);
  assert.equal(isRobotsAllowed("/private/secret", disallowed), false);
  assert.equal(isRobotsAllowed("/about", disallowed), true);

  let fetchedPrivate = false;
  const hugeBody = "<html><title>Huge</title><body><p>" + "a".repeat(3 * 1024 * 1024) + "</p></body></html>";
  const mockFetch = async (url) => {
    if (url.endsWith("/robots.txt")) {
      return {
        ok: true,
        status: 200,
        url,
        headers: new Headers({ "content-type": "text/plain" }),
        text: async () => "User-agent: *\nDisallow: /private/\nSitemap: https://example.com/sitemap.xml\n",
      };
    }
    if (url.endsWith("/sitemap.xml")) {
      return {
        ok: true,
        status: 200,
        url,
        headers: new Headers({ "content-type": "application/xml" }),
        text: async () => "<urlset><url><loc>https://example.com/ok</loc></url><url><loc>https://example.com/private/secret</loc></url></urlset>",
      };
    }
    if (url.endsWith("/private/secret")) {
      fetchedPrivate = true;
      return { ok: true, status: 200, url, headers: new Headers({ "content-type": "text/html" }), text: async () => "secret" };
    }
    if (url.endsWith("/ok")) {
      const enc = new TextEncoder().encode(hugeBody);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(enc.subarray(0, 1500000));
          controller.enqueue(enc.subarray(1500000));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "text/html" } });
    }
    return { ok: false, status: 404, url, headers: new Headers({ "content-type": "text/html" }), text: async () => "" };
  };

  const result = await crawlSite("https://example.com", { fetchImpl: mockFetch, limit: 10 });
  assert.equal(fetchedPrivate, false);
  assert.equal(result.pages.length, 1);
  assert.equal(result.pages[0].path, "/ok");
  assert.equal(result.pages[0].title, "Huge");
});

const wrapGraph = (graph, body = "<p>Acme Plumbing Reading</p>") =>
  `<!doctype html><html><head><script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", "@graph": graph })}</script></head><body>${body}</body></html>`;

const baseGraph = () => [
  { "@type": "WebSite", "@id": "https://acme.example/#website", url: "https://acme.example/" },
  { "@type": "WebPage", "@id": "https://acme.example/#webpage", url: "https://acme.example/" },
  { "@type": "LocalBusiness", "@id": "https://acme.example/#business", name: "Acme", telephone: "0118 900 1234" },
];

test("validate-jsonld rejects AggregateRating, Review, AggregateOffer, and Offer on LocalBusiness/Organization", () => {
  const page = { url: "/", type: "home" };
  const business = { phone: "0118 900 1234" };

  assert.deepEqual(validateJsonLd({ html: wrapGraph(baseGraph()), page, business }), []);

  // AggregateRating on LocalBusiness (cannot be bypassed even if caller passes allowRatings: true)
  const withRating = baseGraph();
  withRating[2].aggregateRating = { "@type": "AggregateRating", ratingValue: 4.9, reviewCount: 50 };
  assert.ok(validateJsonLd({ html: wrapGraph(withRating), page, business, allowRatings: true }).some((m) => /aggregateRating/i.test(m)));

  // Review on LocalBusiness
  const withReview = baseGraph();
  withReview[2].review = { "@type": "Review", reviewBody: "Great!" };
  assert.ok(validateJsonLd({ html: wrapGraph(withReview), page, business }).some((m) => /review/i.test(m)));

  // AggregateOffer on LocalBusiness
  const withAggOffer = baseGraph();
  withAggOffer[2].offers = { "@type": "AggregateOffer", lowPrice: "50", priceCurrency: "GBP" };
  assert.ok(validateJsonLd({ html: wrapGraph(withAggOffer), page, business }).some((m) => /AggregateOffer/i.test(m)));

  // Offer on LocalBusiness / Organization
  const withOffer = baseGraph();
  withOffer[2].makesOffer = { "@type": "Offer", price: "90", priceCurrency: "GBP" };
  assert.ok(validateJsonLd({ html: wrapGraph(withOffer), page, business }).some((m) => /Offer/i.test(m)));

  const withOrgOffer = [...baseGraph(), { "@type": "Organization", name: "Acme Ltd", offers: { "@type": "Offer", price: "90" } }];
  assert.ok(validateJsonLd({ html: wrapGraph(withOrgOffer), page, business }).some((m) => /Offer/i.test(m)));

  // Standalone banned nodes in @graph (including prefixed and full schema.org IRI forms)
  const withStandalone = [...baseGraph(), { "@type": "AggregateRating", ratingValue: 5 }, { "@type": "Offer", price: "80" }];
  const standaloneErrors = validateJsonLd({ html: wrapGraph(withStandalone), page, business });
  assert.ok(standaloneErrors.some((m) => /AggregateRating/i.test(m)));
  assert.ok(standaloneErrors.some((m) => /Offer/i.test(m)));

  const withPrefixedAndIri = [
    ...baseGraph(),
    { "@type": "schema:AggregateRating", ratingValue: 5 },
    { "@type": "https://schema.org/Offer", price: "80" },
    { "@type": "http://schema.org/AggregateOffer", lowPrice: "50" },
  ];
  const iriErrors = validateJsonLd({ html: wrapGraph(withPrefixedAndIri), page, business });
  assert.ok(iriErrors.some((m) => /AggregateRating/i.test(m)));
  assert.ok(iriErrors.some((m) => /Offer/i.test(m)));
  assert.ok(iriErrors.some((m) => /AggregateOffer/i.test(m)));
});

test("validate-jsonld preserves genuine ecommerce Product Offer carve-out while banning AggregateOffer", () => {
  const homePage = { url: "/", type: "home" };
  const productPage = { url: "/products/combi-boiler/", type: "product" };
  const business = { phone: "0118 900 1234" };
  const productGraph = () => [...baseGraph(), { "@type": "BreadcrumbList", itemListElement: [] }];
  const productBody = "<p>Combi Boiler — £1,200 inc. VAT</p>";

  // Relabeled service as Product on a LocalBusiness home page is REJECTED
  const fakeServiceProduct = [
    ...baseGraph(),
    { "@type": "Product", name: "Boiler Repair", offers: { "@type": "Offer", price: "90", priceCurrency: "GBP" } },
  ];
  assert.ok(validateJsonLd({ html: wrapGraph(fakeServiceProduct, "<p>Boiler Repair £90</p>"), page: homePage, business }).some((m) => /Offer/i.test(m)));

  // Genuine ecommerce Product page with visibly stated price PASSES (inline, inline with @id, linked object, linked string)
  const withProductOffer = [
    ...productGraph(),
    { "@type": "Product", name: "Combi Boiler", offers: { "@type": "Offer", price: "1200", priceCurrency: "GBP" } },
  ];
  assert.deepEqual(validateJsonLd({ html: wrapGraph(withProductOffer, productBody), page: productPage, business }), []);

  const withInlineOfferAndId = [
    ...productGraph(),
    { "@type": "Product", "@id": "https://acme.example/#product", name: "Combi Boiler", offers: { "@type": "Offer", "@id": "https://acme.example/#offer-inline", price: "1200", priceCurrency: "GBP" } },
  ];
  assert.deepEqual(validateJsonLd({ html: wrapGraph(withInlineOfferAndId, productBody), page: productPage, business }), []);

  // Hidden / unmatched price on a Product page is REJECTED (including untyped inline offers & partial prefix "12" vs £12.99)
  assert.ok(validateJsonLd({ html: wrapGraph(withProductOffer, "<p>Combi Boiler — call for quote</p>"), page: productPage, business }).some((m) => /not visibly stated/i.test(m)));

  const withUntypedInlineOffer = [
    ...productGraph(),
    { "@type": "Product", name: "Combi Boiler", offers: { price: "1200", priceCurrency: "GBP" } },
  ];
  assert.ok(validateJsonLd({ html: wrapGraph(withUntypedInlineOffer, "<p>Combi Boiler — call for quote</p>"), page: productPage, business }).some((m) => /not visibly stated/i.test(m)));

  // Dangling or untyped linked Product.offers @id references cannot bypass price visibility; regex metachars in non-numeric price do not throw
  const withDanglingOfferRef = [
    ...productGraph(),
    { "@type": "Product", name: "Combi Boiler", offers: { "@id": "https://acme.example/#missing-offer" } },
  ];
  assert.ok(validateJsonLd({ html: wrapGraph(withDanglingOfferRef, productBody), page: productPage, business }).some((m) => /does not resolve/i.test(m)));

  const withUntypedLinkedOffer = [
    ...productGraph(),
    { "@type": "Product", name: "Combi Boiler", offers: { "@id": "https://acme.example/#untyped-offer" } },
    { "@id": "https://acme.example/#untyped-offer", price: "1200" },
  ];
  assert.ok(validateJsonLd({ html: wrapGraph(withUntypedLinkedOffer, "<p>Combi Boiler — call for quote</p>"), page: productPage, business }).some((m) => /not visibly stated/i.test(m)));

  const withRegexMetaPrice = [
    ...productGraph(),
    { "@type": "Product", name: "Promo", offers: { "@type": "Offer", price: "50% (this week" } },
  ];
  assert.ok(validateJsonLd({ html: wrapGraph(withRegexMetaPrice, "<p>Promo</p>"), page: productPage, business }).some((m) => /not visibly stated/i.test(m)));

  // Decimal/numeric normalization: JSON numeric 49.90 (-> 49.9) matches £49.90; "1200.00" matches £1,200; "12" does NOT match £12.99
  const withNumericDecimalOffer = [
    ...productGraph(),
    { "@type": "Product", name: "Thermostatic Valve", offers: { "@type": "Offer", price: 49.90, priceCurrency: "GBP" } },
  ];
  assert.deepEqual(validateJsonLd({ html: wrapGraph(withNumericDecimalOffer, "<p>Thermostatic Valve — £49.90</p>"), page: productPage, business }), []);

  const withTwoDecimalStringOffer = [
    ...productGraph(),
    { "@type": "Product", name: "Combi Boiler", offers: { "@type": "Offer", price: "1200.00", priceCurrency: "GBP" } },
  ];
  assert.deepEqual(validateJsonLd({ html: wrapGraph(withTwoDecimalStringOffer, productBody), page: productPage, business }), []);

  const withPriceSpecArray = [
    ...productGraph(),
    { "@type": "Product", name: "Combi Boiler", offers: { "@type": "Offer", priceSpecification: [{ "@type": "UnitPriceSpecification", price: "1200.00", priceCurrency: "GBP" }] } },
  ];
  assert.deepEqual(validateJsonLd({ html: wrapGraph(withPriceSpecArray, productBody), page: productPage, business }), []);

  const withPartialPrefixOffer = [
    ...productGraph(),
    { "@type": "Product", name: "Delivery", offers: { "@type": "Offer", price: "12", priceCurrency: "GBP" } },
  ];
  assert.ok(validateJsonLd({ html: wrapGraph(withPartialPrefixOffer, "<p>Delivery £12.99</p>"), page: productPage, business }).some((m) => /not visibly stated/i.test(m)));

  const withLinkedProductOffer = [
    ...productGraph(),
    { "@type": "Product", name: "Combi Boiler", offers: { "@id": "https://acme.example/#offer-1" } },
    { "@type": "Offer", "@id": "https://acme.example/#offer-1", price: "1200", priceCurrency: "GBP" },
  ];
  assert.deepEqual(validateJsonLd({ html: wrapGraph(withLinkedProductOffer, productBody), page: productPage, business }), []);

  const withStringLinkedProductOffer = [
    ...productGraph(),
    { "@type": "Product", name: "Combi Boiler", offers: "https://acme.example/#offer-str" },
    { "@type": "Offer", "@id": "https://acme.example/#offer-str", price: "1200", priceCurrency: "GBP" },
  ];
  assert.deepEqual(validateJsonLd({ html: wrapGraph(withStringLinkedProductOffer, productBody), page: productPage, business }), []);

  const withProductAggOffer = [
    ...productGraph(),
    { "@type": "Product", name: "Combi Boiler", offers: { "@type": "AggregateOffer", lowPrice: "1000", highPrice: "2000" } },
  ];
  assert.ok(validateJsonLd({ html: wrapGraph(withProductAggOffer, productBody), page: productPage, business }).some((m) => /AggregateOffer/i.test(m)));

  // Inline aggregateRating / review on Product is ALSO banned even on a product page
  const withProductRating = [
    ...productGraph(),
    { "@type": "Product", name: "Boiler Repair", aggregateRating: { "@type": "AggregateRating", ratingValue: 4.9, reviewCount: 50 }, review: { "@type": "Review", reviewBody: "Great!" } },
  ];
  assert.ok(validateJsonLd({ html: wrapGraph(withProductRating, productBody), page: productPage, business }).some((m) => /AggregateRating\/Review/i.test(m)));

  // Nested hasOfferCatalog Offer on LocalBusiness is rejected recursively
  const withOfferCatalog = baseGraph();
  withOfferCatalog[2].hasOfferCatalog = { "@type": "OfferCatalog", itemListElement: [{ "@type": "Offer", price: "90", priceCurrency: "GBP" }] };
  assert.ok(validateJsonLd({ html: wrapGraph(withOfferCatalog), page: homePage, business }).some((m) => /Offer/i.test(m)));

  // Nested publisher.aggregateRating and publisher.offers inside WebSite are rejected recursively
  const withNestedPublisher = baseGraph();
  withNestedPublisher[0].publisher = {
    "@type": "Organization",
    name: "Acme",
    aggregateRating: { "@type": "AggregateRating", ratingValue: 5, reviewCount: 50 },
    offers: { "@type": "Offer", price: "90" },
  };
  const nestedErrors = validateJsonLd({ html: wrapGraph(withNestedPublisher), page: homePage, business });
  assert.ok(nestedErrors.some((m) => /AggregateRating\/Review/i.test(m)));
  assert.ok(nestedErrors.some((m) => /Offer/i.test(m)));

  // Dual-typed ["Product", "Plumber"] and Product.makesOffer are rejected even on a product page
  const withDualTyped = [...productGraph(), { "@type": ["Product", "Plumber"], name: "Acme", offers: { "@type": "Offer", price: "1200" } }];
  assert.ok(validateJsonLd({ html: wrapGraph(withDualTyped, productBody), page: productPage, business }).some((m) => /Offer/i.test(m)));
  const withProductMakesOffer = [...productGraph(), { "@type": "Product", name: "Boiler", makesOffer: { "@type": "Offer", price: "1200" } }];
  assert.ok(validateJsonLd({ html: wrapGraph(withProductMakesOffer, productBody), page: productPage, business }).some((m) => /makesOffer|Offer/i.test(m)));
});

test("check-live detects soft-404 on /test-404-check and broken navbar logo links via local HTTP server", async () => {
  assert.equal(checkNavbarLogoLink({ url: "http://127.0.0.1/", html: `<header><a href="/" class="brand">Acme</a></header>` }).length, 0);
  assert.ok(checkNavbarLogoLink({ url: "http://127.0.0.1/", html: `<header><a href="" class="logo">Acme</a></header>` }).some((m) => /broken navbar logo/i.test(m)));
  assert.ok(checkNavbarLogoLink({ url: "http://127.0.0.1/", html: `<header><a href="#" class="logo">Acme</a></header>` }).some((m) => /broken navbar logo/i.test(m)));
  assert.ok(checkNavbarLogoLink({ url: "http://127.0.0.1/", html: `<header><a class="logo">Acme</a></header>` }).some((m) => /broken navbar logo/i.test(m)));
  // data-href must not match as href
  assert.ok(checkNavbarLogoLink({ url: "http://127.0.0.1/", html: `<header><a class="logo" data-href="/">Acme</a></header>` }).some((m) => /missing href/i.test(m)));
  // Explicit class="logo" beats earlier SVG CTA anchor
  assert.ok(
    checkNavbarLogoLink({
      url: "http://127.0.0.1/",
      html: `<header><a href="tel:01189001234"><svg></svg>Call</a><a href="" class="logo">Acme</a></header>`,
    }).some((m) => /href=""/i.test(m)),
  );
  // Top-level <nav> is not shadowed by <article><header> or bare <header> without anchors
  assert.equal(
    checkNavbarLogoLink({
      url: "http://127.0.0.1/",
      html: `<nav><a href="/" class="logo">Acme</a></nav><article><header><h1>Post</h1></header></article>`,
    }).length,
    0,
  );
  assert.equal(
    checkNavbarLogoLink({
      url: "http://127.0.0.1/",
      html: `<header><p>Welcome</p></header><nav><a href="/" class="logo">Acme</a></nav>`,
    }).length,
    0,
  );
  // UK trades "Skip Hire" logo is not dropped by skip-link filter; href="/home-improvement" does not hijack logo match
  assert.equal(
    checkNavbarLogoLink({
      url: "http://127.0.0.1/",
      html: `<header><a href="#main" class="skip-link">Skip to content</a><a href="/home-improvement">Services</a><a href="/" class="logo"><img src="/logo.svg" alt="Acme Skip Hire"></a></header>`,
    }).length,
    0,
  );
  assert.ok(
    checkNavbarLogoLink({
      url: "http://127.0.0.1/",
      html: `<header><a href="/home-improvement">Services</a><a href="" class="logo">Acme</a></header>`,
    }).some((m) => /href=""/i.test(m)),
  );
  // Text-only site-title logo preceded by tel:/mailto: SVG CTA picks the text logo, not the CTA
  assert.equal(
    checkNavbarLogoLink({
      url: "http://127.0.0.1/",
      html: `<header><a href="tel:01189001234"><svg></svg>Call</a><a href="/" class="site-title">Acme</a></header>`,
    }).length,
    0,
  );
  // Utility-classed <header> visual logo is NOT masked by a later <nav> "Home" link
  assert.ok(
    checkNavbarLogoLink({
      url: "http://127.0.0.1/",
      html: `<header><a href="" class="flex items-center"><img src="/logo.svg" alt="Acme Logo"></a><nav><a href="/" aria-label="Home">Home</a></nav></header>`,
    }).some((m) => /href=""/i.test(m)),
  );
  assert.ok(
    checkNavbarLogoLink({
      url: "http://127.0.0.1/",
      html: `<header><a href="" class="flex items-center"><img src="/mark.svg" alt="Acme"></a><nav><a href="/" class="nav-home">Home</a></nav></header>`,
    }).some((m) => /href=""/i.test(m)),
  );
  // Footer-only <nav> starting with #top is ignored (not a navbar logo)
  assert.equal(
    checkNavbarLogoLink({
      url: "http://127.0.0.1/",
      html: `<main>Hi</main><footer><nav><a href="#top">Back to top</a></nav></footer>`,
    }).length,
    0,
  );
  // Headerless utility <nav> without a logo signal does not false-fail on #top
  assert.equal(
    checkNavbarLogoLink({
      url: "http://127.0.0.1/",
      html: `<nav><a href="#top">Jump</a></nav>`,
    }).length,
    0,
  );
  // Non-HTTP(S) scheme in navbar logo fails cleanly
  assert.ok(
    checkNavbarLogoLink({
      url: "http://127.0.0.1/",
      html: `<header><a href="tel:01189001234" class="logo">Acme</a></header>`,
    }).some((m) => /non-HTTP\(S\)/i.test(m)),
  );
  assert.ok(
    checkLivePage({
      url: "http://127.0.0.1/",
      status: 200,
      html: `<html><head><link rel="canonical" href="http://127.0.0.1/"></head><body><header><a href="">Logo</a></header></body></html>`,
      expectNoindex: false,
      host: "127.0.0.1",
    }).some((m) => /broken navbar logo/i.test(m)),
  );

  let soft404Mode = false;
  let logoHref = "/";
  const openHangingSockets = new Set();
  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    if (req.url === "/hang-logo") {
      openHangingSockets.add(res.socket);
      req.on("close", () => openHangingSockets.delete(res.socket));
      return; // intentionally never responds to exercise AbortSignal.timeout
    }
    if (req.url === "/sitemap.xml") {
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(`<urlset><url><loc>${base}/</loc></url></urlset>`);
      return;
    }
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><head><link rel="canonical" href="${base}/"></head><body><header><a href="${logoHref}" class="brand">Acme</a><nav><a href="/contact/">Contact</a></nav></header><main>Hi</main></body></html>`);
      return;
    }
    if (req.url === "/old-home") {
      res.writeHead(301, { location: "/" });
      res.end();
      return;
    }
    if (req.url === "/test-404-check") {
      res.writeHead(soft404Mode ? 200 : 404, { "content-type": "text/html" });
      res.end(soft404Mode ? "<html><body>Soft 404</body></html>" : "Not Found");
      return;
    }
    if (req.url === "/api/contact" && req.method === "POST") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end('{"error":"missing"}');
      return;
    }
    res.writeHead(404);
    res.end("Not Found");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const site = { pages: [{ url: "/" }], noindex: false };

    // Clean pass: /test-404-check returns 404 and logo links to /
    assert.deepEqual(await checkSoft404({ base }), []);
    const clean = await runLiveChecks({ site, base });
    assert.deepEqual(clean.failures, []);

    // Soft-404 fails when /test-404-check returns 200
    soft404Mode = true;
    const soft = await runLiveChecks({ site, base });
    assert.ok(soft.failures.some((m) => /soft 404/i.test(m)));

    // Clean 301 redirect logo target (/old-home -> /) passes
    soft404Mode = false;
    logoHref = "/old-home";
    const redirectLogo = await runLiveChecks({ site, base });
    assert.deepEqual(redirectLogo.failures, []);

    // Dead navbar logo target (/dead-home -> 404) fails
    soft404Mode = false;
    logoHref = "/dead-home";
    const deadLogo = await runLiveChecks({ site, base });
    assert.ok(deadLogo.failures.some((m) => /broken navbar logo link/i.test(m) && /404/.test(m)));

    // tel: scheme and unreachable external host do not crash runLiveChecks (soft-404 + /api/contact still run)
    logoHref = "tel:01189001234";
    soft404Mode = true;
    const telLogo = await runLiveChecks({ site, base });
    assert.ok(telLogo.failures.some((m) => /non-HTTP\(S\)/i.test(m)));
    assert.ok(telLogo.failures.some((m) => /soft 404/i.test(m)));

    logoHref = "https://nonexistent.invalid/";
    const unreachableLogo = await runLiveChecks({
      site,
      base,
      fetchImpl: async (url, init) => {
        if (String(url).startsWith("https://nonexistent.invalid")) throw new TypeError("fetch failed");
        return fetch(url, init);
      },
    });
    assert.ok(unreachableLogo.failures.some((m) => /fetch error/i.test(m)));
    assert.ok(unreachableLogo.failures.some((m) => /soft 404/i.test(m)));

    // Hanging/never-responding logo target times out cleanly via AbortSignal.timeout and still runs remaining checks
    logoHref = "/hang-logo";
    soft404Mode = true;
    const hungLogo = await runLiveChecks({ site, base, timeoutMs: 80 });
    assert.ok(hungLogo.failures.some((m) => /broken navbar logo link.*fetch error/i.test(m)));
    assert.ok(hungLogo.failures.some((m) => /soft 404/i.test(m)));

    // Verify unread response bodies are canceled on checkSoft404 and /api/contact
    soft404Mode = false;
    logoHref = "/";
    let canceled = 0;
    const trackedFetch = async (url, init) => {
      const real = await fetch(url, init);
      if (real.body) {
        const origCancel = real.body.cancel.bind(real.body);
        real.body.cancel = (...args) => { canceled++; return origCancel(...args); };
      }
      return real;
    };
    const tracked = await runLiveChecks({ site, base, fetchImpl: trackedFetch });
    assert.deepEqual(tracked.failures, []);
    assert.ok(canceled >= 2, `expected unread bodies canceled (>=2), got ${canceled}`);
  } finally {
    for (const sock of openHangingSockets) sock.destroy();
    server.closeIdleConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
