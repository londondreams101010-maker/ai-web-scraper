# Contributing

Thanks for your interest in AI Web Scraper. This is a small, free tool — contributions of any size are welcome.

## Reporting bugs

Please open an issue using the **Bug report** template. The most helpful reports include:

- The public page URL you tried to scrape (public pages only — never share URLs that need your login)
- Which preset or instruction you used
- What you expected, and what actually happened
- Whether the demo said "AI mode" or "Smart mode"

Note: some sites refuse automated fetching (bot protection, login walls). That is a known limit of the tool, not a bug — but if a plain public page extracts badly, that is exactly the kind of report we want.

## Suggesting features

Open an issue with the **Feature request** template. Describe the page or task you are trying to handle — real examples help more than abstract requests.

## Running the tests

You need Node.js (v20+). There are no dependencies to install.

```bash
node --test tests/scraper.test.mjs
```

All 19 tests should pass. If you change extraction logic, please add or update a test, and add an HTML fixture under `tests/fixtures/` when the change is about a new page shape.

## Pull requests

1. Fork the repository and create a branch from `main`.
2. Keep changes small and focused — one fix or feature per PR.
3. Make sure `node --test tests/scraper.test.mjs` passes.
4. Describe what changed and why, and link the related issue if there is one.

A few project rules:

- **Safety first:** do not weaken the SSRF guard (private/metadata address blocking, redirect and DNS checks). Changes there need tests.
- **No secrets in code or commits.** API keys belong in Worker secrets (`wrangler secret put`), never in the repository.
- **No server-side storage of scraped content.** History stays in the browser; the only server state is the daily rate-limit counter.
- **Keep it free-tier friendly.** The tool is designed to run at £0 on Cloudflare's and Gemini's free tiers.
- Respect sites' terms: this project reads public pages one at a time and is not a paywall or login bypass.

## Licence

By contributing, you agree that your contributions are licensed under the Apache License 2.0, the same licence as this project.
