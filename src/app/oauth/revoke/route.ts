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
 */

import { getClient, verifyClientSecret } from "@/lib/oauth/config";
import { deleteSaleorRefreshToken, revokeRefreshToken, verifyJwt } from "@/lib/oauth/tokens";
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

	if (!token || !client_id || !client_secret) {
		return Response.json(
			{ error: "invalid_request", error_description: "token, client_id, and client_secret are required" },
			{ status: 400 },
		);
	}

	// ── Brute-force protection on client_secret guessing (CWE-307) ──
	const ip = clientIp(request);
	const [ipLimit, clientLimit] = await Promise.all([
		rateLimit(`revoke:ip:${ip}`, 30, 60), // 30 / min per IP
		rateLimit(`revoke:client:${client_id}`, 60, 60), // 60 / min per client
	]);
	if (!ipLimit.allowed || !clientLimit.allowed) {
		const retry = Math.max(ipLimit.retryAfterSeconds, clientLimit.retryAfterSeconds);
		return Response.json(
			{ error: "slow_down", error_description: "Too many revocation requests" },
			{ status: 429, headers: { ...NO_STORE_HEADERS, "Retry-After": String(retry) } },
		);
	}

	// Validate client
	const client = getClient(client_id);
	if (!client || !verifyClientSecret(client, client_secret)) {
		return Response.json({ error: "invalid_client" }, { status: 401, headers: NO_STORE_HEADERS });
	}

	// Verify and revoke
	const payload = verifyJwt(token);
	if (payload && payload.type === "refresh" && payload.client_id === client_id) {
		await revokeRefreshToken(payload.jti);
		await deleteSaleorRefreshToken(payload.jti);
		console.log(`[OAuth] Token revoked: client=${client_id} user=${payload.sub}`);
	}

	// RFC 7009: always return 200, even if token was invalid
	return new Response(null, { status: 200, headers: NO_STORE_HEADERS });
}
