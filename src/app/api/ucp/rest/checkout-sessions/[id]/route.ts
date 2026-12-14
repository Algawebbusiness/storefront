/**
 * UCP REST — Get / Update checkout session
 *
 * GET  /api/ucp/rest/checkout-sessions/[id]
 * PATCH /api/ucp/rest/checkout-sessions/[id]
 *
 * PATCH body (all fields optional): {
 *   email?: string,
 *   shipping_address?: ProtocolAddress,
 *   billing_address?: ProtocolAddress,
 *   delivery_method_id?: string,
 *   promo_code?: string,
 *   remove_promo_code?: string,
 * }
 */

import { protocolToSaleor } from "@/lib/protocols/shared/address";
import { mapCheckoutToProtocol } from "@/lib/protocols/shared/checkout-mapper";
import { signedJsonResponse } from "@/lib/protocols/shared/response";
import { withUcpRoute } from "@/lib/protocols/shared/route-handler";
import { legacyErrorBody, legacyServiceError } from "@/lib/protocols/shared/service-errors";
import type { ProtocolAddress } from "@/lib/protocols/shared/types";
import { buildUcpMeta } from "@/lib/protocols/ucp/capabilities";
import {
	applyCheckoutUpdates,
	canonicalToLegacyProtocolCheckout,
	getOwnedCheckout,
} from "@/lib/commerce/services/checkout";

interface UpdateCheckoutBody {
	email?: string;
	shipping_address?: ProtocolAddress & { first_name?: string; last_name?: string; phone?: string };
	billing_address?: ProtocolAddress & { first_name?: string; last_name?: string; phone?: string };
	delivery_method_id?: string;
	promo_code?: string;
	remove_promo_code?: string;
}

interface CheckoutParams {
	id: string;
}

export const GET = withUcpRoute<CheckoutParams>(
	{
		action: "checkout.read",
		scope: "checkout.create",
		resourceId: (p) => p.id,
	},
	async (_request, auth, { id }) => {
		// 404 (not 403) for a non-owner so it can't confirm the checkout exists (CWE-639).
		const owned = await getOwnedCheckout(id, auth);
		if (!owned.ok) {
			const error = legacyServiceError(owned.error, "Checkout session not found");
			return signedJsonResponse(legacyErrorBody(error), { status: error.status });
		}

		const ucpMeta = await buildUcpMeta(auth.profileUrl);

		return signedJsonResponse({
			ucp: ucpMeta,
			checkout_session: mapCheckoutToProtocol(canonicalToLegacyProtocolCheckout(owned.value)),
		});
	},
);

export const PATCH = withUcpRoute<CheckoutParams>(
	{
		action: "checkout.update",
		scope: "checkout.create",
		resourceId: (p) => p.id,
	},
	async (_request, auth, { id }) => {
		let body: UpdateCheckoutBody;
		try {
			body = JSON.parse(auth.bodyText) as UpdateCheckoutBody;
		} catch {
			return signedJsonResponse(
				{ error: { code: "bad_request", message: "Invalid JSON body" } },
				{ status: 400 },
			);
		}

		// Verify the checkout exists, belongs to the caller, and isn't being completed.
		const owned = await getOwnedCheckout(id, auth, { forMutation: true });
		if (!owned.ok) {
			const error = legacyServiceError(owned.error, "Checkout session not found");
			return signedJsonResponse(legacyErrorBody(error), { status: error.status });
		}

		// Apply updates sequentially (each depends on previous state)
		const toSaleor = (addr: UpdateCheckoutBody["shipping_address"]) =>
			addr
				? protocolToSaleor(addr, { firstName: addr.first_name, lastName: addr.last_name, phone: addr.phone })
				: undefined;
		const updated = await applyCheckoutUpdates(id, owned.value, {
			email: body.email,
			shippingAddress: toSaleor(body.shipping_address),
			billingAddress: toSaleor(body.billing_address),
			deliveryMethodId: body.delivery_method_id,
			removePromoCode: body.remove_promo_code,
			promoCode: body.promo_code,
		});
		if (!updated.ok) {
			const error = legacyServiceError(updated.error, "Checkout session not found");
			return signedJsonResponse(legacyErrorBody(error), { status: error.status });
		}

		const ucpMeta = await buildUcpMeta(auth.profileUrl);

		return signedJsonResponse({
			ucp: ucpMeta,
			checkout_session: mapCheckoutToProtocol(canonicalToLegacyProtocolCheckout(updated.value)),
		});
	},
);
