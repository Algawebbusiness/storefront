/**
 * UCP-side state of a checkout that Saleor has no field for.
 *
 *  - On the live Saleor checkout, one metadata item `ucp.checkout` (JSON):
 *    the fulfillment method / destination ids the platform chose (echoed back
 *    so `selected_destination_id` keeps matching), buyer name and phone (a
 *    Saleor checkout only stores the e-mail), the submitted discount codes
 *    (replacement semantics need the previous set) and the cancel flag
 *    (Saleor has no checkout cancel).
 *  - After completion Saleor deletes the checkout, but UCP requires
 *    `GET /checkout-sessions/{id}` to keep answering `completed` with the
 *    order (and a repeated complete to be refused). The final checkout is
 *    stored in the durable store under the canonical id, with the ownership
 *    facts needed to re-check the caller.
 */
import type { Checkout } from "@/lib/commerce/model/checkout";
import type { MetadataItem } from "@/lib/commerce/services/checkout";
import { getStore } from "@/lib/store";
import { isRecord } from "../wire";

export const UCP_CHECKOUT_METADATA_KEY = "ucp.checkout";

export interface UcpCheckoutState {
	method_id?: string;
	destination_id?: string;
	buyer?: { first_name?: string; last_name?: string; phone_number?: string };
	/** Discount codes as last submitted (replacement semantics). */
	codes?: string[];
	canceled?: boolean;
}

function stringOrUndefined(value: unknown, max = 256): string | undefined {
	return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

/** Read the UCP state from checkout metadata; unknown or malformed members are dropped. */
export function readUcpState(metadata: ReadonlyArray<{ key: string; value: string }>): UcpCheckoutState {
	const raw = metadata.find((m) => m.key === UCP_CHECKOUT_METADATA_KEY)?.value;
	if (!raw) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return {};
	}
	if (!isRecord(parsed)) return {};
	const state: UcpCheckoutState = {};
	const methodId = stringOrUndefined(parsed.method_id, 128);
	if (methodId) state.method_id = methodId;
	const destinationId = stringOrUndefined(parsed.destination_id, 128);
	if (destinationId) state.destination_id = destinationId;
	if (isRecord(parsed.buyer)) {
		const buyer: NonNullable<UcpCheckoutState["buyer"]> = {};
		for (const field of ["first_name", "last_name", "phone_number"] as const) {
			const value = stringOrUndefined(parsed.buyer[field], 128);
			if (value) buyer[field] = value;
		}
		if (Object.keys(buyer).length > 0) state.buyer = buyer;
	}
	if (Array.isArray(parsed.codes)) {
		state.codes = parsed.codes
			.filter((c): c is string => typeof c === "string" && c.length <= 64)
			.slice(0, 10);
	}
	if (parsed.canceled === true) state.canceled = true;
	return state;
}

export function ucpStateMetadataItem(state: UcpCheckoutState): MetadataItem {
	return { key: UCP_CHECKOUT_METADATA_KEY, value: JSON.stringify(state) };
}

// ── Completed checkouts ─────────────────────────────────────────────────────

/** How long a completed checkout stays readable (UCP order follow-up window). */
const FINAL_RECORD_TTL_S = 30 * 24 * 60 * 60;

export interface FinalCheckoutRecord {
	/** Ownership facts of the Saleor checkout at completion (`ownsCheckout` input). */
	owner: { email: string | null; metadata: MetadataItem[] };
	checkout: Checkout;
	ucp: UcpCheckoutState;
}

function finalKey(id: string): string {
	return `ucp:checkout-final:${id}`;
}

export async function saveFinalCheckout(id: string, record: FinalCheckoutRecord): Promise<void> {
	await getStore().set(finalKey(id), JSON.stringify(record), FINAL_RECORD_TTL_S);
}

export async function loadFinalCheckout(id: string): Promise<FinalCheckoutRecord | null> {
	const raw = await getStore().get(finalKey(id));
	if (raw === null) return null;
	try {
		const record = JSON.parse(raw) as FinalCheckoutRecord;
		return isRecord(record) && isRecord(record.checkout) && isRecord(record.owner) ? record : null;
	} catch {
		return null;
	}
}
