// AI Web Scraper — Cloudflare Worker.
//
// POST /api/scrape {url, instruction, preset} fetches one public page
// server-side, extracts structured data, and returns a table.
// Dual mode: Gemini AI extraction when the GEMINI_API_KEY secret is
// set; otherwise a heuristic "smart mode" driven by the preset /
// instruction keywords. No scraped content is stored server-side.
//
// Inspired by the Web Scraping AI Agent idea in
// Shubhamsaboo/awesome-llm-apps (Apache-2.0). This is an original
// implementation written for this project; see NOTICE.md.

const MAX_BYTES = 2_000_000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const DAILY_LIMIT = 30;
const DIGEST_CAP = 30_000;
const GEMINI_MODEL = "gemini-2.5-flash";

const UA =
  "Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

// ------------------------------------------------------------------
// Errors (friendly, EN + BN)
// ------------------------------------------------------------------
export const ERRORS = {
  invalid_url: {
    en: "That link does not look valid. Paste a full link starting with http:// or https://",
    bn: "Link-ta thik mone hocche na. http:// ba https:// diye shuru purno link din.",
  },
  blocked_target: {
    en: "That address is not allowed (private or internal address).",
    bn: "Ei address allowed na (private/internal address).",
  },
  blocked: {
    en: "The website refused the request (bot protection or login wall). Try another page.",
    bn: "Website request-ta block koreche (bot protection ba login lagbe). Onno page try korun.",
  },
  timeout: {
    en: "The website took too long to answer. Try again.",
    bn: "Website answer dite deri koreche. Abar try korun.",
  },
  not_html: {
    en: "That link is not a web page (it may be a file or image).",
    bn: "Ei link web page na (file ba image hote pare).",
  },
  too_big: {
    en: "That page is too large to read safely.",
    bn: "Page-ta onek boro, safely pora jacche na.",
  },
  fetch_failed: {
    en: "Could not reach that website. Check the link and try again.",
    bn: "Website-e pouchano jayni. Link check kore abar try korun.",
  },
  rate_limited: {
    en: `Daily free limit reached (${DAILY_LIMIT} scrapes). Please come back tomorrow.`,
    bn: `Ajker free limit shesh (${DAILY_LIMIT} bar). Kalke abar asun.`,
  },
  bad_request: {
    en: "Please paste a link first.",
    bn: "Age ekta link din.",
  },
};

function err(code, status = 400) {
  const e = ERRORS[code] || ERRORS.fetch_failed;
  return { ok: false, error: code, message: e.en, messageBn: e.bn, status };
}

// ------------------------------------------------------------------
// SSRF guard
// ------------------------------------------------------------------
export function isBlockedIp(ip) {
  if (!ip) return true;
  const s = String(ip).trim().toLowerCase();
  // IPv6
  if (s.includes(":")) {
    if (s === "::1" || s === "::") return true;
    if (s.startsWith("fe80:") || s.startsWith("fc") || s.startsWith("fd")) return true;
    if (s.startsWith("::ffff:")) return isBlockedIp(s.slice(7));
    return false;
  }
  const parts = s.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true; // this-host, private, loopback
  if (a === 169 && b === 254) return true; // link-local incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (a === 192 && b === 168) return true; // private
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 192 && b === 0) return true; // IETF special
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function looksLikeIp(host) {
  return /^[0-9.]+$/.test(host) || host.includes(":");
}

export function validateTargetUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || "").trim());
  } catch {
    return { ok: false, code: "invalid_url" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, code: "invalid_url" };
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  if (port !== 80 && port !== 443) return { ok: false, code: "blocked_target" };
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return { ok: false, code: "invalid_url" };
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal"
  ) {
    return { ok: false, code: "blocked_target" };
  }
  if (looksLikeIp(host) && isBlockedIp(host)) return { ok: false, code: "blocked_target" };
  u.hash = "";
  return { ok: true, url: u };
}

