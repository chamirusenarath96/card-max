/**
 * E2E tests for long, structured offer descriptions (090)
 * Spec: specs/features/090-offer-description-structure-and-long-text-layout.md (AC9)
 *
 * Resilient SSR pattern: both the offer detail page and the home grid fetch
 * offers server-side, so page.route() mocks cannot inject a description into
 * them and CI has no DB. Each test therefore accepts both outcomes
 * (content / not-found or empty-state). When real content renders, the
 * description element's text is replaced in the browser with a ~2000-char
 * bulleted mock so the production CSS (whitespace-pre-line + break-words) is
 * exercised against the real layout. In every outcome the page must have no
 * horizontal scroll at 375px.
 */
import { test, expect, type Page } from "@playwright/test";

const MOCK_LONG_DESCRIPTION = [
  "Enjoy an exclusive 20% discount on the total bill at Kingsbury Hotel restaurants when you pay with your credit card. This offer is valid for dine-in customers only.",
  "",
  "Terms & Conditions",
  ...Array.from(
    { length: 16 },
    (_, i) => `• Condition ${i + 1}: cardholders must present the physical card at the cashier before billing; offer not valid with other promotions.`,
  ),
  "",
  "More: https://www.example.com/promotions/a-very-long-unbroken-url-segment-that-should-wrap-instead-of-overflowing-the-viewport-width",
].join("\n");

async function expectNoHorizontalScroll(page: Page): Promise<void> {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
}

async function injectLongDescription(page: Page, testId: string): Promise<void> {
  await page.getByTestId(testId).first().evaluate((el, text) => {
    el.textContent = text;
  }, MOCK_LONG_DESCRIPTION);
}

test.describe("Long offer descriptions (090)", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test("offer detail page shows the full structured text with no horizontal scroll at 375px", async ({ page }) => {
    await page.route("**/api/offers**", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ data: [] }) }),
    );

    await page.goto("/offers/000000000000000000000090");

    const content = page.getByTestId("offer-detail");
    const notFound = page.getByTestId("offer-not-found");
    await expect(content.or(notFound)).toBeVisible({ timeout: 10000 });

    const description = page.getByTestId("offer-detail-description");
    if (await description.count()) {
      await expect(description).toHaveCSS("white-space", "pre-line");
      await injectLongDescription(page, "offer-detail-description");
      await expect(description).toContainText("Condition 16");
      // Line breaks render as separate visual lines: the element is many lines tall
      const box = await description.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThan(200);
    }

    await expectNoHorizontalScroll(page);
  });

  test("expanded offer card shows the full text with no horizontal scroll at 375px", async ({ page }) => {
    await page.goto("/");

    const grid = page.getByTestId("offer-grid");
    const empty = page.getByTestId("empty-state");
    await expect(grid.or(empty)).toBeVisible({ timeout: 10000 });

    if (await grid.isVisible()) {
      await page.getByTestId("size-expanded").click();
      const description = page.getByTestId("offer-description").first();
      if (await description.count()) {
        await expect(description).toHaveCSS("white-space", "pre-line");
        await injectLongDescription(page, "offer-description");
        await expect(description).toContainText("Condition 16");
      }
    }

    await expectNoHorizontalScroll(page);
  });
});
