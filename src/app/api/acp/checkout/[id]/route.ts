/**
 * ACP — Get / Update checkout session
 *
 * GET   /api/acp/checkout/[id]
 * PATCH /api/acp/checkout/[id]
 *
 * Runs the `withAcpRoute` guard chain (scope `checkout.create`) and enforces
 * object-level ownership (IDOR/BOLA, CWE-639): a non-owning agent gets 404.
 */

import { NextResponse } from "next/server";
import { withAcpRoute } from "@/lib/protocols/acp/route-handler";
import { protocolToSaleor } from "@/lib/protocols/shared/address";
import { mapCheckoutToProtocol } from "@/lib/protocols/shared/checkout-mapper";
import { legacyErrorBody, legacyServiceError } from "@/lib/protocols/shared/service-errors";
import type { ProtocolAddress } from "@/lib/protocols/shared/types";
import {
	applyCheckoutUpdates,
	canonicalToLegacyProtocolCheckout,
	getOwnedCheckout,
} from "@/lib/commerce/services/checkout";

interface CheckoutParams {
	id: string;
}

interface UpdateCheckoutBody {
	email?: string;
	shipping_address?: ProtocolAddress & { first_name?: string; last_name?: string; phone?: string };
	billing_address?: ProtocolAddress & { first_name?: string; last_name?: string; phone?: string };
	delivery_method_id?: string;
	promo_code?: string;
	remove_promo_code?: string;
}

function notFound() {
	return NextResponse.json(
		{ error: { code: "not_found", message: "Checkout session not found" } },
		{ status: 404 },
	);
}

export const GET = withAcpRoute<CheckoutParams>(
	{ action: "checkout.read", scope: "checkout.create", resourceId: (p) => p.id },
	async (_request, auth, { id }) => {
		const owned = await getOwnedCheckout(id, auth);
		if (!owned.ok) {
			if (owned.error.kind === "not_found") return notFound();
			const error = legacyServiceError(owned.error, "Checkout session not found");
			return NextResponse.json(legacyErrorBody(error), { status: error.status });
		}
		return NextResponse.json({
			checkout_session: mapCheckoutToProtocol(canonicalToLegacyProtocolCheckout(owned.value)),
		});
	},
);

export const PATCH = withAcpRoute<CheckoutParams>(
	{ action: "checkout.update", scope: "checkout.create", resourceId: (p) => p.id },
	async (_request, auth, { id }) => {
		let body: UpdateCheckoutBody;
		try {
			body = JSON.parse(auth.bodyText) as UpdateCheckoutBody;
		} catch {
			return NextResponse.json(
				{ error: { code: "bad_request", message: "Invalid JSON body" } },
				{ status: 400 },
			);
		}

		// Verify the checkout exists, belongs to the caller, and isn't being completed.
		const owned = await getOwnedCheckout(id, auth, { forMutation: true });
		if (!owned.ok) {
			const error = legacyServiceError(owned.error, "Checkout session not found");
			return NextResponse.json(legacyErrorBody(error), { status: error.status });
		}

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
			return NextResponse.json(legacyErrorBody(error), { status: error.status });
		}

		return NextResponse.json({
			checkout_session: mapCheckoutToProtocol(canonicalToLegacyProtocolCheckout(updated.value)),
		});
	},
);
