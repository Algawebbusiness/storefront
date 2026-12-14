/**
 * @deprecated Moved to `@/lib/commerce/services/checkout-completion`
 * (channel-architecture step 5). This wrapper keeps the old Stripe-shaped
 * signature for callers not yet ported; it closes over the payment token.
 */
import { completeCheckout, type CompleteCheckoutOutcome } from "@/lib/commerce/services/checkout-completion";
import type { CommerceCaller } from "@/lib/commerce/identity/caller";
import { processStripePayment, type StripePaymentMethod } from "./payment";

export type { CompleteCheckoutOutcome };

/** @deprecated Use `completeCheckout` with a `charge` function. */
export async function completeCheckoutForAgent(input: {
	checkoutId: string;
	auth: CommerceCaller;
	paymentToken: string;
	paymentMethod: StripePaymentMethod;
	onAmount?: (amountCents: number) => void;
}): Promise<CompleteCheckoutOutcome> {
	return completeCheckout({
		checkoutId: input.checkoutId,
		auth: input.auth,
		charge: (checkoutId, amount) =>
			processStripePayment(checkoutId, input.paymentToken, input.paymentMethod, amount),
		...(input.onAmount ? { onAmount: input.onAmount } : {}),
	});
}
