/**
 * The storefront visitor's own cart (docs/specs/webmcp.md §4.2).
 *
 * Used by the same-origin storefront BFF (`/api/storefront/**`, which the
 * WebMCP page tools call) and by the storefront's cart Server Actions, so the
 * page UI and an agent in the tab change the cart the same way.
 *
 * Identity is not an agent principal: the cart is the one whose id the
 * visitor's own cart cookie (`checkoutId-<channel>`) names, read server-side
 * by the adapter, never taken from a request body. Saleor is reached through
 * the visitor's own session (`transport`), so a checkout attached to a
 * signed-in customer resolves only for that customer. On top of that this
 * service refuses, as `not_found`:
 *  - a checkout of another channel;
 *  - a checkout an agent created (`ucp.agent_id` binding): agent carts belong
 *    to the UCP/ACP/MCP channels, not to whoever plants their id in a cookie.
 *
 * Quantities are capped per line ({@link VISITOR_CART_MAX_LINE_QUANTITY}),
 * including what the line already holds. Results carry the canonical
 * {@link Cart} (no buyer data) next to the checkout id the adapter needs for
 * the cookie.
 */
import type { SaleorTransport } from "@/lib/commerce/saleor/client";
import type { SaleorCheckout } from "@/lib/commerce/saleor/checkout.queries";
import { mapSaleorCart } from "@/lib/commerce/saleor/map-checkout";
import { AGENT_BINDING_METADATA_KEY } from "@/lib/commerce/identity/ownership";
import type { Cart } from "@/lib/commerce/model/cart";
import type { CommerceError, CommerceResult } from "@/lib/commerce/model/error";
import { addCartLines, deleteCartLines, updateCartLines } from "./cart";
import { createCheckout, fetchCheckout, joinErrors, type CheckoutMutationResult } from "./checkout";

/** Most units of one variant a visitor cart line may hold. */
export const VISITOR_CART_MAX_LINE_QUANTITY = 100;

const MAX_ID_LENGTH = 200;

export interface VisitorCartContext {
	/** Channel slug of the page (the cookie is per channel). */
	channel: string;
	/** The visitor's own Saleor session. */
	transport?: SaleorTransport;
}

export interface VisitorCart {
	/** Saleor checkout id: for the cookie only, never returned to page tools. */
	id: string;
	cart: Cart;
}

const NOT_FOUND: { ok: false; error: CommerceError } = {
	ok: false,
	error: { kind: "not_found", resource: "cart" },
};

function storefrontUrl(): string {
	return process.env.NEXT_PUBLIC_STOREFRONT_URL || "http://localhost:3000";
}

function invalid(path: string, reason: string): { ok: false; error: CommerceError } {
	return { ok: false, error: { kind: "invalid_input", path, reason } };
}

function isVisitorCart(checkout: SaleorCheckout, channel: string): boolean {
	if (checkout.channel.slug !== channel) return false;
	return !checkout.metadata.some((m) => m.key === AGENT_BINDING_METADATA_KEY);
}

function toVisitorCart(checkout: SaleorCheckout): VisitorCart {
	return { id: checkout.id, cart: mapSaleorCart(checkout, { storefrontUrl: storefrontUrl() }) };
}

function checkQuantity(quantity: number, min: number): { ok: false; error: CommerceError } | null {
	if (!Number.isInteger(quantity) || quantity < min || quantity > VISITOR_CART_MAX_LINE_QUANTITY) {
		return invalid(
			"$.quantity",
			`quantity must be an integer from ${min} to ${VISITOR_CART_MAX_LINE_QUANTITY}`,
		);
	}
	return null;
}

function checkId(value: string, path: string): { ok: false; error: CommerceError } | null {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_ID_LENGTH) {
		return invalid(path, "missing or malformed id");
	}
	return null;
}

/** Map one mutation outcome; field errors without a checkout are `invalid_input` at `path`. */
function mutationResult(r: CheckoutMutationResult, path: string): CommerceResult<VisitorCart> {
	if (!r.ok) return r;
	if (r.value.checkout) return { ok: true, value: toVisitorCart(r.value.checkout.saleor) };
	if (r.value.errors.length > 0) return invalid(path, joinErrors(r.value.errors));
	return NOT_FOUND;
}

