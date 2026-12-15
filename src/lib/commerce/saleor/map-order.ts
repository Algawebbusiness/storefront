/**
 * Saleor order → canonical {@link Order}. Pure; amounts leave as minor units.
 */
import { type Address, buildTotals } from "@/lib/commerce/model/checkout";
import { decimalToMinor, normalizeCurrency } from "@/lib/commerce/model/money";
import type { Order, OrderLineItem, OrderShipment, ShipmentStatus } from "@/lib/commerce/model/order";
import type { SaleorFulfillment, SaleorOrder, SaleorOrderAddress, SaleorOrderLine } from "./order.queries";

export interface MapOrderOptions {
	/** Storefront origin without trailing slash. */
	storefrontUrl: string;
}

function mapOrderAddress(addr: SaleorOrderAddress): Address {
	return {
		...(addr.firstName && { firstName: addr.firstName }),
		...(addr.lastName && { lastName: addr.lastName }),
		line1: addr.streetAddress1,
		...(addr.streetAddress2 && { line2: addr.streetAddress2 }),
		city: addr.city,
		postalCode: addr.postalCode,
		country: addr.country.code,
		...(addr.phone && { phone: addr.phone }),
	};
}

function mapOrderLine(line: SaleorOrderLine): OrderLineItem {
	const lineTotal = decimalToMinor(line.totalPrice.gross).amount;
	return {
		id: line.id,
		// Saleor keeps the variant id on the line even after the variant is
		// deleted; the product id is not on the line (empty, never invented).
		variantId: line.productVariantId ?? "",
		productId: "",
		sku: line.productSku ?? null,
		title: line.productName,
		...(line.variantName && { variantTitle: line.variantName }),
		...(line.thumbnail && { imageUrl: line.thumbnail.url }),
		quantity: line.quantity,
		quantityFulfilled: Math.min(Math.max(line.quantityFulfilled ?? 0, 0), line.quantity),
		unitPrice: decimalToMinor(line.unitPrice.gross),
		totals: buildTotals({ subtotal: lineTotal, total: lineTotal }),
	};
}

const SHIPMENT_STATUS: Record<string, ShipmentStatus> = {
	FULFILLED: "fulfilled",
	WAITING_FOR_APPROVAL: "awaiting_approval",
	CANCELED: "canceled",
	RETURNED: "returned",
	REFUNDED: "refunded",
	REFUNDED_AND_RETURNED: "refunded_and_returned",
	REPLACED: "replaced",
};

function mapShipment(f: SaleorFulfillment): OrderShipment | null {
	const status = SHIPMENT_STATUS[f.status];
	if (!status) return null;
	const lines = (f.lines ?? []).flatMap((l) =>
		l.orderLine && l.quantity > 0 ? [{ lineId: l.orderLine.id, quantity: l.quantity }] : [],
	);
	return {
		id: f.id,
		status,
		createdAt: f.created,
		...(f.trackingNumber && { trackingNumber: f.trackingNumber }),
		lines,
	};
}

/** Saleor order → canonical order. */
export function mapSaleorOrder(order: SaleorOrder, opts: MapOrderOptions): Order {
	const discounts = order.discounts.map((d) => ({ label: d.name, amount: decimalToMinor(d.amount).amount }));
	const discountTotal = discounts.reduce((sum, d) => sum + d.amount, 0);
	return {
		id: order.id,
		number: order.number,
		status: order.status.toLowerCase(),
		statusDisplay: order.statusDisplay,
		createdAt: order.created,
		updatedAt: order.updatedAt ?? order.created,
		...(order.checkoutId && { checkoutId: order.checkoutId }),
		buyerEmail: order.userEmail,
		isPaid: order.isPaid,
		currency: normalizeCurrency(order.total.gross.currency),
		lineItems: order.lines.map(mapOrderLine),
		totals: buildTotals({
			subtotal: decimalToMinor(order.subtotal.gross).amount,
			discount: discountTotal,
			fulfillment: order.deliveryMethod ? decimalToMinor(order.shippingPrice.gross).amount : undefined,
			tax: decimalToMinor(order.total.tax).amount,
			total: decimalToMinor(order.total.gross).amount,
		}),
		...(order.shippingAddress && { shippingAddress: mapOrderAddress(order.shippingAddress) }),
		...(order.billingAddress && { billingAddress: mapOrderAddress(order.billingAddress) }),
		...(order.deliveryMethod && { fulfillmentTitle: order.deliveryMethod.name }),
		discounts,
		shipments: (order.fulfillments ?? []).flatMap((f) => mapShipment(f) ?? []),
		refundedAmount: order.totalRefunded ? decimalToMinor(order.totalRefunded).amount : 0,
		permalinkUrl: `${opts.storefrontUrl}/orders/${encodeURIComponent(order.number)}`,
	};
}
