/**
 * OAuth2 token endpoint.
 *
 * Exchanges authorization codes for access/refresh tokens (grant_type=authorization_code).
 * Rotates refresh tokens for new access tokens (grant_type=refresh_token).
 *
 * Security:
 * - Registered clients (OAUTH_CLIENTS) authenticate with client_id + client_secret
 * - Metadata-document clients (https client_id, ./lib/oauth/cimd.ts) are public:
 *   token_endpoint_auth_method "none", so they MUST NOT send a secret
 *   (invalid_client if they do); PKCE binds the code to them
 * - PKCE verification for authorization_code grant
 * - Authorization codes are single-use
 * - Refresh tokens are single-use (rotated on each exchange)
 * - Timing-safe comparisons for all secrets
 * - No tokens in URL — only POST body
 * - RFC 8707: a token authorized for a resource (at /oauth/authorize) carries
 *   it as `aud`, kept across refreshes; the token request cannot add or
 *   change it (`invalid_target`)
 */

import { checkOAuthAgentStatus } from "@/lib/oauth/agent-status";
import { type OAuthClient, getAgentForOauthClient, verifyClientSecret } from "@/lib/oauth/config";
import { resolveClient } from "@/lib/oauth/clients";
import { consumeAuthorizationCode } from "@/lib/oauth/codes";
import { verifyPkce } from "@/lib/oauth/pkce";
import { parseScopes } from "@/lib/oauth/scopes";
import { saleorTokenRefresh } from "@/lib/oauth/saleor-auth";
import { clientIp, rateLimit } from "@/lib/rate-limit";
import { publicOrigin, sameResource, validateResource } from "@/lib/oauth/discovery";
import {
	claimRefreshToken,
	createTokenPair,
	deleteSaleorRefreshToken,
	getSaleorRefreshToken,
	isGrantRevoked,
	releaseRefreshTokenClaim,
	verifyJwt,
} from "@/lib/oauth/tokens";

/**
 * RFC 6749 §5.1: responses carrying tokens (and, by extension, errors from
 * this endpoint) must never be cached by the client or an intermediary.
 */
const NO_STORE_HEADERS = { "Cache-Control": "no-store", Pragma: "no-cache" } as const;

interface TokenRequest {
	grant_type: string;
	code?: string;
	redirect_uri?: string;
	client_id?: string;
	client_secret?: string;
	code_verifier?: string;
	refresh_token?: string;
	resource?: string;
}

/** Parse both application/x-www-form-urlencoded and application/json */
async function parseBody(request: Request): Promise<TokenRequest> {
	const contentType = request.headers.get("content-type") || "";

	if (contentType.includes("application/x-www-form-urlencoded")) {
		const formData = await request.formData();
		return Object.fromEntries(formData.entries()) as unknown as TokenRequest;
	}

	return (await request.json()) as TokenRequest;
}

export async function POST(request: Request) {
	let body: TokenRequest;
	try {
		body = await parseBody(request);
	} catch {
		return errorResponse("invalid_request", "Malformed request body", 400);
	}

	const { grant_type, client_id, client_secret } = body;

	if (!client_id || typeof client_id !== "string") {
		return errorResponse("invalid_client", "client_id is required", 401);
	}

	// ── Brute-force protection on client_secret / code / refresh guessing (CWE-307) ──
	const ip = clientIp(request);
	const ipLimit = await rateLimit(`token:ip:${ip}`, 60, 60); // 60 / min per IP
	if (!ipLimit.allowed) return slowDown(ipLimit.retryAfterSeconds);

	// ── Validate client credentials ──

	const resolved = await resolveClient(client_id, { ip });
	if (!resolved.ok) {
		return resolved.error === "temporarily_unavailable"
			? errorResponse("temporarily_unavailable", resolved.description, 503)
			: errorResponse("invalid_client", resolved.description, 401);
	}
	const client = resolved.client;

	if (client.token_endpoint_auth_method === "none") {
		// A public client that presents credentials is misconfigured or not who it claims (CIMD draft).
		if (client_secret !== undefined || request.headers.has("authorization")) {
			return errorResponse("invalid_client", "This client is public and must not authenticate", 401);
		}
		// No per-client budget here: a public client (one client_id shared by
		// every user of, say, VS Code) has no secret to guess, codes are
		// single-use and PKCE-bound, and anyone could spend that budget for all.
	} else {
		// Registered clients keep a per-client budget against secret guessing
		// spread over many IPs. Counted only for known clients, so unknown ids
		// cannot grow the counter space.
		const clientLimit = await rateLimit(`token:client:${client_id}`, 120, 60); // 120 / min per client
		if (!clientLimit.allowed) return slowDown(clientLimit.retryAfterSeconds);
		if (!client_secret || typeof client_secret !== "string") {
			return errorResponse("invalid_client", "client_id and client_secret are required", 401);
		}
		if (!verifyClientSecret(client, client_secret)) {
			console.warn(`[OAuth] Invalid client_secret for client=${client_id}`);
			return errorResponse("invalid_client", "Invalid client credentials", 401);
		}
	}

	// ── Route by grant type ──

	if (
		(grant_type === "authorization_code" || grant_type === "refresh_token") &&
		!client.grant_types.includes(grant_type)
	) {
		return errorResponse("unauthorized_client", `This client is not registered for ${grant_type}`, 400);
	}

	const origin = publicOrigin(request);
	switch (grant_type) {
		case "authorization_code":
			return handleAuthorizationCodeGrant(body, client, origin);
		case "refresh_token":
			return handleRefreshTokenGrant(body, client, origin);
		default:
			return errorResponse("unsupported_grant_type", `Unsupported grant_type: ${grant_type}`, 400);
	}
}

