/**
 * Who is calling an MCP commerce tool (code review SEC-04).
 *
 * MCP tools used to check only "is this api_key in AGENT_API_KEYS?", then act
 * on any checkout/order ID they were given: no ownership, spending caps,
 * approval gate, completion lock or activity log. Every commerce tool now
 * resolves a concrete agent identity first and applies the same rules as the
 * UCP/ACP REST routes (shared `loadOwnedCheckout`, `completeCheckoutForAgent`,
 * `checkLimits`, `logAgentAction`).
 *
 * Identity sources, strongest first:
 *   1. transport — the `/mcp` HTTP request carried agent credentials
 *      (signed request, OAuth bearer, or legacy bearer) and `verifyAgentRequest`
 *      accepted them. MCP Apps hosts re-send the same transport headers for
 *      iframe-relayed calls, so this also covers `*_full` / app-only tools.
 *   2. api_key — the tool argument, verified exactly like a REST bearer
 *      (legacy key → `legacy-bearer:<fingerprint>`, OAuth JWT → customer).
 *   3. trusted transport — no credentials at all, accepted only in dev/test or
 *      when the operator set `MCP_TRUST_TRANSPORT=true` (auth proxy in front of
 *      `/mcp`). Every such caller shares ONE identity, so they also share
 *      carts, and it may also act on carts of the shared `AGENT_API_KEYS`
 *      agents (an MCP Apps iframe relays without the model's `api_key`), never
 *      on a registry agent's or an OAuth customer's. Prefer per-agent
 *      transport credentials in production.
 */

import { hasScope, type AgentIdentity, type AgentScope } from "@/lib/commerce/identity/registry-types";
import { logAgentAction } from "@/lib/commerce/identity/activity-log";
import {
	SYNTHETIC_LEGACY_AGENT,
	verifyAgentRequest,
	type AgentAuthSuccess,
} from "@/lib/commerce/identity/authenticate";
import { checkLimits } from "@/lib/commerce/identity/limits";
import { TRUSTED_TRANSPORT_AGENT_ID } from "@/lib/commerce/identity/ownership";
import { isMcpApiKeyAuthorized, transportTrusted } from "./tools/api-key-auth";

/** Per-request context the `/mcp` route hands to `createMcpServer`. */
export interface McpRequestContext {
	/** Set when the HTTP request itself carried verified agent credentials. */
	transportAuth?: AgentAuthSuccess;
}

export interface McpCaller {
	agent: AgentIdentity;
	userContext?: AgentAuthSuccess["userContext"];
	source: "transport" | "api_key" | "trusted_transport";
}

/** Shared identity of credential-less callers behind a trusted transport. */
export { TRUSTED_TRANSPORT_AGENT_ID };

/** The MCP tool result shape these helpers produce. */
export interface McpTextResult {
	[key: string]: unknown;
	content: [{ type: "text"; text: string }];
	isError?: boolean;
}

export function mcpError(code: string, message: string, extra: Record<string, unknown> = {}): McpTextResult {
	return {
		content: [{ type: "text", text: JSON.stringify({ error: message, code, ...extra }) }],
		isError: true,
	};
}

function fromAuth(auth: AgentAuthSuccess, source: McpCaller["source"]): McpCaller {
	return {
		agent: auth.agent,
		...(auth.userContext ? { userContext: auth.userContext } : {}),
		source,
	};
}

/** Resolve the calling agent, or `null` when the call is not authenticated. */
export async function resolveMcpCaller(
	ctx: McpRequestContext,
	apiKey: string | undefined,
): Promise<McpCaller | null> {
	if (ctx.transportAuth) return fromAuth(ctx.transportAuth, "transport");

	if (apiKey !== undefined && apiKey !== "") {
		const verify = await verifyAgentRequest(
			new Request("https://mcp.invalid/mcp", {
				method: "POST",
				headers: { Authorization: `Bearer ${apiKey}` },
			}),
		);
		if (verify.ok) return fromAuth(verify, "api_key");
		// A rejected OAuth token / suspended agent never falls back to anything.
		if (verify.status === 403 || apiKey.startsWith("eyJ")) return null;
		// No AGENT_API_KEYS configured: the historical MCP rule accepts the call
		// only behind a trusted transport (dev/test or MCP_TRUST_TRANSPORT).
		if (!isMcpApiKeyAuthorized(apiKey)) return null;
	} else if (!transportTrusted()) {
		return null;
	}

	return {
		agent: { ...SYNTHETIC_LEGACY_AGENT, id: TRUSTED_TRANSPORT_AGENT_ID },
		source: "trusted_transport",
	};
}

export type McpGuardResult = { ok: true; caller: McpCaller } | { ok: false; result: McpTextResult };

/**
 * Authenticate + authorize one commerce tool call: identity, scope, and the
 * per-agent request rate (spending caps are enforced by the completion core).
 */
export async function guardMcpTool(
	ctx: McpRequestContext,
	apiKey: string | undefined,
	scope: AgentScope,
): Promise<McpGuardResult> {
	const caller = await resolveMcpCaller(ctx, apiKey);
	if (!caller) return { ok: false, result: mcpError("unauthorized", "Invalid or missing api_key") };
	if (!hasScope(caller.agent, scope)) {
		return { ok: false, result: mcpError("forbidden", `Agent missing scope: ${scope}`) };
	}
	const limit = await checkLimits(caller.agent);
	if (!limit.allowed) {
		return {
			ok: false,
			result: mcpError("rate_limited", limit.reason, {
				...(limit.retry_after_s !== undefined ? { retry_after_s: limit.retry_after_s } : {}),
			}),
		};
	}
	return { ok: true, caller };
}

/** Audit-log one MCP commerce tool call (same sink as the REST routes). */
export function logMcpToolCall(
	caller: McpCaller,
	entry: {
		action: string;
		scope: AgentScope;
		resourceId?: string;
		statusCode: number;
		startedAt: number;
		amountCents?: number;
	},
): void {
	logAgentAction({
		agent_id: caller.agent.id,
		action: `mcp.${entry.action}`,
		scope: entry.scope,
		...(entry.resourceId ? { resource_id: entry.resourceId } : {}),
		...(entry.amountCents !== undefined ? { amount_cents: entry.amountCents } : {}),
		status:
			entry.statusCode < 400 ? "success" : [401, 403, 429].includes(entry.statusCode) ? "denied" : "error",
		status_code: entry.statusCode,
		duration_ms: Date.now() - entry.startedAt,
	});
}
