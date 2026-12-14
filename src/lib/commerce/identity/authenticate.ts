/**
 * Agent authentication for the agent endpoints (UCP, ACP, MCP shop).
 *
 * Accepted credentials, in this order (docs/specs/ucp-2026-08-25.md §4.4):
 *   1. RFC 9421 HTTP Message Signature (UCP endpoints only, `options.ucp`):
 *      the key comes from the platform profile named in `UCP-Agent`, and the
 *      profile's origin selects the registry agent (`profile_origin`). Unknown
 *      origins only with `UCP_OPEN_ONBOARDING=true` (`anonymous-ucp`).
 *      An OAuth bearer sent alongside adds the buyer's context.
 *   2. OAuth2 access token (`Authorization: Bearer eyJ…`) — customer-scoped.
 *   3. `Authorization: Bearer <AGENT_API_KEYS entry>` — deprecated (B9).
 *
 * Identity binding (UCP overview): on UCP endpoints an OAuth caller bound to
 * a registry agent must present a `UCP-Agent` profile on that agent's
 * `profile_origin`; a CIMD client must present one on its `client_id`
 * origin. A signature binds by construction.
 *
 * All routes use the single async `verifyAgentRequest` entry point (returns
 * AgentIdentity + consumed body + optional OAuth userContext).
 */

import { lookupAgent, lookupAgentByProfileOrigin } from "@/lib/commerce/identity/registry";
import type { AuthMethod } from "@/lib/commerce/model/principal";
import type { AgentIdentity, AgentLookup, AgentScope } from "@/lib/commerce/identity/registry-types";
import { verifyMessage, type Jwk, type SignatureFailure } from "@/lib/http/http-signatures";
import { getAgentForOauthClient } from "@/lib/oauth/config";
import { isGrantRevoked, verifyJwt, type JwtPayload } from "@/lib/oauth/tokens";
import { mapOAuthToAgentScopes, USER_DATA_AGENT_SCOPES } from "@/lib/oauth/scopes";
import { publicOrigin, sameResource } from "@/lib/oauth/discovery";
import { matchesAnySecret, timingSafeEqualStr } from "@/lib/timing-safe-equal";

/**
 * Synthetic agent record representing the deprecated AGENT_API_KEYS bearer
 * flow. B9 finalises the migration; until then any legacy bearer caller is
 * mapped to this identity so downstream code (audit log, limits, scope
 * checks) can treat them uniformly.
 *
 * Conservative defaults: full scope (matches old behaviour where any token
 * could do anything), generous spending cap, modest rate limit.
 */
export const SYNTHETIC_LEGACY_AGENT: AgentIdentity = {
	id: "legacy-bearer",
	display_name: "Legacy bearer auth (AGENT_API_KEYS)",
	platform: "custom",
	status: "active",
	scope: ["catalog.read", "cart.create", "cart.update", "checkout.create", "checkout.complete", "order.read"],
	spending_limit: { per_session_cents: 10_000_00, per_day_cents: null, per_month_cents: null },
	rate_limit: { requests_per_minute: 30, sessions_per_day: 1000 },
	created_at: "2026-05-01T00:00:00Z",
	updated_at: "2026-05-01T00:00:00Z",
};

/**
 * Per-session spending cap of an OAuth client that is not mapped to a
 * registered agent: a registered `OAUTH_CLIENTS` entry without an agent
 * mapping, or a CIMD client (https `client_id`). Owner decision 14. 12. 2026:
 * 2 000 CZK, in minor units of the channel currency. A USD store that keeps
 * the default allows 2 000 USD; set `OAUTH_UNREGISTERED_SESSION_CAP_MINOR`
 * per store to the amount that fits its currency.
 */
export const DEFAULT_UNREGISTERED_OAUTH_SESSION_CAP_MINOR = 200_000;

/**
 * The per-session cap for unmapped OAuth/CIMD clients, from
 * `OAUTH_UNREGISTERED_SESSION_CAP_MINOR` (a non-negative integer of minor
 * units; `0` means such clients cannot pay at all). Anything else falls back
 * to the default, so a typo never lifts the cap.
 */