// Resolve via DNS-over-HTTPS and check every answer. Injected in
// tests. If DoH itself fails we still allow the fetch (Workers'
// fetch cannot reach private space), but literal-IP and hostname
// checks above always apply.
export async function resolveAndCheck(host, fetchFn) {
  if (looksLikeIp(host)) return !isBlockedIp(host);
  try {
    for (const type of ["A", "AAAA"]) {
      const r = await fetchFn(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`,
        { headers: { accept: "application/dns-json" } }
      );
      if (!r.ok) continue;
      const j = await r.json();
      for (const ans of j.Answer || []) {
        if ((ans.type === 1 || ans.type === 28) && isBlockedIp(ans.data)) return false;
      }
    }
    return true;
  } catch {
    return true;
  }
}

// ------------------------------------------------------------------
// HTML extraction (regex-based, Workers-safe)
// ------------------------------------------------------------------
function decodeEntities(s) {
  return String(s || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const c = Number(n);
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : " ";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => {
      const c = parseInt(h, 16);
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : " ";
    });
}

function stripTags(html) {
  return decodeEntities(
    String(html || "")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " ")
  )
    .replace(/\s+/g, " ")
    .trim();
}

function absUrl(href, base) {
  try {
    const u = new URL(decodeEntities(href), base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    return u.toString();
  } catch {
    return "";
  }
}

// Anchor matching that accepts quoted AND unquoted href attributes
// (large sites like eBay serve unquoted attributes). Groups 1-3 are
// the href (one is set), group 4 is the inner HTML.
const ANCHOR_RE = /<a\b[^>]*?href=(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
const HREF_RE = /href=(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i;
const hrefOf = (m) => m[1] || m[2] || m[3] || "";

const PRICE_RE =
  /(?:£|\$|€|৳|Tk\.?|BDT|USD|GBP)\s?\d[\d,]*(?:\.\d{1,2})?|\d[\d,]*(?:\.\d{1,2})?\s?(?:£|\$|€|৳|Tk\.?|BDT|USD|GBP)/g;

export function extractPage(html, baseUrl) {
  const raw = String(html || "");
  const title = stripTags((raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || "");
  const metaDesc = decodeEntities(
    (raw.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i) ||
      raw.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i) ||
      [])[1] || ""
  ).trim();

  // Tables
  const tables = [];
  for (const tm of raw.matchAll(/<table[\s\S]*?<\/table>/gi)) {
    const rows = [];
    for (const rm of tm[0].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [];
      for (const cm of rm[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)) {
        cells.push(stripTags(cm[1]));
      }
      if (cells.length && cells.some((c) => c)) rows.push(cells);
    }
    if (rows.length) tables.push(rows);
  }

  // Links
  const links = [];
  const seenLink = new Set();
  for (const lm of raw.matchAll(ANCHOR_RE)) {
    const href = absUrl(hrefOf(lm), baseUrl);
    const text = stripTags(lm[4]);
    if (!href || href.startsWith("javascript:")) continue;
    const key = href + "|" + text;
    if (seenLink.has(key)) continue;
    seenLink.add(key);
    links.push({ text: text || href, href });
    if (links.length >= 400) break;
  }

  // Headings
  const headings = [];
  for (const hm of raw.matchAll(/<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const text = stripTags(hm[2]);
    if (text) headings.push({ level: Number(hm[1]), text });
    if (headings.length >= 120) break;
  }

  // Heading/link pairs (for headlines + jobs): heading text + nearest link
  const headingLinks = [];
  for (const hm of raw.matchAll(/<h([1-4])[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const inner = hm[2];
    const text = stripTags(inner);
    if (!text) continue;
    const a = inner.match(HREF_RE);
    headingLinks.push({ text, href: a ? absUrl(hrefOf(a), baseUrl) : "" });
  }
  // Also: links wrapping headings
  for (const lm of raw.matchAll(ANCHOR_RE)) {
    if (/<h[1-4]\b/i.test(lm[4])) {
      const text = stripTags(lm[4]);
      if (text) headingLinks.push({ text, href: absUrl(hrefOf(lm), baseUrl) });
    }
  }

  // Prices with nearby item names. Pass 1: list-item cards (the
  // shape most shops/search results use): price + longest anchor
  // text inside the same <li> as the item name.
  const prices = [];
  const seenPrice = new Set();
  const junkName = /^(shop on ebay|see all|results?|sponsored|ad|delivery|postage|shipping|free|new listing)\b/i;
  for (const lm of raw.matchAll(/<li[^>]*>([\s\S]{0,8000}?)<\/li>/gi)) {
    const inner = lm[1];
    const pm = stripTags(inner).match(PRICE_RE);
    if (!pm) continue;
    let best = null;
    for (const am of inner.matchAll(ANCHOR_RE)) {
      const t = stripTags(am[4]);
      if (t.length < 8 || junkName.test(t)) continue;
      if (!best || t.length > best.text.length) best = { text: t, href: absUrl(hrefOf(am), baseUrl) };
    }
    if (!best) continue;
    const price = pm[0].replace(/\s+/g, " ").trim();
    const name = best.text.slice(0, 110).trim();
    const key = (best.href || name.toLowerCase()) + "|" + price;
    if (seenPrice.has(key)) continue;
    seenPrice.add(key);
    prices.push({ name, price, href: best.href });
    if (prices.length >= 80) break;
  }
  // Pass 1b: anchor-centric pairing — a long anchor text (item
  // title) with a price in the HTML window right after (or just
  // before) it. Robust on search-result pages (eBay-style) where
  // card markup nests too deeply for block matching.
  for (const am of raw.matchAll(ANCHOR_RE)) {
    const name = stripTags(am[4]);
    if (name.length < 12 || junkName.test(name)) continue;
    const href = absUrl(hrefOf(am), baseUrl);
    if (!href) continue;
    const end = am.index + am[0].length;
    const after = stripTags(raw.slice(end, end + 900));
    const before = stripTags(raw.slice(Math.max(0, am.index - 300), am.index));
    const pm = after.match(PRICE_RE) || before.match(PRICE_RE);
    if (!pm) continue;
    const price = pm[0].replace(/\s+/g, " ").trim();
    const key = href + "|" + price;
    if (seenPrice.has(key)) continue;
    seenPrice.add(key);
    prices.push({ name: name.slice(0, 110).trim(), price, href });
    if (prices.length >= 80) break;
  }
  // Pass 2: generic blocks containing a price.
  const blockRe = /<(li|article|div|section|tr)[^>]*>([\s\S]{0,1200}?)<\/\1>/gi;
  for (const bm of raw.matchAll(blockRe)) {
    const inner = bm[2];
    if (/<(li|article|div|section|tr)\b/i.test(inner.replace(/^<[^>]+>/, "")) && inner.length > 600) continue;
    const text = stripTags(inner);
    const pm = text.match(PRICE_RE);
    if (!pm) continue;
    const price = pm[0].replace(/\s+/g, " ").trim();
    const a = inner.match(HREF_RE);
    const href = a ? absUrl(hrefOf(a), baseUrl) : "";
    let name = text.replace(PRICE_RE, " ").replace(/\s+/g, " ").trim();
    if (name.length > 110) name = name.slice(0, 110).trim();
    if (!name || name.length < 3) continue;
    if (/^\+?\s*(delivery|postage|shipping)\b/i.test(name) && name.length < 40) continue;
    const key = name.toLowerCase() + "|" + price;
    if (seenPrice.has(key)) continue;
    seenPrice.add(key);
    prices.push({ name, price, href });
    if (prices.length >= 80) break;
  }
  // Fallback: bare price scan paired with nearest preceding heading/link text
  if (!prices.length) {
    const text = stripTags(raw);
    const found = [...text.matchAll(PRICE_RE)].slice(0, 40);
    for (const f of found) {
      const before = text.slice(Math.max(0, f.index - 90), f.index).trim();
      const name = before.split(/[.!?|•·\-–—]/).pop().trim().slice(-80) || "Item";
      prices.push({ name, price: f[0].replace(/\s+/g, " ").trim(), href: "" });
    }
  }

  // Main text (readability-lite)
  let body = raw
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<nav[\s\S]*?<\/nav>/gi, " ")
    .replace(/<header[\s\S]*?<\/header>/gi, " ")
    .replace(/<footer[\s\S]*?<\/footer>/gi, " ");
  const paras = [];
  for (const pm of body.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)) {
    const t = stripTags(pm[1]);
    if (t.length >= 40) paras.push(t);
    if (paras.length >= 60) break;
  }
  const mainText = paras.join("\n\n") || stripTags(body).slice(0, 6000);

  // List items (for job lists etc.)
  const listItems = [];
  for (const lm of raw.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)) {
    const inner = lm[1];
    const text = stripTags(inner);
    if (text.length < 8 || text.length > 300) continue;
    const a = inner.match(HREF_RE);
    listItems.push({ text, href: a ? absUrl(hrefOf(a), baseUrl) : "" });
    if (listItems.length >= 150) break;
  }

  return { title, metaDesc, tables, links, headings, headingLinks, prices, listItems, mainText };
}

// ------------------------------------------------------------------
// Smart mode
// ------------------------------------------------------------------
function dedupeRows(rows) {
  const seen = new Set();
  return rows.filter((r) => {
    const k = r.join("␟").toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function smartExtract(page, instruction, preset) {
  const text = `${preset || ""} ${instruction || ""}`.toLowerCase();
  const warnings = [];

  const wantsPrices = /price|product|dam|daam|£|\$|shop|buy|sell|listing/.test(text);
  const wantsJobs = /job|career|vacancy|hiring|chakri|kaj|work/.test(text);
  const wantsNews = /news|headline|article|khabar|khobor|story/.test(text);
  const wantsTable = /table|data|row|column/.test(text);
  const wantsLinks = /link|url/.test(text);

  if (wantsPrices && page.prices.length) {
    const rows = dedupeRows(page.prices.map((p) => [p.name, p.price, p.href]));
    return {
      columns: ["Item", "Price", "Link"],
      rows,
      summary: `Found ${rows.length} item(s) with prices on this page.`,
      warnings,
    };
  }

  if (wantsJobs) {
    const jobish = (s) =>
      /job|vacancy|operative|assistant|manager|driver|warehouse|care|nurse|chef|cook|sales|admin|engineer|developer|£|per hour|per annum|full.time|part.time|shift/i.test(s);
    // Rich rows first: list items carry title + company/location/
    // salary text; dedupe by link so each job appears once.
    const byHref = new Map();
    const jobHref = /\/(jobs?|vacancies|job-search|search)\b/i;
    const notJobHref = /career-advice|recruiter|advice|sign-in|login|register|cookie|\/account\//i;
    for (const li of page.listItems) {
      if (!li.href || notJobHref.test(li.href)) continue;
      if (/^(session|cookie|sign in|log in|menu|close)/i.test(li.text)) continue;
      const strong = jobHref.test(li.href) || /£|per hour|per annum|shift|full.time|part.time/i.test(li.text);
      if (!jobish(li.text) || !strong) continue;
      const text = li.text.length > 160 ? li.text.slice(0, 160).trim() : li.text;
      if (!byHref.has(li.href) || text.length > byHref.get(li.href).length) byHref.set(li.href, text);
    }
    let rows = [...byHref.entries()].map(([href, text]) => [text, href]);
    // Merge individual job links found anywhere on the page (many
    // boards render job cards as divs/articles, not list items).
    const seenHref = new Set(rows.map((r) => r[1]));
    for (const l of page.links) {
      if (seenHref.has(l.href) || notJobHref.test(l.href)) continue;
      if (/\/jobs?\/[^/]+\/\d{4,}/.test(l.href) && l.text.length >= 6) {
        rows.push([l.text.slice(0, 160), l.href]);
        seenHref.add(l.href);
      }
    }
    // Individual job pages (…/jobs/<slug>/<id>) before category links.
    rows.sort((a, b) => {
      const score = (r) => (/\/jobs?\/[^/]+\/\d{4,}/.test(r[1]) ? 0 : 1);
      return score(a) - score(b);
    });
    if (rows.length < 3) {
      rows = page.headingLinks
        .filter((h) => h.href && jobish(h.text))
        .map((h) => [h.text, h.href]);
    }
    if (rows.length < 3) {
      rows = page.links.filter((l) => jobish(l.text) || /job|vacanc|career/i.test(l.href)).map((l) => [l.text, l.href]);
    }
    rows = dedupeRows(rows).slice(0, 60);
    if (rows.length) {
      return { columns: ["Job / listing", "Link"], rows, summary: `Found ${rows.length} job-like listing(s).`, warnings };
    }
    warnings.push("No clear job listings found — showing headings instead.");
  }

  if (wantsNews || (!wantsPrices && !wantsTable && !wantsLinks && page.headingLinks.length >= 5)) {
    let rows = page.headingLinks.filter((h) => h.text.length >= 12).map((h) => [h.text, h.href]);
    if (rows.length < 3) rows = page.headings.map((h) => [h.text, ""]);
    rows = dedupeRows(rows).slice(0, 60);
    if (rows.length) {
      return { columns: ["Headline", "Link"], rows, summary: `Found ${rows.length} headline(s).`, warnings };
    }
  }

  if ((wantsTable || true) && page.tables.length) {
    const biggest = page.tables.reduce((a, b) => (b.length > a.length ? b : a));
    const width = Math.max(...biggest.map((r) => r.length));
    const header = biggest[0].length === width ? biggest[0] : null;
    const columns = header ? header.map((h, i) => h || `Column ${i + 1}`) : Array.from({ length: width }, (_, i) => `Column ${i + 1}`);
    const bodyRows = (header ? biggest.slice(1) : biggest).map((r) => {
      const row = r.slice(0, width);
      while (row.length < width) row.push("");
      return row;
    });
    if (bodyRows.length) {
      return {
        columns,
        rows: bodyRows.slice(0, 200),
        summary: `Found a table with ${bodyRows.length} row(s).`,
        warnings,
      };
    }
  }

  if (wantsLinks) {
    const rows = dedupeRows(page.links.map((l) => [l.text, l.href])).slice(0, 150);
    return { columns: ["Link text", "URL"], rows, summary: `Found ${rows.length} link(s).`, warnings };
  }

  if (page.prices.length >= 3) {
    const rows = dedupeRows(page.prices.map((p) => [p.name, p.price, p.href]));
    return { columns: ["Item", "Price", "Link"], rows, summary: `Found ${rows.length} item(s) with prices.`, warnings };
  }

  if (page.listItems.length >= 3) {
    const rows = dedupeRows(page.listItems.map((li) => [li.text, li.href])).slice(0, 80);
    return { columns: ["Item", "Link"], rows, summary: `Found ${rows.length} list item(s).`, warnings };
  }

  // Generic fallback: headings + opening text
  const rows = [];
  if (page.metaDesc) rows.push(["Summary", page.metaDesc]);
  for (const h of page.headings.slice(0, 20)) rows.push([`Heading (H${h.level})`, h.text]);
  const firstParas = page.mainText.split("\n\n").slice(0, 5);
  firstParas.forEach((p, i) => rows.push([`Text ${i + 1}`, p.slice(0, 400)]));
  if (!rows.length) rows.push(["Page", page.mainText.slice(0, 500) || "(no readable text found)"]);
  warnings.push("No table, prices or list found — showing the page's main text. Heavy JavaScript pages may hide data.");
  return {
    columns: ["Section", "Text"],
    rows,
    summary: page.metaDesc || `Read ${page.mainText.length} characters of text from this page.`,
    warnings,
  };
}

// ------------------------------------------------------------------
// AI mode (Gemini) — only when GEMINI_API_KEY secret exists
// ------------------------------------------------------------------
function buildDigest(page) {
  const parts = [];
  parts.push(`TITLE: ${page.title}`);
  if (page.metaDesc) parts.push(`DESCRIPTION: ${page.metaDesc}`);
  if (page.tables.length) {
    parts.push("TABLES:");
    page.tables.slice(0, 3).forEach((t, i) => {
      parts.push(`-- table ${i + 1} --`);
      t.slice(0, 40).forEach((r) => parts.push(r.join(" | ")));
    });
  }
  if (page.prices.length) {
    parts.push("PRICE CANDIDATES:");
    page.prices.slice(0, 40).forEach((p) => parts.push(`${p.name} :: ${p.price} :: ${p.href}`));
  }
  if (page.headingLinks.length) {
    parts.push("HEADINGS:");
    page.headingLinks.slice(0, 40).forEach((h) => parts.push(`${h.text} :: ${h.href}`));
  }
  if (page.listItems.length) {
    parts.push("LIST ITEMS:");
    page.listItems.slice(0, 40).forEach((li) => parts.push(`${li.text} :: ${li.href}`));
  }
  parts.push("MAIN TEXT:");
  parts.push(page.mainText.slice(0, 12000));
  return parts.join("\n").slice(0, DIGEST_CAP);
}

export async function aiExtract(page, instruction, apiKey, fetchFn) {
  const digest = buildDigest(page);
  const prompt =
    `You extract structured data from a web page digest.\n` +
    `User request: ${instruction || "Extract the main useful data as a table."}\n\n` +
    `Return ONLY strict JSON, no markdown fences, in this shape:\n` +
    `{"columns":["..."],"rows":[["...","..."]],"summary":"one short sentence"}\n` +
    `Rules: use only data present in the digest; keep cells short; include URLs when present; max 60 rows.\n\n` +
    `PAGE DIGEST:\n${digest}`;
  const r = await fetchFn(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.1, responseMimeType: "application/json" },
      }),
    }
  );
  if (!r.ok) throw new Error(`gemini ${r.status}`);
  const j = await r.json();
  const txt = j?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
  const clean = txt.replace(/```json|```/g, "").trim();
  const parsed = JSON.parse(clean);
  if (!Array.isArray(parsed.columns) || !Array.isArray(parsed.rows)) throw new Error("bad ai shape");
  const columns = parsed.columns.map((c) => String(c).slice(0, 60)).slice(0, 8);
  const rows = parsed.rows
    .filter((r) => Array.isArray(r))
    .slice(0, 60)
    .map((r) => {
      const row = r.map((c) => String(c ?? "").slice(0, 300));
      while (row.length < columns.length) row.push("");
      return row.slice(0, columns.length);
    });
  return { columns, rows, summary: String(parsed.summary || "").slice(0, 300) };
}

// ------------------------------------------------------------------
// Fetching with redirect re-validation + caps
// ------------------------------------------------------------------
export async function fetchPage(startUrl, fetchFn) {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const v = validateTargetUrl(current);
    if (!v.ok) return { ok: false, code: v.code };
    const host = v.url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!(await resolveAndCheck(host, fetchFn))) return { ok: false, code: "blocked_target" };

    let resp;
    try {
      resp = await fetchFn(v.url.toString(), {
        redirect: "manual",
        headers: {
          "user-agent": UA,
          // Full browser Accept: a narrow "text/html" Accept triggers
          // rate-limiters on some sites (verified: Wikipedia 429 vs 200).
          accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          "accept-language": "en-GB,en;q=0.9,bn;q=0.6",
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (e) {
      const name = e && e.name ? e.name : "";
      return { ok: false, code: name === "TimeoutError" || name === "AbortError" ? "timeout" : "fetch_failed" };
    }

    if ([301, 302, 303, 307, 308].includes(resp.status)) {
      const loc = resp.headers.get("location");
      if (!loc) return { ok: false, code: "fetch_failed" };
      if (hop === MAX_REDIRECTS) return { ok: false, code: "fetch_failed" };
      try {
        current = new URL(loc, v.url).toString();
      } catch {
        return { ok: false, code: "invalid_url" };
      }
      continue;
    }
    if (resp.status === 401 || resp.status === 403 || resp.status === 429) return { ok: false, code: "blocked" };
    if (!resp.ok) return { ok: false, code: "fetch_failed" };

    const ctype = (resp.headers.get("content-type") || "").toLowerCase();
    if (ctype && !ctype.includes("html") && !ctype.includes("xml")) return { ok: false, code: "not_html" };

    let html;
    try {
      const buf = await resp.arrayBuffer();
      if (buf.byteLength > MAX_BYTES) return { ok: false, code: "too_big" };
      html = new TextDecoder("utf-8").decode(buf);
    } catch {
      return { ok: false, code: "fetch_failed" };
    }
    if (!/<html|<!doctype|<body|<title/i.test(html.slice(0, 2000))) return { ok: false, code: "not_html" };
    return { ok: true, html, finalUrl: v.url.toString() };
  }
  return { ok: false, code: "fetch_failed" };
}

// ------------------------------------------------------------------
// Rate limit (KV daily counter)
// ------------------------------------------------------------------
async function checkRateLimit(env, ip) {
  if (!env.SCRAPER_KV) return { ok: true, remaining: null };
  const day = new Date().toISOString().slice(0, 10);
  const key = `rl:${ip}:${day}`;
  let count = 0;
  try {
    count = Number((await env.SCRAPER_KV.get(key)) || 0);
  } catch {
    return { ok: true, remaining: null };
  }
  if (count >= DAILY_LIMIT) return { ok: false, remaining: 0 };
  try {
    await env.SCRAPER_KV.put(key, String(count + 1), { expirationTtl: 172800 });
  } catch {
    /* counter write failure should not block the user */
  }
  return { ok: true, remaining: DAILY_LIMIT - count - 1 };
}

// ------------------------------------------------------------------
// CSV (shared logic; the UI carries the same builder)
// ------------------------------------------------------------------
export function toCsv(columns, rows) {
  const esc = (v) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return "﻿" + [columns, ...rows].map((r) => r.map(esc).join(",")).join("\r\n");
}

// ------------------------------------------------------------------
// Request handling
// ------------------------------------------------------------------
export async function handleScrape(request, env, fetchFn = fetch) {
  let body;
  try {
    body = await request.json();
  } catch {
    return err("bad_request");
  }
  const url = String(body?.url || "").trim();
  const instruction = String(body?.instruction || "").slice(0, 500);
  const preset = String(body?.preset || "").slice(0, 40);
  if (!url) return err("bad_request");

  const v = validateTargetUrl(url);
  if (!v.ok) return err(v.code);

  const ip = request.headers.get("cf-connecting-ip") || "local";
  const rl = await checkRateLimit(env, ip);
  if (!rl.ok) return err("rate_limited", 429);

  const fetched = await fetchPage(v.url.toString(), fetchFn);
  if (!fetched.ok) return err(fetched.code, fetched.code === "blocked" ? 502 : 400);

  const page = extractPage(fetched.html, fetched.finalUrl);
  const warnings = [];
  let mode = "smart";
  let result;

  if (env.GEMINI_API_KEY) {
    try {
      result = await aiExtract(page, instruction || preset, env.GEMINI_API_KEY, fetchFn);
      mode = "ai";
    } catch {
      result = smartExtract(page, instruction, preset);
      warnings.push("AI mode failed for this page — smart extraction used instead.");
    }
  } else {
    result = smartExtract(page, instruction, preset);
    warnings.push("Smart mode: add a free Gemini API key to enable AI extraction (see README).");
  }
  warnings.push(...(result.warnings || []));

  return {
    ok: true,
    mode,
    title: page.title || fetched.finalUrl,
    sourceUrl: fetched.finalUrl,
    columns: result.columns,
    rows: result.rows,
    summary: result.summary,
    linksFound: page.links.length,
    fetchedAt: new Date().toISOString(),
    remainingToday: rl.remaining,
    warnings,
  };
}

const CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; connect-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/scrape" && request.method === "POST") {
      const out = await handleScrape(request, env);
      return json(out, out.ok ? 200 : out.status || 400);
    }
    if (url.pathname === "/api/health") {
      return json({ ok: true, aiMode: Boolean(env.GEMINI_API_KEY), dailyLimit: DAILY_LIMIT });
    }
    if (url.pathname.startsWith("/api/")) return json(err("bad_request", 404), 404);

    const assetResp = await env.ASSETS.fetch(request);
    const headers = new Headers(assetResp.headers);
    headers.set("content-security-policy", CSP);
    headers.set("x-content-type-options", "nosniff");
    headers.set("referrer-policy", "no-referrer");
    return new Response(assetResp.body, { status: assetResp.status, headers });
  },
};
