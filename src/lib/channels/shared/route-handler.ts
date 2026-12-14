/**
 * Declarative UCP route wrapper.
 *
 * Combines the cross-cutting concerns into a single helper so routes can
 * focus on *what* they do (the Saleor calls + response mapping) instead of
 * *how* they're guarded:
 *
 *   1. `UCP_ENABLED` feature flag — 404 when off.
 *   2. `verifyAgentRequest` — RFC 9421 signature / OAuth / legacy bearer.
 *   3-5. `runGuarded` (`@/lib/commerce/guard`) — scope (403), limits (429
 *      with `Retry-After`), activity log. The same chain ACP and MCP use.
 *
 * The handler receives the verified agent identity, the consumed body text
 * (already read by `verifyAgentRequest`), and the resolved route params.
 * It returns a `Response` exactly like a bare Next.js handler would.
 *
 * For routes whose response status depends on the cart total (B5 spending
 * cap on `checkout.complete`), pass `computeAmountCents` — the wrapper
 * calls it after auth/scope but before `checkLimits`, so a 429 fires
 * before any Saleor mutation runs.
 */

import { runGuarded, type GuardOperation } from "@/lib/commerce/guard";
import type { withAgentActivityLog } from "@/lib/commerce/identity/activity-log";
import { verifyAgentRequest, type AgentAuthSuccess } from "@/lib/commerce/identity/authenticate";
import { toPrincipal } from "@/lib/commerce/identity/principal";
import type { AgentIdentity, AgentScope } from "@/lib/commerce/identity/registry-types";
import { publicOrigin, ucpRestResource } from "@/lib/oauth/discovery";
import { ucpAuthContextFor } from "../ucp/platform-profile";
import { signedJsonResponse, signedProtocolDisabled, signedUnauthorized } from "./response";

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
	 * that don't gate on scope (none currently — all UCP routes have one).
	 */
	scope: AgentScope;
	/**
	 * Compute the resource ID to log (cart_id, checkout_id, order_id). Most
	 * routes pull it from `params`; the wrapper passes the resolved params.
	 */
	resourceId?: (params: P) => string | undefined;
	/**
	 * Compute the session ID for `sessions_per_day` tracking. Optional;
	 * defaults to the resource ID, which for UCP cart/checkout flows is the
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

export type UcpRouteHandler<P> = (request: Request, auth: UcpRouteAuth, params: P) => Promise<Response>;

/**
 * Wrap a Next.js route handler with the full UCP guard chain.
 *
 * Use as the export of a route file:
 *
 * ```ts
 * export const POST = withUcpRoute(
 *   { action: "cart.create", scope: "cart.create" },
 *   async (request, auth, _params) => { ... },
 * );
 * ```
 */
export function withUcpRoute<P = Record<string, never>>(
	options: UcpRouteOptions<P>,
	handler: UcpRouteHandler<P>,
): (request: Request, ctx?: UcpRouteContext<P>) => Promise<Response> {
	return async (request, ctx) => {
		if (process.env.UCP_ENABLED !== "true") return signedProtocolDisabled("UCP");
		const ucp = ucpAuthContextFor(request);
		const verify = await verifyAgentRequest(request, {
			expectedResource: ucpRestResource(publicOrigin(request)),
			...(ucp && { ucp }),
		});
		if (!verify.ok) {
			if (verify.code) {
				return signedJsonResponse(
					{ error: { code: verify.code, message: verify.reason } },
					{ status: verify.status },
				);
			}
			return verify.status === 403 ? signedForbidden(verify.reason) : signedUnauthorized(verify.reason);
		}
		const params = ctx?.params ? await ctx.params : ({} as P);
		const auth = routeAuthFrom(verify);
		const outcome = await runGuarded(
			toPrincipal(verify, "ucp"),
			guardOperationFor(options, auth, params),
			(g) => {
				auth.reportAmountCents = g.reportAmountCents;
				return handler(request, auth, params);
			},
		);
		if (outcome.kind === "ok") return outcome.value;
		if (outcome.kind === "forbidden") return signedForbidden(outcome.reason);
		return signedJsonResponse(
			{ error: { code: "rate_limited", message: outcome.reason } },
			{ status: 429, headers: retryAfterHeaders(outcome.retryAfterSeconds) },
		);
	};
}

/** Route-facing view of a verified request (shared by `withUcpRoute` and `withAcpRoute`). */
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

/**
 * Signed 403 — used when an agent is authenticated but lacks the required
 * scope, or when verifyAgentRequest itself returned 403 (suspended/revoked).
 */
async function signedForbidden(message: string): Promise<Response> {
	return signedJsonResponse({ error: { code: "forbidden", message } }, { status: 403 });
}
