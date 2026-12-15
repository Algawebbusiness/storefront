/**
 * UCP checkout operations: create, get, update (full replacement), cancel.
 *
 * Each parses the release's wire format, drives the commerce core in the
 * order Saleor needs, and renders the checkout back. Routes add transport,
 * negotiation, auth, scope, limits and idempotency (`withUcpOperation`).
 *
 * Business outcomes follow the REST binding: HTTP 200 (201 on create) with
 * the checkout and `messages[]`, or a resourceless `error_response` when no
 * checkout exists to show. A rejected update returns the checkout as it
 * stands with a recoverable error. Saleor applies each change as its own
 * mutation, so an update rejected half-way keeps the steps before the
 * rejection (lines → buyer → destination → option → billing → codes).
 */
// Side-effect import: each payment handler self-registers with the registry.
import "../../handlers";
import { merchantLinks } from "@/config/merchant-links";
import type { CommerceCaller } from "@/lib/commerce/identity/caller";
import {
	checkoutCompletionLockKey,
	isLocked,
	withCheckoutMutationLock,
} from "@/lib/commerce/identity/idempotency";
import { ownershipBindingMetadata, ownsCheckout } from "@/lib/commerce/identity/ownership";
import type { Checkout, CheckoutState } from "@/lib/commerce/model/checkout";
import type { CommerceError, CommerceResult } from "@/lib/commerce/model/error";
import type { SaleorCheckout } from "@/lib/commerce/saleor/checkout.queries";
import { getDefaultChannel } from "@/lib/commerce/saleor/client";
import { mapSaleorCheckout } from "@/lib/commerce/saleor/map-checkout";
import { addCartLines, deleteCartLines, updateCartLines } from "@/lib/commerce/services/cart";
import { completeCheckout } from "@/lib/commerce/services/checkout-completion";
import { isCheckoutPaymentHeld } from "@/lib/commerce/services/checkout-payment-state";
import {
	addPromoCode,
	cancelCheckout,
	type CheckoutMutationResult,
	createCheckout,
	getOwnedCheckout,
	isCheckoutCanceled,
	PAID_CHECKOUT_REASON,
	removePromoCode,
	type SaleorAddressInput,
	type SaleorFieldError,
	setBillingAddress,
	setCheckoutEmail,
	setDeliveryMethod,
	setShippingAddress,
	storefrontBaseUrl,
	updateCheckoutMetadata,
} from "@/lib/commerce/services/checkout";
import { buildChargeablePaymentHandlers, resolvePaymentHandler } from "../../shared/payment-handlers";
import {
	businessErrorReply,
	commerceErrorReply,
	errorMessage,
	type UcpErrorSeverity,
	type UcpMessage,
	type UcpReply,
	warningMessage,
} from "../errors";
import { type CapabilityMap, DISCOUNT, FULFILLMENT } from "../registry";
import type { UcpVersion } from "../versions";
import type { FulfillmentIntent } from "../wire";
import { convertedMarker, isCart, isCartCanceled, isPendingCart } from "../cart/state";
import {
	type CheckoutIntent,
	type LineIntent,
	parseCartId,
	parseCheckoutBody,
	parseCompleteBody,
	parseConversionBody,
} from "./parse";
import { serializeCheckout } from "./serialize";
import {
	type FinalCheckoutRecord,
	loadFinalCheckout,
	readUcpState,
	saveFinalCheckout,
	type UcpCheckoutState,
	ucpStateMetadataItem,
} from "./state";

interface UcpCheckoutContext {
	version: UcpVersion;
	/** `responseCapabilities(negotiated, CHECKOUT)`. */
	capabilities: CapabilityMap;
	caller: CommerceCaller;
}

/** `ucp.payment_handlers` on checkout responses: the handlers complete can charge with. */
const paymentHandlerSource = buildChargeablePaymentHandlers;

function active(ctx: UcpCheckoutContext) {
	return { fulfillment: FULFILLMENT in ctx.capabilities, discount: DISCOUNT in ctx.capabilities };
}

// ── Rendering ────────────────────────────────────────────────────────────────

interface RenderOptions {
	messages?: UcpMessage[];
	/** Force a state Saleor cannot express (`completing`). */
	state?: CheckoutState;
	ucp?: UcpCheckoutState;
	status?: number;
}

