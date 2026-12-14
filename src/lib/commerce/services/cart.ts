/**
 * Cart service (docs/specs/channel-architecture.md §6 step 5).
 *
 * A cart is a Saleor checkout before completion (same object, different
 * protocol surface), so create/read/bind/cancel reuse the checkout service;
 * this module adds the line operations. Call them after
 * `getOwnedCheckout(..., { forMutation: true })`.
 */
import type { SaleorTransport } from "@/lib/commerce/saleor/client";
import {
	CHECKOUT_LINES_ADD_MUTATION,
	CHECKOUT_LINES_DELETE_MUTATION,
	CHECKOUT_LINES_UPDATE_MUTATION,
	type CheckoutLinesAddData,
	type CheckoutLinesDeleteData,
	type CheckoutLinesUpdateData,
} from "@/lib/commerce/saleor/checkout.queries";
import type { SaleorCheckout } from "@/lib/commerce/saleor/checkout.queries";
import { mutationValue, queryVia, type CheckoutMutationResult } from "./checkout";

export {
	createCheckout as createCart,
	fetchCheckout as fetchCart,
	getOwnedCheckout as getOwnedCart,
	updateCheckoutMetadata as updateCartMetadata,
} from "./checkout";

function outcome(
	checkout: SaleorCheckout | null,
	errors: Array<{ message: string; field?: string | null; code?: string }>,
): CheckoutMutationResult {
	return { ok: true, value: mutationValue(checkout, errors) };
}

export async function addCartLines(
	cartId: string,
	lines: Array<{ variantId: string; quantity: number }>,
	transport?: SaleorTransport,
): Promise<CheckoutMutationResult> {
	const r = await queryVia<CheckoutLinesAddData>(
		CHECKOUT_LINES_ADD_MUTATION,
		{ id: cartId, lines },
		transport,
	);
	if (!r.ok) return { ok: false, error: { kind: "upstream", message: r.error } };
	return outcome(r.data.checkoutLinesAdd.checkout, r.data.checkoutLinesAdd.errors);
}

export async function updateCartLines(
	cartId: string,
	lines: Array<{ lineId: string; quantity: number }>,
	transport?: SaleorTransport,
): Promise<CheckoutMutationResult> {
	const r = await queryVia<CheckoutLinesUpdateData>(
		CHECKOUT_LINES_UPDATE_MUTATION,
		{ id: cartId, lines },
		transport,
	);
	if (!r.ok) return { ok: false, error: { kind: "upstream", message: r.error } };
	return outcome(r.data.checkoutLinesUpdate.checkout, r.data.checkoutLinesUpdate.errors);
}

export async function deleteCartLines(
	cartId: string,
	lineIds: string[],
	transport?: SaleorTransport,
): Promise<CheckoutMutationResult> {
	const r = await queryVia<CheckoutLinesDeleteData>(
		CHECKOUT_LINES_DELETE_MUTATION,
		{ id: cartId, linesIds: lineIds },
		transport,
	);
	if (!r.ok) return { ok: false, error: { kind: "upstream", message: r.error } };
	return outcome(r.data.checkoutLinesDelete.checkout, r.data.checkoutLinesDelete.errors);
}
