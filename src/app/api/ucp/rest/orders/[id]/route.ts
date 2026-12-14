/**
 * UCP REST — Get Order (`GET /orders/{id}`), both releases.
 *
 * The current-state snapshot of an order, readable by the platform that
 * completed its checkout or by the buyer through identity linking; anything
 * else is `not_found` (`getUcpOrder`).
 */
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
		root: ORDER,
		resourceId: (p) => p.id,
	},
	(ctx) =>
		getUcpOrder({ version: ctx.version, capabilities: ctx.capabilities, caller: ctx.caller }, ctx.params.id),
);
