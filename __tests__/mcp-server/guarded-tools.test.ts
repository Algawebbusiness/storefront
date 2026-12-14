/**
 * Acceptance criterion 4 of docs/specs/mcp-2026-07-28.md: every tool on
 * `/mcp/shop` that touches a checkout, cart or order goes through
 * `runGuarded` with a Principal. The test enumerates the registered tools,
 * so a new commerce tool without a guard (or without an entry here) fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readJsonRpc } from "./jsonrpc-helpers";

const runGuardedSpy = vi.fn();
vi.mock("@/lib/commerce/guard", async (importActual) => {
	const actual = await importActual<typeof import("@/lib/commerce/guard")>();
	return {
		...actual,
		runGuarded: (...args: Parameters<typeof actual.runGuarded>) => {
			runGuardedSpy(args[0], args[1]);
			return actual.runGuarded(...args);
		},
	};
});
vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: vi.fn(async () => ({ ok: true, data: { checkout: null, order: null } })),
	getDefaultChannel: () => "default-channel",
}));

const { POST } = await import("@/app/mcp/shop/route");
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");

const KEY = "sk_live_guard_test_key";

const CATALOG_TOOLS = new Set([
	"search_products",
	"list_categories",
	"get_category_products",
	"get_product_detail",
	"compare_products",
	"get_collections",
	"get_store_info",
]);

/** Minimal valid arguments per commerce tool. A new commerce tool must be added here. */
const COMMERCE_TOOL_ARGS: Record<string, Record<string, unknown>> = {
	create_checkout: { line_items: [{ variant_id: "v1", quantity: 1 }] },
	get_checkout: { checkout_id: "co_x" },
	get_checkout_full: { checkout_id: "co_x" },
	update_checkout: { checkout_id: "co_x" },
	complete_checkout: { checkout_id: "co_x", payment_token: "tok", idempotency_key: "guard-test-0001" },
	cancel_checkout: { checkout_id: "co_x" },
	get_cart: { checkout_id: "co_x" },
	get_cart_full: { checkout_id: "co_x" },
	update_cart_line: { checkout_id: "co_x", line_id: "l1", quantity: 1 },
	get_order: { order_id: "ord_x" },
	get_order_full: { order_id: "ord_x" },
};

async function rpc(body: unknown) {
	const res = await POST(
		new Request("http://localhost/mcp/shop", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				accept: "application/json, text/event-stream",
				Authorization: `Bearer ${KEY}`,
			},
			body: JSON.stringify(body),
		}),
	);
	return readJsonRpc(res);
}

describe("every /mcp/shop commerce tool runs through runGuarded", () => {
	beforeEach(() => {
		vi.stubEnv("AGENT_API_KEYS", KEY);
		vi.stubEnv("PAYLOAD_API_URL", "");
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		runGuardedSpy.mockReset();
		_resetLimitBuckets();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("the commerce tool set is exactly the one this test covers", async () => {
		const body = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
		// tools/list hides app-only tools; the app-only ones are covered by name below.
		const listed = (body.result as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
		for (const name of listed) {
			if (CATALOG_TOOLS.has(name)) continue;
			expect(Object.keys(COMMERCE_TOOL_ARGS), `unguarded or untested commerce tool: ${name}`).toContain(name);
		}
	});

	for (const [tool, args] of Object.entries(COMMERCE_TOOL_ARGS)) {
		it(`${tool} calls runGuarded with an MCP Principal`, async () => {
			const body = await rpc({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: tool, arguments: args },
			});
			expect(body.error, JSON.stringify(body.error)).toBeUndefined();
			expect(runGuardedSpy).toHaveBeenCalledTimes(1);
			const [principal, op] = runGuardedSpy.mock.calls[0] as [
				{ channel: string; agent: { id: string } },
				{ action: string },
			];
			expect(principal.channel).toBe("mcp");
			expect(principal.agent.id).toMatch(/^legacy-bearer:/);
			expect(op.action).toBe(`mcp.${tool}`);
		});
	}
});