export function unregisteredOAuthSessionCapMinor(): number {
	const raw = process.env.OAUTH_UNREGISTERED_SESSION_CAP_MINOR?.trim();
	if (!raw) return DEFAULT_UNREGISTERED_OAUTH_SESSION_CAP_MINOR;
	if (!/^\d{1,15}$/.test(raw)) {
		console.warn(
			"[auth] OAUTH_UNREGISTERED_SESSION_CAP_MINOR is not a non-negative integer; using the default cap",
		);
		return DEFAULT_UNREGISTERED_OAUTH_SESSION_CAP_MINOR;
	}
	return Number(raw);
}

/** Registry id of the operator-editable record for open onboarding (`UCP_OPEN_ONBOARDING`). */
export const ANONYMOUS_UCP_AGENT_ID = "anonymous-ucp";

/**
 * Built-in `anonymous-ucp` record, used when the registry has none: catalog
 * and cart only, no checkout, no spending. Each unknown platform gets its own
 * identity (`anonymous-ucp:<origin>`) so carts, rate and spend counters are
 * never shared between platforms.
 */
const DEFAULT_ANONYMOUS_UCP_AGENT: AgentIdentity = {
	id: ANONYMOUS_UCP_AGENT_ID,
	display_name: "Unregistered UCP platform (open onboarding)",
	platform: "custom",
	status: "active",
	scope: ["catalog.read", "cart.create", "cart.update"],
	spending_limit: { per_session_cents: 0, per_day_cents: 0, per_month_cents: 0 },
	rate_limit: { requests_per_minute: 30, sessions_per_day: 200 },
	created_at: "2026-12-14T00:00:00Z",
	updated_at: "2026-12-14T00:00:00Z",
};

/** Scopes an open-onboarding platform can never hold, whatever its record says. */
const ANONYMOUS_FORBIDDEN_SCOPES: readonly AgentScope[] = [
	"checkout.complete",
	"order.return",
	"customer.read",
	"customer.update",
];

function openOnboardingEnabled(): boolean {
	return process.env.UCP_OPEN_ONBOARDING === "true";
}

/** Successful authentication: identified agent + consumed body + optional OAuth user context. */
export interface AgentAuthSuccess {
	ok: true;
	agent: AgentIdentity;
	/** How the caller proved its identity (feeds `Principal.authMethod`). */
	authMethod: Extract<AuthMethod, "http-signature" | "oauth" | "api-key">;
	/** Raw request body, already consumed. Routes JSON.parse this instead of re-reading. */
	bodyText: string;
	/** True when the caller used the legacy bearer path (B9 deprecation log). */
	isLegacy: boolean;
	/** UCP-Agent profile URL when the caller advertised one. */
	profileUrl?: string;
	/** Set when authentication came via OAuth2 (customer-scoped). */
	userContext?: {
		userId: string;
		email: string;
		scope: string;
		saleorToken: string;
	};
}

/**
 * Spec error codes for a failed authentication (UCP signatures.md, "Error
 * Handling"; overview, negotiation errors). Absent for plain 401/403.
 * `invalid_token`: an OAuth access token was presented and is unusable
 * (malformed, expired, wrong audience, revoked grant, unknown agent) — the
 * RFC 6750 `error="invalid_token"` case (UCP identity linking: `identity_required`).
 */
export type AgentAuthFailureCode =
	| SignatureFailure
	| "profile_not_trusted"
	| "invalid_profile_url"
	| "profile_unreachable"
	| "profile_malformed"
	| "service_unavailable"
	| "invalid_token";

/** Failed authentication: status code + machine-readable reason. */
export interface AgentAuthFailure {
	ok: false;
	status: 400 | 401 | 403 | 422 | 424 | 503;
	reason: string;
	code?: AgentAuthFailureCode;
}

