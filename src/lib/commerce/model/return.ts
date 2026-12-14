/**
 * Canonical return request. Amounts are minor units.
 */
import type { Money } from "./money";

export type ReturnState = "requested" | "approved" | "rejected" | "refunded" | "failed";

export interface ReturnLine {
	orderLineId: string;
	quantity: number;
	reason?: string;
}

export interface ReturnRequest {
	id: string;
	orderId: string;
	state: ReturnState;
	lines: ReturnLine[];
	refund?: Money;
	createdAt: string;
	updatedAt: string;
}
