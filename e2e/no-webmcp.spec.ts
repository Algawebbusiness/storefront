/**
 * A browser without WebMCP (docs/specs/webmcp.md §7, criterion 4): the shop
 * renders, `document.modelContext` is absent and nothing throws.
 */
import { expect, test } from "@playwright/test";
import { CHANNEL, listedProductSlugs, watchErrors } from "./helpers";

test("shop pages render without WebMCP and without errors", async ({ page }) => {
	const errors = watchErrors(page);
	const slugs = await listedProductSlugs(page);
	expect(slugs.length).toBeGreaterThan(0);

	for (const path of [
		`/${CHANNEL}`,
		`/${CHANNEL}/products/${encodeURIComponent(slugs[0]!)}`,
		`/${CHANNEL}/cart`,
	]) {
		await page.goto(path);
		await expect(page.getByTestId("CartNavItem")).toBeVisible();
		await page.waitForLoadState("networkidle");
		expect(await page.evaluate(() => "modelContext" in document)).toBe(false);
	}
	expect(errors).toEqual([]);
});
