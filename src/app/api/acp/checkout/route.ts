/**
 * ACP — Create checkout session
 *
 * POST /api/acp/checkout
 *
 * Body: {
 *   line_items: [{ variant_id, quantity }],
 *   email?: string,
 *   shipping_address?: ProtocolAddress,
 *   billing_address?: ProtocolAddress,
 * }
 *
 * Runs the `withAcpRoute` guard chain (scope `checkout.create`) and binds the
 * new checkout to the creating agent (IDOR defense, CWE-639).
 */

import { NextResponse } from "next/server";
import { withAcpRoute } from "@/lib/protocols/acp/route-handler";
import { getDefaultChannel } from "@/lib/commerce/saleor/client";
import { protocolToSaleor } from "@/lib/protocols/shared/address";
import { mapCheckoutToProtocol } from "@/lib/protocols/shared/checkout-mapper";
import { legacyErrorBody, legacyServiceError } from "@/lib/protocols/shared/service-errors";
import { ownershipBindingMetadata } from "@/lib/commerce/identity/ownership";
import {
	applyBuyerDetails,
	canonicalToLegacyProtocolCheckout,
	createCheckout,
	fetchCheckout,
	joinErrors,
	updateCheckoutMetadata,
} from "@/lib/commerce/services/checkout";
import type { ProtocolAddress } from "@/lib/protocols/shared/types";

interface CreateAcpCheckoutBody {
	line_items: Array<{ variant_id: string; quantity: number }>;
	email?: string;
	shipping_address?: ProtocolAddress & { first_name?: string; last_name?: string; phone?: string };
	billing_address?: ProtocolAddress & { first_name?: string; last_name?: string; phone?: string };
}

export const POST = withAcpRoute(
	{ action: "checkout.create", scope: "checkout.create" },
	async (_request, auth) => {
		let body: CreateAcpCheckoutBody;
		try {
			body = JSON.parse(auth.bodyText) as CreateAcpCheckoutBody;
		} catch {
			return NextResponse.json(
				{ error: { code: "bad_request", message: "Invalid JSON body" } },
				{ status: 400 },
			);
		}

		if (!body.line_items || !Array.isArray(body.line_items) || body.line_items.length === 0) {
			return NextResponse.json(
				{ error: { code: "bad_request", message: "line_items is required and must be non-empty" } },
				{ status: 400 },
			);
		}

		const channel = getDefaultChannel();
		const lines = body.line_items.map((item) => ({ variantId: item.variant_id, quantity: item.quantity }));

		const created = await createCheckout({ channel, lines });
		if (!created.ok) {
			const error = legacyServiceError(created.error, "Checkout session not found");
			return NextResponse.json(legacyErrorBody(error), { status: error.status });
		}
		if (created.value.errors.length > 0) {
			return NextResponse.json(
				{ error: { code: "bad_request", message: joinErrors(created.value.errors) } },
				{ status: 400 },
			);
		}
		if (!created.value.checkout) {
			return NextResponse.json(
				{ error: { code: "server_error", message: "Checkout creation returned no data" } },
				{ status: 500 },
			);
		}

		// SECURITY (IDOR, CWE-639): bind the checkout to the creating agent.
		const checkoutId = created.value.checkout.saleor.id;
		await updateCheckoutMetadata(checkoutId, ownershipBindingMetadata(auth));

		const toSaleor = (addr: CreateAcpCheckoutBody["shipping_address"]) =>
			addr
				? protocolToSaleor(addr, { firstName: addr.first_name, lastName: addr.last_name, phone: addr.phone })
				: undefined;
		let checkout = await applyBuyerDetails(created.value.checkout, {
			email: body.email,
			shippingAddress: toSaleor(body.shipping_address),
			billingAddress: toSaleor(body.billing_address),
		});

		// Re-fetch so the response reflects the binding + any updates.
		const refetch = await fetchCheckout(checkoutId);
		if (refetch.ok && refetch.value) checkout = refetch.value;

		return NextResponse.json(
			{ checkout_session: mapCheckoutToProtocol(canonicalToLegacyProtocolCheckout(checkout)) },
			{ status: 201 },
		);
	},
);
