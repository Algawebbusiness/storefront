/**
 * Money path of the checkout service (channel-architecture step 5; moved
 * from `protocols/shared/checkout-completion.ts`).
 *
 * One completion path for every agent surface that pays for a checkout
 * (UCP REST, ACP REST, MCP `complete_checkout`) — code review SEC-06.
 *
 * Order of operations:
 *
 *   0. owner?    — ownership-checked read (404 to others, before any lock, so
 *                  a stranger can't make the owner's checkout look busy). Its
 *                  `id` is Saleor's canonical id: Saleor decodes global IDs
 *                  leniently ("<id>=", ".<id>" load the same checkout), so every
 *                  lock, marker and approval below is keyed on that id.
 *   1. lock      — `acquireLock(checkout-complete:<canonical id>)`. Cart-mutating
 *                  routes refuse (409) while it is held, so the total checked
 *                  below is the total that gets charged.
 *   2. load      — re-read the checkout under the lock (fresh total).
 *   3. paid?     — if this checkout was already charged (our durable marker or
 *                  Saleor's charge/authorize status), skip straight to step 7:
 *                  a retry after "charged, completion failed" never pays twice.
 *   4. approval  — over the threshold → pending approval (202), no charge; the
 *                  per-session cap is checked first (a cart that can never be
 *                  paid isn't sent to the merchant), and an approval covers
 *                  exactly the amount + cart lines it was granted for.
 *   5. reserve   — `reserveSpend` atomically counts the amount against the
 *                  day/month caps BEFORE the charge (429 when it doesn't fit).
 *   6. charge    — the adapter's `charge` (Stripe today) pinned to the checked amount. A
 *                  definite refusal releases the reservation; an unknown
 *                  outcome (transport failure, charge pending at the gateway)
 *                  keeps it and blocks a second charge for
 *                  PAYMENT_UNKNOWN_TTL_S unless Saleor reports the checkout
 *                  paid in the meantime (then step 7 runs without paying).
 *   7. complete  — `checkoutComplete`. On failure the lock is released so the
 *                  agent can retry; the charge + reservation stay.
 *
 * On success the lock is kept until its TTL so a duplicate submit gets 409.
 *
 * Residual: Saleor's public API lets anyone holding the checkout ID change
 * it directly, bypassing our lock. The amount pin in step 6 still bounds the
 * charge; whether Saleor then refuses to complete an under-paid checkout
 * depends on the channel's "allow unpaid orders" setting (keep it off).
 */

import {
	consumeApproval,
	createPendingApproval,
	findApprovalForResource,
	releaseApprovalUse,
	requiresApproval,
	type ApprovalPrincipal,
	type PendingApproval,
} from "@/lib/commerce/identity/approvals";
import { isCheckoutCanceled, loadOwnedCheckout, snapshotOf, type CheckoutSnapshot } from "./checkout";
import {
	CHECKOUT_BY_ID_QUERY,
	CHECKOUT_COMPLETE_MUTATION,
	type CheckoutByIdData,
	type CheckoutCompleteData,
	type SaleorCheckout,
} from "@/lib/commerce/saleor/checkout.queries";
import { acquireLock, checkoutCompletionLockKey, releaseLock } from "@/lib/commerce/identity/idempotency";
import {
	exceedsSessionCap,
	releaseSpend,
	reserveSpend,
	type SpendReservation,
} from "@/lib/commerce/identity/limits";
import { decimalToMinor } from "@/lib/commerce/model/money";
import type { CommerceCaller } from "@/lib/commerce/identity/caller";
import { recordOrderOwner } from "@/lib/commerce/identity/order-binding";
import { getStore } from "@/lib/store";
import { saleorQuery } from "@/lib/commerce/saleor/client";
import type { SaleorOrder } from "@/lib/commerce/saleor/order.queries";
import { fetchOrder } from "./orders";
import type { CommerceResult } from "@/lib/commerce/model/error";

/** How long we remember that a checkout was charged (covers manual follow-up). */
const PAID_MARKER_TTL_S = 7 * 24 * 60 * 60;
/**
 * After a payment attempt with an unknown outcome, refuse to start another
 * charge for this long (async gateway settlements land well within it).
 */
const PAYMENT_UNKNOWN_TTL_S = 30 * 60;