export function toCanonical(saleor: SaleorCheckout, state?: CheckoutState): Checkout {
	const forced = state ?? (isCheckoutCanceled(saleor) ? "canceled" : undefined);
	const checkout = mapSaleorCheckout(saleor, {
		storefrontUrl: storefrontBaseUrl(),
		links: merchantLinks(saleor.channel.slug),
		...(forced && { state: forced }),
	});
	// Charged but not yet turned into an order (a completion that failed after
	// the payment): UCP `completed` must carry the order, so it stays in
	// progress until a repeated complete finishes it.
	if (checkout.state === "completed" && !checkout.order)
		return { ...checkout, state: "completing", messages: [] };
	return checkout;
}

function renderCanonical(
	ctx: UcpCheckoutContext,
	checkout: Checkout,
	ucp: UcpCheckoutState,
	options: RenderOptions,
) {
	const body = serializeCheckout(checkout, {
		version: ctx.version,
		capabilities: ctx.capabilities,
		paymentHandlers: paymentHandlerSource(),
		state: ucp,
		...(options.messages && { messages: options.messages }),
	});
	return { status: options.status ?? 200, body } satisfies UcpReply;
}

function render(ctx: UcpCheckoutContext, saleor: SaleorCheckout, options: RenderOptions = {}): UcpReply {
	return renderCanonical(
		ctx,
		toCanonical(saleor, options.state),
		options.ucp ?? readUcpState(saleor.metadata),
		options,
	);
}

function renderFinal(
	ctx: UcpCheckoutContext,
	record: FinalCheckoutRecord,
	messages?: UcpMessage[],
): UcpReply {
	return renderCanonical(ctx, { ...record.checkout, state: "completed" }, record.ucp, {
		...(messages && { messages }),
	});
}

// ── Messages ─────────────────────────────────────────────────────────────────

const UNAVAILABLE_CODES = new Set([
	"PRODUCT_NOT_PUBLISHED",
	"PRODUCT_UNAVAILABLE_FOR_PURCHASE",
	"UNAVAILABLE_VARIANT_IN_CHANNEL",
	"NOT_FOUND",
	"GRAPHQL_ERROR",
]);

/** Saleor line errors → UCP messages (neutral content: Saleor text may carry internals). */
export function lineMessages(errors: SaleorFieldError[], severity: UcpErrorSeverity): UcpMessage[] {
	const out = errors.map((e) => {
		if (e.field === "email") return invalid("$.buyer.email", "was not accepted", severity);
		if (e.code === "INSUFFICIENT_STOCK") {
			return errorMessage("out_of_stock", "An item is out of stock in the requested quantity.", {
				path: "$.line_items",
				severity,
			});
		}
		if (UNAVAILABLE_CODES.has(e.code)) {
			return errorMessage("item_unavailable", "An item is unavailable or does not exist.", {
				path: "$.line_items",
				severity,
			});
		}
		return errorMessage("invalid_input", "The line items could not be applied.", {
			path: "$.line_items",
			severity,
		});
	});
	return out.length > 0
		? out
		: [
				errorMessage("invalid_input", "The line items could not be applied.", {
					path: "$.line_items",
					severity,
				}),
			];
}

export function invalid(path: string, reason: string, severity: UcpErrorSeverity = "recoverable") {
	return errorMessage("invalid_input", `${path} ${reason}.`, { path, severity });
}

const CANCELED = () =>
	errorMessage("checkout_canceled", "This checkout was canceled.", {
		path: "$.status",
		severity: "unrecoverable",
	});
const COMPLETED = () =>
	errorMessage("checkout_completed", "This checkout is already completed.", {
		path: "$.status",
		severity: "unrecoverable",
	});
const IN_PROGRESS = () =>
	errorMessage("invalid_state", "This checkout is being completed and can no longer be changed.", {
		path: "$.status",
	});
const BUSY = () =>
	errorMessage("invalid_state", "Another change to this checkout is in progress; retry.", {
		path: "$.status",
	});
const PAID = () =>
	errorMessage(
		"invalid_state",
		"This checkout has been paid and can no longer be changed or canceled; complete it to place the order.",
		{ path: "$.status" },
	);

/** Mark a reply the idempotency store must not replay (its outcome can still change). */
function transient(reply: UcpReply): UcpReply {
	return { ...reply, replayable: false };
}

// ── Loading ──────────────────────────────────────────────────────────────────

type Loaded =
	| { kind: "live"; saleor: SaleorCheckout; locked: boolean }
	| { kind: "final"; record: FinalCheckoutRecord }
	| { kind: "error"; error: CommerceError };

