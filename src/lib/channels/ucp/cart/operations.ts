/**
 * UCP cart operations: create, get, update (full replacement), cancel.
 *
 * A cart is a Saleor checkout before purchase intent (cart.md): same object
 * as a checkout session, with no fulfillment, payment or status lifecycle.
 * Ownership, line, buyer and discount handling are the checkout's
 * (`applyIntent`); the markers in `./state` keep carts and checkout sessions
 * apart. Routes add transport, negotiation, auth, scope and idempotency
 * (`withUcpOperation`).
 *
 * Outcomes: the cart (HTTP 200, 201 on create) with `messages[]` for
 * rejected lines or codes, or a resourceless `error_response` when there is
 * no cart to show (`not_found` for a missing, foreign, canceled or cleared
 * cart).
 */
import type { CommerceCaller } from "@/lib/commerce/identity/caller";
import {
	checkoutCompletionLockKey,
	isLocked,
	withCheckoutMutationLock,
} from "@/lib/commerce/identity/idempotency";
import { isCheckoutPaymentHeld } from "@/lib/commerce/services/checkout-payment-state";
import { ownershipBindingMetadata } from "@/lib/commerce/identity/ownership";
import type { SaleorCheckout } from "@/lib/commerce/saleor/checkout.queries";
import { getDefaultChannel } from "@/lib/commerce/saleor/client";
import {
	cancelCheckout,
	createCheckout,
	getOwnedCheckout,
	isCheckoutCanceled,
	updateCheckoutMetadata,
} from "@/lib/commerce/services/checkout";
import { applyIntent, invalid, lineMessages, mergeLines, toCanonical } from "../checkout/operations";
import { parseCheckoutBody } from "../checkout/parse";
import { readUcpState, type UcpCheckoutState } from "../checkout/state";
import {
	businessErrorReply,
	commerceErrorReply,
	errorMessage,
	type UcpMessage,
	type UcpReply,
} from "../errors";
import { type CapabilityMap, DISCOUNT } from "../registry";
import type { UcpVersion } from "../versions";
import { serializeCart } from "./serialize";
import { canceledMarker, cartMarker, isCart, isCartCanceled, isConvertedCart } from "./state";

interface UcpCartContext {
	version: UcpVersion;
	/** `responseCapabilities(negotiated, CART)`. */
	capabilities: CapabilityMap;
	caller: CommerceCaller;
}

const COMPLETING = () =>
	errorMessage("invalid_state", "The checkout of this cart is being completed; the cart cannot change now.", {
		severity: "recoverable",
	});
const BUSY = () =>
	errorMessage("invalid_state", "Another change to this cart is in progress; retry.", {
		severity: "recoverable",
	});
const PAID = () =>
	errorMessage(
		"invalid_state",
		"The checkout of this cart has been paid; the cart cannot change. Complete the checkout to place the order.",
		{ severity: "recoverable" },
	);

function renderCart(
	ctx: UcpCartContext,
	saleor: SaleorCheckout,
	options: { messages?: UcpMessage[]; state?: UcpCheckoutState; status?: number } = {},
): UcpReply {
	const body = serializeCart(toCanonical(saleor), {
		version: ctx.version,
		capabilities: ctx.capabilities,
		state: options.state ?? readUcpState(saleor.metadata),
		...(options.messages && { messages: options.messages }),
	});
	return { status: options.status ?? 200, body };
}

/** Body members a cart acts on: line items, buyer, and codes when discount is active. */
function parseCartBody(ctx: UcpCartContext, body: unknown, mode: "create" | "update") {
	const parsed = parseCheckoutBody(ctx.version, body, mode, {
		fulfillment: false,
		discount: DISCOUNT in ctx.capabilities,
	});
	if (!parsed.ok) return parsed;
	const { lines, buyer, codes } = parsed.value;
	return {
		ok: true as const,
		value: { lines, ...(buyer && { buyer }), ...(codes !== undefined && { codes }) },
	};
}

type LoadedCart = { ok: true; saleor: SaleorCheckout; locked: boolean } | { ok: false; reply: UcpReply };

/** The caller's live cart; anything else is `not_found` (no existence oracle). */
async function loadCart(ctx: UcpCartContext, id: string): Promise<LoadedCart> {
	const owned = await getOwnedCheckout(id, ctx.caller);
	if (!owned.ok) {
		const error =
			owned.error.kind === "not_found"
				? { kind: "not_found" as const, resource: "cart" as const }
				: owned.error;
		return { ok: false, reply: commerceErrorReply(ctx.version, error) };
	}
	const saleor = owned.value.saleor;
	if (!isCart(saleor) || isCartCanceled(saleor) || isCheckoutCanceled(saleor)) {
		return { ok: false, reply: commerceErrorReply(ctx.version, { kind: "not_found", resource: "cart" }) };
	}
	return { ok: true, saleor, locked: await isLocked(checkoutCompletionLockKey(saleor.id)) };
}

