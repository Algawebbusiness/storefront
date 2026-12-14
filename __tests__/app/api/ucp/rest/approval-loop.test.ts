/**
 * QUAL-03 (point 4): the high-value approval gate must be able to finish.
 *
 * Before: every POST /complete over APPROVAL_THRESHOLD_CENTS created a NEW
 * pending approval (and a new merchant e-mail) and returned 202 — even after
 * the merchant approved, so an approved checkout could never be paid.
 * Now: a still-pending approval for the same agent/customer/checkout/amount is
 * reused; an approved one is consumed exactly once and the checkout is paid;
 * a changed amount needs a fresh approval.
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
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");
const approvals = await import("@/lib/commerce/identity/approvals");
const { _resetStore } = await import("@/lib/store");
const { loadOwnedCheckout } = await import("@/lib/protocols/shared/checkout-access");
const { acquireLock, checkoutCompletionLockKey } = await import("@/lib/commerce/identity/idempotency");

const AGENT: AgentIdentity = {
	id: "approval-agent",
	display_name: "Approval agent",
	platform: "custom",
	status: "active",
	public_key: "",
	scope: ["checkout.create", "checkout.complete"],
	spending_limit: { per_session_cents: 10_000_00, per_day_cents: 10_000_00, per_month_cents: null },
	rate_limit: { requests_per_minute: 10_000, sessions_per_day: 10_000 },
	created_at: "2026-05-01T00:00:00Z",
	updated_at: "2026-05-01T00:00:00Z",
};

let total = 200;
let chargeStatus = "NONE";
type Line = ReturnType<typeof line>;
let lines: Line[] = [];
function line(id: string, variantId: string, amount = total) {
	return {
		id,
		quantity: 1,
		totalPrice: { gross: { amount, currency: "USD" } },
		unitPrice: { gross: { amount, currency: "USD" } },
		variant: {
			id: variantId,
			name: "Default",
			sku: null,
			product: {
				id: `p-${variantId}`,
				name: "Thing",
				slug: "thing",
				thumbnail: null,
				media: [],
				attributes: [],
			},
		},
	};
}
/** Saleor decodes global IDs leniently; whatever spelling was asked for, it answers with the canonical id. */
const canonical = (id: string) => id.replace(/^\.+|=+$/g, "");
function checkout(id: string) {
	return {
		id: canonical(id),
		email: null,
		channel: { id: "ch", slug: "default-channel" },
		lines,
		totalPrice: { gross: { amount: total, currency: "USD" }, tax: { amount: 0, currency: "USD" } },
		subtotalPrice: { gross: { amount: total, currency: "USD" } },
		shippingPrice: { gross: { amount: 0, currency: "USD" } },
		discount: null,
		shippingAddress: null,
		billingAddress: null,
		deliveryMethod: null,
		shippingMethods: [],
		isShippingRequired: false,
		authorizeStatus: "NONE",
		chargeStatus,
		metadata: [{ key: "ucp.agent_id", value: AGENT.id }],
	};
}

function completeReq(id = "co_big", agent: AgentIdentity = AGENT) {
	mockVerifyAgentRequest.mockResolvedValueOnce({
		ok: true,
		agent,
		bodyText: JSON.stringify({ payment: { type: "com.stripe.shared_payment_token", token: "tok_1" } }),
		isLegacy: false,
	});
	return completeCheckout(
		new Request(`https://store.example/api/ucp/rest/checkout-sessions/${id}/complete`, { method: "POST" }),
		{ params: Promise.resolve({ id }) },
	);
}

async function approvalIdOf(res: Response): Promise<string> {
	expect(res.status).toBe(202);
	return ((await res.json()) as { approval_id: string }).approval_id;
}