/** The caller's checkout: live in Saleor, or the stored final record of a completed one. */
async function loadUcpCheckout(id: string, caller: CommerceCaller): Promise<Loaded> {
	const owned = await getOwnedCheckout(id, caller);
	if (owned.ok) {
		const saleor = owned.value.saleor;
		// A cart becomes a checkout session only through conversion (`cart_id`).
		if (isPendingCart(saleor)) return { kind: "error", error: { kind: "not_found", resource: "checkout" } };
		return { kind: "live", saleor, locked: await isLocked(checkoutCompletionLockKey(saleor.id)) };
	}
	if (owned.error.kind === "not_found") {
		const record = await loadFinalCheckout(id);
		// Same answer for a stranger as for a missing id (no existence oracle).
		if (record && ownsCheckout(record.owner, caller)) return { kind: "final", record };
	}
	return { kind: "error", error: owned.error };
}

// ── Applying an intent ──────────────────────────────────────────────────────

interface Applied {
	saleor: SaleorCheckout;
	state: UcpCheckoutState;
	messages: UcpMessage[];
}

/** Lines in the request → line updates, additions and removals against the current checkout. */
function diffLines(current: SaleorCheckout, wanted: LineIntent[]) {
	const byId = new Map(current.lines.map((l) => [l.id, l]));
	const referenced = new Set<string>();
	const updates: Array<{ lineId: string; quantity: number }> = [];
	const adds: Array<{ variantId: string; quantity: number }> = [];
	for (const [index, line] of wanted.entries()) {
		if (!line.id) continue;
		const existing = byId.get(line.id);
		if (!existing || referenced.has(line.id)) {
			return { error: invalid(`$.line_items[${index}].id`, "is not a line of this checkout") };
		}
		referenced.add(line.id);
		if (existing.variant.id !== line.variantId)
			adds.push({ variantId: line.variantId, quantity: line.quantity });
		else if (existing.quantity !== line.quantity) updates.push({ lineId: line.id, quantity: line.quantity });
	}
	// Lines sent without an id match an unreferenced line of the same item.
	for (const line of wanted) {
		if (line.id) continue;
		const match = current.lines.find((l) => !referenced.has(l.id) && l.variant.id === line.variantId);
		if (match) {
			referenced.add(match.id);
			if (match.quantity !== line.quantity) updates.push({ lineId: match.id, quantity: line.quantity });
		} else {
			adds.push({ variantId: line.variantId, quantity: line.quantity });
		}
	}
	const deletes = current.lines.filter((l) => !referenced.has(l.id)).map((l) => l.id);
	return { updates, adds: mergeLines(adds), deletes };
}

/** Same item twice → one line with the summed quantity. */
export function mergeLines(lines: Array<{ variantId: string; quantity: number }>) {
	const merged = new Map<string, number>();
	for (const l of lines) merged.set(l.variantId, (merged.get(l.variantId) ?? 0) + l.quantity);
	return [...merged].map(([variantId, quantity]) => ({ variantId, quantity }));
}

function sameAddress(a: SaleorAddressInput, b: SaleorCheckout["shippingAddress"]): boolean {
	if (!b) return false;
	return (
		a.streetAddress1 === b.streetAddress1 &&
		(a.streetAddress2 ?? "") === (b.streetAddress2 ?? "") &&
		a.city.toLowerCase() === b.city.toLowerCase() &&
		a.postalCode.replace(/\s/g, "") === b.postalCode.replace(/\s/g, "") &&
		a.country === b.country.code &&
		(a.countryArea ?? "") === (b.countryArea ?? "") &&
		(a.firstName ?? "") === (b.firstName ?? "") &&
		(a.lastName ?? "") === (b.lastName ?? "")
	);
}

type DestinationChoice =
	| { kind: "none" }
	| { kind: "keep" }
	| { kind: "set"; id: string; address: SaleorAddressInput; index: number }
	| { kind: "reject"; message: UcpMessage };

function chooseDestination(
	intent: FulfillmentIntent,
	current: SaleorCheckout,
	state: UcpCheckoutState,
): DestinationChoice {
	const selected = intent.selectedDestinationId;
	const pick = (index: number): DestinationChoice => ({ kind: "set", index, ...intent.destinations[index]! });
	if (typeof selected === "string") {
		const index = intent.destinations.findIndex((d) => d.id === selected);
		if (index >= 0) return pick(index);
		if (current.shippingAddress && selected === (state.destination_id ?? "dest_1")) return { kind: "keep" };
		return {
			kind: "reject",
			message: invalid(
				"$.fulfillment.methods[0].selected_destination_id",
				"does not name a destination of this method",
			),
		};
	}
	// Nothing selected: a single destination is the obvious choice.
	if (selected === undefined && intent.destinations.length === 1) return pick(0);
	return { kind: "none" };
}

/**
 * Apply a parsed create/update intent to a live checkout. `upstream` failures
 * abort (the route answers 503); a Saleor refusal stops the sequence and
 * becomes a recoverable message on the returned checkout.
 */
