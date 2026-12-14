/**
 * SEC-06 (code review 2026-12-13): spending caps and the approval gate must
 * hold against
 *   - concurrent completions of DIFFERENT checkouts (per-checkout locks don't
 *     serialise them; read-then-record let all of them pass the day cap),
 *   - the total changing between the limit check and the charge (the charge
 *     must be pinned to the amount that was checked),
 *   - retries after "payment captured, completion failed" (no second charge),
 *   - cart mutations through our API while a completion is in flight.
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
const mockProcessStripePayment = vi.fn();
vi.mock("@/lib/protocols/shared/payment", () => ({
	processStripePayment: (...args: unknown[]) => mockProcessStripePayment(...args),
}));

const { POST: completeCheckout } = await import("@/app/api/ucp/rest/checkout-sessions/[id]/complete/route");
const { POST: addLine } = await import("@/app/api/ucp/rest/carts/[id]/lines/route");
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");
const { acquireLock } = await import("@/lib/commerce/identity/idempotency");

const AGENT: AgentIdentity = {
	id: "capped-agent",
	display_name: "Capped agent",
	platform: "custom",
	status: "active",
	public_key: "",
	scope: ["cart.update", "checkout.create", "checkout.complete"],
	spending_limit: { per_session_cents: 500_00, per_day_cents: 100_00, per_month_cents: null },
	rate_limit: { requests_per_minute: 10_000, sessions_per_day: 10_000 },
	created_at: "2026-05-01T00:00:00Z",
	updated_at: "2026-05-01T00:00:00Z",
};

function checkout(id: string, amount: number, extra: Partial<{ chargeStatus: string }> = {}) {
	return {
		id,
		email: null,
		channel: { id: "ch", slug: "default-channel" },
		lines: [],
		totalPrice: { gross: { amount, currency: "USD" }, tax: { amount: 0, currency: "USD" } },
		subtotalPrice: { gross: { amount, currency: "USD" } },
		shippingPrice: { gross: { amount: 0, currency: "USD" } },
		discount: null,
		shippingAddress: null,
		billingAddress: null,
		deliveryMethod: null,
		shippingMethods: [],
		isShippingRequired: false,
		authorizeStatus: "NONE",
		chargeStatus: extra.chargeStatus ?? "NONE",
		metadata: [{ key: "ucp.agent_id", value: AGENT.id }],
	};
}

/** Saleor stub: per-checkout totals, complete mutation result configurable. */
function saleor(totals: Record<string, number>, completeErrors: () => Array<{ message: string }> = () => []) {
	mockSaleorQuery.mockImplementation(async (query: string, vars: Record<string, unknown>) => {
		if (query.includes("query ProtocolCheckoutById")) {
			const id = String(vars.id);
			return { ok: true, data: { checkout: id in totals ? checkout(id, totals[id]!) : null } };
		}
		if (query.includes("checkoutComplete(")) {
			const errors = completeErrors();
			return {
				ok: true,
				data: {
					checkoutComplete: {
						order: errors.length ? null : { id: `ord_${String(vars.checkoutId)}`, number: "1" },
						errors,
					},
				},
			};
		}
		if (query.includes("checkoutLinesAdd(")) {
			return { ok: true, data: { checkoutLinesAdd: { checkout: checkout(String(vars.id), 1), errors: [] } } };
		}
		throw new Error(`unexpected Saleor call ${query.slice(0, 60)}`);
	});
}

function completeReq(id: string) {
	mockVerifyAgentRequest.mockResolvedValueOnce({
		ok: true,
		agent: AGENT,
		bodyText: JSON.stringify({ payment: { type: "com.stripe.shared_payment_token", token: `tok_${id}` } }),
		isLegacy: false,
	});
	return completeCheckout(
		new Request(`https://store.example/api/ucp/rest/checkout-sessions/${id}/complete`, { method: "POST" }),
		{ params: Promise.resolve({ id }) },
	);
}

