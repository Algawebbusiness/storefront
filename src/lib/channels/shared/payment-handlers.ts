/**
 * Payment handler registry (Phase C6).
 *
 * UCP `payment_handlers` is keyed by handler ID (`com.stripe.shared_payment_token`,
 * `com.stripe.link_agent_wallet`, …) and maps to a list of `UcpPaymentHandler`
 * entries. Before C6 the profile builder hard-coded the Stripe SPT entry; now
 * each handler self-registers via this registry and the builder composes the
 * payment_handlers section by iterating registered definitions.
 *
 * Design:
 *   - **Registration via side effect.** Handlers live in
 *     `src/lib/channels/handlers/<id>.ts` and call `registerPaymentHandler`
 *     at module load. The profile builder imports the barrel
 *     `protocols/handlers` for the side effect.
 *   - **build() returns null when unconfigured.** A handler whose env vars
 *     aren't set drops out of the profile entirely instead of advertising
 *     a half-broken capability.
 *   - **Idempotent registration.** Re-importing the handler module (HMR,
 *     test rewinds) is fine — the registry replaces an existing entry with
 *     the same `id`. Tests can also call `_resetPaymentHandlerRegistry`.
 */

import type { CommerceCaller } from "@/lib/commerce/identity/caller";
import type { ChargeResult } from "@/lib/commerce/services/checkout-completion";
import type { UcpPaymentHandler } from "../ucp/types";

/** What a handler needs to charge a checkout with a platform credential. */
export interface ChargeInput {
	checkoutId: string;
	/** Checkout total as Saleor's decimal, pinned by the completion core (SEC-06). */
	amount: number;
	credential: { type: string; token: string };
}

export interface PaymentHandlerDefinition {
	/** UCP handler ID, e.g. `com.stripe.shared_payment_token`. */
	id: string;
	/**
	 * Builder function. Reads env at call time so .env reloads / per-tenant
	 * deploys produce correct output. Return `null` when the handler is not
	 * configured (e.g. STRIPE_PUBLISHABLE_KEY missing) — the profile then
	 * omits the entry entirely rather than advertising an unusable handler.
	 */
	build: () => UcpPaymentHandler[] | null;
	/**
	 * Charge with a credential issued for this handler. Absent: the handler is
	 * advertised for discovery only and cannot complete a checkout, so
	 * checkout responses do not list it.
	 */
	charge?: (input: ChargeInput) => Promise<ChargeResult>;
	/** Restrict use to some callers (the conformance mock handler). */
	allows?: (caller: CommerceCaller) => boolean;
}

/**
 * Version of the Stripe handler declarations (`ucp.payment_handlers[].version`):
 * the handler spec they follow, independent of the UCP release a profile or
 * response speaks.
 */
export const STRIPE_HANDLER_VERSION = "2026-04-08";

const handlers = new Map<string, PaymentHandlerDefinition>();

/**
 * Register or replace a handler. The registry is keyed by `id`, so the same
 * handler module re-importing itself (HMR, test rewinds) doesn't duplicate.
 */
export function registerPaymentHandler(definition: PaymentHandlerDefinition): void {
	handlers.set(definition.id, definition);
}

/**
 * Every configured handler, chargeable or discovery-only (`build()` not
 * null or empty), keyed by handler ID.
 */
export function buildPaymentHandlersForProfile(): Record<string, UcpPaymentHandler[]> {
	const out: Record<string, UcpPaymentHandler[]> = {};
	for (const def of handlers.values()) {
		const entries = def.build();
		if (entries && entries.length > 0) out[def.id] = entries;
	}
	return out;
}

/** `payment_handlers` for UCP profiles and checkout responses: only handlers that can charge. */
export function buildChargeablePaymentHandlers(): Record<string, UcpPaymentHandler[]> {
	const out: Record<string, UcpPaymentHandler[]> = {};
	for (const def of handlers.values()) {
		if (!def.charge) continue;
		const entries = def.build();
		if (entries && entries.length > 0) out[def.id] = entries;
	}
	return out;
}

export interface ResolvedPaymentHandler {
	/** Registry name (reverse-domain), e.g. `com.stripe.shared_payment_token`. */
	name: string;
	entry: UcpPaymentHandler;
	charge: (input: ChargeInput) => Promise<ChargeResult>;
}

/**
 * The chargeable handler whose configured entry has `id` (an instrument's
 * `handler_id`), if `caller` may use it.
 */
export function resolvePaymentHandler(id: string, caller: CommerceCaller): ResolvedPaymentHandler | null {
	for (const def of handlers.values()) {
		if (!def.charge) continue;
		if (def.allows && !def.allows(caller)) continue;
		const entry = def.build()?.find((e) => e.id === id);
		if (entry) return { name: def.id, entry, charge: def.charge };
	}
	return null;
}

/** List the registered handler IDs in deterministic insertion order. */
export function listRegisteredPaymentHandlers(): string[] {
	return Array.from(handlers.keys());
}

/** Test helper — wipe the registry so a new set of handlers can register. */
export function _resetPaymentHandlerRegistry(): void {
	handlers.clear();
}
