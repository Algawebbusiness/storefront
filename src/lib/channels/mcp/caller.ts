/**
 * Who is calling an MCP commerce tool, and the guard every such call runs
 * through (code review SEC-04, channel-core §3.3).
 *
 * Commerce tools are registered only on the authenticated `/mcp/shop`
 * endpoint. Its route verifies the transport credentials (OAuth bearer,
 * signed request, or registry/legacy API key as bearer) with the same
 * `verifyAgentRequest` as the REST routes *before* the MCP handler runs, and
 * hands the result to the server factory as a {@link Principal}. There is no
 * other identity source: no `api_key` tool argument (it would be visible to
 * the model, to host logs and to MCP Apps iframes) and no trusted-transport
 * fallback.
 *
 * Every commerce tool body runs inside {@link runMcpTool}, which calls the
 * shared `runGuarded` chain (scope → limits → activity log). Ownership and
 * the money path stay where they are for the REST routes:
 * `loadOwnedCheckout`, `completeCheckout`, `callerOwnsOrder`.
 */
import type { GuardContext } from "@/lib/commerce/guard";
import { runGuarded } from "@/lib/commerce/guard";
import type { AgentAuthSuccess } from "@/lib/commerce/identity/authenticate";
import type { AgentIdentity, AgentScope } from "@/lib/commerce/identity/registry-types";
import type { Principal } from "@/lib/commerce/model/principal";

/** Per-request context the `/mcp/shop` route hands to the shop server factory. */
export interface McpShopContext {
	/** Channel-neutral identity of the verified caller. */
	principal?: Principal;
	/** Route-auth view of the same caller, for ownership checks and checkout binding. */
	caller?: McpCaller;
}

/** The caller as the ownership guards and the completion core expect it. */
export interface McpCaller {
	agent: AgentIdentity;
	userContext?: AgentAuthSuccess["userContext"];
}

/** Any text-only tool result a commerce tool returns. */
export interface McpToolResult {
	[key: string]: unknown;
	content: Array<{ type: "text"; text: string }>;
	isError?: boolean;
}

/** The MCP tool result shape these helpers produce. */
export interface McpTextResult {
	[key: string]: unknown;
	content: [{ type: "text"; text: string }];
	isError?: boolean;
}

const ERROR_STATUS: Record<string, number> = {
	unauthorized: 401,
	forbidden: 403,
	not_found: 404,
	conflict: 409,
	idempotency_conflict: 409,
	in_progress: 409,
	rate_limited: 429,
	upstream_error: 502,
	unavailable: 503,
};

/** HTTP-like status of results built by `mcpError`, for the audit log only (never serialized). */
const resultStatus = new WeakMap<object, number>();

export function mcpError(code: string, message: string, extra: Record<string, unknown> = {}): McpTextResult {
	const result: McpTextResult = {
		content: [{ type: "text", text: JSON.stringify({ error: message, code, ...extra }) }],
		isError: true,
	};
	resultStatus.set(result, ERROR_STATUS[code] ?? 400);
	return result;
}

export interface McpToolScope {
	caller: McpCaller;
	principal: Principal;
	/** Record what the audit entry for this call should say. */
	note: (entry: { resourceId?: string; statusCode?: number; amountCents?: number }) => void;
}

export interface McpToolOperation {
	/** Tool name; logged as `mcp.<action>`. */
	action: string;
	scope: AgentScope;
	/** Checkout / order id the call targets, when known up front. */
	resourceId?: string;
}

/**
 * Run one commerce tool call behind the shared guard chain. Refuses outright
 * when the server was built without a verified caller (which the `/mcp/shop`
 * route never does, so this is defense in depth).
 */
export async function runMcpTool<R extends McpToolResult>(
	ctx: McpShopContext,
	op: McpToolOperation,
	fn: (scope: McpToolScope) => Promise<R>,
): Promise<R | McpTextResult> {
	const { principal, caller } = ctx;
	if (!principal || !caller) {
		return mcpError("unauthorized", "Agent credentials required (use the /mcp/shop endpoint)");
	}
	let noted: number | undefined;
	const outcome = await runGuarded<R>(
		principal,
		{
			action: `mcp.${op.action}`,
			scope: op.scope,
			...(op.resourceId ? { resourceId: op.resourceId } : {}),
			statusCode: (result) => noted ?? resultStatus.get(result) ?? (result.isError ? 400 : 200),
		},
		(g: GuardContext) =>
			fn({
				caller,
				principal,
				note: (entry) => {
					if (entry.statusCode !== undefined) noted = entry.statusCode;
					if (entry.amountCents !== undefined) g.reportAmountCents(entry.amountCents);
					if (entry.resourceId) g.reportResourceId(entry.resourceId);
				},
			}),
	);
	if (outcome.kind === "ok") return outcome.value;
	if (outcome.kind === "forbidden") return mcpError("forbidden", outcome.reason);
	return mcpError("rate_limited", outcome.reason, {
		...(outcome.retryAfterSeconds !== undefined ? { retry_after_s: outcome.retryAfterSeconds } : {}),
	});
}

/** Record the HTTP-like status of a plain (non-`isError`) result for the audit log. */
export function tagStatus<T extends object>(result: T, status: number): T {
	resultStatus.set(result, status);
	return result;
}
