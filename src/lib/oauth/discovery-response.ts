import { oauthMetadataResponse } from "@modelcontextprotocol/server";
import { authorizationServerMetadata, mcpShopResource, publicOrigin } from "./discovery";
import { VALID_SCOPES } from "./scopes";

/**
 * Serve the two discovery documents (RFC 8414 + RFC 9728) for this request,
 * with the SDK's CORS / OPTIONS / 405 handling. Returns 404 for any other path.
 */
export function oauthDiscoveryResponse(request: Request): Response {
	const origin = publicOrigin(request);
	try {
		const response = oauthMetadataResponse(request, {
			oauthMetadata: authorizationServerMetadata(origin),
			resourceServerUrl: new URL(mcpShopResource(origin)),
			scopesSupported: [...VALID_SCOPES],
			resourceName: "Storefront MCP commerce endpoint",
			// HTTPS is enforced for real deployments; plain http is only
			// accepted outside production (localhost is always accepted).
			dangerouslyAllowInsecureIssuerUrl: process.env.NODE_ENV !== "production",
		});
		if (!response) return Response.json({ error: "not_found" }, { status: 404 });
		if (response.ok) response.headers.set("Cache-Control", "public, max-age=3600");
		return response;
	} catch (error) {
		console.error(
			"[OAuth] Discovery metadata misconfigured:",
			error instanceof Error ? error.message : error,
		);
		return Response.json(
			{ error: "server_error", error_description: "Authorization server metadata unavailable" },
			{ status: 500 },
		);
	}
}
