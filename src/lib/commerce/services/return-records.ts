/**
 * Order return / refund domain types and helpers (Phase C1).
 *
 * `POST /api/ucp/rest/orders/:id/return` accepts an agent-initiated refund
 * request. C1 only persists the intent and validates eligibility; the actual
 * Saleor `OrderRefund` / `FulfillmentReturnProducts` mutations are wired up
 * in C2. This split keeps each step shippable on its own.
 *
 * Storage (QUAL-03):
 *   - Records live in the durable KvStore (`@/lib/store`: Supabase / Upstash,
 *     in-memory only in dev/tests), so the ORDER_REFUNDED webhook and the
 *     polling endpoint find a return created on another instance or before a
 *     restart. Keys: `returns:rec:<id>` (JSON) and `returns:order:<orderId>`
 *     (JSON array of ids; appended under the route's per-order lock).
 *   - Payload `agent-order-returns` collection when `PAYLOAD_API_URL` is set
 *     (audit, merchant UI) — write-only from here.
 *
 * Refund reasons and refund-method strings come from the UCP 2026-04-08
 * returns spec; we keep them as closed unions so a typo at a call site is
 * a TypeScript error rather than a runtime fallback.
 */

import type { SaleorOrder } from "@/lib/commerce/saleor/order.queries";
import { _resetStore, getStore } from "@/lib/store";

/** Reason the customer / agent gives for initiating the return. */
export type ReturnReason = "defective" | "not_as_described" | "changed_mind" | "wrong_item";

/** Where the refunded value lands. */
export type RefundMethod = "original_payment" | "store_credit";

/** Lifecycle of one return record. C1 only emits `pending`. */
export type ReturnStatus = "pending" | "approved" | "rejected" | "refunded";

/** One line being returned (partial) — empty array means "full order". */
export interface ReturnLineRequest {
	line_id: string;
	quantity: number;
}

/** Body shape accepted by `POST /orders/:id/return`. */
export interface CreateReturnInput {
	order_id: string;
	agent_id: string;
	/** OAuth user-id from the bearer JWT (`auth.userContext.userId`). */
	user_id: string;
	reason: ReturnReason;
	note?: string;
	lines?: ReturnLineRequest[];
	refund_method: RefundMethod;
	/** Optional agent webhook for status push (C3). */
	webhook_url?: string;
}

/** What the REST endpoint returns to the agent. */
export interface CreateReturnResult {
	return_id: string;
	status: ReturnStatus;
	estimated_refund_cents: number;
	currency: string;
	/** ISO timestamp, present when the refund window can be predicted. */
	expected_refund_at?: string;
}

/** Full return record (in-memory + Payload row). */
export interface OrderReturn {
	id: string;
	order_id: string;
	agent_id: string;
	user_id: string;
	reason: ReturnReason;
	note?: string;
	lines: ReturnLineRequest[];
	refund_method: RefundMethod;
	status: ReturnStatus;
	estimated_refund_cents: number;
	currency: string;
	webhook_url?: string;
	created_at: string;
	updated_at: string;
}

/**
 * Why a return wasn't created. The route translates these to client-facing
 * error codes (400 / 409 / 410); keeping them as a discriminated union here
 * means new reasons are caught at every call site.
 */
export type ReturnEligibility =
	| { ok: true }
	| { ok: false; code: "already_returned"; message: string }
	| { ok: false; code: "window_expired"; message: string }
	| { ok: false; code: "not_paid"; message: string }
	| { ok: false; code: "unknown_line"; message: string }
	| { ok: false; code: "invalid_quantity"; message: string };

/** Records outlive the return window + refund settlement comfortably. */
const RETURN_TTL_S = 400 * 24 * 60 * 60;
const recordKey = (id: string) => `returns:rec:${id}`;
const orderIndexKey = (orderId: string) => `returns:order:${orderId}`;

async function readRecord(id: string): Promise<OrderReturn | undefined> {
	const raw = await getStore().get(recordKey(id));
	if (!raw) return undefined;
	try {
		return JSON.parse(raw) as OrderReturn;
	} catch {
		return undefined;
	}
}

async function writeRecord(record: OrderReturn): Promise<void> {
	await getStore().set(recordKey(record.id), JSON.stringify(record), RETURN_TTL_S);
}

