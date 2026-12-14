/**
 * MCP step 7: ext-apps 2.1 bridges App tools and WebMCP (`document.modelContext`)
 * both ways unless told not to. The views register no tools and must not turn
 * whatever their iframe registers into MCP tools, so the bridge stays off.
 */
import { describe, expect, it, vi } from "vitest";

const constructed = vi.hoisted(() => [] as unknown[][]);

vi.mock("@modelcontextprotocol/ext-apps", () => ({
	App: class {
		ontoolresult: unknown = null;
		constructor(...args: unknown[]) {
			constructed.push(args);
		}
		connect() {
			return Promise.resolve();
		}
	},
}));

describe("MCP Apps view bridge", () => {
	it("creates the App with the WebMCP bridge disabled", async () => {
		const { createBridge } = await import("@/mcp-apps/src/bridge");
		createBridge("product-list");
		expect(constructed).toHaveLength(1);
		expect(constructed[0]![0]).toMatchObject({ name: "product-list" });
		expect(constructed[0]![2]).toEqual({ webMcpBridge: false });
	});
});
