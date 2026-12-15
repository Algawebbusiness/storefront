/**
 * Canonical cart: a checkout before the buyer commits to buying. Saleor has
 * one object for both, so a cart is a projection of the same data without
 * fulfillment and payment state.
 */
import type { LineItem, TotalLine } from "./checkout";
import type { Message } from "./message";

export type CartState = "active" | "canceled";

export interface Cart {
	id: string;
	state: CartState;
	currency: string;
	lineItems: LineItem[];
	totals: TotalLine[];
	messages: Message[];
	continueUrl: string;
}