async function readOrderIndex(orderId: string): Promise<string[]> {
	const raw = await getStore().get(orderIndexKey(orderId));
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw) as unknown;
		return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
	} catch {
		return [];
	}
}

/** Default cutoff in days. Override via `RETURN_WINDOW_DAYS` env var. */
const DEFAULT_RETURN_WINDOW_DAYS = 30;

function getReturnWindowDays(): number {
	const raw = process.env.RETURN_WINDOW_DAYS;
	if (!raw) return DEFAULT_RETURN_WINDOW_DAYS;
	const n = Number(raw);
	return Number.isFinite(n) && n > 0 ? n : DEFAULT_RETURN_WINDOW_DAYS;
}

/**
 * Check whether `order` is eligible for a return given the requested lines.
 *
 * Three guardrails:
 *   1. Order must be paid (Saleor `isPaid`).
 *   2. Order created date must be within the `RETURN_WINDOW_DAYS` window.
 *   3. Every requested `line_id` must exist on the order, and the units
 *      requested per line (summed, so a repeated line_id can't sneak past)
 *      must not exceed the units ordered (SEC-07).
 *
 * "Already returned" detection isn't possible without the C2 Saleor status
 * field; we instead check our local store for an existing terminal return.
 */
export function checkReturnEligibility(
	order: SaleorOrder,
	requestedLines: ReturnLineRequest[] | undefined,
	existingReturns: OrderReturn[],
): ReturnEligibility {
	if (!order.isPaid) {
		return {
			ok: false,
			code: "not_paid",
			message: "Order has not been paid, nothing to refund",
		};
	}

	const ageMs = Date.now() - new Date(order.created).getTime();
	const windowMs = getReturnWindowDays() * 24 * 60 * 60 * 1000;
	if (ageMs > windowMs) {
		return {
			ok: false,
			code: "window_expired",
			message: `Return window of ${getReturnWindowDays()} days has expired`,
		};
	}

	if (existingReturns.some((r) => r.status === "refunded" || r.status === "approved")) {
		return {
			ok: false,
			code: "already_returned",
			message: "Order already has an approved or refunded return",
		};
	}

	if (requestedLines && requestedLines.length > 0) {
		const orderedQty = new Map(order.lines.map((l) => [l.id, l.quantity]));
		const requestedQty = new Map<string, number>();
		for (const reqLine of requestedLines) {
			if (!orderedQty.has(reqLine.line_id)) {
				return {
					ok: false,
					code: "unknown_line",
					message: `Line ${reqLine.line_id} is not on order ${order.id}`,
				};
			}
			requestedQty.set(reqLine.line_id, (requestedQty.get(reqLine.line_id) ?? 0) + reqLine.quantity);
		}
		for (const [lineId, qty] of requestedQty) {
			const ordered = orderedQty.get(lineId) ?? 0;
			if (qty > ordered) {
				return {
					ok: false,
					code: "invalid_quantity",
					message: `Line ${lineId}: ${qty} requested but only ${ordered} ordered`,
				};
			}
		}
	}

	return { ok: true };
}

/**
 * Compute the estimated refund amount for the requested lines.
 *
 * Empty `lines` ⇒ full-order refund: sum the gross totals (the customer
 * doesn't pay tax separately in Saleor `total.gross`, so this is the same
 * number Stripe charged).
 *
 * Partial refund: sum `unitPrice.gross × quantity` for the requested lines.
 * The shipping cost is intentionally NOT included — partial returns rarely
 * refund shipping, and merchants override per-tenant in Phase E.
 */
export function estimateRefundCents(
	order: SaleorOrder,
	requestedLines: ReturnLineRequest[] | undefined,
): { amount_cents: number; currency: string } {
	const currency = order.total.gross.currency;

	if (!requestedLines || requestedLines.length === 0) {
		return {
			amount_cents: Math.round(order.total.gross.amount * 100),
			currency,
		};
	}

	const lineById = new Map(order.lines.map((l) => [l.id, l]));
	let total = 0;
	for (const reqLine of requestedLines) {
		const line = lineById.get(reqLine.line_id);
		if (!line) continue; // checkReturnEligibility already rejected this
		const unit = line.unitPrice.gross.amount;
		total += Math.round(unit * 100 * reqLine.quantity);
	}
	return { amount_cents: total, currency };
}

