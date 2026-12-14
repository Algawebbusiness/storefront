/**
 * UCP REST — Cancel checkout session
 *
 * POST /api/ucp/rest/checkout-sessions/[id]/cancel
 *
 * Marks a checkout as cancelled. Saleor does not have a native cancel mutation,
 * so we return the cancelled status without modifying server state.
 * The checkout will expire naturally via Saleor's TTL.
 */

import { mapCheckoutToProtocol } from "@/lib/protocols/shared/checkout-mapper";
import { signedJsonResponse } from "@/lib/protocols/shared/response";
import { withUcpRoute } from "@/lib/protocols/shared/route-handler";
import { legacyErrorBody, legacyServiceError } from "@/lib/protocols/shared/service-errors";
import { buildUcpMeta } from "@/lib/protocols/ucp/capabilities";
import { canonicalToLegacyProtocolCheckout, getOwnedCheckout } from "@/lib/commerce/services/checkout";

interface CheckoutParams {
	id: string;
}

export const POST = withUcpRoute<CheckoutParams>(
	{
		action: "checkout.cancel",
		scope: "checkout.create",
		resourceId: (p) => p.id,
	},
	async (_request, auth, { id }) => {
		const owned = await getOwnedCheckout(id, auth);
		if (!owned.ok) {
			const error = legacyServiceError(owned.error, "Checkout session not found");
			return signedJsonResponse(legacyErrorBody(error), { status: error.status });
		}

		const ucpMeta = await buildUcpMeta(auth.profileUrl);

		return signedJsonResponse({
			ucp: ucpMeta,
			checkout_session: {
				...mapCheckoutToProtocol(canonicalToLegacyProtocolCheckout(owned.value)),
				status: "cancelled" as const,
			},
		});
	},
);
