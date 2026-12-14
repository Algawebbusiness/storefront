/**
 * UCP `get_order` (`GET /orders/{id}`), both releases.
 *
 * Who may read an order (order.md, "Access"): the platform that completed the
 * checkout it came from (businesses MAY allow it; recorded by the completion
 * core), or the buyer through identity linking (an OAuth buyer token with
 * `dev.ucp.shopping.order:read` whose e-mail placed the order).
 *
 *  - No buyer token and not the completing platform: 401 `identity_required`
 *    (the order scope gates the buyer's orders), decided from the store alone
 *    so a missing order answers the same (no existence oracle).
 *  - A buyer token: the buyer's orders, and the platform's own; anything else
 *    — and a missing order — is the same `not_found`.
 */
import type { CommerceCaller } from "@/lib/commerce/identity/caller";
import { agentCompletedOrder } from "@/lib/commerce/identity/order-binding";
import { getCallerOrder } from "@/lib/commerce/services/orders";
import { commerceErrorReply, type UcpReply } from "../errors";
import { identityRequiredReply } from "../identity";
import type { CapabilityMap } from "../registry";
import type { UcpVersion } from "../versions";
import { serializeOrder } from "./serialize";

export interface UcpOrderContext {
	request: Request;
	version: UcpVersion;
	/** `responseCapabilities(negotiated, ORDER)`. */
	capabilities: CapabilityMap;
	caller: CommerceCaller;
}

export async function getUcpOrder(ctx: UcpOrderContext, id: string): Promise<UcpReply> {
	if (!ctx.caller.userContext && !(await agentCompletedOrder(id, ctx.caller.agent.id))) {
		return identityRequiredReply(ctx.request, ctx.version, {
			content: "Link the buyer's account with this store to read this order.",
		});
	}
	const result = await getCallerOrder(id, ctx.caller);
	if (!result.ok) return commerceErrorReply(ctx.version, result.error);
	return {
		status: 200,
		body: serializeOrder(result.value.order, { version: ctx.version, capabilities: ctx.capabilities }),
	};
}
