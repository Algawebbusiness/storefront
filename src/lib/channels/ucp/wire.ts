/**
 * UCP wire helpers shared by every version module (channel-architecture §5:
 * version modules never import each other; what both releases encode the
 * same way lives here).
 *
 * Line items, totals, links, buyer, postal addresses and messages are
 * identical in 2026-04-08 and 2026-08-25 (only schema `$id` paths moved).
 * Fulfillment differs and lives in `v<version>/fulfillment.ts`.
 */
import type { Address, CheckoutState, LineItem, TotalLine } from "@/lib/commerce/model/checkout";
import type { Link } from "@/lib/commerce/model/link";
import type { SaleorAddressInput } from "@/lib/commerce/services/checkout";

export type UcpCheckoutStatus =
	| "incomplete"
	| "requires_escalation"
	| "ready_for_complete"
	| "complete_in_progress"
	| "completed"
	| "canceled";

export interface UcpTotal {
	type: string;
	amount: number;
	display_text?: string;
}

export interface UcpLineItem {
	id: string;
	item: { id: string; title: string; price: number; image_url?: string };
	quantity: number;
	totals: UcpTotal[];
}

export interface UcpLink {
	type: string;
	url: string;
	title?: string;
}

export interface UcpPostalAddress {
	street_address?: string;
	extended_address?: string;
	address_locality?: string;
	address_region?: string;
	address_country?: string;
	postal_code?: string;
	first_name?: string;
	last_name?: string;
	phone_number?: string;
}

export interface UcpBuyer {
	email?: string;
	first_name?: string;
	last_name?: string;
	phone_number?: string;
}

const STATUS: Record<CheckoutState, UcpCheckoutStatus> = {
	incomplete: "incomplete",
	needs_buyer: "requires_escalation",
	ready: "ready_for_complete",
	completing: "complete_in_progress",
	completed: "completed",
	canceled: "canceled",
};

export function ucpStatus(state: CheckoutState): UcpCheckoutStatus {
	return STATUS[state];
}

const SUBTRACTIVE = new Set(["discount", "items_discount"]);

function signed(line: TotalLine): UcpTotal {
	const amount = SUBTRACTIVE.has(line.kind) ? -Math.abs(line.amount) : line.amount;
	return { type: line.kind, amount, ...(line.label && { display_text: line.label }) };
}

/**
 * Canonical totals → UCP totals, with the spec's rendering invariant
 * enforced: `sum(non-total entries) == total` (checkout, "Totals →
 * Verification"; platforms must not complete a checkout whose totals do not
 * add up). Subtractive types are negative.
 *
 * Saleor prices are usually tax-inclusive, so the `tax` line is informational
 * and adding it would double-count; and an order-level voucher may already be
 * folded into the subtotal. The first arrangement that adds up wins:
 *
 *  1. every line as given (tax-exclusive pricing);
 *  2. without the tax line (tax-inclusive pricing);
 *  3. discount already inside the subtotal: subtotal restated before discount;
 *  4. otherwise an explicit `adjustment` line carries the difference.
 *
 * Zero-amount discount lines are dropped (the schema requires them < 0).
 */
export function serializeTotals(totals: readonly TotalLine[]): UcpTotal[] {
	const lines = totals.filter((t) => !(SUBTRACTIVE.has(t.kind) && t.amount === 0));
	const total = lines.find((t) => t.kind === "total")?.amount ?? 0;
	const body = lines.filter((t) => t.kind !== "total").map(signed);
	const sum = (entries: UcpTotal[]) => entries.reduce((acc, e) => acc + e.amount, 0);
	const withTotal = (entries: UcpTotal[]) => [...entries, { type: "total", amount: total }];

	if (sum(body) === total) return withTotal(body);
	const noTax = body.filter((e) => e.type !== "tax");
	if (sum(noTax) === total) return withTotal(noTax);

	const discounts = noTax.filter((e) => SUBTRACTIVE.has(e.type)).reduce((acc, e) => acc + e.amount, 0);
	if (discounts !== 0) {
		const restated = noTax.map((e) => (e.type === "subtotal" ? { ...e, amount: e.amount - discounts } : e));
		if (sum(restated) === total) return withTotal(restated);
	}
	const diff = total - sum(noTax);
	return withTotal([...noTax, { type: "adjustment", display_text: "Rounding adjustment", amount: diff }]);
}

/** Canonical line item → UCP line item. `item.id` is the Saleor variant id (what agents send back). */
export function serializeLineItem(line: LineItem): UcpLineItem {
	const title =
		line.variantTitle && line.variantTitle !== line.title
			? `${line.title} – ${line.variantTitle}`
			: line.title;
	const amount = line.totals.find((t) => t.kind === "total")?.amount ?? line.unitPrice.amount * line.quantity;
	return {
		id: line.id,
		item: {
			id: line.variantId,
			title,
			price: line.unitPrice.amount,
			...(line.imageUrl && isAbsoluteUrl(line.imageUrl) && { image_url: line.imageUrl }),
		},
		quantity: line.quantity,
		totals: [
			{ type: "subtotal", amount },
			{ type: "total", amount },
		],
	};
}

