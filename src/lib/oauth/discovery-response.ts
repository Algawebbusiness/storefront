import { oauthMetadataResponse } from "@modelcontextprotocol/server";
import {
	authorizationServerMetadata,
	MCP_SHOP_PATH,
	mcpShopResource,
	publicOrigin,
	UCP_REST_PATH,
	ucpRestResource,
} from "./discovery";
import { UCP_SCOPES, VALID_SCOPES } from "./scopes";
import { isUcpEnabled, siteAllows } from "@/lib/site/features";

const UCP_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${UCP_REST_PATH}`;
const MCP_RESOURCE_METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_SHOP_PATH}`;

/** The protected resource a metadata request names (RFC 9728 §3.1 path insertion). */
function resourceFor(request: Request, origin: string) {
	const path = new URL(request.url).pathname.replace(/\/+$/, "");
	if (path === UCP_RESOURCE_METADATA_PATH) {
		if (!isUcpEnabled()) return null;
		return {
			resourceServerUrl: new URL(ucpRestResource(origin)),
			scopesSupported: [...UCP_SCOPES],
			resourceName: "Storefront UCP REST endpoint",
		};
	}
	// The site layer can switch the storefront MCP server off (features.mcp).
	if (path === MCP_RESOURCE_METADATA_PATH && !siteAllows("mcp")) return null;
	return {
		resourceServerUrl: new URL(mcpShopResource(origin)),
		scopesSupported: [...VALID_SCOPES],
		resourceName: "Storefront MCP commerce endpoint",
	};
}

/**
 * Serve the discovery documents (RFC 8414 + RFC 9728 for `/mcp/shop` and the
 * UCP REST endpoint) for this request, with the SDK's CORS / OPTIONS / 405
 * handling. Returns 404 for any other path.
 */
export function oauthDiscoveryResponse(request: Request): Response {
	// Production must name its public origin: deriving the issuer from the
	// Host header would let a spoofed Host shape (cacheable) metadata.
	if (process.env.NODE_ENV === "production" && !process.env.NEXT_PUBLIC_STOREFRONT_URL) {
		console.error("[OAuth] NEXT_PUBLIC_STOREFRONT_URL is required to publish OAuth discovery metadata");
		return Response.json(
			{ error: "server_error", error_description: "Authorization server metadata unavailable" },
			{ status: 500 },
		);
	}
	const origin = publicOrigin(request);
	const resource = resourceFor(request, origin);
	if (!resource) return Response.json({ error: "not_found" }, { status: 404 });
	try {
		const response = oauthMetadataResponse(request, {
			oauthMetadata: authorizationServerMetadata(origin),
			...resource,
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
