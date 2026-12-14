/**
 * UCP checkout request bodies → validated intents for the commerce core.
 *
 * The parsers are strict about the members they act on and ignore the rest:
 * response-only members a platform echoes back (`id`, `status`, `totals`,
 * `ucp`, …, all `ucp_request: omit` in the schema) are never adopted, and
 * `context`, `signals` and `attribution` carry nothing Saleor can use yet.
 * A failure names the JSONPath of the offending member.
 */
import type { SaleorAddressInput } from "@/lib/commerce/services/checkout";
import {
	type FieldResult,
	type FulfillmentIntent,
	fromPostalAddress,
	isRecord,
	parseBuyer,
	type UcpBuyer,
} from "../wire";
import type { UcpVersion } from "../versions";
import { parseFulfillment as parseFulfillment0408 } from "../v2026-04-08/fulfillment";
import { parseFulfillment as parseFulfillment0825 } from "../v2026-08-25/fulfillment";

export const MAX_LINE_ITEMS = 100;
export const MAX_QUANTITY = 10_000;
export const MAX_DISCOUNT_CODES = 10;

export interface LineIntent {
	/** Existing line id (update only); absent for a new line. */
	id?: string;
	variantId: string;
	quantity: number;
}

export interface CheckoutIntent {
	lines: LineIntent[];
	buyer?: UcpBuyer;
	fulfillment?: FulfillmentIntent;
	/** `discounts.codes`; `undefined` = not sent (unchanged), `[]` = clear. */
	codes?: string[];
	/** Billing address of the selected payment instrument, when sent. */
	billingAddress?: SaleorAddressInput;
}

export interface PaymentInstrumentIntent {
	id: string;
	handlerId: string;
	type: string;
	credential: { type: string; token: string };
	billingAddress?: SaleorAddressInput;
}

type Result<T> = FieldResult<T>;

const IDENTIFIER = /^[\x21-\x7e]{1,256}$/;

function fail(path: string, reason: string): { ok: false; path: string; reason: string } {
	return { ok: false, path, reason };
}

function parseLines(value: unknown, mode: "create" | "update"): Result<LineIntent[]> {
	if (!Array.isArray(value)) return fail("$.line_items", "must be an array");
	if (value.length === 0) return fail("$.line_items", "must contain at least one item");
	if (value.length > MAX_LINE_ITEMS) return fail("$.line_items", `at most ${MAX_LINE_ITEMS} line items`);
	const lines: LineIntent[] = [];
	for (const [index, raw] of value.entries()) {
		const path = `$.line_items[${index}]`;
		if (!isRecord(raw)) return fail(path, "must be an object");
		if (!isRecord(raw.item)) return fail(`${path}.item`, "must be an object");
		const variantId = raw.item.id;
		if (typeof variantId !== "string" || !IDENTIFIER.test(variantId)) {
			return fail(`${path}.item.id`, "must be a product identifier");
		}
		const quantity = raw.quantity;
		if (
			typeof quantity !== "number" ||
			!Number.isInteger(quantity) ||
			quantity < 1 ||
			quantity > MAX_QUANTITY
		) {
			return fail(`${path}.quantity`, `must be an integer from 1 to ${MAX_QUANTITY}`);
		}
		let id: string | undefined;
		if (mode === "update" && raw.id !== undefined && raw.id !== null) {
			if (typeof raw.id !== "string" || !IDENTIFIER.test(raw.id))
				return fail(`${path}.id`, "must be a line identifier");
			id = raw.id;
		}
		lines.push({ ...(id && { id }), variantId, quantity });
	}
	return { ok: true, value: lines };
}

/** `discounts.codes`: replacement semantics, case-insensitive de-duplication. */
export function parseDiscountCodes(value: unknown): Result<string[] | undefined> {
	if (value === undefined || value === null) return { ok: true, value: undefined };
	if (!isRecord(value)) return fail("$.discounts", "must be an object");
	if (value.codes === undefined || value.codes === null) return { ok: true, value: undefined };
	if (!Array.isArray(value.codes)) return fail("$.discounts.codes", "must be an array");
	if (value.codes.length > MAX_DISCOUNT_CODES) {
		return fail("$.discounts.codes", `at most ${MAX_DISCOUNT_CODES} codes`);
	}
	const seen = new Set<string>();
	const codes: string[] = [];
	for (const [index, code] of value.codes.entries()) {
		if (typeof code !== "string" || code.trim().length === 0 || code.length > 64) {
			return fail(`$.discounts.codes[${index}]`, "must be a code of at most 64 characters");
		}
		const trimmed = code.trim();
		const key = trimmed.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		codes.push(trimmed);
	}
	return { ok: true, value: codes };
}

function selectedInstrument(
	payment: unknown,
): Result<{ index: number; value: Record<string, unknown> } | undefined> {
	if (payment === undefined || payment === null) return { ok: true, value: undefined };
	if (!isRecord(payment)) return fail("$.payment", "must be an object");
	const instruments = payment.instruments;
	if (instruments === undefined || instruments === null) return { ok: true, value: undefined };
	if (!Array.isArray(instruments)) return fail("$.payment.instruments", "must be an array");
	if (instruments.length > 10) return fail("$.payment.instruments", "at most 10 instruments");
	if (instruments.length === 0) return { ok: true, value: undefined };
	const index = Math.max(
		0,
		instruments.findIndex((i) => isRecord(i) && i.selected === true),
	);
	const value = instruments[index];
	if (!isRecord(value)) return fail(`$.payment.instruments[${index}]`, "must be an object");
	return { ok: true, value: { index, value } };
}

