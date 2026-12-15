/**
 * `verifyAgentRequest`: RFC 9421 signatures (UCP), the UCP-Agent identity
 * binding, open onboarding, OAuth and the legacy bearer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	verifyAgentRequest,
	type SignerKeyResolver,
	type UcpAuthContext,
} from "@/lib/commerce/identity/authenticate";
import { _resetEnvRegistryCache } from "@/lib/commerce/identity/registry";
import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";
import { contentDigestHeader, signMessage, type Jwk } from "@/lib/http/http-signatures";
import { createTokenPair, revokeGrant, verifyJwt } from "@/lib/oauth/tokens";
import { _resetStore } from "@/lib/store";

const PLATFORM_ORIGIN = "https://platform.example";
const PROFILE_URL = `${PLATFORM_ORIGIN}/.well-known/ucp`;
const STORE_URL = "https://store.example/api/ucp/rest/checkout-sessions";

interface TestKey {
	privateKey: CryptoKey;
	publicJwk: Jwk;
}

async function es256Key(kid: string): Promise<TestKey> {
	const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
	return { privateKey: pair.privateKey, publicJwk: { kid, kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y } };
}

function makeAgent(overrides: Partial<AgentIdentity> = {}): AgentIdentity {
	return {
		id: "openai-test",
		display_name: "OpenAI test",
		platform: "openai",
		status: "active",
		profile_origin: PLATFORM_ORIGIN,
		scope: ["catalog.read", "cart.create", "checkout.complete"],
		spending_limit: { per_session_cents: null, per_day_cents: null, per_month_cents: null },
		rate_limit: { requests_per_minute: 60, sessions_per_day: 500 },
		created_at: "2026-05-01T00:00:00Z",
		updated_at: "2026-05-11T00:00:00Z",
		...overrides,
	};
}

function setRegistry(entries: AgentIdentity[]): void {
	_resetEnvRegistryCache();
	vi.stubEnv("AGENT_REGISTRY_JSON", JSON.stringify(entries));
	vi.stubEnv("PAYLOAD_API_URL", "");
}

function makeRequest(opts: { method?: string; body?: string; headers?: Record<string, string> }): Request {
	return new Request("https://store.example/api/ucp/rest/test", {
		method: opts.method ?? "POST",
		body: opts.body,
		headers: opts.headers,
	});
}

/** A resolver serving a fixed key list, counting calls. */
function resolverFor(keys: Jwk[]): SignerKeyResolver & { calls: { forceRefresh?: boolean }[] } {
	const calls: { forceRefresh?: boolean }[] = [];
	const resolver: SignerKeyResolver = async (_url, options) => {
		calls.push(options);
		return { ok: true, keys };
	};
	return Object.assign(resolver, { calls });
}

function ucpContext(resolveKeys: SignerKeyResolver, profileUrl = PROFILE_URL): UcpAuthContext {
	return { profileUrl, resolveKeys };
}

/** A request signed per RFC 9421 the way a UCP platform signs it. */
async function signedRequest(
	key: TestKey,
	opts: {
		body?: string;
		url?: string;
		method?: string;
		profileUrl?: string;
		components?: string[];
		authorization?: string;
		tamperBody?: string;
	} = {},
): Promise<Request> {
	const body = opts.body ?? '{"line_items":[]}';
	const url = opts.url ?? STORE_URL;
	const method = opts.method ?? "POST";
	const headers = new Headers({
		"Content-Type": "application/json",
		"UCP-Agent": `profile="${opts.profileUrl ?? PROFILE_URL}"`,
		"Idempotency-Key": "8b3e4c1a-7f2d-4b9e-a1c3-5d6e7f8091a2",
		"Content-Digest": await contentDigestHeader(body),
	});
	const signed = await signMessage(
		{ kind: "request", method, url, headers },
		{
			components: opts.components ?? [
				"@method",
				"@authority",
				"@path",
				"ucp-agent",
				"idempotency-key",
				"content-digest",
				"content-type",
			],
			keyid: String(key.publicJwk.kid),
			created: Math.floor(Date.now() / 1000),
			sign: async (data) =>
				new Uint8Array(
					await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, data as BufferSource),
				),
		},
	);
	headers.set("Signature-Input", signed.signatureInput);
	headers.set("Signature", signed.signature);
	if (opts.authorization) headers.set("Authorization", opts.authorization);
	return new Request(url, { method, headers, body: opts.tamperBody ?? body });
}

