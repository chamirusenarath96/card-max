/**
 * E2E regression tests for the People's Bank filter (spec 096, issue #227).
 * Spec: specs/features/096-peoples-bank-filter-desktop.md
 *
 * Root causes (see the spec's Notes):
 *  1. The home page kept its own bank-label map with no `peoples_bank` entry, so
 *     a working People's Bank filter rendered the heading "Bank Offers".
 *  2. A chip clicked while its accordion section was still expanding could lose
 *     the click: focusing it scrolled the `overflow: hidden` content, moving the
 *     chip out from under the pointer. `applyBanks()` deliberately clicks right
 *     after expanding the section, so it reproduces that race on mobile.
 * These tests drive the real filter drawer at desktop and mobile widths and
 * assert the URL, chip state, heading and (when the grid has data) that every
 * card belongs to the selected banks.
 *
 * Resilient SSR pattern: the grid is fetched server-side and CI has no DB, so
 * the grid may render the empty state. URL, chip and heading checks are
 * deterministic either way; card checks only run when cards render.
 */
import { test, expect, type Page } from "@playwright/test";
import { expandFilterSection } from "./helpers";

async function applyBanks(page: Page, banks: string[]) {
  await page.goto("/");
  await expect(
    page.getByTestId("offer-grid").or(page.getByTestId("empty-state")),
  ).toBeVisible({ timeout: 10_000 });

  await page.getByTestId("filter-drawer-trigger").click();
  await expect(page.getByTestId("filter-drawer")).toBeVisible();
  await expandFilterSection(page, "bank");

  for (const bank of banks) {
    const chip = page.getByTestId(`bank-filter-${bank}`);
    await chip.click();
    await expect(chip).toHaveAttribute("aria-pressed", "true");
  }
  await page.getByTestId("apply-filters").click();
  await page.waitForURL((url) => url.searchParams.getAll("bank").length === banks.length, {
    timeout: 15_000,
  });
}

async function expectOnlyBanks(page: Page, banks: string[]) {
  await expect(
    page.getByTestId("offer-grid").or(page.getByTestId("empty-state")),
  ).toBeVisible({ timeout: 10_000 });
  const cardBanks = await page
    .getByTestId("offer-card")
    .evaluateAll((cards) => cards.map((c) => c.getAttribute("data-bank")));
  for (const bank of cardBanks) {
    expect(banks).toContain(bank);
  }
}

async function expectChipPressedAfterReopen(page: Page, bank: string) {
  await page.getByTestId("filter-drawer-trigger").click();
  await expect(page.getByTestId("filter-drawer")).toBeVisible();
  await expandFilterSection(page, "bank");
  await expect(page.getByTestId(`bank-filter-${bank}`)).toHaveAttribute("aria-pressed", "true");
}

for (const { label, viewport } of [
  { label: "desktop 1280×800", viewport: { width: 1280, height: 800 } },
  { label: "mobile 375×812", viewport: { width: 375, height: 812 } },
]) {
  test.describe(`People's Bank filter — ${label} (spec 096)`, () => {
    test.use({ viewport });

    test("applying People's Bank updates the URL, heading and chip state", async ({ page }) => {
      await applyBanks(page, ["peoples_bank"]);

      expect(new URL(page.url()).searchParams.getAll("bank")).toEqual(["peoples_bank"]);
      await expect(page.getByTestId("offer-list-heading")).toHaveText("People's Bank Offers");
      await expectOnlyBanks(page, ["peoples_bank"]);
      await expectChipPressedAfterReopen(page, "peoples_bank");
    });

    test("People's Bank + HNB sends both values and shows only those banks", async ({ page }) => {
      await applyBanks(page, ["peoples_bank", "hnb"]);

      expect(new URL(page.url()).searchParams.getAll("bank")).toEqual(["peoples_bank", "hnb"]);
      await expect(page.getByTestId("offer-list-heading")).toHaveText("Filtered Offers");
      await expectOnlyBanks(page, ["peoples_bank", "hnb"]);
    });
  });
}

test("a malformed bank value in the URL does not crash the page (spec 096 edge case)", async ({
  page,
}) => {
  await page.goto("/?bank=peoples%27bank");
  await expect(page.getByTestId("offer-list-heading")).toHaveText("Filtered Offers");
  await expect(
    page.getByTestId("offer-grid").or(page.getByTestId("empty-state")),
  ).toBeVisible({ timeout: 10_000 });
});
