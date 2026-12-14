/**
 * UCP REST — Update / remove a single cart line
 *
 * PATCH  /api/ucp/rest/carts/:id/lines/:lineId  body: { quantity: number }
 * DELETE /api/ucp/rest/carts/:id/lines/:lineId  → remove the line
 *
 * Maps onto Saleor `checkoutLinesUpdate` and `checkoutLinesDelete`.
 */

import { mapCheckoutToCart } from "@/lib/protocols/shared/cart-mapper";
import {
	CHECKOUT_LINES_DELETE_MUTATION,
	CHECKOUT_LINES_UPDATE_MUTATION,
	type CheckoutLinesDeleteData,
	type CheckoutLinesUpdateData,
} from "@/lib/commerce/saleor/checkout.queries";
import { loadOwnedCheckout } from "@/lib/protocols/shared/checkout-access";
import { signedJsonResponse } from "@/lib/protocols/shared/response";
import { withUcpRoute } from "@/lib/protocols/shared/route-handler";
import { buildUcpMeta } from "@/lib/protocols/ucp/capabilities";
import { saleorQuery } from "@/lib/commerce/saleor/client";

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
		const owned = await loadOwnedCheckout(id, auth, "Cart not found", { forMutation: true });
		if (!owned.ok) {
			return signedJsonResponse(
				{ error: { code: owned.code, message: owned.message } },
				{ status: owned.status },
			);
		}

		const result = await saleorQuery<CheckoutLinesUpdateData>(CHECKOUT_LINES_UPDATE_MUTATION, {
			id,
			lines: [{ lineId, quantity: body.quantity }],
		});

		if (!result.ok) {
			return signedJsonResponse({ error: { code: "server_error", message: result.error } }, { status: 500 });
		}

		const data = result.data.checkoutLinesUpdate;
		if (data.errors.length > 0) {
			return signedJsonResponse(
				{
					error: {
						code: "bad_request",
						message: data.errors.map((e) => e.message).join("; "),
					},
				},
				{ status: 400 },
			);
		}

		if (!data.checkout) {
			return signedJsonResponse({ error: { code: "not_found", message: "Cart not found" } }, { status: 404 });
		}

		const ucpMeta = await buildUcpMeta(auth.profileUrl);
		return signedJsonResponse({ ucp: ucpMeta, cart: mapCheckoutToCart(data.checkout) });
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
		const owned = await loadOwnedCheckout(id, auth, "Cart not found", { forMutation: true });
		if (!owned.ok) {
			return signedJsonResponse(
				{ error: { code: owned.code, message: owned.message } },
				{ status: owned.status },
			);
		}

		const result = await saleorQuery<CheckoutLinesDeleteData>(CHECKOUT_LINES_DELETE_MUTATION, {
			id,
			linesIds: [lineId],
		});

		if (!result.ok) {
			return signedJsonResponse({ error: { code: "server_error", message: result.error } }, { status: 500 });
		}

		const data = result.data.checkoutLinesDelete;
		if (data.errors.length > 0) {
			return signedJsonResponse(
				{
					error: {
						code: "bad_request",
						message: data.errors.map((e) => e.message).join("; "),
					},
				},
				{ status: 400 },
			);
		}

		if (!data.checkout) {
			return signedJsonResponse({ error: { code: "not_found", message: "Cart not found" } }, { status: 404 });
		}

		const ucpMeta = await buildUcpMeta(auth.profileUrl);
		return signedJsonResponse({ ucp: ucpMeta, cart: mapCheckoutToCart(data.checkout) });
	},
);