export function serializeLinks(links: readonly Link[]): UcpLink[] {
	return links.map((l) => ({ type: l.kind, url: l.url, ...(l.title && { title: l.title }) }));
}

/** Canonical address → UCP postal address. */
export function toPostalAddress(address: Address): UcpPostalAddress {
	return {
		street_address: address.line1,
		...(address.line2 && { extended_address: address.line2 }),
		address_locality: address.city,
		...(address.region && { address_region: address.region }),
		address_country: address.country,
		postal_code: address.postalCode,
		...(address.firstName && { first_name: address.firstName }),
		...(address.lastName && { last_name: address.lastName }),
		...(address.phone && { phone_number: address.phone }),
	};
}

export type FieldResult<T> = { ok: true; value: T } | { ok: false; path: string; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown, path: string, max = 256): FieldResult<string | undefined> {
	if (value === undefined || value === null) return { ok: true, value: undefined };
	if (typeof value !== "string") return { ok: false, path, reason: "must be a string" };
	const trimmed = value.trim();
	if (trimmed.length > max) return { ok: false, path, reason: `must be at most ${max} characters` };
	return { ok: true, value: trimmed.length > 0 ? trimmed : undefined };
}

/**
 * UCP postal address → Saleor address input. Street, locality, postal code
 * and an ISO 3166-1 alpha-2 country are required to ship.
 */
export function fromPostalAddress(value: unknown, path: string): FieldResult<SaleorAddressInput> {
	if (!isRecord(value)) return { ok: false, path, reason: "must be an object" };
	const fields: Array<[keyof UcpPostalAddress, number]> = [
		["street_address", 256],
		["extended_address", 256],
		["address_locality", 128],
		["address_region", 128],
		["address_country", 2],
		["postal_code", 32],
		["first_name", 128],
		["last_name", 128],
		["phone_number", 32],
	];
	const out: Partial<Record<keyof UcpPostalAddress, string>> = {};
	for (const [name, max] of fields) {
		const r = optionalString(value[name], `${path}.${name}`, max);
		if (!r.ok) return r;
		if (r.value !== undefined) out[name] = r.value;
	}
	for (const required of ["street_address", "address_locality", "postal_code", "address_country"] as const) {
		if (!out[required]) return { ok: false, path: `${path}.${required}`, reason: "is required" };
	}
	const country = out.address_country!.toUpperCase();
	if (!/^[A-Z]{2}$/.test(country)) {
		return { ok: false, path: `${path}.address_country`, reason: "must be an ISO 3166-1 alpha-2 code" };
	}
	return {
		ok: true,
		value: {
			streetAddress1: out.street_address!,
			...(out.extended_address && { streetAddress2: out.extended_address }),
			city: out.address_locality!,
			...(out.address_region && { countryArea: out.address_region }),
			postalCode: out.postal_code!,
			country,
			...(out.first_name && { firstName: out.first_name }),
			...(out.last_name && { lastName: out.last_name }),
			...(out.phone_number && { phone: out.phone_number }),
		},
	};
}

/** UCP buyer → validated buyer fields. */
export function parseBuyer(value: unknown, path = "$.buyer"): FieldResult<UcpBuyer | undefined> {
	if (value === undefined || value === null) return { ok: true, value: undefined };
	if (!isRecord(value)) return { ok: false, path, reason: "must be an object" };
	const out: UcpBuyer = {};
	for (const [name, max] of [
		["email", 254],
		["first_name", 128],
		["last_name", 128],
		["phone_number", 32],
	] as const) {
		const r = optionalString(value[name], `${path}.${name}`, max);
		if (!r.ok) return r;
		if (r.value !== undefined) out[name] = r.value;
	}
	if (out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email)) {
		return { ok: false, path: `${path}.email`, reason: "is not an e-mail address" };
	}
	return { ok: true, value: out };
}

// ── Fulfillment intent (request side, shared by both releases) ──────────────

/** A platform-authored shipping destination, validated. */
export interface DestinationIntent {
	id: string;
	address: SaleorAddressInput;
}

/**
 * What a platform asked for in `fulfillment.methods[0]`. The applier resolves
 * `selectedDestinationId` against `destinations` and the destination already
 * stored on the checkout.
 */
export interface FulfillmentIntent {
	/** Platform's method id, echoed back in responses. */
	methodId?: string;
	destinations: DestinationIntent[];
	/** `undefined` = not sent; `null` = explicitly cleared. */
	selectedDestinationId?: string | null;
	selectedOptionId?: string | null;
}

