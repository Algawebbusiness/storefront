/**
 * SEC-04 (code review 2026-12-13): the MCP commerce tools must enforce the
 * same object ownership, spending caps and completion rules as the UCP/ACP
 * REST routes. Driven end-to-end through the real `/mcp/shop` route
 * (JSON-RPC `tools/call`), so HTTP-layer authentication is covered too.
 *
 * Since the endpoint split (mcp-2026-07-28 steps 3–4) credentials travel only
 * in the transport (`Authorization: Bearer …`); no tool takes an `api_key`.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readJsonRpc } from "./jsonrpc-helpers";

const mockSaleorQuery = vi.fn();
vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: (...args: unknown[]) => mockSaleorQuery(...args),
	getDefaultChannel: () => "default-channel",
}));
const mockProcessStripePayment = vi.fn();
vi.mock("@/lib/channels/shared/payment", () => ({
	processStripePayment: (...args: unknown[]) => mockProcessStripePayment(...args),
}));

const { POST: SHOP_POST } = await import("@/app/mcp/shop/route");
const { POST: PUBLIC_POST } = await import("@/app/mcp/route");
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

function rpcRequest(url: string, body: unknown, headers: Record<string, string> = {}) {
	return new Request(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...headers,
		},
		body: JSON.stringify(body),
	});
}

/** `tools/call` on `/mcp/shop`, authenticated with `key` as a Bearer token (or none). */
async function callTool(name: string, args: Record<string, unknown>, key?: string) {
	const res = await SHOP_POST(
		rpcRequest(
			"http://localhost/mcp/shop",
			{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
			key ? { Authorization: `Bearer ${key}` } : {},
		),
	);
	if (res.status !== 200) return { status: res.status, res, body: null, text: await res.text() };
	// The legacy-era answer is SSE framed since the createMcpHandler switch.
	const body = await readJsonRpc(res);
	return { status: res.status, res, body, text: body.result?.content?.map((c) => c.text).join("\n") ?? "" };
}

async function listTools(post: (r: Request) => Promise<Response>, url: string, key?: string) {
	const res = await post(
		rpcRequest(
			url,
			{ jsonrpc: "2.0", id: 1, method: "tools/list" },
			key ? { Authorization: `Bearer ${key}` } : {},
		),
	);
	const body = await readJsonRpc(res);
	return (
		(body.result as { tools: Array<{ name: string; inputSchema: { properties?: object } }> }).tools ?? []
	).map((t) => t);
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
		vi.stubEnv("PAYLOAD_API_URL", "");
		vi.stubEnv("APPROVAL_THRESHOLD_CENTS", "");
		// Isolate from the shell: resource_metadata URLs derive from it.
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "");
		AGENT_A = await legacyAgentIdForToken(KEY_A);
		saleor({ co_a: checkout("co_a", AGENT_A), co_big: checkout("co_big", AGENT_A, 20_000) });
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		_resetLimitBuckets();
	});

	it("owner reads its own cart (sanity)", async () => {
		const r = await callTool("get_cart_full", { checkout_id: "co_a" }, KEY_A);
		expect(r.text).toContain("1 Secret St");
	});

	it("another agent cannot read the cart PII (get_cart_full / get_checkout_full)", async () => {
		for (const tool of ["get_cart_full", "get_checkout_full", "get_cart", "get_checkout"]) {
			const r = await callTool(tool, { checkout_id: "co_a" }, KEY_B);
			expect(r.text, tool).toMatch(/not found/i);
			expect(r.text, tool).not.toContain("1 Secret St");
			expect(r.text, tool).not.toContain("alice@example.com");
		}
	});

	it("another agent cannot change the cart or checkout", async () => {
		const line = await callTool(
			"update_cart_line",
			{ checkout_id: "co_a", line_id: "l1", quantity: 50 },
			KEY_B,
		);
		expect(line.text).toMatch(/not found/i);
		const upd = await callTool("update_checkout", { checkout_id: "co_a", email: "evil@x.io" }, KEY_B);
		expect(upd.text).toMatch(/not found/i);
		expect(mutations).toEqual([]);
	});

	it("another agent cannot pay for / complete the checkout", async () => {
		const r = await callTool(
			"complete_checkout",
			{ checkout_id: "co_a", payment_token: "tok", idempotency_key: "attempt-b-0001" },
			KEY_B,
		);
		expect(r.text).toMatch(/not found/i);
		expect(mockProcessStripePayment).not.toHaveBeenCalled();
		expect(mutations).not.toContain("ProtocolCheckoutComplete");
	});

	it("complete_checkout enforces the spending cap like REST (no charge over the cap)", async () => {
		// SYNTHETIC_LEGACY_AGENT per_session cap is $10,000; the cart is $20,000.
		const r = await callTool(
			"complete_checkout",
			{ checkout_id: "co_big", payment_token: "tok", idempotency_key: "attempt-a-big1" },
			KEY_A,
		);
		expect(r.text).toMatch(/rate_limited|cap/i);
		expect(mockProcessStripePayment).not.toHaveBeenCalled();
	});

	it("an agent-level caller cannot read someone else's order", async () => {
		const r = await callTool("get_order_full", { order_id: "ord_x" }, KEY_B);
		expect(r.text).toMatch(/not found/i);
		expect(r.text).not.toContain("alice@example.com");
	});

	describe("completion", () => {
		beforeEach(() => {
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
		});

		it("the agent that completed an order can read its receipt", async () => {
			const done = await callTool(
				"complete_checkout",
				{ checkout_id: "co_a", payment_token: "tok", idempotency_key: "attempt-a-0001" },
				KEY_A,
			);
			expect(done.text).toContain("ord_a");
			expect(mockProcessStripePayment).toHaveBeenCalledOnce();

			expect((await callTool("get_order_full", { order_id: "ord_a" }, KEY_A)).text).toContain("ord_a");
			expect((await callTool("get_order_full", { order_id: "ord_a" }, KEY_B)).text).toMatch(/not found/i);
		});

		it("a retried complete_checkout with the same idempotency_key replays the result, one charge", async () => {
			const args = { checkout_id: "co_a", payment_token: "tok", idempotency_key: "retry-key-0001" };
			const first = await callTool("complete_checkout", args, KEY_A);
			const second = await callTool("complete_checkout", args, KEY_A);
			expect(first.text).toContain("ord_a");
			expect(second.text).toBe(first.text);
			expect(mockProcessStripePayment).toHaveBeenCalledOnce();
			expect(
				mockSaleorQuery.mock.calls.filter((c) => String(c[0]).includes("checkoutComplete(")),
			).toHaveLength(1);
		});

		it("reusing an idempotency_key for another checkout is a conflict", async () => {
			saleor({ co_a: checkout("co_a", AGENT_A), co_a2: checkout("co_a2", AGENT_A) });
			const base = mockSaleorQuery.getMockImplementation()!;
			mockSaleorQuery.mockImplementation(async (query: string, vars: Record<string, unknown>) =>
				query.includes("checkoutComplete(")
					? {
							ok: true,
							data: {
								checkoutComplete: { order: { id: "ord_a", number: "1", status: "UNFULFILLED" }, errors: [] },
							},
						}
					: base(query, vars),
			);
			await callTool(
				"complete_checkout",
				{ checkout_id: "co_a", payment_token: "tok", idempotency_key: "shared-key-0001" },
				KEY_A,
			);
			const other = await callTool(
				"complete_checkout",
				{ checkout_id: "co_a2", payment_token: "tok", idempotency_key: "shared-key-0001" },
				KEY_A,
			);
			expect(other.text).toMatch(/idempotency_conflict/);
			expect(mockProcessStripePayment).toHaveBeenCalledOnce();
		});

		it("an idempotency_key is per customer: another OAuth customer of the same client gets no replay", async () => {
			vi.stubEnv("OAUTH_JWT_SECRET", "test-secret-must-be-at-least-32-chars-long-yes");
			vi.stubEnv("OAUTH_CLIENT_AGENT_MAPPING", "");
			vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "http://localhost");
			const { createTokenPair } = await import("@/lib/oauth/tokens");
			const tokenFor = async (userId: string, email: string) =>
				(
					await createTokenPair({
						userId,
						email,
						scope: "profile checkout orders",
						clientId: "shared-client",
						saleorToken: "at",
						saleorRefreshToken: "rt",
						audience: "http://localhost/mcp/shop",
					})
				).access_token;
			const owned = checkout("co_oauth", "shared-client");
			owned.metadata.push({ key: "ucp.user_id", value: "user-a" });
			saleor({ co_oauth: owned });
			const base = mockSaleorQuery.getMockImplementation()!;
			mockSaleorQuery.mockImplementation(async (query: string, vars: Record<string, unknown>) =>
				query.includes("checkoutComplete(")
					? {
							ok: true,
							data: {
								checkoutComplete: { order: { id: "ord_a", number: "1", status: "UNFULFILLED" }, errors: [] },
							},
						}
					: base(query, vars),
			);
			const args = { checkout_id: "co_oauth", payment_token: "tok", idempotency_key: "same-key-0001" };

			const first = await callTool("complete_checkout", args, await tokenFor("user-a", "alice@example.com"));
			expect(first.text).toContain("ord_a");

			const other = await callTool("complete_checkout", args, await tokenFor("user-b", "bob@example.com"));
			expect(other.text).not.toContain("ord_a");
			expect(other.text).toMatch(/not found/i);
			expect(mockProcessStripePayment).toHaveBeenCalledOnce();
		});

		it("complete_checkout without an idempotency_key is rejected before any charge", async () => {
			const r = await callTool("complete_checkout", { checkout_id: "co_a", payment_token: "tok" }, KEY_A);
			expect(r.body?.error ?? r.body?.result?.isError).toBeTruthy();
			expect(mockProcessStripePayment).not.toHaveBeenCalled();
		});
	});

	it("create_checkout binds the new checkout to the calling agent", async () => {
		await callTool("create_checkout", { line_items: [{ variant_id: "v1", quantity: 1 }] }, KEY_A);
		const bindCall = mockSaleorQuery.mock.calls.find((c) => String(c[0]).includes("ProtocolUpdateMetadata"));
		expect(bindCall).toBeDefined();
		expect((bindCall![1] as { input: unknown }).input).toContainEqual({
			key: "ucp.agent_id",
			value: AGENT_A,
		});
	});

	it("no credentials: 401 with a Bearer challenge pointing at the protected-resource metadata", async () => {
		const r = await callTool("get_cart_full", { checkout_id: "co_a" });
		expect(r.status).toBe(401);
		const challenge = r.res.headers.get("WWW-Authenticate") ?? "";
		expect(challenge).toMatch(/^Bearer /);
		expect(challenge).toContain(
			'resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp/shop"',
		);
		expect(r.text).not.toContain("1 Secret St");
		expect(mockSaleorQuery).not.toHaveBeenCalled();
	});

	it("bad credentials are a 401 challenge, never a downgrade to anonymous", async () => {
		const r = await callTool("get_store_info", {}, "not-a-key");
		expect(r.status).toBe(401);
		expect(r.res.headers.get("WWW-Authenticate")).toMatch(/invalid_token/);
	});

	it("production without AGENT_API_KEYS refuses every bearer at the HTTP layer", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("AGENT_API_KEYS", "");
		const r = await callTool("get_cart_full", { checkout_id: "co_a" }, KEY_A);
		expect(r.status).toBe(401);
		expect(r.text).not.toContain("1 Secret St");
	});

	it("no commerce tool accepts credentials as an argument", async () => {
		const tools = await listTools(SHOP_POST, "http://localhost/mcp/shop", KEY_A);
		expect(tools.length).toBeGreaterThan(7);
		for (const tool of tools) {
			expect(Object.keys(tool.inputSchema.properties ?? {}), tool.name).not.toContain("api_key");
		}
	});
});

describe("public /mcp exposes the catalog only", () => {
	beforeEach(() => {
		mockSaleorQuery.mockReset();
		vi.spyOn(console, "log").mockImplementation(() => {});
	});
	afterEach(() => vi.restoreAllMocks());

	it("lists no cart, checkout or order tool", async () => {
		const names = (await listTools(PUBLIC_POST, "http://localhost/mcp")).map((t) => t.name).sort();
		expect(names).toEqual(
			[
				"compare_products",
				"get_category_products",
				"get_collections",
				"get_product_detail",
				"get_store_info",
				"list_categories",
				"search_products",
			].sort(),
		);
	});

	it("ignores credentials instead of failing or elevating", async () => {
		const names = (await listTools(PUBLIC_POST, "http://localhost/mcp", "not-a-key")).map((t) => t.name);
		expect(names).not.toContain("get_cart_full");
		expect(names).toContain("get_store_info");
	});
});
