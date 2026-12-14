/**
 * Canonical order (after checkout completion). Amounts are minor units.
 */
import type { Address, LineItem, TotalLine } from "./checkout";

export interface Order {
	id: string;
	number: string;
	/** Saleor order status, lower-cased (`unfulfilled`, `fulfilled`, `canceled`, …). */
	status: string;
	statusDisplay: string;
	createdAt: string;
	buyerEmail: string | null;
	isPaid: boolean;
	currency: string;
	lineItems: LineItem[];
	totals: TotalLine[];
	shippingAddress?: Address;
	billingAddress?: Address;
	fulfillmentTitle?: string;
	discounts: Array<{ label: string | null; amount: number }>;
	permalinkUrl: string;
}
