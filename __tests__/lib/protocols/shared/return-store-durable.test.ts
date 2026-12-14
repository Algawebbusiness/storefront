/**
 * QUAL-03 (point 1): the returns state machine.
 *
 *  - A full-order return is moved to `approved` as soon as Saleor accepts the
 *    refund; the ORDER_REFUNDED webhook must then find it and settle it to
 *    `refunded` (it only looked for `pending`, so `return.refunded` was never
 *    delivered).
 *  - Return records live in the durable KvStore, so the webhook / poll
 *    request that lands on another instance (or after a restart) still finds
 *    them.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SaleorOrder } from "@/lib/commerce/saleor/order.queries";

function makeOrder(): SaleorOrder {
	return {
		id: "ord_q3",
		number: "3003",
		status: "FULFILLED",
		created: new Date().toISOString(),
		userEmail: "buyer@example.com",
		isPaid: true,
		channel: { slug: "default-channel" },
		total: { gross: { amount: 75, currency: "USD" }, tax: { amount: 7, currency: "USD" } },
		subtotal: { gross: { amount: 68, currency: "USD" } },
		shippingPrice: { gross: { amount: 0, currency: "USD" } },
		shippingAddress: null,
		billingAddress: null,
		lines: [
			{
				id: "line_a",
				productName: "Widget",
				variantName: "Default",
				quantity: 2,
				unitPrice: { gross: { amount: 37.5, currency: "USD" } },
				totalPrice: { gross: { amount: 75, currency: "USD" } },
				thumbnail: null,
			},
		],
		deliveryMethod: null,
		discounts: [],
		statusDisplay: "Fulfilled",
	};
}

const input = (extra: Record<string, unknown> = {}) => ({
	order_id: "ord_q3",
	agent_id: "agent_x",
	user_id: "user_y",
	reason: "defective" as const,
	refund_method: "original_payment" as const,
	...extra,
});

describe("QUAL-03: returns state machine + durable store", () => {
	beforeEach(async () => {
		vi.resetModules();
		vi.doUnmock("@/lib/store");
		const store = await import("@/lib/store");
		store._resetStore();
	});

	it("an `approved` return (refund in flight) is found for ORDER_REFUNDED", async () => {
		const m = await import("@/lib/commerce/services/return-records");
		const rec = await m.createReturnRecord(input(), makeOrder());
		await m.updateReturnStatus(rec.id, "approved");
		expect((await m.findPendingReturnForOrder("ord_q3"))?.id).toBe(rec.id);
	});

	it("prefers the approved (refund in flight) return over a newer pending partial one", async () => {
		const m = await import("@/lib/commerce/services/return-records");
		const full = await m.createReturnRecord(input(), makeOrder());
		await m.updateReturnStatus(full.id, "approved");
		await new Promise((r) => setTimeout(r, 5));
		await m.createReturnRecord(input({ lines: [{ line_id: "line_a", quantity: 1 }] }), makeOrder());
		expect((await m.findPendingReturnForOrder("ord_q3"))?.id).toBe(full.id);
	});

	it("records survive a fresh module instance (other instance / restart) via the shared store", async () => {
		const storeMod = await import("@/lib/store");
		const first = await import("@/lib/commerce/services/return-records");
		const rec = await first.createReturnRecord(input(), makeOrder());

		// Simulate another server instance: fresh module state, same durable store.
		vi.resetModules();
		vi.doMock("@/lib/store", () => storeMod);
		const second = await import("@/lib/commerce/services/return-records");

		expect((await second.getReturnRecord(rec.id))?.order_id).toBe("ord_q3");
		expect((await second.listReturnsForOrder("ord_q3")).map((r) => r.id)).toEqual([rec.id]);
		await second.updateReturnStatus(rec.id, "approved");
		expect((await second.findPendingReturnForOrder("ord_q3"))?.status).toBe("approved");
		vi.doUnmock("@/lib/store");
	});
});
