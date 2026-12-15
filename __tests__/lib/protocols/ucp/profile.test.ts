/**
 * UCP business profiles (docs/specs/ucp-2026-08-25.md §4.2, M1 + M3):
 *
 *  - `/.well-known/ucp` is the 2026-08-25 profile and lists 2026-04-08 in
 *    `ucp.supported_versions`; `/.well-known/ucp/2026-04-08` is that leaf;
 *  - each validates against the vendored business profile schema of its
 *    release; every `dev.ucp.*` entry carries the profile's version;
 *  - keys: `keys[]` (2026-08-25), `signing_keys[]` + `keys[]` mirror (2026-04-08);
 *  - only payment handlers that can complete a checkout are advertised;
 *  - public caching, a strong ETag and 304s.
 */
import { readFileSync } from "fs";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateUcp } from "./validate-ucp";

const SCHEMA = {
	"2026-08-25": "schemas/profile.json#/$defs/business_schema",
	"2026-04-08": "discovery/profile_schema.json#/$defs/business_profile",
} as const;

type Json = Record<string, any>;

async function profileFor(version?: "2026-08-25" | "2026-04-08"): Promise<Json> {
	vi.resetModules();
	const { buildBusinessProfile } = await import("@/lib/channels/ucp/profile");
	return (await buildBusinessProfile(version)) as unknown as Json;
}

beforeEach(() => {
	vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example");
	vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "");
	vi.stubEnv("UCP_CONFORMANCE_MODE", "");
	// Isolate from signing keys exported in the developer's shell.
	vi.stubEnv("UCP_SIGNING_PRIVATE_KEY", "");
	vi.stubEnv("UCP_SIGNING_PUBLIC_KEY", "");
	vi.stubEnv("UCP_SIGNING_KEY_ID", "");
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.resetModules();
});

describe("vendored profile schemas", () => {
	it("accept the spec's own 2026-04-08 business profile example", () => {
		const example: unknown = JSON.parse(
			readFileSync(path.join(__dirname, "fixtures", "business-profile-2026-04-08.json"), "utf8"),
		);
		expect(validateUcp("2026-04-08", SCHEMA["2026-04-08"], example).errors).toBe("");
	});

	it.each(Object.entries(SCHEMA))(
		"reject an invalid %s profile (sanity: they really validate)",
		(version, schema) => {
			expect(validateUcp(version, schema, { ucp: { version: "April 2026", services: {} } }).valid).toBe(
				false,
			);
			const privateKey = {
				ucp: { version, services: {}, payment_handlers: {} },
				keys: [{ kid: "k", kty: "OKP", crv: "Ed25519", x: "AAAA", d: "secret" }],
				signing_keys: [{ kid: "k", kty: "OKP", crv: "Ed25519", x: "AAAA", d: "secret" }],
			};
			expect(validateUcp(version, schema, privateKey).valid).toBe(false);
		},
	);
});

