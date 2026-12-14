/**
 * UCP M1 — honest discovery (docs/specs/ucp-2026-08-25.md §9, PRs 1–2).
 *
 *  - the vendored 2026-04-08 schemas validate the upstream spec example
 *    (fixture copied from the spec's overview "Business Profile" example);
 *  - our profile validates as a 2026-04-08 `business_profile`;
 *  - `/.well-known/ucp` sends public caching, a strong ETag and 304s.
 */
import { readFileSync } from "fs";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateUcp } from "./validate-ucp";

const BUSINESS_PROFILE = "discovery/profile_schema.json#/$defs/business_profile";

describe("UCP M1: profile validates against the vendored 2026-04-08 schema", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	it("the helper accepts the spec's own business profile example", () => {
		const example: unknown = JSON.parse(
			readFileSync(path.join(__dirname, "fixtures", "business-profile-2026-04-08.json"), "utf8"),
		);
		const result = validateUcp("2026-04-08", BUSINESS_PROFILE, example);
		expect(result.errors).toBe("");
		expect(result.valid).toBe(true);
	});

	it("the helper rejects an invalid profile (sanity: it really validates)", () => {
		const bad = { ucp: { version: "April 2026", services: {} } };
		expect(validateUcp("2026-04-08", BUSINESS_PROFILE, bad).valid).toBe(false);

		const privateKey = {
			ucp: { version: "2026-04-08", services: {}, payment_handlers: {} },
			signing_keys: [{ kid: "k", kty: "OKP", crv: "Ed25519", x: "AAAA", d: "secret" }],
		};
		expect(validateUcp("2026-04-08", BUSINESS_PROFILE, privateKey).valid).toBe(false);
	});

	it.each([
		["without payment handlers", ""],
		["with the Stripe handlers", "pk_test_123"],
	])("our profile is a valid 2026-04-08 business profile (%s)", async (_label, stripeKey) => {
		vi.resetModules();
		vi.stubEnv("UCP_VERSION", "");
		vi.stubEnv("STRIPE_PUBLISHABLE_KEY", stripeKey);
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example");
		const { buildUcpProfile } = await import("@/lib/channels/ucp/profile-builder");
		const profile = await buildUcpProfile();
		const result = validateUcp("2026-04-08", BUSINESS_PROFILE, profile);
		expect(result.errors).toBe("");
		expect(result.valid).toBe(true);
	});

	it("publishes only the members M1 allows", async () => {
		vi.resetModules();
		vi.stubEnv("UCP_VERSION", "");
		const { buildUcpProfile } = await import("@/lib/channels/ucp/profile-builder");
		const profile = await buildUcpProfile();
		// request_signing stays until M5 (the scheme is still enforced); the
		// schema allows additional top-level members.
		expect(Object.keys(profile).sort()).toEqual(["request_signing", "signing_keys", "ucp"]);
		expect(Object.keys(profile.ucp).sort()).toEqual([
			"capabilities",
			"payment_handlers",
			"services",
			"version",
		]);
		expect(profile.ucp.version).toBe("2026-04-08");
		// Only one version is spoken, so no supported_versions map (M3).
		expect(profile.ucp).not.toHaveProperty("supported_versions");
	});
});

describe("UCP M1: GET /.well-known/ucp caching", () => {
	beforeEach(() => {
		vi.stubEnv("UCP_ENABLED", "true");
		vi.stubEnv("UCP_VERSION", "");
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	async function route() {
		vi.resetModules();
		return import("@/app/.well-known/ucp/route");
	}

	it("sends public caching and a strong ETag over the exact body", async () => {
		const { GET } = await route();
		const res = await GET(new Request("https://shop.example/.well-known/ucp"));
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
		expect(res.headers.get("content-type")).toBe("application/json");
		const etag = res.headers.get("etag") ?? "";
		expect(etag).toMatch(/^"[0-9a-f]{64}"$/);

		const body = await res.text();
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
		const hex = Buffer.from(digest).toString("hex");
		expect(etag).toBe(`"${hex}"`);
		expect(JSON.parse(body)).toHaveProperty("ucp.version", "2026-04-08");
	});

	it("answers 304 with no body to a matching If-None-Match (weak or listed)", async () => {
		const { GET } = await route();
		const first = await GET(new Request("https://shop.example/.well-known/ucp"));
		const etag = first.headers.get("etag")!;

		for (const header of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
			const res = await GET(
				new Request("https://shop.example/.well-known/ucp", { headers: { "If-None-Match": header } }),
			);
			expect(res.status).toBe(304);
			expect(res.headers.get("etag")).toBe(etag);
			expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
			expect(await res.text()).toBe("");
		}
	});

	it("answers 200 to a stale If-None-Match", async () => {
		const { GET } = await route();
		const res = await GET(
			new Request("https://shop.example/.well-known/ucp", { headers: { "If-None-Match": '"stale"' } }),
		);
		expect(res.status).toBe(200);
	});

	it("stays behind UCP_ENABLED", async () => {
		vi.stubEnv("UCP_ENABLED", "false");
		const { GET } = await route();
		const res = await GET(new Request("https://shop.example/.well-known/ucp"));
		expect(res.status).toBe(404);
		expect(res.headers.get("etag")).toBeNull();
	});
});
