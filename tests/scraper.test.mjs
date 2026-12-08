// Unit tests for the AI Web Scraper Worker. Run: node --test tests/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  isBlockedIp,
  validateTargetUrl,
  extractPage,
  smartExtract,
  toCsv,
  fetchPage,
  handleScrape,
} from "../worker/index.mjs";

const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

// ---------- SSRF guard ----------
test("isBlockedIp blocks private/loopback/metadata", () => {
  for (const ip of ["127.0.0.1", "10.0.0.5", "192.168.1.1", "172.16.0.9", "169.254.169.254", "0.0.0.0", "::1", "fe80::1", "fd00::1", "100.64.1.1", "224.0.0.1"]) {
    assert.equal(isBlockedIp(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]) {
    assert.equal(isBlockedIp(ip), false, ip);
  }
});

test("validateTargetUrl rejects bad schemes, ports, hosts", () => {
  assert.equal(validateTargetUrl("ftp://example.com").ok, false);
  assert.equal(validateTargetUrl("javascript:alert(1)").ok, false);
  assert.equal(validateTargetUrl("https://example.com:8443/x").ok, false);
  assert.equal(validateTargetUrl("http://localhost/admin").ok, false);
  assert.equal(validateTargetUrl("http://127.0.0.1/").ok, false);
  assert.equal(validateTargetUrl("http://169.254.169.254/latest/meta-data").ok, false);
  assert.equal(validateTargetUrl("http://[::1]/").ok, false);
  assert.equal(validateTargetUrl("http://foo.internal/").ok, false);
  assert.equal(validateTargetUrl("not a url").ok, false);
  assert.equal(validateTargetUrl("https://en.wikipedia.org/wiki/Cricket").ok, true);
  assert.equal(validateTargetUrl("http://example.com:80/").ok, true);
});

// ---------- Extraction ----------
test("extractPage: product fixture prices", () => {
  const page = extractPage(fixture("products.html"), "https://shop.example/products");
  assert.equal(page.title, "Test Shop — Products");
  assert.ok(page.prices.length >= 3, `prices=${page.prices.length}`);
  const angel = page.prices.find((p) => p.price.includes("32.79"));
  assert.ok(angel && /Peace Angel/.test(angel.name));
  assert.equal(angel.href, "https://shop.example/p/angel");
});

test("smartExtract: product prices preset", () => {
  const page = extractPage(fixture("products.html"), "https://shop.example/products");
  const out = smartExtract(page, "", "Product prices");
  assert.deepEqual(out.columns, ["Item", "Price", "Link"]);
  assert.ok(out.rows.length >= 3);
});

test("smartExtract: table fixture", () => {
  const page = extractPage(fixture("table.html"), "https://example.com/table");
  const out = smartExtract(page, "", "Table data");
  assert.deepEqual(out.columns, ["Team", "Played", "Points"]);
  assert.equal(out.rows.length, 3);
  assert.equal(out.rows[0][0], "Arsenal");
});

test("smartExtract: job list preset", () => {
  const page = extractPage(fixture("jobs.html"), "https://jobs.example/birmingham");
  const out = smartExtract(page, "", "Job list");
  assert.ok(out.rows.length >= 3, JSON.stringify(out.rows));
  assert.ok(out.rows.some((r) => /Warehouse Operative/.test(r[0])));
});

test("smartExtract: article falls back to text sections", () => {
  const page = extractPage(fixture("article.html"), "https://news.example/derby");
  const out = smartExtract(page, "summarise this article", "");
  assert.ok(out.rows.length >= 2);
  assert.ok(out.summary.length > 0);
});

test("extractPage: eBay-style cards (unquoted attrs, price after anchor)", () => {
  const page = extractPage(fixture("ebay-card.html"), "https://www.ebay.co.uk/sch/i.html?_nkw=angel");
  const out = smartExtract(page, "", "Product prices");
  assert.deepEqual(out.columns, ["Item", "Price", "Link"]);
  assert.equal(out.rows.length, 2, JSON.stringify(out.rows));
  assert.match(out.rows[0][0], /Large Mango Wood Guardian Angel/);
  assert.equal(out.rows[0][1], "£32.77");
  assert.match(out.rows[0][2], /ebay\.co\.uk\/itm\/123456789012/);
  assert.equal(out.rows[1][1], "£18.50");
});

test("smartExtract: Bangla instruction triggers prices", () => {
  const page = extractPage(fixture("products.html"), "https://shop.example/products");
  const out = smartExtract(page, "sob product-er dam ber koro", "");
  assert.deepEqual(out.columns, ["Item", "Price", "Link"]);
});

// ---------- CSV ----------
test("toCsv escapes and adds BOM", () => {
  const csv = toCsv(["Name", "Note"], [["A, B", 'say "hi"'], ["plain", "line1\nline2"]]);
  assert.ok(csv.startsWith("﻿"));
  assert.ok(csv.includes('"A, B","say ""hi"""'));
  assert.ok(csv.includes('"line1\nline2"'));
});

// ---------- fetchPage with stubbed fetch ----------
function fakeResp(status, body, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
    json: async () => JSON.parse(body),
  };
}
const dohOk = async () => fakeResp(200, JSON.stringify({ Answer: [{ type: 1, data: "93.184.216.34" }] }));