/**
 * Update a record's status. Returns the updated record or `undefined` if no
 * record with the given id exists. Used by the return route (refund accepted
 * → `approved`) and the webhook handler (ORDER_REFUNDED → `refunded`).
 */
export async function updateReturnStatus(id: string, status: ReturnStatus): Promise<OrderReturn | undefined> {
	const existing = await readRecord(id);
	if (!existing) return undefined;
	const updated: OrderReturn = {
		...existing,
		status,
		updated_at: new Date().toISOString(),
	};
	await writeRecord(updated);
	return updated;
}

/**
 * Find the return an `ORDER_REFUNDED` event settles: one whose refund is not
 * settled yet ("pending" in the broad sense).
 *
 * QUAL-03: a full-order return is moved to `approved` as soon as Saleor
 * accepts the refund, so `approved` (refund in flight — the one we
 * triggered) wins; otherwise the newest `pending` one (a partial return the
 * merchant refunded manually). Settled (`refunded`) and `rejected` records
 * are never back-filled.
 */
export async function findPendingReturnForOrder(orderId: string): Promise<OrderReturn | undefined> {
	const open = (await listReturnsForOrder(orderId))
		.filter((r) => r.status === "approved" || r.status === "pending")
		.sort((a, b) => {
			if (a.status !== b.status) return a.status === "approved" ? -1 : 1;
			return a.created_at < b.created_at ? 1 : -1;
		});
	return open[0];
}

/** Create a return record and persist it. C1 just stores `pending`. */
export async function createReturnRecord(input: CreateReturnInput, order: SaleorOrder): Promise<OrderReturn> {
	const id = generateReturnId();
	const now = new Date().toISOString();
	const estimate = estimateRefundCents(order, input.lines);
	const record: OrderReturn = {
		id,
		order_id: input.order_id,
		agent_id: input.agent_id,
		user_id: input.user_id,
		reason: input.reason,
		...(input.note ? { note: input.note } : {}),
		lines: input.lines ?? [],
		refund_method: input.refund_method,
		status: "pending",
		estimated_refund_cents: estimate.amount_cents,
		currency: estimate.currency,
		...(input.webhook_url ? { webhook_url: input.webhook_url } : {}),
		created_at: now,
		updated_at: now,
	};

	await writeRecord(record);
	// Callers hold the per-order `order-return:<id>` lock, so this
	// read-modify-write of the order index does not race.
	const ids = await readOrderIndex(input.order_id);
	ids.push(id);
	await getStore().set(orderIndexKey(input.order_id), JSON.stringify(ids), RETURN_TTL_S);
	await persistToPayload(record).catch(() => undefined);
	return record;
}

/** Look up one return. Used by the polling endpoint and the webhook. */
export async function getReturnRecord(id: string): Promise<OrderReturn | undefined> {
	return readRecord(id);
}

/** All returns recorded for an order — used by eligibility and the webhook. */
export async function listReturnsForOrder(orderId: string): Promise<OrderReturn[]> {
	const ids = await readOrderIndex(orderId);
	const records = await Promise.all(ids.map((id) => readRecord(id)));
	return records.filter((r): r is OrderReturn => r !== undefined && r.order_id === orderId);
}

/**
 * Test helper. Returns now live in the shared KvStore, so this resets the
 * (in-memory, test) store as a whole.
 */
export function _resetReturnsStore(): void {
	_resetStore();
}

// ─────────────────────────────────────────────────────────────────────────────
// Internals
// ─────────────────────────────────────────────────────────────────────────────

function generateReturnId(): string {
	const bytes = new Uint8Array(16);
	globalThis.crypto.getRandomValues(bytes);
	const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
	return `ret_${hex}`;
}

async function persistToPayload(record: OrderReturn): Promise<void> {
	if (!process.env.PAYLOAD_API_URL) return;
	try {
		await fetch(`${process.env.PAYLOAD_API_URL}/agent-order-returns`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(process.env.PAYLOAD_API_KEY
					? { Authorization: `users API-Key ${process.env.PAYLOAD_API_KEY}` }
					: {}),
			},
			body: JSON.stringify(record),
		});
	} catch (err) {
		console.warn(
			`[returns] Payload write failed (kept in the KV store): ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}
