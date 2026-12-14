/**
 * UCP REST — Get Order (`GET /orders/{id}`), both releases.
 *
 * The current-state snapshot of an order, readable by the platform that
 * completed its checkout or by the buyer through identity linking
 * (`dev.ucp.shopping.order:read`). Without a buyer token, any other order is
 * 401 `identity_required`; with one, it is `not_found` (`getUcpOrder`).
 */
import { ORDER_READ_SCOPE } from "@/lib/channels/ucp/identity";
import { getUcpOrder } from "@/lib/channels/ucp/order/operations";
import { ORDER } from "@/lib/channels/ucp/registry";
import { withUcpOperation } from "@/lib/channels/ucp/route";

interface OrderParams {
	id: string;
}

export const GET = withUcpOperation<OrderParams>(
	{
		operation: "get_order",
		action: "order.read",
		scope: "order.read",
		identityScopes: [ORDER_READ_SCOPE],
		root: ORDER,
		resourceId: (p) => p.id,
	},
	(ctx) =>
		getUcpOrder(
			{ request: ctx.request, version: ctx.version, capabilities: ctx.capabilities, caller: ctx.caller },
			ctx.params.id,
		),
);
