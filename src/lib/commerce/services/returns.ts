/**
 * Returns service (docs/specs/channel-architecture.md §6 step 6).
 *
 * `requestReturn` is the whole return/refund orchestration that used to live
 * in the UCP route, in the same order:
 *
 *   load order → customer ownership (`not_found`) → per-order lock →
 *   eligibility (paid, window, per-line quantities) → durable refund marker →
 *   [full refund: atomic marker claim → Saleor refund state] → return record →
 *   [full refund: Saleor orderRefund] → release lock
 *
 * SEC-07 guards (code review 2026-12-13), all keyed on the canonical order id
 * Saleor returned (it decodes IDs leniently, so the caller's spelling is not
 * a stable key):
 *
 *   - Durable "refund initiated" marker `order-refund:<orderId>` in the
 *     KvStore (the spec calls it `return:done:<orderId>`; the key name is kept
 *     so markers written by earlier deployments still count). Claimed with an
 *     atomic setnx before Saleor's orderRefund, kept after a successful or
 *     uncertain refund, so a sequential repeat on another instance or after a
 *     restart is refused.
 *   - Saleor's own refund state (`totalRefunded` / `totalRefundPending`) is
 *     read before `orderRefund`; unreadable state fails closed.
 *   - Requested units per line, summed across repeated `line_id`s, may not
 *     exceed the ordered units (`checkReturnEligibility`).
 */
import type { CommerceCaller } from "@/lib/commerce/identity/caller";
import { acquireLock, releaseLock } from "@/lib/commerce/identity/idempotency";
import { fetchSaleorRefundState, triggerSaleorRefund } from "@/lib/commerce/saleor/return.queries";
import { getStore } from "@/lib/store";
import { getCustomerOrder } from "./orders";
import {
	checkReturnEligibility,
	createReturnRecord,
	listReturnsForOrder,
	updateReturnStatus,
	type CreateReturnInput,
	type OrderReturn,
	type RefundMethod,
	type ReturnEligibility,
	type ReturnLineRequest,
	type ReturnReason,
} from "./return-records";

/** Outlives any sane return window. */
const REFUND_MARKER_TTL_S = 400 * 24 * 60 * 60;

export function refundMarkerKey(orderId: string): string {
	return `order-refund:${orderId}`;
}

export function returnLockKey(orderId: string): string {
	return `order-return:${orderId}`;
}

export interface ReturnRequest {
	/** Order ID as the caller sent it. */
	orderId: string;
	/** Returns are customer actions: an OAuth customer context is required. */
	caller: CommerceCaller & { userContext: NonNullable<CommerceCaller["userContext"]> };
	reason: ReturnReason;
	note?: string;
	/** Empty/undefined = full order. */
	lines?: ReturnLineRequest[];
	refundMethod: RefundMethod;
	/** Already validated by the adapter (SSRF guard). */
	webhookUrl?: string;
}

/** Why a return was not created. Adapters map these to their envelopes. */
export type ReturnError =
	| { kind: "not_found"; resource: "order" }
	| { kind: "upstream"; message: string }
	/** Another return for this order holds the lock. */
	| { kind: "in_progress" }
	| { kind: "ineligible"; code: Extract<ReturnEligibility, { ok: false }>["code"]; message: string }
	| { kind: "already_returned"; message: string }
	/** Saleor's refund state could not be read; nothing was refunded. */
	| { kind: "refund_state_unknown" }
	/** Saleor refused the refund, or its outcome is unknown (`uncertain`). */
	| { kind: "refund_failed"; message: string; returnId: string };

export type ReturnResult = { ok: true; value: OrderReturn } | { ok: false; error: ReturnError };

const ALREADY_INITIATED = "A refund for this order was already initiated";

