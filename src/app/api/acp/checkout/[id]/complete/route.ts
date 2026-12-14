/**
 * ACP — Complete checkout with Stripe payment token
 *
 * POST /api/acp/checkout/[id]/complete
 *
 * Body: {
 *   payment_token: string   // Stripe shared payment token
 * }
 *
 * Runs the guard chain via `withAcpRoute` (scope `checkout.complete`, rate
 * limit, activity log), then the shared `completeCheckout` core
 * (ownership, approval gate, atomic spending-cap reservation, amount-pinned
 * charge, completion) — the same path UCP uses (SEC-06).
 */

import { NextResponse } from "next/server";
import { withAcpRoute } from "@/lib/protocols/acp/route-handler";
import { buildApprovalUrl } from "@/lib/commerce/identity/approvals";
import { mapCheckoutToProtocol } from "@/lib/protocols/shared/checkout-mapper";
import { completeCheckout } from "@/lib/commerce/services/checkout-completion";
import { canonicalToLegacyProtocolCheckout } from "@/lib/commerce/services/checkout";
import { processStripePayment } from "@/lib/protocols/shared/payment";

interface CompleteAcpCheckoutBody {
	payment_token: string;
}

interface CheckoutParams {
	id: string;
}

export const POST = withAcpRoute<CheckoutParams>(
	{
		action: "checkout.complete",
		scope: "checkout.complete",
		resourceId: (p) => p.id,
		logRequestBody: false, // body carries the payment token (SEC-09)
	},
	async (_request, auth, { id }) => {
		let body: CompleteAcpCheckoutBody;
		try {
			body = JSON.parse(auth.bodyText) as CompleteAcpCheckoutBody;
		} catch {
			return NextResponse.json(
				{ error: { code: "bad_request", message: "Invalid JSON body" } },
				{ status: 400 },
			);
		}

		if (!body.payment_token) {
			return NextResponse.json(
				{ error: { code: "bad_request", message: "payment_token is required" } },
				{ status: 400 },
			);
		}

		const paymentToken = body.payment_token;
		const outcome = await completeCheckout({
			checkoutId: id,
			auth,
			charge: (checkoutId, amount) => processStripePayment(checkoutId, paymentToken, "spt", amount),
			...(auth.reportAmountCents ? { onAmount: auth.reportAmountCents } : {}),
		});

		if (outcome.kind === "error") {
			return NextResponse.json(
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
			return NextResponse.json(
				{
					status: "pending_approval",
					approval_id: outcome.approval.id,
					approval_url: buildApprovalUrl(outcome.approval.id),
					approval_expires_at: outcome.approval.expires_at,
				},
				{ status: 202 },
			);
		}

		return NextResponse.json({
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
