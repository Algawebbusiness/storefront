import { deleteLineHandler, patchLineHandler } from "@/lib/channels/storefront/cart-routes";

type Ctx = { params: Promise<{ channel: string; lineId: string }> };

/** Storefront BFF: set a line quantity in the visitor's own cart (0 removes). */
export async function PATCH(request: Request, { params }: Ctx) {
	const { channel, lineId } = await params;
	return patchLineHandler(request, channel, lineId);
}

/** Storefront BFF: remove a line from the visitor's own cart. */
export async function DELETE(request: Request, { params }: Ctx) {
	const { channel, lineId } = await params;
	return deleteLineHandler(request, channel, lineId);
}