describe.each([["2026-08-25"], ["2026-04-08"]] as const)("the %s profile", (version) => {
	it.each([
		["without payment handlers", ""],
		["with the Stripe handlers", "pk_test_123"],
	])("is a valid business profile of its release (%s)", async (_label, stripeKey) => {
		vi.stubEnv("STRIPE_PUBLISHABLE_KEY", stripeKey);
		const profile = await profileFor(version);
		expect(validateUcp(version, SCHEMA[version], profile).errors).toBe("");
	});

	it("declares its version on every dev.ucp.* service and capability, with URLs of that release", async () => {
		const profile = await profileFor(version);
		expect(profile.ucp.version).toBe(version);
		const service = profile.ucp.services["dev.ucp.shopping"];
		expect(service).toEqual([
			{
				version,
				spec: `https://ucp.dev/${version}/specification/overview/`,
				transport: "rest",
				endpoint: "https://shop.example/api/ucp/rest",
				schema: `https://ucp.dev/${version}/services/shopping/rest.openapi.json`,
			},
			{
				version,
				spec: `https://ucp.dev/${version}/specification/overview/`,
				transport: "mcp",
				endpoint: "https://shop.example/api/ucp/mcp",
				schema: `https://ucp.dev/${version}/services/shopping/mcp.openrpc.json`,
			},
		]);
		expect(Object.keys(profile.ucp.capabilities).sort()).toEqual([
			"dev.ucp.common.identity_linking",
			"dev.ucp.shopping.cart",
			"dev.ucp.shopping.catalog.lookup",
			"dev.ucp.shopping.catalog.search",
			"dev.ucp.shopping.checkout",
			"dev.ucp.shopping.discount",
			"dev.ucp.shopping.fulfillment",
			"dev.ucp.shopping.order",
		]);
		for (const [name, entries] of Object.entries(profile.ucp.capabilities as Record<string, Json[]>)) {
			expect(entries, name).toHaveLength(1);
			expect(entries[0]!.version, name).toBe(version);
			expect(entries[0]!.schema, name).toMatch(new RegExp(`^https://ucp\\.dev/${version}/schemas/`));
			expect(entries[0]!.spec, name).toMatch(new RegExp(`^https://ucp\\.dev/${version}/specification/`));
		}
		expect(profile.ucp.capabilities["dev.ucp.shopping.fulfillment"][0].extends).toBe(
			"dev.ucp.shopping.checkout",
		);
		expect(profile.ucp.capabilities["dev.ucp.shopping.discount"][0].extends).toEqual([
			"dev.ucp.shopping.cart",
			"dev.ucp.shopping.checkout",
		]);
	});

	it("declares identity linking with the order history scope as its only hard gate", async () => {
		const profile = await profileFor(version);
		const [entry] = profile.ucp.capabilities["dev.ucp.common.identity_linking"] as Json[];
		expect(entry!.spec).toBe(
			version === "2026-08-25"
				? "https://ucp.dev/2026-08-25/specification/common/identity-linking/"
				: "https://ucp.dev/2026-04-08/specification/identity-linking/",
		);
		expect(Object.keys(entry!.config.scopes)).toEqual(["dev.ucp.shopping.order:read"]);
		expect(entry!.config.providers).toBeUndefined();
		const business =
			"schemas/common/identity_linking.json#/$defs/dev.ucp.common.identity_linking/business_schema";
		expect(validateUcp(version, business, entry).errors).toBe("");
	});

	it("publishes the ES256 response-signing key as a public EC JWK", async () => {
		const profile = await profileFor(version);
		expect(profile.keys).toHaveLength(1);
		const key = profile.keys[0]!;
		expect(key).toMatchObject({ kty: "EC", crv: "P-256", use: "sig", alg: "ES256" });
		// RFC 7518 §6.2: x and y are 32-byte coordinates, base64url without padding.
		expect(key.x).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(key.y).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(key).not.toHaveProperty("d");
		expect(key.kid.length).toBeGreaterThan(0);
	});

	it("no longer publishes the custom request_signing contract (RFC 9421 since M5)", async () => {
		const profile = await profileFor(version);
		expect(profile).not.toHaveProperty("request_signing");
	});

	it("never publishes the agent allow-list", async () => {
		vi.stubEnv("PAYLOAD_API_URL", "");
		vi.stubEnv(
			"AGENT_REGISTRY_JSON",
			JSON.stringify([
				{
					id: "openai-prod",
					display_name: "ChatGPT",
					platform: "openai",
					status: "active",
					public_key: "AAA=",
					scope: ["catalog.read"],
					spending_limit: { per_session_cents: null, per_day_cents: null, per_month_cents: null },
					rate_limit: { requests_per_minute: 60, sessions_per_day: 500 },
					created_at: "2026-05-01T00:00:00Z",
					updated_at: "2026-05-01T00:00:00Z",
				},
			]),
		);
		const profile = await profileFor(version);
		expect(profile).not.toHaveProperty("accepted_platforms");
		expect(JSON.stringify(profile)).not.toContain("AAA=");
	});
});

describe("root and leaf", () => {
	it("the root is 2026-08-25 and maps 2026-04-08 to its leaf URL", async () => {
		const root = await profileFor();
		expect(root.ucp.version).toBe("2026-08-25");
		expect(root.ucp.supported_versions).toEqual({
			"2026-04-08": "https://shop.example/.well-known/ucp/2026-04-08",
		});
		expect(Object.keys(root).sort()).toEqual(["keys", "ucp"]);
	});

	it("the leaf has no supported_versions and mirrors signing_keys in keys", async () => {
		const leaf = await profileFor("2026-04-08");
		expect(leaf.ucp).not.toHaveProperty("supported_versions");
		expect(Object.keys(leaf).sort()).toEqual(["keys", "signing_keys", "ucp"]);
		expect(leaf.keys).toEqual(leaf.signing_keys);
	});
});

describe("payment handlers in the profile", () => {
	it("advertises the Stripe handler with the configured instruments", async () => {
		vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_123");
		vi.stubEnv("STRIPE_AVAILABLE_INSTRUMENTS", "card, apple_pay,google_pay ,cz.comgate");
		const profile = await profileFor();
		const handlers = profile.ucp.payment_handlers["com.stripe.shared_payment_token"];
		expect(handlers).toHaveLength(1);
		expect(handlers[0]).toMatchObject({
			id: "stripe_spt",
			config: {
				publishable_key: "pk_test_123",
				available_payment_instruments: ["card", "apple_pay", "google_pay", "cz.comgate"],
			},
		});
	});

	it("falls back to ['card'] when STRIPE_AVAILABLE_INSTRUMENTS is only separators", async () => {
		vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_123");
		vi.stubEnv("STRIPE_AVAILABLE_INSTRUMENTS", " , , ,");
		const profile = await profileFor();
		const handler = profile.ucp.payment_handlers["com.stripe.shared_payment_token"][0];
		expect(handler.config.available_payment_instruments).toEqual(["card"]);
	});

	it("lists nothing without a Stripe key", async () => {
		const profile = await profileFor();
		expect(profile.ucp.payment_handlers).toEqual({});
	});

	it("leaves out handlers that cannot complete a checkout (stablecoin, MPP)", async () => {
		vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_123");
		vi.stubEnv("STRIPE_ACCEPTED_STABLECOINS", "usdc");
		vi.stubEnv("STRIPE_STABLECOIN_CHAINS", "base");
		vi.stubEnv("MPP_ENABLED", "true");
		const profile = await profileFor();
		expect(Object.keys(profile.ucp.payment_handlers)).toEqual(["com.stripe.shared_payment_token"]);
	});

	it("lists the conformance mock handler only in conformance mode", async () => {
		vi.stubEnv("UCP_CONFORMANCE_MODE", "true");
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "http://localhost:3000");
		const profile = await profileFor();
		expect(profile.ucp.payment_handlers["com.example.conformance.mock_payment"]).toEqual([
			expect.objectContaining({ id: "mock_payment_handler" }),
		]);
	});
});

