/**
 * UCP REST — Initiate an order return (Phase C1).
 *
 * POST /api/ucp/rest/orders/:id/return
 *
 * Body: {
 *   reason: "defective" | "not_as_described" | "changed_mind" | "wrong_item",
 *   note?: string,
 *   lines?: { line_id: string, quantity: number }[],   // empty = full order
 *   refund_method: "original_payment" | "store_credit",
 *   webhook_url?: string,
 * }
 *
 * Access:
 *   - The agent must hold `order.return` scope.
 *   - The request must carry an OAuth user-scoped token (only customers can
 *     return their own orders). Agent-only bearer tokens get 403.
 *
 * Saleor mutations (OrderRefund / FulfillmentReturnProducts) wire up in C2;
 * C1 persists the return intent and returns `status: "pending"` with the
 * estimated refund amount.
 */

import { ORDER_BY_ID_QUERY, type OrderByIdData } from "@/lib/commerce/saleor/order.queries";
import { acquireLock, releaseLock } from "@/lib/commerce/identity/idempotency";
import { ownsOrder } from "@/lib/commerce/identity/ownership";
import { signedJsonResponse } from "@/lib/protocols/shared/response";
import { validateOutboundWebhookUrl } from "@/lib/commerce/identity/url-guard";
import {
	checkReturnEligibility,
	createReturnRecord,
	listReturnsForOrder,
	updateReturnStatus,
	type CreateReturnInput,
	type RefundMethod,
	type ReturnLineRequest,
	type ReturnReason,
} from "@/lib/protocols/shared/return-mapper";
import { fetchSaleorRefundState, triggerSaleorRefund } from "@/lib/commerce/saleor/return.queries";
import { withUcpRoute } from "@/lib/protocols/shared/route-handler";
import { buildUcpMeta } from "@/lib/protocols/ucp/capabilities";
import { getStore } from "@/lib/store";
import { saleorQuery } from "@/lib/commerce/saleor/client";

/**
 * Durable "this order has been (or may have been) refunded" marker (SEC-07).
 * Claimed with an atomic setnx before Saleor's orderRefund runs and kept
 * after a successful or uncertain refund, so a repeat request is refused on
 * any instance and after restarts — the returns list itself is still an
 * in-memory cache. Outlives any sane return window.
 */
const REFUND_MARKER_TTL_S = 400 * 24 * 60 * 60;
function refundMarkerKey(orderId: string): string {
	return `order-refund:${orderId}`;
}

interface ReturnRouteBody {
	reason?: string;
	note?: string;
	lines?: Array<{ line_id?: string; quantity?: number }>;
	refund_method?: string;
	webhook_url?: string;
}

interface OrderParams {
	id: string;
}

const ALLOWED_REASONS: ReadonlySet<ReturnReason> = new Set([
	"defective",
	"not_as_described",
	"changed_mind",
	"wrong_item",
]);

const ALLOWED_REFUND_METHODS: ReadonlySet<RefundMethod> = new Set(["original_payment", "store_credit"]);

