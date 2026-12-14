/**
 * OAuth client resolution: registered clients (`OAUTH_CLIENTS`) first, then
 * Client ID Metadata Documents for https `client_id`s (MCP authorization
 * 2026-07-28: pre-registered, then CIMD; dynamic registration is not offered).
 */

import { cimdAllowedScopes, getClient, type OAuthClient } from "./config";
import { isCimdClientId, resolveCimdClient } from "./cimd";

export type ClientResolution =
	| { ok: true; client: OAuthClient }
	| { ok: false; error: "invalid_client" | "temporarily_unavailable"; description: string };

export async function resolveClient(clientId: string, ctx: { ip: string }): Promise<ClientResolution> {
	const registered = getClient(clientId);
	if (registered) return { ok: true, client: registered };
	if (!isCimdClientId(clientId)) return { ok: false, error: "invalid_client", description: "Unknown client" };

	const resolved = await resolveCimdClient(clientId, ctx);
	if (!resolved.ok) return { ok: false, error: resolved.error, description: resolved.reason };

	const { client } = resolved;
	return {
		ok: true,
		client: {
			client_id: client.client_id,
			client_secret_hash: "",
			redirect_uris: client.redirect_uris,
			name: client.name,
			allowed_scopes: cimdAllowedScopes(client.client_id),
			token_endpoint_auth_method: "none",
			grant_types: client.grant_types,
			metadata_document: { host: client.host, logo: client.logo },
		},
	};
}
