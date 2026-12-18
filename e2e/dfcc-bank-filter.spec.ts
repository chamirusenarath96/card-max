/**
 * E2E: the DFCC Bank filter (spec 091 AC12).
 * Spec: specs/features/091-dfcc-bank-scraper.md
 *
 * Resilient SSR pattern: the home grid is fetched server-side and CI has no
 * DB, so a `page.route` mock of /api/offers cannot reach it and the grid may
 * render the empty state. The URL, chip state and heading are deterministic
 * either way; the "every card is DFCC" check only runs when cards render.
 */
import { test, expect } from "@playwright/test";
import { expandFilterSection } from "./helpers";

test.describe("DFCC Bank filter (spec 091)", () => {
  test("the bank filter lists DFCC Bank and applying it filters to DFCC", async ({ page }) => {
    await page.goto("/");
    await expect(
      page.getByTestId("offer-grid").or(page.getByTestId("empty-state")),
    ).toBeVisible({ timeout: 10_000 });

    await page.getByTestId("filter-drawer-trigger").click();
    await expect(page.getByTestId("filter-drawer")).toBeVisible();
    await expandFilterSection(page, "bank");

    const chip = page.getByTestId("bank-filter-dfcc_bank");
    await expect(chip).toHaveText(/DFCC Bank/);
    await chip.click();
    await expect(chip).toHaveAttribute("aria-pressed", "true");

    await page.getByTestId("apply-filters").click();
    await page.waitForURL((url) => url.searchParams.getAll("bank").includes("dfcc_bank"), {
      timeout: 15_000,
    });

    expect(new URL(page.url()).searchParams.getAll("bank")).toEqual(["dfcc_bank"]);
    await expect(page.getByTestId("offer-list-heading")).toHaveText("DFCC Bank Offers");

    await expect(
      page.getByTestId("offer-grid").or(page.getByTestId("empty-state")),
    ).toBeVisible({ timeout: 10_000 });
    const cardBanks = await page
      .getByTestId("offer-card")
      .evaluateAll((cards) => cards.map((c) => c.getAttribute("data-bank")));
    for (const bank of cardBanks) {
      expect(bank).toBe("dfcc_bank");
    }
  });

  test("a direct ?bank=dfcc_bank URL renders the DFCC heading", async ({ page }) => {
    await page.goto("/?bank=dfcc_bank");
    await expect(page.getByTestId("offer-list-heading")).toHaveText("DFCC Bank Offers");
    await expect(
      page.getByTestId("offer-grid").or(page.getByTestId("empty-state")),
    ).toBeVisible({ timeout: 10_000 });
  });
});
