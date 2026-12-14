/**
 * UCP business profiles (docs/specs/ucp-2026-08-25.md §4.2, owner decision R2).
 *
 * `/.well-known/ucp` serves the current release (2026-08-25) and lists every
 * older release it still speaks in `ucp.supported_versions`, each mapped to a
 * complete, self-contained leaf profile at `/.well-known/ucp/<version>`. A
 * leaf describes exactly one version and has no `supported_versions`.
 *
 * Every profile is built from the same capability registry that per-request
 * negotiation reads, so what is advertised and what is served cannot drift.
 * Payment handlers: only those that can complete a checkout (a handler
 * advertised for discovery only would be an unusable promise).
 *
 * Keys: 2026-08-25 publishes signing keys in `keys[]`; 2026-04-08 in
 * `signing_keys[]`, with the `keys[]` mirror that release permits. Until M5
 * the keys are the ed25519 response-signing key (with the pre-M1 extra JWK
 * members) and the custom `request_signing` contract is still published,
 * because the custom request-signing scheme is still enforced.
 */

// Side-effect import: each payment handler self-registers with the registry.
import "../handlers";
import { buildChargeablePaymentHandlers } from "../shared/payment-handlers";
import { getPublicKeyBase64, getSigningKey } from "../shared/signing";
import { type CapabilityMap, profileCapabilities } from "./registry";
import type { UcpPaymentHandler, UcpRequestSigning, UcpSigningKey } from "./types";
import { currentUcpVersion, ucpReleaseBase, UCP_PUBLISHED_VERSIONS, type UcpVersion } from "./versions";

export const SHOPPING_SERVICE = "dev.ucp.shopping";

export interface UcpServiceEntry {
	version: UcpVersion;
	spec: string;
	transport: "rest";
	endpoint: string;
	schema: string;
}

export interface UcpBusinessProfile {
	ucp: {
		version: UcpVersion;
		/** Root profile only: older versions → their leaf profile URLs. */
		supported_versions?: Record<string, string>;
		services: Record<string, UcpServiceEntry[]>;
		capabilities: CapabilityMap;
		payment_handlers: Record<string, UcpPaymentHandler[]>;
	};
	/** Signing keys as a JWK Set (canonical in 2026-08-25, a mirror in 2026-04-08). */
	keys: UcpSigningKey[];
	/** 2026-04-08 only: the canonical signing key list of that release. */
	signing_keys?: UcpSigningKey[];
	/** Custom request-signing contract, removed with M5 (RFC 9421). */
	request_signing: UcpRequestSigning;
}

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

function storefrontBase(): string {
	return (process.env.NEXT_PUBLIC_STOREFRONT_URL || "http://localhost:3000").replace(/\/+$/, "");
}

/** URL of the leaf profile for `version`. */
export function leafProfileUrl(version: UcpVersion): string {
	return `${storefrontBase()}/.well-known/ucp/${version}`;
}

/** True when `version` is served as a leaf profile (published, not the current release). */
export function isLeafVersion(version: string): version is UcpVersion {
	return version !== currentUcpVersion() && (UCP_PUBLISHED_VERSIONS as readonly string[]).includes(version);
}

/** The business profile for `version`: the root profile for the current release, else a leaf. */
export async function buildBusinessProfile(
	version: UcpVersion = currentUcpVersion(),
): Promise<UcpBusinessProfile> {
	const release = ucpReleaseBase(version);
	const isRoot = version === currentUcpVersion();
	const older = isRoot ? UCP_PUBLISHED_VERSIONS.filter((v) => v !== version) : [];
	const keys = await collectSigningKeys();

	return {
		ucp: {
			version,
			...(older.length > 0 && {
				supported_versions: Object.fromEntries(older.map((v) => [v, leafProfileUrl(v)])),
			}),
			services: {
				[SHOPPING_SERVICE]: [
					{
						version,
						spec: `${release}/specification/overview/`,
						transport: "rest",
						endpoint: `${storefrontBase()}/api/ucp/rest`,
						schema: `${release}/services/shopping/rest.openapi.json`,
					},
				],
			},
			capabilities: profileCapabilities(version),
			payment_handlers: buildChargeablePaymentHandlers(),
		},
		keys,
		...(version === "2026-04-08" && { signing_keys: keys }),
		request_signing: REQUEST_SIGNING,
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

// ─── HTTP ────────────────────────────────────────────────────────────────────

/**
 * Hosting rules (overview, "Hosting"): `public` caching with `max-age >= 60`,
 * and a strong `ETag` over the exact body so platforms revalidate cheaply; a
 * matching `If-None-Match` gets `304 Not Modified`.
 */
const CACHE_CONTROL = "public, max-age=3600";

async function strongEtag(body: string): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
	const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
	return `"${hex}"`;
}

/** RFC 9110 §13.1.2: If-None-Match uses the weak comparison; `*` matches any current representation. */
function ifNoneMatchHits(header: string | null, etag: string): boolean {
	if (!header) return false;
	if (header.trim() === "*") return true;
	const opaque = etag.replace(/^W\//, "");
	return header
		.split(",")
		.map((tag) => tag.trim().replace(/^W\//, ""))
		.some((tag) => tag === opaque);
}

/** Serve the profile for `version` with caching headers and conditional GET. */
export async function profileResponse(request: Request, version: UcpVersion): Promise<Response> {
	const body = JSON.stringify(await buildBusinessProfile(version));
	const etag = await strongEtag(body);
	const headers = { "Cache-Control": CACHE_CONTROL, ETag: etag };
	if (ifNoneMatchHits(request.headers.get("If-None-Match"), etag)) {
		return new Response(null, { status: 304, headers });
	}
	return new Response(body, { headers: { ...headers, "Content-Type": "application/json" } });
}
