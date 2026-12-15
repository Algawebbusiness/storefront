/**
 * Checkout service (docs/specs/channel-architecture.md §6 step 5).
 *
 * Owns every Saleor call that reads or changes a checkout for an agent:
 * ownership-checked loads, create, buyer/address/delivery/promo updates,
 * metadata (the agent binding) and the money path (`completeCheckout`).
 * Channel adapters (UCP/ACP routes, MCP tools) parse their wire format,
 * call these functions in the order their protocol needs, and map the
 * result back to their envelopes.
 *
 * Results carry the canonical model (`Checkout`) next to the Saleor
 * snapshot it came from. Until the adapters map from the canonical model,
 * they hand the snapshot to their existing mappers through
 * `canonicalToLegacyProtocolCheckout`, which keeps the wire output
 * byte-identical.
 *
 * Saleor mutations report two kinds of failure, kept apart here because the
 * adapters treat them differently: a transport/upstream failure is
 * `{ ok: false, error: { kind: "upstream" } }`; Saleor field errors come back
 * in the successful result as `errors` (messages), next to whatever checkout
 * Saleor returned.
 */
import { saleorQuery, type SaleorTransport } from "@/lib/commerce/saleor/client";
import {
	CHECKOUT_ADD_PROMO_CODE_MUTATION,
	CHECKOUT_BILLING_ADDRESS_UPDATE_MUTATION,
	CHECKOUT_BY_ID_QUERY,
	CHECKOUT_CREATE_MUTATION,
	CHECKOUT_DELIVERY_METHOD_UPDATE_MUTATION,
	CHECKOUT_EMAIL_UPDATE_MUTATION,
	CHECKOUT_REMOVE_PROMO_CODE_MUTATION,
	CHECKOUT_SHIPPING_ADDRESS_UPDATE_MUTATION,
	UPDATE_METADATA_MUTATION,
	type CheckoutAddPromoCodeData,
	type CheckoutBillingAddressUpdateData,
	type CheckoutByIdData,
	type CheckoutCreateData,
	type CheckoutDeliveryMethodUpdateData,
	type CheckoutEmailUpdateData,
	type CheckoutRemovePromoCodeData,
	type CheckoutShippingAddressUpdateData,
	type SaleorCheckout,
	type UpdateMetadataData,
} from "@/lib/commerce/saleor/checkout.queries";
import { mapSaleorCheckout } from "@/lib/commerce/saleor/map-checkout";
import type { CommerceCaller } from "@/lib/commerce/identity/caller";
import {
	acquireLock,
	checkoutCompletionLockKey,
	isLocked,
	releaseLock,
} from "@/lib/commerce/identity/idempotency";
import { ownsCheckout } from "@/lib/commerce/identity/ownership";
import { isCheckoutPaymentHeld } from "./checkout-payment-state";
import type { Checkout } from "@/lib/commerce/model/checkout";
import type { CommerceError, CommerceResult } from "@/lib/commerce/model/error";

// ─── Snapshot: canonical view + the Saleor object it came from ──────────────

/** Storefront origin (no trailing slash) used for continue and product URLs. */
export function storefrontBaseUrl(): string {
	return storefrontUrl();
}

function storefrontUrl(): string {
	return process.env.NEXT_PUBLIC_STOREFRONT_URL || "http://localhost:3000";
}

/**
 * A checkout as a service returns it. `checkout` is the canonical model,
 * mapped on first access (adapters that still use their legacy mappers never
 * pay for it); `saleor` is the raw Saleor object.
 */
export interface CheckoutSnapshot {
	readonly checkout: Checkout;
	readonly saleor: SaleorCheckout;
}

export function snapshotOf(saleor: SaleorCheckout): CheckoutSnapshot {
	let canonical: Checkout | undefined;
	return {
		saleor,
		get checkout(): Checkout {
			canonical ??= mapSaleorCheckout(saleor, { storefrontUrl: storefrontUrl() });
			return canonical;
		},
	};
}

/**
 * @deprecated Temporary shim (channel-architecture step 5): returns the Saleor
 * snapshot behind a service result so the existing protocol mappers
 * (`mapCheckoutToProtocol`, `mapCheckoutToCart`, the MCP Apps mappers) keep
 * producing byte-identical output. Remove once the adapters map from the
 * canonical `Checkout`.
 */
