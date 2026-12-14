"use server";

import { revalidatePath } from "next/cache";
import { setCurrentCartLineQuantity } from "@/lib/channels/storefront/session";
import { isValidChannelSlug } from "@/lib/channels/storefront/http";

/**
 * Cart drawer actions. They act on the visitor's own cart, which the server
 * reads from the cart cookie: a Server Action can be called with any
 * arguments, so it takes no checkout id from the client. Same visitor-cart
 * service as the storefront BFF and the WebMCP page tools; an emptied cart
 * drops the cookie.
 */
export async function deleteCartLine(channel: string, lineId: string) {
	await updateCartLineQuantity(channel, lineId, 0);
}

export async function updateCartLineQuantity(channel: string, lineId: string, quantity: number) {
	if (!isValidChannelSlug(channel)) return;
	const result = await setCurrentCartLineQuantity(channel, { lineId, quantity: Math.max(0, quantity) });
	if (!result.ok) console.error("Cart line update failed:", result.error.kind);

	// QUAL-03: route patterns, not literal URLs (every page is under
	// /[channel]). The header cart badge is dynamic (reads the cart cookie),
	// so it needs no path revalidation; the old revalidatePath("/") matched
	// only the root redirect page.
	revalidatePath("/[channel]/(main)/cart", "page");
}
