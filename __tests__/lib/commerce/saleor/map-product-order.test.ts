import { describe, expect, it } from "vitest";
import { totalOf } from "@/lib/commerce/model/checkout";
import type { SaleorCatalogProduct, SaleorCatalogVariant } from "@/lib/commerce/saleor/catalog.queries";
import { mapSaleorCategory, mapSaleorProduct, variantAvailability } from "@/lib/commerce/saleor/map-product";
import { mapSaleorOrder } from "@/lib/commerce/saleor/map-order";
import type { SaleorOrder } from "@/lib/commerce/saleor/order.queries";

const STORE = "https://shop.example.cz";

function variant(overrides: Partial<SaleorCatalogVariant> = {}): SaleorCatalogVariant {
	return {
		id: "var_1",
		name: "M",
		sku: "TS-M",
		quantityAvailable: 3,
		pricing: { price: { gross: { amount: 399, currency: "CZK" } } },
		attributes: [{ attribute: { slug: "size", name: "Size" }, values: [{ name: "M", slug: "m" }] }],
		preorder: null,
		...overrides,
	};
}

function product(overrides: Partial<SaleorCatalogProduct> = {}): SaleorCatalogProduct {
	return {
		id: "prod_1",
		name: "Tričko",
		slug: "tricko",
		description: '{"blocks":[]}',
		isAvailable: true,
		isAvailableForPurchase: true,
		category: { id: "cat_1", name: "Oblečení", slug: "obleceni" },
		pricing: {
			priceRange: {
				start: { gross: { amount: 399, currency: "CZK" } },
				stop: { gross: { amount: 499, currency: "CZK" } },
			},
		},
		media: [
			{ url: "https://cdn.example/1.jpg", alt: "front", type: "IMAGE" },
			{ url: "https://cdn.example/1.mp4", alt: null, type: "VIDEO" },
		],
		defaultVariant: { id: "var_1", sku: "TS-M" },
		variants: [variant(), variant({ id: "var_2", name: "L", sku: "TS-L", quantityAvailable: 0 })],
		attributes: [],
		...overrides,
	};
}

describe("mapSaleorProduct", () => {
	it("maps price range and variant prices to minor units", () => {
		const p = mapSaleorProduct(product(), { storefrontUrl: STORE, channel: "default-channel" });
		expect(p.priceRange).toEqual({
			min: { amount: 39900, currency: "CZK" },
			max: { amount: 49900, currency: "CZK" },
		});
		expect(p.variants.map((v) => [v.id, v.price?.amount, v.availability])).toEqual([
			["var_1", 39900, "in_stock"],
			["var_2", 39900, "out_of_stock"],
		]);
		expect(p.productUrl).toBe(`${STORE}/default-channel/products/tricko`);
		expect(p.category).toEqual({ id: "cat_1", slug: "obleceni", title: "Oblečení" });
		expect(p.media.map((m) => m.type)).toEqual(["image", "video"]);
		expect(p.availability).toBe("in_stock");
		expect(p.defaultVariantId).toBe("var_1");
	});

	it("derives availability for preorder, hidden stock, sold out and not purchasable", () => {
		expect(variantAvailability(variant({ preorder: { endDate: null } }), true)).toBe("preorder");
		expect(variantAvailability(variant({ quantityAvailable: null }), true)).toBe("in_stock");
		expect(variantAvailability(variant(), false)).toBe("unavailable");
		const soldOut = mapSaleorProduct(product({ variants: [variant({ quantityAvailable: 0 })] }), {
			storefrontUrl: STORE,
			channel: "c",
		});
		expect(soldOut.availability).toBe("out_of_stock");
		expect(
			mapSaleorProduct(product({ isAvailableForPurchase: false }), { storefrontUrl: STORE, channel: "c" })
				.availability,
		).toBe("unavailable");
	});

	it("keeps null pricing as null", () => {
		const p = mapSaleorProduct(product({ pricing: null, variants: [variant({ pricing: null })] }), {
			storefrontUrl: STORE,
			channel: "c",
		});
		expect(p.priceRange).toBeNull();
		expect(p.variants[0]?.price).toBeNull();
	});
});

