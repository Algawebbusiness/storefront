/**
 * Saleor order → canonical {@link Order}. Pure; amounts leave as minor units.
 */
import { type Address, buildTotals, type LineItem } from "@/lib/commerce/model/checkout";
import { decimalToMinor, normalizeCurrency } from "@/lib/commerce/model/money";
import type { Order } from "@/lib/commerce/model/order";
import type { SaleorOrder, SaleorOrderAddress, SaleorOrderLine } from "./order.queries";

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

function mapOrderLine(line: SaleorOrderLine): LineItem {
	const lineTotal = decimalToMinor(line.totalPrice.gross).amount;
	return {
		id: line.id,
		// Order lines in our query do not carry variant/product ids; adapters that
		// need them re-fetch. Empty strings keep the shape total without inventing ids.
		variantId: "",
		productId: "",
		sku: null,
		title: line.productName,
		...(line.variantName && { variantTitle: line.variantName }),
		...(line.thumbnail && { imageUrl: line.thumbnail.url }),
		quantity: line.quantity,
		unitPrice: decimalToMinor(line.unitPrice.gross),
		totals: buildTotals({ subtotal: lineTotal, total: lineTotal }),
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
		permalinkUrl: `${opts.storefrontUrl}/orders/${encodeURIComponent(order.number)}`,
	};
}
