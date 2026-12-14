import { afterEach, describe, expect, it, vi } from "vitest";

describe("buildUcpProfile (UCP 2026-04-08)", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	it("defaults version to 2026-04-08", async () => {
		vi.resetModules();
		vi.stubEnv("UCP_VERSION", "");
		const { buildUcpProfile } = await import("@/lib/channels/ucp/profile-builder");
		const profile = await buildUcpProfile();
		expect(profile.ucp.version).toBe("2026-04-08");
	});

	it("emits schema URLs under https://ucp.dev/2026-04-08", async () => {
		vi.resetModules();
		vi.stubEnv("UCP_VERSION", "");
		const { buildUcpProfile } = await import("@/lib/channels/ucp/profile-builder");
		const profile = await buildUcpProfile();

		const restService = profile.ucp.services["dev.ucp.shopping"]?.find((s) => s.transport === "rest");
		expect(restService?.schema).toBe("https://ucp.dev/2026-04-08/services/shopping/rest.openapi.json");
		expect(restService?.spec).toMatch(/^https:\/\/ucp\.dev\/2026-04-08\/specification\//);

		// M1: /mcp does not speak UCP's MCP binding (M7), so no mcp service entry.
		expect(profile.ucp.services["dev.ucp.shopping"]?.map((s) => s.transport)).toEqual(["rest"]);

		const checkout = profile.ucp.capabilities["dev.ucp.shopping.checkout"]?.[0];
		expect(checkout?.schema).toBe("https://ucp.dev/2026-04-08/schemas/shopping/checkout.json");
		expect(checkout?.spec).toBe("https://ucp.dev/2026-04-08/specification/checkout");
	});

	it("publishes the request_signing contract (B3 / Block 5)", async () => {
		vi.resetModules();
		const { buildUcpProfile } = await import("@/lib/channels/ucp/profile-builder");
		const profile = await buildUcpProfile();

		expect(profile.request_signing.algorithm).toBe("ed25519");
		expect(profile.request_signing.required_headers).toEqual(
			expect.arrayContaining(["UCP-Agent", "UCP-Signature", "UCP-Timestamp", "UCP-Nonce"]),
		);
		expect(profile.request_signing.max_clock_skew_seconds).toBe(300);
		expect(profile.request_signing.canonical_string).toContain("{nonce}");
	});

	it("advertises only spec-defined capability IDs (M1)", async () => {
		vi.resetModules();
		const { buildUcpProfile } = await import("@/lib/channels/ucp/profile-builder");
		const profile = await buildUcpProfile();

		expect(Object.keys(profile.ucp.capabilities).sort()).toEqual([
			"dev.ucp.shopping.cart",
			"dev.ucp.shopping.checkout",
			"dev.ucp.shopping.discount",
			"dev.ucp.shopping.fulfillment",
		]);

		const fulfillment = profile.ucp.capabilities["dev.ucp.shopping.fulfillment"]?.[0];
		expect(fulfillment?.extends).toBe("dev.ucp.shopping.checkout");

		const cart = profile.ucp.capabilities["dev.ucp.shopping.cart"]?.[0];
		expect(cart?.schema).toBe("https://ucp.dev/2026-04-08/schemas/shopping/cart.json");
		expect(cart?.extends).toBeUndefined();

		// Not UCP capabilities at 2026-04-08 (the routes still exist).
		for (const id of ["dev.ucp.shopping.catalog", "dev.ucp.shopping.returns", "dev.ucp.shopping.loyalty"]) {
			expect(profile.ucp.capabilities[id]).toBeUndefined();
		}
	});

	it("respects an explicit UCP_VERSION override", async () => {
		vi.resetModules();
		vi.stubEnv("UCP_VERSION", "2026-99-99");
		const { buildUcpProfile } = await import("@/lib/channels/ucp/profile-builder");
		const profile = await buildUcpProfile();
		expect(profile.ucp.version).toBe("2026-99-99");
		const checkout = profile.ucp.capabilities["dev.ucp.shopping.checkout"]?.[0];
		expect(checkout?.schema).toMatch(/^https:\/\/ucp\.dev\/2026-99-99\//);
	});

	it("publishes signing_keys as an Ed25519 OKP JWK, keeping the pre-M1 members (A3 / M1)", async () => {
		vi.resetModules();
		const { buildUcpProfile } = await import("@/lib/channels/ucp/profile-builder");
		const profile = await buildUcpProfile();
		expect(profile.signing_keys).toHaveLength(1);
		const key = profile.signing_keys[0]!;
		expect(key).toMatchObject({ kty: "OKP", crv: "Ed25519", use: "sig", alg: "EdDSA" });
		// RFC 8037: x is the raw 32-byte key, base64url without padding (43 chars).
		expect(key.x).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(Buffer.from(key.x, "base64url").equals(Buffer.from(key.public_key, "base64"))).toBe(true);
		expect(key.algorithm).toBe("ed25519");
		expect(key.kid).toBeTypeOf("string");
		expect(key.kid.length).toBeGreaterThan(0);
		// Raw 32-byte ed25519 public key → base64 length 44 (with padding).
		expect(key.public_key).toHaveLength(44);
	});
});

describe("buildUcpProfile — payment handler instruments (A6)", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	it("does not advertise the Stripe handler when no publishable key is set", async () => {
		vi.resetModules();
		vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "");
		const { buildUcpProfile } = await import("@/lib/channels/ucp/profile-builder");
		const profile = await buildUcpProfile();
		expect(profile.ucp.payment_handlers).toEqual({});
	});

	it("advertises the Stripe handler with default instruments=['card'] when env override is absent", async () => {
		vi.resetModules();
		vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_123");
		vi.stubEnv("STRIPE_AVAILABLE_INSTRUMENTS", "");
		const { buildUcpProfile } = await import("@/lib/channels/ucp/profile-builder");
		const profile = await buildUcpProfile();

		const handlers = profile.ucp.payment_handlers["com.stripe.shared_payment_token"];
		expect(handlers).toHaveLength(1);
		const handler = handlers![0]!;
		expect(handler.id).toBe("stripe_spt");
		expect(handler.config.publishable_key).toBe("pk_test_123");
		expect(handler.config.available_payment_instruments).toEqual(["card"]);
	});

	it("parses STRIPE_AVAILABLE_INSTRUMENTS comma-separated, trimming whitespace", async () => {
		vi.resetModules();
		vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_123");
		vi.stubEnv("STRIPE_AVAILABLE_INSTRUMENTS", "card, apple_pay,google_pay ,klarna ,affirm");
		const { buildUcpProfile } = await import("@/lib/channels/ucp/profile-builder");
		const profile = await buildUcpProfile();

		const handler = profile.ucp.payment_handlers["com.stripe.shared_payment_token"]![0]!;
		expect(handler.config.available_payment_instruments).toEqual([
			"card",
			"apple_pay",
			"google_pay",
			"klarna",
			"affirm",
		]);
	});

	it("falls back to default ['card'] when STRIPE_AVAILABLE_INSTRUMENTS is only commas/whitespace", async () => {
		vi.resetModules();
		vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_123");
		vi.stubEnv("STRIPE_AVAILABLE_INSTRUMENTS", " , , ,");
		const { buildUcpProfile } = await import("@/lib/channels/ucp/profile-builder");
		const profile = await buildUcpProfile();
		const handler = profile.ucp.payment_handlers["com.stripe.shared_payment_token"]![0]!;
		expect(handler.config.available_payment_instruments).toEqual(["card"]);
	});

	it("accepts open-enum strings (region-specific instruments not in the closed list)", async () => {
		vi.resetModules();
		vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_123");
		vi.stubEnv("STRIPE_AVAILABLE_INSTRUMENTS", "card,cz.comgate,sk.tatrapay");
		const { buildUcpProfile } = await import("@/lib/channels/ucp/profile-builder");
		const profile = await buildUcpProfile();
		const handler = profile.ucp.payment_handlers["com.stripe.shared_payment_token"]![0]!;
		expect(handler.config.available_payment_instruments).toEqual(["card", "cz.comgate", "sk.tatrapay"]);
	});
});

describe("buildUcpProfile — no agent allow-list (M1, was B8 accepted_platforms)", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.resetModules();
	});

	it("never publishes accepted_platforms, even with registered agents", async () => {
		vi.resetModules();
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
		const { buildUcpProfile } = await import("@/lib/channels/ucp/profile-builder");
		const profile = await buildUcpProfile();
		expect(profile).not.toHaveProperty("accepted_platforms");
		expect(JSON.stringify(profile)).not.toContain("AAA=");
	});
});
