/**
 * Fulfillment extension, 2026-08-25 wire format.
 *
 * Destinations carry the `type` discriminator (`shipping_address`) in
 * responses; option descriptions are `description` objects (`{plain}`).
 * One shipping method, one group (the spec's default unless the platform
 * negotiates `supports_multi_group`).
 */
import type { Checkout } from "@/lib/commerce/model/checkout";
import type { UcpCheckoutState } from "../checkout/state";
import {
	deliveryWindowText,
	type FieldResult,
	type FulfillmentIntent,
	parseFulfillmentIntent,
	toPostalAddress,
	type UcpPostalAddress,
	type UcpTotal,
} from "../wire";

export const DEFAULT_METHOD_ID = "shipping";
export const DEFAULT_DESTINATION_ID = "dest_1";
export const GROUP_ID = "group_1";

export interface UcpFulfillmentOption {
	id: string;
	title: string;
	description?: { plain: string };
	totals: UcpTotal[];
}

export interface UcpFulfillment {
	methods: Array<{
		id: string;
		type: "shipping";
		line_item_ids: string[];
		destinations: Array<UcpPostalAddress & { type: "shipping_address"; id: string }>;
		selected_destination_id: string | null;
		groups: Array<{
			id: string;
			line_item_ids: string[];
			options: UcpFulfillmentOption[];
			selected_option_id: string | null;
		}>;
	}>;
}

/** Canonical checkout → `fulfillment`; `undefined` when nothing ships. */
export function serializeFulfillment(
	checkout: Checkout,
	state: UcpCheckoutState,
): UcpFulfillment | undefined {
	if (!checkout.requiresShipping) return undefined;
	const lineItemIds = checkout.lineItems.map((l) => l.id);
	const destinationId = state.destination_id ?? DEFAULT_DESTINATION_ID;
	return {
		methods: [
			{
				id: state.method_id ?? DEFAULT_METHOD_ID,
				type: "shipping",
				line_item_ids: lineItemIds,
				destinations: checkout.shippingAddress
					? [{ type: "shipping_address", id: destinationId, ...toPostalAddress(checkout.shippingAddress) }]
					: [],
				selected_destination_id: checkout.shippingAddress ? destinationId : null,
				groups: [
					{
						id: GROUP_ID,
						line_item_ids: lineItemIds,
						options: checkout.fulfillment.options.map((option) => {
							const window = deliveryWindowText(option.minDays, option.maxDays);
							return {
								id: option.id,
								title: option.title,
								...(window && { description: { plain: window } }),
								totals: [{ type: "total", amount: option.amount.amount }],
							};
						}),
						selected_option_id: checkout.fulfillment.selectedOptionId ?? null,
					},
				],
			},
		],
	};
}

function checkDestination(destination: Record<string, unknown>, path: string): FieldResult<true> {
	if (destination.type !== undefined && destination.type !== "shipping_address") {
		return { ok: false, path: `${path}.type`, reason: "only shipping_address destinations are accepted" };
	}
	return { ok: true, value: true };
}

/** `fulfillment` from a create or update request. */
export function parseFulfillment(value: unknown): FieldResult<FulfillmentIntent | undefined> {
	return parseFulfillmentIntent(value, checkDestination);
}
