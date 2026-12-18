# Feature: People's Bank — WAF block page and cookie-banner junk (102)

## Status
- [x] Spec drafted
- [ ] Spec reviewed
- [x] Implementation started
- [x] Tests written
- [ ] Done

## Purpose
On 2026-12-17 the People's Bank scraper returned 0 offers from every category,
with each category fetch logged as "ok". The site sits behind an F5 BIG-IP web
application firewall. It answers cloud IPs, GitHub Actions runners included,
with a 245-byte "Request Rejected" page and **HTTP 200**. `fetchHtml` only
throws on a non-2xx status, so the scraper parsed the block page as an empty
listing. Because the bank returned 0 offers, the crawler skipped expiry for it,
and the 186 offers from the last good crawl (2026-12-16) stay live and go stale.

Two of those stored offers are not offers at all: the site's cookie-consent
banner ("Your Privacy is Important to Us") and the installments page's
"General Merchants" section heading. The heading fallback ingested both, and
spec 094's denylist does not include either.

## Scope

### In Scope
- Detect the WAF block page in `crawler/scrapers/peoples_bank.ts`.
- Re-fetch a blocked page through the existing scraping proxy
  (`fetchHtmlWithProxyFallback`, spec 053/078; Bright Data Web Unlocker, locked
  to Sri Lankan exit nodes), as BoC, ComBank and NTB already do.
- Record a block that the proxy can't get past as a **failed** category, not a
  category with 0 offers.
- Add the two junk headings to `KNOWN_NAV_HEADINGS`. Skip any heading whose
  text is cookie-consent copy.
- Add a migration that deletes the junk documents already stored.

### Out of Scope
- Reaching the site without a proxy (rotating user agents, solving the F5
  JavaScript challenge).
- Changing the crawler's "skip expiry on 0 offers" safety rule.
- Proxy fallback for timeouts and 5xx errors. Those keep spec 096's
  direct-retry behaviour.

## Data Contract
References: `specs/data/offer.schema.ts` — `ScrapedOfferSchema`, `OfferSchema` (no changes).

## Design
- `isWafBlockPage(html)` matches `<title>Request Rejected</title>` or
  "The requested URL was rejected".
- `timedFetch` calls `fetchHtml` directly. Only when the response is the block
  page does it call `fetchHtmlWithProxyFallback(url, "peoples_bank", …)`, with a
  direct-fetch callback that rejects with `WafBlockedError`, so the proxy layer
  logs why it was used.
- A block page coming back through the proxy throws `WafBlockedError`.
- `isRetryableError` returns false for `WafBlockedError` and for "no proxy
  provider is configured". Asking again from the same IP gets the same page.
- Proxy cost: about 15 listing pages a day, plus detail pages within spec 096's
  6-minute budget. These requests are billed to Bright Data only while the site
  is blocking.

## Acceptance Criteria
- [x] AC1: A listing page that comes back as the WAF block page is re-fetched through `fetchHtmlWithProxyFallback` with bank `peoples_bank`.
- [x] AC2: The proxy's response is parsed like a direct response, and its offers are returned.
- [x] AC3: Pages that are not blocked never call the proxy.
- [x] AC4: A block page from the proxy, or a block with no proxy configured, fails that category without retrying. It shows up in the "categories failed" warning, not as 0 offers.
- [x] AC5: The heading fallback skips "Your Privacy is Important to Us" and "General Merchants" (case-insensitive denylist).
- [x] AC6: The heading fallback skips any heading whose first paragraph is cookie-consent copy ("we use cookies", "cookie preferences", "accept all cookies"), whatever the heading says.
- [x] AC7: `scripts/migrate-remove-peoples-bank-cookie-junk.ts` deletes peoples_bank documents whose merchant is exactly one of the two headings, or whose description is cookie-consent copy. A re-run matches 0.

## Test Cases

| Test | Type | AC |
|------|------|----|
| isWafBlockPage detects the F5 page and not a normal listing | unit | AC1 |
| a blocked listing page is re-fetched through the proxy and parsed | unit | AC1, AC2 |
| unblocked pages never touch the proxy | unit | AC3 |
| a block page from the proxy too fails the category | unit | AC4 |
| with no proxy configured a blocked category fails once, with no retry | unit | AC4 |
| isRetryableError: WAF blocks and missing proxies are not retried | unit | AC4 |
| drops the cookie banner and General Merchants heading, keeps the real offer | unit | AC5, AC6 |
| isCookieBannerText matches consent copy only | unit | AC6 |
| migration deletes the two junk docs; exact-match only; no-op at 0 | unit | AC7 |

Tests: `crawler/scrapers/peoples_bank.test.ts`, `scripts/migrate-remove-peoples-bank-cookie-junk.test.ts`.

## Edge Cases
- No Bright Data credentials in the crawler environment: blocked categories fail
  loudly, so the crawl log shows "N/15 categories failed". Expiry is still
  skipped, as before.
- The firewall blocks only some requests: only the blocked ones go through the proxy.
- A real merchant named e.g. "General Merchants Hardware": the match is
  exact, so it is kept.

## Documentation Impact
- No architecture or env-var changes: People's Bank uses the existing proxy
  providers and `PROXY_BANK_MAP`.

**GitHub Issue**: none (reported in chat, 2026-12-18)