export function canonicalToLegacyProtocolCheckout(snapshot: CheckoutSnapshot): SaleorCheckout {
	return snapshot.saleor;
}

// ─── Shared result shapes ────────────────────────────────────────────────────

/** Outcome of one Saleor checkout mutation that reached Saleor. */
export interface CheckoutMutation {
	/** The checkout Saleor returned (null when it returned none). */
	checkout: CheckoutSnapshot | null;
	/** Saleor field-error messages, in Saleor's order. */
	errors: string[];
	/** The same errors with Saleor's `field` and `code` (adapters that map codes). */
	fieldErrors?: SaleorFieldError[];
}

export interface SaleorFieldError {
	field: string | null;
	code: string;
	message: string;
}

/** A Saleor transport/upstream failure (the call did not produce an answer). */
export type UpstreamError = Extract<CommerceError, { kind: "upstream" }>;

/** Result of a call whose only failure mode is upstream (field errors are data). */
export type UpstreamResult<T> = { ok: true; value: T } | { ok: false; error: UpstreamError };

export type CheckoutMutationResult = UpstreamResult<CheckoutMutation>;

/** Saleor address input (`AddressInput`). */
export interface SaleorAddressInput {
	firstName?: string;
	lastName?: string;
	companyName?: string;
	streetAddress1: string;
	streetAddress2?: string;
	city: string;
	cityArea?: string;
	postalCode: string;
	country: string;
	countryArea?: string;
	phone?: string;
}

export interface MetadataItem {
	key: string;
	value: string;
}

function upstream(message: string): { ok: false; error: UpstreamError } {
	return { ok: false, error: { kind: "upstream", message } };
}

function mutation(
	checkout: SaleorCheckout | null,
	errors: Array<{ message: string; field?: string | null; code?: string }>,
): { ok: true; value: CheckoutMutation } {
	return { ok: true, value: mutationValue(checkout, errors) };
}

/** Saleor checkout + field errors → {@link CheckoutMutation} (also used by the cart service). */
export function mutationValue(
	checkout: SaleorCheckout | null,
	errors: Array<{ message: string; field?: string | null; code?: string }>,
): CheckoutMutation {
	return {
		checkout: checkout ? snapshotOf(checkout) : null,
		errors: errors.map((e) => e.message),
		fieldErrors: errors.map((e) => ({ field: e.field ?? null, code: e.code ?? "", message: e.message })),
	};
}

/** Saleor field errors joined the way every adapter reports them. */
export function joinErrors(errors: string[]): string {
	return errors.join("; ");
}

// ─── Reads ───────────────────────────────────────────────────────────────────

/**
 * `saleorQuery` through `transport` when one is given. Without one the call
 * keeps its two-argument form, which the existing route tests assert on.
 */
export function queryVia<T>(query: string, variables: Record<string, unknown>, transport?: SaleorTransport) {
	return transport ? saleorQuery<T>(query, variables, { transport }) : saleorQuery<T>(query, variables);
}

/**
 * Fetch a checkout by ID without an ownership check (re-reads after an owned
 * mutation; the visitor-cart service applies its own ownership rule).
 */
export async function fetchCheckout(
	id: string,
	transport?: SaleorTransport,
): Promise<UpstreamResult<CheckoutSnapshot | null>> {
	const result = await queryVia<CheckoutByIdData>(CHECKOUT_BY_ID_QUERY, { id }, transport);
	if (!result.ok) return upstream(result.error);
	return { ok: true, value: result.data.checkout ? snapshotOf(result.data.checkout) : null };
}

export interface OwnedCheckoutOptions {
	/**
	 * The caller is about to change the checkout (lines, vouchers, addresses,
	 * delivery, cancel). Refuse with `conflict` while a completion holds it, so
	 * the cart can't change between the spending-cap check and the charge
	 * (SEC-06). Only owners see the conflict; others still get `not_found`.
	 */
	forMutation?: boolean;
}

/**
 * Fetch checkout `id` and assert that `caller` owns it (IDOR/BOLA, CWE-639).
 * A missing checkout and someone else's checkout are both `not_found`, so a
 * non-owner cannot probe which IDs exist.
 */