/** Outcome of a charge attempt, as the payment adapter reports it. */
export interface ChargeResult {
	/** true only when the PSP/Saleor reports the amount charged or authorized. */
	ok: boolean;
	transactionId?: string;
	error?: string;
	/** true when it is unknown whether money moved (see `PaymentResult.uncertain`). */
	uncertain?: boolean;
}

/**
 * Charge `amount` (decimal, checkout currency) for `checkoutId`. The adapter
 * closes over the payment credential (e.g. a Stripe shared payment token),
 * which never enters the commerce core.
 */
export type ChargeFn = (checkoutId: string, amount: number) => Promise<ChargeResult>;

export interface CompleteCheckoutInput {
	checkoutId: string;
	auth: CommerceCaller;
	charge: ChargeFn;
	/** Called once the verified total is known (activity log). */
	onAmount?: (amountCents: number) => void;
}

export type CompleteCheckoutOutcome =
	| {
			kind: "completed";
			/** The checkout as it was completed (read under the completion lock). */
			before: CheckoutSnapshot;
			/** The checkout after completion (null when the re-read failed). */
			checkout: CheckoutSnapshot | null;
			order: { id: string; number: string; status: string } | null;
			amountCents: number;
	  }
	| { kind: "pending_approval"; approval: PendingApproval; amountCents: number }
	| {
			kind: "error";
			status: 400 | 404 | 409 | 429 | 500;
			code: "not_found" | "conflict" | "rate_limited" | "payment_failed" | "checkout_error" | "server_error";
			message: string;
			/** Present when the payment went through but completion did not. */
			transactionId?: string;
	  };

function paidMarkerKey(checkoutId: string): string {
	return `checkout-paid:${checkoutId}`;
}

function paymentUnknownKey(checkoutId: string): string {
	return `checkout-payment-unknown:${checkoutId}`;
}

/** Stable digest of what is being bought: variant × quantity, order-independent. */
async function sha256Hex(data: string): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

async function cartFingerprint(checkout: SaleorCheckout): Promise<string> {
	const items = checkout.lines.map((l) => `${l.variant.id}*${l.quantity}`).sort();
	return (await sha256Hex(items.join("|"))).slice(0, 32);
}

/** Saleor already holds the full amount (charged, or authorized for capture). */
function saleorReportsPaid(checkout: SaleorCheckout): boolean {
	return (
		checkout.chargeStatus === "FULL" ||
		checkout.chargeStatus === "OVERCHARGED" ||
		checkout.authorizeStatus === "FULL"
	);
}