export async function applyIntent(
	current: SaleorCheckout,
	intent: CheckoutIntent,
	mode: "create" | "update",
): Promise<CommerceResult<Applied>> {
	let saleor = current;
	const id = current.id;
	const before = readUcpState(current.metadata);
	const state: UcpCheckoutState = { ...before };
	const messages: UcpMessage[] = [];
	const done = (): CommerceResult<Applied> => ({ ok: true, value: { saleor, state, messages } });

	/** `true` = applied; `false` = Saleor refused (messages added); CommerceError = upstream. */
	const step = (r: CheckoutMutationResult, onError: (errors: SaleorFieldError[]) => UcpMessage[]) => {
		if (!r.ok) return r.error;
		if (r.value.checkout) saleor = r.value.checkout.saleor;
		if (r.value.errors.length > 0) {
			messages.push(...onError(r.value.fieldErrors ?? []));
			return false;
		}
		return true;
	};
	const failed = (error: CommerceError): CommerceResult<Applied> => ({ ok: false, error });

	// 1. Lines (create already sent them with checkoutCreate).
	if (mode === "update") {
		const diff = diffLines(saleor, intent.lines);
		if ("error" in diff) {
			messages.push(diff.error!);
			return done();
		}
		const lineStep = (errors: SaleorFieldError[]) => lineMessages(errors, "recoverable");
		if (diff.updates.length > 0) {
			const r = step(await updateCartLines(id, diff.updates), lineStep);
			if (r !== true) return r === false ? done() : failed(r);
		}
		if (diff.adds.length > 0) {
			const r = step(await addCartLines(id, diff.adds), lineStep);
			if (r !== true) return r === false ? done() : failed(r);
		}
		if (diff.deletes.length > 0) {
			const r = step(await deleteCartLines(id, diff.deletes), lineStep);
			if (r !== true) return r === false ? done() : failed(r);
		}
	}

	// 2. Buyer: e-mail on Saleor, name and phone in UCP state.
	if (intent.buyer) {
		const { email, ...rest } = intent.buyer;
		if (email && email !== saleor.email) {
			const r = step(await setCheckoutEmail(id, email), () => [invalid("$.buyer.email", "was not accepted")]);
			if (r !== true) return r === false ? done() : failed(r);
		}
		if (Object.keys(rest).length > 0) state.buyer = rest;
	}

	// 3. Fulfillment: destination, then the option offered for it.
	if (intent.fulfillment) {
		if (intent.fulfillment.methodId) state.method_id = intent.fulfillment.methodId;
		const choice = chooseDestination(intent.fulfillment, saleor, state);
		if (choice.kind === "reject") {
			messages.push(choice.message);
			return done();
		}
		if (choice.kind === "set") {
			const address: SaleorAddressInput = {
				...choice.address,
				...(!choice.address.firstName && state.buyer?.first_name && { firstName: state.buyer.first_name }),
				...(!choice.address.lastName && state.buyer?.last_name && { lastName: state.buyer.last_name }),
			};
			if (!sameAddress(address, saleor.shippingAddress)) {
				const path = `$.fulfillment.methods[0].destinations[${choice.index}]`;
				const r = step(await setShippingAddress(id, address), () => [
					errorMessage("address_undeliverable", "This address cannot be shipped to.", { path }),
				]);
				if (r !== true) return r === false ? done() : failed(r);
			}
			state.destination_id = choice.id;
		}
		const option = intent.fulfillment.selectedOptionId;
		if (typeof option === "string" && option !== saleor.deliveryMethod?.id) {
			const path = "$.fulfillment.methods[0].groups[0].selected_option_id";
			if (!saleor.shippingMethods.some((m) => m.id === option)) {
				messages.push(invalid(path, "is not an option offered for this destination"));
				return done();
			}
			const r = step(await setDeliveryMethod(id, option), () => [invalid(path, "was not accepted")]);
			if (r !== true) return r === false ? done() : failed(r);
		}
	}

	// 4. Billing address of the selected instrument.
	if (intent.billingAddress && !sameAddress(intent.billingAddress, saleor.billingAddress)) {
		const r = step(await setBillingAddress(id, intent.billingAddress), () => [
			invalid("$.payment.instruments[0].billing_address", "was not accepted"),
		]);
		if (r !== true) return r === false ? done() : failed(r);
	}

	// 5. Discount codes (replacement semantics; Saleor holds one voucher).
	if (intent.codes !== undefined) {
		const result = await applyCodes(saleor, intent.codes);
		if (!result.ok) return failed(result.error);
		saleor = result.value.saleor;
		messages.push(...result.value.messages);
		state.codes = intent.codes;
	}

	if (JSON.stringify(state) !== JSON.stringify(before)) {
		// Best effort: the ids echo back next time; Saleor data already changed.
		const meta = await updateCheckoutMetadata(id, [ucpStateMetadataItem(state)]);
		if (!meta.ok || meta.value.errors.length > 0)
			console.warn("[ucp] checkout state metadata write failed", id);
	}
	return done();
}

