/**
 * OAuth discovery for MCP hosts (docs/specs/mcp-2026-07-28.md §4.3, step 6)
 * and UCP identity linking (docs/specs/ucp-2026-08-25.md §4.8):
 *
 *   - RFC 8414 authorization server metadata  → /.well-known/oauth-authorization-server
 *   - RFC 9728 protected resource metadata    → /.well-known/oauth-protected-resource/mcp/shop
 *                                               /.well-known/oauth-protected-resource/api/ucp/rest
 *   - RFC 9207 `iss` in authorization responses
 *   - RFC 8707 resource indicators: a token requested for a resource carries
 *     it as `aud` and is accepted only by that resource. A UCP platform does
 *     not send `resource` (identity linking, "Account Linking Flow"), so an
 *     authorization for UCP scope tokens is bound to the UCP REST endpoint.
 *
 * The issuer and resource identifiers are derived from the public storefront
 * origin, so they are stable behind proxies.
 */
import { isUcpScope, VALID_SCOPES } from "./scopes";
import { isCimdEnabled } from "./cimd";
import { isUcpEnabled, siteAllows } from "@/lib/site/features";

/**
 * Public origin of this deployment. Prefers `NEXT_PUBLIC_STOREFRONT_URL`
 * (the request URL may be an internal hop behind a proxy), falling back to
 * the request origin.
 */
export function publicOrigin(request: Request): string {
	return publicOriginFor(new URL(request.url).origin);
}

/** As {@link publicOrigin}, for server components that only have the request host. */
export function publicOriginFor(requestOrigin: string): string {
	const configured = process.env.NEXT_PUBLIC_STOREFRONT_URL;
	if (configured) {
		try {
			return new URL(configured).origin;
		} catch {
			// fall through to the request origin
		}
	}
	return requestOrigin;
}

/** Path of the authenticated MCP endpoint, the one OAuth resource we serve. */
export const MCP_SHOP_PATH = "/mcp/shop";

/** RFC 8707 resource identifier of `/mcp/shop`. */
export function mcpShopResource(origin: string): string {
	return `${origin}${MCP_SHOP_PATH}`;
}

function canonical(uri: string): string {
	return uri.replace(/#.*$/, "").replace(/\/$/, "");
}

/** True when two resource identifiers name the same resource (fragment and one trailing slash ignored). */
export function sameResource(a: string, b: string): boolean {
	return canonical(a) === canonical(b);
}

/** Path of the UCP REST endpoint (the `dev.ucp.shopping` service `endpoint`). */
export const UCP_REST_PATH = "/api/ucp/rest";
/** Path of the UCP MCP binding (the profile's `transport: "mcp"` endpoint); same OAuth resource as REST. */
export const UCP_MCP_PATH = "/api/ucp/mcp";

/** RFC 8707 resource identifier of the UCP REST endpoint — byte-for-byte the profile's service endpoint. */
export function ucpRestResource(origin: string): string {
	return `${origin}${UCP_REST_PATH}`;
}

/** The UCP resource exists only while UCP is enabled. */
function ucpEnabled(): boolean {
	return isUcpEnabled();
}

/** Resource identifiers this server protects at `origin`. */
export function protectedResources(origin: string): string[] {
	return [
		...(siteAllows("mcp") ? [mcpShopResource(origin)] : []),
		...(ucpEnabled() ? [ucpRestResource(origin)] : []),
	];
}

/**
 * Validate an RFC 8707 `resource` parameter. Only resources this server
 * protects are accepted; returns the canonical identifier, or `null` for an
 * unknown target (`invalid_target`).
 */
export function validateResource(resource: string, origin: string): string | null {
	return protectedResources(origin).find((known) => sameResource(resource, known)) ?? null;
}

/**
 * Audience of an authorization that named no `resource`: the UCP REST
 * endpoint when the granted scope holds a UCP scope token (identity linking:
 * the business verifies `aud`), else none (ACP / legacy clients).
 */
export function defaultAudience(grantedScope: string, origin: string): string | undefined {
	if (!ucpEnabled()) return undefined;
	return grantedScope.split(/\s+/).some(isUcpScope) ? ucpRestResource(origin) : undefined;
}

/** RFC 8414 metadata for our authorization server (`src/app/oauth/**`). */
export function authorizationServerMetadata(origin: string) {
	// Metadata-document clients are public: they use auth method "none" (+ PKCE).
	const cimd = isCimdEnabled();
	const authMethods = cimd ? ["client_secret_post", "none"] : ["client_secret_post"];
	return {
		issuer: origin,
		authorization_endpoint: `${origin}/oauth/authorize`,
		token_endpoint: `${origin}/oauth/token`,
		revocation_endpoint: `${origin}/oauth/revoke`,
		userinfo_endpoint: `${origin}/oauth/userinfo`,
		response_types_supported: ["code"],
		grant_types_supported: ["authorization_code", "refresh_token"],
		code_challenge_methods_supported: ["S256"],
		token_endpoint_auth_methods_supported: authMethods,
		revocation_endpoint_auth_methods_supported: authMethods,
		scopes_supported: [...VALID_SCOPES],
		authorization_response_iss_parameter_supported: true,
		// Client ID Metadata Documents (./cimd.ts): an MCP host may use an https
		// URL as client_id; OAUTH_CLIENTS entries keep working and take precedence.
		// OAUTH_CIMD_ENABLED=false turns it off. No dynamic client registration.
		client_id_metadata_document_supported: cimd,
	};
}
