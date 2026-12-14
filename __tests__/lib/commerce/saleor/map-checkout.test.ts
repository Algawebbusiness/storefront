import { describe, expect, it } from "vitest";
import { totalOf } from "@/lib/commerce/model/checkout";
import type {
	SaleorCheckout,
	SaleorCheckoutAddress,
	SaleorCheckoutLine,
} from "@/lib/commerce/saleor/checkout.queries";
import { deriveCheckoutState, mapSaleorCart, mapSaleorCheckout } from "@/lib/commerce/saleor/map-checkout";

const STORE = "https://shop.example.cz";

function money(amount: number, currency = "CZK") {
	return { amount, currency };
}

function makeLine(overrides: Partial<SaleorCheckoutLine> = {}, currency = "CZK"): SaleorCheckoutLine {
	return {
		id: "line_1",
		quantity: 2,
		unitPrice: { gross: money(250, currency) },
		totalPrice: { gross: money(500, currency) },
		variant: {
			id: "var_1",
			name: "Velký",
			sku: "VEN-L",
			product: {
				id: "prod_1",
				name: "Věnec jarní",
				slug: "venec-jarni",
				thumbnail: null,
				media: [
					{ url: "https://cdn.example/v.mp4", type: "VIDEO" },
					{ url: "https://cdn.example/a.jpg", type: "IMAGE" },
				],
			},
		},
		...overrides,
	};
}

const ADDRESS: SaleorCheckoutAddress = {
	firstName: "Jana",
	lastName: "Nováková",
	companyName: "",
	streetAddress1: "Dlouhá 1",
	streetAddress2: "",
	city: "Praha",
	cityArea: "",
	postalCode: "11000",
	country: { code: "CZ", country: "Czechia" },
	countryArea: "",
	phone: "+420111222333",
};

function makeCheckout(overrides: Partial<SaleorCheckout> = {}): SaleorCheckout {
	return {
		id: "ck_1",
		email: null,
		channel: { id: "Q2hhbm5lbDox", slug: "default-channel" },
		lines: [],
		totalPrice: { gross: money(0), tax: money(0) },
		subtotalPrice: { gross: money(0) },
		shippingPrice: { gross: money(0) },
		discount: null,
		shippingAddress: null,
		billingAddress: null,
		deliveryMethod: null,
		shippingMethods: [],
		isShippingRequired: true,
		authorizeStatus: "NONE",
		chargeStatus: "NONE",
		metadata: [],
		...overrides,
	};
}

const READY = makeCheckout({
	email: "jana@example.cz",
	lines: [makeLine()],
	subtotalPrice: { gross: money(500) },
	shippingPrice: { gross: money(99) },
	discount: money(50),
	totalPrice: { gross: money(549), tax: money(95.28) },
	shippingAddress: ADDRESS,
	deliveryMethod: { id: "sm_1", name: "Zásilkovna" },
	shippingMethods: [
		{ id: "sm_1", name: "Zásilkovna", price: money(99), minimumDeliveryDays: 1, maximumDeliveryDays: 3 },
		{ id: "sm_2", name: "PPL", price: money(129), minimumDeliveryDays: null, maximumDeliveryDays: null },
	],
});