describe("verifyAgentRequest — RFC 9421 signed requests (UCP)", () => {
	let key: TestKey;

	beforeEach(async () => {
		key = await es256Key("platform-2026");
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://store.example");
		setRegistry([makeAgent()]);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		_resetEnvRegistryCache();
	});

	it("accepts a valid signature and returns the agent bound to the profile origin", async () => {
		const resolver = resolverFor([key.publicJwk]);
		const result = await verifyAgentRequest(await signedRequest(key), { ucp: ucpContext(resolver) });
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.agent.id).toBe("openai-test");
			expect(result.authMethod).toBe("http-signature");
			expect(result.isLegacy).toBe(false);
			expect(result.profileUrl).toBe(PROFILE_URL);
			expect(result.bodyText).toBe('{"line_items":[]}');
		}
	});

	it("rejects a tampered body with digest_mismatch (400)", async () => {
		const request = await signedRequest(key, { tamperBody: '{"line_items":[{"quantity":99}]}' });
		const result = await verifyAgentRequest(request, { ucp: ucpContext(resolverFor([key.publicJwk])) });
		expect(result).toMatchObject({ ok: false, status: 400, code: "digest_mismatch" });
	});

	it("rejects a signature by another key with signature_invalid (401)", async () => {
		const other = await es256Key("platform-2026");
		const result = await verifyAgentRequest(await signedRequest(other), {
			ucp: ucpContext(resolverFor([key.publicJwk])),
		});
		expect(result).toMatchObject({ ok: false, status: 401, code: "signature_invalid" });
	});

	it("verifies @authority against the store's public origin, not the Host the request arrived on", async () => {
		// Signed for another store, replayed here: the URL host differs from the
		// configured public origin, so the base no longer matches.
		const request = await signedRequest(key, {
			url: "https://other-store.example/api/ucp/rest/checkout-sessions",
		});
		const result = await verifyAgentRequest(request, { ucp: ucpContext(resolverFor([key.publicJwk])) });
		expect(result).toMatchObject({ ok: false, code: "signature_invalid" });
	});

	it("rejects a signature that does not cover the UCP-Agent and Idempotency-Key headers", async () => {
		const request = await signedRequest(key, {
			components: ["@method", "@authority", "@path", "content-digest", "content-type"],
		});
		const result = await verifyAgentRequest(request, { ucp: ucpContext(resolverFor([key.publicJwk])) });
		expect(result).toMatchObject({ ok: false, code: "signature_invalid" });
	});

	it("refreshes the profile once when the keyid is unknown (key rotation)", async () => {
		const request = await signedRequest(key);
		const first = resolverFor([]);
		expect(await verifyAgentRequest(request.clone(), { ucp: ucpContext(first) })).toMatchObject({
			ok: false,
			code: "key_not_found",
		});
		expect(first.calls).toEqual([{}, { forceRefresh: true }]);

		// The rotated key appears on the forced refresh.
		let call = 0;
		const rotating: SignerKeyResolver = async () => ({ ok: true, keys: call++ === 0 ? [] : [key.publicJwk] });
		expect((await verifyAgentRequest(request, { ucp: ucpContext(rotating) })).ok).toBe(true);
	});

	it("does not fetch an unregistered platform's profile and answers profile_not_trusted (403)", async () => {
		const resolver = resolverFor([key.publicJwk]);
		const request = await signedRequest(key, { profileUrl: "https://stranger.example/.well-known/ucp" });
		const result = await verifyAgentRequest(request, {
			ucp: ucpContext(resolver, "https://stranger.example/.well-known/ucp"),
		});
		expect(result).toMatchObject({ ok: false, status: 403, code: "profile_not_trusted" });
		expect(resolver.calls).toHaveLength(0);
	});

	it("open onboarding: an unknown origin gets a per-origin anonymous identity without checkout", async () => {
		vi.stubEnv("UCP_OPEN_ONBOARDING", "true");
		const profileUrl = "https://stranger.example/.well-known/ucp";
		const result = await verifyAgentRequest(await signedRequest(key, { profileUrl }), {
			ucp: ucpContext(resolverFor([key.publicJwk]), profileUrl),
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.agent.id).toBe("anonymous-ucp:https://stranger.example");
			expect(result.agent.scope).toEqual(["catalog.read", "cart.create", "cart.update"]);
			expect(result.agent.spending_limit.per_session_cents).toBe(0);
		}
	});

	it("open onboarding: an operator record cannot grant checkout completion", async () => {
		vi.stubEnv("UCP_OPEN_ONBOARDING", "true");
		setRegistry([
			makeAgent(),
			makeAgent({
				id: "anonymous-ucp",
				profile_origin: undefined,
				scope: ["catalog.read", "cart.create", "checkout.create", "checkout.complete"],
			}),
		]);
		const profileUrl = "https://stranger.example/.well-known/ucp";
		const result = await verifyAgentRequest(await signedRequest(key, { profileUrl }), {
			ucp: ucpContext(resolverFor([key.publicJwk]), profileUrl),
		});
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.agent.scope).toEqual(["catalog.read", "cart.create", "checkout.create"]);
	});

	it("returns 403 for a suspended platform before any profile fetch", async () => {
		setRegistry([makeAgent({ status: "suspended" })]);
		const resolver = resolverFor([key.publicJwk]);
		const result = await verifyAgentRequest(await signedRequest(key), { ucp: ucpContext(resolver) });
		expect(result).toMatchObject({ ok: false, status: 403 });
		expect(resolver.calls).toHaveLength(0);
	});

	it("maps profile resolution failures to their spec codes", async () => {
		const cases = [
			["profile_unreachable", 424],
			["profile_malformed", 422],
			["invalid_profile_url", 400],
			["busy", 503],
		] as const;
		for (const [code, status] of cases) {
			const resolver: SignerKeyResolver = async () => ({ ok: false, code, detail: "x" });
			const result = await verifyAgentRequest(await signedRequest(key), { ucp: ucpContext(resolver) });
			expect(result).toMatchObject({ ok: false, status });
		}
	});

	it("ignores signature headers outside UCP endpoints (falls through to Authorization)", async () => {
		const request = await signedRequest(key);
		const result = await verifyAgentRequest(request);
		expect(result).toMatchObject({ ok: false, status: 401 });
		if (!result.ok) expect(result.reason).toMatch(/UCP endpoints only/);
	});

	it("the custom UCP-Signature scheme is gone", async () => {
		const result = await verifyAgentRequest(
			makeRequest({
				body: "{}",
				headers: {
					"UCP-Signature": 'keyid="x",alg="ed25519",sig="AAAA"',
					"UCP-Agent": `profile="${PROFILE_URL}"`,
				},
			}),
			{ ucp: ucpContext(resolverFor([key.publicJwk])) },
		);
		expect(result).toMatchObject({ ok: false, status: 401 });
		if (!result.ok) expect(result.code).toBeUndefined();
	});

	it("reports signature_missing when only one of the two signature headers is sent", async () => {
		const request = await signedRequest(key);
		const headers = new Headers(request.headers);
		headers.delete("Signature");
		const result = await verifyAgentRequest(
			new Request(request.url, { method: "POST", headers, body: '{"line_items":[]}' }),
			{ ucp: ucpContext(resolverFor([key.publicJwk])) },
		);
		expect(result).toMatchObject({ ok: false, status: 401, code: "signature_missing" });
	});
});

