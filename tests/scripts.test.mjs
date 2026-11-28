import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findSkills, readEnvKeys } from "../scripts/doctor.mjs";
import { assertFalUrl, generateImage, runBatch } from "../scripts/fal-image.mjs";
import { crawlSite, isRobotsAllowed, parseRobotsDisallow } from "../scripts/crawl.mjs";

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
