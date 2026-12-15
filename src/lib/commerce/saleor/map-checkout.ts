/**
 * Saleor checkout → canonical {@link Checkout} / {@link Cart}.
 *
 * Pure functions: no I/O, no env reads. The caller passes the storefront base
 * URL and any merchant links so the output is deterministic in tests.
 */
import type { Cart, CartState } from "@/lib/commerce/model/cart";
import {
	type Address,
	type AppliedDiscount,
	buildTotals,
	type Checkout,
	type CheckoutState,
	type FulfillmentOption,
	type LineItem,
} from "@/lib/commerce/model/checkout";
import type { Link } from "@/lib/commerce/model/link";
import type { Message } from "@/lib/commerce/model/message";
import { decimalToMinor, normalizeCurrency } from "@/lib/commerce/model/money";
import type { Policy } from "@/lib/commerce/model/policy";
import type {
	SaleorCheckout,
	SaleorCheckoutAddress,
	SaleorCheckoutLine,
	SaleorShippingMethod,
} from "./checkout.queries";

export interface MapCheckoutOptions {
	/** Storefront origin without trailing slash, e.g. `https://shop.example.cz`. */
	storefrontUrl: string;
	/** Force a state the Saleor object cannot express (`canceled`, `needs_buyer`, `completing`). */
	state?: CheckoutState;
	links?: Link[];
	policies?: Policy[];
	agentContext?: Record<string, unknown>;
	order?: Checkout["order"];
}

function nonEmpty(value: string | null | undefined): string | undefined {
	return value ? value : undefined;
}

/** Saleor address → canonical address. Empty strings become absent fields. */
export function mapSaleorAddress(addr: SaleorCheckoutAddress): Address {
	return {
		...(nonEmpty(addr.firstName) && { firstName: addr.firstName }),
		...(nonEmpty(addr.lastName) && { lastName: addr.lastName }),
		...(nonEmpty(addr.companyName) && { company: addr.companyName }),
		line1: addr.streetAddress1,
		...(nonEmpty(addr.streetAddress2) && { line2: addr.streetAddress2 }),
		city: addr.city,
		...(nonEmpty(addr.countryArea) && { region: addr.countryArea }),
		postalCode: addr.postalCode,
		country: addr.country.code,
		...(nonEmpty(addr.phone) && { phone: addr.phone }),
	};
}

/** Saleor checkout line → canonical line item. */
export function mapSaleorCheckoutLine(
	line: SaleorCheckoutLine,
	storefrontUrl: string,
	channel: string,
): LineItem {
	const product = line.variant.product;
	const imageUrl = product.thumbnail?.url ?? product.media.find((m) => m.type === "IMAGE")?.url;
	const unitPrice = decimalToMinor(line.unitPrice.gross);
	const lineTotal = decimalToMinor(line.totalPrice.gross).amount;
	return {
		id: line.id,
		variantId: line.variant.id,
		productId: product.id,
		sku: line.variant.sku,
		title: product.name,
		...(nonEmpty(line.variant.name) && { variantTitle: line.variant.name }),
		...(imageUrl && { imageUrl }),
		productUrl: `${storefrontUrl}/${encodeURIComponent(channel)}/products/${encodeURIComponent(product.slug)}`,
		quantity: line.quantity,
		unitPrice,
		totals: buildTotals({ subtotal: lineTotal, total: lineTotal }),
	};
}

/** Saleor shipping method → canonical fulfillment option. */
export function mapSaleorShippingMethod(method: SaleorShippingMethod): FulfillmentOption {
	return {
		id: method.id,
		title: method.name,
		amount: decimalToMinor(method.price),
		...(method.minimumDeliveryDays != null && { minDays: method.minimumDeliveryDays }),
		...(method.maximumDeliveryDays != null && { maxDays: method.maximumDeliveryDays }),
	};
}

/**
 * Neutral state from Saleor data alone. Same rules as the legacy
 * `mapCheckoutStatus`: fully charged → completed; no lines, no e-mail, or a
 * shippable cart without address or delivery method → incomplete; else ready.
 */
export function deriveCheckoutState(checkout: SaleorCheckout): CheckoutState {
	if (checkout.chargeStatus === "FULL") return "completed";
	return missingCheckoutData(checkout).length > 0 ? "incomplete" : "ready";
}

