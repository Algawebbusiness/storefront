/**
 * Raw GraphQL query strings for order operations in the ACP/UCP protocol layer.
 *
 * Uses the saleorQuery pattern (raw strings, no codegen) to keep
 * the protocol layer independent from the main storefront.
 */

/** Fetch an order by ID */
export const ORDER_BY_ID_QUERY = `
  query ProtocolOrderById($id: ID!) {
    order(id: $id) {
      id
      number
      status
      created
      updatedAt
      checkoutId
      userEmail
      isPaid
      channel {
        slug
      }
      total {
        gross {
          amount
          currency
        }
        tax {
          amount
          currency
        }
      }
      subtotal {
        gross {
          amount
          currency
        }
      }
      shippingPrice {
        gross {
          amount
          currency
        }
      }
      shippingAddress {
        firstName
        lastName
        streetAddress1
        streetAddress2
        city
        postalCode
        country {
          code
        }
        phone
      }
      billingAddress {
        firstName
        lastName
        streetAddress1
        streetAddress2
        city
        postalCode
        country {
          code
        }
        phone
      }
      lines {
        id
        productName
        variantName
        productVariantId
        productSku
        quantity
        quantityFulfilled
        unitPrice {
          gross {
            amount
            currency
          }
        }
        totalPrice {
          gross {
            amount
            currency
          }
        }
        thumbnail {
          url
          alt
        }
      }
      deliveryMethod {
        ... on ShippingMethod {
          name
        }
      }
      discounts {
        name
        amount {
          amount
          currency
        }
      }
      fulfillments {
        id
        status
        trackingNumber
        created
        lines {
          quantity
          orderLine {
            id
          }
        }
      }
      totalRefunded {
        amount
        currency
      }
      statusDisplay
    }
  }
`;

// -------------------------------------------------------------------
// Saleor response type interfaces (for use with saleorQuery generic)
// -------------------------------------------------------------------

export interface SaleorOrderAddress {
	firstName: string;
	lastName: string;
	streetAddress1: string;
	streetAddress2: string;
	city: string;
	postalCode: string;
	country: { code: string };
	phone: string;
}

export interface SaleorOrderLine {
	id: string;
	productName: string;
	variantName: string;
	/** Optional in fixtures written before the UCP order capability (M6). */
	productVariantId?: string | null;
	productSku?: string | null;
	quantity: number;
	quantityFulfilled?: number;
	unitPrice: { gross: { amount: number; currency: string } };
	totalPrice: { gross: { amount: number; currency: string } };
	thumbnail: { url: string; alt: string | null } | null;
}

/** A line of a fulfillment or granted refund: which order line, how many units. */
export interface SaleorOrderLineRef {
	quantity: number;
	orderLine: { id: string } | null;
}

export interface SaleorFulfillment {
	id: string;
	/** `FULFILLED`, `WAITING_FOR_APPROVAL`, `CANCELED`, `RETURNED`, `REFUNDED`, … */
	status: string;
	trackingNumber: string;
	created: string;
	lines: SaleorOrderLineRef[] | null;
}

export interface SaleorOrderDiscount {
	name: string | null;
	amount: { amount: number; currency: string };
}

export interface SaleorOrder {
	id: string;
	number: string;
	status: string;
	created: string;
	/** Optional in fixtures written before the UCP order capability (M6). */
	updatedAt?: string;
	/** The checkout the order was placed from (Saleor global ID), when there was one. */
	checkoutId?: string | null;
	userEmail: string | null;
	isPaid: boolean;
	channel: { slug: string };
	total: {
		gross: { amount: number; currency: string };
		tax: { amount: number; currency: string };
	};
	subtotal: { gross: { amount: number; currency: string } };
	shippingPrice: { gross: { amount: number; currency: string } };
	shippingAddress: SaleorOrderAddress | null;
	billingAddress: SaleorOrderAddress | null;
	lines: SaleorOrderLine[];
	deliveryMethod: { name: string } | null;
	discounts: SaleorOrderDiscount[];
	/** Public fields only: this query runs without a staff token (`grantedRefunds` needs MANAGE_ORDERS). */
	fulfillments?: SaleorFulfillment[];
	totalRefunded?: { amount: number; currency: string };
	statusDisplay: string;
}

export interface OrderByIdData {
	order: SaleorOrder | null;
}
