/**
 * Cart ↔ checkout markers in Saleor checkout metadata.
 *
 * A UCP cart and a UCP checkout session are the same Saleor checkout seen
 * through two capabilities. Markers keep the two resources apart:
 *
 *  - `ucp.cart`           — created as a cart (`POST /carts`); only such
 *                           checkouts are carts. Written with the ownership
 *                           binding, so a cart always has both or neither.
 *  - `ucp.cart.checkout`  — the cart was converted (`POST /checkout-sessions`
 *                           with `cart_id`). Before that, checkout operations
 *                           do not see the cart; after it, both do (the cart
 *                           reflects checkout changes, cart.md "Cart lifecycle
 *                           after conversion"). The checkout id is the cart id,
 *                           so a second conversion returns the same checkout.
 *  - `ucp.cart.canceled_at` — a converted cart was canceled: the cart is gone
 *                           (`not_found`), its checkout carries on. An
 *                           unconverted cart is canceled in the core instead
 *                           (`commerce.canceled_at`), so no channel can use it.
 */
import type { SaleorCheckout } from "@/lib/commerce/saleor/checkout.queries";

export const UCP_CART_KEY = "ucp.cart";
export const UCP_CART_CHECKOUT_KEY = "ucp.cart.checkout";
export const UCP_CART_CANCELED_KEY = "ucp.cart.canceled_at";

function has(saleor: Pick<SaleorCheckout, "metadata">, key: string): boolean {
	return saleor.metadata.some((m) => m.key === key && m.value !== "");
}

/** Created through the cart capability. */
export function isCart(saleor: Pick<SaleorCheckout, "metadata">): boolean {
	return has(saleor, UCP_CART_KEY);
}

/** A cart that was converted into a checkout session. */
export function isConvertedCart(saleor: Pick<SaleorCheckout, "metadata">): boolean {
	return has(saleor, UCP_CART_CHECKOUT_KEY);
}

/** A converted cart whose cart side was canceled. */
export function isCartCanceled(saleor: Pick<SaleorCheckout, "metadata">): boolean {
	return has(saleor, UCP_CART_CANCELED_KEY);
}

/** A cart not converted yet: not a checkout session. */
export function isPendingCart(saleor: Pick<SaleorCheckout, "metadata">): boolean {
	return isCart(saleor) && !isConvertedCart(saleor);
}

export function cartMarker(): { key: string; value: string } {
	return { key: UCP_CART_KEY, value: new Date().toISOString() };
}

export function convertedMarker(): { key: string; value: string } {
	return { key: UCP_CART_CHECKOUT_KEY, value: new Date().toISOString() };
}

export function canceledMarker(): { key: string; value: string } {
	return { key: UCP_CART_CANCELED_KEY, value: new Date().toISOString() };
}