/** One `error`/`missing` message per piece of data the agent still has to supply. */
export function missingCheckoutData(checkout: SaleorCheckout): Message[] {
	const messages: Message[] = [];
	if (checkout.lines.length === 0) {
		messages.push({
			severity: "error",
			code: "missing",
			path: "$.line_items",
			content: "Add at least one item.",
		});
	}
	if (!checkout.email) {
		messages.push({
			severity: "error",
			code: "missing",
			path: "$.buyer.email",
			content: "Buyer e-mail is required.",
		});
	}
	if (checkout.isShippingRequired && !checkout.shippingAddress) {
		messages.push({
			severity: "error",
			code: "missing",
			path: "$.shipping_address",
			content: "Shipping address is required.",
		});
	}
	if (checkout.isShippingRequired && !checkout.deliveryMethod) {
		messages.push({
			severity: "error",
			code: "missing",
			path: "$.fulfillment.selected_option_id",
			content: "Choose a delivery option.",
		});
	}
	return messages;
}

function checkoutTotals(
	checkout: SaleorCheckout,
	opts: { withFulfillment: boolean } = { withFulfillment: true },
) {
	const shippable = opts.withFulfillment && (checkout.isShippingRequired || checkout.deliveryMethod !== null);
	return buildTotals({
		subtotal: decimalToMinor(checkout.subtotalPrice.gross).amount,
		discount: checkout.discount ? decimalToMinor(checkout.discount).amount : 0,
		fulfillment: shippable ? decimalToMinor(checkout.shippingPrice.gross).amount : undefined,
		tax: decimalToMinor(checkout.totalPrice.tax).amount,
		total: decimalToMinor(checkout.totalPrice.gross).amount,
	});
}

/** Saleor voucher / order promotion → applied discounts (Saleor reports one aggregate). */
export function mapSaleorDiscounts(checkout: SaleorCheckout): AppliedDiscount[] {
	const amount = checkout.discount ? decimalToMinor(checkout.discount).amount : 0;
	if (amount <= 0) return [];
	const code = nonEmpty(checkout.voucherCode);
	return [{ ...(code && { code }), title: nonEmpty(checkout.discountName) ?? code ?? "Discount", amount }];
}

function continueUrlFor(storefrontUrl: string, checkoutId: string): string {
	return `${storefrontUrl}/checkout?id=${checkoutId}`;
}

/** Saleor checkout → canonical checkout. */
export function mapSaleorCheckout(checkout: SaleorCheckout, opts: MapCheckoutOptions): Checkout {
	const state = opts.state ?? deriveCheckoutState(checkout);
	const messages = state === "incomplete" ? missingCheckoutData(checkout) : [];
	return {
		id: checkout.id,
		state,
		currency: normalizeCurrency(checkout.totalPrice.gross.currency),
		lineItems: checkout.lines.map((line) =>
			mapSaleorCheckoutLine(line, opts.storefrontUrl, checkout.channel.slug),
		),
		totals: checkoutTotals(checkout),
		...(checkout.email && { buyer: { email: checkout.email } }),
		...(checkout.shippingAddress && { shippingAddress: mapSaleorAddress(checkout.shippingAddress) }),
		...(checkout.billingAddress && { billingAddress: mapSaleorAddress(checkout.billingAddress) }),
		requiresShipping: checkout.isShippingRequired,
		fulfillment: {
			options: checkout.shippingMethods.map(mapSaleorShippingMethod),
			...(checkout.deliveryMethod && { selectedOptionId: checkout.deliveryMethod.id }),
		},
		discounts: mapSaleorDiscounts(checkout),
		messages,
		links: opts.links ?? [],
		policies: opts.policies ?? [],
		continueUrl: continueUrlFor(opts.storefrontUrl, checkout.id),
		...(opts.order && { order: opts.order }),
		...(opts.agentContext && { agentContext: opts.agentContext }),
	};
}

/** Saleor checkout → canonical cart (no fulfillment, payment or buyer data). */
export function mapSaleorCart(
	checkout: SaleorCheckout,
	opts: { storefrontUrl: string; state?: CartState },
): Cart {
	return {
		id: checkout.id,
		state: opts.state ?? "active",
		currency: normalizeCurrency(checkout.totalPrice.gross.currency),
		lineItems: checkout.lines.map((line) =>
			mapSaleorCheckoutLine(line, opts.storefrontUrl, checkout.channel.slug),
		),
		totals: checkoutTotals(checkout, { withFulfillment: false }),
		messages: [],
		continueUrl: continueUrlFor(opts.storefrontUrl, checkout.id),
	};
}
