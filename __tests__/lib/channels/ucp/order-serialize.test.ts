/**
 * UCP order serialization (spec PR 13): Saleor order → canonical order → UCP
 * order, validated against the vendored `order.json` of both releases.
 */
import { describe, expect, it } from "vitest";
import { ORDER } from "@/lib/channels/ucp/registry";
import { serializeOrder } from "@/lib/channels/ucp/order/serialize";
import { UCP_VERSIONS, type UcpVersion } from "@/lib/channels/ucp/versions";
import { mapSaleorOrder } from "@/lib/commerce/saleor/map-order";
import type { SaleorOrder } from "@/lib/commerce/saleor/order.queries";
import { validateUcp } from "../../protocols/ucp/validate-ucp";

const STORE = "https://shop.example";

function saleorOrder(overrides: Partial<SaleorOrder> = {}): SaleorOrder {
	return {
		id: "T3JkZXI6MQ==",
		number: "1042",
		status: "PARTIALLY_FULFILLED",
		created: "2026-12-01T10:00:00Z",
		updatedAt: "2026-12-03T09:00:00Z",
		checkoutId: "Q2hlY2tvdXQ6MQ==",
		userEmail: "jana@example.cz",
		isPaid: true,
		channel: { slug: "default-channel" },
		total: { gross: { amount: 779, currency: "CZK" }, tax: { amount: 135.2, currency: "CZK" } },
		subtotal: { gross: { amount: 700, currency: "CZK" } },
		shippingPrice: { gross: { amount: 79, currency: "CZK" } },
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
				id: "ol_a",
				productName: "Věnec jarní",
				variantName: "Velký",
				productVariantId: "UHJvZHVjdFZhcmlhbnQ6NDI=",
				productSku: "VEN-L",
				quantity: 1,
				quantityFulfilled: 1,
				unitPrice: { gross: { amount: 450, currency: "CZK" } },
				totalPrice: { gross: { amount: 450, currency: "CZK" } },
				thumbnail: { url: "https://cdn.example/a.jpg", alt: null },
			},
			{
				id: "ol_b",
				productName: "Věnec jarní",
				variantName: "Malý",
				productVariantId: "UHJvZHVjdFZhcmlhbnQ6NDM=",
				productSku: null,
				quantity: 1,
				quantityFulfilled: 0,
				unitPrice: { gross: { amount: 250, currency: "CZK" } },
				totalPrice: { gross: { amount: 250, currency: "CZK" } },
				thumbnail: null,
			},
		],
		deliveryMethod: { name: "Zásilkovna" },
		discounts: [],
		fulfillments: [
			{
				id: "RnVsZmlsbG1lbnQ6MQ==",
				status: "FULFILLED",
				trackingNumber: "Z123456789",
				created: "2026-12-02T08:00:00Z",
				lines: [{ quantity: 1, orderLine: { id: "ol_a" } }],
			},
		],
		totalRefunded: { amount: 0, currency: "CZK" },
		statusDisplay: "Partially fulfilled",
		...overrides,
	};
}

function serialize(version: UcpVersion, order: SaleorOrder) {
	return serializeOrder(mapSaleorOrder(order, { storefrontUrl: STORE }), {
		version,
		capabilities: { [ORDER]: [{ version }] },
	});
}

function expectValid(version: UcpVersion, body: unknown) {
	expect(validateUcp(version, "schemas/shopping/order.json", body).errors).toBe("");
	const totals = (body as { totals: Array<{ type: string; amount: number }> }).totals;
	const sum = totals.filter((t) => t.type !== "total").reduce((acc, t) => acc + t.amount, 0);
	expect(sum).toBe(totals.find((t) => t.type === "total")!.amount);
}

