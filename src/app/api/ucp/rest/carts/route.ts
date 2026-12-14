/**
 * UCP REST — Create cart
 *
 * POST /api/ucp/rest/carts
 *
 * Body (all fields optional): {
 *   lines?:   [{ variant_id: string, quantity: number }],
 *   context?: { intent?, buyer_preferences?, session_id? }   // Phase A7
 * }
 *
 * Returns an empty cart by default; if `lines` are provided, they are added in
 * the same call (single Saleor `checkoutCreate`). UCP cart maps to a Saleor
 * `Checkout` in the pre-complete state — same backend object as a checkout
 * session, different protocol surface.
 *
 * If `context` is provided, it is persisted into Saleor metadata and echoed
 * back in the cart response.
 */

import { mapCheckoutToCart } from "@/lib/protocols/shared/cart-mapper";
import { contextToMetadataInput, validateContext } from "@/lib/protocols/shared/context-mapper";
import { ownershipBindingMetadata } from "@/lib/commerce/identity/ownership";
import { signedJsonResponse } from "@/lib/protocols/shared/response";
import { withUcpRoute } from "@/lib/protocols/shared/route-handler";
import { legacyErrorBody, legacyServiceError } from "@/lib/protocols/shared/service-errors";
import type { UcpContext } from "@/lib/protocols/shared/types";
import { buildUcpMeta } from "@/lib/protocols/ucp/capabilities";
import { getDefaultChannel } from "@/lib/commerce/saleor/client";
import { createCart, fetchCart, updateCartMetadata } from "@/lib/commerce/services/cart";
import { canonicalToLegacyProtocolCheckout, joinErrors } from "@/lib/commerce/services/checkout";

interface CreateCartLine {
	variant_id: string;
	quantity: number;
}

interface CreateCartBody {
	lines?: CreateCartLine[];
	context?: UcpContext;
}

export const POST = withUcpRoute({ action: "cart.create", scope: "cart.create" }, async (_request, auth) => {
	let body: CreateCartBody = {};
	if (auth.bodyText.length > 0) {
		try {
			body = JSON.parse(auth.bodyText) as CreateCartBody;
		} catch {
			return signedJsonResponse(
				{ error: { code: "bad_request", message: "Invalid JSON body" } },
				{ status: 400 },
			);
		}
	}

	const contextValidation = validateContext(body.context);
	if (!contextValidation.ok) {
		return signedJsonResponse(
			{
				error: {
					code: "bad_request",
					message: contextValidation.errors.map((e) => `${e.field}: ${e.message}`).join("; "),
				},
			},
			{ status: 400 },
		);
	}

	const lines = (body.lines ?? []).map((l) => ({
		variantId: l.variant_id,
		quantity: l.quantity,
	}));

	const channel = getDefaultChannel();
	const created = await createCart({ channel, lines });
	if (!created.ok) {
		const error = legacyServiceError(created.error, "Cart not found");
		return signedJsonResponse(legacyErrorBody(error), { status: error.status });
	}
	if (created.value.errors.length > 0) {
		return signedJsonResponse(
			{
				error: {
					code: "bad_request",
					message: joinErrors(created.value.errors),
				},
			},
			{ status: 400 },
		);
	}
	if (!created.value.checkout) {
		return signedJsonResponse(
			{ error: { code: "server_error", message: "Cart creation returned no data" } },
			{ status: 500 },
		);
	}

	let cart = created.value.checkout;

	// SECURITY (IDOR, CWE-639): always bind the cart to the creating agent so
	// a different agent can't drive it by guessing its ID. Also persist agent
	// context metadata when provided.
	const contextMetadata = contextToMetadataInput(body.context, contextValidation.buyerPreferencesJson);
	const metadataInput = [...ownershipBindingMetadata(auth), ...(contextMetadata ?? [])];
	const meta = await updateCartMetadata(cart.saleor.id, metadataInput);
	if (!meta.ok) {
		const error = legacyServiceError(meta.error, "Cart not found");
		return signedJsonResponse(legacyErrorBody(error), { status: error.status });
	}
	const refetch = await fetchCart(cart.saleor.id);
	if (refetch.ok && refetch.value) cart = refetch.value;

	const ucpMeta = await buildUcpMeta(auth.profileUrl);
	return signedJsonResponse(
		{ ucp: ucpMeta, cart: mapCheckoutToCart(canonicalToLegacyProtocolCheckout(cart)) },
		{ status: 201 },
	);
});
