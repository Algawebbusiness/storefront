/**
 * SEC-06 (code review 2026-12-13): cart mutations through our API are refused
 * while a completion holds the checkout, so the total cannot change between
 * the limit check and the charge.
 *
 * The completion races themselves (concurrent completions vs. the day cap,
 * the pinned charge amount, no second charge after "paid but not completed")
 * are covered on the UCP wire in checkout-complete-ucp.test.ts.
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

function checkout(id: string, amount: number) {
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
		chargeStatus: "NONE",
		metadata: [{ key: "ucp.agent_id", value: AGENT.id }],
	};
}

/** Saleor stub: per-checkout totals. */
function saleor(totals: Record<string, number>) {
	mockSaleorQuery.mockImplementation(async (query: string, vars: Record<string, unknown>) => {
		if (query.includes("query ProtocolCheckoutById")) {
			const id = String(vars.id);
			return { ok: true, data: { checkout: id in totals ? checkout(id, totals[id]!) : null } };
		}
		if (query.includes("checkoutLinesAdd(")) {
			return { ok: true, data: { checkoutLinesAdd: { checkout: checkout(String(vars.id), 1), errors: [] } } };
		}
		throw new Error(`unexpected Saleor call ${query.slice(0, 60)}`);
	});
}

describe("SEC-06: the checkout total cannot change under a completion", () => {
	beforeEach(() => {
		mockSaleorQuery.mockReset();
		mockVerifyAgentRequest.mockReset();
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
