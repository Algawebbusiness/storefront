import { describe, expect, it } from "vitest";
import {
	isActive,
	negotiate,
	parseUcpAgentHeader,
	responseCapabilities,
	type Negotiated,
} from "@/lib/channels/ucp/negotiate";
import type { PlatformProfile, PlatformCapabilityEntry } from "@/lib/channels/ucp/platform-profile";
import { CART, CHECKOUT, DISCOUNT, FULFILLMENT, ORDER } from "@/lib/channels/ucp/registry";
import { UCP_PUBLISHED_VERSIONS, currentUcpVersion } from "@/lib/channels/ucp/versions";

const V = currentUcpVersion();

function platform(
	capabilities: Record<string, PlatformCapabilityEntry[]>,
	version: string = V,
): PlatformProfile {
	return { url: "https://agent.example/profile.json", version, capabilities, keys: [] };
}

function negotiated(capabilities: Record<string, PlatformCapabilityEntry[]>): Negotiated {
	const result = negotiate(platform(capabilities));
	if (!result.ok) throw new Error(result.content);
	return result.negotiated;
}

describe("parseUcpAgentHeader", () => {
	it("accepts the RFC 8941 dictionary form", () => {
		expect(parseUcpAgentHeader('profile="https://agent.example/p.json"')).toEqual({
			ok: true,
			profileUrl: "https://agent.example/p.json",
		});
	});

	it("tolerates other members and parameters", () => {
		expect(parseUcpAgentHeader('version=1, profile="https://a.example/p";x=1')).toMatchObject({
			ok: true,
			profileUrl: "https://a.example/p",
		});
	});

	it.each([
		["missing", null],
		["empty", "  "],
		["no profile member", 'agent="https://a.example/p"'],
		["profile as a token, not a string", "profile=https://a.example/p"],
		["profile as a boolean", "profile"],
		["profile as an inner list", 'profile=("https://a.example/p")'],
		["legacy bare URL", "https://a.example/p"],
		["unterminated string", 'profile="https://a.example/p'],
		["non-ASCII", 'profile="https://a.example/č"'],
	])("rejects %s", (_label, header) => {
		expect(parseUcpAgentHeader(header).ok).toBe(false);
	});

	it("rejects an oversized header", () => {
		expect(parseUcpAgentHeader(`profile="https://a.example/${"x".repeat(5000)}"`).ok).toBe(false);
	});
});

describe("negotiate — version", () => {
	it("accepts every published version and answers with it", () => {
		for (const version of UCP_PUBLISHED_VERSIONS) {
			const result = negotiate(platform({ [CHECKOUT]: [{ version }] }, version));
			expect(result.ok).toBe(true);
			if (result.ok) expect(result.negotiated.version).toBe(version);
		}
	});

	it.each(["2099-01-01", "2026-01-23", "2026-01-11"])("rejects unsupported version %s", (version) => {
		const result = negotiate(platform({ [CHECKOUT]: [{ version }] }, version));
		expect(result).toMatchObject({ ok: false, code: "version_unsupported" });
		if (!result.ok) {
			expect(result.content).toContain(version);
			for (const published of UCP_PUBLISHED_VERSIONS) expect(result.content).toContain(published);
		}
	});
});

describe("negotiate — intersection", () => {
	it("keeps capabilities with an exact shared version", () => {
		const n = negotiated({ [CHECKOUT]: [{ version: V }], [CART]: [{ version: V }] });
		expect([...n.active.keys()].sort()).toEqual([CART, CHECKOUT].sort());
		expect(n.active.get(CHECKOUT)).toBe(V);
	});

	it("drops a capability whose versions do not match exactly", () => {
		const n = negotiated({ [CHECKOUT]: [{ version: "2025-01-01" }], [CART]: [{ version: V }] });
		expect(n.active.has(CHECKOUT)).toBe(false);
		expect(n.active.has(CART)).toBe(true);
	});

	it("selects the shared version from a multi-version platform entry", () => {
		const n = negotiated({
			[CHECKOUT]: [{ version: "2025-01-01" }, { version: V }, { version: "2099-01-01" }],
		});
		expect(n.active.get(CHECKOUT)).toBe(V);
	});

	it("ignores capabilities the store does not advertise", () => {
		const n = negotiated({ [CHECKOUT]: [{ version: V }], "com.example.unknown": [{ version: V }] });
		expect(n.active.has("com.example.unknown")).toBe(false);
	});

	it("prunes an extension whose single parent is absent", () => {
		const n = negotiated({ [FULFILLMENT]: [{ version: V }], [CART]: [{ version: V }] });
		expect(n.active.has(FULFILLMENT)).toBe(false);
	});

	it("keeps a multi-parent extension when at least one parent is present", () => {
		const n = negotiated({ [DISCOUNT]: [{ version: V }], [CART]: [{ version: V }] });
		expect(n.active.has(DISCOUNT)).toBe(true);
	});

	it("prunes a multi-parent extension when no parent is present", () => {
		const n = negotiated({ [DISCOUNT]: [{ version: V }] });
		expect(n.active.size).toBe(0);
	});

	it("prunes an extension whose parent was dropped for a version mismatch", () => {
		const n = negotiated({ [CHECKOUT]: [{ version: "2025-01-01" }], [FULFILLMENT]: [{ version: V }] });
		expect(n.active.size).toBe(0);
	});

	it("yields an empty intersection for a profile without capabilities", () => {
		expect(negotiated({}).active.size).toBe(0);
	});
});

describe("responseCapabilities", () => {
	const all = {
		[CHECKOUT]: [{ version: V }],
		[FULFILLMENT]: [{ version: V }],
		[DISCOUNT]: [{ version: V }],
		[CART]: [{ version: V }],
	};

	it("checkout → checkout + fulfillment + discount, never cart", () => {
		expect(Object.keys(responseCapabilities(negotiated(all), CHECKOUT)).sort()).toEqual(
			[CHECKOUT, DISCOUNT, FULFILLMENT].sort(),
		);
	});

	it("cart → cart + discount", () => {
		expect(Object.keys(responseCapabilities(negotiated(all), CART)).sort()).toEqual([CART, DISCOUNT].sort());
	});

	it("entries carry only the version", () => {
		expect(responseCapabilities(negotiated(all), CART)[CART]).toEqual([{ version: V }]);
	});

	it("empty when the root is not active", () => {
		const n = negotiated({ [CART]: [{ version: V }] });
		expect(isActive(n, CHECKOUT)).toBe(false);
		expect(responseCapabilities(n, CHECKOUT)).toEqual({});
		expect(responseCapabilities(n, ORDER)).toEqual({});
	});
});