export async function getOwnedCheckout(
	id: string,
	caller: CommerceCaller,
	options: OwnedCheckoutOptions = {},
): Promise<CommerceResult<CheckoutSnapshot>> {
	const result = await saleorQuery<CheckoutByIdData>(CHECKOUT_BY_ID_QUERY, { id });
	if (!result.ok) return upstream(result.error);
	const checkout = result.data.checkout;
	if (!checkout || !ownsCheckout(checkout, caller)) {
		return { ok: false, error: { kind: "not_found", resource: "checkout" } };
	}
	// Key on Saleor's canonical id: it decodes IDs leniently, so "<id>=" or
	// ".<id>" load the same checkout as "<id>" (adversarial review H1).
	if (options.forMutation && (await isLocked(checkoutCompletionLockKey(checkout.id)))) {
		return {
			ok: false,
			error: { kind: "conflict", reason: "This checkout is being completed and can no longer be changed" },
		};
	}
	if (options.forMutation && isCheckoutCanceled(checkout)) {
		return { ok: false, error: { kind: "conflict", reason: "This checkout was canceled" } };
	}
	if (options.forMutation && (await isCheckoutPaymentHeld(checkout))) {
		return { ok: false, error: { kind: "conflict", reason: PAID_CHECKOUT_REASON } };
	}
	return { ok: true, value: snapshotOf(checkout) };
}

// ─── Cancel ──────────────────────────────────────────────────────────────────

/**
 * Saleor has no checkout cancel; a canceled checkout carries this metadata
 * key (ISO timestamp). Every channel honors it: mutations and completion are
 * refused (`conflict`).
 */
export const CHECKOUT_CANCELED_METADATA_KEY = "commerce.canceled_at";

export function isCheckoutCanceled(checkout: Pick<SaleorCheckout, "metadata">): boolean {
	return checkout.metadata.some((m) => m.key === CHECKOUT_CANCELED_METADATA_KEY && m.value !== "");
}

/**
 * Cancel checkout `id` for its owner. Idempotent: an already canceled
 * checkout is returned as is. Takes the completion lock for the write, so a
 * cancel cannot interleave with a completion; while a completion holds the
 * lock the cancel is refused with `conflict`.
 */
export async function cancelCheckout(
	id: string,
	caller: CommerceCaller,
): Promise<CommerceResult<CheckoutSnapshot>> {
	const owned = await getOwnedCheckout(id, caller);
	if (!owned.ok) return owned;
	if (isCheckoutCanceled(owned.value.saleor)) return owned;
	const canonicalId = owned.value.saleor.id;
	const lockKey = checkoutCompletionLockKey(canonicalId);
	if (!(await acquireLock(lockKey, CANCEL_LOCK_TTL_S))) {
		return {
			ok: false,
			error: { kind: "conflict", reason: "This checkout is being completed and can no longer be canceled" },
		};
	}
	try {
		// Checked under the lock: a completion sets the paid marker while holding it.
		if (await isCheckoutPaymentHeld(owned.value.saleor)) {
			return { ok: false, error: { kind: "conflict", reason: PAID_CHECKOUT_REASON } };
		}
		const meta = await updateCheckoutMetadata(canonicalId, [
			{ key: CHECKOUT_CANCELED_METADATA_KEY, value: new Date().toISOString() },
		]);
		if (!meta.ok) return meta;
		if (meta.value.errors.length > 0) return upstream(joinErrors(meta.value.errors));
		const reread = await fetchCheckout(canonicalId);
		if (!reread.ok) return reread;
		if (!reread.value) return { ok: false, error: { kind: "not_found", resource: "checkout" } };
		return { ok: true, value: reread.value };
	} finally {
		await releaseLock(lockKey);
	}
}

const CANCEL_LOCK_TTL_S = 30;

/**
 * Conflict reason for a change or cancel of a checkout that was paid but not
 * completed (`isCheckoutPaymentHeld`): completing it is the way forward.
 */
export const PAID_CHECKOUT_REASON =
	"This checkout has been paid and can no longer be changed or canceled; complete it to place the order";

/** Legacy-shaped ownership result used by the protocol adapters. */
export type OwnedCheckoutResult =
	| { ok: true; checkout: SaleorCheckout }
	| { ok: false; status: 404; code: "not_found"; message: string }
	| { ok: false; status: 409; code: "conflict"; message: string }
	| { ok: false; status: 500; code: "server_error"; message: string };

/**
 * `getOwnedCheckout` in the shape the adapters answer with (status, code,
 * message): `notFoundMessage` is the adapter's own 404 text.
 */