export async function completeCheckout(input: CompleteCheckoutInput): Promise<CompleteCheckoutOutcome> {
	const { auth } = input;

	// Ownership first (no lock for strangers), and learn the canonical id.
	const pre = await loadOwnedCheckout(input.checkoutId, auth, "Checkout session not found");
	if (!pre.ok) return { kind: "error", status: pre.status, code: pre.code, message: pre.message };
	const id = pre.checkout.id;
	const lockKey = checkoutCompletionLockKey(id);

	if (!(await acquireLock(lockKey))) {
		return {
			kind: "error",
			status: 409,
			code: "conflict",
			message: "A completion for this checkout is already in progress",
		};
	}

	let keepLock = false;
	try {
		const owned = await loadOwnedCheckout(id, auth, "Checkout session not found");
		if (!owned.ok) return { kind: "error", status: owned.status, code: owned.code, message: owned.message };
		const checkout = owned.checkout;
		// Checked under the lock: a cancel takes the same lock for its write.
		if (isCheckoutCanceled(checkout)) {
			return { kind: "error", status: 409, code: "conflict", message: "This checkout was canceled" };
		}

		const totalCents = decimalToMinor(checkout.totalPrice.gross).amount;
		input.onAmount?.(totalCents);

		const store = getStore();
		const paidMarker = await store.get(paidMarkerKey(id));
		const paidCents = paidMarker === null ? null : Number(paidMarker);

		let transactionId: string | undefined;
		if (paidCents !== null && !saleorReportsPaid(checkout) && totalCents > paidCents) {
			// We charged this checkout before and it has grown since. Charging the
			// full total again would double-charge the part already paid.
			return {
				kind: "error",
				status: 409,
				code: "conflict",
				message: "This checkout was already paid and its total has changed since; contact the merchant",
			};
		}

		const alreadyPaid = paidCents !== null || saleorReportsPaid(checkout);
		if (!alreadyPaid) {
			if ((await store.get(paymentUnknownKey(id))) !== null) {
				return {
					kind: "error",
					status: 409,
					code: "conflict",
					message:
						"The previous payment attempt for this checkout has an unknown outcome; retry later or contact the merchant",
				};
			}
			let usedApprovalId: string | null = null;
			if (requiresApproval(totalCents)) {
				const overSession = exceedsSessionCap(auth.agent, totalCents);
				if (overSession) return { kind: "error", status: 429, code: "rate_limited", message: overSession };
				// QUAL-03: re-use the approval already requested for this
				// agent/customer/checkout instead of opening a new one per retry; an
				// approval only covers the amount the merchant actually approved.
				const principal: ApprovalPrincipal = {
					action: "checkout.complete",
					resource_id: id,
					agent_id: auth.agent.id,
					...(auth.userContext ? { user_id: auth.userContext.userId } : {}),
					fingerprint: await cartFingerprint(checkout),
				};
				const existing = await findApprovalForResource(principal);
				const sameAmount = existing !== null && existing.amount_cents === totalCents;
				if (
					existing &&
					sameAmount &&
					existing.status === "approved" &&
					(await consumeApproval(existing.id))
				) {
					usedApprovalId = existing.id;
				} else if (existing && sameAmount && existing.status === "pending") {
					return { kind: "pending_approval", approval: existing, amountCents: totalCents };
				} else {
					const approval = await createPendingApproval({
						...principal,
						amount_cents: totalCents,
						reason: `Cart total ${totalCents}¢ exceeds APPROVAL_THRESHOLD_CENTS`,
					});
					return { kind: "pending_approval", approval, amountCents: totalCents };
				}
			}

			const reserved = await reserveSpend(auth.agent, totalCents);
			if (!reserved.allowed) {
				if (usedApprovalId) await releaseApprovalUse(usedApprovalId);
				return { kind: "error", status: 429, code: "rate_limited", message: reserved.reason };
			}
			const reservation: SpendReservation | null = reserved.reservation;

			// If this throws, the outcome is unknown: the reservation stays and the
			// lock is released, so a retry re-reads Saleor's charge status first.
			const payment = await input.charge(id, checkout.totalPrice.gross.amount);
			if (!payment.ok) {
				if (payment.uncertain) {
					await store.set(paymentUnknownKey(id), payment.transactionId ?? "1", PAYMENT_UNKNOWN_TTL_S);
				} else {
					await releaseSpend(reservation);
					if (usedApprovalId) await releaseApprovalUse(usedApprovalId);
				}
				return {
					kind: "error",
					status: 400,
					code: "payment_failed",
					message: payment.error ?? "Payment processing failed",
				};
			}
			transactionId = payment.transactionId;
			await store.set(paidMarkerKey(id), String(totalCents), PAID_MARKER_TTL_S);
		}

		const completeResult = await saleorQuery<CheckoutCompleteData>(CHECKOUT_COMPLETE_MUTATION, {
			checkoutId: id,
		});
		if (!completeResult.ok) {
			return {
				kind: "error",
				status: 500,
				code: "server_error",
				message: completeResult.error,
				...(transactionId ? { transactionId } : {}),
			};
		}
		const completeData = completeResult.data.checkoutComplete;
		if (completeData.errors.length > 0) {
			return {
				kind: "error",
				status: 400,
				code: "checkout_error",
				message: completeData.errors.map((e) => e.message).join("; "),
				...(transactionId ? { transactionId } : {}),
			};
		}

		keepLock = true;
		await store.del(paidMarkerKey(id));
		await store.del(paymentUnknownKey(id));
		if (completeData.order) await recordOrderOwner(completeData.order.id, auth);

		const finalFetch = await saleorQuery<CheckoutByIdData>(CHECKOUT_BY_ID_QUERY, { id });
		return {
			kind: "completed",
			before: snapshotOf(checkout),
			checkout: finalFetch.ok && finalFetch.data.checkout ? snapshotOf(finalFetch.data.checkout) : null,
			order: completeData.order
				? { id: completeData.order.id, number: completeData.order.number, status: completeData.order.status }
				: null,
			amountCents: totalCents,
		};
	} finally {
		if (!keepLock) await releaseLock(lockKey);
	}
}

/**
 * Load the order a completion just created (for receipts: `checkoutComplete`
 * only echoes id/number/status). Ownership is established by the completion.
 */
export function fetchCompletedOrder(orderId: string): Promise<CommerceResult<SaleorOrder | null>> {
	return fetchOrder(orderId);
}
