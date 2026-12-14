/**
 * SEC-01 (code review 2026-12-13): the cart sub-routes (lines, lines/[lineId],
 * loyalty, loyalty/[appliedId]) must enforce checkout ownership BEFORE they run
 * any Saleor mutation, exactly like `carts/[id]` does. A non-owner gets 404 and
 * no mutation is sent.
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
const { PATCH: updateLine, DELETE: deleteLine } =
	await import("@/app/api/ucp/rest/carts/[id]/lines/[lineId]/route");
const { POST: applyLoyalty } = await import("@/app/api/ucp/rest/carts/[id]/loyalty/route");
const { DELETE: removeLoyalty } = await import("@/app/api/ucp/rest/carts/[id]/loyalty/[appliedId]/route");
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");

function agent(id: string): AgentIdentity {
	return {
		id,
		display_name: id,
		platform: "openai",
		status: "active",
		public_key: "",
		scope: ["cart.create", "cart.update"],
		spending_limit: { per_session_cents: null, per_day_cents: null, per_month_cents: null },
		rate_limit: { requests_per_minute: 600, sessions_per_day: 1000 },
		created_at: "2026-05-01T00:00:00Z",
		updated_at: "2026-05-01T00:00:00Z",
	};
}

function checkoutBoundTo(agentId: string) {
	return {
		id: "co_victim",
		email: "victim@example.com",
		channel: { id: "ch", slug: "default-channel" },
		lines: [],
		totalPrice: { gross: { amount: 10, currency: "USD" }, tax: { amount: 0, currency: "USD" } },
		subtotalPrice: { gross: { amount: 10, currency: "USD" } },
		shippingPrice: { gross: { amount: 0, currency: "USD" } },
		discount: null,
		shippingAddress: null,
		billingAddress: null,
		deliveryMethod: null,
		shippingMethods: [],
		isShippingRequired: false,
		authorizeStatus: "NONE",
		chargeStatus: "NONE",
		metadata: [{ key: "ucp.agent_id", value: agentId }],
	};
}

/**
 * Route every Saleor call by operation: the checkout read returns a checkout
 * bound to `ownerAgentId`; every mutation "succeeds" (so a route that skips the
 * ownership check would return 2xx and the test would catch it).
 */
function saleorFor(ownerAgentId: string) {
	const checkout = checkoutBoundTo(ownerAgentId);
	mockSaleorQuery.mockImplementation(async (query: string) => {
		if (query.includes("query ProtocolCheckoutById")) return { ok: true, data: { checkout } };
		if (query.includes("checkoutLinesAdd("))
			return { ok: true, data: { checkoutLinesAdd: { checkout, errors: [] } } };
		if (query.includes("checkoutLinesUpdate("))
			return { ok: true, data: { checkoutLinesUpdate: { checkout, errors: [] } } };
		if (query.includes("checkoutLinesDelete("))
			return { ok: true, data: { checkoutLinesDelete: { checkout, errors: [] } } };
		if (query.includes("checkoutAddPromoCode("))
			return { ok: true, data: { checkoutAddPromoCode: { checkout, errors: [] } } };
		if (query.includes("checkoutRemovePromoCode("))
			return { ok: true, data: { checkoutRemovePromoCode: { checkout, errors: [] } } };
		throw new Error(`unexpected Saleor call: ${query.slice(0, 80)}`);
	});
}

function mutationCalls(): string[] {
	return mockSaleorQuery.mock.calls
		.map((c) => String(c[0]))
		.filter((q) => /\bmutation\b/.test(q))
		.map((q) => q.match(/mutation (\w+)/)?.[1] ?? "?");
}

function authAs(agentId: string, body: unknown = undefined) {
	mockVerifyAgentRequest.mockResolvedValueOnce({
		ok: true,
		agent: agent(agentId),
		bodyText: body === undefined ? "" : JSON.stringify(body),
		isLegacy: false,
	});
}

function req(path: string, method: string) {
	return new Request(`https://store.example/api/ucp/rest/carts/co_victim${path}`, {
		method,
		headers: { Authorization: "Bearer x" },
	});
}

type Case = {
	name: string;
	body?: unknown;
	call: () => Promise<Response>;
	ownerStatus: number;
};

const cases: Case[] = [
	{
		name: "POST /lines",
		body: { variant_id: "v1", quantity: 1 },
		call: () => addLine(req("/lines", "POST"), { params: Promise.resolve({ id: "co_victim" }) }),
		ownerStatus: 201,
	},
	{
		name: "PATCH /lines/[lineId]",
		body: { quantity: 2 },
		call: () =>
			updateLine(req("/lines/l1", "PATCH"), { params: Promise.resolve({ id: "co_victim", lineId: "l1" }) }),
		ownerStatus: 200,
	},
	{
		name: "DELETE /lines/[lineId]",
		call: () =>
			deleteLine(req("/lines/l1", "DELETE"), { params: Promise.resolve({ id: "co_victim", lineId: "l1" }) }),
		ownerStatus: 200,
	},
	{
		name: "POST /loyalty",
		body: { code: "GIFT-1234" },
		call: () => applyLoyalty(req("/loyalty", "POST"), { params: Promise.resolve({ id: "co_victim" }) }),
		ownerStatus: 200,
	},
	{
		name: "DELETE /loyalty/[appliedId]",
		call: () =>
			removeLoyalty(req("/loyalty/GIFT-1234", "DELETE"), {
				params: Promise.resolve({ id: "co_victim", appliedId: "GIFT-1234" }),
			}),
		ownerStatus: 200,
	},
];

describe("SEC-01: UCP cart sub-routes enforce checkout ownership", () => {
	beforeEach(() => {
		mockSaleorQuery.mockReset();
		mockVerifyAgentRequest.mockReset();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		_resetLimitBuckets();
		vi.stubEnv("UCP_ENABLED", "true");
		vi.stubEnv("PAYLOAD_API_URL", "");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		_resetLimitBuckets();
	});

	for (const c of cases) {
		it(`${c.name}: another agent's checkout id → 404, no mutation sent`, async () => {
			saleorFor("agent-victim");
			authAs("agent-attacker", c.body);
			const res = await c.call();
			expect(res.status).toBe(404);
			const body = (await res.json()) as { cart?: unknown; error?: { code: string } };
			expect(body.cart).toBeUndefined();
			expect(body.error?.code).toBe("not_found");
			expect(mutationCalls()).toEqual([]);
		});

		it(`${c.name}: the owning agent still succeeds`, async () => {
			saleorFor("agent-owner");
			authAs("agent-owner", c.body);
			const res = await c.call();
			expect(res.status).toBe(c.ownerStatus);
			expect(mutationCalls()).toHaveLength(1);
		});
	}

	it("DELETE /loyalty/[appliedId] with a malformed percent-escape → 400, not a 500", async () => {
		saleorFor("agent-owner");
		authAs("agent-owner");
		const res = await removeLoyalty(req("/loyalty/%E0%A4%A", "DELETE"), {
			params: Promise.resolve({ id: "co_victim", appliedId: "%E0%A4%A" }),
		});
		expect(res.status).toBe(400);
		expect(mutationCalls()).toEqual([]);
	});
});