export async function loadOwnedCheckout(
	id: string,
	caller: CommerceCaller,
	notFoundMessage = "Checkout not found",
	options: OwnedCheckoutOptions = {},
): Promise<OwnedCheckoutResult> {
	const owned = await getOwnedCheckout(id, caller, options);
	if (owned.ok) return { ok: true, checkout: owned.value.saleor };
	switch (owned.error.kind) {
		case "not_found":
			return { ok: false, status: 404, code: "not_found", message: notFoundMessage };
		case "conflict":
			return { ok: false, status: 409, code: "conflict", message: owned.error.reason };
		case "upstream":
			return { ok: false, status: 500, code: "server_error", message: owned.error.message };
		default:
			return { ok: false, status: 500, code: "server_error", message: "Unexpected checkout error" };
	}
}

// ─── Create + metadata ───────────────────────────────────────────────────────

export interface CreateCheckoutInput {
	channel: string;
	lines: Array<{ variantId: string; quantity: number }>;
	/** Sent inside `checkoutCreate` when set (MCP); REST adapters set it afterwards. */
	email?: string;
}

/** One `checkoutCreate`. Bind the result with `updateCheckoutMetadata` next. */
export async function createCheckout(
	input: CreateCheckoutInput,
	transport?: SaleorTransport,
): Promise<CheckoutMutationResult> {
	const result = await queryVia<CheckoutCreateData>(
		CHECKOUT_CREATE_MUTATION,
		{ input: { channel: input.channel, lines: input.lines, ...(input.email && { email: input.email }) } },
		transport,
	);
	if (!result.ok) return upstream(result.error);
	return mutation(result.data.checkoutCreate.checkout, result.data.checkoutCreate.errors);
}

/** Write metadata (the agent binding, UCP context) on a checkout. */
export async function updateCheckoutMetadata(
	id: string,
	items: MetadataItem[],
): Promise<UpstreamResult<{ errors: string[] }>> {
	const result = await saleorQuery<UpdateMetadataData>(UPDATE_METADATA_MUTATION, { id, input: items });
	if (!result.ok) return upstream(result.error);
	return { ok: true, value: { errors: result.data.updateMetadata.errors.map((e) => e.message) } };
}

// ─── Single-field updates ────────────────────────────────────────────────────

export async function setCheckoutEmail(id: string, email: string): Promise<CheckoutMutationResult> {
	const r = await saleorQuery<CheckoutEmailUpdateData>(CHECKOUT_EMAIL_UPDATE_MUTATION, { id, email });
	if (!r.ok) return upstream(r.error);
	return mutation(r.data.checkoutEmailUpdate.checkout, r.data.checkoutEmailUpdate.errors);
}

export async function setShippingAddress(
	id: string,
	address: SaleorAddressInput,
): Promise<CheckoutMutationResult> {
	const r = await saleorQuery<CheckoutShippingAddressUpdateData>(CHECKOUT_SHIPPING_ADDRESS_UPDATE_MUTATION, {
		id,
		shippingAddress: address,
	});
	if (!r.ok) return upstream(r.error);
	return mutation(r.data.checkoutShippingAddressUpdate.checkout, r.data.checkoutShippingAddressUpdate.errors);
}

export async function setBillingAddress(
	id: string,
	address: SaleorAddressInput,
): Promise<CheckoutMutationResult> {
	const r = await saleorQuery<CheckoutBillingAddressUpdateData>(CHECKOUT_BILLING_ADDRESS_UPDATE_MUTATION, {
		id,
		billingAddress: address,
	});
	if (!r.ok) return upstream(r.error);
	return mutation(r.data.checkoutBillingAddressUpdate.checkout, r.data.checkoutBillingAddressUpdate.errors);
}

export async function setDeliveryMethod(
	id: string,
	deliveryMethodId: string,
): Promise<CheckoutMutationResult> {
	const r = await saleorQuery<CheckoutDeliveryMethodUpdateData>(CHECKOUT_DELIVERY_METHOD_UPDATE_MUTATION, {
		id,
		deliveryMethodId,
	});
	if (!r.ok) return upstream(r.error);
	return mutation(r.data.checkoutDeliveryMethodUpdate.checkout, r.data.checkoutDeliveryMethodUpdate.errors);
}

