/**
 * OAuth2 scope definitions.
 *
 * Scopes define what an agent can access on behalf of the customer.
 * Each scope maps to a set of Saleor permissions/capabilities.
 */

import type { AgentScope } from "@/lib/commerce/identity/registry-types";

/**
 * Standard UCP scope tokens (`{capability}:{scope}`) of the capabilities the
 * store advertises — the well-known scopes each capability's spec defines
 * (identity linking, "Scopes": businesses MUST support them). Platforms request
 * them verbatim; issued tokens carry them in `scope`. Only
 * `dev.ucp.shopping.order:read` is a hard gate (declared in the profile's
 * identity linking `config.scopes`, see `channels/ucp/identity.ts`); the
 * rest are the optional layer RFC 8414 `scopes_supported` advertises.
 */
export const UCP_SCOPES = [
	"dev.ucp.shopping.checkout:manage",
	"dev.ucp.shopping.cart:manage",
	"dev.ucp.shopping.order:read",
	"dev.ucp.shopping.order:manage",
	"dev.ucp.shopping.catalog.search:read",
	"dev.ucp.shopping.catalog.lookup:read",
] as const;
export type UcpScope = (typeof UCP_SCOPES)[number];

export const VALID_SCOPES = ["profile", "checkout", "orders", "addresses", ...UCP_SCOPES] as const;
export type OAuthScope = (typeof VALID_SCOPES)[number];

/** True for a UCP scope token (identity linking audience: the UCP REST endpoint). */
export function isUcpScope(scope: string): scope is UcpScope {
	return (UCP_SCOPES as readonly string[]).includes(scope);
}

/** Human-readable scope descriptions (for consent screen) */
export const SCOPE_DESCRIPTIONS: Record<OAuthScope, { en: string; cs: string }> = {
	profile: {
		en: "View your name and email",
		cs: "Zobrazit vaše jméno a e-mail",
	},
	checkout: {
		en: "Create orders and manage your cart",
		cs: "Vytvářet objednávky a spravovat košík",
	},
	orders: {
		en: "View your order history",
		cs: "Zobrazit historii objednávek",
	},
	addresses: {
		en: "Access your saved addresses",
		cs: "Přistoupit k uloženým adresám",
	},
	"dev.ucp.shopping.checkout:manage": {
		en: "Check out on your behalf",
		cs: "Dokončovat nákupy vaším jménem",
	},
	"dev.ucp.shopping.cart:manage": {
		en: "Manage your cart",
		cs: "Spravovat váš košík",
	},
	"dev.ucp.shopping.order:read": {
		en: "View your order history",
		cs: "Zobrazit historii objednávek",
	},
	"dev.ucp.shopping.order:manage": {
		en: "Request returns on your orders",
		cs: "Žádat o vrácení vašich objednávek",
	},
	"dev.ucp.shopping.catalog.search:read": {
		en: "Search the catalog as you",
		cs: "Vyhledávat v katalogu vaším jménem",
	},
	"dev.ucp.shopping.catalog.lookup:read": {
		en: "Look up products as you",
		cs: "Zobrazovat produkty vaším jménem",
	},
};

/** Parse and validate a space-separated scope string */
export function parseScopes(scopeString: string): OAuthScope[] {
	const requested = scopeString.split(/\s+/).filter(Boolean);
	const valid: OAuthScope[] = [];

	for (const scope of requested) {
		if (VALID_SCOPES.includes(scope as OAuthScope)) {
			valid.push(scope as OAuthScope);
		}
	}

	return valid;
}

/** Check if a scope string contains only valid scopes */
export function validateScopes(scopeString: string): boolean {
	const parts = scopeString.split(/\s+/).filter(Boolean);
	return parts.length > 0 && parts.every((s) => VALID_SCOPES.includes(s as OAuthScope));
}

/** Check if granted scopes include a required scope */
export function hasScope(grantedScopes: string, required: OAuthScope): boolean {
	return grantedScopes.split(/\s+/).includes(required);
}

/**
 * Map customer-facing OAuth scopes → the protocol `AgentScope`s the route
 * guards check. A token consented for only `checkout` must NOT also be able to
 * read orders, etc. (CWE-269). Keep in sync with `AgentScope`.
 */
const OAUTH_TO_AGENT_SCOPES: Record<OAuthScope, AgentScope[]> = {
	profile: ["catalog.read", "customer.read"],
	checkout: ["catalog.read", "cart.create", "cart.update", "checkout.create", "checkout.complete"],
	orders: ["order.read", "order.return"],
	addresses: ["customer.read", "customer.update"],
	"dev.ucp.shopping.checkout:manage": ["catalog.read", "checkout.create", "checkout.complete"],
	"dev.ucp.shopping.cart:manage": ["catalog.read", "cart.create", "cart.update"],
	"dev.ucp.shopping.order:read": ["order.read"],
	"dev.ucp.shopping.order:manage": ["order.return"],
	"dev.ucp.shopping.catalog.search:read": ["catalog.read"],
	"dev.ucp.shopping.catalog.lookup:read": ["catalog.read"],
};

/**
 * Protocol scopes that read or change the buyer's own records (order history,
 * returns, profile, addresses). A platform that signs a request keeps its own
 * operation scopes when it attaches a buyer's token, but reaches these only
 * with the buyer's consent (see `verifySignedRequest`).
 */
export const USER_DATA_AGENT_SCOPES: ReadonlySet<AgentScope> = new Set<AgentScope>([
	"order.read",
	"order.return",
	"customer.read",
	"customer.update",
]);

/** Translate a consented OAuth scope string into the granted protocol scopes. */
export function mapOAuthToAgentScopes(scopeString: string): AgentScope[] {
	const granted = new Set<AgentScope>();
	for (const s of parseScopes(scopeString)) {
		for (const a of OAUTH_TO_AGENT_SCOPES[s]) granted.add(a);
	}
	return [...granted];
}