describe("mapSaleorCategory", () => {
	it("flattens children and product count", () => {
		expect(
			mapSaleorCategory({
				id: "cat_1",
				name: "Věnce",
				slug: "vence",
				description: null,
				children: { edges: [{ node: { id: "cat_2", name: "Jarní", slug: "jarni" } }] },
				products: { totalCount: 12 },
			}),
		).toEqual({
			id: "cat_1",
			slug: "vence",
			title: "Věnce",
			descriptionJson: null,
			productCount: 12,
			children: [{ id: "cat_2", slug: "jarni", title: "Jarní" }],
		});
	});
});

function order(overrides: Partial<SaleorOrder> = {}): SaleorOrder {
	return {
		id: "T3JkZXI6MQ==",
		number: "1042",
		status: "UNFULFILLED",
		created: "2026-12-01T10:00:00Z",
		userEmail: "jana@example.cz",
		isPaid: true,
		channel: { slug: "default-channel" },
		total: { gross: { amount: 549, currency: "CZK" }, tax: { amount: 95.28, currency: "CZK" } },
		subtotal: { gross: { amount: 500, currency: "CZK" } },
		shippingPrice: { gross: { amount: 99, currency: "CZK" } },
		shippingAddress: {
			firstName: "Jana",
			lastName: "Nováková",
			streetAddress1: "Dlouhá 1",
			streetAddress2: "",
			city: "Praha",
			postalCode: "11000",
			country: { code: "CZ" },
			phone: "",
		},
		billingAddress: null,
		lines: [
			{
				id: "ol_1",
				productName: "Věnec jarní",
				variantName: "Velký",
				quantity: 2,
				unitPrice: { gross: { amount: 250, currency: "CZK" } },
				totalPrice: { gross: { amount: 500, currency: "CZK" } },
				thumbnail: { url: "https://cdn.example/a.jpg", alt: null },
			},
		],
		deliveryMethod: { name: "Zásilkovna" },
		discounts: [{ name: "JARO", amount: { amount: 50, currency: "CZK" } }],
		statusDisplay: "Unfulfilled",
		...overrides,
	};
}

describe("mapSaleorOrder", () => {
	it("maps totals, lines, addresses and permalink", () => {
		const o = mapSaleorOrder(order(), { storefrontUrl: STORE });
		expect(o.status).toBe("unfulfilled");
		expect(o.currency).toBe("CZK");
		expect(o.totals).toEqual([
			{ kind: "subtotal", amount: 50000 },
			{ kind: "discount", amount: 5000 },
			{ kind: "fulfillment", amount: 9900 },
			{ kind: "tax", amount: 9528 },
			{ kind: "total", amount: 54900 },
		]);
		expect(o.discounts).toEqual([{ label: "JARO", amount: 5000 }]);
		expect(o.lineItems[0]).toMatchObject({
			id: "ol_1",
			title: "Věnec jarní",
			variantTitle: "Velký",
			quantity: 2,
			unitPrice: { amount: 25000, currency: "CZK" },
			imageUrl: "https://cdn.example/a.jpg",
		});
		expect(o.shippingAddress).toEqual({
			firstName: "Jana",
			lastName: "Nováková",
			line1: "Dlouhá 1",
			city: "Praha",
			postalCode: "11000",
			country: "CZ",
		});
		expect(o.fulfillmentTitle).toBe("Zásilkovna");
		expect(o.permalinkUrl).toBe(`${STORE}/orders/1042`);
	});

	it("omits fulfillment for orders without a delivery method and handles JPY", () => {
		const o = mapSaleorOrder(
			order({
				deliveryMethod: null,
				discounts: [],
				total: { gross: { amount: 3000, currency: "JPY" }, tax: { amount: 0, currency: "JPY" } },
				subtotal: { gross: { amount: 3000, currency: "JPY" } },
				shippingPrice: { gross: { amount: 0, currency: "JPY" } },
				lines: [],
			}),
			{ storefrontUrl: STORE },
		);
		expect(o.totals.map((t) => t.kind)).toEqual(["subtotal", "total"]);
		expect(totalOf(o.totals, "total")).toBe(3000);
	});
});
