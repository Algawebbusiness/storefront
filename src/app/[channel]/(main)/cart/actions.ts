"use server";

import { revalidatePath } from "next/cache";
import { setCurrentCartLineQuantity } from "@/lib/channels/storefront/session";
import { isValidChannelSlug } from "@/lib/channels/storefront/http";

type deleteLineFromCheckoutArgs = {
	lineId: string;
	channel: string;
};

/**
 * Remove a line from the visitor's own cart (read from the cart cookie, never
 * taken from the client). An emptied cart drops the cookie so the next visit
 * starts fresh.
 */
export const deleteLineFromCheckout = async ({ lineId, channel }: deleteLineFromCheckoutArgs) => {
	if (!isValidChannelSlug(channel)) return;
	const result = await setCurrentCartLineQuantity(channel, { lineId, quantity: 0 });
	if (!result.ok) console.error("Cart line removal failed:", result.error.kind);

	revalidatePath("/[channel]/(main)/cart", "page");
};
