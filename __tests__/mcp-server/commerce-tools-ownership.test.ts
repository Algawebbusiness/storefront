/**
 * SEC-04 (code review 2026-12-13): the MCP commerce tools must enforce the
 * same object ownership, spending caps and completion rules as the UCP/ACP
 * REST routes. Driven end-to-end through the real `/mcp` route (JSON-RPC
 * `tools/call`), so transport authentication is covered too.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readJsonRpc } from "./jsonrpc-helpers";

const mockSaleorQuery = vi.fn();
vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: (...args: unknown[]) => mockSaleorQuery(...args),
	getDefaultChannel: () => "default-channel",
}));
const mockProcessStripePayment = vi.fn();
vi.mock("@/lib/protocols/shared/payment", () => ({
	processStripePayment: (...args: unknown[]) => mockProcessStripePayment(...args),
}));

const { POST } = await import("@/app/mcp/route");
const { legacyAgentIdForToken } = await import("@/lib/commerce/identity/authenticate");
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");

const KEY_A = "sk_live_agent_a_secret";
const KEY_B = "sk_live_agent_b_secret";
let AGENT_A = "";

function checkout(id: string, ownerAgentId: string, amount = 20) {
	return {
		id,
		email: "alice@example.com",
		channel: { id: "ch", slug: "default-channel" },
		lines: [],
		totalPrice: { gross: { amount, currency: "USD" }, tax: { amount: 0, currency: "USD" } },
		subtotalPrice: { gross: { amount, currency: "USD" } },
		shippingPrice: { gross: { amount: 0, currency: "USD" } },
		discount: null,
		shippingAddress: {
			firstName: "Alice",
			lastName: "Owner",
			streetAddress1: "1 Secret St",
			streetAddress2: "",
			city: "Prague",
			postalCode: "11000",
			country: { code: "CZ" },
			countryArea: "",
			phone: "+420111222333",
			companyName: "",
		},
		billingAddress: null,
		deliveryMethod: null,
		shippingMethods: [],
		isShippingRequired: false,
		authorizeStatus: "NONE",
		chargeStatus: "NONE",
		metadata: [{ key: "ucp.agent_id", value: ownerAgentId }],
	};
}

const mutations: string[] = [];

function saleor(checkouts: Record<string, ReturnType<typeof checkout>>) {
	mockSaleorQuery.mockImplementation(async (query: string, vars: Record<string, unknown>) => {
		const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "?";
		if (query.trimStart().startsWith("mutation")) mutations.push(op);
		if (op === "ProtocolCheckoutById") {
			return { ok: true, data: { checkout: checkouts[String(vars.id)] ?? null } };
		}
		if (op === "ProtocolCheckoutCreate") {
			return { ok: true, data: { checkoutCreate: { checkout: checkout("co_new", ""), errors: [] } } };
		}
		if (op === "ProtocolUpdateMetadata") {
			return { ok: true, data: { updateMetadata: { errors: [] } } };
		}
		if (op === "ProtocolOrderById") {
			return {
				ok: true,
				data: {
					order: {
						id: String(vars.id),
						number: "1001",
						status: "UNFULFILLED",
						statusDisplay: "Unfulfilled",
						created: "2026-12-01T00:00:00Z",
						userEmail: "alice@example.com",
						isPaid: true,
						paymentStatus: "FULLY_CHARGED",
						lines: [],
						total: { gross: { amount: 20, currency: "USD" }, tax: { amount: 0, currency: "USD" } },
						subtotal: { gross: { amount: 20, currency: "USD" } },
						shippingPrice: { gross: { amount: 0, currency: "USD" } },
						shippingAddress: null,
						billingAddress: null,
						deliveryMethod: null,
						discounts: [],
						fulfillments: [],
						metadata: [],
					},
				},
			};
		}
		return { ok: false, error: `unexpected op ${op}` };
	});
}

async function callTool(name: string, args: Record<string, unknown>, headers: Record<string, string> = {}) {
	const res = await POST(
		new Request("http://localhost/mcp", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				...headers,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: args },
			}),
		}),
	);
	// The legacy-era answer is SSE framed since the createMcpHandler switch.
	const body = await readJsonRpc(res);
	return { status: res.status, body, text: body.result?.content?.map((c) => c.text).join("\n") ?? "" };
}

describe("SEC-04: MCP commerce tools enforce ownership, caps and auth", () => {
	beforeEach(async () => {
		mockSaleorQuery.mockReset();
		mockProcessStripePayment.mockReset();
		mutations.length = 0;
		_resetLimitBuckets();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.stubEnv("AGENT_API_KEYS", `${KEY_A},${KEY_B}`);
		vi.stubEnv("MCP_TRUST_TRANSPORT", "");
		vi.stubEnv("PAYLOAD_API_URL", "");
		vi.stubEnv("APPROVAL_THRESHOLD_CENTS", "");
		AGENT_A = await legacyAgentIdForToken(KEY_A);
		saleor({ co_a: checkout("co_a", AGENT_A), co_big: checkout("co_big", AGENT_A, 20_000) });
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		_resetLimitBuckets();
	});

	it("owner reads its own cart (sanity)", async () => {
		const r = await callTool("get_cart_full", { checkout_id: "co_a", api_key: KEY_A });
		expect(r.text).toContain("1 Secret St");
	});

	it("another agent cannot read the cart PII (get_cart_full / get_checkout_full)", async () => {
		for (const tool of ["get_cart_full", "get_checkout_full", "get_cart", "get_checkout"]) {
			const r = await callTool(tool, { checkout_id: "co_a", api_key: KEY_B });
			expect(r.text, tool).toMatch(/not found/i);
			expect(r.text, tool).not.toContain("1 Secret St");
			expect(r.text, tool).not.toContain("alice@example.com");
		}
	});

	it("another agent cannot change the cart or checkout", async () => {
		const line = await callTool("update_cart_line", {
			checkout_id: "co_a",
			line_id: "l1",
			quantity: 50,
			api_key: KEY_B,
		});
		expect(line.text).toMatch(/not found/i);
		const upd = await callTool("update_checkout", {
			checkout_id: "co_a",
			email: "evil@x.io",
			api_key: KEY_B,
		});
		expect(upd.text).toMatch(/not found/i);
		expect(mutations).toEqual([]);
	});

	it("another agent cannot pay for / complete the checkout", async () => {
		const r = await callTool("complete_checkout", {
			checkout_id: "co_a",
			payment_token: "tok",
			api_key: KEY_B,
		});
		expect(r.text).toMatch(/not found/i);
		expect(mockProcessStripePayment).not.toHaveBeenCalled();
		expect(mutations).not.toContain("ProtocolCheckoutComplete");
	});

	it("complete_checkout enforces the spending cap like REST (no charge over the cap)", async () => {
		// SYNTHETIC_LEGACY_AGENT per_session cap is $10,000; the cart is $20,000.
		const r = await callTool("complete_checkout", {
			checkout_id: "co_big",
			payment_token: "tok",
			api_key: KEY_A,
		});
		expect(r.text).toMatch(/rate_limited|cap/i);
		expect(mockProcessStripePayment).not.toHaveBeenCalled();
	});

	it("an agent-level caller cannot read someone else's order", async () => {
		const r = await callTool("get_order_full", { order_id: "ord_x", api_key: KEY_B });
		expect(r.text).toMatch(/not found/i);
		expect(r.text).not.toContain("alice@example.com");
	});

	it("the agent that completed an order can read its receipt", async () => {
		mockProcessStripePayment.mockResolvedValue({ ok: true, transactionId: "tr", status: "CHARGED" });
		const base = mockSaleorQuery.getMockImplementation()!;
		mockSaleorQuery.mockImplementation(async (query: string, vars: Record<string, unknown>) => {
			if (query.includes("checkoutComplete(")) {
				return {
					ok: true,
					data: {
						checkoutComplete: { order: { id: "ord_a", number: "1", status: "UNFULFILLED" }, errors: [] },
					},
				};
			}
			return base(query, vars);
		});
		const done = await callTool("complete_checkout", {
			checkout_id: "co_a",
			payment_token: "tok",
			api_key: KEY_A,
		});
		expect(done.text).toContain("ord_a");
		expect(mockProcessStripePayment).toHaveBeenCalledOnce();

		expect((await callTool("get_order_full", { order_id: "ord_a", api_key: KEY_A })).text).toContain("ord_a");
		expect((await callTool("get_order_full", { order_id: "ord_a", api_key: KEY_B })).text).toMatch(
			/not found/i,
		);
	});

	it("create_checkout binds the new checkout to the calling agent", async () => {
		await callTool("create_checkout", { line_items: [{ variant_id: "v1", quantity: 1 }], api_key: KEY_A });
		const bindCall = mockSaleorQuery.mock.calls.find((c) => String(c[0]).includes("ProtocolUpdateMetadata"));
		expect(bindCall).toBeDefined();
		expect((bindCall![1] as { input: unknown }).input).toContainEqual({
			key: "ucp.agent_id",
			value: AGENT_A,
		});
	});

	it("transport credentials identify the caller (iframe relays without api_key)", async () => {
		const asB = await callTool(
			"get_cart_full",
			{ checkout_id: "co_a" },
			{ Authorization: `Bearer ${KEY_B}` },
		);
		expect(asB.text).toMatch(/not found/i);
		const asA = await callTool(
			"get_cart_full",
			{ checkout_id: "co_a" },
			{ Authorization: `Bearer ${KEY_A}` },
		);
		expect(asA.text).toContain("1 Secret St");
	});

	it("bad transport credentials are rejected, not downgraded to anonymous", async () => {
		const r = await callTool("get_store_info", {}, { Authorization: "Bearer not-a-key" });
		expect(r.status).toBe(401);
	});

	it("behind a trusted transport, keyless iframe relays act on a checkout an AGENT_API_KEYS agent created", async () => {
		// The model called create_checkout with api_key; the MCP Apps iframe
		// relays get_cart_full without it (convention: no api_key in iframes).
		const r = await callTool("get_cart_full", { checkout_id: "co_a" });
		expect(r.text).toContain("1 Secret St");
		// …while keyed agents stay isolated from each other.
		expect((await callTool("get_cart_full", { checkout_id: "co_a", api_key: KEY_B })).text).toMatch(
			/not found/i,
		);
	});

	it("keyless trusted-transport calls never reach a registry agent's or an OAuth customer's checkout", async () => {
		saleor({
			co_reg: checkout("co_reg", "openai-registry-agent"),
			co_cust: {
				...checkout("co_cust", "chatgpt"),
				metadata: [
					{ key: "ucp.agent_id", value: "chatgpt" },
					{ key: "ucp.user_id", value: "VXNlcjox" },
				],
			},
		});
		for (const id of ["co_reg", "co_cust"]) {
			const r = await callTool("get_cart_full", { checkout_id: id });
			expect(r.text, id).toMatch(/not found/i);
			expect(r.text, id).not.toContain("1 Secret St");
		}
	});

	it("production without credentials or MCP_TRUST_TRANSPORT is unauthorized", async () => {
		vi.stubEnv("NODE_ENV", "production");
		const r = await callTool("get_cart_full", { checkout_id: "co_a" });
		expect(r.text).toMatch(/unauthorized|Invalid or missing api_key/i);
		expect(r.text).not.toContain("1 Secret St");
	});
});
