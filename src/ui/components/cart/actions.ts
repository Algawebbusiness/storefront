"use server";

import { revalidatePath } from "next/cache";
import { executeAuthenticatedGraphQL } from "@/lib/graphql";
import { CheckoutDeleteLinesDocument, CheckoutLinesUpdateDocument } from "@/gql/graphql";
import * as Checkout from "@/lib/checkout";

export async function deleteCartLine(checkoutId: string, lineId: string) {
	const result = await executeAuthenticatedGraphQL(CheckoutDeleteLinesDocument, {
		variables: {
			checkoutId,
			lineIds: [lineId],
		},
		cache: "no-cache",
	});

	// If cart is now empty, clear the checkout cookie to start fresh next time
	if (result.ok) {
		const checkout = result.data.checkoutLinesDelete?.checkout;
		if (checkout && checkout.lines.length === 0) {
			await Checkout.clearCheckoutCookie(checkout.channel.slug);
		}
	}

	// QUAL-03: route patterns, not literal URLs (every page is under
	// /[channel]). The header cart badge is dynamic (reads the cart cookie),
	// so it needs no path revalidation; the old revalidatePath("/") matched
	// only the root redirect page.
	revalidatePath("/[channel]/(main)/cart", "page");
}

export async function updateCartLineQuantity(checkoutId: string, lineId: string, quantity: number) {
	if (quantity < 1) {
		return deleteCartLine(checkoutId, lineId);
	}

	await executeAuthenticatedGraphQL(CheckoutLinesUpdateDocument, {
		variables: {
			checkoutId,
			lines: [{ lineId, quantity }],
		},
		cache: "no-cache",
	});

	// QUAL-03: route patterns, not literal URLs (every page is under
	// /[channel]). The header cart badge is dynamic (reads the cart cookie),
	// so it needs no path revalidation; the old revalidatePath("/") matched
	// only the root redirect page.
	revalidatePath("/[channel]/(main)/cart", "page");
}
