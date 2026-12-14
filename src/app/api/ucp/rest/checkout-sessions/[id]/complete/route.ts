/**
 * UCP REST — Complete checkout session
 *
 * POST /api/ucp/rest/checkout-sessions/[id]/complete
 *
 * Body: {
 *   payment: {
 *     type: "com.stripe.shared_payment_token",
 *     token: string
 *   }
 * }
 *
 * Ownership, the approval gate, the atomic spending-cap reservation, the
 * amount-pinned charge and checkout completion all run in the shared
 * `completeCheckout` core (SEC-06), under the per-checkout lock.
 */

import { buildApprovalUrl } from "@/lib/commerce/identity/approvals";
import { mapCheckoutToProtocol } from "@/lib/protocols/shared/checkout-mapper";
import { completeCheckout } from "@/lib/commerce/services/checkout-completion";
import { canonicalToLegacyProtocolCheckout } from "@/lib/commerce/services/checkout";
import { processStripePayment, type StripePaymentMethod } from "@/lib/protocols/shared/payment";
import { signedJsonResponse } from "@/lib/protocols/shared/response";
import { withUcpRoute } from "@/lib/protocols/shared/route-handler";
import { buildUcpMeta } from "@/lib/protocols/ucp/capabilities";

interface CompleteCheckoutBody {
	payment: {
		type: string;
		token: string;
	};
}

interface CheckoutParams {
	id: string;
}

/**
 * Map the agent-facing `payment.type` string to the internal Stripe
 * payment method. Returns `null` for unsupported types so the route can
 * reject early with a 400.
 */
function paymentMethodFromType(type: string): StripePaymentMethod | null {
	switch (type) {
		case "com.stripe.shared_payment_token":
			return "spt";
		case "com.stripe.link_agent_wallet":
			return "link_wallet";
		default:
			return null;
	}
}

export const POST = withUcpRoute<CheckoutParams>(
	{
		action: "checkout.complete",
		scope: "checkout.complete",
		resourceId: (p) => p.id,
		logRequestBody: false, // body carries the payment token (SEC-09)
	},
	async (_request, auth, { id }) => {
		let body: CompleteCheckoutBody;
		try {
			body = JSON.parse(auth.bodyText) as CompleteCheckoutBody;
		} catch {
			return signedJsonResponse(
				{ error: { code: "bad_request", message: "Invalid JSON body" } },
				{ status: 400 },
			);
		}

		if (!body.payment?.token || !body.payment?.type) {
			return signedJsonResponse(
				{ error: { code: "bad_request", message: "payment.type and payment.token are required" } },
				{ status: 400 },
			);
		}

		const paymentMethod = paymentMethodFromType(body.payment.type);
		if (!paymentMethod) {
			return signedJsonResponse(
				{ error: { code: "bad_request", message: `Unsupported payment type: ${body.payment.type}` } },
				{ status: 400 },
			);
		}

		const paymentToken = body.payment.token;
		const outcome = await completeCheckout({
			checkoutId: id,
			auth,
			charge: (checkoutId, amount) => processStripePayment(checkoutId, paymentToken, paymentMethod, amount),
			...(auth.reportAmountCents ? { onAmount: auth.reportAmountCents } : {}),
		});

		if (outcome.kind === "error") {
			return signedJsonResponse(
				{
					error: {
						code: outcome.code,
						message: outcome.message,
						...(outcome.transactionId ? { transaction_id: outcome.transactionId } : {}),
					},
				},
				{ status: outcome.status },
			);
		}

		if (outcome.kind === "pending_approval") {
			return signedJsonResponse(
				{
					status: "pending_approval",
					approval_id: outcome.approval.id,
					approval_url: buildApprovalUrl(outcome.approval.id),
					approval_expires_at: outcome.approval.expires_at,
				},
				{ status: 202 },
			);
		}

		const ucpMeta = await buildUcpMeta(auth.profileUrl);
		return signedJsonResponse({
			ucp: ucpMeta,
			checkout_session: outcome.checkout
				? {
						...mapCheckoutToProtocol(canonicalToLegacyProtocolCheckout(outcome.checkout)),
						status: "completed" as const,
					}
				: { id, status: "completed" as const },
			order: outcome.order ? { id: outcome.order.id, number: outcome.order.number } : null,
		});
	},
);
