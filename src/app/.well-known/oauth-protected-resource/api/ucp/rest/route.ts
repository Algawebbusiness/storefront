import { oauthDiscoveryResponse } from "@/lib/oauth/discovery-response";

/**
 * RFC 9728 protected resource metadata for the UCP REST endpoint (UCP identity
 * linking, "Discovery", step 1): names this store's authorization server as
 * the issuer platforms link buyer accounts with. 404 while UCP is disabled.
 * Public, CORS-enabled, cacheable.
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
