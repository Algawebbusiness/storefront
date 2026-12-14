/**
 * UCP REST — Create Checkout (`POST /checkout-sessions`, both releases).
 *
 * Transport, negotiation, auth, scope and limits: `withUcpOperation`. The
 * checkout itself: `createUcpCheckout` (commerce core underneath).
 */
import { createUcpCheckout } from "@/lib/channels/ucp/checkout/operations";
import { CHECKOUT } from "@/lib/channels/ucp/registry";
import { withUcpOperation } from "@/lib/channels/ucp/route";

export const POST = withUcpOperation(
	{
		operation: "create_checkout",
		action: "checkout.create",
		scope: "checkout.create",
		root: CHECKOUT,
		mutating: true,
		// Payment instruments may carry credentials.
		logRequestBody: false,
	},
	(ctx) =>
		createUcpCheckout({ version: ctx.version, capabilities: ctx.capabilities, caller: ctx.caller }, ctx.body),
);
