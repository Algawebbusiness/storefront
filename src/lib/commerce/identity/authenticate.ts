/**
 * Agent authentication for ACP/UCP protocol endpoints.
 *
 * Two paths:
 *   1. Signed request (Phase B3, preferred): UCP-Signature + UCP-Agent headers
 *      → look up agent in registry → verify ed25519 signature over raw body.
 *   2. Legacy bearer (Phase B9 dual-mode, deprecated): Authorization: Bearer
 *      <token-from-AGENT_API_KEYS>. Maps to SYNTHETIC_LEGACY_AGENT.
 *   3. OAuth2 JWT (orthogonal): Authorization: Bearer eyJ...
 *      → customer-scoped, returns userContext for Saleor mutations.
 *
 * All routes use the single async `verifyAgentRequest` entry point (returns
 * AgentIdentity + consumed body + optional OAuth userContext). The legacy
 * synchronous `validateAgentApiKey`/`validateOAuthToken` wrappers were removed
 * once every ACP/UCP route was migrated (Block 4).
 */

import { lookupAgent } from "@/lib/commerce/identity/registry";
import type { AuthMethod } from "@/lib/commerce/model/principal";
import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";
import {
	buildSigningString,
	parseSignatureHeader,
	sha256Hex,
	verifyDetached,
} from "@/lib/commerce/identity/request-signing";
import { getAgentForOauthClient } from "@/lib/oauth/config";
import { verifyJwt, type JwtPayload } from "@/lib/oauth/tokens";
import { mapOAuthToAgentScopes } from "@/lib/oauth/scopes";
import { sameResource } from "@/lib/oauth/discovery";
import { getStore } from "@/lib/store";
import { matchesAnySecret, timingSafeEqualStr } from "@/lib/timing-safe-equal";

/** Max clock skew (seconds) for a signed request's UCP-Timestamp. */
const MAX_SIGNATURE_SKEW_S = 300;
/**
 * How long a used nonce is remembered (SEC-12). A timestamp is accepted for
 * `now ± skew`, so one signature stays valid for up to 2 × skew; the nonce
 * must outlive that (plus margin), or it can be replayed once it expires.
 */
const NONCE_TTL_S = 2 * MAX_SIGNATURE_SKEW_S + 60;
/** Nonce shape: token characters only, bounded length (SEC-12). */
const NONCE_PATTERN = /^[A-Za-z0-9._~+/=:-]{1,128}$/;
/** Unix seconds as plain digits — no exponents, signs, hex or whitespace. */
const TIMESTAMP_PATTERN = /^\d{1,12}$/;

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
	public_key: "",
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

/** Failed authentication: status code + machine-readable reason. */
export interface AgentAuthFailure {
	ok: false;
	status: 401 | 403;
	reason: string;
}

export type AgentAuthOutcome = AgentAuthSuccess | AgentAuthFailure;

export interface VerifyAgentRequestOptions {
	/**
	 * RFC 8707 resource identifier of the endpoint being called (e.g. the
	 * absolute `/mcp/shop` URL). OAuth access tokens must carry it as `aud`.
	 * When omitted (UCP/ACP REST), only tokens WITHOUT an audience are accepted,
	 * so a token issued for one resource cannot be replayed at another.
	 * Signed requests and API-key bearers are not audience-bound.
	 */
	expectedResource?: string;
}