test("fetchPage follows redirect then succeeds", async () => {
  let n = 0;
  const fetchFn = async (url) => {
    if (String(url).includes("dns-query")) return dohOk();
    n++;
    if (n === 1) return fakeResp(302, "", { location: "https://example.com/final" });
    return fakeResp(200, "<html><head><title>Hi</title></head><body>ok</body></html>", { "content-type": "text/html" });
  };
  const out = await fetchPage("https://example.com/start", fetchFn);
  assert.equal(out.ok, true);
  assert.equal(out.finalUrl, "https://example.com/final");
});

test("fetchPage blocks redirect to private IP", async () => {
  const fetchFn = async (url) => {
    if (String(url).includes("dns-query")) return dohOk();
    return fakeResp(302, "", { location: "http://169.254.169.254/latest/meta-data/" });
  };
  const out = await fetchPage("https://example.com/start", fetchFn);
  assert.equal(out.ok, false);
  assert.equal(out.code, "blocked_target");
});

test("fetchPage blocks host resolving to private IP (DoH)", async () => {
  const fetchFn = async (url) => {
    if (String(url).includes("dns-query")) {
      return fakeResp(200, JSON.stringify({ Answer: [{ type: 1, data: "10.1.2.3" }] }));
    }
    return fakeResp(200, "<html></html>", { "content-type": "text/html" });
  };
  const out = await fetchPage("https://evil.example/", fetchFn);
  assert.equal(out.ok, false);
  assert.equal(out.code, "blocked_target");
});

test("fetchPage: 403 -> blocked, non-html -> not_html", async () => {
  const f403 = async (url) => (String(url).includes("dns-query") ? dohOk() : fakeResp(403, "no", { "content-type": "text/html" }));
  assert.equal((await fetchPage("https://example.com/", f403)).code, "blocked");
  const fImg = async (url) => (String(url).includes("dns-query") ? dohOk() : fakeResp(200, "PNG", { "content-type": "image/png" }));
  assert.equal((await fetchPage("https://example.com/x.png", fImg)).code, "not_html");
});

// ---------- handleScrape end-to-end (stubbed) ----------
function mockKv() {
  const m = new Map();
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => void m.set(k, v), _m: m };
}
function scrapeReq(body) {
  return new Request("https://ai-web-scraper.test/api/scrape", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
    body: JSON.stringify(body),
  });
}

test("handleScrape smart mode returns table + mode note", async () => {
  const fetchFn = async (url) =>
    String(url).includes("dns-query") ? dohOk() : fakeResp(200, fixture("products.html"), { "content-type": "text/html" });
  const out = await handleScrape(scrapeReq({ url: "https://shop.example/products", preset: "Product prices" }), { SCRAPER_KV: mockKv() }, fetchFn);
  assert.equal(out.ok, true);
  assert.equal(out.mode, "smart");
  assert.ok(out.rows.length >= 3);
  assert.ok(out.warnings.some((w) => /Smart mode/.test(w)));
});

test("handleScrape rejects private URL before fetch", async () => {
  const fetchFn = async () => { throw new Error("must not fetch"); };
  const out = await handleScrape(scrapeReq({ url: "http://127.0.0.1/admin" }), { SCRAPER_KV: mockKv() }, fetchFn);
  assert.equal(out.ok, false);
  assert.equal(out.error, "blocked_target");
});

test("handleScrape AI mode uses Gemini JSON when key set", async () => {
  const fetchFn = async (url) => {
    const u = String(url);
    if (u.includes("dns-query")) return dohOk();
    if (u.includes("generativelanguage.googleapis.com")) {
      return fakeResp(200, JSON.stringify({
        candidates: [{ content: { parts: [{ text: JSON.stringify({ columns: ["Item", "Price"], rows: [["Angel", "£32.79"]], summary: "One item." }) }] } }],
      }));
    }
    return fakeResp(200, fixture("products.html"), { "content-type": "text/html" });
  };
  const out = await handleScrape(
    scrapeReq({ url: "https://shop.example/products", instruction: "prices" }),
    { SCRAPER_KV: mockKv(), GEMINI_API_KEY: "test-key-not-real" },
    fetchFn
  );
  assert.equal(out.ok, true);
  assert.equal(out.mode, "ai");
  assert.equal(out.rows[0][1], "£32.79");
});

test("handleScrape AI failure falls back to smart", async () => {
  const fetchFn = async (url) => {
    const u = String(url);
    if (u.includes("dns-query")) return dohOk();
    if (u.includes("generativelanguage.googleapis.com")) return fakeResp(500, "err");
    return fakeResp(200, fixture("table.html"), { "content-type": "text/html" });
  };
  const out = await handleScrape(
    scrapeReq({ url: "https://example.com/table", preset: "Table data" }),
    { SCRAPER_KV: mockKv(), GEMINI_API_KEY: "test-key-not-real" },
    fetchFn
  );
  assert.equal(out.ok, true);
  assert.equal(out.mode, "smart");
  assert.ok(out.warnings.some((w) => /AI mode failed/.test(w)));
});

test("rate limit: 31st request in a day is refused", async () => {
  const kv = mockKv();
  const fetchFn = async (url) =>
    String(url).includes("dns-query") ? dohOk() : fakeResp(200, fixture("table.html"), { "content-type": "text/html" });
  let last;
  for (let i = 0; i < 31; i++) {
    last = await handleScrape(scrapeReq({ url: "https://example.com/table" }), { SCRAPER_KV: kv }, fetchFn);
  }
  assert.equal(last.ok, false);
  assert.equal(last.error, "rate_limited");
});
