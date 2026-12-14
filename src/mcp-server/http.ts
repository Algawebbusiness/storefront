/**
 * HTTP plumbing shared by the two MCP endpoints:
 *
 *   - `/mcp`       public catalog server, no credentials read at all
 *   - `/mcp/shop`  authenticated commerce server, Bearer/signature required
 *                  at the HTTP layer before the MCP handler runs
 *
 * Both serve 2026-07-28 and 2025-11-25 through the SDK's `createMcpHandler`.
 */
import { isLegacyRequest, type AuthInfo, type McpHttpHandler } from "@modelcontextprotocol/server";
import type { AgentAuthSuccess } from "@/lib/commerce/identity/authenticate";
import { toPrincipal } from "@/lib/commerce/identity/principal";
import { recordMcpRequest, type McpEra } from "./apps/telemetry";
import type { McpShopContext } from "./caller";

export type McpEndpoint = "/mcp" | "/mcp/shop";

/** Key under `AuthInfo.extra` that carries the verified agent identity. */
const AGENT_AUTH_KEY = "agentAuth";

export function jsonRpcError(status: number, code: number, message: string, headers?: HeadersInit): Response {
	return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status, headers });
}

/** True when the request carries agent credentials (Bearer, or a UCP signature pair). */
export function hasAgentCredentials(request: Request): boolean {
	const auth = request.headers.get("Authorization");
	if (auth?.startsWith("Bearer ")) return true;
	return Boolean(request.headers.get("UCP-Signature") && request.headers.get("UCP-Agent"));
}

/** Verified identity → SDK `AuthInfo`. The raw credential never leaves the route. */
export function toAuthInfo(auth: AgentAuthSuccess): AuthInfo {
	return {
		token: "[verified]",
		clientId: auth.agent.id,
		scopes: [...auth.agent.scope],
		extra: { [AGENT_AUTH_KEY]: auth },
	};
}

/** SDK `AuthInfo` → the per-request context the shop server's tools use. */
export function shopContextFromAuthInfo(authInfo: AuthInfo | undefined): McpShopContext {
	const auth = authInfo?.extra?.[AGENT_AUTH_KEY] as AgentAuthSuccess | undefined;
	if (!auth) return {};
	return {
		principal: toPrincipal(auth, "mcp"),
		caller: { agent: auth.agent, ...(auth.userContext ? { userContext: auth.userContext } : {}) },
	};
}

/**
 * `verifyAgentRequest` consumes the body; rebuild a readable request from the
 * body text it returns.
 */
export function rebuildRequest(request: Request, bodyText: string): Request {
	const headers = new Headers(request.headers);
	headers.delete("content-length");
	const hasBody = request.method !== "GET" && request.method !== "HEAD";
	return new Request(request.url, {
		method: request.method,
		headers,
		...(hasBody ? { body: bodyText } : {}),
	});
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

/** Run one request through an MCP handler, with era telemetry and a JSON-RPC 500 on crashes. */
export async function serveMcp(
	handler: McpHttpHandler,
	request: Request,
	opts: { endpoint: McpEndpoint; startedAt: number; authInfo?: AuthInfo },
): Promise<Response> {
	const summary = await describeRequest(request);
	let response: Response;
	try {
		response = await handler.fetch(request, opts.authInfo ? { authInfo: opts.authInfo } : undefined);
	} catch (err) {
		console.error("[MCP] Request handling error:", err);
		response = jsonRpcError(500, -32603, "Internal server error");
	}
	recordMcpRequest({
		...summary,
		endpoint: opts.endpoint,
		status: response.status,
		startedAt: opts.startedAt,
	});
	return response;
}

/**
 * Public origin of this deployment, for OAuth resource identifiers. Prefers the
 * configured storefront URL (the request URL may be an internal hop behind a
 * proxy), falling back to the request origin.
 */
export function publicOrigin(request: Request): string {
	const configured = process.env.NEXT_PUBLIC_STOREFRONT_URL;
	if (configured) {
		try {
			return new URL(configured).origin;
		} catch {
			// fall through to the request origin
		}
	}
	return new URL(request.url).origin;
}

/** RFC 8707 resource identifier of the authenticated MCP endpoint. */
export function shopResourceUrl(request: Request): URL {
	return new URL("/mcp/shop", publicOrigin(request));
}