describe("GET /.well-known/ucp and /.well-known/ucp/{version}", () => {
	// connection() needs a Next request scope, which a unit test has none of.
	const connection = vi.fn(async () => {});

	beforeEach(() => {
		vi.stubEnv("UCP_ENABLED", "true");
		connection.mockClear();
		vi.doMock("next/server", async (importOriginal) => ({
			...(await importOriginal<typeof import("next/server")>()),
			connection,
		}));
	});

	afterEach(() => {
		vi.doUnmock("next/server");
	});

	async function routes() {
		vi.resetModules();
		const root = await import("@/app/.well-known/ucp/route");
		const leaf = await import("@/app/.well-known/ucp/[version]/route");
		return {
			root: (headers: Record<string, string> = {}) =>
				root.GET(new Request("https://shop.example/.well-known/ucp", { headers })),
			leaf: (version: string, headers: Record<string, string> = {}) =>
				leaf.GET(new Request(`https://shop.example/.well-known/ucp/${version}`, { headers }), {
					params: Promise.resolve({ version }),
				}),
		};
	}

	it("sends public caching and a strong ETag over the exact body", async () => {
		const { root } = await routes();
		const res = await root();
		expect(res.status).toBe(200);
		expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
		expect(res.headers.get("content-type")).toBe("application/json");
		const etag = res.headers.get("etag") ?? "";
		expect(etag).toMatch(/^"[0-9a-f]{64}"$/);
		const body = await res.text();
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
		expect(etag).toBe(`"${Buffer.from(digest).toString("hex")}"`);
		expect(JSON.parse(body)).toHaveProperty("ucp.version", "2026-08-25");
	});

	it("answers 304 with no body to a matching If-None-Match (weak or listed)", async () => {
		const { root } = await routes();
		const etag = (await root()).headers.get("etag")!;
		for (const header of [etag, `W/${etag}`, `"other", ${etag}`, "*"]) {
			const res = await root({ "If-None-Match": header });
			expect(res.status).toBe(304);
			expect(res.headers.get("etag")).toBe(etag);
			expect(await res.text()).toBe("");
		}
		expect((await root({ "If-None-Match": '"stale"' })).status).toBe(200);
	});

	it("serves each supported_versions URL as a profile whose version equals its key", async () => {
		const { root, leaf } = await routes();
		const rootBody = (await (await root()).json()) as Json;
		for (const [version, url] of Object.entries(rootBody.ucp.supported_versions as Record<string, string>)) {
			const res = await leaf(new URL(url).pathname.split("/").pop()!);
			expect(res.status).toBe(200);
			expect(res.headers.get("etag")).toMatch(/^"[0-9a-f]{64}"$/);
			const body = (await res.json()) as Json;
			expect(body.ucp.version).toBe(version);
			expect(validateUcp(version, SCHEMA[version as keyof typeof SCHEMA], body).errors).toBe("");
		}
	});

	it("has no leaf for the current version or an unknown one", async () => {
		const { leaf } = await routes();
		for (const version of ["2026-08-25", "2026-01-23", "latest", "..%2F"]) {
			expect((await leaf(version)).status, version).toBe(404);
		}
	});

	it("stays behind UCP_ENABLED", async () => {
		vi.stubEnv("UCP_ENABLED", "false");
		const { root, leaf } = await routes();
		for (const res of [await root(), await leaf("2026-04-08")]) {
			expect(res.status).toBe(404);
			expect(res.headers.get("etag")).toBeNull();
		}
	});

	// With cacheComponents a route handler that touches no request API is
	// prerendered at build: the profile (and the UCP_ENABLED check) would be
	// frozen with the build's env and keys. connection() keeps it per request.
	it("is rendered per request, never prerendered at build", async () => {
		for (const enabled of ["true", "false"]) {
			vi.stubEnv("UCP_ENABLED", enabled);
			connection.mockClear();
			const { root, leaf } = await routes();
			await root();
			await leaf("2026-04-08");
			expect(connection, `UCP_ENABLED=${enabled}`).toHaveBeenCalledTimes(2);
		}
	});
});