const ID_PATTERN = /^[\x21-\x7e]{1,128}$/;

function optionalId(value: unknown, path: string): FieldResult<string | null | undefined> {
	if (value === undefined) return { ok: true, value: undefined };
	if (value === null) return { ok: true, value: null };
	if (typeof value !== "string" || !ID_PATTERN.test(value)) {
		return { ok: false, path, reason: "must be a printable identifier of at most 128 characters" };
	}
	return { ok: true, value };
}

/**
 * Parse `fulfillment` from a create or update body. One shipping method is
 * supported: Saleor ships a checkout to one address with one delivery method.
 * `checkDestination` applies the release-specific destination rules (the
 * 2026-08-25 `type` discriminator) before the shared postal-address checks.
 */
export function parseFulfillmentIntent(
	value: unknown,
	checkDestination: (destination: Record<string, unknown>, path: string) => FieldResult<true>,
): FieldResult<FulfillmentIntent | undefined> {
	if (value === undefined || value === null) return { ok: true, value: undefined };
	if (!isRecord(value)) return { ok: false, path: "$.fulfillment", reason: "must be an object" };
	const methods = value.methods;
	if (methods === undefined) return { ok: true, value: undefined };
	if (!Array.isArray(methods))
		return { ok: false, path: "$.fulfillment.methods", reason: "must be an array" };
	if (methods.length === 0) return { ok: true, value: undefined };
	if (methods.length > 1) {
		return { ok: false, path: "$.fulfillment.methods", reason: "only one fulfillment method is supported" };
	}
	const base = "$.fulfillment.methods[0]";
	const method = methods[0];
	if (!isRecord(method)) return { ok: false, path: base, reason: "must be an object" };
	if (method.type !== undefined && method.type !== "shipping") {
		return { ok: false, path: `${base}.type`, reason: "only shipping is offered" };
	}
	const methodId = optionalId(method.id, `${base}.id`);
	if (!methodId.ok) return methodId;

	const destinations: DestinationIntent[] = [];
	if (method.destinations !== undefined && method.destinations !== null) {
		if (!Array.isArray(method.destinations)) {
			return { ok: false, path: `${base}.destinations`, reason: "must be an array" };
		}
		if (method.destinations.length > 10) {
			return { ok: false, path: `${base}.destinations`, reason: "at most 10 destinations" };
		}
		for (const [index, raw] of method.destinations.entries()) {
			const path = `${base}.destinations[${index}]`;
			if (!isRecord(raw)) return { ok: false, path, reason: "must be an object" };
			const checked = checkDestination(raw, path);
			if (!checked.ok) return checked;
			const id = optionalId(raw.id, `${path}.id`);
			if (!id.ok) return id;
			const address = fromPostalAddress(raw, path);
			if (!address.ok) return address;
			destinations.push({ id: id.value ?? `dest_${index + 1}`, address: address.value });
		}
	}

	const selectedDestinationId = optionalId(method.selected_destination_id, `${base}.selected_destination_id`);
	if (!selectedDestinationId.ok) return selectedDestinationId;

	let selectedOptionId: string | null | undefined;
	if (method.groups !== undefined && method.groups !== null) {
		if (!Array.isArray(method.groups))
			return { ok: false, path: `${base}.groups`, reason: "must be an array" };
		if (method.groups.length > 1) {
			return { ok: false, path: `${base}.groups`, reason: "one fulfillment group per method" };
		}
		const group = method.groups[0];
		if (group !== undefined) {
			if (!isRecord(group)) return { ok: false, path: `${base}.groups[0]`, reason: "must be an object" };
			const option = optionalId(group.selected_option_id, `${base}.groups[0].selected_option_id`);
			if (!option.ok) return option;
			selectedOptionId = option.value;
		}
	}

	return {
		ok: true,
		value: {
			...(methodId.value && { methodId: methodId.value }),
			destinations,
			...(selectedDestinationId.value !== undefined && {
				selectedDestinationId: selectedDestinationId.value,
			}),
			...(selectedOptionId !== undefined && { selectedOptionId }),
		},
	};
}

/** "Arrives in 2–4 business days" from canonical option timing; undefined when unknown. */
export function deliveryWindowText(minDays?: number, maxDays?: number): string | undefined {
	if (minDays === undefined && maxDays === undefined) return undefined;
	if (minDays !== undefined && maxDays !== undefined && minDays !== maxDays) {
		return `Arrives in ${minDays}–${maxDays} business days`;
	}
	const days = maxDays ?? minDays!;
	return `Arrives in ${days} business ${days === 1 ? "day" : "days"}`;
}

function isAbsoluteUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === "https:" || url.protocol === "http:";
	} catch {
		return false;
	}
}

export { isRecord };
