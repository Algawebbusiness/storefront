/**
 * UCP REST — Complete Checkout (`POST /checkout-sessions/{id}/complete`), both
 * releases. `Idempotency-Key` is required.
 *
 * The instrument's `handler_id` selects a chargeable payment handler; the
 * approval gate, the atomic spending-cap reservation, the amount-pinned charge
 * and Saleor completion run in the commerce core under the per-checkout lock
 * (SEC-06). The body carries a payment credential and is never logged. The
 * response is always signed (RFC 9421). When the platform negotiated
 * `dev.ucp.shopping.order` with a `webhook_url`, the new order is subscribed
 * to order webhooks and "order created" is sent after the response.
 */
import { completeUcpCheckout } from "@/lib/channels/ucp/checkout/operations";
import { onUcpOrderPlaced } from "@/lib/channels/ucp/order/webhooks";
import { CHECKOUT } from "@/lib/channels/ucp/registry";
import { withUcpOperation } from "@/lib/channels/ucp/route";

interface CheckoutParams {
	id: string;
}

export const POST = withUcpOperation<CheckoutParams>(
	{
		operation: "complete_checkout",
		action: "checkout.complete",
		scope: "checkout.complete",
		root: CHECKOUT,
		mutating: true,
		idempotencyRequired: true,
		resourceId: (p) => p.id,
		sessionId: (p) => p.id,
		logRequestBody: false,
		// Checkout completion responses are always signed (signatures.md).
		signResponse: "always",
	},
	(ctx) =>
		completeUcpCheckout(
			{ version: ctx.version, capabilities: ctx.capabilities, caller: ctx.caller },
			ctx.params.id,
			ctx.body,
			{
				reportAmountCents: ctx.guard.reportAmountCents,
				// Order webhooks: subscribe the platform's profile-declared URL, send "order created".
				onOrderPlaced: (orderId) => onUcpOrderPlaced(orderId, ctx.negotiated, ctx.caller),
			},
		),
);
