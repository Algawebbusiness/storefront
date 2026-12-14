/**
 * Canonical checkout → UCP checkout response, for either published release.
 *
 * Only extensions active in the negotiated `capabilities` are rendered:
 * `fulfillment` with dev.ucp.shopping.fulfillment, `discounts` with
 * dev.ucp.shopping.discount. When the cart has to ship but the platform did
 * not negotiate fulfillment, the shipping data cannot be supplied over the
 * API, so those gaps become `requires_buyer_input` and the checkout escalates
 * to the storefront (`continue_url`).
 */
import type { Checkout } from "@/lib/commerce/model/checkout";
import type { UcpPaymentHandler } from "../types";
import { toUcpMessage, type UcpMessage } from "../errors";
import { type CapabilityMap, DISCOUNT, FULFILLMENT } from "../registry";
import type { UcpVersion } from "../versions";
import * as f0408 from "../v2026-04-08/fulfillment";
import * as f0825 from "../v2026-08-25/fulfillment";
import {
	serializeLineItem,
	serializeLinks,
	serializeTotals,
	type UcpBuyer,
	type UcpCheckoutStatus,
	type UcpLineItem,
	type UcpLink,
	type UcpTotal,
	ucpStatus,
} from "../wire";
import type { UcpCheckoutState } from "./state";

export interface UcpDiscounts {
	codes: string[];
	applied: Array<{ code?: string; title: string; amount: number }>;
}

export interface UcpCheckout {
	ucp: {
		version: UcpVersion;
		status: "success";
		capabilities: CapabilityMap;
		payment_handlers: Record<string, UcpPaymentHandler[]>;
	};
	id: string;
	status: UcpCheckoutStatus;
	currency: string;
	line_items: UcpLineItem[];
	totals: UcpTotal[];
	links: UcpLink[];
	messages?: UcpMessage[];
	buyer?: UcpBuyer;
	continue_url?: string;
	expires_at?: string;
	fulfillment?: f0825.UcpFulfillment | f0408.UcpFulfillment;
	discounts?: UcpDiscounts;
	order?: { id: string; permalink_url: string; label?: string };
}

export interface SerializeCheckoutOptions {
	version: UcpVersion;
	/** `responseCapabilities(negotiated, CHECKOUT)`. */
	capabilities: CapabilityMap;
	paymentHandlers: Record<string, UcpPaymentHandler[]>;
	state: UcpCheckoutState;
	/** Messages produced by the operation itself (rejected codes, rejected update). */
	messages?: UcpMessage[];
}

/** Canonical message paths → UCP response paths. */
function rewritePath(fulfillmentActive: boolean) {
	return (path: string): string | undefined => {
		if (path === "$.shipping_address") {
			return fulfillmentActive ? "$.fulfillment.methods[0].destinations" : "$.fulfillment";
		}
		if (path === "$.fulfillment.selected_option_id") {
			return fulfillmentActive ? "$.fulfillment.methods[0].groups[0].selected_option_id" : "$.fulfillment";
		}
		if (path === "$.billing_address") return "$.payment.instruments[0].billing_address";
		return path;
	};
}

const SHIPPING_PATHS = new Set(["$.shipping_address", "$.fulfillment.selected_option_id"]);

function canonicalMessages(checkout: Checkout, fulfillmentActive: boolean): UcpMessage[] {
	const rewrite = rewritePath(fulfillmentActive);
	return checkout.messages.map((message) => {
		const ucp = toUcpMessage(message, rewrite);
		// Without the fulfillment extension the platform cannot send an address
		// or pick a delivery option: the buyer finishes that on the storefront.
		if (!fulfillmentActive && ucp.type === "error" && message.path && SHIPPING_PATHS.has(message.path)) {
			return { ...ucp, severity: "requires_buyer_input" as const };
		}
		return ucp;
	});
}

export function buyerOf(checkout: Checkout, state: UcpCheckoutState): UcpBuyer | undefined {
	const buyer: UcpBuyer = {
		...(checkout.buyer?.email && { email: checkout.buyer.email }),
		...((state.buyer?.first_name ?? checkout.buyer?.firstName) && {
			first_name: state.buyer?.first_name ?? checkout.buyer?.firstName,
		}),
		...((state.buyer?.last_name ?? checkout.buyer?.lastName) && {
			last_name: state.buyer?.last_name ?? checkout.buyer?.lastName,
		}),
		...((state.buyer?.phone_number ?? checkout.buyer?.phone) && {
			phone_number: state.buyer?.phone_number ?? checkout.buyer?.phone,
		}),
	};
	return Object.keys(buyer).length > 0 ? buyer : undefined;
}

/** `discounts` for the response: the codes as submitted, the discounts Saleor actually applied. */
export function serializeDiscounts(checkout: Checkout, state: UcpCheckoutState): UcpDiscounts {
	const appliedCodes = (checkout.discounts ?? []).flatMap((d) => (d.code ? [d.code] : []));
	return {
		codes: state.codes ?? appliedCodes,
		applied: (checkout.discounts ?? []).map((d) => ({
			...(d.code && { code: d.code }),
			title: d.title,
			amount: d.amount,
		})),
	};
}

function deriveStatus(checkout: Checkout, messages: UcpMessage[]): UcpCheckoutStatus {
	const status = ucpStatus(checkout.state);
	if (status !== "incomplete" && status !== "ready_for_complete") return status;
	const escalates = messages.some(
		(m) =>
			m.type === "error" && (m.severity === "requires_buyer_input" || m.severity === "requires_buyer_review"),
	);
	return escalates ? "requires_escalation" : status;
}

export function serializeCheckout(checkout: Checkout, options: SerializeCheckoutOptions): UcpCheckout {
	const { version, capabilities, state } = options;
	const fulfillmentActive = FULFILLMENT in capabilities;
	const discountActive = DISCOUNT in capabilities;
	// Operation messages (rejections, codes) first: they answer this request.
	const messages = [...(options.messages ?? []), ...canonicalMessages(checkout, fulfillmentActive)];
	const status = deriveStatus(checkout, messages);
	const buyer = buyerOf(checkout, state);
	const fulfillment = fulfillmentActive
		? version === "2026-08-25"
			? f0825.serializeFulfillment(checkout, state)
			: f0408.serializeFulfillment(checkout, state)
		: undefined;

	return {
		ucp: { version, status: "success", capabilities, payment_handlers: options.paymentHandlers },
		id: checkout.id,
		status,
		currency: checkout.currency,
		line_items: checkout.lineItems.map(serializeLineItem),
		totals: serializeTotals(checkout.totals),
		links: serializeLinks(checkout.links),
		...(messages.length > 0 && { messages }),
		...(buyer && { buyer }),
		// Always present: a handoff target for every status but the terminal ones.
		...(status !== "completed" && status !== "canceled" && { continue_url: checkout.continueUrl }),
		...(checkout.expiresAt && { expires_at: checkout.expiresAt }),
		...(fulfillment && { fulfillment }),
		...(discountActive && { discounts: serializeDiscounts(checkout, state) }),
		...(status === "completed" &&
			checkout.order && {
				order: {
					id: checkout.order.id,
					permalink_url: checkout.order.permalinkUrl,
					label: `#${checkout.order.number}`,
				},
			}),
	};
}
