/**
 * UCP REST — Create Cart (`POST /carts`, both releases).
 *
 * Transport, negotiation, auth, scope and limits: `withUcpOperation`. The
 * cart itself: `createUcpCart` (commerce core underneath).
 */
import { createUcpCart } from "@/lib/channels/ucp/cart/operations";
import { CART } from "@/lib/channels/ucp/registry";
import { withUcpOperation } from "@/lib/channels/ucp/route";

export const POST = withUcpOperation(
	{
		operation: "create_cart",
		action: "cart.create",
		scope: "cart.create",
		root: CART,
		mutating: true,
	},
	(ctx) =>
		createUcpCart({ version: ctx.version, capabilities: ctx.capabilities, caller: ctx.caller }, ctx.body),
);