function parseBilling(payment: unknown): Result<SaleorAddressInput | undefined> {
	const selected = selectedInstrument(payment);
	if (!selected.ok) return selected;
	const billing = selected.value?.value.billing_address;
	if (billing === undefined || billing === null) return { ok: true, value: undefined };
	return fromPostalAddress(billing, `$.payment.instruments[${selected.value!.index}].billing_address`);
}

/** Create (`POST /checkout-sessions`) or update (`PUT /checkout-sessions/{id}`) body. */
export function parseCheckoutBody(
	version: UcpVersion,
	body: unknown,
	mode: "create" | "update",
	active: { fulfillment: boolean; discount: boolean },
): Result<CheckoutIntent> {
	if (!isRecord(body)) return fail("$", "must be a JSON object");
	const lines = parseLines(body.line_items, mode);
	if (!lines.ok) return lines;
	const buyer = parseBuyer(body.buyer);
	if (!buyer.ok) return buyer;

	let fulfillment: FulfillmentIntent | undefined;
	if (active.fulfillment) {
		const parsed =
			version === "2026-08-25"
				? parseFulfillment0825(body.fulfillment)
				: parseFulfillment0408(body.fulfillment);
		if (!parsed.ok) return parsed;
		fulfillment = parsed.value;
	}

	let codes: string[] | undefined;
	if (active.discount) {
		const parsed = parseDiscountCodes(body.discounts);
		if (!parsed.ok) return parsed;
		codes = parsed.value;
	}

	const billing = parseBilling(body.payment);
	if (!billing.ok) return billing;

	return {
		ok: true,
		value: {
			lines: lines.value,
			...(buyer.value && Object.keys(buyer.value).length > 0 && { buyer: buyer.value }),
			...(fulfillment && { fulfillment }),
			...(codes !== undefined && { codes }),
			...(billing.value && { billingAddress: billing.value }),
		},
	};
}

/** `cart_id` of a create body, when sent (cart-to-checkout conversion). */
export function parseCartId(body: unknown): Result<string | undefined> {
	if (!isRecord(body) || body.cart_id === undefined) return { ok: true, value: undefined };
	if (typeof body.cart_id !== "string" || !IDENTIFIER.test(body.cart_id)) {
		return fail("$.cart_id", "must be a cart id");
	}
	return { ok: true, value: body.cart_id };
}

/**
 * Create body that converts a cart (cart.md "Cart-to-Checkout Conversion"):
 * the cart supplies line items, buyer and discount codes, and overlapping
 * members of the payload are ignored. Only fulfillment, which a cart does not
 * have, is taken from the payload.
 */
export function parseConversionBody(
	version: UcpVersion,
	body: unknown,
	active: { fulfillment: boolean },
): Result<Pick<CheckoutIntent, "fulfillment">> {
	if (!isRecord(body) || !active.fulfillment || body.fulfillment === undefined)
		return { ok: true, value: {} };
	const parsed =
		version === "2026-08-25"
			? parseFulfillment0825(body.fulfillment)
			: parseFulfillment0408(body.fulfillment);
	if (!parsed.ok) return parsed;
	return { ok: true, value: parsed.value ? { fulfillment: parsed.value } : {} };
}

/** Complete (`POST /checkout-sessions/{id}/complete`) body: the instrument to charge. */
export function parseCompleteBody(body: unknown): Result<PaymentInstrumentIntent> {
	if (!isRecord(body)) return fail("$", "must be a JSON object");
	if (!isRecord(body.payment)) return fail("$.payment", "is required");
	const selected = selectedInstrument(body.payment);
	if (!selected.ok) return selected;
	if (!selected.value) return fail("$.payment.instruments", "must contain the instrument to charge");
	const { index, value } = selected.value;
	const path = `$.payment.instruments[${index}]`;
	const str = (v: unknown, max = 256) => typeof v === "string" && v.length > 0 && v.length <= max;
	if (!str(value.id, 128)) return fail(`${path}.id`, "is required");
	if (!str(value.handler_id, 128)) return fail(`${path}.handler_id`, "is required");
	if (!str(value.type, 64)) return fail(`${path}.type`, "is required");
	if (!isRecord(value.credential)) return fail(`${path}.credential`, "is required");
	if (!str(value.credential.type, 64)) return fail(`${path}.credential.type`, "is required");
	if (!str(value.credential.token, 4096)) return fail(`${path}.credential.token`, "is required");
	let billingAddress: SaleorAddressInput | undefined;
	if (value.billing_address !== undefined && value.billing_address !== null) {
		const billing = fromPostalAddress(value.billing_address, `${path}.billing_address`);
		if (!billing.ok) return billing;
		billingAddress = billing.value;
	}
	return {
		ok: true,
		value: {
			id: value.id as string,
			handlerId: value.handler_id as string,
			type: value.type as string,
			credential: { type: value.credential.type as string, token: value.credential.token as string },
			...(billingAddress && { billingAddress }),
		},
	};
}