async function applyCodes(
	current: SaleorCheckout,
	codes: string[],
): Promise<CommerceResult<{ saleor: SaleorCheckout; messages: UcpMessage[] }>> {
	let saleor = current;
	const messages: UcpMessage[] = [];
	const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
	let applied = saleor.voucherCode ?? null;

	if (applied && !codes.some((c) => same(c, applied!))) {
		const r = await removePromoCode(saleor.id, applied);
		if (!r.ok) return r;
		if (r.value.checkout) saleor = r.value.checkout.saleor;
		applied = null;
	}
	for (const [index, code] of codes.entries()) {
		const path = `$.discounts.codes[${index}]`;
		if (applied && same(code, applied)) continue;
		if (applied) {
			messages.push(
				warningMessage(
					"discount_code_combination_disallowed",
					"Only one discount code can be used per order.",
					{
						path,
					},
				),
			);
			continue;
		}
		// Saleor matches codes exactly; UCP matching is case-insensitive.
		let accepted: string | null = null;
		for (const candidate of new Set([code, code.toUpperCase()])) {
			const r = await addPromoCode(saleor.id, candidate);
			if (!r.ok) return r;
			if (r.value.errors.length === 0 && r.value.checkout) {
				saleor = r.value.checkout.saleor;
				accepted = candidate;
				break;
			}
		}
		if (accepted) applied = accepted;
		else
			messages.push(
				warningMessage("discount_code_invalid", "This discount code cannot be applied.", { path }),
			);
	}
	return { ok: true, value: { saleor, messages } };
}

// ── Operations ───────────────────────────────────────────────────────────────

export async function createUcpCheckout(ctx: UcpCheckoutContext, body: unknown): Promise<UcpReply> {
	const cartId = parseCartId(body);
	if (!cartId.ok)
		return businessErrorReply(ctx.version, [invalid(cartId.path, cartId.reason, "unrecoverable")]);
	if (cartId.value !== undefined) return convertCart(ctx, cartId.value, body);

	const parsed = parseCheckoutBody(ctx.version, body, "create", active(ctx));
	if (!parsed.ok)
		return businessErrorReply(ctx.version, [invalid(parsed.path, parsed.reason, "unrecoverable")]);
	const intent = parsed.value;

	const created = await createCheckout({
		channel: getDefaultChannel(),
		lines: mergeLines(intent.lines),
		...(intent.buyer?.email && { email: intent.buyer.email }),
	});
	if (!created.ok) return commerceErrorReply(ctx.version, created.error);
	if (!created.value.checkout) {
		return businessErrorReply(ctx.version, lineMessages(created.value.fieldErrors ?? [], "unrecoverable"));
	}
	const saleor = created.value.checkout.saleor;

	// SECURITY (IDOR, CWE-639): bind before anything else, so the checkout is
	// never usable by another agent. Without the binding the creator could not
	// read it back either: fail the request.
	const bind = await updateCheckoutMetadata(saleor.id, ownershipBindingMetadata(ctx.caller));
	if (!bind.ok || bind.value.errors.length > 0) {
		return commerceErrorReply(ctx.version, { kind: "upstream", message: "checkout binding failed" });
	}

	const { email: _sentWithCreate, ...buyerRest } = intent.buyer ?? {};
	const applied = await applyIntent(
		saleor,
		{ ...intent, ...(Object.keys(buyerRest).length > 0 ? { buyer: buyerRest } : { buyer: undefined }) },
		"create",
	);
	if (!applied.ok) return commerceErrorReply(ctx.version, applied.error);
	return render(ctx, applied.value.saleor, {
		messages: applied.value.messages,
		ucp: applied.value.state,
		status: 201,
	});
}

/**
 * Cart-to-checkout conversion (cart.md): the cart's contents become the
 * checkout and overlapping payload members are ignored. The cart and its
 * checkout are one Saleor checkout, so the checkout id is the cart id, a
 * second conversion returns the same checkout, and checkout changes show in
 * the cart. 201 the first time, 200 for the existing checkout.
 */
