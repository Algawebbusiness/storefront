import {
	bearerAuthChallengeResponse,
	createMcpHandler,
	getOAuthProtectedResourceMetadataUrl,
	OAuthError,
} from "@modelcontextprotocol/server";
import { verifyAgentRequest } from "@/lib/commerce/identity/authenticate";
import { createShopServer } from "@/lib/channels/mcp";
import { ucpAuthContextFor } from "@/lib/channels/ucp/platform-profile";
import { siteAllows } from "@/lib/site/features";
import {
	hasAgentCredentials,
	hasHttpSignature,
	jsonRpcError,
	rebuildRequest,
	serveMcp,
	shopContextFromAuthInfo,
	shopResourceUrl,
	toAuthInfo,
} from "@/lib/channels/mcp/http";

/**
 * Authenticated MCP endpoint: carts, checkout, payment and orders.
 *
 * Authentication happens here, at the HTTP layer, before the MCP handler
 * runs (code review SEC-04): an OAuth bearer from our authorization server,
 * an RFC 9421-signed request from a registered UCP platform (key from the
 * `UCP-Agent` profile), or a legacy API key as bearer, all verified
 * by the same `verifyAgentRequest` as the UCP/ACP REST routes. Without valid
 * credentials the answer is `401` with
 * `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp/shop"`
 * so MCP hosts can discover the authorization server (RFC 9728). A suspended
 * or revoked agent gets `403`.
 *
 * OAuth access tokens must be bound to this endpoint (RFC 8707 `aud` =
 * the absolute `/mcp/shop` URL, requested with `resource` at
 * /oauth/authorize); tokens issued without a resource stay valid for the
 * UCP/ACP REST routes only. Discovery: `/.well-known/oauth-authorization-server`.
 *
 * The verified identity reaches the tools as a Principal via the SDK's
 * `authInfo` pass-through; tools never take credentials as arguments.
 * Both protocol revisions are served, as on `/mcp`.
 */

const handler = createMcpHandler((sdkCtx) => createShopServer(shopContextFromAuthInfo(sdkCtx.authInfo)), {
	onerror: (error) => console.error("[MCP shop] Request handling error:", error.message),
});

function challenge(request: Request, reason: string): Response {
	return bearerAuthChallengeResponse(new OAuthError("invalid_token", reason), {
		resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(shopResourceUrl(request)),
	});
}

async function handleShopRequest(request: Request): Promise<Response> {
	// Site layer: features.mcp = false in src/site/config.ts switches the endpoint off.
	if (!siteAllows("mcp")) return new Response("Not Found", { status: 404 });
	const startedAt = Date.now();
	if (!hasAgentCredentials(request)) return challenge(request, "Agent credentials required");

	// Signature path only when the request is signed: an OAuth MCP host that
	// happens to send UCP-Agent is not subject to the UCP identity binding.
	const ucp = hasHttpSignature(request) ? ucpAuthContextFor(request) : undefined;
	const verify = await verifyAgentRequest(request, {
		expectedResource: shopResourceUrl(request).href,
		...(ucp && { ucp }),
	});
	if (!verify.ok) {
		if (verify.status === 403) return jsonRpcError(403, -32001, verify.reason);
		if (verify.status === 401) return challenge(request, verify.reason);
		return jsonRpcError(verify.status, -32000, verify.reason);
	}

	return serveMcp(handler, rebuildRequest(request, verify.bodyText), {
		endpoint: "/mcp/shop",
		startedAt,
		authInfo: toAuthInfo(verify),
	});
}

export async function GET(request: Request) {
	return handleShopRequest(request);
}

export async function POST(request: Request) {
	return handleShopRequest(request);
}

export async function DELETE(request: Request) {
	return handleShopRequest(request);
}