describe("mapSaleorCheckout", () => {
	it("maps a ready checkout to minor-unit typed totals", () => {
		const checkout = mapSaleorCheckout(READY, { storefrontUrl: STORE });
		expect(checkout.state).toBe("ready");
		expect(checkout.currency).toBe("CZK");
		expect(checkout.totals).toEqual([
			{ kind: "subtotal", amount: 50000 },
			{ kind: "discount", amount: 5000 },
			{ kind: "fulfillment", amount: 9900 },
			{ kind: "tax", amount: 9528 },
			{ kind: "total", amount: 54900 },
		]);
		expect(checkout.messages).toEqual([]);
		expect(checkout.buyer).toEqual({ email: "jana@example.cz" });
		expect(checkout.continueUrl).toBe(`${STORE}/checkout?id=ck_1`);
	});

	it("maps lines, images, product URLs and fulfillment options", () => {
		const checkout = mapSaleorCheckout(READY, { storefrontUrl: STORE });
		expect(checkout.lineItems).toEqual([
			{
				id: "line_1",
				variantId: "var_1",
				productId: "prod_1",
				sku: "VEN-L",
				title: "Věnec jarní",
				variantTitle: "Velký",
				imageUrl: "https://cdn.example/a.jpg",
				productUrl: `${STORE}/default-channel/products/venec-jarni`,
				quantity: 2,
				unitPrice: { amount: 25000, currency: "CZK" },
				totals: [
					{ kind: "subtotal", amount: 50000 },
					{ kind: "total", amount: 50000 },
				],
			},
		]);
		expect(checkout.fulfillment).toEqual({
			options: [
				{
					id: "sm_1",
					title: "Zásilkovna",
					amount: { amount: 9900, currency: "CZK" },
					minDays: 1,
					maxDays: 3,
				},
				{ id: "sm_2", title: "PPL", amount: { amount: 12900, currency: "CZK" } },
			],
			selectedOptionId: "sm_1",
		});
	});

	it("drops empty address fields and keeps the country code", () => {
		const checkout = mapSaleorCheckout(READY, { storefrontUrl: STORE });
		expect(checkout.shippingAddress).toEqual({
			firstName: "Jana",
			lastName: "Nováková",
			line1: "Dlouhá 1",
			city: "Praha",
			postalCode: "11000",
			country: "CZ",
			phone: "+420111222333",
		});
		expect(checkout.billingAddress).toBeUndefined();
	});

	it("explains every missing piece of an incomplete checkout with a path", () => {
		const checkout = mapSaleorCheckout(makeCheckout(), { storefrontUrl: STORE });
		expect(checkout.state).toBe("incomplete");
		expect(checkout.messages.map((m) => m.path)).toEqual([
			"$.line_items",
			"$.buyer.email",
			"$.shipping_address",
			"$.fulfillment.selected_option_id",
		]);
		expect(checkout.messages.every((m) => m.severity === "error" && m.code === "missing")).toBe(true);
	});

	it("does not need shipping data for a digital checkout", () => {
		const digital = makeCheckout({ email: "a@b.cz", lines: [makeLine()], isShippingRequired: false });
		expect(deriveCheckoutState(digital)).toBe("ready");
		expect(
			totalOf(mapSaleorCheckout(digital, { storefrontUrl: STORE }).totals, "fulfillment"),
		).toBeUndefined();
	});

	it("reports a fully charged checkout as completed and honours a forced state", () => {
		expect(deriveCheckoutState(makeCheckout({ chargeStatus: "FULL" }))).toBe("completed");
		const canceled = mapSaleorCheckout(makeCheckout(), { storefrontUrl: STORE, state: "canceled" });
		expect(canceled.state).toBe("canceled");
		expect(canceled.messages).toEqual([]);
	});

	it("passes links, policies, order and agent context through", () => {
		const checkout = mapSaleorCheckout(READY, {
			storefrontUrl: STORE,
			links: [{ kind: "terms_of_service", url: `${STORE}/pages/terms` }],
			policies: [{ kind: "returns", windowDays: 14 }],
			order: { id: "ord_1", number: "42", permalinkUrl: `${STORE}/orders/42` },
			agentContext: { locale: "cs-CZ" },
		});
		expect(checkout.links).toHaveLength(1);
		expect(checkout.policies).toEqual([{ kind: "returns", windowDays: 14 }]);
		expect(checkout.order?.number).toBe("42");
		expect(checkout.agentContext).toEqual({ locale: "cs-CZ" });
	});

	it("handles zero-decimal JPY and three-decimal KWD", () => {
		const jpy = mapSaleorCheckout(
			makeCheckout({
				lines: [
					makeLine(
						{ unitPrice: { gross: money(1500, "JPY") }, totalPrice: { gross: money(3000, "JPY") } },
						"JPY",
					),
				],
				subtotalPrice: { gross: money(3000, "JPY") },
				totalPrice: { gross: money(3000, "JPY"), tax: money(273, "JPY") },
				isShippingRequired: false,
			}),
			{ storefrontUrl: STORE },
		);
		expect(jpy.currency).toBe("JPY");
		expect(totalOf(jpy.totals, "total")).toBe(3000);
		expect(jpy.lineItems[0]?.unitPrice).toEqual({ amount: 1500, currency: "JPY" });

		const kwd = mapSaleorCheckout(
			makeCheckout({
				subtotalPrice: { gross: money(12.345, "KWD") },
				totalPrice: { gross: money(12.345, "KWD"), tax: money(0.5, "KWD") },
				isShippingRequired: false,
			}),
			{ storefrontUrl: STORE },
		);
		expect(totalOf(kwd.totals, "subtotal")).toBe(12345);
		expect(totalOf(kwd.totals, "tax")).toBe(500);
	});
});

describe("mapSaleorCart", () => {
	it("projects the checkout without fulfillment or buyer data", () => {
		const cart = mapSaleorCart(READY, { storefrontUrl: STORE });
		expect(cart.state).toBe("active");
		expect(cart.totals.map((t) => t.kind)).toEqual(["subtotal", "discount", "tax", "total"]);
		expect(totalOf(cart.totals, "total")).toBe(54900);
		expect(cart).not.toHaveProperty("buyer");
		expect(mapSaleorCart(READY, { storefrontUrl: STORE, state: "canceled" }).state).toBe("canceled");
	});
});
