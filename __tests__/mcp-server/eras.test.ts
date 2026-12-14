/**
 * MCP protocol eras (docs/specs/mcp-2026-07-28.md, steps 1–2): one `/mcp` URL
 * serves revision 2026-07-28 (`server/discover`, per-request `_meta`
 * envelope) and 2025-11-25 (`initialize` handshake) from the same server
 * factory, including the MCP Apps `_meta.ui` metadata on tools and views.
 *
 * Driven through the real Next.js route handler with raw JSON-RPC, so the
 * wire format of both eras is what is asserted.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	LEGACY_REVISION,
	MODERN_REVISION,
	legacyRequest,
	modernRequest,
	readJsonRpc,
	type RpcCall,
} from "./jsonrpc-helpers";

vi.mock("@/lib/channels/mcp/apps/serve-html", () => ({
	loadThemedView: async () => "<!doctype html><html><head></head><body>view</body></html>",
}));

const { GET, POST, DELETE } = await import("@/app/mcp/route");
const { brandConfig } = await import("@/config/brand");
const { MCP_SERVED_REVISIONS } = await import("@/lib/channels/mcp");

const URL = "http://localhost/mcp";

type Era = "modern" | "legacy";

async function rpc(era: Era, call: RpcCall, headers: Record<string, string> = {}) {
	const req = era === "modern" ? modernRequest(URL, call, headers) : legacyRequest(URL, call, headers);
	const res = await POST(req);
	return { res, body: await readJsonRpc(res) };
}

interface ListedTool {
	name: string;
	_meta?: { ui?: { resourceUri?: string; visibility?: string[] } };
}

describe("MCP eras on /mcp", () => {
	beforeEach(() => {
		vi.spyOn(console, "info").mockImplementation(() => {});
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	describe("2026-07-28 (modern)", () => {
		it("answers server/discover with the modern revision, server identity and fixed capabilities", async () => {
			const { res, body } = await rpc("modern", { method: "server/discover" });
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toContain("application/json");
			const result = body.result as Record<string, unknown>;
			expect(result.supportedVersions).toContain(MODERN_REVISION);
			expect(MCP_SERVED_REVISIONS).toEqual([MODERN_REVISION, LEGACY_REVISION]);
			expect(result.capabilities).toMatchObject({
				tools: { listChanged: false },
				resources: { listChanged: false },
			});
			expect(result.capabilities).not.toHaveProperty("logging");
			const meta = result._meta as Record<string, { name: string; title?: string; version: string }>;
			expect(meta["io.modelcontextprotocol/serverInfo"]).toMatchObject({
				name: "saleor-storefront",
				title: brandConfig.siteName,
			});
		});

		it("lists tools with public cache hints and MCP Apps metadata", async () => {
			const { body } = await rpc("modern", { method: "tools/list" });
			const result = body.result as { tools: ListedTool[]; ttlMs: number; cacheScope: string };
			expect(result.cacheScope).toBe("public");
			expect(result.ttlMs).toBeGreaterThan(0);
			const names = result.tools.map((t) => t.name);
			expect(names).toContain("get_store_info");
			const search = result.tools.find((t) => t.name === "search_products");
			expect(search?._meta?.ui?.resourceUri).toBe("ui://saleor/product-list.html");
		});

		it("calls get_store_info", async () => {
			const { body } = await rpc("modern", {
				method: "tools/call",
				params: { name: "get_store_info", arguments: {} },
			});
			expect(body.error).toBeUndefined();
			expect(body.result?.isError).toBeFalsy();
			expect(body.result?.content?.[0]?.text).toContain(brandConfig.siteName);
		});

		it("reads a ui:// view with its MIME profile and CSP metadata", async () => {
			const { body } = await rpc("modern", {
				method: "resources/read",
				params: { uri: "ui://saleor/product-list.html" },
			});
			const contents = (body.result as { contents: Array<Record<string, unknown>> }).contents;
			expect(contents[0]).toMatchObject({
				uri: "ui://saleor/product-list.html",
				mimeType: "text/html;profile=mcp-app",
			});
			expect((contents[0]!._meta as { ui?: { csp?: unknown } }).ui?.csp).toBeDefined();
		});

		it("rejects a revision the endpoint does not serve", async () => {
			const req = modernRequest(URL, { method: "tools/list" });
			const body = JSON.parse(await req.text()) as { params: { _meta: Record<string, unknown> } };
			body.params._meta["io.modelcontextprotocol/protocolVersion"] = "2099-01-01";
			const res = await POST(
				new Request(URL, {
					method: "POST",
					headers: { ...Object.fromEntries(req.headers), "mcp-protocol-version": "2099-01-01" },
					body: JSON.stringify(body),
				}),
			);
			const message = await readJsonRpc(res);
			expect(message.error).toBeDefined();
		});
	});

	describe("2025-11-25 (legacy)", () => {
		it("completes the initialize handshake", async () => {
			const { res, body } = await rpc("legacy", {
				method: "initialize",
				params: {
					protocolVersion: LEGACY_REVISION,
					capabilities: {},
					clientInfo: { name: "vitest", version: "1.0.0" },
				},
			});
			expect(res.status).toBe(200);
			const result = body.result as {
				protocolVersion: string;
				serverInfo: { name: string };
				capabilities: unknown;
			};
			expect(result.protocolVersion).toBe(LEGACY_REVISION);
			expect(result.serverInfo.name).toBe("saleor-storefront");
			expect(result.capabilities).toMatchObject({ tools: { listChanged: false } });
		});

		it("lists tools without 2026-only cache fields, with MCP Apps metadata", async () => {
			const { body } = await rpc("legacy", { method: "tools/list" });
			const result = body.result as { tools: ListedTool[] };
			expect(result).not.toHaveProperty("ttlMs");
			const search = result.tools.find((t) => t.name === "search_products");
			expect(search?._meta?.ui?.resourceUri).toBe("ui://saleor/product-list.html");
		});

		it("calls get_store_info", async () => {
			const { body } = await rpc("legacy", {
				method: "tools/call",
				params: { name: "get_store_info", arguments: {} },
			});
			expect(body.result?.content?.[0]?.text).toContain(brandConfig.siteName);
		});

		it("reads a ui:// view", async () => {
			const { body } = await rpc("legacy", {
				method: "resources/read",
				params: { uri: "ui://saleor/product-detail.html" },
			});
			const contents = (body.result as { contents: Array<Record<string, unknown>> }).contents;
			expect(contents[0]?.mimeType).toBe("text/html;profile=mcp-app");
		});

		it("answers 2025 session operations (GET/DELETE) with 405 in stateless mode", async () => {
			expect((await GET(new Request(URL, { headers: { accept: "text/event-stream" } }))).status).toBe(405);
			expect((await DELETE(new Request(URL, { method: "DELETE" }))).status).toBe(405);
		});
	});

	it("both eras expose the same tools in the same, deterministic order", async () => {
		const modern = (await rpc("modern", { method: "tools/list" })).body.result as { tools: ListedTool[] };
		const legacy = (await rpc("legacy", { method: "tools/list" })).body.result as { tools: ListedTool[] };
		const again = (await rpc("modern", { method: "tools/list" })).body.result as { tools: ListedTool[] };
		expect(modern.tools.map((t) => t.name)).toEqual(legacy.tools.map((t) => t.name));
		expect(modern.tools.map((t) => t.name)).toEqual(again.tools.map((t) => t.name));
	});

	it("records the era, method and tool of each request", async () => {
		const info = vi.mocked(console.info);
		await rpc("modern", { method: "tools/call", params: { name: "get_store_info", arguments: {} } });
		await rpc("legacy", { method: "tools/list" });
		const lines = info.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith("[mcp-telemetry]"));
		expect(lines).toHaveLength(2);
		expect(JSON.parse(lines[0]!.slice("[mcp-telemetry] ".length))).toMatchObject({
			era: "modern",
			method: "tools/call",
			tool: "get_store_info",
			status: 200,
		});
		expect(JSON.parse(lines[1]!.slice("[mcp-telemetry] ".length))).toMatchObject({
			era: "legacy",
			method: "tools/list",
		});
	});

	it("MCP_TELEMETRY=off silences the request telemetry", async () => {
		vi.stubEnv("MCP_TELEMETRY", "off");
		await rpc("modern", { method: "tools/list" });
		const lines = vi
			.mocked(console.info)
			.mock.calls.filter((c) => String(c[0]).startsWith("[mcp-telemetry]"));
		expect(lines).toHaveLength(0);
	});
});
