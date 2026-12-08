# AI Web Scraper

**Paste a public web page link, say what you want — in English or Bangla — and get a clean table you can download as CSV.**

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
[![Runs on: Cloudflare Workers](https://img.shields.io/badge/Runs%20on-Cloudflare%20Workers-orange.svg)](https://workers.cloudflare.com/)
[![Live demo](https://img.shields.io/badge/Live%20demo-try%20it-green.svg)](https://ai-web-scraper.londondreams101010.workers.dev)

**▶ Live demo:** https://ai-web-scraper.londondreams101010.workers.dev

No sign-up, no install, no server to run. It works from a phone browser, and the whole tool runs on Cloudflare's free tier.

---

## What it does

1. Paste the link to a public web page.
2. Tap a preset, or write what you want in plain words (English or Bangla).
3. Get a clean table on screen, with a one-tap **CSV download** (Excel-ready) and a **copy table** button.

**Presets**

| Preset | What you get |
| --- | --- |
| **Product prices** | Product name, price and link from shop listing pages |
| **Job list** | Job titles and links from job boards |
| **News headlines** | Headlines and article links |
| **Table data** | Rows from the page's HTML tables |
| **All links** | Every link on the page, cleaned up |

Prefer words? Type something like *"product name and price"* or *"dam gulo dao"* — the extractor understands common English and Bangla phrasing.

Your past scrapes stay in your own browser's history (localStorage). Nothing you scrape is stored on the server.

## Who it's for

- **Small sellers** comparing prices across shop pages without copying rows by hand
- **Job seekers** turning a job board page into a tidy spreadsheet
- **Students and researchers** pulling tables and headlines out of articles
- Anyone who reads the web on a phone and wants data, not clutter

The interface is English with Bangla hints, and CSV files include a UTF-8 BOM so Bangla text opens correctly in Excel. It was built for users in Bangladesh and the Bangladeshi diaspora first — and works for everyone else too.

## How it works

```
Browser (public/index.html)
   │  POST /api/scrape  { url, instruction, preset }
   ▼
Cloudflare Worker (worker/index.mjs)
   ├─ SSRF guard → fetch one public page (10s timeout, 2MB cap)
   ├─ Extract title, tables, links, headings, prices, main text
   ├─ AI mode (optional): Gemini returns strict JSON table
   └─ Smart mode (default): heuristic extraction, no key needed
```

- **One page at a time.** The Worker fetches exactly the URL you give it — no crawling, no following links around a site.
- **SSRF guard.** Only `http`/`https` on ports 80/443. Localhost, private, loopback, link-local and cloud-metadata addresses are blocked — as literal IPs, as hostnames, in DNS answers (checked via DNS-over-HTTPS), and on every redirect hop (max 3 redirects).
- **Smart mode** (default, no API key): heuristic extraction driven by your preset/instruction — HTML tables become rows, product cards become name + price + link, job lists, headlines, links, or the main article text.
- **AI mode** (optional): when a `GEMINI_API_KEY` secret is set, a compact digest of the page plus your instruction goes to Gemini (`gemini-2.5-flash`, free tier), which returns a strict JSON table. If the AI call fails, the tool automatically falls back to smart mode.
- **Privacy:** scraped content is never logged or stored server-side. The only server-side state is a per-IP daily counter in Cloudflare KV (30 scrapes/day on the public demo). History lives in your browser only.
- **Headers:** CSP, `nosniff` and `no-referrer` on all responses.

## Honest limits

- **Public pages only.** Pages behind a login, and sites with bot protection (many big shops and job boards), will refuse the Worker. The tool tells you plainly when that happens.
- **JavaScript-heavy pages** may hide their data from a plain fetch, so some items can be missed.
- **One page per scrape.** There is no multi-page crawling, pagination, or form filling.
- **Smart mode is heuristic.** Pairing a product name with the right price is best-effort; AI mode is more accurate on messy pages.
- **Free-tier caps.** The public demo allows 30 scrapes per IP per day, which keeps it inside Cloudflare's and Gemini's free quotas. Self-hosted copies can change the cap.
- Please respect each site's terms of use and `robots.txt`. This tool reads a page the way a browser would; it is not a way around paywalls or access controls.

## Quick start — use the demo

Just open the live demo and paste a link:

**https://ai-web-scraper.londondreams101010.workers.dev**

Try it with a public product listing, a jobs page, or a news index, then download the CSV.

## Deploy your own

You need a free Cloudflare account. The Worker is a single file with no build step.

1. Clone this repository.
2. Create a KV namespace for the daily counter (optional but recommended — without it, rate limiting is disabled):

   ```bash
   npx wrangler kv namespace create SCRAPER_KV
   ```

3. Add a `wrangler.toml` (adjust names/ids to your account):

   ```toml
   name = "ai-web-scraper"
   main = "worker/index.mjs"
   compatibility_date = "2026-01-01"

   [assets]
   directory = "./public"
   binding = "ASSETS"
   run_worker_first = true

   [[kv_namespaces]]
   binding = "SCRAPER_KV"
   id = "<your-kv-namespace-id>"
   ```

4. Deploy:

   ```bash
   npx wrangler deploy
   ```

5. *(Optional)* Enable AI mode with a free Gemini key from [Google AI Studio](https://aistudio.google.com/) ("Get API key" — no payment method needed for the free tier):

   ```bash
   npx wrangler secret put GEMINI_API_KEY
   ```

   Never commit the key to git or paste it into chat. Without it, the tool runs in smart mode.

## Tests

19 unit tests cover extraction (tables, product cards, eBay-style listings, Bangla instructions), CSV escaping, the SSRF guard (redirect-to-private and DNS-to-private blocking), AI-mode parsing and fallback, and the daily rate limit.

```bash
node --test tests/scraper.test.mjs
```

Test fixtures live in `tests/fixtures/`. The Worker code is written to be unit-testable without Cloudflare: extraction functions are pure, and `handleScrape` accepts an injected fetch.

## Project layout

```
worker/index.mjs   Worker API + extraction logic (unit-testable)
public/index.html  Single self-contained UI page, no build step
tests/             Unit tests + HTML fixtures
NOTICE.md          Attribution for the project that inspired this one
```

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Bug reports with the page URL you tried (public pages only, please) are the most helpful thing you can send.

## License and credit

Licensed under the [Apache License 2.0](LICENSE).

Inspired by the Web Scraping AI Agent in [Shubhamsaboo/awesome-llm-apps](https://github.com/Shubhamsaboo/awesome-llm-apps) (Apache-2.0). This is an original implementation — no code was copied. See [NOTICE.md](NOTICE.md).
