/**
 * UCP negotiation (overview, "Platform Advertisement on Request", "Negotiation
 * Protocol", "Request-Time Validation"; docs/specs/ucp-2026-08-25.md §5).
 *
 *  1. `UCP-Agent` is an RFC 8941 Dictionary whose `profile` member is a String
 *     carrying the platform profile URL.
 *  2. The platform profile's `ucp.version` must be a version this store
 *     publishes (root version or a `supported_versions` key); that version
 *     then processes the request.
 *  3. Capabilities intersect by name and exact version; extensions with no
 *     parent left are pruned until stable.
 *  4. A response lists only the active capabilities relevant to its
 *     operation: the operation's root capability plus the extensions of it.
 */
import { CAPABILITY_DEFS, ADVERTISED_CAPABILITIES, parentsOf, type CapabilityMap } from "./registry";
import { parseDictionary, StructuredFieldError } from "@/lib/http/structured-fields";
import { UCP_PUBLISHED_VERSIONS, isPublishedUcpVersion, type UcpVersion } from "./versions";
import type { PlatformProfile } from "./platform-profile";

/** Negotiation errors answered as flat transport errors (REST status, MCP −32001). */
export type NegotiationErrorCode =
	"invalid_profile_url" | "profile_unreachable" | "profile_malformed" | "version_unsupported";

export const NEGOTIATION_ERROR_STATUS: Readonly<Record<NegotiationErrorCode, number>> = {
	invalid_profile_url: 400,
	profile_unreachable: 424,
	profile_malformed: 422,
	version_unsupported: 422,
};

export type UcpAgentResult = { ok: true; profileUrl: string } | { ok: false; content: string };

/** Longest `UCP-Agent` header accepted before parsing. */
const MAX_UCP_AGENT_LENGTH = 4096;

/** Parse `UCP-Agent: profile="https://…"` (RFC 8941 Dictionary, `profile` must be a String). */
export function parseUcpAgentHeader(value: string | null | undefined): UcpAgentResult {
	if (value === null || value === undefined || value.trim() === "") {
		return { ok: false, content: "The UCP-Agent header is required." };
	}
	if (value.length > MAX_UCP_AGENT_LENGTH) return { ok: false, content: "The UCP-Agent header is too long." };
	let dictionary;
	try {
		dictionary = parseDictionary(value);
	} catch (err) {
		const reason = err instanceof StructuredFieldError ? err.message : "parse error";
		return { ok: false, content: `The UCP-Agent header is not an RFC 8941 dictionary (${reason}).` };
	}
	const member = dictionary.get("profile");
	if (!member || member.kind !== "item" || typeof member.value !== "string") {
		return { ok: false, content: 'The UCP-Agent header has no profile="…" string member.' };
	}
	return { ok: true, profileUrl: member.value };
}

/** The outcome of a successful negotiation: the version and the active capabilities. */
export interface Negotiated {
	version: UcpVersion;
	/** Active capability name → negotiated capability version. */
	active: ReadonlyMap<string, string>;
	platform: PlatformProfile;
}

export type NegotiationResult =
	{ ok: true; negotiated: Negotiated } | { ok: false; code: "version_unsupported"; content: string };

function versionList(): string {
	const versions = [...UCP_PUBLISHED_VERSIONS];
	return versions.length === 1 ? versions[0]! : `${versions.slice(0, -1).join(", ")} and ${versions.at(-1)!}`;
}

/** Highest (latest-dated) version present in both lists, or null. */
function highestCommon(business: readonly string[], platform: readonly string[]): string | null {
	const shared = business.filter((v) => platform.includes(v));
	if (shared.length === 0) return null;
	return shared.sort().at(-1)!;
}

/** Version validation + capability intersection with orphan pruning. */
export function negotiate(platform: PlatformProfile): NegotiationResult {
	const version = platform.version;
	if (!isPublishedUcpVersion(version)) {
		return {
			ok: false,
			code: "version_unsupported",
			content: `Protocol version ${version} is not supported. This business supports ${UCP_PUBLISHED_VERSIONS.length === 1 ? "version" : "versions"} ${versionList()}.`,
		};
	}

	// Steps 1–2: by name, exact shared version, highest wins. Every dev.ucp.*
	// entry of a profile at release D is version D, so the business side offers
	// exactly `version` for each advertised capability.
	const active = new Map<string, string>();
	for (const name of ADVERTISED_CAPABILITIES) {
		const entries = platform.capabilities[name];
		if (!entries) continue;
		const common = highestCommon(
			[version],
			entries.map((e) => e.version),
		);
		if (common) active.set(name, common);
	}

	// Steps 3–4: prune extensions none of whose parents survived, until stable.
	let pruned = true;
	while (pruned) {
		pruned = false;
		for (const name of [...active.keys()]) {
			const parents = parentsOf(name);
			if (parents.length > 0 && !parents.some((p) => active.has(p))) {
				active.delete(name);
				pruned = true;
			}
		}
	}

	return { ok: true, negotiated: { version, active, platform } };
}

/** True when the operation's root capability survived negotiation. */
export function isActive(negotiated: Negotiated, root: string): boolean {
	return negotiated.active.has(root);
}

/**
 * `ucp.capabilities` for a response whose operation root is `root`: the root
 * plus every active extension of it (overview, "Response Capability
 * Selection"). Entries carry only `version`, as in the spec's examples.
 */
export function responseCapabilities(negotiated: Negotiated, root: string): CapabilityMap {
	const out: CapabilityMap = {};
	const rootVersion = negotiated.active.get(root);
	if (!rootVersion) return out;
	out[root] = [{ version: rootVersion }];
	for (const [name, version] of negotiated.active) {
		if (name === root) continue;
		if (CAPABILITY_DEFS[name]?.extends?.includes(root)) out[name] = [{ version }];
	}
	return out;
}
