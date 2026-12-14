/**
 * WebMCP page tools in a browser that has WebMCP (docs/specs/webmcp.md §6, §7).
 *
 * Runs against a storefront built with NEXT_PUBLIC_WEBMCP_ENABLED=true. With
 * E2E_EXPECT_WEBMCP=false it checks a build with the flag off instead: the
 * browser has the API, but the storefront registers nothing.
 */
import { expect, test, type Page } from "@playwright/test";
import {
	CHANNEL,
	listedProductSlugs,
	runTool,
	STORE_TOOLS,
	toolNames,
	waitForStoreTools,
	watchErrors,
} from "./helpers";

const expectWebMcp = process.env.E2E_EXPECT_WEBMCP !== "false";

interface Variant {
	variantId: string;
	name: string;
	inStock: boolean;
}
interface Product {
	name: string;
	slug: string;
	url: string;
	variants: Variant[];
}
interface CartLine {
	lineId: string;
	variantId: string;
	quantity: number;
}
interface Cart {
	empty: boolean;
	itemCount: number;
	lines: CartLine[];
}
interface ToolError {
	error: { code: string; message: string; path?: string };
}

const cartBadge = (page: Page) => page.getByTestId("CartNavItem");

/** A listed product with a variant in stock, opened on its own page. */
async function openBuyableProduct(page: Page): Promise<{ product: Product; variant: Variant }> {
	const slugs = await listedProductSlugs(page);
	expect(slugs.length, "the product listing shows products").toBeGreaterThan(0);
	await waitForStoreTools(page);
	for (const slug of slugs.slice(0, 8)) {
		const product = await runTool<Product>(page, "get_product", { slug });
		const variant = product.variants?.find((v) => v.inStock);
		if (variant) {
			await page.goto(`/${CHANNEL}/products/${encodeURIComponent(slug)}`);
			await waitForStoreTools(page);
			return { product, variant };
		}
	}
	throw new Error("no listed product has a variant in stock");
}

test.describe("WebMCP enabled", () => {
	test.skip(!expectWebMcp, "E2E_EXPECT_WEBMCP=false: checking a build with WebMCP off");

	test("registers the store tools; catalog tools answer", async ({ page }) => {
		const errors = watchErrors(page);
		await page.goto(`/${CHANNEL}`);
		await waitForStoreTools(page);

		const info = await runTool(page, "get_store_info");
		expect(info).toHaveProperty("name");

		const categories = await runTool<{ categories: unknown[] }>(page, "list_categories");
		expect(Array.isArray(categories.categories)).toBe(true);

		const { product } = await openBuyableProduct(page);
		expect(product.url).toContain(`/${CHANNEL}/products/`);

		const query = product.name.split(/\s+/)[0] ?? product.name;
		const search = await runTool<{ query: string; results: Array<{ slug: string }>; more: boolean }>(
			page,
			"search_products",
			{ query },
		);
		expect(search.query).toBe(query);
		expect(Array.isArray(search.results)).toBe(true);
		expect(typeof search.more).toBe("boolean");
		// Saleor answers from its search index; an instance whose index was never
		// built returns nothing even for an exact name, so only check hits when there are any.
		if (search.results.length > 0) {
			expect(search.results.some((r) => r.slug === product.slug) || search.more).toBe(true);
		} else {
			test
				.info()
				.annotations.push({ type: "note", description: `Saleor search returned no hits for "${query}"` });
		}

		const bad = await runTool<ToolError>(page, "search_products", { query: "" });
		expect(bad.error.code).toBe("invalid_input");
		expect(errors).toEqual([]);
	});

	test("cart tools change the visitor's own cart and the page follows", async ({ page }) => {
		const errors = watchErrors(page);
		const { variant } = await openBuyableProduct(page);

		const before = await runTool<Cart>(page, "get_cart");
		expect(before.empty).toBe(true);

		const added = await runTool<Cart>(page, "add_to_cart", { variantId: variant.variantId });
		expect(added.empty).toBe(false);
		expect(added.lines).toHaveLength(1);
		expect(added.lines[0]?.quantity).toBe(1);
		await expect(cartBadge(page)).toContainText("1 item in cart");

		const lineId = added.lines[0]!.lineId;
		const two = await runTool<Cart>(page, "update_cart_line", { lineId, quantity: 2 });
		expect(two.lines[0]?.quantity).toBe(2);
		await expect(cartBadge(page)).toContainText("2 items in cart");

		const tooMany = await runTool<ToolError>(page, "add_to_cart", {
			variantId: variant.variantId,
			quantity: 101,
		});
		expect(tooMany.error.code).toBe("invalid_input");

		const unknownLine = await runTool<ToolError>(page, "update_cart_line", {
			lineId: "not-a-line",
			quantity: 1,
		});
		expect(unknownLine.error.code).toBe("invalid_input");

		const removed = await runTool<Cart>(page, "update_cart_line", { lineId, quantity: 0 });
		expect(removed.empty).toBe(true);
		await expect(cartBadge(page)).toContainText("0 items in cart");

		const noCheckout = await runTool<ToolError>(page, "open_checkout");
		expect(noCheckout.error.code).toBe("cart_empty");
		expect(errors).toEqual([]);
	});

	test("open_checkout hands the visitor to the checkout page, which offers no tools", async ({ page }) => {
		const errors = watchErrors(page);
		const { variant } = await openBuyableProduct(page);
		await runTool<Cart>(page, "add_to_cart", { variantId: variant.variantId });

		const result = await runTool<{ navigating: boolean; url: string }>(page, "open_checkout");
		expect(result).toEqual({ navigating: true, url: `/api/storefront/${CHANNEL}/checkout` });
		await page.waitForURL(/\/checkout\?checkout=/);

		const onCheckout = await toolNames(page);
		for (const name of STORE_TOOLS) expect(onCheckout).not.toContain(name);
		expect(errors).toEqual([]);
	});

	test("the BFF refuses a cross-site cart write", async ({ page, baseURL }) => {
		await page.goto(`/${CHANNEL}`);
		const status = await page.evaluate(async (url) => {
			const res = await fetch(url, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ variantId: "x" }),
			});
			return res.status;
		}, `${baseURL}/api/storefront/${CHANNEL}/cart`);
		// Same-origin fetch is allowed through the guard (and fails on the bogus variant).
		expect([400, 404, 409]).toContain(status);

		const crossSite = await page.request.post(`/api/storefront/${CHANNEL}/cart`, {
			headers: {
				"content-type": "application/json",
				origin: "https://evil.example",
				"sec-fetch-site": "cross-site",
			},
			data: { variantId: "x" },
		});
		expect(crossSite.status()).toBe(403);
	});
});

test.describe("WebMCP disabled build", () => {
	test.skip(expectWebMcp, "set E2E_EXPECT_WEBMCP=false against a build without NEXT_PUBLIC_WEBMCP_ENABLED");

	test("pages render and register no store tools", async ({ page }) => {
		const errors = watchErrors(page);
		for (const path of [`/${CHANNEL}`, `/${CHANNEL}/products`, `/${CHANNEL}/cart`]) {
			await page.goto(path);
			await expect(cartBadge(page)).toBeVisible();
			await page.waitForLoadState("networkidle");
			const names = await toolNames(page);
			for (const name of STORE_TOOLS) expect(names).not.toContain(name);
		}
		expect(errors).toEqual([]);
	});
});
