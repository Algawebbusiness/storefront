/**
 * Whether money is already held for a checkout that is not completed yet.
 *
 * Completion charges first and then asks Saleor to place the order. If that
 * second step fails, the buyer has paid and the checkout still exists; a retry
 * completes it without charging again (the paid marker). Until then the
 * checkout must not change or be canceled: a cancel would strand the payment,
 * and a smaller cart would place an order for less than was charged.
 */
import type { SaleorCheckout } from "@/lib/commerce/saleor/checkout.queries";
import { getStore } from "@/lib/store";

/** Set after a successful charge, removed once the order is placed (value: charged minor units). */
export function paidMarkerKey(checkoutId: string): string {
	return `checkout-paid:${checkoutId}`;
}

/** Set when a charge attempt's outcome is unknown (timeout, provider error). */
export function paymentUnknownKey(checkoutId: string): string {
	return `checkout-payment-unknown:${checkoutId}`;
}

/** Saleor already holds the full amount (charged, or authorized for capture). */
export function saleorReportsPaid(
	checkout: Pick<SaleorCheckout, "chargeStatus" | "authorizeStatus">,
): boolean {
	return (
		checkout.chargeStatus === "FULL" ||
		checkout.chargeStatus === "OVERCHARGED" ||
		checkout.authorizeStatus === "FULL"
	);
}

/**
 * Money is (or may be) held for this checkout: we charged it, a charge has an
 * unknown outcome, or Saleor reports any charge or authorization on it.
 */
export async function isCheckoutPaymentHeld(
	checkout: Pick<SaleorCheckout, "id" | "chargeStatus" | "authorizeStatus">,
): Promise<boolean> {
	const saleorHolds =
		(checkout.chargeStatus !== undefined &&
			checkout.chargeStatus !== null &&
			checkout.chargeStatus !== "NONE") ||
		(checkout.authorizeStatus !== undefined &&
			checkout.authorizeStatus !== null &&
			checkout.authorizeStatus !== "NONE");
	if (saleorHolds) return true;
	const store = getStore();
	const [paid, unknown] = await Promise.all([
		store.get(paidMarkerKey(checkout.id)),
		store.get(paymentUnknownKey(checkout.id)),
	]);
	return paid !== null || unknown !== null;
}
