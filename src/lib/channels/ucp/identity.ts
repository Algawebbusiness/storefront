/**
 * UCP identity linking (`dev.ucp.common.identity_linking`; docs/specs/
 * ucp-2026-08-25.md §4.8, spec PR 14), the resource-server half. The
 * authorization server is the store's own (`src/app/oauth/**`), found through
 * RFC 9728 metadata for the REST endpoint and RFC 8414 metadata for the issuer.
 *
 * Hard gates (`config.scopes`): only `dev.ucp.shopping.order:read`, which
 * covers Get Order on the buyer's orders. The platform that completed an order
 * reads it with its own credentials (order.md, "Platform credentials"); every
 * other order needs a linked buyer. Checkout, cart and catalog stay open to
 * agent-authenticated platforms — their scopes are accepted (RFC 8414
 * `scopes_supported`) but gate nothing.
 *
 * Error handling (identity linking, "Error Handling"): `identity_required`
 * (401) and `insufficient_scope` (403) carry an RFC 6750 `Bearer` challenge
 * whose `realm` is the issuer from the RFC 8414 metadata, plus the RFC 9728
 * `resource_metadata` URL, and an `error_response` body.
 */
import { publicOrigin, UCP_REST_PATH } from "@/lib/oauth/discovery";
import { errorMessage, errorResponseBody, type UcpReply } from "./errors";
import type { UcpVersion } from "./versions";

/** Get Order on resources owned by the authenticated user (order.md, "Scopes"). */
export const ORDER_READ_SCOPE = "dev.ucp.shopping.order:read";

/** `config` of the identity linking capability in the business profile. */
export function identityLinkingConfig(): Record<string, unknown> {
	return {
		scopes: {
			[ORDER_READ_SCOPE]: {
				description: {
					plain: "View your orders from this store, including orders placed through other platforms.",
				},
			},
		},
	};
}

export interface BearerChallenge {
	/** RFC 6750 §3.1: `invalid_token` when a token was sent; omitted when none was. */
	error?: "invalid_token" | "insufficient_scope";
	errorDescription?: string;
	/** The full scope set the operation needs (with `insufficient_scope`). */
	scope?: readonly string[];
}

/** RFC 6750 `error_description` characters: printable ASCII without `"` and `\`. */
function descriptionText(text: string): string {
	return text.replace(/[^\x20-\x21\x23-\x5b\x5d-\x7e]/g, "'").slice(0, 200);
}

/** URL of the RFC 9728 metadata for the UCP REST endpoint. */
export function ucpResourceMetadataUrl(request: Request): string {
	return `${publicOrigin(request)}/.well-known/oauth-protected-resource${UCP_REST_PATH}`;
}

/**
 * `WWW-Authenticate` value: `realm` is the issuer exactly as the RFC 8414
 * metadata states it (both derive from {@link publicOrigin}).
 */
export function bearerChallenge(request: Request, challenge: BearerChallenge = {}): string {
	const params: Array<[string, string]> = [["realm", publicOrigin(request)]];
	if (challenge.error) params.push(["error", challenge.error]);
	if (challenge.errorDescription)
		params.push(["error_description", descriptionText(challenge.errorDescription)]);
	if (challenge.scope && challenge.scope.length > 0) params.push(["scope", challenge.scope.join(" ")]);
	params.push(["resource_metadata", ucpResourceMetadataUrl(request)]);
	return `Bearer ${params.map(([name, value]) => `${name}="${value}"`).join(", ")}`;
}

/**
 * 401 `identity_required`: the operation needs a buyer identity token and the
 * request had none (`invalidToken` unset) or an unusable one.
 */
export function identityRequiredReply(
	request: Request,
	version: UcpVersion,
	options: { content?: string; invalidToken?: string } = {},
): UcpReply {
	const content =
		options.content ??
		(options.invalidToken !== undefined
			? "The buyer's identity token is invalid, expired or revoked; link the buyer's account again."
			: "Link the buyer's account with this store to continue.");
	return {
		status: 401,
		headers: {
			"WWW-Authenticate": bearerChallenge(
				request,
				options.invalidToken !== undefined
					? { error: "invalid_token", errorDescription: options.invalidToken }
					: {},
			),
		},
		body: errorResponseBody(version, [
			errorMessage("identity_required", content, { severity: "requires_buyer_review" }),
		]),
	};
}

/**
 * 403 `insufficient_scope`: a valid buyer token lacks a scope the operation
 * needs. `scopes` is the full required set, not just what is missing.
 */
export function insufficientScopeReply(
	request: Request,
	version: UcpVersion,
	scopes: readonly string[],
): UcpReply {
	return {
		status: 403,
		headers: { "WWW-Authenticate": bearerChallenge(request, { error: "insufficient_scope", scope: scopes }) },
		body: errorResponseBody(version, [
			errorMessage("insufficient_scope", `This operation requires scopes: ${scopes.join(", ")}`, {
				severity: "requires_buyer_review",
			}),
		]),
	};
}
