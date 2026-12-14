/**
 * Central object-level guard for agent access to a Saleor checkout/cart
 * (IDOR/BOLA, CWE-639 — code review SEC-01/SEC-04).
 *
 * Every protocol surface that reads or mutates a checkout by ID (UCP cart and
 * checkout-session routes, ACP checkout routes, MCP cart/checkout tools) loads
 * it through `loadOwnedCheckout` BEFORE any Saleor mutation, so "knows the ID"
 * never equals "may access it". Ownership itself is the single predicate
 * `ownsCheckout` in `./ownership`.
 */

import { saleorQuery } from "@/lib/commerce/saleor/client";
import {
	CHECKOUT_BY_ID_QUERY,
	type CheckoutByIdData,
	type SaleorCheckout,
} from "@/lib/commerce/saleor/checkout.queries";
import { checkoutCompletionLockKey, isLocked } from "@/lib/commerce/identity/idempotency";
import { ownsCheckout } from "@/lib/commerce/identity/ownership";
import type { UcpRouteAuth } from "./route-handler";

export type OwnedCheckoutResult =
	| { ok: true; checkout: SaleorCheckout }
	| { ok: false; status: 404; code: "not_found"; message: string }
	| { ok: false; status: 409; code: "conflict"; message: string }
	| { ok: false; status: 500; code: "server_error"; message: string };

export interface LoadOwnedCheckoutOptions {
	/**
	 * The caller is about to change the checkout (lines, vouchers, addresses,
	 * delivery, cancel). Refuse with 409 while a completion holds the checkout,
	 * so the cart can't change between the spending-cap check and the charge
	 * (SEC-06). Only owners get the 409; others still get the 404.
	 */
	forMutation?: boolean;
}

/**
 * Fetch checkout `id` and assert that `auth` owns it.
 *
 * A missing checkout and a checkout owned by someone else both yield the same
 * 404 outcome, so a non-owner cannot probe which IDs exist.
 */
export async function loadOwnedCheckout(
	id: string,
	auth: Pick<UcpRouteAuth, "agent" | "userContext">,
	notFoundMessage = "Checkout not found",
	options: LoadOwnedCheckoutOptions = {},
): Promise<OwnedCheckoutResult> {
	const result = await saleorQuery<CheckoutByIdData>(CHECKOUT_BY_ID_QUERY, { id });
	if (!result.ok) return { ok: false, status: 500, code: "server_error", message: result.error };
	const checkout = result.data.checkout;
	if (!checkout || !ownsCheckout(checkout, auth)) {
		return { ok: false, status: 404, code: "not_found", message: notFoundMessage };
	}
	// Key on Saleor's canonical id: it decodes IDs leniently, so "<id>=" or
	// ".<id>" load the same checkout as "<id>" (adversarial review H1).
	if (options.forMutation && (await isLocked(checkoutCompletionLockKey(checkout.id)))) {
		return {
			ok: false,
			status: 409,
			code: "conflict",
			message: "This checkout is being completed and can no longer be changed",
		};
	}
	return { ok: true, checkout };
}
