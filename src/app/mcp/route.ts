import { createMcpHandler } from "@modelcontextprotocol/server";
import { createPublicServer } from "@/lib/channels/mcp";
import { serveMcp } from "@/lib/channels/mcp/http";
import { siteAllows } from "@/lib/site/features";

/**
 * Public MCP endpoint: the store catalog for any AI agent.
 *
 * One URL serves both protocol revisions through the SDK's
 * `createMcpHandler`:
 *
 *   - 2026-07-28 (stateless, per-request `_meta` envelope, `server/discover`)
 *   - 2025-11-25 (`initialize` handshake), served per request by the SDK's
 *     stateless legacy fallback. GET and DELETE (2025 session operations)
 *     are answered 405 by the SDK.
 *
 * Only catalog tools and the product MCP Apps views live here. Credentials
 * on the request are ignored entirely; carts, checkouts and orders are on
 * the authenticated `/mcp/shop` endpoint (`src/app/mcp/shop/route.ts`).
 */

const handler = createMcpHandler(() => createPublicServer(), {
	// Default response mode "auto": a single JSON body, because no tool emits
	// mid-call notifications. The legacy leg uses the SDK's stateless defaults.
	onerror: (error) => console.error("[MCP] Request handling error:", error.message),
});

async function handleMcpRequest(request: Request): Promise<Response> {
	// Site layer: features.mcp = false in src/site/config.ts switches the endpoint off.
	if (!siteAllows("mcp")) return new Response("Not Found", { status: 404 });
	return serveMcp(handler, request, { endpoint: "/mcp", startedAt: Date.now() });
}

export async function GET(request: Request) {
	return handleMcpRequest(request);
}

export async function POST(request: Request) {
	return handleMcpRequest(request);
}

export async function DELETE(request: Request) {
	return handleMcpRequest(request);
}
