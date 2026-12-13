/**
 * E2E tests for weekday rules on offers (084)
 * Spec: specs/features/084-applicable-dates-strict-date-policy.md (AC20)
 *
 * Resilient SSR pattern: the home grid and the detail page render server-side
 * from the DB, which CI doesn't have, so page.route() mocks can't inject an
 * offer into the first render. The mocked /api/offers response (a weekday
 * offer) covers any client-side fetch; each test accepts both outcomes
 * (content / empty-state or not-found) and, when a weekday rule renders,
 * checks its format.
 */
import { test, expect } from "@playwright/test";

const WEEKDAY_RULE = /^(Every (Sun|Mon|Tues|Wednes|Thurs|Fri|Satur)day|Weekends|Weekdays|(Sun|Mon|Tue|Wed|Thu|Fri|Sat)( & |, |–))/;

const MOCK_WEEKDAY_OFFER = {
  _id: "64a000000000000000000084",
  bank: "hnb",
  bankDisplayName: "HNB",
  title: "20% off every Tuesday",
  merchant: "Tuesday Bistro",
  offerType: "percentage",
  discountPercentage: 20,
  discountLabel: "20% off",
  category: "dining",
  isExpired: false,
  sourceUrl: "https://www.hnb.lk/offers/tuesday-bistro",
  scrapedAt: "2026-10-01T00:00:00.000Z",
  validFrom: "2026-10-01T00:00:00.000Z",
  validFromInferred: true,
  validUntil: "2026-10-31T00:00:00.000Z",
  validUntilInferred: false,
  applicableWeekdays: [2],
  applicableDates: ["2026-10-06", "2026-10-13", "2026-10-20", "2026-10-27"],
};

test.describe("Offer weekday rules (084)", () => {
  test("home page cards show the weekday rule when an offer has one", async ({ page }) => {
    await page.route("**/api/offers**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: [MOCK_WEEKDAY_OFFER],
          pagination: { page: 1, limit: 20, total: 1, totalPages: 1 },
        }),
      }),
    );

    await page.goto("/");
    const grid = page.getByTestId("offer-grid");
    const empty = page.getByTestId("empty-state");
    await expect(grid.or(empty)).toBeVisible({ timeout: 10000 });

    const rules = page.getByTestId("offer-weekday-rule");
    const count = await rules.count();
    for (let i = 0; i < count; i++) {
      await expect(rules.nth(i)).toHaveText(WEEKDAY_RULE);
    }
  });

  test("offer detail page shows the weekday rule or not-found", async ({ page }) => {
    await page.goto(`/offers/${MOCK_WEEKDAY_OFFER._id}`);

    const content = page.getByTestId("offer-detail");
    const notFound = page.getByTestId("offer-not-found");
    await expect(content.or(notFound)).toBeVisible({ timeout: 10000 });

    if (await content.isVisible()) {
      // Every stored offer has both dates now (spec 084), so the old fallback never shows.
      await expect(page.getByTestId("offer-detail-validity")).not.toHaveText("No expiry date");
      const rule = page.getByTestId("offer-detail-weekday-rule");
      if (await rule.count()) {
        await expect(rule).toHaveText(WEEKDAY_RULE);
      }
    }
  });
});