/**
 * RFC 8707 audience for a token. The audience is fixed at authorization time
 * (the `resource` the customer consented to at /oauth/authorize) and carried
 * by the code and every refresh token. A token request may repeat it, but
 * cannot add or change it: an unknown resource, or one that differs from the
 * binding (including asking for one when none was authorized), is
 * `invalid_target`.
 */
function resolveAudience(
	bound: string | undefined,
	requested: unknown,
	origin: string,
): { ok: true; audience: string | undefined } | { ok: false } {
	if (requested === undefined || requested === null || requested === "") return { ok: true, audience: bound };
	if (typeof requested !== "string") return { ok: false };
	const validated = validateResource(requested, origin);
	if (!validated) return { ok: false };
	if (!bound || !sameResource(bound, validated)) return { ok: false };
	return { ok: true, audience: bound };
}

async function handleAuthorizationCodeGrant(body: TokenRequest, client: OAuthClient, origin: string) {
	const clientId = client.client_id;
	const { code, redirect_uri, code_verifier } = body;

	if (!code || !redirect_uri || !code_verifier) {
		return errorResponse("invalid_request", "code, redirect_uri, and code_verifier are required", 400);
	}

	// ── Consume authorization code (single-use) ──

	const stored = await consumeAuthorizationCode(code, clientId, redirect_uri);
	if (!stored) {
		console.warn(`[OAuth] Invalid/expired/reused authorization code for client=${clientId}`);
		return errorResponse("invalid_grant", "Invalid, expired, or already-used authorization code", 400);
	}

	// ── Verify PKCE ──

	if (!verifyPkce(code_verifier, stored.codeChallenge, stored.codeChallengeMethod)) {
		console.warn(`[OAuth] PKCE verification failed for client=${clientId}`);
		return errorResponse("invalid_grant", "PKCE verification failed", 400);
	}

	const audience = resolveAudience(stored.resource, body.resource, origin);
	if (!audience.ok) {
		return errorResponse("invalid_target", "Unknown or mismatched resource", 400);
	}

	// ── Issue tokens ──

	const agentId = getAgentForOauthClient(clientId) ?? undefined;
	// SEC-08: never mint tokens for a suspended/revoked/unknown agent binding.
	const agentStatus = await checkOAuthAgentStatus(agentId);
	if (!agentStatus.ok) {
		console.warn(`[OAuth] Code exchange refused for client=${clientId}: ${agentStatus.reason}`);
		return errorResponse("invalid_grant", agentStatus.reason, 400);
	}
	const tokens = await createTokenPair({
		userId: stored.userId,
		email: stored.userEmail,
		scope: stored.scope,
		clientId,
		saleorToken: stored.saleorAccessToken,
		saleorRefreshToken: stored.saleorRefreshToken,
		agentId,
		audience: audience.audience,
		issueRefreshToken: client.grant_types.includes("refresh_token"),
	});

	console.log(
		`[OAuth] Token issued: client=${clientId} user=${stored.userId} scope=${stored.scope}` +
			(agentId ? ` agent=${agentId}` : ""),
	);

	return Response.json(
		{
			access_token: tokens.access_token,
			token_type: "Bearer",
			expires_in: tokens.expires_in,
			refresh_token: tokens.refresh_token,
			scope: stored.scope,
		},
		{ headers: NO_STORE_HEADERS },
	);
}