describe("SEC-06: spending cap / approval gate cannot be raced", () => {
	beforeEach(() => {
		mockSaleorQuery.mockReset();
		mockVerifyAgentRequest.mockReset();
		mockProcessStripePayment.mockReset();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		_resetLimitBuckets();
		vi.stubEnv("UCP_ENABLED", "true");
		vi.stubEnv("PAYLOAD_API_URL", "");
		vi.stubEnv("APPROVAL_THRESHOLD_CENTS", "");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		_resetLimitBuckets();
	});

	it("10 concurrent $90 completions under a $100/day cap → exactly one is charged", async () => {
		const ids = Array.from({ length: 10 }, (_, i) => `co_${i}`);
		saleor(Object.fromEntries(ids.map((id) => [id, 90])));
		mockProcessStripePayment.mockImplementation(async () => {
			await new Promise((r) => setTimeout(r, 5));
			return { ok: true, transactionId: "tr", status: "CHARGED" };
		});

		const responses = await Promise.all(ids.map((id) => completeReq(id)));
		const statuses = responses.map((r) => r.status).sort();

		expect(mockProcessStripePayment).toHaveBeenCalledTimes(1);
		expect(statuses.filter((s) => s === 200)).toHaveLength(1);
		expect(statuses.filter((s) => s === 429)).toHaveLength(9);
	});

	it("pins the charge to the exact amount that passed the cap check", async () => {
		saleor({ co_pin: 42.5 });
		mockProcessStripePayment.mockResolvedValue({ ok: true, transactionId: "tr", status: "CHARGED" });

		const res = await completeReq("co_pin");
		expect(res.status).toBe(200);
		expect(mockProcessStripePayment).toHaveBeenCalledOnce();
		const [id, token, , amount] = mockProcessStripePayment.mock.calls[0]!;
		expect(id).toBe("co_pin");
		expect(token).toBe("tok_co_pin");
		expect(amount).toBe(42.5);
	});

	it("a failed payment releases the reservation (the cap is not burned)", async () => {
		saleor({ co_a: 90, co_b: 90 });
		mockProcessStripePayment
			.mockResolvedValueOnce({ ok: false, error: "card_declined" })
			.mockResolvedValueOnce({ ok: true, transactionId: "tr", status: "CHARGED" });

		expect((await completeReq("co_a")).status).toBe(400);
		expect((await completeReq("co_b")).status).toBe(200);
	});

	it("payment captured but completion failed → a retry completes WITHOUT charging again", async () => {
		let failComplete = true;
		saleor({ co_r: 30 }, () => (failComplete ? [{ message: "temporary failure" }] : []));
		mockProcessStripePayment.mockResolvedValue({ ok: true, transactionId: "tr_1", status: "CHARGED" });

		const first = await completeReq("co_r");
		expect(first.status).toBe(400);

		failComplete = false;
		const retry = await completeReq("co_r");
		expect(retry.status).toBe(200);
		expect(mockProcessStripePayment).toHaveBeenCalledOnce();
	});

	it("cart mutations are refused (409) while a completion holds the checkout", async () => {
		saleor({ co_busy: 10 });
		expect(await acquireLock("checkout-complete:co_busy")).toBe(true);

		mockVerifyAgentRequest.mockResolvedValueOnce({
			ok: true,
			agent: AGENT,
			bodyText: JSON.stringify({ variant_id: "v_expensive", quantity: 100 }),
			isLegacy: false,
		});
		const res = await addLine(
			new Request("https://store.example/api/ucp/rest/carts/co_busy/lines", { method: "POST" }),
			{ params: Promise.resolve({ id: "co_busy" }) },
		);
		expect(res.status).toBe(409);
		const calls = mockSaleorQuery.mock.calls.map((c) => String(c[0]));
		expect(calls.some((q) => q.includes("checkoutLinesAdd("))).toBe(false);
	});
});