async function convertCart(ctx: UcpCheckoutContext, cartId: string, body: unknown): Promise<UcpReply> {
	const notFound = () => commerceErrorReply(ctx.version, { kind: "not_found", resource: "cart" });
	const owned = await getOwnedCheckout(cartId, ctx.caller);
	if (!owned.ok)
		return owned.error.kind === "not_found" ? notFound() : commerceErrorReply(ctx.version, owned.error);
	let saleor = owned.value.saleor;
	if (!isCart(saleor) || isCartCanceled(saleor) || isCheckoutCanceled(saleor)) return notFound();

	const existing = !isPendingCart(saleor);
	if (existing && (await isLocked(checkoutCompletionLockKey(saleor.id)))) {
		return transient(render(ctx, saleor, { state: "completing", messages: [IN_PROGRESS()] }));
	}
	if (!existing) {
		const mark = await updateCheckoutMetadata(saleor.id, [convertedMarker()]);
		if (!mark.ok || mark.value.errors.length > 0) {
			return commerceErrorReply(ctx.version, { kind: "upstream", message: "cart conversion failed" });
		}
	}

	const parsed = parseConversionBody(ctx.version, body, active(ctx));
	if (!parsed.ok) return render(ctx, saleor, { messages: [invalid(parsed.path, parsed.reason)] });
	let messages: UcpMessage[] = [];
	let state: UcpCheckoutState | undefined;
	if (parsed.value.fulfillment) {
		if (existing && (await isCheckoutPaymentHeld(saleor))) {
			return transient(render(ctx, saleor, { messages: [PAID()], status: 200 }));
		}
		const fulfillment = parsed.value.fulfillment;
		const base = saleor;
		const run = await withCheckoutMutationLock(base.id, () =>
			applyIntent(base, { lines: [], fulfillment }, "create"),
		);
		if (!run.ok) return transient(lockedReply(ctx, base, run.reason));
		const applied = run.value;
		if (!applied.ok) return commerceErrorReply(ctx.version, applied.error);
		({ saleor, messages, state } = applied.value);
	}
	return render(ctx, saleor, { messages, ...(state && { ucp: state }), status: existing ? 200 : 201 });
}

export async function getUcpCheckout(ctx: UcpCheckoutContext, id: string): Promise<UcpReply> {
	const loaded = await loadUcpCheckout(id, ctx.caller);
	if (loaded.kind === "final") return renderFinal(ctx, loaded.record);
	if (loaded.kind === "error") return commerceErrorReply(ctx.version, loaded.error);
	return render(ctx, loaded.saleor, loaded.locked ? { state: "completing" } : {});
}

export async function updateUcpCheckout(
	ctx: UcpCheckoutContext,
	id: string,
	body: unknown,
): Promise<UcpReply> {
	const loaded = await loadUcpCheckout(id, ctx.caller);
	if (loaded.kind === "final") return renderFinal(ctx, loaded.record, [COMPLETED()]);
	if (loaded.kind === "error") return commerceErrorReply(ctx.version, loaded.error);
	const { saleor } = loaded;
	if (isCheckoutCanceled(saleor)) return render(ctx, saleor, { messages: [CANCELED()] });
	if (loaded.locked)
		return transient(render(ctx, saleor, { state: "completing", messages: [IN_PROGRESS()] }));
	if (await isCheckoutPaymentHeld(saleor)) return transient(render(ctx, saleor, { messages: [PAID()] }));

	const parsed = parseCheckoutBody(ctx.version, body, "update", active(ctx));
	if (!parsed.ok) return render(ctx, saleor, { messages: [invalid(parsed.path, parsed.reason)] });
	const intent = parsed.value;

	// Under the mutation lock: a completion cannot charge one total while
	// this change produces another (adversarial review, finding 5).
	const run = await withCheckoutMutationLock(saleor.id, () => applyIntent(saleor, intent, "update"));
	if (!run.ok) return transient(lockedReply(ctx, saleor, run.reason));
	const applied = run.value;
	if (!applied.ok) return commerceErrorReply(ctx.version, applied.error);
	return render(ctx, applied.value.saleor, { messages: applied.value.messages, ucp: applied.value.state });
}

/** Reply for a change refused by `withCheckoutMutationLock`. */
function lockedReply(
	ctx: UcpCheckoutContext,
	saleor: SaleorCheckout,
	reason: "busy" | "completing",
): UcpReply {
	return reason === "completing"
		? render(ctx, saleor, { state: "completing", messages: [IN_PROGRESS()] })
		: render(ctx, saleor, { messages: [BUSY()] });
}

