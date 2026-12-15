/**
 * WebMCP switches (docs/specs/webmcp.md §4.1, §4.4, §8).
 *
 * `NEXT_PUBLIC_WEBMCP_ENABLED` is inlined at build time, and the root layout
 * that emits the origin-trial tokens is prerendered into the static shell, so
 * both values must be set when the app is built; changing them needs a rebuild.
 * Off by default, so a store opts in deliberately. `features.webmcp: false` in
 * src/site/config.ts keeps it off for a shop regardless of the env.
 */

import { siteAllows } from "@/lib/site/features";

export function isWebMcpEnabled(): boolean {
	return process.env.NEXT_PUBLIC_WEBMCP_ENABLED === "true" && siteAllows("webmcp");
}

/** Origin-trial tokens are base64; anything else is a configuration mistake. */
const TOKEN_PATTERN = /^[A-Za-z0-9+/]{20,2048}={0,2}$/;
const MAX_TOKENS = 10;

/**
 * Chrome/Edge origin-trial tokens for this store's origin(s), from the
 * comma-separated `WEBMCP_ORIGIN_TRIAL_TOKENS`. Empty unless WebMCP is enabled.
 * Malformed entries are dropped (and logged), never emitted.
 */
export function webMcpOriginTrialTokens(env: NodeJS.ProcessEnv = process.env): string[] {
	if (env.NEXT_PUBLIC_WEBMCP_ENABLED !== "true" || !siteAllows("webmcp")) return [];
	const raw = env.WEBMCP_ORIGIN_TRIAL_TOKENS ?? "";
	const tokens: string[] = [];
	let dropped = 0;
	for (const entry of raw.split(",")) {
		const token = entry.trim();
		if (!token) continue;
		if (!TOKEN_PATTERN.test(token)) {
			dropped += 1;
			continue;
		}
		if (!tokens.includes(token) && tokens.length < MAX_TOKENS) tokens.push(token);
	}
	if (dropped > 0) {
		console.warn(
			`[webmcp] ignored ${dropped} malformed WEBMCP_ORIGIN_TRIAL_TOKENS entr${dropped === 1 ? "y" : "ies"}`,
		);
	}
	return tokens;
}