/** A platform profile's key list, or why it could not be resolved. */
export type SignerKeySet =
	| { ok: true; keys: readonly Jwk[] }
	| {
			ok: false;
			code: "invalid_profile_url" | "profile_unreachable" | "profile_malformed" | "busy";
			detail: string;
	  };

/**
 * Resolves the key list of the platform profile at `profileUrl` (the channel
 * supplies it: SSRF-safe fetch, cache, discovery budget). `forceRefresh` is
 * asked once when a signature names an unknown `kid`.
 */
export type SignerKeyResolver = (
	profileUrl: string,
	options: { forceRefresh?: boolean },
) => Promise<SignerKeySet>;

/** UCP context: enables RFC 9421 signatures and the `UCP-Agent` identity binding. */
export interface UcpAuthContext {
	/** Platform profile URL from the request's (already parsed) `UCP-Agent` header. */
	profileUrl: string;
	resolveKeys: SignerKeyResolver;
}

export type AgentAuthOutcome = AgentAuthSuccess | AgentAuthFailure;

export interface VerifyAgentRequestOptions {
	/**
	 * RFC 8707 resource identifier of the endpoint being called (the absolute
	 * `/mcp/shop` URL, or the UCP REST endpoint). OAuth access tokens must
	 * carry it as `aud`. When omitted (ACP REST), only tokens WITHOUT an
	 * audience are accepted, so a token issued for one resource cannot be
	 * replayed at another. Signed requests and API-key bearers are not
	 * audience-bound (a buyer token riding on a signed request is).
	 */
	expectedResource?: string;
	/** Set by UCP endpoints: accept RFC 9421 signatures and enforce the identity binding. */
	ucp?: UcpAuthContext;
}

/**
 * Authenticate an incoming agent request.
 *
 * Order of checks:
 *   1. RFC 9421 signature (`Signature-Input` / `Signature`) when `options.ucp`
 *      is set — elsewhere signature headers are ignored.
 *   2. Authorization: Bearer eyJ... → OAuth2 JWT → customer-scoped access.
 *   3. Authorization: Bearer <token> in AGENT_API_KEYS → SYNTHETIC_LEGACY_AGENT.
 *   4. Otherwise → 401.
 *
 * The body is consumed exactly once (via `request.text()`) and returned
 * in `bodyText` so the caller doesn't need to clone or re-read the stream.
 */
export async function verifyAgentRequest(
	request: Request,
	options: VerifyAgentRequestOptions = {},
): Promise<AgentAuthOutcome> {
	const signed = request.headers.has("signature-input") || request.headers.has("signature");

	// ── 1. RFC 9421 signature (UCP endpoints) ──
	if (signed && options.ucp) {
		return verifySignedRequest(request, options.ucp, options.expectedResource);
	}

	const authHeader = request.headers.get("Authorization");
	if (authHeader && authHeader.startsWith("Bearer ")) {
		const token = authHeader.slice(7).trim();
		const bodyText = await safeReadBody(request);

		// ── 2. OAuth2 JWT (orthogonal customer-scoped path) ──
		if (token.startsWith("eyJ")) {
			return verifyOAuthBearer(token, request, bodyText, options);
		}

		// ── 3. Legacy bearer fallback (B9 dual-mode) ──
		return await verifyLegacyBearer(token, request, bodyText);
	}

	return {
		ok: false,
		status: 401,
		reason: signed
			? "HTTP message signatures are accepted on UCP endpoints only; send an Authorization header"
			: "Missing Signature or Authorization header",
	};
}

/** Create a 401 Unauthorized response */
export function unauthorizedResponse(message = "Invalid or missing API key"): Response {
	return Response.json(
		{ error: { code: "unauthorized", message } },
		{
			status: 401,
			headers: { "WWW-Authenticate": "Bearer" },
		},
	);
}

/** Create a 404 response for disabled protocols */
export function protocolDisabledResponse(protocol: string): Response {
	return Response.json(
		{ error: { code: "not_found", message: `${protocol} is not enabled on this store` } },
		{ status: 404 },
	);
}

