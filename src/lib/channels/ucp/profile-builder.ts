/**
 * UCP business profile builder.
 *
 * Generates the /.well-known/ucp profile JSON based on deployment configuration.
 * This profile is the first thing any UCP-compatible agent reads to discover
 * what the business supports.
 *
 * Capability definitions live in `./capabilities.ts`.
 *
 * UCP M1 "honest discovery" (docs/specs/ucp-2026-08-25.md): the profile claims
 * only what the routes serve today — version 2026-04-08, the REST service, the
 * spec-defined capability IDs, signing keys as JWKs — and validates against the
 * vendored upstream schema (`./v2026-04-08/schemas`). Removed: the `mcp`
 * service entry (`/mcp` does not speak UCP's MCP binding; M7) and
 * `accepted_platforms` (publishing the agent allow-list with keys is a
 * security non-goal; the registry still enforces it).
 */

// Side-effect import: each payment handler self-registers with the registry.
import "../handlers";
import { buildPaymentHandlersForProfile } from "../shared/payment-handlers";
import { getPublicKeyBase64, getSigningKey } from "../shared/signing";
import {
	ALL_BUSINESS_CAPABILITIES,
	UCP_SCHEMA_BASE,
	UCP_SPEC_BASE,
	UCP_VERSION,
	type CapabilityDef,
} from "./capabilities";
import type { UcpCapability, UcpProfile, UcpRequestSigning, UcpSigningKey } from "./types";

/**
 * Published request-signing contract (B3). MUST match `verifySignedRequest`
 * in `shared/auth.ts` and `buildSigningString` in `shared/signing.ts`.
 */
const REQUEST_SIGNING: UcpRequestSigning = {
	algorithm: "ed25519",
	required_headers: ["UCP-Agent", "UCP-Signature", "UCP-Timestamp", "UCP-Nonce"],
	canonical_string: "{method}\n{path_and_query}\n{timestamp}\n{nonce}\n{body_sha256_hex}",
	canonical_string_fields: [
		"method (uppercase, e.g. POST)",
		"path_and_query (e.g. /api/ucp/rest/orders/abc?x=1)",
		"timestamp (the UCP-Timestamp header value)",
		"nonce (the UCP-Nonce header value)",
		"body_sha256_hex (lowercase hex SHA-256 of the raw body; hash the empty string for bodiless requests)",
	],
	signature_header_format: 'keyid="<kid>",alg="ed25519",sig="<base64(signature)>"',
	timestamp: "Unix epoch seconds; rejected if more than max_clock_skew_seconds from server time",
	nonce:
		"Unique per request (e.g. a random 128-bit hex), at most 128 characters from [A-Za-z0-9._~+/=:-]. Replayed nonces are rejected.",
	body_hash: "SHA-256 of the raw request body, lowercase hex",
	max_clock_skew_seconds: 300,
};

/** Build the UCP business profile from environment configuration. */
export async function buildUcpProfile(): Promise<UcpProfile> {
	const baseUrl = process.env.NEXT_PUBLIC_STOREFRONT_URL || "http://localhost:3000";
	const signingKeys = await collectSigningKeys();

	return {
		ucp: {
			version: UCP_VERSION,

			services: {
				"dev.ucp.shopping": [
					{
						version: UCP_VERSION,
						spec: `${UCP_SPEC_BASE}/overview`,
						transport: "rest",
						endpoint: `${baseUrl}/api/ucp/rest`,
						schema: `${UCP_SCHEMA_BASE}/services/shopping/rest.openapi.json`,
					},
				],
			},

			capabilities: Object.fromEntries(
				ALL_BUSINESS_CAPABILITIES.map((cap) => [cap.id, [toUcpCapability(cap)]]),
			),

			payment_handlers: buildPaymentHandlersForProfile(),
		},

		signing_keys: signingKeys,
		request_signing: REQUEST_SIGNING,
	};
}

function toUcpCapability(def: CapabilityDef): UcpCapability {
	return {
		version: UCP_VERSION,
		spec: `${UCP_SPEC_BASE}/${def.spec}`,
		schema: `${UCP_SCHEMA_BASE}/${def.schema}`,
		...(def.extends ? { extends: def.extends } : {}),
	};
}

/** Standard base64 → base64url without padding (RFC 7515 §2), edge-safe. */
function base64ToBase64url(b64: string): string {
	return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The response-signing key as an Ed25519 OKP JWK (RFC 8037), plus the pre-M1 members. */
async function collectSigningKeys(): Promise<UcpSigningKey[]> {
	const [{ keyId }, publicKey] = await Promise.all([getSigningKey(), getPublicKeyBase64()]);
	return [
		{
			kid: keyId,
			kty: "OKP",
			crv: "Ed25519",
			x: base64ToBase64url(publicKey),
			use: "sig",
			alg: "EdDSA",
			algorithm: "ed25519",
			public_key: publicKey,
		},
	];
}
