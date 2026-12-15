/**
 * Canonical order (after checkout completion). Amounts are minor units.
 */
import type { Address, LineItem, TotalLine } from "./checkout";

/** An order line: the purchased line plus how many units have shipped. */
export interface OrderLineItem extends LineItem {
	quantityFulfilled: number;
}

/**
 * What a shipment record says happened. Saleor records shipments and
 * post-shipment returns/refunds of shipped units as fulfillments.
 */
export type ShipmentStatus =
	| "fulfilled"
	| "awaiting_approval"
	| "canceled"
	| "returned"
	| "refunded"
	| "refunded_and_returned"
	| "replaced";

export interface OrderShipment {
	id: string;
	status: ShipmentStatus;
	createdAt: string;
	trackingNumber?: string;
	/** Order line id → units in this shipment. */
	lines: Array<{ lineId: string; quantity: number }>;
}

export interface Order {
	id: string;
	number: string;
	/** Saleor order status, lower-cased (`unfulfilled`, `fulfilled`, `canceled`, …). */
	status: string;
	statusDisplay: string;
	createdAt: string;
	/** Last change; `createdAt` when Saleor did not report it. */
	updatedAt: string;
	/** The checkout the order was placed from, when there was one. */
	checkoutId?: string;
	buyerEmail: string | null;
	isPaid: boolean;
	currency: string;
	lineItems: OrderLineItem[];
	totals: TotalLine[];
	shippingAddress?: Address;
	billingAddress?: Address;
	fulfillmentTitle?: string;
	discounts: Array<{ label: string | null; amount: number }>;
	shipments: OrderShipment[];
	/** Money refunded so far (minor units). */
	refundedAmount: number;
	permalinkUrl: string;
}
