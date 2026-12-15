/**
 * The one guard chain. Every channel (UCP and ACP routes, MCP commerce
 * tools) runs a commerce operation through `runGuarded`:
 *
 *   scope → amount (money ops) → rate / session / spending limits → fn → activity log
 *
 * Authentication happens before this (`verifyAgentRequest` → `toPrincipal`);
 * ownership and the money path (completion lock, spend reservation, approval
 * gate, pinned charge) stay in the services that own them
 * (`completeCheckout`, `loadOwnedCheckout` in `commerce/services`). This keeps one place
 * where scope and limits are checked and every call is audited, without
 * moving the money-path ordering that the security fixes depend on.
 *
 * Channel-neutral: returns a {@link GuardOutcome}; each adapter turns the
 * non-ok outcomes into its own error envelope.
 */
import {
	buildRequestSummary,
	logAgentAction,
	type AgentActionStatus,
	type AgentActivityEntry,
} from "@/lib/commerce/identity/activity-log";
import { checkLimits } from "@/lib/commerce/identity/limits";
import { hasScope, type AgentScope } from "@/lib/commerce/identity/registry-types";
import type { Principal } from "@/lib/commerce/model/principal";

export interface GuardOperation<T> {
	/** Action verb for the audit log, e.g. `cart.create`, `checkout.complete`. */
	action: string;
	/** Scope the agent must hold. */
	scope: AgentScope;
	/** Resource the call touches (checkout / order id), logged. */
	resourceId?: string;
	/** Session key for `sessions_per_day`; defaults to `resourceId`. */
	sessionId?: string;
	/**
	 * Amount this call moves, in minor units, for the spending cap. Called only
	 * after the scope check. `null` skips the spending check (rate and session
	 * limits still apply).
	 */
	amountCents?: () => Promise<number | null> | number | null;
	/** Raw request body; summarized (PII-scrubbed) into the log unless `logRequestBody` is false. */
	requestBody?: string;
	/** `false` on calls whose body carries a credential (payment tokens): nothing is summarized. */
	logRequestBody?: boolean;
	/** HTTP-like status of a result, for the log. Defaults to 200. */
	statusCode?: (value: T) => number;
}

export interface GuardContext {
	principal: Principal;
	/** Report the amount the call actually moved (e.g. total read under the lock). */
	reportAmountCents: (amountCents: number) => void;
	/** Report the resource the call created or resolved (e.g. a new checkout id). */
	reportResourceId: (resourceId: string) => void;
}

export type GuardOutcome<T> =
	| { kind: "ok"; value: T }
	| { kind: "forbidden"; reason: string }
	| { kind: "rate_limited"; reason: string; retryAfterSeconds?: number };

function logStatus(statusCode: number): AgentActionStatus {
	if (statusCode === 401 || statusCode === 403 || statusCode === 429) return "denied";
	return statusCode >= 400 ? "error" : "success";
}

/** Run `fn` behind scope, limits and the activity log for `principal`. */
export async function runGuarded<T>(
	principal: Principal,
	op: GuardOperation<T>,
	fn: (ctx: GuardContext) => Promise<T>,
): Promise<GuardOutcome<T>> {
	const { agent } = principal;
	if (!hasScope(agent, op.scope)) {
		return { kind: "forbidden", reason: `Agent missing scope: ${op.scope}` };
	}

	const amountCents = op.amountCents ? ((await op.amountCents()) ?? null) : null;
	const sessionId = op.sessionId ?? op.resourceId ?? null;
	const limit = await checkLimits(agent, amountCents, sessionId);
	if (!limit.allowed) {
		return {
			kind: "rate_limited",
			reason: limit.reason,
			...(limit.retry_after_s !== undefined && { retryAfterSeconds: limit.retry_after_s }),
		};
	}

	const entry: Omit<AgentActivityEntry, "status" | "status_code" | "duration_ms"> = {
		agent_id: agent.id,
		action: op.action,
		scope: op.scope,
		...(op.resourceId ? { resource_id: op.resourceId } : {}),
		...(amountCents !== null ? { amount_cents: amountCents } : {}),
		...(op.requestBody && op.logRequestBody !== false
			? { request_summary: buildRequestSummary(op.requestBody) }
			: {}),
	};
	const ctx: GuardContext = {
		principal,
		reportAmountCents: (cents) => {
			entry.amount_cents = cents;
		},
		reportResourceId: (id) => {
			entry.resource_id = id;
		},
	};

	const start = Date.now();
	let statusCode = 200;
	try {
		const value = await fn(ctx);
		statusCode = op.statusCode?.(value) ?? 200;
		return { kind: "ok", value };
	} catch (err) {
		statusCode = 500;
		throw err;
	} finally {
		logAgentAction({
			...entry,
			status: logStatus(statusCode),
			status_code: statusCode,
			duration_ms: Date.now() - start,
		});
	}
}
