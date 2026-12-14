import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { verifyAgentRequest } from "@/lib/protocols/shared/auth";
import { createMcpServer } from "@/mcp-server";
import type { McpRequestContext } from "@/mcp-server/caller";

/**
 * MCP (Model Context Protocol) endpoint for AI agents.
 *
 * Uses the Streamable HTTP transport (Web Standard APIs).
 * Stateless mode — each request creates a fresh server+transport pair.
 *
 * POST /mcp — JSON-RPC messages (initialize, tool calls, etc.)
 * GET  /mcp — SSE stream for server-initiated notifications
 * DELETE /mcp — Session termination (no-op in stateless mode)
 *
 * Auth (SEC-04): the catalog tools are public. When the HTTP request carries
 * agent credentials (UCP signature, OAuth bearer or legacy bearer), they are
 * verified here with the same `verifyAgentRequest` as the REST routes; bad
 * credentials are a 401/403, never a silent downgrade to anonymous. The
 * verified identity is handed to the commerce tools, which also accept an
 * `api_key` argument and otherwise fall back to the trusted-transport rule
 * (see `src/mcp-server/caller.ts`). Splitting the commerce tools onto their
 * own authenticated endpoint is an open product decision (review SEC-04).
 */

function hasAgentCredentials(request: Request): boolean {
	const auth = request.headers.get("Authorization");
	if (auth?.startsWith("Bearer ")) return true;
	return Boolean(request.headers.get("UCP-Signature") && request.headers.get("UCP-Agent"));
}

function jsonRpcError(status: number, code: number, message: string): Response {
	return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status });
}

/**
 * Verify transport credentials. `verifyAgentRequest` consumes the body, so on
 * success the request is rebuilt from the body text it returns.
 */
async function authenticateTransport(
	request: Request,
): Promise<{ ok: true; request: Request; ctx: McpRequestContext } | { ok: false; response: Response }> {
	if (!hasAgentCredentials(request)) return { ok: true, request, ctx: {} };

	const verify = await verifyAgentRequest(request);
	if (!verify.ok) return { ok: false, response: jsonRpcError(verify.status, -32001, verify.reason) };

	const headers = new Headers(request.headers);
	headers.delete("content-length");
	const hasBody = request.method !== "GET" && request.method !== "HEAD";
	const rebuilt = new Request(request.url, {
		method: request.method,
		headers,
		...(hasBody ? { body: verify.bodyText } : {}),
	});
	return { ok: true, request: rebuilt, ctx: { transportAuth: verify } };
}

async function handleMcpRequest(incoming: Request): Promise<Response> {
	const authed = await authenticateTransport(incoming);
	if (!authed.ok) return authed.response;
	const { request, ctx } = authed;

	const server = createMcpServer(ctx);

	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: undefined, // stateless mode
		enableJsonResponse: true, // prefer JSON over SSE for simple request/response
	});

	await server.connect(transport);

	try {
		return await transport.handleRequest(request);
	} catch (err) {
		console.error("[MCP] Request handling error:", err);
		return jsonRpcError(500, -32603, "Internal server error");
	}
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
