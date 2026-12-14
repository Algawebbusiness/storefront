/**
 * UCP `get_order` (`GET /orders/{id}`), both releases.
 *
 * Who may read an order (order.md, "Access"): the platform that completed the
 * checkout it came from (businesses MAY allow it; recorded by the completion
 * core), or the buyer through identity linking (an OAuth buyer token whose
 * e-mail placed the order). Anything else — and a missing order — is the same
 * `not_found` (no existence oracle).
 */
import type { CommerceCaller } from "@/lib/commerce/identity/caller";
import { getCallerOrder } from "@/lib/commerce/services/orders";
import { commerceErrorReply, type UcpReply } from "../errors";
import type { CapabilityMap } from "../registry";
import type { UcpVersion } from "../versions";
import { serializeOrder } from "./serialize";

export interface UcpOrderContext {
	version: UcpVersion;
	/** `responseCapabilities(negotiated, ORDER)`. */
	capabilities: CapabilityMap;
	caller: CommerceCaller;
}

export async function getUcpOrder(ctx: UcpOrderContext, id: string): Promise<UcpReply> {
	const result = await getCallerOrder(id, ctx.caller);
	if (!result.ok) return commerceErrorReply(ctx.version, result.error);
	return {
		status: 200,
		body: serializeOrder(result.value.order, { version: ctx.version, capabilities: ctx.capabilities }),
	};
}
