/**
 * UCP REST — Cancel Checkout (`POST /checkout-sessions/{id}/cancel`), both
 * releases. `Idempotency-Key` is required; the cancel itself is idempotent.
 */
import { cancelUcpCheckout } from "@/lib/channels/ucp/checkout/operations";
import { CHECKOUT } from "@/lib/channels/ucp/registry";
import { withUcpOperation } from "@/lib/channels/ucp/route";

interface CheckoutParams {
	id: string;
}

export const POST = withUcpOperation<CheckoutParams>(
	{
		operation: "cancel_checkout",
		action: "checkout.cancel",
		scope: "checkout.create",
		root: CHECKOUT,
		mutating: true,
		idempotencyRequired: true,
		resourceId: (p) => p.id,
		sessionId: (p) => p.id,
	},
	(ctx) =>
		cancelUcpCheckout(
			{ version: ctx.version, capabilities: ctx.capabilities, caller: ctx.caller },
			ctx.params.id,
		),
);