// ─────────────────────────────────────────────────────────────────────────────
// Internals
// ─────────────────────────────────────────────────────────────────────────────

/** HTTP status of each signature / profile failure code. */
const FAILURE_STATUS: Record<AgentAuthFailureCode, AgentAuthFailure["status"]> = {
	signature_missing: 401,
	signature_invalid: 401,
	key_not_found: 401,
	digest_mismatch: 400,
	algorithm_unsupported: 400,
	profile_not_trusted: 403,
	invalid_profile_url: 400,
	profile_unreachable: 424,
	profile_malformed: 422,
	service_unavailable: 503,
	invalid_token: 401,
};

function fail(code: AgentAuthFailureCode, reason: string): AgentAuthFailure {
	return { ok: false, status: FAILURE_STATUS[code], reason, code };
}

function inactiveAgentFailure(
	reason: Exclude<Extract<AgentLookup, { found: false }>["reason"], "unknown">,
): AgentAuthFailure {
	return { ok: false, status: 403, reason: reason === "suspended" ? "Agent suspended" : "Agent revoked" };
}

/** Origin of a profile URL, or null. */
function originOf(url: string): string | null {
	try {
		return new URL(url).origin;
	} catch {
		return null;
	}
}

/**
 * The registry agent a platform origin acts as: the record whose
 * `profile_origin` is that origin, else (open onboarding only) a per-origin
 * copy of the `anonymous-ucp` record.
 */
async function agentForOrigin(
	origin: string,
): Promise<{ ok: true; agent: AgentIdentity } | AgentAuthFailure> {
	const bound = await lookupAgentByProfileOrigin(origin);
	if (bound.found) return { ok: true, agent: bound.agent };
	if (bound.reason !== "unknown") return inactiveAgentFailure(bound.reason);
	if (!openOnboardingEnabled()) {
		return fail("profile_not_trusted", "This platform profile is not registered with this store");
	}
	const record = await lookupAgent(ANONYMOUS_UCP_AGENT_ID);
	if (!record.found && record.reason !== "unknown") {
		return fail("profile_not_trusted", "Open onboarding is disabled on this store");
	}
	const base = record.found ? record.agent : DEFAULT_ANONYMOUS_UCP_AGENT;
	return {
		ok: true,
		agent: {
			...base,
			id: `${ANONYMOUS_UCP_AGENT_ID}:${origin}`,
			scope: base.scope.filter((s) => !ANONYMOUS_FORBIDDEN_SCOPES.includes(s)),
		},
	};
}

/** Components a UCP request signature must cover (signatures.md, IRA step 5). */
function requiredRequestComponents(request: Request, url: URL, bodyText: string): string[] {
	const required = ["@method", "@authority", "@path"];
	if (url.search) required.push("@query");
	if (bodyText.length > 0) required.push("content-digest", "content-type");
	for (const header of ["idempotency-key", "ucp-agent", "signature-agent"]) {
		if (request.headers.has(header)) required.push(header);
	}
	return required;
}

