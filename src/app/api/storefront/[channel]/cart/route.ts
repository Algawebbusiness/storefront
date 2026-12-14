import { addLineHandler, getCartHandler } from "@/lib/channels/storefront/cart-routes";

type Ctx = { params: Promise<{ channel: string }> };

/** Storefront BFF: the visitor's own cart (cookie), read. */
export async function GET(request: Request, { params }: Ctx) {
	const { channel } = await params;
	return getCartHandler(request, channel);
}

/** Storefront BFF: add a line to the visitor's own cart. Same-origin JSON only. */
export async function POST(request: Request, { params }: Ctx) {
	const { channel } = await params;
	return addLineHandler(request, channel);
}