export async function cancelUcpCheckout(ctx: UcpCheckoutContext, id: string): Promise<UcpReply> {
	// Load first: only a checkout session may be canceled here, never a cart
	// that was not converted (the core would cancel any owned checkout).
	const loaded = await loadUcpCheckout(id, ctx.caller);
	if (loaded.kind === "final") return renderFinal(ctx, loaded.record, [COMPLETED()]);
	if (loaded.kind === "error") return commerceErrorReply(ctx.version, loaded.error);
	const canceled = await cancelCheckout(id, ctx.caller);
	if (canceled.ok) return render(ctx, canceled.value.saleor);
	if (canceled.error.kind === "conflict") {
		// Paid but not completed: canceling would strand the payment.
		if (canceled.error.reason === PAID_CHECKOUT_REASON) {
			return transient(render(ctx, loaded.saleor, { messages: [PAID()] }));
		}
		return transient(render(ctx, loaded.saleor, { state: "completing", messages: [IN_PROGRESS()] }));
	}
	// Completed in between: the final record answers.
	const after = await loadUcpCheckout(id, ctx.caller);
	if (after.kind === "final") return renderFinal(ctx, after.record, [COMPLETED()]);
	return commerceErrorReply(ctx.version, canceled.error);
}

// ── Complete ─────────────────────────────────────────────────────────────────

interface CompleteOptions {
	/** Activity log: the total actually charged (read under the completion lock). */
	reportAmountCents?: (amountCents: number) => void;
	/** Runs once when this call placed the order (order webhooks); must not throw. */
	onOrderPlaced?: (orderId: string) => Promise<void>;
}

/** Canonical completed checkout for the final record, from the checkout as completed. */
function completedCheckout(before: SaleorCheckout, order: { id: string; number: string }): Checkout {
	const checkout = mapSaleorCheckout(before, {
		storefrontUrl: storefrontBaseUrl(),
		links: merchantLinks(before.channel.slug),
		state: "completed",
		order: {
			id: order.id,
			number: order.number,
			permalinkUrl: `${storefrontBaseUrl()}/orders/${encodeURIComponent(order.number)}`,
		},
	});
	return { ...checkout, messages: [] };
}

/**
 * `POST /checkout-sessions/{id}/complete`. Payment, the approval gate, the
 * spending-cap reservation and Saleor completion run in the commerce core
 * (`completeCheckout`, under the per-checkout lock); this adapter picks the
 * payment handler named by the instrument and keeps the completed checkout
 * readable after Saleor deletes it.
 */
/**
 * Complete a checkout. Only terminal outcomes (the completed checkout, a
 * canceled one) are replayed for a repeated `Idempotency-Key`; anything else
 * depends on state that can still change — an approval, a failed placement,
 * data the agent supplies with an update — so a retry with the same key runs
 * again (adversarial review, finding 4). The core's paid marker and lock keep
 * a retry from charging twice.
 */
export async function completeUcpCheckout(
	ctx: UcpCheckoutContext,
	id: string,
	body: unknown,
	options: CompleteOptions = {},
): Promise<UcpReply> {
	const reply = await completeOnce(ctx, id, body, options);
	return reply.replayable === true ? reply : transient(reply);
}

/** Mark a reply as a terminal outcome the idempotency store may replay. */
function terminal(reply: UcpReply): UcpReply {
	return { ...reply, replayable: true };
}

