/**
 * UCP REST — Cancel Cart (`POST /carts/{id}/cancel`), both releases.
 * Returns the cart as it was; afterwards the cart is `not_found`.
 * `Idempotency-Key` is required, as for cancel checkout.
 */
import { cancelUcpCart } from "@/lib/channels/ucp/cart/operations";
import { CART } from "@/lib/channels/ucp/registry";
import { withUcpOperation } from "@/lib/channels/ucp/route";

interface CartParams {
	id: string;
}

export const POST = withUcpOperation<CartParams>(
	{
		operation: "cancel_cart",
		action: "cart.cancel",
		scope: "cart.update",
		root: CART,
		mutating: true,
		idempotencyRequired: true,
		resourceId: (p) => p.id,
	},
	(ctx) =>
		cancelUcpCart(
			{ version: ctx.version, capabilities: ctx.capabilities, caller: ctx.caller },
			ctx.params.id,
		),
);
