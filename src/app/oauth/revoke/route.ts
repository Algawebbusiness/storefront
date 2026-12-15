/**
 * OAuth2 token revocation endpoint.
 *
 * Allows clients to revoke refresh tokens.
 * Follows RFC 7009 (OAuth 2.0 Token Revocation).
 *
 * POST /oauth/revoke
 *
 * SEC-13: rate limited like /oauth/token (it authenticates the client, so it
 * would otherwise be an unlimited client_secret oracle), and revocation also
 * drops the server-side Saleor refresh-token binding.
 *
 * Public (metadata-document) clients revoke with client_id alone (RFC 7009
 * §2.1); they must not send a secret. Registered clients authenticate.
 *
 * Either token type ends its whole grant (UCP identity linking: revoking a
 * refresh token MUST invalidate the access tokens issued from it; RFC 7009
 * §2.1 lets an access-token revocation take the refresh token along). Tokens
 * minted before grants existed: a refresh token is revoked alone, an access
 * token just expires.
 */

import { verifyClientSecret } from "@/lib/oauth/config";
import { resolveClient } from "@/lib/oauth/clients";
import { deleteSaleorRefreshToken, revokeGrant, revokeRefreshToken, verifyJwt } from "@/lib/oauth/tokens";
import { clientIp, rateLimit } from "@/lib/rate-limit";

const NO_STORE_HEADERS = { "Cache-Control": "no-store", Pragma: "no-cache" } as const;

export async function POST(request: Request) {
	const contentType = request.headers.get("content-type") || "";
	let body: Record<string, string>;

	try {
		if (contentType.includes("application/x-www-form-urlencoded")) {
			const formData = await request.formData();
			body = Object.fromEntries(formData.entries()) as Record<string, string>;
		} else {
			body = (await request.json()) as Record<string, string>;
		}
	} catch {
		return Response.json({ error: "invalid_request" }, { status: 400 });
	}

	const { token, client_id, client_secret } = body;

	if (!token || !client_id) {
		return Response.json(
			{ error: "invalid_request", error_description: "token and client_id are required" },
			{ status: 400 },
		);
	}

	// ── Brute-force protection on client_secret guessing (CWE-307) ──
	const ip = clientIp(request);
	// Per IP only: a per-client bucket counted before client authentication
	// would let anyone with the (public) client_id block its revocations.
	const ipLimit = await rateLimit(`revoke:ip:${ip}`, 30, 60); // 30 / min per IP
	if (!ipLimit.allowed) {
		const retry = ipLimit.retryAfterSeconds;
		return Response.json(
			{ error: "slow_down", error_description: "Too many revocation requests" },
			{ status: 429, headers: { ...NO_STORE_HEADERS, "Retry-After": String(retry) } },
		);
	}

	// Validate client
	const resolved = await resolveClient(client_id, { ip });
	if (!resolved.ok && resolved.error === "temporarily_unavailable") {
		return Response.json({ error: "temporarily_unavailable" }, { status: 503, headers: NO_STORE_HEADERS });
	}
	const client = resolved.ok ? resolved.client : null;
	const authenticated =
		client !== null &&
		(client.token_endpoint_auth_method === "none"
			? client_secret === undefined
			: typeof client_secret === "string" &&
				client_secret !== "" &&
				verifyClientSecret(client, client_secret));
	if (!authenticated) {
		return Response.json({ error: "invalid_client" }, { status: 401, headers: NO_STORE_HEADERS });
	}

	// Verify and revoke
	const payload = verifyJwt(token);
	if (payload && payload.client_id === client_id) {
		if (payload.gid) await revokeGrant(payload.gid);
		if (payload.type === "refresh") {
			await revokeRefreshToken(payload.jti);
			await deleteSaleorRefreshToken(payload.jti);
		}
		console.log(`[OAuth] Token revoked: client=${client_id} user=${payload.sub} type=${payload.type}`);
	}

	// RFC 7009: always return 200, even if token was invalid
	return new Response(null, { status: 200, headers: NO_STORE_HEADERS });
}