async function completeOnce(
	ctx: UcpCheckoutContext,
	id: string,
	body: unknown,
	options: CompleteOptions,
): Promise<UcpReply> {
	const loaded = await loadUcpCheckout(id, ctx.caller);
	// A completed session is immutable: the same checkout and order again, nothing charged.
	if (loaded.kind === "final") return terminal(renderFinal(ctx, loaded.record));
	if (loaded.kind === "error") return commerceErrorReply(ctx.version, loaded.error);
	let saleor = loaded.saleor;
	if (isCheckoutCanceled(saleor)) return terminal(render(ctx, saleor, { messages: [CANCELED()] }));
	if (loaded.locked) return render(ctx, saleor, { state: "completing", messages: [IN_PROGRESS()] });

	const parsed = parseCompleteBody(body);
	if (!parsed.ok) return render(ctx, saleor, { messages: [invalid(parsed.path, parsed.reason)] });
	const instrument = parsed.value;
	const handler = resolvePaymentHandler(instrument.handlerId, ctx.caller);
	if (!handler) {
		return render(ctx, saleor, {
			messages: [invalid("$.payment.instruments", "names no payment handler this business accepts")],
		});
	}

	// Data the agent can still supply comes back as the incomplete checkout.
	if (toCanonical(saleor).state === "incomplete") return render(ctx, saleor);

	// Saleor needs a billing address to place the order: the instrument's, else the shipping address.
	const billing =
		instrument.billingAddress ??
		(!saleor.billingAddress && saleor.shippingAddress ? addressInput(saleor.shippingAddress) : undefined);
	if (billing && !sameAddress(billing, saleor.billingAddress)) {
		const r = await setBillingAddress(saleor.id, billing);
		if (!r.ok) return commerceErrorReply(ctx.version, r.error);
		if (r.value.errors.length > 0 || !r.value.checkout) {
			return render(ctx, saleor, {
				messages: [invalid("$.payment.instruments[0].billing_address", "was not accepted")],
			});
		}
		saleor = r.value.checkout.saleor;
	}

	const outcome = await completeCheckout({
		checkoutId: saleor.id,
		auth: ctx.caller,
		charge: (checkoutId, amount) => handler.charge({ checkoutId, amount, credential: instrument.credential }),
		...(options.reportAmountCents && { onAmount: options.reportAmountCents }),
	});

	switch (outcome.kind) {
		case "completed": {
			if (!outcome.order) return render(ctx, outcome.before.saleor, { state: "completing" });
			const before = outcome.before.saleor;
			const record: FinalCheckoutRecord = {
				owner: { email: before.email, metadata: before.metadata },
				checkout: completedCheckout(before, outcome.order),
				ucp: readUcpState(before.metadata),
			};
			try {
				await saveFinalCheckout(before.id, record);
			} catch (error) {
				// The order exists; only the post-completion read model is lost.
				console.error("[ucp] could not store the completed checkout", before.id, error);
			}
			await options.onOrderPlaced?.(outcome.order.id);
			return terminal(renderFinal(ctx, record));
		}
		case "pending_approval":
			// Over the merchant's approval threshold for agent purchases. The
			// buyer can finish on the storefront (continue_url); the agent may
			// also retry once the merchant has approved — the core reuses the
			// pending approval and consumes an approved one exactly once.
			return render(ctx, saleor, {
				state: "needs_buyer",
				messages: [
					errorMessage(
						"merchant_approval_required",
						"The merchant must approve agent purchases of this amount. The buyer can finish on the storefront, or retry once approved.",
						{ severity: "requires_buyer_review" },
					),
				],
			});
		case "error":
			return completionErrorReply(ctx, saleor, outcome);
	}
}

function completionErrorReply(
	ctx: UcpCheckoutContext,
	saleor: SaleorCheckout,
	outcome: Extract<Awaited<ReturnType<typeof completeCheckout>>, { kind: "error" }>,
): UcpReply {
	switch (outcome.code) {
		case "not_found":
			return commerceErrorReply(ctx.version, { kind: "not_found", resource: "checkout" });
		case "server_error":
			return commerceErrorReply(ctx.version, { kind: "upstream", message: outcome.message });
		case "payment_failed":
			return render(ctx, saleor, {
				messages: [
					errorMessage("payment_failed", "The payment was declined.", {
						path: "$.payment",
						severity: "recoverable",
					}),
				],
			});
		case "rate_limited":
			// The agent's spending limit: the buyer can still finish on the storefront.
			return render(ctx, saleor, {
				state: "needs_buyer",
				messages: [
					errorMessage("spending_limit_exceeded", "This purchase exceeds the agent's spending limit.", {
						severity: "requires_buyer_review",
					}),
				],
			});
		case "conflict":
			return render(ctx, saleor, {
				...(outcome.message.includes("canceled") ? {} : { state: "completing" as const }),
				messages: [
					outcome.message.includes("canceled")
						? CANCELED()
						: errorMessage("invalid_state", "This checkout cannot be completed right now.", {
								path: "$.status",
							}),
				],
			});
		case "checkout_error":
			// Saleor refused to place the order. A charge already made is not
			// repeated on retry (the core's paid marker).
			return render(ctx, saleor, {
				messages: [
					errorMessage("completion_failed", "The order could not be placed. Retry to finish it.", {
						path: "$.status",
					}),
				],
			});
	}
}

function addressInput(address: NonNullable<SaleorCheckout["shippingAddress"]>): SaleorAddressInput {
	return {
		streetAddress1: address.streetAddress1,
		...(address.streetAddress2 && { streetAddress2: address.streetAddress2 }),
		city: address.city,
		postalCode: address.postalCode,
		country: address.country.code,
		...(address.countryArea && { countryArea: address.countryArea }),
		...(address.firstName && { firstName: address.firstName }),
		...(address.lastName && { lastName: address.lastName }),
		...(address.phone && { phone: address.phone }),
	};
}
