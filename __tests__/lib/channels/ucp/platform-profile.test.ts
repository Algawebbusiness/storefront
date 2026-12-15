import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/commerce/identity/outbound-fetch", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/commerce/identity/outbound-fetch")>();
	return { ...real, safeFetch: vi.fn(real.safeFetch) };
});

import { safeFetch } from "@/lib/commerce/identity/outbound-fetch";
import {
	_platformProfileCacheSize,
	_resetPlatformProfileCache,
	parsePlatformProfile,
	resolvePlatformProfile,
	validateProfileUrl,
} from "@/lib/channels/ucp/platform-profile";

const safeFetchMock = vi.mocked(safeFetch);

const PROFILE = {
	ucp: {
		version: "2026-08-25",
		services: {},
		payment_handlers: {},
		capabilities: {
			"dev.ucp.shopping.checkout": [{ version: "2026-08-25" }],
			"dev.ucp.shopping.fulfillment": [{ version: "2026-08-25", extends: "dev.ucp.shopping.checkout" }],
		},
	},
	keys: [{ kid: "k1", kty: "EC", crv: "P-256", x: "x", y: "y" }],
	signing_keys: [
		{ kid: "k1", kty: "EC", crv: "P-256", x: "x", y: "y" },
		{ kid: "k0", kty: "OKP", crv: "Ed25519", x: "z" },
	],
};

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
	return new Response(JSON.stringify(body), {
		status: 200,
		...init,
		headers: { "Content-Type": "application/json", ...(init.headers as Record<string, string>) },
	});
}

beforeEach(() => {
	_resetPlatformProfileCache();
	safeFetchMock.mockClear();
	vi.useRealTimers();
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("validateProfileUrl", () => {
	it.each([
		["https://agent.example/p.json", true],
		["http://agent.example/p.json", false],
		["http://localhost:8285/profiles/agent.json", false],
		["https://user:pw@agent.example/p.json", false],
		["/relative", false],
		["", false],
		["ftp://agent.example/p", false],
	])("%s → %s", (url, ok) => {
		expect(validateProfileUrl(url).ok).toBe(ok);
	});

	it("conformance mode admits plain-http loopback only", () => {
		vi.stubEnv("UCP_CONFORMANCE_MODE", "true");
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "http://localhost:3000");
		expect(validateProfileUrl("http://localhost:8285/profiles/agent.json").ok).toBe(true);
		expect(validateProfileUrl("http://127.0.0.1:8285/p").ok).toBe(true);
		expect(validateProfileUrl("http://agent.example/p").ok).toBe(false);
		expect(validateProfileUrl("http://169.254.169.254/latest/meta-data").ok).toBe(false);
	});
});

describe("parsePlatformProfile", () => {
	it("extracts version, capabilities and merged keys (dedup by kid)", () => {
		const result = parsePlatformProfile("https://a.example/p", PROFILE);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.profile.version).toBe("2026-08-25");
		expect(result.profile.capabilities["dev.ucp.shopping.fulfillment"]).toEqual([
			{ version: "2026-08-25", extends: "dev.ucp.shopping.checkout" },
		]);
		expect(result.profile.keys.map((k) => k.kid)).toEqual(["k1", "k0"]);
	});

	it.each([
		["not an object", "nope"],
		["array", []],
		["no ucp", { keys: [] }],
		["no version", { ucp: {} }],
		["non-date version", { ucp: { version: "draft" } }],
		["capabilities not an object", { ucp: { version: "2026-08-25", capabilities: [] } }],
		["capability not an array", { ucp: { version: "2026-08-25", capabilities: { a: {} } } }],
		["entry without version", { ucp: { version: "2026-08-25", capabilities: { a: [{}] } } }],
		["keys not an array", { ucp: { version: "2026-08-25" }, keys: {} }],
		["services not an object", { ucp: { version: "2026-08-25", services: [] } }],
	])("rejects %s as profile_malformed", (_label, body) => {
		expect(parsePlatformProfile("https://a.example/p", body)).toMatchObject({
			ok: false,
			code: "profile_malformed",
		});
	});
});

