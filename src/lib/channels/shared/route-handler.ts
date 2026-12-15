/**
 * Shared pieces of the protocol route wrappers: the route-facing auth view,
 * route options → guard-chain operation, and the 429 `Retry-After` header.
 * Used by ACP's `withAcpRoute`; the UCP routes run through
 * `withUcpOperation` (`channels/ucp/route.ts`), which replaced the
 * pre-2026-08-25 `withUcpRoute` wrapper that lived here.
 */

import type { GuardOperation } from "@/lib/commerce/guard";
import type { withAgentActivityLog } from "@/lib/commerce/identity/activity-log";
import type { AgentAuthSuccess } from "@/lib/commerce/identity/authenticate";
import type { AgentIdentity, AgentScope } from "@/lib/commerce/identity/registry-types";

/**
 * Subset of `AgentAuthSuccess` exposed to route handlers. Drops `ok` (always
 * true here) and renames so handlers don't need to import the auth module.
 */
export interface UcpRouteAuth {
	agent: AgentIdentity;
	bodyText: string;
	isLegacy: boolean;
	profileUrl?: string;
	userContext?: AgentAuthSuccess["userContext"];
	/**
	 * Report the amount this call moves, once the handler has verified it
	 * (e.g. the checkout total read under the completion lock). It lands in
	 * the activity log entry for the call.
	 */
	reportAmountCents?: (amountCents: number) => void;
}

/** Activity-log context the wrappers build; `amount_cents` may be filled in by the handler. */
export type RouteLogContext = Parameters<typeof withAgentActivityLog>[0];

/** Async params shape Next.js 15+ App Router passes to dynamic routes. */
export interface UcpRouteContext<P> {
	params: Promise<P>;
}

export interface UcpRouteOptions<P> {
	/** Action verb logged on every call, e.g. `cart.create`, `checkout.complete`. */
	action: string;
	/**
	 * Scope the agent must hold. `null` skips the scope guard for endpoints
	 * that don't gate on scope (none currently).
	 */
	scope: AgentScope;
	/**
	 * Compute the resource ID to log (cart_id, checkout_id, order_id). Most
	 * routes pull it from `params`; the wrapper passes the resolved params.
	 */
	resourceId?: (params: P) => string | undefined;
	/**
	 * Compute the session ID for `sessions_per_day` tracking. Optional;
	 * defaults to the resource ID, which for cart/checkout flows is the
	 * Saleor checkout ID — a reasonable session proxy.
	 */
	sessionId?: (params: P) => string | undefined;
	/**
	 * Compute the cart total in cents for spending-cap enforcement. Only
	 * needed on routes that mutate money (B5 says: `checkout.complete`).
	 *
	 * Return `null` when the amount isn't applicable (e.g., the cart could
	 * not be fetched — let the handler surface the 404). The wrapper then
	 * skips the spending check but still enforces rate / sessions.
	 */
	computeAmountCents?: (auth: UcpRouteAuth, params: P) => Promise<number | null> | number | null;
	/**
	 * Set to `false` on routes whose body carries a credential (payment
	 * tokens on `/complete`): no request summary is logged at all (SEC-09).
	 */
	logRequestBody?: boolean;
}

/** Route-facing view of a verified request. */
export function routeAuthFrom(verify: AgentAuthSuccess): UcpRouteAuth {
	return {
		agent: verify.agent,
		bodyText: verify.bodyText,
		isLegacy: verify.isLegacy,
		...(verify.profileUrl ? { profileUrl: verify.profileUrl } : {}),
		...(verify.userContext ? { userContext: verify.userContext } : {}),
	};
}

/** Route options → the guard-chain operation for one call. */
export function guardOperationFor<P>(
	options: UcpRouteOptions<P>,
	auth: UcpRouteAuth,
	params: P,
): GuardOperation<Response> {
	const resourceId = options.resourceId?.(params);
	const sessionId = options.sessionId?.(params) ?? resourceId;
	const computeAmount = options.computeAmountCents;
	return {
		action: options.action,
		scope: options.scope,
		...(resourceId ? { resourceId } : {}),
		...(sessionId ? { sessionId } : {}),
		...(computeAmount ? { amountCents: () => computeAmount(auth, params) } : {}),
		requestBody: auth.bodyText,
		...(options.logRequestBody === false ? { logRequestBody: false } : {}),
		statusCode: (response) => response.status,
	};
}

/** `Retry-After` header for a 429, when the limiter gave one. */
export function retryAfterHeaders(retryAfterSeconds: number | undefined): Headers {
	const headers = new Headers();
	if (retryAfterSeconds !== undefined) headers.set("Retry-After", String(retryAfterSeconds));
	return headers;
}
