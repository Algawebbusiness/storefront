import "server-only";

/**
 * The storefront visitor's session, as the BFF and the cart Server Actions
 * see it: the per-channel cart cookie and the visitor's own Saleor session.
 * Only this module touches Next.js cookies for the visitor-cart service.
 */
import { getServerAuthClient } from "@/lib/auth/server";
import * as Checkout from "@/lib/checkout";
import type { SaleorTransport } from "@/lib/commerce/saleor/client";
import {
	addToVisitorCart,
	getVisitorCart,
	setVisitorCartLineQuantity,
	type VisitorCart,
	type VisitorCartContext,
} from "@/lib/commerce/services/visitor-cart";
import type { CommerceResult } from "@/lib/commerce/model/error";

const SALEOR_TIMEOUT_MS = 10_000;

/** Saleor through the visitor's own session (the auth SDK refreshes tokens). */
export async function visitorTransport(): Promise<SaleorTransport> {
	const client = await getServerAuthClient();
	return {
		fetch: (input, init) =>
			client.fetchWithAuth(input, { ...init, signal: init.signal ?? AbortSignal.timeout(SALEOR_TIMEOUT_MS) }),
	};
}

/** The checkout id in the visitor's cart cookie for `channel` ("" when none). */
export function readCartId(channel: string): Promise<string> {
	return Checkout.getIdFromCookies(channel);
}

async function context(channel: string): Promise<VisitorCartContext> {
	return { channel, transport: await visitorTransport() };
}

/** The visitor's cart, or null when they have none. */
export async function loadCurrentCart(channel: string): Promise<CommerceResult<VisitorCart | null>> {
	const r = await getVisitorCart(await readCartId(channel), await context(channel));
	if (!r.ok && r.error.kind === "not_found") return { ok: true, value: null };
	return r;
}

/** Add to the visitor's cart; a newly created cart's id goes into the cookie. */
export async function addToCurrentCart(
	channel: string,
	input: { variantId: string; quantity: number },
): Promise<CommerceResult<VisitorCart>> {
	const r = await addToVisitorCart(await readCartId(channel), input, await context(channel));
	if (!r.ok) return r;
	if (r.value.created) await Checkout.saveIdToCookie(channel, r.value.id);
	return { ok: true, value: { id: r.value.id, cart: r.value.cart } };
}

/** Change a line of the visitor's cart (0 removes it); an emptied cart drops the cookie. */
export async function setCurrentCartLineQuantity(
	channel: string,
	input: { lineId: string; quantity: number },
): Promise<CommerceResult<VisitorCart>> {
	const r = await setVisitorCartLineQuantity(await readCartId(channel), input, await context(channel));
	if (r.ok && r.value.cart.lineItems.length === 0) await Checkout.clearCheckoutCookie(channel);
	return r;
}
