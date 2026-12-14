/**
 * WebMCP switches (docs/specs/webmcp.md §4.1, §8).
 *
 * `NEXT_PUBLIC_WEBMCP_ENABLED` is inlined at build time: changing it needs a
 * rebuild. Off by default, so a store opts in deliberately.
 */

export function isWebMcpEnabled(): boolean {
	return process.env.NEXT_PUBLIC_WEBMCP_ENABLED === "true";
}
