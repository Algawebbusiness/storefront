/**
 * Maps Saleor checkout state to protocol format (used by both ACP and UCP).
 */

import type { CheckoutStatus, ProtocolLineItem, ProtocolMoney, UcpContext, UcpTotals } from "./types";
import type {
	SaleorCheckout,
	SaleorCheckoutAddress,
	SaleorShippingMethod,
} from "@/lib/commerce/saleor/checkout.queries";
import { decimalToMinor, normalizeCurrency } from "@/lib/commerce/model/money";
import { saleorToProtocol } from "./address";
import { extractContextFromMetadata } from "./context-mapper";
import type { ProtocolAddress, SaleorAddress } from "./types";

const STOREFRONT_URL = process.env.NEXT_PUBLIC_STOREFRONT_URL || "http://localhost:3000";

/** Shipping method in protocol format */
export interface ProtocolShippingMethod {
	id: string;
	name: string;
	price: ProtocolMoney;
	estimated_days_min?: number;
	estimated_days_max?: number;
}

/** Full protocol checkout representation (UCP 2026-04-08 totals contract) */
export interface ProtocolCheckout {
	id: string;
	status: CheckoutStatus;
	email: string | null;
	/** ISO 4217 currency at checkout top-level (UCP 2026-04-08 mandatory). */
	currency: string;
	line_items: ProtocolLineItem[];
	totals: UcpTotals;
	shipping_address: ProtocolAddress | null;
	billing_address: ProtocolAddress | null;
	delivery_method: { id: string; name: string } | null;
	available_shipping_methods: ProtocolShippingMethod[];
	continue_url: string;
	/** Agent-supplied context echoed back from Saleor metadata (Phase A7). */
	context?: UcpContext;
}

/** Convert a Saleor checkout address to SaleorAddress type for address mapper */
function toSaleorAddress(addr: SaleorCheckoutAddress): SaleorAddress {
	return {
		firstName: addr.firstName,
		lastName: addr.lastName,
		companyName: addr.companyName,
		streetAddress1: addr.streetAddress1,
		streetAddress2: addr.streetAddress2,
		city: addr.city,
		cityArea: addr.cityArea,
		postalCode: addr.postalCode,
		country: addr.country.code,
		countryArea: addr.countryArea,
		phone: addr.phone,
	};
}

/** Derive checkout status from Saleor checkout state */
export function mapCheckoutStatus(checkout: SaleorCheckout): CheckoutStatus {
	// If already charged, it's completed
	if (checkout.chargeStatus === "FULL") {
		return "completed";
	}

	// Check if we have enough for payment
	const hasEmail = Boolean(checkout.email);
	const hasShippingAddress = Boolean(checkout.shippingAddress);
	const hasDeliveryMethod = Boolean(checkout.deliveryMethod);
	const hasLines = checkout.lines.length > 0;
	const needsShipping = checkout.isShippingRequired;

	if (!hasLines) {
		return "incomplete";
	}

	if (!hasEmail) {
		return "incomplete";
	}

	if (needsShipping && (!hasShippingAddress || !hasDeliveryMethod)) {
		return "incomplete";
	}

	return "ready_for_payment";
}

/** Map a Saleor shipping method to protocol format */
function mapShippingMethod(method: SaleorShippingMethod): ProtocolShippingMethod {
	return {
		id: method.id,
		name: method.name,
		price: decimalToMinor(method.price),
		...(method.minimumDeliveryDays != null && { estimated_days_min: method.minimumDeliveryDays }),
		...(method.maximumDeliveryDays != null && { estimated_days_max: method.maximumDeliveryDays }),
	};
}

/** Map a full Saleor checkout to protocol format */
export function mapCheckoutToProtocol(checkout: SaleorCheckout): ProtocolCheckout {
	const currency = checkout.totalPrice.gross.currency;

	const lineItems: ProtocolLineItem[] = checkout.lines.map((line) => {
		const image =
			line.variant.product.thumbnail?.url ?? line.variant.product.media.find((m) => m.type === "IMAGE")?.url;

		return {
			product_id: line.variant.product.id,
			variant_id: line.variant.id,
			name: `${line.variant.product.name} - ${line.variant.name}`,
			quantity: line.quantity,
			unit_price: decimalToMinor(line.unitPrice.gross),
			total_price: decimalToMinor(line.totalPrice.gross),
			...(image && { image_url: image }),
		};
	});

	const totals: UcpTotals = {
		currency: normalizeCurrency(currency),
		subtotal_cents: decimalToMinor(checkout.subtotalPrice.gross).amount,
		tax_cents: decimalToMinor(checkout.totalPrice.tax).amount,
		shipping_cents: decimalToMinor(checkout.shippingPrice.gross).amount,
		discount_cents: checkout.discount ? decimalToMinor(checkout.discount).amount : 0,
		total_cents: decimalToMinor(checkout.totalPrice.gross).amount,
	};

	const result: ProtocolCheckout = {
		id: checkout.id,
		status: mapCheckoutStatus(checkout),
		email: checkout.email,
		currency: normalizeCurrency(currency),
		line_items: lineItems,
		totals,
		shipping_address: checkout.shippingAddress
			? saleorToProtocol(toSaleorAddress(checkout.shippingAddress))
			: null,
		billing_address: checkout.billingAddress
			? saleorToProtocol(toSaleorAddress(checkout.billingAddress))
			: null,
		delivery_method: checkout.deliveryMethod,
		available_shipping_methods: checkout.shippingMethods.map(mapShippingMethod),
		continue_url: `${STOREFRONT_URL}/checkout?id=${checkout.id}`,
	};

	const context = extractContextFromMetadata(checkout.metadata);
	if (context) {
		result.context = context;
	}

	return result;
}
