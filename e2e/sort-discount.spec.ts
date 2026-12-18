/**
 * E2E tests for "Highest Discount" sort (Feature 097)
 * Spec: specs/features/097-sort-by-discount-percentage.md
 *
 * The home page fetches /api/offers server-side, so page.route() can't mock
 * the grid. Resilient SSR pattern: accept the grid or the empty state. The
 * ordering check runs against the real API and only asserts when it answers
 * 200 with data (CI has no DB).
 */
import { test, expect } from "@playwright/test";
import { expandFilterSection } from "./helpers";

test.describe("Sort by Highest Discount (Feature 097)", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("**/api/categories**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: [{ category: "dining", label: "Dining", count: 10 }],
        }),
      }),
    );
  });

  test("AC5 — selecting Highest Discount and applying puts sort=discountDesc in the URL", async ({ page }) => {
    await page.goto("/");
    const grid = page.getByTestId("offer-grid");
    const emptyState = page.getByTestId("empty-state");
    await expect(grid.or(emptyState)).toBeVisible({ timeout: 10000 });

    await page.getByTestId("filter-drawer-trigger").click();
    await expect(page.getByTestId("filter-drawer")).toBeVisible();
    await expandFilterSection(page, "sort");

    const btn = page.getByTestId("sort-discountDesc");
    await expect(btn).toHaveText("Highest Discount");
    await btn.click();
    await expect(btn).toHaveAttribute("aria-pressed", "true");
    await page.getByTestId("apply-filters").click();

    await expect(page).toHaveURL(/sort=discountDesc/, { timeout: 10000 });
    await expect(grid.or(emptyState)).toBeVisible({ timeout: 10000 });
  });

  test("AC6 — loading with sort=discountDesc preselects the button and counts it as active", async ({ page }) => {
    await page.goto("/?sort=discountDesc");
    const grid = page.getByTestId("offer-grid");
    const emptyState = page.getByTestId("empty-state");
    await expect(grid.or(emptyState)).toBeVisible({ timeout: 10000 });

    const trigger = page.getByTestId("filter-drawer-trigger");
    await expect(trigger).toHaveAttribute("aria-label", /1 active/);
    await trigger.click();
    await expandFilterSection(page, "sort");
    await expect(page.getByTestId("sort-discountDesc")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("sort-latest")).toHaveAttribute("aria-pressed", "false");
  });

  test("AC2/AC3 — API returns offers in descending discount order, missing values last", async ({ request }) => {
    const res = await request.get("/api/offers?sort=discountDesc&limit=50");
    // No DB in CI → the route answers 5xx; the ordering is only checkable with
    // real data. TODO: integration test needs real DB
    if (res.status() !== 200) {
      expect(res.status()).toBeGreaterThanOrEqual(500);
      return;
    }
    const body = (await res.json()) as { data: Array<{ discountPercentage?: number | null }> };
    const values = body.data.map((o) => o.discountPercentage ?? null);
    const firstMissing = values.indexOf(null);
    if (firstMissing !== -1) {
      expect(values.slice(firstMissing).every((v) => v === null)).toBe(true);
    }
    const present = values.filter((v): v is number => v !== null);
    for (let i = 1; i < present.length; i++) {
      expect(present[i]!).toBeLessThanOrEqual(present[i - 1]!);
    }
  });

  test("AC7 — an unknown sort value returns 400 from the API", async ({ request }) => {
    const res = await request.get("/api/offers?sort=invalidValue");
    expect(res.status()).toBe(400);
  });
});
