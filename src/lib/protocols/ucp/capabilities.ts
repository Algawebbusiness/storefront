/**
 * UCP capability definitions and capability negotiation.
 *
 * Capability definitions are enumerated objects (not bare strings) so that A4/A5
 * can extend the set with `dev.ucp.shopping.cart` / `.catalog` by adding entries
 * to ALL_BUSINESS_CAPABILITIES. Both `profile-builder.ts` and the negotiation
 * helpers below read from the same source of truth.
 *
 * When a UCP agent connects, it provides its profile URL. We fetch the agent's
 * profile, extract its capabilities, and compute the intersection with our own
 * — the "negotiated" set used for the session. Agent profiles are cached in
 * memory with a 1-hour TTL.
 */

import { safeFetch } from "@/lib/commerce/identity/outbound-fetch";
import type { UcpResponseMeta } from "./types";

/** Default UCP spec version. Override via UCP_VERSION env var. */
export const UCP_VERSION = process.env.UCP_VERSION || "2026-04-08";

/** Base URL for the UCP specification documents. */
export const UCP_SPEC_BASE = `https://ucp.dev/${UCP_VERSION}/specification`;

/** Base URL for the UCP JSON schemas. */
export const UCP_SCHEMA_BASE = `https://ucp.dev/${UCP_VERSION}`;

/**
 * Static description of a UCP capability supported by this storefront.
 *
 * `spec` and `schema` are URL fragments appended to UCP_SPEC_BASE / UCP_SCHEMA_BASE
 * — they intentionally don't include the version, so a single bump of UCP_VERSION
 * propagates to every capability.
 */
export interface CapabilityDef {
	id: string;
	spec: string;
	schema: string;
	extends?: string;
}

export const SHOPPING_CHECKOUT: CapabilityDef = {
	id: "dev.ucp.shopping.checkout",
	spec: "checkout",
	schema: "schemas/shopping/checkout.json",
};

export const SHOPPING_FULFILLMENT: CapabilityDef = {
	id: "dev.ucp.shopping.fulfillment",
	spec: "fulfillment",
	schema: "schemas/shopping/fulfillment.json",
	extends: SHOPPING_CHECKOUT.id,
};

export const SHOPPING_DISCOUNT: CapabilityDef = {
	id: "dev.ucp.shopping.discount",
	spec: "discount",
	schema: "schemas/shopping/discount.json",
	extends: SHOPPING_CHECKOUT.id,
};

/**
 * Cart capability — agent-built shopping cart prior to `checkout-session/complete`.
 * Maps onto Saleor `Checkout` in the pre-complete state. Added in Phase A4.
 */
export const SHOPPING_CART: CapabilityDef = {
	id: "dev.ucp.shopping.cart",
	spec: "cart",
	schema: "schemas/shopping/cart.json",
};

/**
 * Catalog capability — agent-facing product search, detail and category listing.
 * Coexists with the MCP `search_products` tool (REST + MCP transports advertised
 * side by side in the profile). Added in Phase A5.
 */
export const SHOPPING_CATALOG: CapabilityDef = {
	id: "dev.ucp.shopping.catalog",
	spec: "catalog",
	schema: "schemas/shopping/catalog.json",
};

/**
 * Returns capability — OAuth-scoped agent can initiate an order return / refund
 * on behalf of a customer. Added in Phase C1. The accompanying REST endpoint
 * lives at `POST /api/ucp/rest/orders/:id/return` and requires the `order.return`
 * agent scope plus a customer-bound OAuth token.
 */
export const SHOPPING_RETURNS: CapabilityDef = {
	id: "dev.ucp.shopping.returns",
	spec: "returns",
	schema: "schemas/shopping/returns.json",
	extends: SHOPPING_CHECKOUT.id,
};

/**
 * Loyalty capability — agent applies gift cards, vouchers, or membership
 * points to a cart. Added in Phase C10. Backed by Saleor's checkoutAddPromoCode
 * mutation (gift cards and vouchers share the endpoint).
 */
export const SHOPPING_LOYALTY: CapabilityDef = {
	id: "dev.ucp.shopping.loyalty",
	spec: "loyalty",
	schema: "schemas/shopping/loyalty.json",
	extends: SHOPPING_DISCOUNT.id,
};

/** All capabilities advertised in /.well-known/ucp. */
export const ALL_BUSINESS_CAPABILITIES: readonly CapabilityDef[] = [
	SHOPPING_CHECKOUT,
	SHOPPING_FULFILLMENT,
	SHOPPING_DISCOUNT,
	SHOPPING_CART,
	SHOPPING_CATALOG,
	SHOPPING_RETURNS,
	SHOPPING_LOYALTY,
];

