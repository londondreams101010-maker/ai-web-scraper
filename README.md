# AI Web Scraper

Paste a public web page link, say what you want (Bangla or English),
get a clean table + CSV download. Phone-first, free to run.

**Live:** https://ai-web-scraper.londondreams101010.workers.dev

## How it works

1. You paste a public URL and either tap a preset (Product prices,
   Job list, News headlines, Table data, All links) or write what to
   extract in plain words.
2. A Cloudflare Worker fetches that one page server-side (browser-like
   user agent, 10s timeout, 2MB cap, max 3 redirects, each redirect
   re-checked against the SSRF guard).
3. The Worker extracts the title, tables, links, headings, prices and
   main text, then returns a table:
   - **AI mode** (when the `GEMINI_API_KEY` Worker secret is set): a
     compact digest + your instruction goes to Gemini
     (`gemini-2.5-flash`, free tier), which returns strict JSON.
   - **Smart mode** (default, no key): heuristic extraction driven by
     the preset/instruction keywords — tables → rows, product cards →
     name + price + link, job lists, headlines, links, or main text.
4. The page shows the table, a summary, CSV download (Excel-ready,
   UTF-8 BOM so Bangla text opens correctly), and a copy-table
   button. Past scrapes are kept in the browser's localStorage only —
   nothing is stored server-side except a per-IP daily counter
   (30 scrapes/day free limit) in KV.

## Safety

- SSRF guard: http/https only, ports 80/443 only, localhost and
  private/loopback/link-local/metadata addresses blocked (literal
  IPs, hostnames, DNS answers via DNS-over-HTTPS, and every redirect
  hop).
- CSP + nosniff + no-referrer headers on all pages.
- No scraped content is logged or stored server-side.

## Honest limits

- Public pages only. Login walls and bot protection (many big shops
  and job boards) will refuse the Worker — the tool says so plainly.
- Heavy JavaScript pages may hide data; results can miss items.
- Respect each site's terms; the tool reads one page at a time.
- Free tiers: Cloudflare Workers/KV free plan and, in AI mode,
  Gemini's free quota. The 30/day cap keeps usage inside free limits.

## Enable AI mode (free Gemini key)

1. Get a free key from Google AI Studio (aistudio.google.com →
   "Get API key"). No payment method needed for the free tier.
2. Set it as a Worker secret named `GEMINI_API_KEY` on the
   `ai-web-scraper` Worker (Cloudflare dashboard → Workers →
   ai-web-scraper → Settings → Variables and Secrets), or via the
   API. Never paste the key into chat or commit it to this repo.
3. Reload the tool — the badge switches to "AI mode ready" and
   results come from Gemini, with smart mode as automatic fallback.

## Develop / deploy

```
node --test tests/scraper.test.mjs   # 18 unit tests
python3 deploy-cloudflare.py         # deploy Worker + public/ assets
```

Layout: `worker/index.mjs` (API + extraction, unit-testable),
`public/index.html` (single self-contained UI page, no build step),
`tests/` (fixtures + tests), `deploy-cloudflare.py`.

## Credit

Inspired by the Web Scraping AI Agent in
[Shubhamsaboo/awesome-llm-apps](https://github.com/Shubhamsaboo/awesome-llm-apps)
(Apache-2.0). This is an original implementation; see NOTICE.md.
