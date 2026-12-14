/**
 * SEC-03 (code review 2026-12-13), route level: two customers authorised
 * through the SAME OAuth client share `auth.agent.id`. Customer B must not
 * read/complete customer A's checkout, poll A's approval, or poll A's return.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";
import type { SaleorOrder } from "@/lib/commerce/saleor/order.queries";

const mockSaleorQuery = vi.fn();
vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: (...args: unknown[]) => mockSaleorQuery(...args),
	getDefaultChannel: () => "default-channel",
}));
const mockVerifyAgentRequest = vi.fn();
vi.mock("@/lib/commerce/identity/authenticate", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/commerce/identity/authenticate")>()),
	verifyAgentRequest: (...args: unknown[]) => mockVerifyAgentRequest(...args),
}));
vi.mock("@/lib/commerce/identity/outbound-fetch", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/commerce/identity/outbound-fetch")>()),
	safeFetch: vi.fn(
		async () =>
			new Response(
				JSON.stringify({
					ucp: {
						version: "2026-08-25",
						services: {},
						payment_handlers: {},
						capabilities: { "dev.ucp.shopping.checkout": [{ version: "2026-08-25" }] },
					},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			),
	),
}));

const { GET: getSession } = await import("@/app/api/ucp/rest/checkout-sessions/[id]/route");
const { GET: pollApproval } = await import("@/app/api/ucp/rest/approvals/[id]/route");
const { GET: pollReturn } = await import("@/app/api/ucp/rest/orders/[id]/return/[returnId]/route");
const { createPendingApproval, _resetApprovalsState } = await import("@/lib/commerce/identity/approvals");
const { createReturnRecord, _resetReturnsStore } = await import("@/lib/commerce/services/return-records");
const { ownershipBindingMetadata } = await import("@/lib/commerce/identity/ownership");
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");

const CLIENT: AgentIdentity = {
	id: "chatgpt",
	display_name: "ChatGPT (OAuth client)",
	platform: "openai",
	status: "active",
	public_key: "",
	scope: ["checkout.create", "order.read", "order.return"],
	spending_limit: { per_session_cents: null, per_day_cents: null, per_month_cents: null },
	rate_limit: { requests_per_minute: 600, sessions_per_day: 1000 },
	created_at: "2026-05-01T00:00:00Z",
	updated_at: "2026-05-01T00:00:00Z",
};

function as(userId: string, email: string) {
	mockVerifyAgentRequest.mockResolvedValueOnce({
		ok: true,
		agent: CLIENT,
		bodyText: "",
		isLegacy: true,
		userContext: { userId, email, scope: "checkout orders", saleorToken: "" },
	});
}
const ALICE = ["VXNlcjox", "alice@example.com"] as const;
const BOB = ["VXNlcjoy", "bob@example.com"] as const;

function aliceCheckout() {
	return {
		id: "co_alice",
		email: "alice@example.com",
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
		metadata: ownershipBindingMetadata({
			agent: CLIENT,
			userContext: { userId: ALICE[0], email: ALICE[1], scope: "", saleorToken: "" },
		}),
	};
}

describe("SEC-03: customers sharing one OAuth client are isolated", () => {
	beforeEach(() => {
		mockSaleorQuery.mockReset();
		mockVerifyAgentRequest.mockReset();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		_resetLimitBuckets();
		_resetApprovalsState();
		_resetReturnsStore();
		vi.stubEnv("UCP_ENABLED", "true");
		vi.stubEnv("PAYLOAD_API_URL", "");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("GET checkout-sessions/[id]: Bob gets not_found for Alice's checkout, Alice gets it", async () => {
		mockSaleorQuery.mockResolvedValue({ ok: true, data: { checkout: aliceCheckout() } });
		const req = () =>
			new Request("https://store.example/api/ucp/rest/checkout-sessions/co_alice", {
				headers: { "UCP-Agent": 'profile="https://platform.example/profile.json"' },
			});
		type Body = { id?: string; ucp: { status: string }; messages?: Array<{ code: string }> };

		as(...BOB);
		const bob = (await (
			await getSession(req(), { params: Promise.resolve({ id: "co_alice" }) })
		).json()) as Body;
		expect(bob.ucp.status).toBe("error");
		expect(bob.messages?.[0]?.code).toBe("not_found");

		as(...ALICE);
		const alice = (await (
			await getSession(req(), { params: Promise.resolve({ id: "co_alice" }) })
		).json()) as Body;
		expect(alice.id).toBe("co_alice");
	});

	it("GET approvals/[id]: Bob gets 404 for Alice's approval", async () => {
		const approval = await createPendingApproval({
			agent_id: CLIENT.id,
			user_id: ALICE[0],
			action: "checkout.complete",
			resource_id: "co_alice",
			amount_cents: 99_00,
			reason: "test",
		});
		const req = () => new Request(`https://store.example/api/ucp/rest/approvals/${approval.id}`);

		as(...BOB);
		expect((await pollApproval(req(), { params: Promise.resolve({ id: approval.id }) })).status).toBe(404);

		as(...ALICE);
		expect((await pollApproval(req(), { params: Promise.resolve({ id: approval.id }) })).status).toBe(200);
	});

	it("GET orders/[id]/return/[returnId]: Bob is refused Alice's return", async () => {
		const rec = await createReturnRecord(
			{
				order_id: "ord_1",
				agent_id: CLIENT.id,
				user_id: ALICE[0],
				reason: "defective",
				refund_method: "original_payment",
			},
			{
				id: "ord_1",
				number: "1",
				status: "FULFILLED",
				created: new Date().toISOString(),
				userEmail: ALICE[1],
				isPaid: true,
				channel: { slug: "default-channel" },
				total: { gross: { amount: 10, currency: "USD" }, tax: { amount: 0, currency: "USD" } },
				subtotal: { gross: { amount: 10, currency: "USD" } },
				shippingPrice: { gross: { amount: 0, currency: "USD" } },
				shippingAddress: null,
				billingAddress: null,
				lines: [],
				deliveryMethod: null,
				discounts: [],
				statusDisplay: "Fulfilled",
			} satisfies SaleorOrder,
		);
		const req = () => new Request(`https://store.example/api/ucp/rest/orders/ord_1/return/${rec.id}`);

		as(...BOB);
		const denied = await pollReturn(req(), { params: Promise.resolve({ id: "ord_1", returnId: rec.id }) });
		expect(denied.status).toBe(403);

		as(...ALICE);
		const ok = await pollReturn(req(), { params: Promise.resolve({ id: "ord_1", returnId: rec.id }) });
		expect(ok.status).toBe(200);
	});
});
