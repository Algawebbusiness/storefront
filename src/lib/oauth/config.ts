/**
 * OAuth2 client registry and configuration.
 *
 * Clients are configured via OAUTH_CLIENTS env var.
 * Format: client_id:secret_sha256_hex:redirect_uri1|redirect_uri2,client_id2:...
 *
 * Clients that are not registered may identify themselves with a Client ID
 * Metadata Document (an https `client_id`, see ./cimd.ts); ./clients.ts
 * resolves both kinds, registered clients first.
 *
 * Security:
 * - Client secrets stored as SHA-256 hashes (never plaintext)
 * - Redirect URIs validated by exact match
 * - All comparisons use timing-safe equality
 */

import { createHash, timingSafeEqual } from "crypto";
import { type OAuthScope, UCP_SCOPES, VALID_SCOPES } from "./scopes";

export type OAuthGrantType = "authorization_code" | "refresh_token";

export interface OAuthClient {
	client_id: string;
	/** SHA-256 hex of the secret; empty for public (`none`) clients. */
	client_secret_hash: string;
	redirect_uris: string[];
	name: string;
	allowed_scopes: OAuthScope[];
	/** `client_secret_post` for OAUTH_CLIENTS entries, `none` for metadata-document clients. */
	token_endpoint_auth_method: "client_secret_post" | "none";
	grant_types: readonly OAuthGrantType[];
	/**
	 * Present for a client identified by a Client ID Metadata Document: its
	 * name and logo are self-asserted (unverified); `host` is the `client_id`
	 * host, the one thing the document proves.
	 */
	metadata_document?: { host: string; logo: string | null };
}

// Token lifetimes
export const ACCESS_TOKEN_TTL = parseInt(process.env.OAUTH_ACCESS_TOKEN_TTL || "3600", 10);
export const REFRESH_TOKEN_TTL = parseInt(process.env.OAUTH_REFRESH_TOKEN_TTL || "2592000", 10);
export const AUTH_CODE_TTL = 5 * 60 * 1000; // 5 minutes in ms

/**
 * Scopes a metadata-document client may be granted unless
 * `OAUTH_CIMD_DEFAULT_SCOPES` says otherwise: everything an MCP host or a UCP
 * platform needs to shop and show orders, but no write access to the
 * customer's address book.
 */
export const CIMD_DEFAULT_SCOPES: readonly OAuthScope[] = ["profile", "checkout", "orders", ...UCP_SCOPES];

/**
 * Allowed scopes of a metadata-document client: its own `OAUTH_CLIENT_SCOPES`
 * entry when the operator listed it, else `OAUTH_CIMD_DEFAULT_SCOPES`
 * (space- or comma-separated; set but naming no valid scope → none, fail
 * closed), else {@link CIMD_DEFAULT_SCOPES}. Anyone can publish a document, so
 * unlisted clients do not get every scope the way unlisted registered ones do.
 */
export function cimdAllowedScopes(clientId: string): OAuthScope[] {
	const listed = parseClientScopes()(clientId);
	if (listed) return listed;
	const raw = process.env.OAUTH_CIMD_DEFAULT_SCOPES?.trim();
	if (!raw) return [...CIMD_DEFAULT_SCOPES];
	const names = raw.split(/[\s,]+/);
	const scopes = VALID_SCOPES.filter((s) => names.includes(s));
	if (scopes.length === 0) {
		console.error(
			"[OAuth] OAUTH_CIMD_DEFAULT_SCOPES names no valid scope — metadata-document clients get none",
		);
	}
	return scopes;
}

/**
 * SEC-13: per-client allowed scopes from `OAUTH_CLIENT_SCOPES` — a JSON object
 * `{"client_id": ["profile", "checkout"]}` (an array or a space-separated
 * string). A separate variable rather than a 4th `OAUTH_CLIENTS` field,
 * because that format already re-joins everything after the 2nd colon into
 * the redirect URIs (`https:` contains one).
 *
 * The returned lookup gives `null` for a client the variable does not list
 * (callers apply their default: all scopes for registered clients,
 * {@link cimdAllowedScopes} for metadata-document ones):
 * - variable unset/empty → no client listed;
 * - unknown scope names are ignored;
 * - malformed JSON → fail closed: every client gets NO scopes (consent then
 *   refuses), so a typo cannot silently widen access.
 */
function parseClientScopes(): (clientId: string) => OAuthScope[] | null {
	const raw = process.env.OAUTH_CLIENT_SCOPES?.trim();
	if (!raw) return () => null;

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		parsed = null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		console.error("[OAuth] OAUTH_CLIENT_SCOPES is not a JSON object — no client is granted any scope");
		return () => [];
	}

	const table = parsed as Record<string, unknown>;
	return (clientId) => {
		if (!Object.prototype.hasOwnProperty.call(table, clientId)) return null;
		const value = table[clientId];
		const names = Array.isArray(value)
			? value.filter((v): v is string => typeof v === "string")
			: typeof value === "string"
				? value.split(/\s+/)
				: [];
		return VALID_SCOPES.filter((s) => names.includes(s));
	};
}

