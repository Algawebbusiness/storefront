/**
 * SEC-07 (code review 2026-12-13): a full-order refund must happen at most
 * once per order, even when the second request lands on another instance or
 * after a restart (the returns list was an in-memory Map and the lock was
 * released after a successful refund). Partial returns must not ask for more
 * units than the order line has.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";

const mockSaleorQuery = vi.fn();
vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: (...args: unknown[]) => mockSaleorQuery(...args),
	getDefaultChannel: () => "default-channel",
}));
const mockVerifyAgentRequest = vi.fn();
vi.mock("@/lib/commerce/identity/authenticate", () => ({
	verifyAgentRequest: (...args: unknown[]) => mockVerifyAgentRequest(...args),
}));

const { POST: createReturn } = await import("@/app/api/ucp/rest/orders/[id]/return/route");
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");
const { _resetReturnsStore } = await import("@/lib/commerce/services/return-records");

const AGENT: AgentIdentity = {
	id: "openai-test",
	display_name: "OpenAI test",
	platform: "openai",
	status: "active",
	public_key: "",
	scope: ["order.return"],
	spending_limit: { per_session_cents: null, per_day_cents: null, per_month_cents: null },
	rate_limit: { requests_per_minute: 1000, sessions_per_day: 1000 },
	created_at: "2026-05-01T00:00:00Z",
	updated_at: "2026-05-01T00:00:00Z",
};

const ORDER = {
	id: "ord_1",
	number: "1001",
	status: "FULFILLED",
	created: new Date(Date.now() - 3 * 86_400_000).toISOString(),
	userEmail: "buyer@example.com",
	isPaid: true,
	channel: { slug: "default-channel" },
	total: { gross: { amount: 100, currency: "USD" }, tax: { amount: 10, currency: "USD" } },
	subtotal: { gross: { amount: 90, currency: "USD" } },
	shippingPrice: { gross: { amount: 5, currency: "USD" } },
	shippingAddress: null,
	billingAddress: null,
	lines: [
		{
			id: "line_a",
			productName: "Widget",
			variantName: "Default",
			quantity: 2,
			unitPrice: { gross: { amount: 50, currency: "USD" } },
			totalPrice: { gross: { amount: 100, currency: "USD" } },
			thumbnail: null,
		},
	],
	deliveryMethod: null,
	discounts: [],
	statusDisplay: "Fulfilled",
};

let refundCalls = 0;
let refundBehaviour: "ok" | "decline" | "network" = "ok";
let saleorAlreadyRefunded = 0;
let refundStateFails = false;
/** When set, the Saleor refund-state read waits on it (holds the per-order lock). */
let refundStateGate: Promise<void> | null = null;

function op(init: RequestInit | undefined): string {
	const body = JSON.parse(String(init?.body ?? "{}")) as { query?: string };
	return /(?:query|mutation)\s+(\w+)/.exec(body.query ?? "")?.[1] ?? "?";
}

function req(body: unknown, id = "ord_1") {
	mockVerifyAgentRequest.mockResolvedValueOnce({
		ok: true,
		agent: AGENT,
		bodyText: JSON.stringify(body),
		isLegacy: false,
		userContext: { userId: "u_buyer", email: "buyer@example.com", scope: "orders", saleorToken: "" },
	});
	return createReturn(
		new Request(`https://store.example/api/ucp/rest/orders/${encodeURIComponent(id)}/return`, {
			method: "POST",
		}),
		{ params: Promise.resolve({ id }) },
	);
}

const FULL = { reason: "defective", refund_method: "original_payment" };

