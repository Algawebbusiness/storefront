import { oauthDiscoveryResponse } from "@/lib/oauth/discovery-response";

/**
 * OAuth discovery for MCP hosts (see `src/lib/oauth/discovery.ts`):
 * RFC 8414 authorization server metadata and RFC 9728 protected resource
 * metadata for `/mcp/shop`. Public, CORS-enabled, cacheable.
 */
export function GET(request: Request) {
	return oauthDiscoveryResponse(request);
}

export function HEAD(request: Request) {
	return oauthDiscoveryResponse(request);
}

export function OPTIONS(request: Request) {
	return oauthDiscoveryResponse(request);
}
