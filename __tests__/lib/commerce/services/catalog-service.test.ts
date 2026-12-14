/**
 * channel-architecture step 6: the catalog service owns catalog reads and the
 * bounded full-catalog walk (`iterateCatalog`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SaleorCatalogProduct } from "@/lib/commerce/saleor/catalog.queries";

const mockSaleorQuery = vi.fn();
vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: (...args: unknown[]) => mockSaleorQuery(...args),
	getDefaultChannel: () => "default-channel",
}));

const catalog = await import("@/lib/commerce/services/catalog");

function product(slug: string): SaleorCatalogProduct {
	return {
		id: `P-${slug}`,
		name: `Product ${slug}`,
		slug,
		description: null,
		isAvailable: true,
		isAvailableForPurchase: true,
		category: { id: "C1", name: "Wreaths", slug: "wreaths" },
		pricing: {
			priceRange: {
				start: { gross: { amount: 450, currency: "CZK" } },
				stop: { gross: { amount: 450, currency: "CZK" } },
			},
		},
		media: [],
		defaultVariant: { id: "V1", sku: "SKU-1" },
		variants: [
			{
				id: "V1",
				name: "Default",
				sku: "SKU-1",
				quantityAvailable: 3,
				pricing: { price: { gross: { amount: 450, currency: "CZK" } } },
				attributes: [],
				preorder: null,
			},
		],
		attributes: [],
	};
}

function page<T>(nodes: T[], hasNextPage: boolean, endCursor: string | null) {
	return { edges: nodes.map((node) => ({ node })), pageInfo: { hasNextPage, endCursor } };
}

describe("catalog service", () => {
	beforeEach(() => {
		mockSaleorQuery.mockReset();
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example");
		vi.stubEnv("CATALOG_MAX_PAGES", "");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	it("getCatalogProduct returns the canonical product next to the Saleor node", async () => {
		mockSaleorQuery.mockResolvedValueOnce({ ok: true, data: { product: product("jarni-venec") } });
		const result = await catalog.getCatalogProduct({ slug: "jarni-venec" });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.saleor.slug).toBe("jarni-venec");
		expect(result.value.product).toMatchObject({
			slug: "jarni-venec",
			title: "Product jarni-venec",
			productUrl: "https://shop.example/default-channel/products/jarni-venec",
			priceRange: { min: { amount: 45000, currency: "CZK" } },
			availability: "in_stock",
		});
		expect(mockSaleorQuery).toHaveBeenCalledWith(expect.stringContaining("product(slug"), {
			slug: "jarni-venec",
			channel: "default-channel",
		});
	});

	it("an unknown slug is not_found, a Saleor failure is upstream", async () => {
		mockSaleorQuery.mockResolvedValueOnce({ ok: true, data: { product: null } });
		expect(await catalog.getCatalogProduct({ slug: "nope" })).toEqual({
			ok: false,
			error: { kind: "not_found", resource: "product" },
		});

		mockSaleorQuery.mockResolvedValueOnce({ ok: false, error: "Saleor down" });
		expect(await catalog.getCatalogProduct({ slug: "x" })).toEqual({
			ok: false,
			error: { kind: "upstream", message: "Saleor down" },
		});
	});

	it("searchCatalog flattens the connection and keeps cursor info", async () => {
		mockSaleorQuery.mockResolvedValueOnce({
			ok: true,
			data: {
				products: {
					totalCount: 7,
					pageInfo: { hasNextPage: true, endCursor: "c2" },
					edges: [{ node: product("a") }],
				},
			},
		});
		const result = await catalog.searchCatalog({ first: 1, filter: { search: "a" } });
		expect(result.ok && result.value.totalCount).toBe(7);
		expect(result.ok && result.value.endCursor).toBe("c2");
		expect(result.ok && result.value.products[0].product.slug).toBe("a");
	});

	it("iterateCatalog yields every node across pages", async () => {
		const pages = [page([1, 2], true, "c1"), page([3], false, null)];
		const fetchPage = vi.fn(async () => pages.shift() ?? null);
		const seen: number[] = [];
		for await (const n of catalog.iterateCatalog(fetchPage, { label: "t" })) seen.push(n);
		expect(seen).toEqual([1, 2, 3]);
		expect(fetchPage).toHaveBeenNthCalledWith(1, null);
		expect(fetchPage).toHaveBeenNthCalledWith(2, "c1");
	});

	it("iterateCatalog stops at the page cap (default 100, CATALOG_MAX_PAGES override) and logs", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		let n = 0;
		const endless = async () => {
			n += 1;
			return page([n], true, `c${n}`);
		};
		expect(catalog.catalogMaxPages()).toBe(100);
		expect(await catalog.collectCatalog(endless, { label: "t" })).toHaveLength(100);

		vi.stubEnv("CATALOG_MAX_PAGES", "3");
		n = 0;
		expect(await catalog.collectCatalog(endless, { label: "t" })).toEqual([1, 2, 3]);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("3-page cap"));
	});

	it("iterateCatalog stops when the cursor does not advance", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const stuck = vi.fn(async () => page(["x"], true, "same"));
		expect(await catalog.collectCatalog(stuck, { label: "t" })).toEqual(["x", "x"]);
		expect(stuck).toHaveBeenCalledTimes(2);
	});
});
