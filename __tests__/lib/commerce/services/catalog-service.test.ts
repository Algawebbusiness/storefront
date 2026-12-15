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

	it("lookupCatalog asks only for the kinds it has and keys results on Saleor ids", async () => {
		const p = product("jarni-venec");
		mockSaleorQuery.mockResolvedValueOnce({
			ok: true,
			data: {
				byId: { edges: [{ node: p }] },
				variants: { edges: [{ node: { id: "V1", product: p } }] },
			},
		});
		const result = await catalog.lookupCatalog({ productIds: [p.id], variantIds: ["V1"], slugs: [] });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect([...result.value.products.keys()]).toEqual([p.id]);
		expect(result.value.products.get(p.id)!.product).toMatchObject({
			slug: "jarni-venec",
			productUrl: "https://shop.example/default-channel/products/jarni-venec",
			priceRange: { min: { amount: 45000, currency: "CZK" } },
			availability: "in_stock",
		});
		expect(result.value.productOfVariant.get("V1")).toBe(p.id);
		// An empty `ids` filter would match every product: that part is not run.
		expect(mockSaleorQuery).toHaveBeenCalledWith(
			expect.stringContaining("@include(if: $withSlugs)"),
			expect.objectContaining({ withProducts: true, withVariants: true, withSlugs: false }),
		);
	});

	it("lookupCatalog with no identifiers does not call Saleor; a failure is upstream", async () => {
		const none = await catalog.lookupCatalog({ productIds: [], variantIds: [], slugs: [] });
		expect(none.ok && none.value.products.size).toBe(0);
		expect(mockSaleorQuery).not.toHaveBeenCalled();

		mockSaleorQuery.mockResolvedValueOnce({ ok: false, error: "Saleor down" });
		expect(await catalog.lookupCatalog({ productIds: [], variantIds: [], slugs: ["x"] })).toEqual({
			ok: false,
			error: { kind: "upstream", message: "Saleor down" },
		});
	});

	it("channelCurrency reads a listed price once and caches it", async () => {
		catalog._resetChannelCurrencyCache();
		mockSaleorQuery.mockResolvedValue({
			ok: true,
			data: {
				products: {
					edges: [{ node: { pricing: { priceRange: { start: { gross: { currency: "CZK" } } } } } }],
				},
			},
		});
		expect(await catalog.channelCurrency("c1")).toEqual({ ok: true, value: "CZK" });
		expect(await catalog.channelCurrency("c1")).toEqual({ ok: true, value: "CZK" });
		expect(mockSaleorQuery).toHaveBeenCalledOnce();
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
