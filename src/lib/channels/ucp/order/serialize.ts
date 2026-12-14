/**
 * Canonical order → UCP order (`dev.ucp.shopping.order`), both releases: the
 * order resource is the same in 2026-04-08 and 2026-08-25 apart from schema
 * `$id` paths and 2026-08-25's optional `policies`, which we do not send.
 *
 * The same snapshot answers `GET /orders/{id}` and is the body of every order
 * webhook ("MUST send full order entity on updates", order.md).
 *
 * Saleor → UCP:
 *   - `line_items[].quantity`: `original` = units ordered; `total` = units
 *     still active (minus units returned, refunded, replaced; 0 when the
 *     order is canceled); `fulfilled` = units shipped, capped at `total`.
 *     `status` is derived exactly as the schema defines it.
 *   - `fulfillment.expectations`: one shipping expectation to the order's
 *     shipping address for the active units (Saleor has no split promises).
 *   - `fulfillment.events`: one per Saleor shipment — `shipped`,
 *     `processing` (awaiting approval) or `canceled`.
 *   - `adjustments`: returned / refunded / replaced shipments (line-level,
 *     negative quantities), the money refunded so far, and a cancellation.
 *
 * Known limits: Saleor keeps a shipment's current status, not its history, so
 * a canceled shipment shows as one `canceled` event; the refund adjustment is
 * the running total (`totalRefunded`), because per-refund records need a
 * staff token (`grantedRefunds`).
 */
import type { Order, OrderShipment } from "@/lib/commerce/model/order";
import type { CapabilityMap } from "../registry";
import type { UcpVersion } from "../versions";
import {
	serializeLineItem,
	serializeTotals,
	toPostalAddress,
	type UcpPostalAddress,
	type UcpTotal,
} from "../wire";

export type UcpOrderLineStatus = "processing" | "partial" | "fulfilled" | "removed";

export interface UcpOrderLineItem {
	id: string;
	item: { id: string; title: string; price: number; image_url?: string };
	quantity: { original: number; total: number; fulfilled: number };
	totals: UcpTotal[];
	status: UcpOrderLineStatus;
}

interface LineQuantity {
	id: string;
	quantity: number;
}

export interface UcpExpectation {
	id: string;
	line_items: LineQuantity[];
	method_type: "shipping";
	destination: UcpPostalAddress;
	description?: string;
}

export interface UcpFulfillmentEvent {
	id: string;
	occurred_at: string;
	type: string;
	line_items: LineQuantity[];
	tracking_number?: string;
}

export interface UcpAdjustment {
	id: string;
	type: string;
	occurred_at: string;
	status: "pending" | "completed" | "failed";
	line_items?: LineQuantity[];
	totals?: UcpTotal[];
	description?: string;
}

export interface UcpOrder {
	ucp: { version: string; status: "success"; capabilities: CapabilityMap };
	id: string;
	label: string;
	checkout_id: string;
	permalink_url: string;
	line_items: UcpOrderLineItem[];
	fulfillment: { expectations?: UcpExpectation[]; events?: UcpFulfillmentEvent[] };
	adjustments?: UcpAdjustment[];
	currency: string;
	totals: UcpTotal[];
}

export interface SerializeOrderOptions {
	version: UcpVersion;
	/** `responseCapabilities(negotiated, ORDER)`, or `{ [ORDER]: [{ version }] }` for webhooks. */
	capabilities: CapabilityMap;
}

/** Shipments whose units are no longer part of the order. */
const REMOVING = new Set<OrderShipment["status"]>([
	"returned",
	"refunded",
	"refunded_and_returned",
	"replaced",
]);

const EVENT_TYPE: Partial<Record<OrderShipment["status"], string>> = {
	fulfilled: "shipped",
	awaiting_approval: "processing",
	canceled: "canceled",
};

const ADJUSTMENT_TYPE: Partial<Record<OrderShipment["status"], string>> = {
	returned: "return",
	refunded: "refund",
	refunded_and_returned: "return",
	replaced: "exchange",
};

function lineStatus(total: number, fulfilled: number): UcpOrderLineStatus {
	if (total === 0) return "removed";
	if (fulfilled === total) return "fulfilled";
	if (fulfilled > 0) return "partial";
	return "processing";
}

export function serializeOrder(order: Order, options: SerializeOrderOptions): UcpOrder {
	const canceled = order.status === "canceled";
	const removed = new Map<string, number>();
	for (const shipment of order.shipments) {
		if (!REMOVING.has(shipment.status)) continue;
		for (const l of shipment.lines) removed.set(l.lineId, (removed.get(l.lineId) ?? 0) + l.quantity);
	}

	const lineItems: UcpOrderLineItem[] = order.lineItems.map((line) => {
		const total = canceled ? 0 : Math.max(0, line.quantity - (removed.get(line.id) ?? 0));
		const fulfilled = Math.min(line.quantityFulfilled, total);
		// Item, price and line totals as on the checkout the order came from.
		const { item, totals } = serializeLineItem(line);
		return {
			id: line.id,
			item,
			quantity: { original: line.quantity, total, fulfilled },
			totals,
			status: lineStatus(total, fulfilled),
		};
	});

	const active = lineItems.flatMap((l) =>
		l.quantity.total > 0 ? [{ id: l.id, quantity: l.quantity.total }] : [],
	);
	const expectations: UcpExpectation[] =
		order.shippingAddress && active.length > 0
			? [
					{
						id: `${order.id}:shipping`,
						line_items: active,
						method_type: "shipping",
						destination: toPostalAddress(order.shippingAddress),
						...(order.fulfillmentTitle && { description: order.fulfillmentTitle }),
					},
				]
			: [];

	const events: UcpFulfillmentEvent[] = [];
	const adjustments: UcpAdjustment[] = [];
	for (const shipment of order.shipments) {
		const lines = shipment.lines.map((l) => ({ id: l.lineId, quantity: l.quantity }));
		const eventType = EVENT_TYPE[shipment.status];
		if (eventType && lines.length > 0) {
			events.push({
				id: shipment.id,
				occurred_at: shipment.createdAt,
				type: eventType,
				line_items: lines,
				...(shipment.trackingNumber && { tracking_number: shipment.trackingNumber }),
			});
		}
		const adjustmentType = ADJUSTMENT_TYPE[shipment.status];
		if (adjustmentType && lines.length > 0) {
			adjustments.push({
				id: shipment.id,
				type: adjustmentType,
				occurred_at: shipment.createdAt,
				status: "completed",
				line_items: lines.map((l) => ({ id: l.id, quantity: -l.quantity })),
			});
		}
	}
	if (order.refundedAmount > 0) {
		adjustments.push({
			id: `${order.id}:refunded`,
			type: "refund",
			occurred_at: order.updatedAt,
			status: "completed",
			totals: [{ type: "total", amount: -order.refundedAmount }],
			description: "Total refunded to the buyer so far",
		});
	}
	if (canceled) {
		adjustments.push({
			id: `${order.id}:canceled`,
			type: "cancellation",
			occurred_at: order.updatedAt,
			status: "completed",
		});
	}

	return {
		ucp: { version: options.version, status: "success", capabilities: options.capabilities },
		id: order.id,
		label: `#${order.number}`,
		// Every order placed through a checkout has one; draft orders do not.
		checkout_id: order.checkoutId ?? "",
		permalink_url: order.permalinkUrl,
		line_items: lineItems,
		fulfillment: {
			...(expectations.length > 0 && { expectations }),
			...(events.length > 0 && { events }),
		},
		...(adjustments.length > 0 && { adjustments }),
		currency: order.currency,
		totals: serializeTotals(order.totals),
	};
}