export const POST = withUcpRoute<OrderParams>(
	{
		action: "order.return",
		scope: "order.return",
		resourceId: (p) => p.id,
	},
	async (_request, auth, { id }) => {
		// Returns are customer actions surfaced through an agent. Without an
		// OAuth-bound customer we won't know whose order this is; refuse early.
		if (!auth.userContext) {
			return signedJsonResponse(
				{
					error: {
						code: "oauth_required",
						message: "Order returns require a customer-scoped OAuth token",
					},
				},
				{ status: 403 },
			);
		}

		let body: ReturnRouteBody;
		try {
			body = JSON.parse(auth.bodyText) as ReturnRouteBody;
		} catch {
			return signedJsonResponse(
				{ error: { code: "bad_request", message: "Invalid JSON body" } },
				{ status: 400 },
			);
		}

		const reason = body.reason as ReturnReason | undefined;
		if (!reason || !ALLOWED_REASONS.has(reason)) {
			return signedJsonResponse(
				{
					error: {
						code: "bad_request",
						message: `reason must be one of: ${Array.from(ALLOWED_REASONS).join(", ")}`,
					},
				},
				{ status: 400 },
			);
		}

		const refundMethod = body.refund_method as RefundMethod | undefined;
		if (!refundMethod || !ALLOWED_REFUND_METHODS.has(refundMethod)) {
			return signedJsonResponse(
				{
					error: {
						code: "bad_request",
						message: `refund_method must be one of: ${Array.from(ALLOWED_REFUND_METHODS).join(", ")}`,
					},
				},
				{ status: 400 },
			);
		}

		const lines = normalizeRequestedLines(body.lines);
		if (lines === "invalid") {
			return signedJsonResponse(
				{
					error: {
						code: "bad_request",
						message: "lines[] entries must have a line_id and positive integer quantity",
					},
				},
				{ status: 400 },
			);
		}

		// SECURITY (SSRF): the webhook_url is fetched server-side on refund, so
		// validate before persisting it (CWE-918).
		if (body.webhook_url !== undefined) {
			const guard = validateOutboundWebhookUrl(body.webhook_url);
			if (!guard.ok) {
				return signedJsonResponse(
					{ error: { code: "bad_request", message: `webhook_url rejected: ${guard.reason}` } },
					{ status: 400 },
				);
			}
		}

		const orderResult = await saleorQuery<OrderByIdData>(ORDER_BY_ID_QUERY, { id });
		if (!orderResult.ok) {
			return signedJsonResponse(
				{ error: { code: "server_error", message: orderResult.error } },
				{ status: 500 },
			);
		}
		if (!orderResult.data.order) {
			return signedJsonResponse(
				{ error: { code: "not_found", message: `Order ${id} not found` } },
				{ status: 404 },
			);
		}

		const order = orderResult.data.order;

		// SECURITY (IDOR/BOLA, CWE-639): a full-order `original_payment` return
		// triggers a real refund below. Without this check any OAuth customer
		// could refund (and read) ANY order by ID. Require ownership; 404 to a
		// non-owner so we don't confirm the order exists.
		if (!ownsOrder(order, auth)) {
			return signedJsonResponse(
				{ error: { code: "not_found", message: `Order ${id} not found` } },
				{ status: 404 },
			);
		}

		// Saleor decodes global IDs leniently ("<id>", "<id>=", ".<id>" all load
		// the same order), so every lock, marker and index below is keyed on the
		// canonical id Saleor returned — never on the caller's spelling.
		const orderId = order.id;

		if (!(await acquireLock(`order-return:${orderId}`))) {
			return signedJsonResponse(
				{ error: { code: "conflict", message: "A return for this order is already being processed" } },
				{ status: 409 },
			);
		}

		// SECURITY (CWE-367): hold a per-order lock across eligibility + refund so
		// concurrent requests can't double-refund the same order.
		try {
			const eligibility = checkReturnEligibility(order, lines, await listReturnsForOrder(orderId));
			if (!eligibility.ok) {
				const status =
					eligibility.code === "unknown_line" || eligibility.code === "invalid_quantity" ? 400 : 409;
				return signedJsonResponse(
					{ error: { code: eligibility.code, message: eligibility.message } },
					{ status },
				);
			}

			const store = getStore();
			if ((await store.get(refundMarkerKey(orderId))) !== null) {
				return signedJsonResponse(
					{ error: { code: "already_returned", message: "A refund for this order was already initiated" } },
					{ status: 409 },
				);
			}

			const isFullOrderRefund = (!lines || lines.length === 0) && refundMethod === "original_payment";
			if (isFullOrderRefund) {
				// Atomic claim: only one request (on any instance) may refund this order.
				const claimed = await store.setnx(
					refundMarkerKey(orderId),
					JSON.stringify({ agent_id: auth.agent.id, at: new Date().toISOString() }),
					REFUND_MARKER_TTL_S,
				);
				if (!claimed) {
					return signedJsonResponse(
						{ error: { code: "already_returned", message: "A refund for this order was already initiated" } },
						{ status: 409 },
					);
				}
				// Saleor is the source of truth for refunds made elsewhere (admin,
				// an expired marker). Keep the marker: the order IS refunded.
				const state = await fetchSaleorRefundState(orderId);
				if (!state.ok && state.reason !== "unconfigured") {
					// Can't tell whether Saleor already refunded it: fail closed, and
					// give the claim back since nothing was refunded here.
					await store.del(refundMarkerKey(orderId));
					return signedJsonResponse(
						{
							error: {
								code: "refund_failed",
								message: "Could not verify the order's refund state; try again later",
							},
						},
						{ status: 502 },
					);
				}
				if (state.ok && state.refundedOrPendingMajorUnits > 0) {
					return signedJsonResponse(
						{ error: { code: "already_returned", message: "Order has already been refunded" } },
						{ status: 409 },
					);
				}
			}

			const input: CreateReturnInput = {
				order_id: orderId,
				agent_id: auth.agent.id,
				user_id: auth.userContext.userId,
				reason,
				...(body.note ? { note: body.note } : {}),
				...(lines ? { lines } : {}),
				refund_method: refundMethod,
				...(body.webhook_url ? { webhook_url: body.webhook_url } : {}),
			};

			let record = await createReturnRecord(input, order);

			// C2: for full-order returns (no specific lines + original_payment) we
			// trigger the Saleor orderRefund immediately. Partial / store-credit
			// flows stay `pending` and the merchant completes them from Saleor
			// admin until a later phase handles fulfillment-line mapping.
			if (isFullOrderRefund) {
				const refundResult = await triggerSaleorRefund({
					orderId: order.id,
					amountMajorUnits: order.total.gross.amount,
				});
				if (refundResult.ok) {
					// Saleor accepted the refund; webhook (ORDER_REFUNDED) will move
					// us to `refunded` once payment settles.
					record = (await updateReturnStatus(record.id, "approved")) ?? record;
				} else if (refundResult.reason === "unconfigured") {
					// No refund happened; keep `pending` and let the merchant finish it
					// in Saleor admin. Release the claim — nothing was refunded.
					await store.del(refundMarkerKey(orderId));
				} else {
					console.warn(`[returns] Saleor refund failed for ${record.id}: ${refundResult.reason}`);
					// A definite refusal can be retried; an uncertain outcome keeps the
					// claim so nothing refunds twice — the merchant reconciles it.
					if (!refundResult.uncertain) await store.del(refundMarkerKey(orderId));
					return signedJsonResponse(
						{
							error: {
								code: "refund_failed",
								message: refundResult.uncertain
									? "Refund outcome unknown; it will not be retried automatically. Contact the merchant."
									: `Refund could not be initiated: ${refundResult.reason}`,
							},
							return_id: record.id,
						},
						{ status: 502 },
					);
				}
			}

			const ucpMeta = await buildUcpMeta(auth.profileUrl);
			return signedJsonResponse(
				{
					ucp: ucpMeta,
					return_id: record.id,
					status: record.status,
					estimated_refund_cents: record.estimated_refund_cents,
					currency: record.currency,
				},
				{ status: 200 },
			);
		} finally {
			await releaseLock(`order-return:${id}`);
		}
	},
);

function normalizeRequestedLines(raw: ReturnRouteBody["lines"]): ReturnLineRequest[] | undefined | "invalid" {
	if (!raw) return undefined;
	if (!Array.isArray(raw)) return "invalid";
	if (raw.length === 0) return undefined;

	const out: ReturnLineRequest[] = [];
	for (const entry of raw) {
		const lineId = entry.line_id;
		const quantity = entry.quantity;
		if (!lineId || typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1) {
			return "invalid";
		}
		out.push({ line_id: lineId, quantity });
	}
	return out;
}