describe("verifyAgentRequest — OAuth identity binding on UCP endpoints", () => {
	let key: TestKey;

	beforeEach(async () => {
		_resetStore();
		key = await es256Key("platform-2026");
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://store.example");
		vi.stubEnv("OAUTH_JWT_SECRET", "test-secret-must-be-at-least-32-chars-long-yes");
		setRegistry([
			makeAgent({ scope: ["catalog.read", "cart.create", "checkout.create", "checkout.complete"] }),
		]);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		_resetEnvRegistryCache();
	});

	async function token(opts: { clientId: string; agentId?: string; scope?: string }): Promise<string> {
		const pair = await createTokenPair({
			userId: "VXNlcjox",
			email: "alice@example.com",
			scope: opts.scope ?? "profile checkout orders",
			clientId: opts.clientId,
			saleorToken: "saleor-at",
			saleorRefreshToken: "saleor-rt",
			...(opts.agentId && { agentId: opts.agentId }),
		});
		return pair.access_token;
	}

	function bearerRequest(accessToken: string, profileUrl = PROFILE_URL): Request {
		return new Request(STORE_URL, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"UCP-Agent": `profile="${profileUrl}"`,
				"Content-Type": "application/json",
			},
			body: "{}",
		});
	}

	it("accepts a token bound to the agent whose profile_origin matches UCP-Agent", async () => {
		const access = await token({ clientId: "chatgpt", agentId: "openai-test" });
		const result = await verifyAgentRequest(bearerRequest(access), { ucp: ucpContext(resolverFor([])) });
		expect(result.ok).toBe(true);
		if (result.ok) expect(result.userContext?.email).toBe("alice@example.com");
	});

	it("rejects a bound token presented with another platform's profile (403 profile_not_trusted)", async () => {
		const access = await token({ clientId: "chatgpt", agentId: "openai-test" });
		const evil = "https://evil.example/.well-known/ucp";
		const result = await verifyAgentRequest(bearerRequest(access, evil), {
			ucp: ucpContext(resolverFor([]), evil),
		});
		expect(result).toMatchObject({ ok: false, status: 403, code: "profile_not_trusted" });
	});

	it("rejects a token of a registered client with no agent binding", async () => {
		const access = await token({ clientId: "some-client" });
		const result = await verifyAgentRequest(bearerRequest(access), { ucp: ucpContext(resolverFor([])) });
		expect(result).toMatchObject({ ok: false, status: 403, code: "profile_not_trusted" });
	});

	it("binds a CIMD client to its client_id origin", async () => {
		const access = await token({ clientId: `${PLATFORM_ORIGIN}/oauth/client.json` });
		expect((await verifyAgentRequest(bearerRequest(access), { ucp: ucpContext(resolverFor([])) })).ok).toBe(
			true,
		);
		const evil = "https://evil.example/.well-known/ucp";
		const elsewhere = await verifyAgentRequest(bearerRequest(access, evil), {
			ucp: ucpContext(resolverFor([]), evil),
		});
		expect(elsewhere).toMatchObject({ ok: false, code: "profile_not_trusted" });
	});

	it("outside UCP (no UCP context) the binding is not applied", async () => {
		const access = await token({ clientId: "some-client" });
		expect((await verifyAgentRequest(bearerRequest(access))).ok).toBe(true);
	});

	it("a signed request may carry the buyer's token of the same platform: the platform keeps its own operations", async () => {
		// Identity linking: a token consented for order history only must not
		// take checkout away from the platform that signs the request.
		setRegistry([makeAgent({ scope: ["catalog.read", "cart.create", "checkout.complete", "order.read"] })]);
		const access = await token({
			clientId: "chatgpt",
			agentId: "openai-test",
			scope: "dev.ucp.shopping.order:read",
		});
		const result = await verifyAgentRequest(await signedRequest(key, { authorization: `Bearer ${access}` }), {
			ucp: ucpContext(resolverFor([key.publicJwk])),
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.authMethod).toBe("http-signature");
			expect(result.userContext?.email).toBe("alice@example.com");
			expect(result.agent.scope).toEqual(["catalog.read", "cart.create", "checkout.complete", "order.read"]);
		}
	});

	it("a signed request with the buyer's token reaches the buyer's data only with the buyer's consent", async () => {
		setRegistry([makeAgent({ scope: ["catalog.read", "checkout.complete", "order.read", "customer.read"] })]);
		const access = await token({
			clientId: "chatgpt",
			agentId: "openai-test",
			scope: "dev.ucp.shopping.checkout:manage",
		});
		const result = await verifyAgentRequest(await signedRequest(key, { authorization: `Bearer ${access}` }), {
			ucp: ucpContext(resolverFor([key.publicJwk])),
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.agent.scope).toContain("checkout.complete");
			expect(result.agent.scope).not.toContain("order.read");
			expect(result.agent.scope).not.toContain("customer.read");
		}
	});

	it("a signed request with an unusable buyer token fails as invalid_token", async () => {
		const forged = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.bm9wZQ";
		const result = await verifyAgentRequest(await signedRequest(key, { authorization: `Bearer ${forged}` }), {
			ucp: ucpContext(resolverFor([key.publicJwk])),
		});
		expect(result).toMatchObject({ ok: false, status: 401, code: "invalid_token" });
	});

	it("a revoked grant's access token is refused (refresh-token revocation cascades)", async () => {
		const pair = await createTokenPair({
			userId: "VXNlcjox",
			email: "alice@example.com",
			scope: "profile checkout orders",
			clientId: "chatgpt",
			agentId: "openai-test",
			saleorToken: "saleor-at",
			saleorRefreshToken: "saleor-rt",
		});
		const ok = await verifyAgentRequest(bearerRequest(pair.access_token), {
			ucp: ucpContext(resolverFor([])),
		});
		expect(ok.ok).toBe(true);
		const refresh = verifyJwt(pair.refresh_token)!;
		await revokeGrant(refresh.gid!);
		const revoked = await verifyAgentRequest(bearerRequest(pair.access_token), {
			ucp: ucpContext(resolverFor([])),
		});
		expect(revoked).toMatchObject({ ok: false, status: 401, code: "invalid_token" });
	});

	it("a signed request carrying another platform's buyer token is refused", async () => {
		setRegistry([makeAgent(), makeAgent({ id: "other-agent", profile_origin: "https://other.example" })]);
		const access = await token({ clientId: "other", agentId: "other-agent" });
		const result = await verifyAgentRequest(await signedRequest(key, { authorization: `Bearer ${access}` }), {
			ucp: ucpContext(resolverFor([key.publicJwk])),
		});
		expect(result).toMatchObject({ ok: false, status: 403 });
	});

	it("a signed request cannot carry an API key bearer", async () => {
		const result = await verifyAgentRequest(
			await signedRequest(key, { authorization: "Bearer some-api-key" }),
			{
				ucp: ucpContext(resolverFor([key.publicJwk])),
			},
		);
		expect(result).toMatchObject({ ok: false, status: 401 });
	});
});