async function handleRefreshTokenGrant(body: TokenRequest, client: OAuthClient, origin: string) {
	const clientId = client.client_id;
	const { refresh_token } = body;

	if (!refresh_token) {
		return errorResponse("invalid_request", "refresh_token is required", 400);
	}

	// ── Verify refresh token ──

	const payload = verifyJwt(refresh_token);
	if (!payload || payload.type !== "refresh") {
		return errorResponse("invalid_grant", "Invalid refresh token", 400);
	}

	// Check client binding
	if (payload.client_id !== clientId) {
		console.warn(`[OAuth] Refresh token client mismatch: expected=${clientId} got=${payload.client_id}`);
		return errorResponse("invalid_grant", "Token was not issued to this client", 400);
	}

	// A revoked grant (any of its tokens went to /oauth/revoke) mints nothing,
	// so a rotated refresh token dies with the one that was revoked.
	let grantRevoked: boolean;
	try {
		grantRevoked = await isGrantRevoked(payload);
	} catch {
		return errorResponse("temporarily_unavailable", "Please retry the refresh later", 503);
	}
	if (grantRevoked) {
		return errorResponse("invalid_grant", "Refresh token has been revoked", 400);
	}

	// Narrow the scope to what this client is allowed *now* (SEC-13): tightening
	// OAUTH_CLIENT_SCOPES takes effect at the next refresh, not after 30 days.
	const scope = parseScopes(payload.scope)
		.filter((s) => client.allowed_scopes.includes(s))
		.join(" ");
	if (!scope) {
		return errorResponse("invalid_grant", "No granted scope is still allowed for this client", 400);
	}

	// Checked before the claim so a bad `resource` doesn't burn the token.
	const audience = resolveAudience(payload.aud, body.resource, origin);
	if (!audience.ok) {
		return errorResponse("invalid_target", "Unknown or mismatched resource", 400);
	}

	// SEC-08: a refresh must not keep a suspended/revoked agent binding alive.
	// (Checked before the claim so a suspension doesn't burn the token.)
	const agentId = payload.agent_id ?? getAgentForOauthClient(clientId) ?? undefined;
	const agentStatus = await checkOAuthAgentStatus(agentId);
	if (!agentStatus.ok) {
		console.warn(`[OAuth] Refresh refused for client=${clientId}: ${agentStatus.reason}`);
		return errorResponse("invalid_grant", agentStatus.reason, 400);
	}

	// ── Atomically redeem the single-use refresh token (SEC-13) ──
	// SETNX on the revocation marker: of concurrent requests with the same
	// token exactly one proceeds; replays and revoked tokens stop here.
	if (!(await claimRefreshToken(payload.jti))) {
		console.warn(`[OAuth] Revoked/reused refresh token: client=${clientId} user=${payload.sub}`);
		return errorResponse("invalid_grant", "Refresh token has been revoked", 400);
	}

	// ── Look up the server-side Saleor refresh token bound to this jti ──
	// (CWE-522: it is no longer carried inside the JWT.) Missing ⇒ the binding
	// expired, was revoked, or predates this scheme ⇒ force re-auth.
	const saleorRefreshToken = await getSaleorRefreshToken(payload.jti);
	if (!saleorRefreshToken) {
		return errorResponse(
			"invalid_grant",
			"Refresh token is no longer valid; re-authentication required",
			400,
		);
	}

	// Exchange the Saleor refresh token for a fresh Saleor access token.
	const refreshed = await saleorTokenRefresh(saleorRefreshToken);
	if (!refreshed.ok) {
		if (refreshed.transient) {
			// Saleor unreachable — not a verdict on the token. Un-claim so the
			// client can retry with the same refresh token.
			await releaseRefreshTokenClaim(payload.jti);
			return errorResponse("temporarily_unavailable", "Please retry the refresh later", 503);
		}
		// Saleor rejected it (expired/revoked): the token stays burned.
		await deleteSaleorRefreshToken(payload.jti);
		return errorResponse("invalid_grant", "Saleor session expired; re-authentication required", 400);
	}

	// ── Drop the old Saleor binding and issue a new pair ──
	await deleteSaleorRefreshToken(payload.jti);

	const tokens = await createTokenPair({
		userId: payload.sub,
		email: payload.email,
		scope,
		clientId,
		saleorToken: refreshed.token,
		saleorRefreshToken,
		agentId,
		audience: audience.audience,
		...(payload.gid && { grantId: payload.gid }),
	});

	console.log(`[OAuth] Token refreshed: client=${clientId} user=${payload.sub}`);

	return Response.json(
		{
			access_token: tokens.access_token,
			token_type: "Bearer",
			expires_in: tokens.expires_in,
			refresh_token: tokens.refresh_token,
			scope,
		},
		{ headers: NO_STORE_HEADERS },
	);
}

function errorResponse(error: string, description: string, status: number): Response {
	return Response.json({ error, error_description: description }, { status, headers: NO_STORE_HEADERS });
}

function slowDown(retryAfterSeconds: number): Response {
	return Response.json(
		{ error: "slow_down", error_description: "Too many token requests" },
		{ status: 429, headers: { ...NO_STORE_HEADERS, "Retry-After": String(retryAfterSeconds) } },
	);
}