describe("QUAL-03: high-value approval gate completes once approved", () => {
	beforeEach(() => {
		total = 200; // $200 = 20000¢ > threshold
		lines = [line("l1", "v1")];
		mockSaleorQuery.mockReset();
		mockVerifyAgentRequest.mockReset();
		mockProcessStripePayment.mockReset();
		mockSaleorQuery.mockImplementation(async (query: string, vars: Record<string, unknown>) => {
			if (query.includes("query ProtocolCheckoutById"))
				return { ok: true, data: { checkout: checkout(String(vars.id)) } };
			if (query.includes("checkoutComplete(")) {
				return {
					ok: true,
					data: { checkoutComplete: { order: { id: "ord_big", number: "7" }, errors: [] } },
				};
			}
			throw new Error(`unexpected Saleor call ${query.slice(0, 60)}`);
		});
		mockProcessStripePayment.mockResolvedValue({ ok: true, transactionId: "tr", status: "CHARGED" });
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		_resetStore();
		_resetLimitBuckets();
		approvals._resetApprovalsState();
		vi.stubEnv("UCP_ENABLED", "true");
		vi.stubEnv("PAYLOAD_API_URL", "");
		vi.stubEnv("APPROVAL_THRESHOLD_CENTS", "10000");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("a retry while still pending re-uses the same approval (no new record / e-mail)", async () => {
		const first = await approvalIdOf(await completeReq());
		const second = await approvalIdOf(await completeReq());
		expect(second).toBe(first);
		expect(mockProcessStripePayment).not.toHaveBeenCalled();
	});

	it("once the merchant approves, the next POST /complete charges and completes", async () => {
		const id = await approvalIdOf(await completeReq());
		approvals._setApprovalStatusForTest(id, "approved");

		const res = await completeReq();
		expect(res.status).toBe(200);
		expect(mockProcessStripePayment).toHaveBeenCalledOnce();
		expect(mockProcessStripePayment.mock.calls[0]![3]).toBe(200);
	});

	it("an approval for a different amount does not authorise the changed cart", async () => {
		const id = await approvalIdOf(await completeReq());
		approvals._setApprovalStatusForTest(id, "approved");
		total = 900; // cart grew after approval

		const fresh = await approvalIdOf(await completeReq());
		expect(fresh).not.toBe(id);
		expect(mockProcessStripePayment).not.toHaveBeenCalled();
	});

	it("an approval is single-use, but a declined card gives it back", async () => {
		const id = await approvalIdOf(await completeReq());
		approvals._setApprovalStatusForTest(id, "approved");
		mockProcessStripePayment.mockResolvedValueOnce({ ok: false, error: "card_declined" });

		expect((await completeReq()).status).toBe(400);
		// Definite decline: the approval was not used up, the retry pays.
		expect((await completeReq()).status).toBe(200);
		expect(mockProcessStripePayment).toHaveBeenCalledTimes(2);
	});

	it("swapping the cart contents for the same total needs a fresh approval", async () => {
		const id = await approvalIdOf(await completeReq());
		approvals._setApprovalStatusForTest(id, "approved");
		lines = [line("l2", "v-expensive-other")];

		const fresh = await approvalIdOf(await completeReq());
		expect(fresh).not.toBe(id);
		expect(mockProcessStripePayment).not.toHaveBeenCalled();
	});

	it("a cart over the per-session cap is refused without asking the merchant first", async () => {
		const capped: AgentIdentity = {
			...AGENT,
			spending_limit: { ...AGENT.spending_limit, per_session_cents: 15_000 },
		};
		const res = await completeReq("co_big", capped);
		expect(res.status).toBe(429);
		expect(vi.mocked(console.log).mock.calls.some((c) => String(c[0]).includes("[approval] pending"))).toBe(
			false,
		);
	});
});

describe("H1: checkout ID aliases share one completion", () => {
	beforeEach(() => {
		total = 50; // below the approval threshold
		chargeStatus = "NONE";
		lines = [];
		mockSaleorQuery.mockReset();
		mockVerifyAgentRequest.mockReset();
		mockProcessStripePayment.mockReset();
		mockSaleorQuery.mockImplementation(async (query: string, vars: Record<string, unknown>) => {
			if (query.includes("query ProtocolCheckoutById"))
				return { ok: true, data: { checkout: checkout(String(vars.id)) } };
			if (query.includes("checkoutComplete(")) {
				return { ok: true, data: { checkoutComplete: { order: { id: "ord_x", number: "8" }, errors: [] } } };
			}
			throw new Error(`unexpected Saleor call ${query.slice(0, 60)}`);
		});
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		_resetStore();
		_resetLimitBuckets();
		vi.stubEnv("UCP_ENABLED", "true");
		vi.stubEnv("PAYLOAD_API_URL", "");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("two spellings of the same checkout cannot be paid concurrently", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		mockProcessStripePayment.mockImplementation(async () => {
			await gate;
			return { ok: true, transactionId: "tr", status: "CHARGED" };
		});

		const a = completeReq("co_x");
		const b = completeReq("co_x=");
		await new Promise((r) => setTimeout(r, 20));
		release();
		const statuses = (await Promise.all([a, b])).map((r) => r.status).sort();
		expect(statuses).toEqual([200, 409]);
		expect(mockProcessStripePayment).toHaveBeenCalledOnce();
		expect(mockProcessStripePayment.mock.calls[0]![0]).toBe("co_x");
	});

	it("a cart mutation under an alias is refused while the checkout is being completed", async () => {
		expect(await acquireLock(checkoutCompletionLockKey("co_x"))).toBe(true);
		const res = await loadOwnedCheckout(".co_x", { agent: AGENT }, "not found", { forMutation: true });
		expect(res.ok).toBe(false);
		expect(res.ok ? 0 : res.status).toBe(409);
	});
});

describe("M5: an unknown payment outcome is never charged twice", () => {
	beforeEach(() => {
		total = 50;
		chargeStatus = "NONE";
		lines = [];
		mockSaleorQuery.mockReset();
		mockVerifyAgentRequest.mockReset();
		mockProcessStripePayment.mockReset();
		mockSaleorQuery.mockImplementation(async (query: string, vars: Record<string, unknown>) => {
			if (query.includes("query ProtocolCheckoutById"))
				return { ok: true, data: { checkout: checkout(String(vars.id)) } };
			if (query.includes("checkoutComplete(")) {
				return { ok: true, data: { checkoutComplete: { order: { id: "ord_u", number: "9" }, errors: [] } } };
			}
			throw new Error(`unexpected Saleor call ${query.slice(0, 60)}`);
		});
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		_resetStore();
		_resetLimitBuckets();
		vi.stubEnv("UCP_ENABLED", "true");
		vi.stubEnv("PAYLOAD_API_URL", "");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("a retry while the outcome is unknown does not start a second charge", async () => {
		mockProcessStripePayment.mockResolvedValueOnce({ ok: false, uncertain: true, error: "pending" });
		expect((await completeReq("co_u")).status).toBe(400);
		const retry = await completeReq("co_u");
		expect(retry.status).toBe(409);
		expect(mockProcessStripePayment).toHaveBeenCalledOnce();
	});

	it("once Saleor reports the checkout paid, the retry completes without paying again", async () => {
		mockProcessStripePayment.mockResolvedValueOnce({ ok: false, uncertain: true, error: "pending" });
		expect((await completeReq("co_u")).status).toBe(400);
		chargeStatus = "FULL";
		expect((await completeReq("co_u")).status).toBe(200);
		expect(mockProcessStripePayment).toHaveBeenCalledOnce();
	});
});
