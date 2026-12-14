/**
 * UCP REST — Get Cart (`GET /carts/{id}`) and Update Cart (`PUT /carts/{id}`,
 * full replacement), both releases.
 */
import { getUcpCart, updateUcpCart } from "@/lib/channels/ucp/cart/operations";
import { CART } from "@/lib/channels/ucp/registry";
import { withUcpOperation } from "@/lib/channels/ucp/route";

interface CartParams {
	id: string;
}

export const GET = withUcpOperation<CartParams>(
	{
		operation: "get_cart",
		action: "cart.read",
		scope: "cart.create",
		root: CART,
		resourceId: (p) => p.id,
	},
	(ctx) =>
		getUcpCart({ version: ctx.version, capabilities: ctx.capabilities, caller: ctx.caller }, ctx.params.id),
);

export const PUT = withUcpOperation<CartParams>(
	{
		operation: "update_cart",
		action: "cart.update",
		scope: "cart.update",
		root: CART,
		mutating: true,
		resourceId: (p) => p.id,
	},
	(ctx) =>
		updateUcpCart(
			{ version: ctx.version, capabilities: ctx.capabilities, caller: ctx.caller },
			ctx.params.id,
			ctx.body,
		),
);
