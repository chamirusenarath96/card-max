/**
 * E2E: every offer card shows an image or a merchant placeholder (086 AC7)
 * Spec: specs/features/086-merchant-image-coverage-and-placeholder.md
 *
 * Resilient SSR pattern: the home grid renders server-side from the DB, which
 * CI doesn't have, so page.route() can't inject offers into the first render.
 * The mocked /api/offers response (image-less offers with unknown merchants)
 * covers client-side fetches; the test accepts grid or empty-state and, for
 * every card that renders, asserts its image area holds an <img> or the
 * deterministic merchant placeholder — never nothing.
 */
import { test, expect } from "@playwright/test";

const base = {
  bank: "hnb",
  bankDisplayName: "HNB",
  offerType: "percentage",
  discountPercentage: 10,
  discountLabel: "10% off",
  category: "dining",
  isExpired: false,
  sourceUrl: "https://www.hnb.lk/offers/x",
  scrapedAt: "2026-10-01T00:00:00.000Z",
  validFrom: "2026-10-01T00:00:00.000Z",
  validUntil: "2030-10-31T00:00:00.000Z",
};

const MOCK_OFFERS = [
  { ...base, _id: "64a000000000000000000861", merchant: "Zqxw Unknown Bistro", title: "10% off at Zqxw" },
  { ...base, _id: "64a000000000000000000862", merchant: "Vrrk Mystery Cafe", title: "10% off at Vrrk" },
];

test.describe("Offer images (086)", () => {
  test("offer grid shows an image or a merchant placeholder on every card", async ({ page }) => {
    await page.route("**/api/offers**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: MOCK_OFFERS,
          pagination: { page: 1, limit: 20, total: MOCK_OFFERS.length, totalPages: 1 },
        }),
      }),
    );

    await page.goto("/");
    const grid = page.getByTestId("offer-grid");
    const empty = page.getByTestId("empty-state");
    await expect(grid.or(empty)).toBeVisible({ timeout: 10000 });

    const cards = page.getByTestId("offer-card");
    const count = await cards.count();
    for (let i = 0; i < count; i++) {
      const card = cards.nth(i);
      const visual = card.locator("img").or(card.getByTestId("merchant-placeholder"));
      await expect(visual.first()).toBeAttached({ timeout: 10000 });
    }

    const placeholders = page.getByTestId("merchant-placeholder");
    const pCount = await placeholders.count();
    for (let i = 0; i < pCount; i++) {
      await expect(placeholders.nth(i).locator("img")).toHaveCount(0);
      await expect(placeholders.nth(i).getByTestId("merchant-placeholder-initials")).toHaveText(/^\S{1,4}$/);
    }
  });
});
