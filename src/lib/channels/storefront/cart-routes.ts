/**
 * Cart handlers of the storefront BFF: the visitor's own cart, addressed by
 * the cart cookie (never by an id in the request), through the same
 * visitor-cart service the storefront's Server Actions use.
 */
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getBaseUrl } from "@/lib/seo";
import {
	BFF_LIMITS,
	commerceErrorResponse,
	enforceLimits,
	errorResponse,
	guardBffRequest,
	jsonResponse,
	readJsonBody,
} from "./http";
import { serializeCart } from "./serialize";
import { addToCurrentCart, loadCurrentCart, readCartId, setCurrentCartLineQuantity } from "./session";

const MAX_LINE_ID_LENGTH = 200;

const AddLineBody = z
	.object({
		variantId: z.string().min(1).max(200),
		quantity: z.number().int().min(1).max(10_000).optional(),
	})
	.strict();

const SetQuantityBody = z.object({ quantity: z.number().int().min(0).max(10_000) }).strict();

function ctxFor(channel: string) {
	return { channel, baseUrl: getBaseUrl().replace(/\/+$/, "") };
}

function invalidBody(error: z.ZodError): Response {
	const issue = error.issues[0];
	const path = issue ? `$.${issue.path.join(".")}`.replace(/\.$/, "") : "$";
	return errorResponse(400, "invalid_input", issue?.message ?? "invalid body", { path });
}

/**
 * Write guard: channel + same-origin + per-IP budget (in `guardBffRequest`),
 * then a per-cart budget so rotating IPs cannot hammer one cart.
 */
async function guardWrite(request: Request, channel: string): Promise<Response | null> {
	const refused = await guardBffRequest(request, channel, "mutation", BFF_LIMITS.cartWrite);
	if (refused) return refused;
	const cartId = await readCartId(channel);
	return cartId ? enforceLimits(BFF_LIMITS.cartWrite, [`cart:${cartId}`]) : null;
}

function afterWrite(): void {
	revalidatePath("/[channel]/(main)/cart", "page");
}

export async function getCartHandler(request: Request, channel: string): Promise<Response> {
	const refused = await guardBffRequest(request, channel, "read", BFF_LIMITS.cartRead);
	if (refused) return refused;
	const r = await loadCurrentCart(channel);
	if (!r.ok) return commerceErrorResponse(r.error);
	return jsonResponse(serializeCart(r.value?.cart ?? null, ctxFor(channel)));
}

export async function addLineHandler(request: Request, channel: string): Promise<Response> {
	const refused = await guardWrite(request, channel);
	if (refused) return refused;
	const body = await readJsonBody(request);
	if (!body.ok) return body.response;
	const parsed = AddLineBody.safeParse(body.value);
	if (!parsed.success) return invalidBody(parsed.error);

	const r = await addToCurrentCart(channel, {
		variantId: parsed.data.variantId,
		quantity: parsed.data.quantity ?? 1,
	});
	if (!r.ok) return commerceErrorResponse(r.error);
	afterWrite();
	return jsonResponse(serializeCart(r.value.cart, ctxFor(channel)));
}

async function setQuantity(channel: string, lineId: string, quantity: number): Promise<Response> {
	const r = await setCurrentCartLineQuantity(channel, { lineId, quantity });
	if (!r.ok) return commerceErrorResponse(r.error);
	afterWrite();
	return jsonResponse(serializeCart(r.value.cart, ctxFor(channel)));
}

function validLineId(lineId: string): boolean {
	return lineId.length > 0 && lineId.length <= MAX_LINE_ID_LENGTH;
}

export async function patchLineHandler(request: Request, channel: string, lineId: string): Promise<Response> {
	const refused = await guardWrite(request, channel);
	if (refused) return refused;
	if (!validLineId(lineId)) return errorResponse(404, "not_found", "No such line");
	const body = await readJsonBody(request);
	if (!body.ok) return body.response;
	const parsed = SetQuantityBody.safeParse(body.value);
	if (!parsed.success) return invalidBody(parsed.error);
	return setQuantity(channel, lineId, parsed.data.quantity);
}

export async function deleteLineHandler(
	request: Request,
	channel: string,
	lineId: string,
): Promise<Response> {
	const refused = await guardWrite(request, channel);
	if (refused) return refused;
	if (!validLineId(lineId)) return errorResponse(404, "not_found", "No such line");
	return setQuantity(channel, lineId, 0);
}

/**
 * `open_checkout`: navigate the visitor to checkout for their cart. A 303 so
 * the checkout id travels only in a same-origin redirect, never in a tool
 * result. Without items the visitor lands on the cart page.
 */
export async function checkoutRedirectHandler(request: Request, channel: string): Promise<Response> {
	const refused = await guardBffRequest(request, channel, "read", BFF_LIMITS.cartRead);
	if (refused) return refused;
	const r = await loadCurrentCart(channel);
	const id = r.ok && r.value && r.value.cart.lineItems.length > 0 ? r.value.id : null;
	const location = id
		? `/checkout?checkout=${encodeURIComponent(id)}`
		: `/${encodeURIComponent(channel)}/cart`;
	return new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store" } });
}
