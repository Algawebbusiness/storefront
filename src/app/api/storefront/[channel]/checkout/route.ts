import { checkoutRedirectHandler } from "@/lib/channels/storefront/cart-routes";

/** Storefront BFF: send the visitor to checkout for their cart (303). */
export async function GET(request: Request, { params }: { params: Promise<{ channel: string }> }) {
	const { channel } = await params;
	return checkoutRedirectHandler(request, channel);
}