async function verifySignedRequest(
	request: Request,
	ucp: UcpAuthContext,
	expectedResource: string | undefined,
): Promise<AgentAuthOutcome> {
	// Read the body strictly — a read failure must not fail open.
	let bodyText: string;
	try {
		bodyText = await request.text();
	} catch {
		return { ok: false, status: 401, reason: "Could not read request body" };
	}

	// Authorization comes from the registry record bound to the profile origin,
	// checked BEFORE fetching anything: an unregistered origin costs no
	// outbound request unless open onboarding is on.
	const origin = originOf(ucp.profileUrl);
	if (!origin) return fail("invalid_profile_url", "The UCP-Agent profile URL is not an absolute URL");
	const bound = await agentForOrigin(origin);
	if (!bound.ok) return bound;

	const keySet = await ucp.resolveKeys(ucp.profileUrl, {});
	if (!keySet.ok) return keySetFailure(keySet);

	// @authority is the store's public origin, not whatever Host reached us,
	// so a signature for another store is never accepted here.
	const received = new URL(request.url);
	const url = new URL(received.pathname + received.search, publicOrigin(request));
	const message = { kind: "request" as const, method: request.method, url, headers: request.headers };
	const options = { body: bodyText, required: requiredRequestComponents(request, url, bodyText) };

	let result = await verifyMessage(message, { ...options, keys: keySet.keys });
	if (!result.ok && result.reason === "key_not_found") {
		// Rotated key: refresh the profile once (rate-limited by the resolver).
		const refreshed = await ucp.resolveKeys(ucp.profileUrl, { forceRefresh: true });
		if (refreshed.ok) result = await verifyMessage(message, { ...options, keys: refreshed.keys });
	}
	if (!result.ok) return fail(result.reason, result.detail);

	const success: AgentAuthSuccess = {
		ok: true,
		agent: bound.agent,
		authMethod: "http-signature",
		bodyText,
		isLegacy: false,
		profileUrl: ucp.profileUrl,
	};

	// A buyer's OAuth token may ride along (identity linking): the platform is
	// the signer, the token adds the customer context.
	const authHeader = request.headers.get("Authorization");
	if (authHeader?.startsWith("Bearer ")) {
		const token = authHeader.slice(7).trim();
		if (!token.startsWith("eyJ")) {
			return fail("invalid_token", "Only an OAuth access token may accompany a signed request");
		}
		const buyer = await verifyOAuthToken(token, expectedResource);
		if (!buyer.ok) return buyer;
		const boundAgentId = oauthBoundAgentId(buyer.payload);
		const tokenForSigner =
			boundAgentId !== undefined ? boundAgentId === bound.agent.id : cimdOrigin(buyer.payload) === origin;
		if (!tokenForSigner) {
			return { ok: false, status: 403, reason: "The OAuth token was issued to a different platform" };
		}
		// The signer keeps its own operations (a token consented for order
		// history must not take checkout away from it: identity linking upgrades
		// access, it does not gate it); the buyer's records need the buyer's
		// consent on top of the platform's own scope.
		const consented = mapOAuthToAgentScopes(buyer.payload.scope || "");
		return {
			...success,
			agent: {
				...bound.agent,
				scope: bound.agent.scope.filter((s) => !USER_DATA_AGENT_SCOPES.has(s) || consented.includes(s)),
			},
			userContext: userContextOf(buyer.payload),
		};
	}
	return success;
}

function keySetFailure(keySet: Extract<SignerKeySet, { ok: false }>): AgentAuthFailure {
	switch (keySet.code) {
		case "busy":
			return fail("service_unavailable", "Platform profile discovery is busy; retry shortly");
		case "invalid_profile_url":
			return fail("invalid_profile_url", "The platform profile URL is not an https URL this store can fetch");
		case "profile_unreachable":
			return fail("profile_unreachable", "Unable to fetch the platform profile");
		case "profile_malformed":
			return fail("profile_malformed", "The platform profile is not a valid UCP profile");
	}
}

async function verifyOAuthToken(
	token: string,
	expectedResource: string | undefined,
): Promise<{ ok: true; payload: JwtPayload } | AgentAuthFailure> {
	let payload: JwtPayload | null;
	try {
		payload = verifyJwt(token);
	} catch {
		return fail("invalid_token", "Invalid OAuth token");
	}
	if (!payload || payload.type !== "access") {
		return fail("invalid_token", "Invalid or expired OAuth access token");
	}

	// RFC 8707 audience restriction: a resource-bound token is accepted only by
	// that resource, and an audience-requiring resource only takes bound tokens.
	if (expectedResource) {
		if (!payload.aud || !sameResource(payload.aud, expectedResource)) {
			return fail("invalid_token", "OAuth token audience mismatch");
		}
	} else if (payload.aud) {
		return fail("invalid_token", "OAuth token is bound to another resource");
	}

	// Revocation: any token of the grant sent to /oauth/revoke ends it.
	try {
		if (await isGrantRevoked(payload)) return fail("invalid_token", "OAuth token has been revoked");
	} catch {
		return fail("service_unavailable", "Token revocation state is unavailable; retry shortly");
	}
	return { ok: true, payload };
}

