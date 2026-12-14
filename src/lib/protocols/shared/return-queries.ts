/**
 * Saleor GraphQL mutations for the C2 returns flow.
 *
 * Two Saleor verbs are relevant:
 *
 *   - `orderRefund(id, amount)` — full or arbitrary-amount refund against the
 *     order's payment. Used for full-order returns and for store-credit refunds
 *     where we choose the amount ourselves.
 *
 *   - `orderFulfillmentReturnProducts` — partial return against fulfilled
 *     lines. Heavier shape: requires fulfillment-line IDs (Saleor binds the
 *     return to physical line items in a fulfillment, not order lines). Not
 *     wired in C2 — partial returns persist as `pending` and the merchant
 *     drives them through Saleor admin until a later phase tackles the
 *     fulfillment-line mapping.
 *
 * Both mutations need an admin token (SALEOR_APP_TOKEN with MANAGE_ORDERS).
 * The wrapper in `triggerSaleorRefund` performs the admin fetch and shapes
 * the response so the route handler stays simple.
 */

/**
 * Saleor `orderRefund` mutation. `amount` is the gross amount in major units
 * (Saleor decimals) — convert from cents at the call site.
 */
export const ORDER_REFUND_MUTATION = `
	mutation ProtocolOrderRefund($id: ID!, $amount: PositiveDecimal!) {
		orderRefund(id: $id, amount: $amount) {
			order {
				id
				status
			}
			errors {
				field
				message
				code
			}
		}
	}
`;

export interface SaleorOrderRefundData {
	orderRefund: {
		order: { id: string; status: string } | null;
		errors: Array<{ field: string | null; message: string; code: string }>;
	};
}

export type SaleorRefundOutcome =
	| { ok: true; orderStatus: string }
	| {
			ok: false;
			reason: string;
			/**
			 * The request may have reached Saleor (network error, 5xx, unreadable
			 * response): the refund may or may not have happened. Never retry
			 * automatically on an uncertain failure (SEC-07).
			 */
			uncertain?: boolean;
	  };

/**
 * Trigger a Saleor `orderRefund` for the given order. Returns the post-refund
 * order status on success.
 *
 * Failure modes:
 *   - `unconfigured` — SALEOR_API_URL or SALEOR_APP_TOKEN missing. Treated as
 *     a soft failure: the local return record stays `pending` and the merchant
 *     can complete it from Saleor admin.
 *   - `network` / `graphql` — fetch failed or Saleor returned errors.
 */
export async function triggerSaleorRefund(params: {
	orderId: string;
	amountMajorUnits: number;
}): Promise<SaleorRefundOutcome> {
	const apiUrl = process.env.NEXT_PUBLIC_SALEOR_API_URL;
	const appToken = process.env.SALEOR_APP_TOKEN;
	if (!apiUrl || !appToken) {
		return { ok: false, reason: "unconfigured" };
	}

	try {
		const res = await fetch(apiUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${appToken}`,
			},
			body: JSON.stringify({
				query: ORDER_REFUND_MUTATION,
				variables: { id: params.orderId, amount: params.amountMajorUnits },
			}),
		});

		if (!res.ok) {
			return {
				ok: false,
				reason: `Saleor HTTP ${res.status}`,
				...(res.status >= 500 ? { uncertain: true } : {}),
			};
		}

		const json = (await res.json()) as {
			data?: SaleorOrderRefundData;
			errors?: Array<{ message: string }>;
		};

		if (json.errors && json.errors.length > 0) {
			return { ok: false, reason: json.errors.map((e) => e.message).join("; ") };
		}

		const data = json.data?.orderRefund;
		if (!data) {
			return { ok: false, reason: "Empty orderRefund response", uncertain: true };
		}
		if (data.errors.length > 0) {
			return { ok: false, reason: data.errors.map((e) => e.message).join("; ") };
		}
		if (!data.order) {
			return { ok: false, reason: "Saleor refund returned no order", uncertain: true };
		}

		return { ok: true, orderStatus: data.order.status };
	} catch (err) {
		return {
			ok: false,
			reason: `Refund request failed: ${err instanceof Error ? err.message : String(err)}`,
			uncertain: true,
		};
	}
}

/** Amounts Saleor has already refunded (or is refunding) for an order. */
export const ORDER_REFUND_STATE_QUERY = `
	query ProtocolOrderRefundState($id: ID!) {
		order(id: $id) {
			id
			totalRefunded {
				amount
				currency
			}
			totalRefundPending {
				amount
				currency
			}
		}
	}
`;

export type SaleorRefundState =
	{ ok: true; refundedOrPendingMajorUnits: number } | { ok: false; reason: string };

/**
 * Ask Saleor how much of the order is already refunded or being refunded
 * (SEC-07). Uses the same admin credential as `triggerSaleorRefund`, so it is
 * available exactly when an automatic refund is.
 */
export async function fetchSaleorRefundState(orderId: string): Promise<SaleorRefundState> {
	const apiUrl = process.env.NEXT_PUBLIC_SALEOR_API_URL;
	const appToken = process.env.SALEOR_APP_TOKEN;
	if (!apiUrl || !appToken) return { ok: false, reason: "unconfigured" };

	try {
		const res = await fetch(apiUrl, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${appToken}` },
			body: JSON.stringify({ query: ORDER_REFUND_STATE_QUERY, variables: { id: orderId } }),
		});
		if (!res.ok) return { ok: false, reason: `Saleor HTTP ${res.status}` };
		const json = (await res.json()) as {
			data?: {
				order: { totalRefunded: { amount: number }; totalRefundPending: { amount: number } } | null;
			};
			errors?: Array<{ message: string }>;
		};
		const order = json.data?.order;
		if (json.errors?.length || !order) {
			return { ok: false, reason: json.errors?.map((e) => e.message).join("; ") ?? "Order not found" };
		}
		return {
			ok: true,
			refundedOrPendingMajorUnits: order.totalRefunded.amount + order.totalRefundPending.amount,
		};
	} catch (err) {
		return { ok: false, reason: err instanceof Error ? err.message : String(err) };
	}
}