/** Load the raw checkout the cookie names, if it is this visitor's cart. */
async function loadVisitorCheckout(
	cartId: string | null | undefined,
	ctx: VisitorCartContext,
): Promise<CommerceResult<SaleorCheckout>> {
	if (!cartId || cartId.length > MAX_ID_LENGTH) return NOT_FOUND;
	const result = await fetchCheckout(cartId, ctx.transport);
	if (!result.ok) return result;
	const checkout = result.value?.saleor;
	if (!checkout || !isVisitorCart(checkout, ctx.channel)) return NOT_FOUND;
	return { ok: true, value: checkout };
}

/** The visitor's cart, or `not_found` when the cookie names none of theirs. */
export async function getVisitorCart(
	cartId: string | null | undefined,
	ctx: VisitorCartContext,
): Promise<CommerceResult<VisitorCart>> {
	const loaded = await loadVisitorCheckout(cartId, ctx);
	if (!loaded.ok) return loaded;
	return { ok: true, value: toVisitorCart(loaded.value) };
}

export interface AddToVisitorCartResult extends VisitorCart {
	/** A new checkout was created: the adapter must write its id to the cookie. */
	created: boolean;
}

/**
 * Add `quantity` units of `variantId`. Creates a new cart (with the line) when
 * the cookie names no cart of this visitor; Saleor checks that the variant is
 * sold in the channel.
 */
export async function addToVisitorCart(
	cartId: string | null | undefined,
	input: { variantId: string; quantity: number },
	ctx: VisitorCartContext,
): Promise<CommerceResult<AddToVisitorCartResult>> {
	const badId = checkId(input.variantId, "$.variantId");
	if (badId) return badId;
	const badQuantity = checkQuantity(input.quantity, 1);
	if (badQuantity) return badQuantity;
	const lines = [{ variantId: input.variantId, quantity: input.quantity }];

	const existing = cartId ? await loadVisitorCheckout(cartId, ctx) : NOT_FOUND;
	if (!existing.ok && existing.error.kind !== "not_found") return existing;

	if (!existing.ok) {
		const created = mutationResult(
			await createCheckout({ channel: ctx.channel, lines }, ctx.transport),
			"$.variantId",
		);
		return created.ok ? { ok: true, value: { ...created.value, created: true } } : created;
	}

	const held = existing.value.lines
		.filter((l) => l.variant.id === input.variantId)
		.reduce((sum, l) => sum + l.quantity, 0);
	if (held + input.quantity > VISITOR_CART_MAX_LINE_QUANTITY) {
		return invalid(
			"$.quantity",
			`a cart line may hold at most ${VISITOR_CART_MAX_LINE_QUANTITY} units (already ${held})`,
		);
	}
	const added = mutationResult(await addCartLines(existing.value.id, lines, ctx.transport), "$.variantId");
	return added.ok ? { ok: true, value: { ...added.value, created: false } } : added;
}

/** Set a line's quantity; 0 removes the line. The line must be in this cart. */
export async function setVisitorCartLineQuantity(
	cartId: string | null | undefined,
	input: { lineId: string; quantity: number },
	ctx: VisitorCartContext,
): Promise<CommerceResult<VisitorCart>> {
	const badId = checkId(input.lineId, "$.lineId");
	if (badId) return badId;
	const badQuantity = checkQuantity(input.quantity, 0);
	if (badQuantity) return badQuantity;

	const existing = await loadVisitorCheckout(cartId, ctx);
	if (!existing.ok) return existing;
	if (!existing.value.lines.some((l) => l.id === input.lineId)) {
		return invalid("$.lineId", "no such line in this cart");
	}

	const r =
		input.quantity === 0
			? await deleteCartLines(existing.value.id, [input.lineId], ctx.transport)
			: await updateCartLines(
					existing.value.id,
					[{ lineId: input.lineId, quantity: input.quantity }],
					ctx.transport,
				);
	return mutationResult(r, "$.quantity");
}
