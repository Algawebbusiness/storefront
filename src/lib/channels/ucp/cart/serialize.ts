/**
 * Canonical checkout → UCP cart response, for either published release.
 *
 * A cart has no status lifecycle, payment or fulfillment: line items, the
 * buyer, estimated totals, links and a `continue_url` for handoff. `discounts`
 * is rendered when dev.ucp.shopping.discount is active for the cart.
 * Messages are only those of the operation (rejected lines or codes); the
 * checkout's readiness gaps (missing address, delivery option) are not cart
 * concerns.
 */
import type { Checkout } from "@/lib/commerce/model/checkout";
import type { UcpMessage } from "../errors";
import { buyerOf, serializeDiscounts, type UcpDiscounts } from "../checkout/serialize";
import type { UcpCheckoutState } from "../checkout/state";
import { type CapabilityMap, DISCOUNT } from "../registry";
import type { UcpVersion } from "../versions";
import {
	serializeLineItem,
	serializeLinks,
	serializeTotals,
	type UcpBuyer,
	type UcpLineItem,
	type UcpLink,
	type UcpTotal,
} from "../wire";

export interface UcpCart {
	ucp: { version: UcpVersion; status: "success"; capabilities: CapabilityMap };
	id: string;
	currency: string;
	line_items: UcpLineItem[];
	totals: UcpTotal[];
	links: UcpLink[];
	messages?: UcpMessage[];
	buyer?: UcpBuyer;
	continue_url?: string;
	discounts?: UcpDiscounts;
}

export interface SerializeCartOptions {
	version: UcpVersion;
	/** `responseCapabilities(negotiated, CART)`. */
	capabilities: CapabilityMap;
	state: UcpCheckoutState;
	messages?: UcpMessage[];
}

export function serializeCart(checkout: Checkout, options: SerializeCartOptions): UcpCart {
	const { version, capabilities, state } = options;
	const buyer = buyerOf(checkout, state);
	const messages = options.messages ?? [];
	return {
		ucp: { version, status: "success", capabilities },
		id: checkout.id,
		currency: checkout.currency,
		line_items: checkout.lineItems.map(serializeLineItem),
		totals: serializeTotals(checkout.totals),
		links: serializeLinks(checkout.links),
		...(messages.length > 0 && { messages }),
		...(buyer && { buyer }),
		continue_url: checkout.continueUrl,
		...(DISCOUNT in capabilities && { discounts: serializeDiscounts(checkout, state) }),
	};
}