/**
 * Authenticate an incoming UCP/ACP request.
 *
 * Order of checks:
 *   1. UCP-Signature header → look up agent, verify ed25519 over raw body.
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
	const signatureHeader = request.headers.get("UCP-Signature");
	const agentIdHeader = request.headers.get("UCP-Agent");

	// ── 1. Signed request path (B3 preferred) ──
	if (signatureHeader && agentIdHeader) {
		return verifySignedRequest(request, signatureHeader, agentIdHeader);
	}

	const authHeader = request.headers.get("Authorization");
	if (authHeader && authHeader.startsWith("Bearer ")) {
		const token = authHeader.slice(7).trim();
		const bodyText = await safeReadBody(request);

		// ── 2. OAuth2 JWT (orthogonal customer-scoped path) ──
		if (token.startsWith("eyJ")) {
			return verifyOAuthBearer(token, request, bodyText, options.expectedResource);
		}

		// ── 3. Legacy bearer fallback (B9 dual-mode) ──
		return await verifyLegacyBearer(token, request, bodyText);
	}

	return { ok: false, status: 401, reason: "Missing UCP-Signature or Authorization header" };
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

async function verifySignedRequest(
	request: Request,
	signatureHeader: string,
	agentIdHeader: string,
): Promise<AgentAuthOutcome> {
	const parsed = parseSignatureHeader(signatureHeader);
	if (!parsed) {
		return { ok: false, status: 401, reason: "Malformed UCP-Signature header" };
	}
	if (parsed.alg !== "ed25519") {
		return { ok: false, status: 401, reason: `Unsupported signature algorithm: ${parsed.alg}` };
	}

	// ── Anti-replay inputs (CWE-347): timestamp + per-request nonce ──
	const timestamp = request.headers.get("UCP-Timestamp");
	const nonce = request.headers.get("UCP-Nonce");
	if (!timestamp || !nonce) {
		return { ok: false, status: 401, reason: "Missing UCP-Timestamp or UCP-Nonce header" };
	}
	if (!NONCE_PATTERN.test(nonce)) {
		return { ok: false, status: 401, reason: "Malformed UCP-Nonce header" };
	}
	const tsNum = TIMESTAMP_PATTERN.test(timestamp) ? Number(timestamp) : Number.NaN;
	const nowS = Math.floor(Date.now() / 1000);
	if (!Number.isFinite(tsNum) || Math.abs(nowS - tsNum) > MAX_SIGNATURE_SKEW_S) {
		return { ok: false, status: 401, reason: "Request timestamp outside allowed window" };
	}

	// UCP-Agent may be a bare ID or a structured value ("id=...,profile=...").
	const agentId = extractAgentId(agentIdHeader);
	const profileUrl = extractProfileUrl(agentIdHeader);

	const lookup = await lookupAgent(agentId);
	if (!lookup.found) {
		const reason =
			lookup.reason === "unknown"
				? "Unknown agent"
				: lookup.reason === "suspended"
					? "Agent suspended"
					: "Agent revoked";
		return { ok: false, status: lookup.reason === "unknown" ? 401 : 403, reason };
	}

	// Read the body strictly — a read failure must NOT fail open (was "" before).
	let bodyText: string;
	try {
		bodyText = await request.text();
	} catch {
		return { ok: false, status: 401, reason: "Could not read request body" };
	}

	// Verify the signature over the canonical request string (method + path +
	// query + timestamp + nonce + body hash), not the bare body.
	const url = new URL(request.url);
	const signingString = buildSigningString({
		method: request.method,
		pathWithQuery: url.pathname + url.search,
		timestamp,
		nonce,
		bodyHashHex: await sha256Hex(bodyText),
	});
	const valid = await verifyDetached(signingString, parsed.sig, lookup.agent.public_key);
	if (!valid) {
		return { ok: false, status: 401, reason: "Invalid signature" };
	}

	// Reject a replayed nonce (atomic set-if-absent, scoped per agent). The TTL
	// covers the full validity of the timestamp, not just the skew (SEC-12).
	const fresh = await getStore().setnx(`ucp:nonce:${lookup.agent.id}:${nonce}`, "1", NONCE_TTL_S);
	if (!fresh) {
		return { ok: false, status: 401, reason: "Replayed request nonce" };
	}

	return {
		ok: true,
		agent: lookup.agent,
		authMethod: "http-signature",
		bodyText,
		isLegacy: false,
		...(profileUrl ? { profileUrl } : {}),
	};
}

async function verifyOAuthBearer(
	token: string,
	request: Request,
	bodyText: string,
	expectedResource: string | undefined,
): Promise<AgentAuthOutcome> {
	let payload: JwtPayload | null;
	try {
		payload = verifyJwt(token);
	} catch {
		return { ok: false, status: 401, reason: "Invalid OAuth token" };
	}
	if (!payload || payload.type !== "access") {
		return { ok: false, status: 401, reason: "Invalid OAuth token type" };
	}

	// RFC 8707 audience restriction: a resource-bound token is accepted only by
	// that resource, and an audience-requiring resource only takes bound tokens.
	if (expectedResource) {
		if (!payload.aud || !sameResource(payload.aud, expectedResource)) {
			return { ok: false, status: 401, reason: "OAuth token audience mismatch" };
		}
	} else if (payload.aud) {
		return { ok: false, status: 401, reason: "OAuth token is bound to another resource" };
	}

	const profileUrl = extractProfileUrl(request.headers.get("UCP-Agent"));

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
	// A token minted before its client was mapped carries no agent_id claim;
	// it still acts for the agent the client maps to now (and its status).
	const boundAgentId =
		payload.agent_id ?? (payload.client_id ? getAgentForOauthClient(payload.client_id) : null) ?? undefined;
	if (boundAgentId) {
		const lookup = await lookupAgent(boundAgentId);
		if (!lookup.found) {
			// SECURITY (SEC-08): a token bound to a suspended/revoked (or unknown)
			// agent must NOT fall back to the synthetic full-scope agent — that
			// turned a suspension into a $10k-cap upgrade for up to 30 days.
			return {
				ok: false,
				status: lookup.reason === "unknown" ? 401 : 403,
				reason:
					lookup.reason === "unknown"
						? "Unknown agent"
						: lookup.reason === "suspended"
							? "Agent suspended"
							: "Agent revoked",
			};
		}
		isLegacy = false;
		agent = {
			...lookup.agent,
			scope: lookup.agent.scope.filter((s) => consentedScopes.includes(s)),
		};
	}

	return {
		ok: true,
		agent,
		authMethod: "oauth",
		bodyText,
		isLegacy,
		...(profileUrl ? { profileUrl } : {}),
		userContext: {
			userId: payload.sub,
			email: payload.email,
			scope: payload.scope,
			// Saleor access token is no longer embedded in the JWT (CWE-522);
			// ownership checks use the verified email, not this token.
			saleorToken: "",
		},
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

function extractAgentId(header: string): string {
	// Accept "agent-id" or "id=agent-id,profile=..." or "agent-id;profile=..."
	const idMatch = header.match(/(?:^|[\s,;])id="?([^",;]+)"?/);
	if (idMatch?.[1]) return idMatch[1].trim();
	// Otherwise treat the whole header (minus profile=) as the bare ID.
	return header.split(/[,;]/)[0]!.trim();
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
