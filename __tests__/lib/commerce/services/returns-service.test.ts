/**
 * Returns service (`requestReturn`): ownership, the return window and the
 * SEC-07 double-refund guards (code review 2026-12-13) — a full-order refund
 * happens at most once per order, even when the second request lands on
 * another instance or after a restart; partial returns cannot ask for more
 * units than the order line has.
 *
 * Moved from the UCP REST return route when returns left the UCP surface
 * (owner decision R3, spec PR 13); the service keeps its guards.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";

const mockSaleorQuery = vi.fn();
vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: (...args: unknown[]) => mockSaleorQuery(...args),
	getDefaultChannel: () => "default-channel",
}));
const { requestReturn } = await import("@/lib/commerce/services/returns");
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

const BUYER = { userId: "u_buyer", email: "buyer@example.com", scope: "orders", saleorToken: "" };

interface Body {
	reason: "defective" | "changed_mind";
	refund_method: "original_payment" | "store_credit";
	lines?: Array<{ line_id: string; quantity: number }>;
}

/** `requestReturn` outcome: `ok`, or the error kind (with the eligibility code). */
async function req(body: Body, id = "ord_1", userContext = BUYER): Promise<string> {
	const result = await requestReturn({
		orderId: id,
		caller: { agent: AGENT, userContext },
		reason: body.reason,
		refundMethod: body.refund_method,
		...(body.lines && { lines: body.lines }),
	});
	if (result.ok) return "ok";
	const { error } = result;
	// The eligibility check and the durable marker both refuse a second refund.
	if (error.kind === "ineligible")
		return error.code === "already_returned" ? error.code : `ineligible:${error.code}`;
	return error.kind;
}

const FULL: Body = { reason: "defective", refund_method: "original_payment" };

describe("requestReturn: ownership and window", () => {
	beforeEach(() => {
		mockSaleorQuery.mockReset();
		mockSaleorQuery.mockResolvedValue({ ok: true, data: { order: ORDER } });
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.stubEnv("NEXT_PUBLIC_SALEOR_API_URL", "");
		vi.stubEnv("SALEOR_APP_TOKEN", "");
		_resetReturnsStore();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		_resetReturnsStore();
	});

	it("a DIFFERENT customer gets not_found and nothing is refunded (IDOR)", async () => {
		const attacker = { userId: "user_99", email: "attacker@evil.example", scope: "orders", saleorToken: "" };
		expect(await req(FULL, "ord_1", attacker)).toBe("not_found");
		expect(mockSaleorQuery).toHaveBeenCalledTimes(1);
	});

	it("an order older than the return window is ineligible", async () => {
		mockSaleorQuery.mockResolvedValue({
			ok: true,
			data: { order: { ...ORDER, created: new Date(Date.now() - 60 * 86_400_000).toISOString() } },
		});
		expect(await req(FULL)).toBe("ineligible:window_expired");
	});

	it("the owner gets a pending return with the estimated refund", async () => {
		const result = await requestReturn({
			orderId: "ord_1",
			caller: { agent: AGENT, userContext: BUYER },
			reason: "changed_mind",
			refundMethod: "store_credit",
		});
		expect(result.ok && result.value).toMatchObject({
			status: "pending",
			estimated_refund_cents: 100_00,
			currency: "USD",
		});
	});
});

describe("SEC-07: refunds cannot be doubled", () => {
	beforeEach(() => {
		refundCalls = 0;
		refundBehaviour = "ok";
		saleorAlreadyRefunded = 0;
		refundStateFails = false;
		refundStateGate = null;
		mockSaleorQuery.mockReset();
		mockSaleorQuery.mockResolvedValue({ ok: true, data: { order: ORDER } });
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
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
		_resetReturnsStore();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		_resetReturnsStore();
	});

	it("a second full refund on another instance / after restart is refused", async () => {
		expect(await req(FULL)).toBe("ok");
		// The return records are gone (expired, or a store that is not shared
		// between instances); the durable refund marker must still refuse.
		await (await import("@/lib/store")).getStore().del("returns:order:ord_1");
		expect(await req(FULL)).toBe("already_returned");
		expect(refundCalls).toBe(1);
	});

	it("an order Saleor already reports as refunded is not refunded again", async () => {
		saleorAlreadyRefunded = 100;
		expect(await req(FULL)).toBe("already_returned");
		expect(refundCalls).toBe(0);
	});

	it("an unknown refund outcome (network error) blocks further automatic refunds", async () => {
		refundBehaviour = "network";
		expect(await req(FULL)).toBe("refund_failed");
		refundBehaviour = "ok";
		expect(await req(FULL)).toBe("already_returned");
		expect(refundCalls).toBe(1);
	});

	it("a definite refusal can be retried", async () => {
		refundBehaviour = "decline";
		expect(await req(FULL)).toBe("refund_failed");
		refundBehaviour = "ok";
		expect(await req(FULL)).toBe("ok");
		expect(refundCalls).toBe(2);
	});

	it("an alias of the order ID (Saleor decodes IDs leniently) shares the refund claim", async () => {
		// Saleor resolves "ord_1", "ord_1=" and ".ord_1" to the same order and
		// returns its canonical id; every lock/marker must key on that id.
		expect(await req(FULL, "ord_1")).toBe("ok");
		expect(await req(FULL, "ord_1=")).toBe("already_returned");
		expect(await req(FULL, ".ord_1")).toBe("already_returned");
		expect(refundCalls).toBe(1);
	});

	it("fails closed when Saleor's refund state cannot be read, and the claim is released", async () => {
		refundStateFails = true;
		expect(await req(FULL)).toBe("refund_state_unknown");
		expect(refundCalls).toBe(0);
		refundStateFails = false;
		expect(await req(FULL)).toBe("ok");
		expect(refundCalls).toBe(1);
	});

	it("a partial return cannot ask for more units than were ordered", async () => {
		expect(await req({ ...FULL, lines: [{ line_id: "line_a", quantity: 3 }] })).toBe(
			"ineligible:invalid_quantity",
		);
	});

	it("a partial return cannot list the same line twice to exceed the quantity", async () => {
		const outcome = await req({
			...FULL,
			lines: [
				{ line_id: "line_a", quantity: 2 },
				{ line_id: "line_a", quantity: 2 },
			],
		});
		expect(outcome).toBe("ineligible:invalid_quantity");
	});

	it("a second concurrent return is refused while the first holds the lock, and again after it is released", async () => {
		let open!: () => void;
		refundStateGate = new Promise<void>((resolve) => (open = resolve));

		const first = req(FULL);
		const second = req(FULL);
		// Let both requests reach the per-order lock before the refund proceeds.
		await new Promise((r) => setTimeout(r, 20));
		open();
		const outcomes = (await Promise.all([first, second])).sort();
		expect(outcomes).toEqual(["in_progress", "ok"]);

		// The lock is released now; the durable refund marker still refuses.
		expect(await req(FULL)).toBe("already_returned");
		expect(refundCalls).toBe(1);
	});

	it("a request under an ID alias releases the lock it took on the canonical ID", async () => {
		const STORE_CREDIT: Body = { reason: "changed_mind", refund_method: "store_credit" };
		expect(await req(STORE_CREDIT, "ord_1=")).toBe("ok");
		// A leaked `order-return:ord_1` lock would turn this into in_progress.
		expect(await req(STORE_CREDIT, "ord_1")).toBe("ok");
		expect(refundCalls).toBe(0);
	});
});