/**
 * The registry agent an OAuth token acts for: its `agent_id` claim, or the
 * agent its client maps to now (a token minted before the mapping existed).
 */
function oauthBoundAgentId(payload: JwtPayload): string | undefined {
	return (
		payload.agent_id ?? (payload.client_id ? getAgentForOauthClient(payload.client_id) : null) ?? undefined
	);
}

/** Origin of a CIMD client (an https `client_id`), else null. */
function cimdOrigin(payload: JwtPayload): string | null {
	const id = payload.client_id;
	if (!id || !id.startsWith("https://")) return null;
	return originOf(id);
}

function userContextOf(payload: JwtPayload): NonNullable<AgentAuthSuccess["userContext"]> {
	return {
		userId: payload.sub,
		email: payload.email,
		scope: payload.scope,
		// Saleor access token is no longer embedded in the JWT (CWE-522);
		// ownership checks use the verified email, not this token.
		saleorToken: "",
	};
}

async function verifyOAuthBearer(
	token: string,
	request: Request,
	bodyText: string,
	options: VerifyAgentRequestOptions,
): Promise<AgentAuthOutcome> {
	const verified = await verifyOAuthToken(token, options.expectedResource);
	if (!verified.ok) return verified;
	const { payload } = verified;

	const profileUrl = options.ucp?.profileUrl ?? extractProfileUrl(request.headers.get("UCP-Agent"));

	// SECURITY (CWE-269): the effective protocol scope is what the customer
	// CONSENTED to (mapped from the OAuth scopes), never the full synthetic set.
	const consentedScopes = mapOAuthToAgentScopes(payload.scope || "");

	// Phase B7: if the token carries an agent_id claim, resolve the real
	// AgentIdentity from the registry; the granted scope is then the
	// intersection of the registered agent's scope and the consented scope.
	// Without a mapping, the agent gets ONLY the consented scope and the
	// per-session cap for unregistered clients (2 000 CZK by default).
	let agent: AgentIdentity = {
		...SYNTHETIC_LEGACY_AGENT,
		id: payload.client_id ?? "oauth-bearer",
		display_name: "OAuth client without a registered agent",
		scope: consentedScopes,
		spending_limit: {
			...SYNTHETIC_LEGACY_AGENT.spending_limit,
			per_session_cents: unregisteredOAuthSessionCapMinor(),
		},
	};
	let isLegacy = true;
	const boundAgentId = oauthBoundAgentId(payload);
	if (boundAgentId) {
		const lookup = await lookupAgent(boundAgentId);
		if (!lookup.found) {
			// SECURITY (SEC-08): a token bound to a suspended/revoked (or unknown)
			// agent must NOT fall back to the synthetic full-scope agent — that
			// turned a suspension into a $10k-cap upgrade for up to 30 days.
			return lookup.reason === "unknown"
				? fail("invalid_token", "The OAuth token names an unknown agent")
				: inactiveAgentFailure(lookup.reason);
		}
		isLegacy = false;
		agent = {
			...lookup.agent,
			scope: lookup.agent.scope.filter((s) => consentedScopes.includes(s)),
		};
	}

	// UCP identity binding: the authenticated principal must be authorized to
	// act for the UCP-Agent profile. A registry agent → its profile_origin; a
	// CIMD client → its client_id origin; any other client has no binding and
	// cannot act on UCP endpoints.
	if (options.ucp) {
		const claimed = originOf(options.ucp.profileUrl);
		const allowed = boundAgentId ? agent.profile_origin : cimdOrigin(payload);
		if (!claimed || !allowed || claimed !== allowed) {
			return fail(
				"profile_not_trusted",
				"The OAuth client is not authorized to act for the platform profile in UCP-Agent",
			);
		}
	}

	return {
		ok: true,
		agent,
		authMethod: "oauth",
		bodyText,
		isLegacy,
		...(profileUrl ? { profileUrl } : {}),
		userContext: userContextOf(payload),
	};
}