describe("verifyAgentRequest — legacy bearer fallback (B9 dual-mode)", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		_resetEnvRegistryCache();
	});

	it("accepts AGENT_API_KEYS bearer and returns SYNTHETIC_LEGACY_AGENT (with deprecation warn)", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.stubEnv("AGENT_API_KEYS", "secret-key-1,secret-key-2");
		vi.stubEnv("AGENT_REGISTRY_JSON", "");

		const result = await verifyAgentRequest(
			makeRequest({
				body: "{}",
				headers: { Authorization: "Bearer secret-key-1" },
			}),
		);

		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.isLegacy).toBe(true);
			expect(result.agent.id).toMatch(/^legacy-bearer:/);
		}
		expect(warn).toHaveBeenCalledWith(expect.stringMatching(/DEPRECATED/));
		warn.mockRestore();
	});

	it("rejects unknown bearer token when AGENT_API_KEYS is set", async () => {
		vi.stubEnv("AGENT_API_KEYS", "secret-key-1");
		vi.stubEnv("AGENT_REGISTRY_JSON", "");

		const result = await verifyAgentRequest(
			makeRequest({
				body: "{}",
				headers: { Authorization: "Bearer wrong-key" },
			}),
		);

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.reason).toMatch(/Invalid bearer/);
	});

	it("accepts any bearer when AGENT_API_KEYS is empty (dev mode)", async () => {
		vi.stubEnv("AGENT_API_KEYS", "");
		vi.stubEnv("AGENT_REGISTRY_JSON", "");

		const result = await verifyAgentRequest(
			makeRequest({
				body: "{}",
				headers: { Authorization: "Bearer dev-anything" },
			}),
		);

		expect(result.ok).toBe(true);
		if (result.ok) expect(result.agent.id).toBe("legacy-bearer:anonymous");
	});

	it("FAILS CLOSED in production when AGENT_API_KEYS is empty (CWE-1188)", async () => {
		vi.stubEnv("AGENT_API_KEYS", "");
		vi.stubEnv("AGENT_REGISTRY_JSON", "");
		vi.stubEnv("NODE_ENV", "production");

		const result = await verifyAgentRequest(
			makeRequest({ body: "{}", headers: { Authorization: "Bearer dev-anything" } }),
		);

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.status).toBe(401);
	});

	it("honors UCP_ALLOW_ANONYMOUS_LEGACY=true escape hatch in production", async () => {
		vi.stubEnv("AGENT_API_KEYS", "");
		vi.stubEnv("AGENT_REGISTRY_JSON", "");
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("UCP_ALLOW_ANONYMOUS_LEGACY", "true");

		const result = await verifyAgentRequest(
			makeRequest({ body: "{}", headers: { Authorization: "Bearer dev-anything" } }),
		);

		expect(result.ok).toBe(true);
	});
});

describe("verifyAgentRequest — no auth at all", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		_resetEnvRegistryCache();
	});

	it("returns 401 when neither a signature nor Authorization is present", async () => {
		const result = await verifyAgentRequest(makeRequest({ body: "{}" }));
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.status).toBe(401);
			expect(result.reason).toMatch(/Missing/);
		}
	});
});