export async function requestReturn(req: ReturnRequest): Promise<ReturnResult> {
	const loaded = await getCustomerOrder(req.orderId, req.caller);
	if (!loaded.ok) {
		return loaded.error.kind === "upstream"
			? { ok: false, error: { kind: "upstream", message: loaded.error.message } }
			: { ok: false, error: { kind: "not_found", resource: "order" } };
	}

	const order = loaded.value.saleor;
	const orderId = order.id;
	const lockKey = returnLockKey(orderId);

	// CWE-367: one return per order at a time, across eligibility + refund.
	if (!(await acquireLock(lockKey))) return { ok: false, error: { kind: "in_progress" } };

	try {
		const eligibility = checkReturnEligibility(order, req.lines, await listReturnsForOrder(orderId));
		if (!eligibility.ok) {
			return {
				ok: false,
				error: { kind: "ineligible", code: eligibility.code, message: eligibility.message },
			};
		}

		const store = getStore();
		if ((await store.get(refundMarkerKey(orderId))) !== null) {
			return { ok: false, error: { kind: "already_returned", message: ALREADY_INITIATED } };
		}

		const isFullOrderRefund =
			(!req.lines || req.lines.length === 0) && req.refundMethod === "original_payment";
		if (isFullOrderRefund) {
			// Atomic claim: only one request (on any instance) may refund this order.
			const claimed = await store.setnx(
				refundMarkerKey(orderId),
				JSON.stringify({ agent_id: req.caller.agent.id, at: new Date().toISOString() }),
				REFUND_MARKER_TTL_S,
			);
			if (!claimed) return { ok: false, error: { kind: "already_returned", message: ALREADY_INITIATED } };

			// Saleor is the source of truth for refunds made elsewhere (admin, an
			// expired marker). Keep the marker: the order IS refunded.
			const state = await fetchSaleorRefundState(orderId);
			if (!state.ok && state.reason !== "unconfigured") {
				// Can't tell whether Saleor already refunded it: fail closed, and
				// give the claim back since nothing was refunded here.
				await store.del(refundMarkerKey(orderId));
				return { ok: false, error: { kind: "refund_state_unknown" } };
			}
			if (state.ok && state.refundedOrPendingMajorUnits > 0) {
				return { ok: false, error: { kind: "already_returned", message: "Order has already been refunded" } };
			}
		}

		const input: CreateReturnInput = {
			order_id: orderId,
			agent_id: req.caller.agent.id,
			user_id: req.caller.userContext.userId,
			reason: req.reason,
			...(req.note ? { note: req.note } : {}),
			...(req.lines ? { lines: req.lines } : {}),
			refund_method: req.refundMethod,
			...(req.webhookUrl ? { webhook_url: req.webhookUrl } : {}),
		};

		let record = await createReturnRecord(input, order);

		// Full-order returns (no lines + original_payment) refund in Saleor right
		// away. Partial / store-credit returns stay `pending` for the merchant.
		if (isFullOrderRefund) {
			const refundResult = await triggerSaleorRefund({
				orderId: order.id,
				amountMajorUnits: order.total.gross.amount,
			});
			if (refundResult.ok) {
				// The ORDER_REFUNDED webhook moves it to `refunded` once settled.
				record = (await updateReturnStatus(record.id, "approved")) ?? record;
			} else if (refundResult.reason === "unconfigured") {
				// No refund happened; the merchant finishes it in Saleor admin.
				await store.del(refundMarkerKey(orderId));
			} else {
				console.warn(`[returns] Saleor refund failed for ${record.id}: ${refundResult.reason}`);
				// A definite refusal can be retried; an uncertain outcome keeps the
				// claim so nothing refunds twice — the merchant reconciles it.
				if (!refundResult.uncertain) await store.del(refundMarkerKey(orderId));
				return {
					ok: false,
					error: {
						kind: "refund_failed",
						returnId: record.id,
						message: refundResult.uncertain
							? "Refund outcome unknown; it will not be retried automatically. Contact the merchant."
							: `Refund could not be initiated: ${refundResult.reason}`,
					},
				};
			}
		}

		return { ok: true, value: record };
	} finally {
		// Released under the canonical id it was taken under (the route used
		// to release the caller's spelling, leaking the lock for aliases).
		await releaseLock(lockKey);
	}
}
