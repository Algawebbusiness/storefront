/**
 * UCP REST — Update / remove a single cart line
 *
 * PATCH  /api/ucp/rest/carts/:id/lines/:lineId  body: { quantity: number }
 * DELETE /api/ucp/rest/carts/:id/lines/:lineId  → remove the line
 *
 * Maps onto Saleor `checkoutLinesUpdate` and `checkoutLinesDelete`.
 */

import { mapCheckoutToCart } from "@/lib/protocols/shared/cart-mapper";
import { signedJsonResponse } from "@/lib/protocols/shared/response";
import { withUcpRoute } from "@/lib/protocols/shared/route-handler";
import { legacyErrorBody, legacyServiceError } from "@/lib/protocols/shared/service-errors";
import { buildUcpMeta } from "@/lib/protocols/ucp/capabilities";
import { deleteCartLines, getOwnedCart, updateCartLines } from "@/lib/commerce/services/cart";
import { canonicalToLegacyProtocolCheckout, joinErrors } from "@/lib/commerce/services/checkout";

interface UpdateLineBody {
	quantity: number;
}

interface LineParams {
	id: string;
	lineId: string;
}

/** Upper bound on a single cart line quantity (defense-in-depth / DoS, CWE-20). */
const MAX_LINE_QUANTITY = 10_000;

export const PATCH = withUcpRoute<LineParams>(
	{
		action: "cart.update_line",
		scope: "cart.update",
		resourceId: (p) => p.id,
	},
	async (_request, auth, { id, lineId }) => {
		let body: UpdateLineBody;
		try {
			body = JSON.parse(auth.bodyText) as UpdateLineBody;
		} catch {
			return signedJsonResponse(
				{ error: { code: "bad_request", message: "Invalid JSON body" } },
				{ status: 400 },
			);
		}

		if (
			typeof body.quantity !== "number" ||
			!Number.isInteger(body.quantity) ||
			body.quantity < 1 ||
			body.quantity > MAX_LINE_QUANTITY
		) {
			return signedJsonResponse(
				{
					error: {
						code: "bad_request",
						message: `quantity must be an integer between 1 and ${MAX_LINE_QUANTITY} (use DELETE to remove a line)`,
					},
				},
				{ status: 400 },
			);
		}

		// SECURITY (IDOR, CWE-639 — SEC-01): only the owning agent/customer may
		// touch this cart. 404 to a non-owner, before any Saleor mutation runs.
		const owned = await getOwnedCart(id, auth, { forMutation: true });
		if (!owned.ok) {
			const error = legacyServiceError(owned.error, "Cart not found");
			return signedJsonResponse(legacyErrorBody(error), { status: error.status });
		}

		const result = await updateCartLines(id, [{ lineId, quantity: body.quantity }]);
		if (!result.ok) {
			const error = legacyServiceError(result.error, "Cart not found");
			return signedJsonResponse(legacyErrorBody(error), { status: error.status });
		}
		if (result.value.errors.length > 0) {
			return signedJsonResponse(
				{
					error: {
						code: "bad_request",
						message: joinErrors(result.value.errors),
					},
				},
				{ status: 400 },
			);
		}
		if (!result.value.checkout) {
			return signedJsonResponse({ error: { code: "not_found", message: "Cart not found" } }, { status: 404 });
		}

		const ucpMeta = await buildUcpMeta(auth.profileUrl);
		return signedJsonResponse({
			ucp: ucpMeta,
			cart: mapCheckoutToCart(canonicalToLegacyProtocolCheckout(result.value.checkout)),
		});
	},
);

export const DELETE = withUcpRoute<LineParams>(
	{
		action: "cart.remove_line",
		scope: "cart.update",
		resourceId: (p) => p.id,
	},
	async (_request, auth, { id, lineId }) => {
		// SECURITY (IDOR, CWE-639 — SEC-01): only the owning agent/customer may
		// touch this cart. 404 to a non-owner, before any Saleor mutation runs.
		const owned = await getOwnedCart(id, auth, { forMutation: true });
		if (!owned.ok) {
			const error = legacyServiceError(owned.error, "Cart not found");
			return signedJsonResponse(legacyErrorBody(error), { status: error.status });
		}

		const result = await deleteCartLines(id, [lineId]);
		if (!result.ok) {
			const error = legacyServiceError(result.error, "Cart not found");
			return signedJsonResponse(legacyErrorBody(error), { status: error.status });
		}
		if (result.value.errors.length > 0) {
			return signedJsonResponse(
				{
					error: {
						code: "bad_request",
						message: joinErrors(result.value.errors),
					},
				},
				{ status: 400 },
			);
		}
		if (!result.value.checkout) {
			return signedJsonResponse({ error: { code: "not_found", message: "Cart not found" } }, { status: 404 });
		}

		const ucpMeta = await buildUcpMeta(auth.profileUrl);
		return signedJsonResponse({
			ucp: ucpMeta,
			cart: mapCheckoutToCart(canonicalToLegacyProtocolCheckout(result.value.checkout)),
		});
	},
);
