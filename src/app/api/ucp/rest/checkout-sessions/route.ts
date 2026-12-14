/**
 * UCP REST — Create checkout session
 *
 * POST /api/ucp/rest/checkout-sessions
 *
 * Body: {
 *   line_items: [{ variant_id, quantity }],
 *   buyer?: { email, shipping_address?, billing_address? }
 * }
 */

import { protocolToSaleor } from "@/lib/protocols/shared/address";
import { mapCheckoutToProtocol } from "@/lib/protocols/shared/checkout-mapper";
import { contextToMetadataInput, validateContext } from "@/lib/protocols/shared/context-mapper";
import { ownershipBindingMetadata } from "@/lib/commerce/identity/ownership";
import { signedJsonResponse } from "@/lib/protocols/shared/response";
import { withUcpRoute } from "@/lib/protocols/shared/route-handler";
import { legacyErrorBody, legacyServiceError } from "@/lib/protocols/shared/service-errors";
import type { ProtocolAddress, UcpContext } from "@/lib/protocols/shared/types";
import { buildUcpMeta } from "@/lib/protocols/ucp/capabilities";
import { getDefaultChannel } from "@/lib/commerce/saleor/client";
import {
	applyBuyerDetails,
	canonicalToLegacyProtocolCheckout,
	createCheckout,
	fetchCheckout,
	joinErrors,
	updateCheckoutMetadata,
} from "@/lib/commerce/services/checkout";

interface CreateCheckoutBody {
	line_items: Array<{ variant_id: string; quantity: number }>;
	buyer?: {
		email?: string;
		shipping_address?: ProtocolAddress & { first_name?: string; last_name?: string; phone?: string };
		billing_address?: ProtocolAddress & { first_name?: string; last_name?: string; phone?: string };
	};
	context?: UcpContext;
}

export const POST = withUcpRoute(
	{ action: "checkout.create", scope: "checkout.create" },
	async (_request, auth) => {
		let body: CreateCheckoutBody;
		try {
			body = JSON.parse(auth.bodyText) as CreateCheckoutBody;
		} catch {
			return signedJsonResponse(
				{ error: { code: "bad_request", message: "Invalid JSON body" } },
				{ status: 400 },
			);
		}

		if (!body.line_items || !Array.isArray(body.line_items) || body.line_items.length === 0) {
			return signedJsonResponse(
				{ error: { code: "bad_request", message: "line_items is required and must be non-empty" } },
				{ status: 400 },
			);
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

		const channel = getDefaultChannel();

		// Create checkout with lines
		const lines = body.line_items.map((item) => ({
			variantId: item.variant_id,
			quantity: item.quantity,
		}));

		const created = await createCheckout({ channel, lines });
		if (!created.ok) {
			const error = legacyServiceError(created.error, "Checkout session not found");
			return signedJsonResponse(legacyErrorBody(error), { status: error.status });
		}
		if (created.value.errors.length > 0) {
			return signedJsonResponse(
				{ error: { code: "bad_request", message: joinErrors(created.value.errors) } },
				{ status: 400 },
			);
		}
		if (!created.value.checkout) {
			return signedJsonResponse(
				{ error: { code: "server_error", message: "Checkout creation returned no data" } },
				{ status: 500 },
			);
		}

		// Buyer details (email, shipping, billing), best effort.
		const buyerAddress = (addr: NonNullable<CreateCheckoutBody["buyer"]>["shipping_address"]) =>
			addr
				? protocolToSaleor(addr, { firstName: addr.first_name, lastName: addr.last_name, phone: addr.phone })
				: undefined;
		let checkout = await applyBuyerDetails(created.value.checkout, {
			email: body.buyer?.email,
			shippingAddress: buyerAddress(body.buyer?.shipping_address),
			billingAddress: buyerAddress(body.buyer?.billing_address),
		});

		// SECURITY (IDOR, CWE-639): always bind the checkout to the creating agent
		// so a different agent can't complete/read it by guessing its ID. Also
		// persist agent context metadata when provided (Phase A7).
		const contextMetadata = contextToMetadataInput(body.context, contextValidation.buyerPreferencesJson);
		const metadataInput = [...ownershipBindingMetadata(auth), ...(contextMetadata ?? [])];
		const meta = await updateCheckoutMetadata(checkout.saleor.id, metadataInput);
		if (meta.ok) {
			const refetch = await fetchCheckout(checkout.saleor.id);
			if (refetch.ok && refetch.value) checkout = refetch.value;
		}

		const ucpMeta = await buildUcpMeta(auth.profileUrl);

		return signedJsonResponse(
			{
				ucp: ucpMeta,
				checkout_session: mapCheckoutToProtocol(canonicalToLegacyProtocolCheckout(checkout)),
			},
			{ status: 201 },
		);
	},
);
