/**
 * UCP REST — Read / update / cancel cart
 *
 * GET    /api/ucp/rest/carts/:id  → read cart (includes echoed `context`)
 * PATCH  /api/ucp/rest/carts/:id  → update agent context: { context: { intent?, buyer_preferences?, session_id? } }
 * DELETE /api/ucp/rest/carts/:id  → return cart with status="cancelled" (Saleor
 *                                    has no native cart cancel; the checkout TTL
 *                                    will clean it up)
 */

import { mapCheckoutToCart } from "@/lib/protocols/shared/cart-mapper";
import { contextToMetadataInput, validateContext } from "@/lib/protocols/shared/context-mapper";
import { signedJsonResponse } from "@/lib/protocols/shared/response";
import { withUcpRoute } from "@/lib/protocols/shared/route-handler";
import { legacyErrorBody, legacyServiceError } from "@/lib/protocols/shared/service-errors";
import type { UcpContext } from "@/lib/protocols/shared/types";
import { buildUcpMeta } from "@/lib/protocols/ucp/capabilities";
import { fetchCart, getOwnedCart, updateCartMetadata } from "@/lib/commerce/services/cart";
import { canonicalToLegacyProtocolCheckout, joinErrors } from "@/lib/commerce/services/checkout";

interface PatchCartBody {
	context?: UcpContext;
}

interface CartParams {
	id: string;
}

export const GET = withUcpRoute<CartParams>(
	{
		action: "cart.read",
		scope: "cart.create",
		resourceId: (p) => p.id,
	},
	async (_request, auth, { id }) => {
		// 404 (not 403) so a non-owner can't confirm the cart exists (CWE-639).
		const owned = await getOwnedCart(id, auth);
		if (!owned.ok) {
			const error = legacyServiceError(owned.error, "Cart not found");
			return signedJsonResponse(legacyErrorBody(error), { status: error.status });
		}

		const ucpMeta = await buildUcpMeta(auth.profileUrl);
		return signedJsonResponse({
			ucp: ucpMeta,
			cart: mapCheckoutToCart(canonicalToLegacyProtocolCheckout(owned.value)),
		});
	},
);

export const PATCH = withUcpRoute<CartParams>(
	{
		action: "cart.update",
		scope: "cart.update",
		resourceId: (p) => p.id,
	},
	async (_request, auth, { id }) => {
		let body: PatchCartBody = {};
		if (auth.bodyText.length > 0) {
			try {
				body = JSON.parse(auth.bodyText) as PatchCartBody;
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

		// Verify the cart exists, belongs to the caller, and isn't being completed.
		const owned = await getOwnedCart(id, auth, { forMutation: true });
		if (!owned.ok) {
			const error = legacyServiceError(owned.error, "Cart not found");
			return signedJsonResponse(legacyErrorBody(error), { status: error.status });
		}

		const metadataInput = contextToMetadataInput(body.context, contextValidation.buyerPreferencesJson);

		if (metadataInput) {
			const meta = await updateCartMetadata(id, metadataInput);
			if (!meta.ok) {
				const error = legacyServiceError(meta.error, "Cart not found");
				return signedJsonResponse(legacyErrorBody(error), { status: error.status });
			}
			if (meta.value.errors.length > 0) {
				return signedJsonResponse(
					{ error: { code: "bad_request", message: joinErrors(meta.value.errors) } },
					{ status: 400 },
				);
			}
		}

		// Re-fetch so the cart response reflects the freshly written context.
		const refetch = await fetchCart(id);
		const cart = refetch.ok && refetch.value ? refetch.value : owned.value;

		const ucpMeta = await buildUcpMeta(auth.profileUrl);
		return signedJsonResponse({
			ucp: ucpMeta,
			cart: mapCheckoutToCart(canonicalToLegacyProtocolCheckout(cart)),
		});
	},
);

export const DELETE = withUcpRoute<CartParams>(
	{
		action: "cart.cancel",
		scope: "cart.update",
		resourceId: (p) => p.id,
	},
	async (_request, auth, { id }) => {
		const owned = await getOwnedCart(id, auth);
		if (!owned.ok) {
			const error = legacyServiceError(owned.error, "Cart not found");
			return signedJsonResponse(legacyErrorBody(error), { status: error.status });
		}

		const ucpMeta = await buildUcpMeta(auth.profileUrl);
		return signedJsonResponse({
			ucp: ucpMeta,
			cart: mapCheckoutToCart(canonicalToLegacyProtocolCheckout(owned.value), { status: "cancelled" }),
		});
	},
);