describe("resolvePlatformProfile — SSRF", () => {
	it("never fetches a plain-http metadata URL", async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		const result = await resolvePlatformProfile("http://169.254.169.254/latest/meta-data/");
		expect(result).toMatchObject({ ok: false, code: "invalid_profile_url" });
		expect(safeFetchMock).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("refuses an https metadata / private IP literal before connecting", async () => {
		for (const url of [
			"https://169.254.169.254/latest/meta-data/",
			"https://10.0.0.1/p.json",
			"https://[::1]/p.json",
			"https://localhost/p.json",
		]) {
			_resetPlatformProfileCache();
			const result = await resolvePlatformProfile(url);
			expect(result, url).toMatchObject({ ok: false, code: "invalid_profile_url" });
		}
	});

	it("does not follow a redirect", async () => {
		safeFetchMock.mockResolvedValueOnce(
			new Response(null, { status: 302, headers: { Location: "https://169.254.169.254/" } }),
		);
		const result = await resolvePlatformProfile("https://agent.example/p.json");
		expect(result).toMatchObject({ ok: false, code: "profile_unreachable" });
		expect(safeFetchMock).toHaveBeenCalledTimes(1);
		expect(safeFetchMock.mock.calls[0]![0]).toBe("https://agent.example/p.json");
	});

	it("passes the 128 KiB cap and a timeout to safeFetch", async () => {
		safeFetchMock.mockResolvedValueOnce(jsonResponse(PROFILE));
		await resolvePlatformProfile("https://agent.example/p.json");
		expect(safeFetchMock.mock.calls[0]![1]).toMatchObject({ maxResponseBytes: 128 * 1024, timeoutMs: 5000 });
	});
});

describe("resolvePlatformProfile — failures", () => {
	it("non-2xx → profile_unreachable", async () => {
		safeFetchMock.mockResolvedValueOnce(new Response("no", { status: 404 }));
		expect(await resolvePlatformProfile("https://agent.example/p.json")).toMatchObject({
			ok: false,
			code: "profile_unreachable",
		});
	});

	it("network error → profile_unreachable", async () => {
		safeFetchMock.mockRejectedValueOnce(new Error("timeout"));
		expect(await resolvePlatformProfile("https://agent.example/p.json")).toMatchObject({
			ok: false,
			code: "profile_unreachable",
		});
	});

	it("invalid JSON → profile_malformed", async () => {
		safeFetchMock.mockResolvedValueOnce(new Response("{not json", { status: 200 }));
		expect(await resolvePlatformProfile("https://agent.example/p.json")).toMatchObject({
			ok: false,
			code: "profile_malformed",
		});
	});

	it("failures are cached for 60 s", async () => {
		safeFetchMock.mockResolvedValueOnce(new Response("no", { status: 500 }));
		await resolvePlatformProfile("https://agent.example/p.json");
		await resolvePlatformProfile("https://agent.example/p.json");
		expect(safeFetchMock).toHaveBeenCalledTimes(1);
	});
});

describe("resolvePlatformProfile — caching", () => {
	it("caches a good profile and honours the 60 s TTL floor", async () => {
		vi.useFakeTimers();
		safeFetchMock.mockResolvedValue(jsonResponse(PROFILE, { headers: { "Cache-Control": "max-age=1" } }));
		await resolvePlatformProfile("https://agent.example/p.json");
		vi.advanceTimersByTime(30_000);
		await resolvePlatformProfile("https://agent.example/p.json");
		expect(safeFetchMock).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(31_000);
		await resolvePlatformProfile("https://agent.example/p.json");
		expect(safeFetchMock).toHaveBeenCalledTimes(2);
	});

	it("forced refresh (unknown kid) happens at most once per 60 s per URL", async () => {
		vi.useFakeTimers();
		safeFetchMock.mockImplementation(async () =>
			jsonResponse(PROFILE, { headers: { "Cache-Control": "max-age=3600" } }),
		);
		await resolvePlatformProfile("https://agent.example/p.json");
		await resolvePlatformProfile("https://agent.example/other.json");
		vi.advanceTimersByTime(61_000);
		// A forced refresh of another URL on the origin does not use up this URL's.
		await resolvePlatformProfile("https://agent.example/other.json", { forceRefresh: true });
		await resolvePlatformProfile("https://agent.example/p.json", { forceRefresh: true });
		await resolvePlatformProfile("https://agent.example/p.json", { forceRefresh: true });
		expect(safeFetchMock).toHaveBeenCalledTimes(4);
	});

	it("ignores the fragment when caching", async () => {
		safeFetchMock.mockResolvedValue(jsonResponse(PROFILE));
		await resolvePlatformProfile("https://agent.example/p.json#a");
		await resolvePlatformProfile("https://agent.example/p.json#b");
		expect(safeFetchMock).toHaveBeenCalledTimes(1);
	});

	it("keeps the cache bounded", async () => {
		safeFetchMock.mockImplementation(async () => jsonResponse(PROFILE));
		vi.stubEnv("UCP_PROFILE_FETCHES_PER_MINUTE", "10000");
		vi.stubEnv("UCP_PROFILE_FETCHES_PER_ORIGIN_PER_MINUTE", "10000");
		for (let i = 0; i < 520; i++) await resolvePlatformProfile(`https://agent.example/p${i}.json`);
		expect(_platformProfileCacheSize()).toBe(500);
	});

	it("evicts failures before working profiles, and a read keeps a profile fresh in the LRU", async () => {
		vi.stubEnv("UCP_PROFILE_FETCHES_PER_MINUTE", "10000");
		vi.stubEnv("UCP_PROFILE_FETCHES_PER_ORIGIN_PER_MINUTE", "10000");
		safeFetchMock.mockImplementation(async (url: string) =>
			url.includes("/junk-") ? new Response("nope", { status: 404 }) : jsonResponse(PROFILE),
		);
		await resolvePlatformProfile("https://platform.example/profile.json");
		for (let i = 0; i < 600; i++) await resolvePlatformProfile(`https://platform.example/junk-${i}`);
		expect(_platformProfileCacheSize()).toBe(500);
		safeFetchMock.mockClear();
		expect((await resolvePlatformProfile("https://platform.example/profile.json")).ok).toBe(true);
		expect(safeFetchMock).not.toHaveBeenCalled();
	});

	it("budgets discovery per origin, so junk on one origin does not starve another", async () => {
		vi.stubEnv("UCP_PROFILE_FETCHES_PER_ORIGIN_PER_MINUTE", "3");
		safeFetchMock.mockImplementation(async () => new Response("nope", { status: 404 }));
		for (let i = 0; i < 3; i++) await resolvePlatformProfile(`https://victim.example/junk-${i}`);
		expect(await resolvePlatformProfile("https://victim.example/junk-x")).toMatchObject({ code: "busy" });
		safeFetchMock.mockImplementation(async () => jsonResponse(PROFILE));
		expect((await resolvePlatformProfile("https://other.example/profile.json")).ok).toBe(true);
	});

	it("refreshes a profile that worked without spending discovery budget", async () => {
		vi.useFakeTimers();
		vi.stubEnv("UCP_PROFILE_FETCHES_PER_ORIGIN_PER_MINUTE", "1");
		safeFetchMock.mockImplementation(async () => jsonResponse(PROFILE));
		expect((await resolvePlatformProfile("https://platform.example/profile.json")).ok).toBe(true);
		vi.advanceTimersByTime(6 * 60_000); // past the default 5 min TTL, same budget minute is irrelevant
		safeFetchMock.mockClear();
		// Spend the origin's budget on junk in the current minute, then refresh.
		await resolvePlatformProfile("https://platform.example/junk");
		expect((await resolvePlatformProfile("https://platform.example/profile.json")).ok).toBe(true);
		expect(safeFetchMock).toHaveBeenCalledTimes(2);
	});

	it("refuses a profile not served as JSON", async () => {
		safeFetchMock.mockResolvedValue(
			new Response(JSON.stringify(PROFILE), { status: 200, headers: { "Content-Type": "text/html" } }),
		);
		expect(await resolvePlatformProfile("https://agent.example/p.json")).toMatchObject({
			ok: false,
			code: "profile_malformed",
		});
	});

	it("answers busy once the discovery budget is spent", async () => {
		vi.stubEnv("UCP_PROFILE_FETCHES_PER_MINUTE", "2");
		safeFetchMock.mockImplementation(async () => jsonResponse(PROFILE));
		await resolvePlatformProfile("https://a.example/1");
		await resolvePlatformProfile("https://a.example/2");
		expect(await resolvePlatformProfile("https://a.example/3")).toMatchObject({ ok: false, code: "busy" });
		// A cached profile is still served.
		expect((await resolvePlatformProfile("https://a.example/1")).ok).toBe(true);
	});
});

describe("resolvePlatformProfile — conformance mode", () => {
	it("fetches a loopback http profile directly without following redirects", async () => {
		vi.stubEnv("UCP_CONFORMANCE_MODE", "true");
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "http://localhost:3000");
		const fetchSpy = vi.fn(async () => jsonResponse(PROFILE));
		vi.stubGlobal("fetch", fetchSpy);
		const result = await resolvePlatformProfile("http://localhost:8285/profiles/agent.json");
		expect(result.ok).toBe(true);
		expect(safeFetchMock).not.toHaveBeenCalled();
		expect(fetchSpy).toHaveBeenCalledWith(
			"http://localhost:8285/profiles/agent.json",
			expect.objectContaining({ redirect: "manual" }),
		);
	});

	it("ignores the flag unless the store itself runs on a loopback origin", async () => {
		vi.stubEnv("UCP_CONFORMANCE_MODE", "true");
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example.cz");
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		expect(await resolvePlatformProfile("http://localhost:3000/.well-known/ucp")).toMatchObject({
			ok: false,
			code: "invalid_profile_url",
		});
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("caps a loopback profile body", async () => {
		vi.stubEnv("UCP_CONFORMANCE_MODE", "true");
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "http://localhost:3000");
		const huge = JSON.stringify({ ...PROFILE, pad: "x".repeat(200 * 1024) });
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(huge, { status: 200, headers: { "Content-Type": "application/json" } })),
		);
		expect(await resolvePlatformProfile("http://localhost:8285/profiles/agent.json")).toMatchObject({
			ok: false,
			code: "profile_malformed",
		});
	});

	it("without the flag a loopback http profile is invalid", async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		expect(await resolvePlatformProfile("http://localhost:8285/profiles/agent.json")).toMatchObject({
			ok: false,
			code: "invalid_profile_url",
		});
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