/** Map of capability ID → versions, derived from ALL_BUSINESS_CAPABILITIES. */
const BUSINESS_CAPABILITIES: Record<string, Array<{ version: string }>> = Object.fromEntries(
	ALL_BUSINESS_CAPABILITIES.map((c) => [c.id, [{ version: UCP_VERSION }]]),
);

/** Cached agent profile entry */
interface CachedProfile {
	capabilities: Record<string, Array<{ version: string }>>;
	expiresAt: number;
}

/**
 * Bounded in-memory cache for agent profiles (SEC-02): successful fetches live
 * 1 h, failures only 60 s (a transient error must not disable negotiation for
 * an hour), and the map holds at most `PROFILE_CACHE_MAX` entries (oldest
 * evicted first), so unique `profile=` URLs cannot grow memory without limit.
 */
const agentProfileCache = new Map<string, CachedProfile>();
const CACHE_TTL_MS = 60 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const PROFILE_CACHE_MAX = 500;
/** Longer `profile=` values are ignored outright (never fetched, never cached). */
const MAX_PROFILE_URL_LENGTH = 2048;
/** A UCP profile is a small JSON document. */
const MAX_PROFILE_BYTES = 64 * 1024;

/**
 * Fetch an agent's UCP profile and extract capabilities.
 *
 * SECURITY (SSRF, CWE-918 — SEC-02): the URL comes straight from the caller's
 * `UCP-Agent` header, so it goes through `safeFetch` (https only, no internal
 * literal, resolved addresses checked at connect time, no redirects, 5 s
 * timeout, 64 KiB cap). Returns `null` on any failure.
 */
async function fetchAgentCapabilities(
	profileUrl: string,
): Promise<Record<string, Array<{ version: string }>> | null> {
	try {
		const res = await safeFetch(profileUrl, {
			headers: { Accept: "application/json" },
			timeoutMs: 5000,
			maxResponseBytes: MAX_PROFILE_BYTES,
		});
		if (!res.ok) return null;
		const profile = (await res.json()) as {
			ucp?: { capabilities?: Record<string, Array<{ version: string }>> };
		};
		const caps = profile.ucp?.capabilities;
		return caps && typeof caps === "object" ? caps : {};
	} catch {
		return null;
	}
}

/** Get agent capabilities, using cache if available */
async function getAgentCapabilities(profileUrl: string): Promise<Record<string, Array<{ version: string }>>> {
	if (profileUrl.length > MAX_PROFILE_URL_LENGTH) return {};

	const cached = agentProfileCache.get(profileUrl);
	if (cached && Date.now() < cached.expiresAt) {
		return cached.capabilities;
	}

	const fetched = await fetchAgentCapabilities(profileUrl);
	const capabilities = fetched ?? {};

	agentProfileCache.delete(profileUrl);
	agentProfileCache.set(profileUrl, {
		capabilities,
		expiresAt: Date.now() + (fetched ? CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS),
	});
	while (agentProfileCache.size > PROFILE_CACHE_MAX) {
		const oldest = agentProfileCache.keys().next().value;
		if (oldest === undefined) break;
		agentProfileCache.delete(oldest);
	}

	return capabilities;
}

/** Test helper: current number of cached agent profiles. */
export function _agentProfileCacheSize(): number {
	return agentProfileCache.size;
}

/** Test helper: drop all cached agent profiles. */
export function _resetAgentProfileCache(): void {
	agentProfileCache.clear();
}

/**
 * Negotiate capabilities between agent and business.
 *
 * Returns the intersection of capabilities supported by both sides.
 * If no agent profile URL is provided, returns all business capabilities.
 */
export async function negotiateCapabilities(
	agentProfileUrl?: string,
): Promise<Record<string, Array<{ version: string }>>> {
	if (!agentProfileUrl) {
		return BUSINESS_CAPABILITIES;
	}

	const agentCaps = await getAgentCapabilities(agentProfileUrl);

	const negotiated: Record<string, Array<{ version: string }>> = {};

	for (const [capName, businessVersions] of Object.entries(BUSINESS_CAPABILITIES)) {
		const agentVersions = agentCaps[capName];
		if (!agentVersions || agentVersions.length === 0) continue;

		const agentVersionSet = new Set(agentVersions.map((v) => v.version));
		const matchedVersions = businessVersions.filter((v) => agentVersionSet.has(v.version));

		if (matchedVersions.length > 0) {
			negotiated[capName] = matchedVersions;
		}
	}

	// If intersection is empty, fall back to business capabilities
	// (the agent might not declare capabilities, indicating it accepts all)
	if (Object.keys(negotiated).length === 0) {
		return BUSINESS_CAPABILITIES;
	}

	return negotiated;
}

/** Build the UCP response metadata wrapper */
export async function buildUcpMeta(agentProfileUrl?: string): Promise<UcpResponseMeta> {
	const capabilities = await negotiateCapabilities(agentProfileUrl);

	return {
		version: UCP_VERSION,
		capabilities,
	};
}
