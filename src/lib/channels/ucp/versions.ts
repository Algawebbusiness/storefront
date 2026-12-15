/**
 * UCP protocol versions this store implements (docs/specs/ucp-2026-08-25.md
 * §4.2, owner decision R2).
 *
 * `2026-08-25` is the current release; `2026-04-08` is served side by side
 * because Google's native-checkout guides still target it. Drop 2026-04-08 90
 * days after Google publishes its guides for 2026-08-25: remove it from
 * `UCP_PUBLISHED_VERSIONS` and delete `v2026-04-08/` (docs/MAINTENANCE.md).
 *
 * The first entry of `UCP_PUBLISHED_VERSIONS` is the version of the root
 * profile at `/.well-known/ucp`; every other entry is a leaf profile listed in
 * its `supported_versions`. Negotiation accepts exactly these versions.
 */

export const UCP_VERSIONS = ["2026-08-25", "2026-04-08"] as const;

export type UcpVersion = (typeof UCP_VERSIONS)[number];

/**
 * Versions the store publishes and negotiates, newest first. Each version is
 * published only once the REST operations speak its wire format.
 */
export const UCP_PUBLISHED_VERSIONS: readonly UcpVersion[] = ["2026-08-25", "2026-04-08"];

/** Version of the root profile at `/.well-known/ucp`. */
export function currentUcpVersion(): UcpVersion {
	return UCP_PUBLISHED_VERSIONS[0]!;
}

/** True when `value` is a version this store negotiates. */
export function isPublishedUcpVersion(value: unknown): value is UcpVersion {
	return typeof value === "string" && (UCP_PUBLISHED_VERSIONS as readonly string[]).includes(value);
}

/** `YYYY-MM-DD`, the only version format UCP allows. */
export const UCP_VERSION_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** `https://ucp.dev/<version>` — base of every spec, schema and service URL of a release. */
export function ucpReleaseBase(version: UcpVersion): string {
	return `https://ucp.dev/${version}`;
}