describe("SEC-07: refunds cannot be doubled", () => {
	beforeEach(() => {
		refundCalls = 0;
		refundBehaviour = "ok";
		saleorAlreadyRefunded = 0;
		refundStateFails = false;
		refundStateGate = null;
		mockSaleorQuery.mockReset();
		mockSaleorQuery.mockResolvedValue({ ok: true, data: { order: ORDER } });
		mockVerifyAgentRequest.mockReset();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.stubEnv("UCP_ENABLED", "true");
		vi.stubEnv("PAYLOAD_API_URL", "");
		vi.stubEnv("NEXT_PUBLIC_SALEOR_API_URL", "https://saleor.example/graphql/");
		vi.stubEnv("SALEOR_APP_TOKEN", "admin-token");
		vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
			const name = op(init);
			if (name === "ProtocolOrderRefund") {
				refundCalls += 1;
				if (refundBehaviour === "network") throw new Error("socket hang up");
				if (refundBehaviour === "decline") {
					return Response.json({
						data: { orderRefund: { order: null, errors: [{ field: null, message: "declined", code: "X" }] } },
					});
				}
				return Response.json({
					data: { orderRefund: { order: { id: "ord_1", status: "REFUNDED" }, errors: [] } },
				});
			}
			if (name === "ProtocolOrderRefundState") {
				if (refundStateGate) await refundStateGate;
				if (refundStateFails) return new Response("upstream down", { status: 503 });
				return Response.json({
					data: {
						order: {
							id: "ord_1",
							totalRefunded: { amount: saleorAlreadyRefunded, currency: "USD" },
							totalRefundPending: { amount: 0, currency: "USD" },
						},
					},
				});
			}
			throw new Error(`unexpected fetch ${name}`);
		});
		_resetLimitBuckets();
		_resetReturnsStore();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		_resetLimitBuckets();
		_resetReturnsStore();
	});

	it("a second full refund on another instance / after restart is refused", async () => {
		expect((await req(FULL)).status).toBe(200);
		// The return records are gone (expired, or a store that is not shared
		// between instances); the durable refund marker must still refuse.
		await (await import("@/lib/store")).getStore().del("returns:order:ord_1");
		const second = await req(FULL);
		expect(second.status).toBe(409);
		expect(refundCalls).toBe(1);
	});

	it("an order Saleor already reports as refunded is not refunded again", async () => {
		saleorAlreadyRefunded = 100;
		const res = await req(FULL);
		expect(res.status).toBe(409);
		expect(refundCalls).toBe(0);
	});

	it("an unknown refund outcome (network error) blocks further automatic refunds", async () => {
		refundBehaviour = "network";
		expect((await req(FULL)).status).toBe(502);
		refundBehaviour = "ok";
		expect((await req(FULL)).status).toBe(409);
		expect(refundCalls).toBe(1);
	});

	it("a definite refusal can be retried", async () => {
		refundBehaviour = "decline";
		expect((await req(FULL)).status).toBe(502);
		refundBehaviour = "ok";
		expect((await req(FULL)).status).toBe(200);
		expect(refundCalls).toBe(2);
	});

	it("an alias of the order ID (Saleor decodes IDs leniently) shares the refund claim", async () => {
		// Saleor resolves "ord_1", "ord_1=" and ".ord_1" to the same order and
		// returns its canonical id; every lock/marker must key on that id.
		expect((await req(FULL, "ord_1")).status).toBe(200);
		expect((await req(FULL, "ord_1=")).status).toBe(409);
		expect((await req(FULL, ".ord_1")).status).toBe(409);
		expect(refundCalls).toBe(1);
	});

	it("fails closed when Saleor's refund state cannot be read, and the claim is released", async () => {
		refundStateFails = true;
		expect((await req(FULL)).status).toBe(502);
		expect(refundCalls).toBe(0);
		refundStateFails = false;
		expect((await req(FULL)).status).toBe(200);
		expect(refundCalls).toBe(1);
	});

	it("a partial return cannot ask for more units than were ordered", async () => {
		const res = await req({ ...FULL, lines: [{ line_id: "line_a", quantity: 3 }] });
		expect(res.status).toBe(400);
	});

	it("a partial return cannot list the same line twice to exceed the quantity", async () => {
		const res = await req({
			...FULL,
			lines: [
				{ line_id: "line_a", quantity: 2 },
				{ line_id: "line_a", quantity: 2 },
			],
		});
		expect(res.status).toBe(400);
	});

	it("a second concurrent return is refused while the first holds the lock, and again after it is released", async () => {
		let open!: () => void;
		refundStateGate = new Promise<void>((resolve) => (open = resolve));

		const first = req(FULL);
		const second = req(FULL);
		// Let both requests reach the per-order lock before the refund proceeds.
		await new Promise((r) => setTimeout(r, 20));
		open();
		const results = await Promise.all([first, second]);
		const statuses = results.map((r) => r.status).sort();
		expect(statuses).toEqual([200, 409]);
		const loser = results.find((r) => r.status === 409)!;
		expect(((await loser.json()) as { error: { code: string } }).error.code).toBe("conflict");

		// The lock is released now; the durable refund marker still refuses.
		const third = await req(FULL);
		expect(third.status).toBe(409);
		expect(((await third.json()) as { error: { code: string } }).error.code).toBe("already_returned");
		expect(refundCalls).toBe(1);
	});

	it("a request under an ID alias releases the lock it took on the canonical ID", async () => {
		const STORE_CREDIT = { reason: "changed_mind", refund_method: "store_credit" };
		expect((await req(STORE_CREDIT, "ord_1=")).status).toBe(200);
		// A leaked `order-return:ord_1` lock would turn this into 409 conflict.
		expect((await req(STORE_CREDIT, "ord_1")).status).toBe(200);
		expect(refundCalls).toBe(0);
	});
});