async function verifyLegacyBearer(
	token: string,
	request: Request,
	bodyText: string,
): Promise<AgentAuthOutcome> {
	const validKeys = getValidApiKeys();
	const acpKey = process.env.ACP_API_KEY;

	if (acpKey && timingSafeEqualStr(token, acpKey)) {
		console.warn("[auth] DEPRECATED: ACP_API_KEY bearer used. Migrate to signed requests (B9).");
		return acceptLegacy(request, bodyText, "acp");
	}

	if (validKeys.size === 0) {
		// SECURITY (CWE-1188): no AGENT_API_KEYS configured. Permissive only in
		// dev/test (or explicit opt-in); in production fail closed so a deploy
		// that forgot to configure auth doesn't accept everyone as a full-scope
		// agent with a $10k spending cap.
		if (!legacyAnonymousAllowed()) {
			return { ok: false, status: 401, reason: "Agent authentication is not configured" };
		}
		return acceptLegacy(request, bodyText, "anonymous");
	}

	if (!matchesAnySecret(token, validKeys)) {
		return { ok: false, status: 401, reason: "Invalid bearer token" };
	}

	const fingerprint = await legacyKeyFingerprint(token);
	console.warn(
		"[auth] DEPRECATED: AGENT_API_KEYS bearer used. Migrate to signed requests (B9). " +
			`Key fingerprint: ${fingerprint}`,
	);
	return acceptLegacy(request, bodyText, fingerprint);
}

/**
 * Stable, non-reversible per-key identifier for a legacy API key (SEC-03).
 *
 * Was `token.slice(0, 8)`: two keys sharing a prefix (`sk_live_…`) collapsed
 * into ONE agent identity — shared cart ownership, rate and spend counters —
 * and the first 8 characters of the secret landed in Saleor metadata and logs.
 * A truncated SHA-256 keeps keys apart without revealing any key material.
 */
export async function legacyKeyFingerprint(token: string): Promise<string> {
	return (await sha256Hex(token)).slice(0, 16);
}

/** SHA-256 hex of a string, via Web Crypto (edge-safe). */
async function sha256Hex(data: string): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Agent id for a legacy API key — shared with the MCP tools' api_key path. */
export async function legacyAgentIdForToken(token: string): Promise<string> {
	return `legacy-bearer:${await legacyKeyFingerprint(token)}`;
}

function acceptLegacy(request: Request, bodyText: string, idSuffix: string): AgentAuthOutcome {
	const profileUrl = extractProfileUrl(request.headers.get("UCP-Agent"));
	return {
		ok: true,
		agent: { ...SYNTHETIC_LEGACY_AGENT, id: `legacy-bearer:${idSuffix}` },
		authMethod: "api-key",
		bodyText,
		isLegacy: true,
		...(profileUrl ? { profileUrl } : {}),
	};
}

async function safeReadBody(request: Request): Promise<string> {
	try {
		return await request.text();
	} catch {
		return "";
	}
}

function extractProfileUrl(header: string | null): string | undefined {
	if (!header) return undefined;
	return header.match(/profile="([^"]+)"/)?.[1];
}

function getValidApiKeys(): Set<string> {
	const keys = process.env.AGENT_API_KEYS || "";
	return new Set(
		keys
			.split(",")
			.map((k) => k.trim())
			.filter(Boolean),
	);
}

/**
 * Whether the empty-`AGENT_API_KEYS` legacy bearer fallback may accept callers.
 * Permissive in dev/test; in production requires an explicit
 * `UCP_ALLOW_ANONYMOUS_LEGACY=true` opt-in so an unconfigured deploy fails
 * closed instead of granting full-scope access to anyone (CWE-1188).
 */
function legacyAnonymousAllowed(): boolean {
	return process.env.NODE_ENV !== "production" || process.env.UCP_ALLOW_ANONYMOUS_LEGACY === "true";
}