describe.each(UCP_VERSIONS)("UCP order at %s", (version) => {
	it("a partly shipped order: line status, expectation, shipment event", () => {
		const body = serialize(version, saleorOrder());
		expectValid(version, body);
		expect(body).toMatchObject({
			ucp: { version, status: "success", capabilities: { [ORDER]: [{ version }] } },
			id: "T3JkZXI6MQ==",
			label: "#1042",
			checkout_id: "Q2hlY2tvdXQ6MQ==",
			permalink_url: `${STORE}/orders/1042`,
			currency: "CZK",
		});
		expect(body.line_items.map((l) => [l.id, l.item.id, l.quantity, l.status])).toEqual([
			["ol_a", "UHJvZHVjdFZhcmlhbnQ6NDI=", { original: 1, total: 1, fulfilled: 1 }, "fulfilled"],
			["ol_b", "UHJvZHVjdFZhcmlhbnQ6NDM=", { original: 1, total: 1, fulfilled: 0 }, "processing"],
		]);
		expect(body.fulfillment.expectations).toEqual([
			{
				id: "T3JkZXI6MQ==:shipping",
				line_items: [
					{ id: "ol_a", quantity: 1 },
					{ id: "ol_b", quantity: 1 },
				],
				method_type: "shipping",
				destination: {
					street_address: "Dlouhá 1",
					address_locality: "Praha",
					address_country: "CZ",
					postal_code: "11000",
					first_name: "Jana",
					last_name: "Nováková",
				},
				description: "Zásilkovna",
			},
		]);
		expect(body.fulfillment.events).toEqual([
			{
				id: "RnVsZmlsbG1lbnQ6MQ==",
				occurred_at: "2026-12-02T08:00:00Z",
				type: "shipped",
				line_items: [{ id: "ol_a", quantity: 1 }],
				tracking_number: "Z123456789",
			},
		]);
		expect(body.adjustments).toBeUndefined();
	});

	it("a returned line and money refunded: removed status and adjustments", () => {
		const body = serialize(
			version,
			saleorOrder({
				fulfillments: [
					{
						id: "RnVsZmlsbG1lbnQ6MQ==",
						status: "FULFILLED",
						trackingNumber: "",
						created: "2026-12-02T08:00:00Z",
						lines: [{ quantity: 1, orderLine: { id: "ol_a" } }],
					},
					{
						id: "RnVsZmlsbG1lbnQ6Mg==",
						status: "REFUNDED_AND_RETURNED",
						trackingNumber: "",
						created: "2026-12-05T08:00:00Z",
						lines: [{ quantity: 1, orderLine: { id: "ol_b" } }],
					},
				],
				totalRefunded: { amount: 250, currency: "CZK" },
			}),
		);
		expectValid(version, body);
		expect(body.line_items[1]).toMatchObject({
			quantity: { original: 1, total: 0, fulfilled: 0 },
			status: "removed",
		});
		// Only the active units are still expected.
		expect(body.fulfillment.expectations![0]!.line_items).toEqual([{ id: "ol_a", quantity: 1 }]);
		expect(body.fulfillment.events![0]).not.toHaveProperty("tracking_number");
		expect(body.adjustments).toEqual([
			{
				id: "RnVsZmlsbG1lbnQ6Mg==",
				type: "return",
				occurred_at: "2026-12-05T08:00:00Z",
				status: "completed",
				line_items: [{ id: "ol_b", quantity: -1 }],
			},
			{
				id: "T3JkZXI6MQ==:refunded",
				type: "refund",
				occurred_at: "2026-12-03T09:00:00Z",
				status: "completed",
				totals: [{ type: "total", amount: -25000 }],
				description: "Total refunded to the buyer so far",
			},
		]);
	});

	it("a canceled order: every line removed, a cancellation adjustment, no expectations", () => {
		const body = serialize(version, saleorOrder({ status: "CANCELED", fulfillments: [] }));
		expectValid(version, body);
		expect(body.line_items.map((l) => l.status)).toEqual(["removed", "removed"]);
		expect(body.fulfillment).toEqual({});
		expect(body.adjustments).toEqual([
			{
				id: "T3JkZXI6MQ==:canceled",
				type: "cancellation",
				occurred_at: "2026-12-03T09:00:00Z",
				status: "completed",
			},
		]);
	});

	it("an order without a shipping address or checkout (draft) still validates", () => {
		const body = serialize(
			version,
			saleorOrder({ shippingAddress: null, checkoutId: null, deliveryMethod: null, fulfillments: [] }),
		);
		expectValid(version, body);
		expect(body.checkout_id).toBe("");
		expect(body.fulfillment).toEqual({});
	});
});
