/**
 * Canonical checkout. Every channel adapter (UCP, ACP, MCP, WebMCP, feeds)
 * serializes from this shape; none of them talk to Saleor directly.
 *
 * Totals are a typed list (`TotalLine[]`) because both UCP
 * (`totals: [{type, amount}]`) and ACP (`Total {type, display_text, amount}`)
 * use that shape. All amounts are minor units in `Checkout.currency`, and are
 * non-negative: the `kind` says whether a line adds or subtracts.
 */
import type { Link } from "./link";
import type { Message } from "./message";
import type { Money } from "./money";
import type { Policy } from "./policy";

export const TOTAL_KINDS = [
	"subtotal",
	"items_discount",
	"discount",
	"fulfillment",
	"tax",
	"fee",
	"total",
] as const;

export type TotalKind = (typeof TOTAL_KINDS)[number];

export interface TotalLine {
	kind: TotalKind;
	/** Minor units, never negative. */
	amount: number;
	label?: string;
}

export interface LineItem {
	/** Saleor CheckoutLine / OrderLine id. */
	id: string;
	variantId: string;
	productId: string;
	sku: string | null;
	title: string;
	variantTitle?: string;
	imageUrl?: string;
	productUrl?: string;
	quantity: number;
	unitPrice: Money;
	totals: TotalLine[];
}

export interface Address {
	firstName?: string;
	lastName?: string;
	company?: string;
	line1: string;
	line2?: string;
	city: string;
	region?: string;
	postalCode: string;
	/** ISO 3166-1 alpha-2. */
	country: string;
	phone?: string;
}

export interface Buyer {
	email?: string;
	firstName?: string;
	lastName?: string;
	phone?: string;
}

export interface FulfillmentOption {
	id: string;
	title: string;
	amount: Money;
	minDays?: number;
	maxDays?: number;
}

/** A discount applied to the checkout (voucher or order promotion). */
export interface AppliedDiscount {
	/** The code the buyer entered; absent for automatic promotions. */
	code?: string;
	title: string;
	/** Minor units, positive. */
	amount: number;
}

export type CheckoutState =
	| "incomplete" // missing data the agent can supply
	| "needs_buyer" // must hand off to a human (approval gate, 3DS, sign-in)
	| "ready" // can be completed
	| "completing"
	| "completed"
	| "canceled";

export interface Checkout {
	id: string;
	state: CheckoutState;
	currency: string;
	lineItems: LineItem[];
	totals: TotalLine[];
	buyer?: Buyer;
	shippingAddress?: Address;
	billingAddress?: Address;
	requiresShipping: boolean;
	fulfillment: { options: FulfillmentOption[]; selectedOptionId?: string };
	/** Applied order-level discounts; their sum is the `discount` total line. */
	discounts?: AppliedDiscount[];
	messages: Message[];
	links: Link[];
	policies: Policy[];
	continueUrl: string;
	expiresAt?: string;
	order?: { id: string; number: string; permalinkUrl: string };
	agentContext?: Record<string, unknown>;
}

/** Inputs for {@link buildTotals}; every amount is minor units. */
export interface TotalParts {
	subtotal: number;
	itemsDiscount?: number;
	discount?: number;
	fulfillment?: number;
	tax?: number;
	fees?: Array<{ amount: number; label: string }>;
	total: number;
}

/**
 * Ordered totals list. `subtotal` and `total` are always present; optional
 * kinds appear only when non-zero, except `fulfillment`, which is emitted
 * whenever a value is passed (a free-shipping 0 is meaningful to the buyer).
 */
export function buildTotals(parts: TotalParts): TotalLine[] {
	const lines: TotalLine[] = [{ kind: "subtotal", amount: parts.subtotal }];
	if (parts.itemsDiscount) lines.push({ kind: "items_discount", amount: Math.abs(parts.itemsDiscount) });
	if (parts.discount) lines.push({ kind: "discount", amount: Math.abs(parts.discount) });
	if (parts.fulfillment !== undefined) lines.push({ kind: "fulfillment", amount: parts.fulfillment });
	if (parts.tax) lines.push({ kind: "tax", amount: parts.tax });
	for (const fee of parts.fees ?? []) {
		if (fee.amount) lines.push({ kind: "fee", amount: fee.amount, label: fee.label });
	}
	lines.push({ kind: "total", amount: parts.total });
	return lines;
}

/** Amount of the first total line of a kind, or `undefined` when absent. */
export function totalOf(totals: readonly TotalLine[], kind: TotalKind): number | undefined {
	return totals.find((line) => line.kind === kind)?.amount;
}
