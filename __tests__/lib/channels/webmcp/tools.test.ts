/**
 * WebMCP step 2: page tool definitions and their registration against
 * `document.modelContext` (docs/specs/webmcp.md §4.2–4.3, §6 "Unit").
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { buildTools, WEBMCP_TOOL_NAMES } from "@/lib/channels/webmcp/tools";
import { getModelContext, registerWebMcpTools, type WebMcpTool } from "@/lib/channels/webmcp/register";

type FetchArgs = [string, RequestInit];

function fakeFetch(responses: Array<{ status: number; body: unknown }>) {
	const calls: FetchArgs[] = [];
	const fn = vi.fn(async (url: string, init: RequestInit) => {
		calls.push([url, init]);
		const next = responses.shift() ?? { status: 200, body: {} };
		return new Response(typeof next.body === "string" ? next.body : JSON.stringify(next.body), {
			status: next.status,
			headers: { "content-type": "application/json" },
		});
	});
	return { fn, calls };
}

function setup(responses: Array<{ status: number; body: unknown }> = []) {
	const f = fakeFetch(responses);
	const onCartChange = vi.fn();
	const navigate = vi.fn();
	const tools = buildTools({ channel: "default-channel", fetch: f.fn, onCartChange, navigate });
	const byName = (name: string) => tools.find((t) => t.name === name)!;
	const signal = new AbortController().signal;
	return { tools, byName, onCartChange, navigate, calls: f.calls, signal };
}

describe("WebMCP tool definitions", () => {
	it("exposes exactly the tools of the spec, in a fixed order", () => {
		const { tools } = setup();
		expect(tools.map((t) => t.name)).toEqual([
			"search_products",
			"get_product",
			"list_categories",
			"get_store_info",
			"get_cart",
			"add_to_cart",
			"update_cart_line",
			"open_checkout",
		]);
		expect([...WEBMCP_TOOL_NAMES]).toEqual(tools.map((t) => t.name));
	});

	it("stays within Chrome's tool-author budgets and the spec's name rules", () => {
		for (const tool of setup().tools) {
			expect(tool.name).toMatch(/^[a-z][a-z0-9_]{0,29}$/);
			expect(tool.description.length).toBeLessThanOrEqual(500);
			expect(tool.description.length).toBeGreaterThan(20);
			const props = (tool.inputSchema as { properties: Record<string, { description?: string }> }).properties;
			for (const p of Object.values(props)) expect((p.description ?? "").length).toBeLessThanOrEqual(150);
			// valid JSON Schema (zod can compile it) for inputs and outputs
			expect(() =>
				z.fromJSONSchema(tool.inputSchema as Parameters<typeof z.fromJSONSchema>[0]),
			).not.toThrow();
			expect(() =>
				z.fromJSONSchema(tool.outputSchema as Parameters<typeof z.fromJSONSchema>[0]),
			).not.toThrow();
			expect(() => JSON.stringify(tool.outputSchema)).not.toThrow();
		}
	});

	it("annotations: reads are read-only, cart changes consequential, product text untrusted", () => {
		const { byName } = setup();
		for (const n of ["search_products", "get_product", "list_categories", "get_store_info", "get_cart"]) {
			expect(byName(n).annotations?.readOnlyHint).toBe(true);
		}
		expect(byName("get_product").annotations?.untrustedContentHint).toBe(true);
		for (const n of ["add_to_cart", "update_cart_line"]) {
			expect(byName(n).annotations?.consequentialHint).toBe(true);
			expect(byName(n).annotations?.readOnlyHint).toBeFalsy();
		}
	});

	it("no tool can pay, set an address, sign in or read orders", () => {
		const text = JSON.stringify(setup().tools.map((t) => [t.name, t.inputSchema]));
		for (const banned of [
			"payment",
			"address",
			"email",
			"password",
			"order",
			"token",
			"checkoutId",
			"card",
		]) {
			expect(text.toLowerCase()).not.toContain(banned.toLowerCase());
		}
	});
});

describe("WebMCP tool execution", () => {
	it("search_products calls the same-origin BFF with the signal and returns the JSON value", async () => {
		const body = { query: "věnec", total: 0, results: [], more: false };
		const { byName, calls, signal } = setup([{ status: 200, body }]);
		const out = await byName("search_products").execute({ query: " věnec " }, { signal });
		expect(out).toEqual(body);
		const [url, init] = calls[0]!;
		expect(url).toBe("/api/storefront/default-channel/catalog/search?q=v%C4%9Bnec");
		expect(init.credentials).toBe("same-origin");
		expect(init.signal).toBe(signal);
		expect(init.method).toBe("GET");
	});

	it("get_product passes the slug and the variant offset", async () => {
		const { byName, calls, signal } = setup([{ status: 200, body: {} }]);
		await byName("get_product").execute({ slug: "jarní věnec", variantOffset: 10 }, { signal });
		expect(calls[0]![0]).toBe(
			"/api/storefront/default-channel/catalog/products/jarn%C3%AD%20v%C4%9Bnec?variantOffset=10",
		);
	});

	it("add_to_cart posts JSON and refreshes the page's cart", async () => {
		const { byName, calls, onCartChange, signal } = setup([{ status: 200, body: { empty: false } }]);
		await byName("add_to_cart").execute({ variantId: "var_1" }, { signal });
		const [url, init] = calls[0]!;
		expect(url).toBe("/api/storefront/default-channel/cart");
		expect(init.method).toBe("POST");
		expect(new Headers(init.headers).get("content-type")).toBe("application/json");
		expect(JSON.parse(String(init.body))).toEqual({ variantId: "var_1", quantity: 1 });
		expect(onCartChange).toHaveBeenCalledTimes(1);
	});

	it("update_cart_line patches the line; the cart is not refreshed after a failure", async () => {
		const { byName, calls, onCartChange, signal } = setup([
			{ status: 400, body: { error: { code: "invalid_input", message: "no such line", path: "$.lineId" } } },
		]);
		const out = await byName("update_cart_line").execute({ lineId: "l/1", quantity: 0 }, { signal });
		expect(calls[0]![0]).toBe("/api/storefront/default-channel/cart/lines/l%2F1");
		expect(calls[0]![1].method).toBe("PATCH");
		expect(out).toEqual({ error: { code: "invalid_input", message: "no such line", path: "$.lineId" } });
		expect(onCartChange).not.toHaveBeenCalled();
	});

	it("bad arguments are refused without a request", async () => {
		const { byName, calls, signal } = setup();
		expect(await byName("add_to_cart").execute({ variantId: "v", quantity: 0 }, { signal })).toMatchObject({
			error: { code: "invalid_input" },
		});
		expect(await byName("update_cart_line").execute({ lineId: "", quantity: 1 }, { signal })).toMatchObject({
			error: { code: "invalid_input" },
		});
		expect(await byName("search_products").execute({}, { signal })).toMatchObject({
			error: { code: "invalid_input" },
		});
		expect(calls).toHaveLength(0);
	});

	it("failures are values, never rejections (a rejection reaches the agent as an opaque error)", async () => {
		const { byName, signal } = setup([{ status: 502, body: "<html>bad gateway</html>" }]);
		await expect(byName("get_cart").execute({}, { signal })).resolves.toEqual({
			error: { code: "http_502", message: "The store did not answer" },
		});

		const throwing = buildTools({
			channel: "default-channel",
			fetch: () => Promise.reject(new TypeError("Failed to fetch")),
			onCartChange: vi.fn(),
			navigate: vi.fn(),
		});
		await expect(throwing[0]!.execute({ query: "x" }, { signal })).resolves.toMatchObject({
			error: { code: "network_error" },
		});
	});

	it("open_checkout navigates to the checkout hand-off only with items in the cart", async () => {
		vi.useFakeTimers();
		try {
			const empty = setup([{ status: 200, body: { empty: true } }]);
			expect(await empty.byName("open_checkout").execute({}, { signal: empty.signal })).toMatchObject({
				error: { code: "cart_empty" },
			});
			vi.runAllTimers();
			expect(empty.navigate).not.toHaveBeenCalled();

			const full = setup([{ status: 200, body: { empty: false } }]);
			expect(await full.byName("open_checkout").execute({}, { signal: full.signal })).toEqual({
				navigating: true,
				url: "/api/storefront/default-channel/checkout",
			});
			vi.runAllTimers();
			expect(full.navigate).toHaveBeenCalledWith("/api/storefront/default-channel/checkout");
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("registration", () => {
	let controller: AbortController;
	beforeEach(() => {
		controller = new AbortController();
	});

	function tool(name: string): WebMcpTool {
		return {
			name,
			description: "d".repeat(30),
			inputSchema: { type: "object", properties: {} },
			execute: async () => ({}),
		};
	}

	it("finds only document.modelContext with a registerTool function", () => {
		expect(getModelContext(undefined)).toBeNull();
		expect(getModelContext({})).toBeNull();
		expect(getModelContext({ modelContext: {} })).toBeNull();
		const mc = { registerTool: vi.fn() };
		expect(getModelContext({ modelContext: mc })).toBe(mc);
	});

	it("registers every tool with the abort signal, and survives one bad registration", async () => {
		const seen: string[] = [];
		const mc = {
			registerTool: vi.fn((t: WebMcpTool, opts?: { signal?: AbortSignal }) => {
				expect(opts?.signal).toBe(controller.signal);
				if (t.name === "sync_throw") throw new Error("InvalidStateError");
				if (t.name === "rejects") return Promise.reject(new Error("duplicate"));
				seen.push(t.name);
				return Promise.resolve();
			}),
		};
		const result = await registerWebMcpTools(
			mc,
			[tool("a"), tool("sync_throw"), tool("rejects"), tool("b")],
			controller.signal,
		);
		expect(seen).toEqual(["a", "b"]);
		expect(result).toEqual({ registered: ["a", "b"], failed: ["sync_throw", "rejects"] });
	});

	it("hands the registration promise to waitForToolsUntil when the browser has it", async () => {
		const waitForToolsUntil = vi.fn();
		const mc = { registerTool: vi.fn(async () => undefined), waitForToolsUntil };
		await registerWebMcpTools(mc, [tool("a")], controller.signal);
		expect(waitForToolsUntil).toHaveBeenCalledWith(expect.any(Promise));
	});
});
