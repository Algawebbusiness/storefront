import { createMcpHandler, isLegacyRequest, type AuthInfo } from "@modelcontextprotocol/server";
import { verifyAgentRequest, type AgentAuthSuccess } from "@/lib/commerce/identity/authenticate";
import { createMcpServer } from "@/mcp-server";
import { recordMcpRequest, type McpEra } from "@/mcp-server/apps/telemetry";
import type { McpRequestContext } from "@/mcp-server/caller";

/**
 * MCP (Model Context Protocol) endpoint for AI agents.
 *
 * One URL serves both protocol revisions through the SDK's
 * `createMcpHandler`:
 *
 *   - 2026-07-28 (stateless, per-request `_meta` envelope, `server/discover`)
 *   - 2025-11-25 (`initialize` handshake), served per request by the SDK's
 *     stateless legacy fallback. GET and DELETE (2025 session operations)
 *     are answered 405 by the SDK.
 *
 * The same factory backs both eras, so the tool surface can't drift.
 *
 * Auth (SEC-04): the catalog tools are public. When the HTTP request carries
 * agent credentials (UCP signature, OAuth bearer or legacy bearer), they are
 * verified here with the same `verifyAgentRequest` as the REST routes; bad
 * credentials are a 401/403, never a silent downgrade to anonymous. The
 * verified identity reaches the commerce tools through the SDK's `authInfo`
 * pass-through (see `src/mcp-server/caller.ts`).
 */

/** Key under `AuthInfo.extra` that carries the verified agent identity. */
const AGENT_AUTH_KEY = "agentAuth";

const handler = createMcpHandler((sdkCtx) => createMcpServer(contextFromAuthInfo(sdkCtx.authInfo)), {
	// Default response mode "auto": a single JSON body, because no tool emits
	// mid-call notifications. The legacy leg uses the SDK's stateless defaults.
	onerror: (error) => console.error("[MCP] Request handling error:", error.message),
});

function contextFromAuthInfo(authInfo: AuthInfo | undefined): McpRequestContext {
	const agentAuth = authInfo?.extra?.[AGENT_AUTH_KEY] as AgentAuthSuccess | undefined;
	return agentAuth ? { transportAuth: agentAuth } : {};
}

function toAuthInfo(auth: AgentAuthSuccess): AuthInfo {
	return {
		// The raw credential stays in the route; tools only see the identity.
		token: "[verified]",
		clientId: auth.agent.id,
		scopes: [...auth.agent.scope],
		extra: { [AGENT_AUTH_KEY]: auth },
	};
}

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
): Promise<{ ok: true; request: Request; auth?: AgentAuthSuccess } | { ok: false; response: Response }> {
	if (!hasAgentCredentials(request)) return { ok: true, request };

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
	return { ok: true, request: rebuilt, auth: verify };
}

interface RequestSummary {
	era: McpEra;
	method?: string;
	tool?: string;
}

/**
 * Era + JSON-RPC method for telemetry. Reads a clone, so the request stays
 * readable for the handler. The era decision is the SDK's own classifier.
 */
async function describeRequest(request: Request): Promise<RequestSummary> {
	if (request.method !== "POST") return { era: "legacy" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(await request.clone().text());
	} catch {
		return { era: "legacy" };
	}
	const era: McpEra = (await isLegacyRequest(request, parsed)) ? "legacy" : "modern";
	if (Array.isArray(parsed)) return { era, method: "batch" };
	const message = parsed as { method?: unknown; params?: { name?: unknown } } | null;
	const method = typeof message?.method === "string" ? message.method : undefined;
	const tool =
		method === "tools/call" && typeof message?.params?.name === "string" ? message.params.name : undefined;
	return { era, ...(method ? { method } : {}), ...(tool ? { tool } : {}) };
}

async function handleMcpRequest(incoming: Request): Promise<Response> {
	const startedAt = Date.now();
	const authed = await authenticateTransport(incoming);
	if (!authed.ok) return authed.response;
	const { request, auth } = authed;

	const summary = await describeRequest(request);
	let response: Response;
	try {
		response = await handler.fetch(request, auth ? { authInfo: toAuthInfo(auth) } : undefined);
	} catch (err) {
		console.error("[MCP] Request handling error:", err);
		response = jsonRpcError(500, -32603, "Internal server error");
	}
	recordMcpRequest({ ...summary, endpoint: "/mcp", status: response.status, startedAt });
	return response;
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
