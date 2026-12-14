/**
 * UCP REST — Get Checkout (`GET /checkout-sessions/{id}`) and Update Checkout
 * (`PUT /checkout-sessions/{id}`, full replacement), both releases.
 */
import { getUcpCheckout, updateUcpCheckout } from "@/lib/channels/ucp/checkout/operations";
import { CHECKOUT } from "@/lib/channels/ucp/registry";
import { withUcpOperation } from "@/lib/channels/ucp/route";

interface CheckoutParams {
	id: string;
}

export const GET = withUcpOperation<CheckoutParams>(
	{
		operation: "get_checkout",
		action: "checkout.read",
		scope: "checkout.create",
		root: CHECKOUT,
		resourceId: (p) => p.id,
		sessionId: (p) => p.id,
	},
	(ctx) =>
		getUcpCheckout(
			{ version: ctx.version, capabilities: ctx.capabilities, caller: ctx.caller },
			ctx.params.id,
		),
);

export const PUT = withUcpOperation<CheckoutParams>(
	{
		operation: "update_checkout",
		action: "checkout.update",
		scope: "checkout.create",
		root: CHECKOUT,
		mutating: true,
		resourceId: (p) => p.id,
		sessionId: (p) => p.id,
		logRequestBody: false,
	},
	(ctx) =>
		updateUcpCheckout(
			{ version: ctx.version, capabilities: ctx.capabilities, caller: ctx.caller },
			ctx.params.id,
			ctx.body,
		),
);
