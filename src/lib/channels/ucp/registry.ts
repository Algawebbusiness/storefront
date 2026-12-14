/**
 * UCP capability registry — the one list both the discovery profiles and
 * per-request negotiation read, so what is advertised and what is served can
 * never drift apart (docs/specs/ucp-2026-08-25.md §4.1, §5 "leaf profiles").
 *
 * Every `dev.ucp.*` entry in a profile carries that profile's `ucp.version`
 * (overview, "Versioned Profiles"); spec page paths differ between releases
 * (2026-08-25 moved them under `shopping/` and `common/`), schema paths do not.
 */
import { ucpReleaseBase, type UcpVersion } from "./versions";

export interface UcpCapabilityDef {
	name: string;
	/** Spec page path below `https://ucp.dev/<version>/`, per version. */
	spec: Record<UcpVersion, string>;
	/** Schema path below `https://ucp.dev/<version>/`. */
	schema: string;
	/** Parent capabilities (extensions only). */
	extends?: readonly string[];
}

export const CHECKOUT = "dev.ucp.shopping.checkout";
export const FULFILLMENT = "dev.ucp.shopping.fulfillment";
export const DISCOUNT = "dev.ucp.shopping.discount";
export const CART = "dev.ucp.shopping.cart";
export const ORDER = "dev.ucp.shopping.order";
export const CATALOG_SEARCH = "dev.ucp.shopping.catalog.search";
export const CATALOG_LOOKUP = "dev.ucp.shopping.catalog.lookup";
export const IDENTITY_LINKING = "dev.ucp.common.identity_linking";

export const CAPABILITY_DEFS: Readonly<Record<string, UcpCapabilityDef>> = {
	[CHECKOUT]: {
		name: CHECKOUT,
		spec: { "2026-08-25": "specification/shopping/checkout/", "2026-04-08": "specification/checkout/" },
		schema: "schemas/shopping/checkout.json",
	},
	[FULFILLMENT]: {
		name: FULFILLMENT,
		spec: {
			"2026-08-25": "specification/shopping/extensions/fulfillment/",
			"2026-04-08": "specification/fulfillment/",
		},
		schema: "schemas/shopping/fulfillment.json",
		extends: [CHECKOUT],
	},
	[DISCOUNT]: {
		name: DISCOUNT,
		spec: {
			"2026-08-25": "specification/shopping/extensions/discount/",
			"2026-04-08": "specification/discount/",
		},
		schema: "schemas/shopping/discount.json",
		extends: [CART, CHECKOUT],
	},
	[CART]: {
		name: CART,
		spec: { "2026-08-25": "specification/shopping/cart/", "2026-04-08": "specification/cart/" },
		schema: "schemas/shopping/cart.json",
	},
	[ORDER]: {
		name: ORDER,
		spec: { "2026-08-25": "specification/shopping/order/", "2026-04-08": "specification/order/" },
		schema: "schemas/shopping/order.json",
	},
	[CATALOG_SEARCH]: {
		name: CATALOG_SEARCH,
		spec: {
			"2026-08-25": "specification/shopping/catalog/search/",
			"2026-04-08": "specification/catalog/search/",
		},
		schema: "schemas/shopping/catalog_search.json",
	},
	[CATALOG_LOOKUP]: {
		name: CATALOG_LOOKUP,
		spec: {
			"2026-08-25": "specification/shopping/catalog/lookup/",
			"2026-04-08": "specification/catalog/lookup/",
		},
		schema: "schemas/shopping/catalog_lookup.json",
	},
	[IDENTITY_LINKING]: {
		name: IDENTITY_LINKING,
		spec: {
			"2026-08-25": "specification/common/identity-linking/",
			"2026-04-08": "specification/identity-linking/",
		},
		schema: "schemas/common/identity_linking.json",
	},
};

/**
 * Capabilities the store advertises and negotiates. Grows milestone by
 * milestone as each operation family speaks the spec wire format.
 */
export const ADVERTISED_CAPABILITIES: readonly string[] = [
	CHECKOUT,
	FULFILLMENT,
	DISCOUNT,
	CART,
	ORDER,
	CATALOG_SEARCH,
	CATALOG_LOOKUP,
	IDENTITY_LINKING,
];

/** One capability entry as it appears in a profile or response `ucp.capabilities`. */
export interface CapabilityEntry {
	version: string;
	spec?: string;
	schema?: string;
	extends?: string | string[];
	config?: Record<string, unknown>;
}

export type CapabilityMap = Record<string, CapabilityEntry[]>;

/** Optional per-capability `config` for profile entries (identity linking scopes, …). */
export type CapabilityConfigs = Partial<Record<string, Record<string, unknown>>>;

/** Profile `ucp.capabilities` for one version: full entries with spec/schema URLs. */
export function profileCapabilities(version: UcpVersion, configs: CapabilityConfigs = {}): CapabilityMap {
	const base = ucpReleaseBase(version);
	const out: CapabilityMap = {};
	for (const name of ADVERTISED_CAPABILITIES) {
		const def = CAPABILITY_DEFS[name]!;
		const config = configs[name];
		out[name] = [
			{
				version,
				spec: `${base}/${def.spec[version]}`,
				schema: `${base}/${def.schema}`,
				...(def.extends && { extends: def.extends.length === 1 ? def.extends[0]! : [...def.extends] }),
				...(config && { config }),
			},
		];
	}
	return out;
}

/** Parents of an advertised capability, per the registry. */
export function parentsOf(name: string): readonly string[] {
	return CAPABILITY_DEFS[name]?.extends ?? [];
}
