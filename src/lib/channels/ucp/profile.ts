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
 * `signing_keys[]`, with the `keys[]` mirror that release permits. The first
 * key is the ES256 key that signs responses and webhooks (RFC 9421); an
 * Ed25519 key follows when one is configured. Platforms sign requests with
 * their own keys, published in their own profiles (`docs/agent-request-signing.md`).
 */

// Side-effect import: each payment handler self-registers with the registry.
import "../handlers";
import { buildChargeablePaymentHandlers } from "../shared/payment-handlers";
import { publishedSigningKeys } from "../shared/signing";
import { UCP_MCP_PATH } from "@/lib/oauth/discovery";
import { identityLinkingConfig } from "./identity";
import { type CapabilityMap, IDENTITY_LINKING, profileCapabilities } from "./registry";
import type { UcpPaymentHandler, UcpSigningKey } from "./types";
import { currentUcpVersion, ucpReleaseBase, UCP_PUBLISHED_VERSIONS, type UcpVersion } from "./versions";

export const SHOPPING_SERVICE = "dev.ucp.shopping";

export interface UcpServiceEntry {
	version: UcpVersion;
	spec: string;
	transport: "rest" | "mcp";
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
}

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
	const keys = await publishedSigningKeys();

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
					// The 13 spec tools (mcp.openrpc.json) at /api/ucp/mcp.
					{
						version,
						spec: `${release}/specification/overview/`,
						transport: "mcp",
						endpoint: `${storefrontBase()}${UCP_MCP_PATH}`,
						schema: `${release}/services/shopping/mcp.openrpc.json`,
					},
				],
			},
			capabilities: profileCapabilities(version, { [IDENTITY_LINKING]: identityLinkingConfig() }),
			payment_handlers: buildChargeablePaymentHandlers(),
		},
		keys,
		...(version === "2026-04-08" && { signing_keys: keys }),
	};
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