export async function createUcpCart(ctx: UcpCartContext, body: unknown): Promise<UcpReply> {
	const parsed = parseCartBody(ctx, body, "create");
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
		// cart.md: when the requested items are unavailable, an error response instead of a cart.
		return businessErrorReply(ctx.version, lineMessages(created.value.fieldErrors ?? [], "unrecoverable"));
	}
	const saleor = created.value.checkout.saleor;

	// SECURITY (IDOR, CWE-639): bind to the caller and mark as a cart in one
	// write, before anything else; without it the cart is unusable, so fail.
	const bind = await updateCheckoutMetadata(saleor.id, [
		...ownershipBindingMetadata(ctx.caller),
		cartMarker(),
	]);
	if (!bind.ok || bind.value.errors.length > 0) {
		return commerceErrorReply(ctx.version, { kind: "upstream", message: "cart binding failed" });
	}

	const { email: _sentWithCreate, ...buyerRest } = intent.buyer ?? {};
	const applied = await applyIntent(
		saleor,
		{
			lines: intent.lines,
			...(Object.keys(buyerRest).length > 0 && { buyer: buyerRest }),
			...(intent.codes && { codes: intent.codes }),
		},
		"create",
	);
	if (!applied.ok) return commerceErrorReply(ctx.version, applied.error);
	return renderCart(ctx, applied.value.saleor, {
		messages: applied.value.messages,
		state: applied.value.state,
		status: 201,
	});
}

export async function getUcpCart(ctx: UcpCartContext, id: string): Promise<UcpReply> {
	const loaded = await loadCart(ctx, id);
	return loaded.ok ? renderCart(ctx, loaded.saleor) : loaded.reply;
}

export async function updateUcpCart(ctx: UcpCartContext, id: string, body: unknown): Promise<UcpReply> {
	const loaded = await loadCart(ctx, id);
	if (!loaded.ok) return loaded.reply;
	const { saleor } = loaded;
	// A converted cart reflects its checkout; while that checkout is being
	// completed nothing may change the amount being charged (SEC-06).
	if (loaded.locked) return { ...renderCart(ctx, saleor, { messages: [COMPLETING()] }), replayable: false };
	if (await isCheckoutPaymentHeld(saleor)) {
		return { ...renderCart(ctx, saleor, { messages: [PAID()] }), replayable: false };
	}

	const parsed = parseCartBody(ctx, body, "update");
	if (!parsed.ok) return renderCart(ctx, saleor, { messages: [invalid(parsed.path, parsed.reason)] });
	const intent = parsed.value;

	// Under the mutation lock, so a completion of the converted checkout
	// cannot interleave with this change (adversarial review, finding 5).
	const run = await withCheckoutMutationLock(saleor.id, () => applyIntent(saleor, intent, "update"));
	if (!run.ok) {
		const message = run.reason === "completing" ? COMPLETING() : BUSY();
		return { ...renderCart(ctx, saleor, { messages: [message] }), replayable: false };
	}
	const applied = run.value;
	if (!applied.ok) return commerceErrorReply(ctx.version, applied.error);
	return renderCart(ctx, applied.value.saleor, {
		messages: applied.value.messages,
		state: applied.value.state,
	});
}

/**
 * Cancel returns the cart as it was (cart.md "Cancel Cart"); afterwards the
 * cart is `not_found`. An unconverted cart is canceled in the core, so no
 * channel can use the Saleor checkout; a converted cart only loses its cart
 * side and its checkout carries on.
 */
export async function cancelUcpCart(ctx: UcpCartContext, id: string): Promise<UcpReply> {
	const loaded = await loadCart(ctx, id);
	if (!loaded.ok) return loaded.reply;
	const { saleor } = loaded;
	if (loaded.locked) return renderCart(ctx, saleor, { messages: [COMPLETING()] });

	if (isConvertedCart(saleor)) {
		const mark = await updateCheckoutMetadata(saleor.id, [canceledMarker()]);
		if (!mark.ok || mark.value.errors.length > 0) {
			return commerceErrorReply(ctx.version, { kind: "upstream", message: "cart cancel failed" });
		}
		return renderCart(ctx, saleor);
	}
	const canceled = await cancelCheckout(saleor.id, ctx.caller);
	if (!canceled.ok) {
		return canceled.error.kind === "conflict"
			? renderCart(ctx, saleor, { messages: [COMPLETING()] })
			: commerceErrorReply(ctx.version, canceled.error);
	}
	return renderCart(ctx, saleor);
}