/** Parse OAUTH_CLIENTS env var into client registry */
function parseClients(): Map<string, OAuthClient> {
	const raw = process.env.OAUTH_CLIENTS || "";
	const clients = new Map<string, OAuthClient>();

	if (!raw.trim()) return clients;
	const scopesFor = parseClientScopes();

	for (const entry of raw.split(",")) {
		const parts = entry.trim().split(":");
		if (parts.length < 3) {
			console.warn(`[OAuth] Invalid client entry (need id:secret_hash:redirect_uris): ${entry}`);
			continue;
		}

		const [clientId, secretHash, redirectUrisPart, ...rest] = parts;
		// Rejoin remaining parts in case redirect URIs contain colons (e.g., https:)
		const redirectUrisStr = [redirectUrisPart, ...rest].join(":");
		const redirectUris = redirectUrisStr
			.split("|")
			.map((u) => u.trim())
			.filter(Boolean);

		if (!clientId || !secretHash || redirectUris.length === 0) {
			console.warn(`[OAuth] Skipping incomplete client entry: ${clientId}`);
			continue;
		}

		clients.set(clientId, {
			client_id: clientId,
			client_secret_hash: secretHash,
			redirect_uris: redirectUris,
			name: clientId, // Display name defaults to client_id
			allowed_scopes: scopesFor(clientId) ?? [...VALID_SCOPES],
			token_endpoint_auth_method: "client_secret_post",
			grant_types: ["authorization_code", "refresh_token"],
		});
	}

	return clients;
}

let clientCache: Map<string, OAuthClient> | null = null;

/** Get the client registry (parsed once, cached) */
export function getClientRegistry(): Map<string, OAuthClient> {
	if (!clientCache) {
		clientCache = parseClients();
	}
	return clientCache;
}

/** Look up a client by ID */
export function getClient(clientId: string): OAuthClient | null {
	return getClientRegistry().get(clientId) ?? null;
}

/**
 * Phase B7: map an OAuth `client_id` to the agent identity behind it.
 *
 * Reads `OAUTH_CLIENT_AGENT_MAPPING` env (JSON object: `{"client_id":"agent_id"}`).
 * Returns null when no mapping exists — the OAuth flow still works, but the
 * issued token won't carry an `agent_id` claim and the consent screen won't
 * show the agent name/platform badge.
 */
export function getAgentForOauthClient(clientId: string): string | null {
	const raw = process.env.OAUTH_CLIENT_AGENT_MAPPING;
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const value = (parsed as Record<string, unknown>)[clientId];
		return typeof value === "string" ? value : null;
	} catch {
		return null;
	}
}

/**
 * Verify a client secret against the stored hash.
 * Uses timing-safe comparison to prevent timing attacks.
 */
export function verifyClientSecret(client: OAuthClient, secret: string): boolean {
	if (client.token_endpoint_auth_method !== "client_secret_post") return false;
	const hash = createHash("sha256").update(secret).digest("hex");
	const storedHash = client.client_secret_hash;

	// Ensure both buffers have the same length for timingSafeEqual
	if (hash.length !== storedHash.length) return false;

	return timingSafeEqual(Buffer.from(hash, "utf-8"), Buffer.from(storedHash, "utf-8"));
}

/**
 * Validate that a redirect URI is registered for this client.
 * Exact match required — no wildcards, no path traversal. One exception, for
 * metadata-document clients only (RFC 8252 §7.3, CIMD draft): an http
 * loopback redirect URI matches with any port, because a native app picks a
 * free port at run time.
 */
export function validateRedirectUri(client: OAuthClient, redirectUri: string): boolean {
	if (client.redirect_uris.includes(redirectUri)) return true;
	if (!client.metadata_document) return false;
	return client.redirect_uris.some((registered) => sameLoopbackRedirect(registered, redirectUri));
}

const LOOPBACK_REDIRECT_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

function sameLoopbackRedirect(registered: string, requested: string): boolean {
	let a: URL;
	let b: URL;
	try {
		a = new URL(registered);
		b = new URL(requested);
	} catch {
		return false;
	}
	if (a.protocol !== "http:" || b.protocol !== "http:") return false;
	if (!LOOPBACK_REDIRECT_HOSTS.has(a.hostname) || a.hostname !== b.hostname) return false;
	if (b.username || b.password || b.hash || requested.includes("#")) return false;
	// The requested string must be canonical too: the code is bound to it verbatim.
	if (b.href !== requested) return false;
	return a.pathname === b.pathname && a.search === b.search;
}

/** Get the JWT signing secret. Throws if not configured. */
export function getJwtSecret(): string {
	const secret = process.env.OAUTH_JWT_SECRET;
	if (!secret || secret.length < 32) {
		throw new Error("OAUTH_JWT_SECRET must be set and at least 32 characters");
	}
	return secret;
}

/** Hash a client secret for storage in OAUTH_CLIENTS env var */
export function hashClientSecret(secret: string): string {
	return createHash("sha256").update(secret).digest("hex");
}