export async function addPromoCode(id: string, promoCode: string): Promise<CheckoutMutationResult> {
	const r = await saleorQuery<CheckoutAddPromoCodeData>(CHECKOUT_ADD_PROMO_CODE_MUTATION, {
		checkoutId: id,
		promoCode,
	});
	if (!r.ok) return upstream(r.error);
	return mutation(r.data.checkoutAddPromoCode.checkout, r.data.checkoutAddPromoCode.errors);
}

export async function removePromoCode(id: string, promoCode: string): Promise<CheckoutMutationResult> {
	const r = await saleorQuery<CheckoutRemovePromoCodeData>(CHECKOUT_REMOVE_PROMO_CODE_MUTATION, {
		checkoutId: id,
		promoCode,
	});
	if (!r.ok) return upstream(r.error);
	return mutation(r.data.checkoutRemovePromoCode.checkout, r.data.checkoutRemovePromoCode.errors);
}

// ─── Buyer details at create time (REST adapters) ────────────────────────────

export interface BuyerDetails {
	email?: string;
	shippingAddress?: SaleorAddressInput;
	billingAddress?: SaleorAddressInput;
}

/**
 * Best-effort buyer details right after create: email, then shipping, then
 * billing address. A failed step is skipped (the agent can PATCH later); the
 * latest checkout Saleor returned wins.
 */
export async function applyBuyerDetails(
	snapshot: CheckoutSnapshot,
	buyer: BuyerDetails,
): Promise<CheckoutSnapshot> {
	let current = snapshot;
	const id = snapshot.saleor.id;
	if (buyer.email) {
		const r = await setCheckoutEmail(id, buyer.email);
		if (r.ok && r.value.checkout) current = r.value.checkout;
	}
	if (buyer.shippingAddress) {
		const r = await setShippingAddress(id, buyer.shippingAddress);
		if (r.ok && r.value.checkout) current = r.value.checkout;
	}
	if (buyer.billingAddress) {
		const r = await setBillingAddress(id, buyer.billingAddress);
		if (r.ok && r.value.checkout) current = r.value.checkout;
	}
	return current;
}

// ─── Owner updates (REST PATCH) ──────────────────────────────────────────────

export interface CheckoutUpdates extends BuyerDetails {
	deliveryMethodId?: string;
	removePromoCode?: string;
	promoCode?: string;
}

/**
 * Apply PATCH-style updates to checkout `id` in order: email, shipping,
 * billing, delivery method, promo code removal, promo code. Each step builds
 * on the previous state. A step whose Saleor answer carries field errors and
 * no checkout stops the sequence with `invalid_input` (reason = joined
 * messages); a transport failure on a step is skipped; promo code removal
 * errors are ignored. Call after `getOwnedCheckout(..., { forMutation: true })`.
 */
export async function applyCheckoutUpdates(
	id: string,
	current: CheckoutSnapshot,
	updates: CheckoutUpdates,
): Promise<CommerceResult<CheckoutSnapshot>> {
	let checkout = current;
	const apply = (r: CheckoutMutationResult): CommerceError | null => {
		if (r.ok && r.value.checkout) {
			checkout = r.value.checkout;
			return null;
		}
		if (r.ok && r.value.errors.length > 0) {
			return { kind: "invalid_input", path: "$", reason: joinErrors(r.value.errors) };
		}
		return null;
	};
	const failed = (error: CommerceError): { ok: false; error: CommerceError } => ({ ok: false, error });

	if (updates.email) {
		const error = apply(await setCheckoutEmail(id, updates.email));
		if (error) return failed(error);
	}
	if (updates.shippingAddress) {
		const error = apply(await setShippingAddress(id, updates.shippingAddress));
		if (error) return failed(error);
	}
	if (updates.billingAddress) {
		const error = apply(await setBillingAddress(id, updates.billingAddress));
		if (error) return failed(error);
	}
	if (updates.deliveryMethodId) {
		const error = apply(await setDeliveryMethod(id, updates.deliveryMethodId));
		if (error) return failed(error);
	}
	if (updates.removePromoCode) {
		const r = await removePromoCode(id, updates.removePromoCode);
		if (r.ok && r.value.checkout) checkout = r.value.checkout;
	}
	if (updates.promoCode) {
		const error = apply(await addPromoCode(id, updates.promoCode));
		if (error) return failed(error);
	}
	return { ok: true, value: checkout };
}
