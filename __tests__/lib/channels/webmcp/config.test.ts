/**
 * WebMCP step 3: origin-trial tokens (docs/specs/webmcp.md §4.4).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { webMcpOriginTrialTokens } from "@/lib/channels/webmcp/config";

const A = "A".repeat(40) + "==";
const B = "Bx9+/" + "b".repeat(60);

describe("webMcpOriginTrialTokens", () => {
	afterEach(() => vi.restoreAllMocks());

	it("is empty unless WebMCP is enabled", () => {
		expect(webMcpOriginTrialTokens({ NODE_ENV: "test", WEBMCP_ORIGIN_TRIAL_TOKENS: A })).toEqual([]);
		expect(
			webMcpOriginTrialTokens({
				NODE_ENV: "test",
				NEXT_PUBLIC_WEBMCP_ENABLED: "1",
				WEBMCP_ORIGIN_TRIAL_TOKENS: A,
			}),
		).toEqual([]);
	});

	it("splits, trims and de-duplicates the comma-separated list", () => {
		expect(
			webMcpOriginTrialTokens({
				NODE_ENV: "test",
				NEXT_PUBLIC_WEBMCP_ENABLED: "true",
				WEBMCP_ORIGIN_TRIAL_TOKENS: ` ${A} ,${B},,${A}`,
			}),
		).toEqual([A, B]);
	});

	it("drops anything that is not a base64 token (no markup or header injection)", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		expect(
			webMcpOriginTrialTokens({
				NODE_ENV: "test",
				NEXT_PUBLIC_WEBMCP_ENABLED: "true",
				WEBMCP_ORIGIN_TRIAL_TOKENS: `"><script>x</script>,${A}\r\nSet-Cookie: a=b,short,${B}`,
			}),
		).toEqual([B]);
		expect(warn).toHaveBeenCalledTimes(1);
	});
});
