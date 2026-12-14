/**
 * Declarative ACP route wrapper — the ACP sibling of `withUcpRoute`.
 *
 * ACP routes previously called the deprecated `validateAgentApiKey` directly,
 * which performs NO scope, spending-limit, approval, or activity-log checks —
 * so a whole protocol surface (incl. money-moving checkout completion) bypassed
 * the guard chain (audit Block 4). This wrapper runs the same chain as UCP:
 *
 *   1. `ACP_ENABLED` feature flag — 404 when off.
 *   2. `verifyAgentRequest` — OAuth / (fail-closed) legacy bearer. HTTP
 *      message signatures are accepted on UCP endpoints only.
 *   3. `runGuarded` (`@/lib/commerce/guard`) — scope (403), spending cap and
 *      rate limits (429), activity log. Same chain as UCP and MCP.
 *
 * Difference from `withUcpRoute`: ACP responses are plain JSON (no
 * RFC 9421 signature / `ucp` meta).
 */

import { runGuarded } from "@/lib/commerce/guard";
import { verifyAgentRequest } from "@/lib/commerce/identity/authenticate";
import { toPrincipal } from "@/lib/commerce/identity/principal";
import {
	guardOperationFor,
	retryAfterHeaders,
	routeAuthFrom,
	type UcpRouteAuth as ProtocolRouteAuth,
	type UcpRouteContext,
	type UcpRouteOptions,
} from "@/lib/channels/shared/route-handler";

export type AcpRouteAuth = ProtocolRouteAuth;

function acpError(code: string, message: string | undefined, init: ResponseInit): Response {
	return Response.json({ error: { code, message } }, init);
}

export function withAcpRoute<P = Record<string, never>>(
	options: UcpRouteOptions<P>,
	handler: (request: Request, auth: AcpRouteAuth, params: P) => Promise<Response>,
): (request: Request, ctx?: UcpRouteContext<P>) => Promise<Response> {
	return async (request, ctx) => {
		if (process.env.ACP_ENABLED !== "true") {
			return acpError("not_found", "ACP is not enabled on this store", { status: 404 });
		}
		const verify = await verifyAgentRequest(request);
		if (!verify.ok) {
			return acpError(verify.status === 403 ? "forbidden" : "unauthorized", verify.reason, {
				status: verify.status,
			});
		}
		const params = ctx?.params ? await ctx.params : ({} as P);
		const auth = routeAuthFrom(verify);
		const outcome = await runGuarded(
			toPrincipal(verify, "acp"),
			guardOperationFor(options, auth, params),
			(g) => {
				auth.reportAmountCents = g.reportAmountCents;
				return handler(request, auth, params);
			},
		);
		if (outcome.kind === "ok") return outcome.value;
		if (outcome.kind === "forbidden") return acpError("forbidden", outcome.reason, { status: 403 });
		return acpError("rate_limited", outcome.reason, {
			status: 429,
			headers: retryAfterHeaders(outcome.retryAfterSeconds),
		});
	};
}
