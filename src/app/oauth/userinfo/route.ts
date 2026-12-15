/**
 * OAuth2 UserInfo endpoint (OpenID Connect compatible).
 *
 * Returns authenticated user's profile information.
 * Requires a valid access token with "profile" scope.
 *
 * GET /oauth/userinfo
 * Authorization: Bearer <access_token>
 */

import { checkOAuthAgentStatus } from "@/lib/oauth/agent-status";
import { getAgentForOauthClient } from "@/lib/oauth/config";
import { verifyJwt, getSaleorAccessToken, isGrantRevoked } from "@/lib/oauth/tokens";
import { hasScope } from "@/lib/oauth/scopes";
import { saleorUserInfo } from "@/lib/oauth/saleor-auth";

export async function GET(request: Request) {
	const authHeader = request.headers.get("Authorization");

	if (!authHeader?.startsWith("Bearer ")) {
		return Response.json(
			{ error: "invalid_token", error_description: "Bearer token required" },
			{ status: 401, headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' } },
		);
	}

	const token = authHeader.slice(7);
	const payload = verifyJwt(token);

	if (!payload || payload.type !== "access") {
		return Response.json(
			{ error: "invalid_token", error_description: "Token is invalid or expired" },
			{ status: 401, headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' } },
		);
	}

	// A revoked grant's access tokens die with it (fail closed if the store is down).
	let revoked: boolean;
	try {
		revoked = await isGrantRevoked(payload);
	} catch {
		return Response.json(
			{ error: "temporarily_unavailable" },
			{ status: 503, headers: { "Retry-After": "5", "Cache-Control": "no-store" } },
		);
	}
	if (revoked) {
		return Response.json(
			{ error: "invalid_token", error_description: "Token has been revoked" },
			{ status: 401, headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' } },
		);
	}

	// SEC-08: the customer delegated to an agent; once it is suspended or
	// revoked its tokens stop reading the customer's profile too.
	const agentStatus = await checkOAuthAgentStatus(
		payload.agent_id ?? (payload.client_id ? getAgentForOauthClient(payload.client_id) : null) ?? undefined,
	);
	if (!agentStatus.ok) {
		return Response.json(
			{ error: "invalid_token", error_description: agentStatus.reason },
			{
				status: agentStatus.status,
				headers: { "WWW-Authenticate": 'Bearer error="invalid_token"', "Cache-Control": "no-store" },
			},
		);
	}

	if (!hasScope(payload.scope, "profile")) {
		return Response.json(
			{ error: "insufficient_scope", error_description: "profile scope required" },
			{ status: 403, headers: { "WWW-Authenticate": 'Bearer error="insufficient_scope", scope="profile"' } },
		);
	}

	// Fetch user from Saleor — the access token lives server-side, keyed by the
	// JWT's jti (CWE-522: it is not embedded in the token itself).
	const saleorToken = await getSaleorAccessToken(payload.jti);
	if (!saleorToken) {
		return Response.json(
			{ error: "server_error", error_description: "Unable to fetch user profile" },
			{ status: 500 },
		);
	}

	const user = await saleorUserInfo(saleorToken);
	if (!user) {
		return Response.json(
			{ error: "server_error", error_description: "Unable to fetch user profile" },
			{ status: 500 },
		);
	}

	// Standard OIDC UserInfo response
	const response: Record<string, unknown> = {
		sub: user.id,
		email: user.email,
		name: [user.firstName, user.lastName].filter(Boolean).join(" ") || undefined,
		given_name: user.firstName || undefined,
		family_name: user.lastName || undefined,
	};

	// Include addresses if scope allows
	if (hasScope(payload.scope, "addresses") && user.addresses) {
		response.addresses = user.addresses.map((a) => ({
			street: a.streetAddress1,
			city: a.city,
			postal_code: a.postalCode,
			country: a.country.code,
			is_default_shipping: a.isDefaultShippingAddress,
			is_default_billing: a.isDefaultBillingAddress,
		}));
	}

	return Response.json(response, {
		headers: { "Cache-Control": "no-store" },
	});
}
