/**
 * MCP step 6 (docs/specs/mcp-2026-07-28.md §4.3): OAuth discoverability for
 * MCP hosts.
 *
 *  - RFC 8414 `/.well-known/oauth-authorization-server`
 *  - RFC 9728 `/.well-known/oauth-protected-resource/mcp/shop`
 *  - RFC 9207 `iss` on the authorization response
 *  - RFC 8707 `resource` → token `aud`, accepted only by that resource
 */
import { createHash, randomBytes } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/oauth/saleor-auth", () => ({
	saleorLogin: async () => ({
		ok: true,
		data: {
			accessToken: "saleor-at",
			refreshToken: "saleor-rt",
			user: { id: "VXNlcjox", email: "alice@example.com" },
		},
	}),
	saleorTokenRefresh: async () => ({ ok: true, token: "fresh-saleor-at" }),
}));

const ORIGIN = "https://store.example";
const SHOP = `${ORIGIN}/mcp/shop`;
const CLIENT_ID = "claude";
const CLIENT_SECRET = "client-secret-value";
const CLIENT_HASH = createHash("sha256").update(CLIENT_SECRET).digest("hex");
const REDIRECT = "https://host.example/cb";

async function load() {
	vi.resetModules();
	const store = await import("@/lib/store");
	store._resetStore();
	return {
		asRoute: await import("@/app/.well-known/oauth-authorization-server/route"),
		prRoute: await import("@/app/.well-known/oauth-protected-resource/mcp/shop/route"),
		consent: await import("@/app/oauth/consent/route"),
		token: await import("@/app/oauth/token/route"),
		tokens: await import("@/lib/oauth/tokens"),
		authn: await import("@/lib/commerce/identity/authenticate"),
		shop: await import("@/app/mcp/shop/route"),
	};
}

function generateCodeVerifier(): string {
	return randomBytes(32).toString("base64url");
}

function computeCodeChallenge(verifier: string): string {
	return createHash("sha256").update(verifier).digest("base64url");
}

function form(url: string, fields: Record<string, string>): Request {
	return new Request(url, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.9" },
		body: new URLSearchParams(fields).toString(),
	});
}

function decodeJwt(token: string): Record<string, unknown> {
	return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf-8")) as Record<
		string,
		unknown
	>;
}

/** Run consent (+ optional resource) and return the redirect URL. */
async function authorize(
	consent: Awaited<ReturnType<typeof load>>["consent"],
	challenge: string,
	resource?: string,
): Promise<URL> {
	const res = await consent.POST(
		form(`${ORIGIN}/oauth/consent`, {
			client_id: CLIENT_ID,
			redirect_uri: REDIRECT,
			scope: "profile checkout",
			state: "xyz",
			code_challenge: challenge,
			code_challenge_method: "S256",
			email: "alice@example.com",
			password: "pw",
			...(resource ? { resource } : {}),
		}),
	);
	expect(res.status).toBe(307);
	return new URL(res.headers.get("location") ?? "");
}

async function exchange(
	token: Awaited<ReturnType<typeof load>>["token"],
	code: string,
	verifier: string,
	resource?: string,
): Promise<Response> {
	return token.POST(
		form(`${ORIGIN}/oauth/token`, {
			grant_type: "authorization_code",
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
			code,
			redirect_uri: REDIRECT,
			code_verifier: verifier,
			...(resource ? { resource } : {}),
		}),
	);
}

function bearer(url: string, accessToken: string, body?: unknown): Request {
	return new Request(url, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${accessToken}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
		},
		body: JSON.stringify(body ?? {}),
	});
}

describe("MCP step 6: OAuth discovery, iss and resource-bound tokens", () => {
	beforeEach(() => {
		vi.stubEnv("OAUTH_JWT_SECRET", "test-secret-must-be-at-least-32-chars-long-yes");
		vi.stubEnv("OAUTH_CLIENTS", `${CLIENT_ID}:${CLIENT_HASH}:${REDIRECT}`);
		vi.stubEnv("OAUTH_CLIENT_SCOPES", "");
		vi.stubEnv("OAUTH_CLIENT_AGENT_MAPPING", "");
		vi.stubEnv("AGENT_REGISTRY_JSON", "");
		vi.stubEnv("PAYLOAD_API_URL", "");
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", ORIGIN);
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	// First test in the file pays the cold module-transform cost (~5 s on a cold cache).
	it("serves RFC 8414 authorization server metadata", { timeout: 20_000 }, async () => {
		const { asRoute } = await load();
		// Request arrives on an internal hop; the configured public origin wins.
		const res = asRoute.GET(new Request("http://10.0.0.5:3000/.well-known/oauth-authorization-server"));
		expect(res.status).toBe(200);
		expect(res.headers.get("access-control-allow-origin")).toBe("*");
		const meta = (await res.json()) as Record<string, unknown>;
		expect(meta).toMatchObject({
			issuer: ORIGIN,
			authorization_endpoint: `${ORIGIN}/oauth/authorize`,
			token_endpoint: `${ORIGIN}/oauth/token`,
			revocation_endpoint: `${ORIGIN}/oauth/revoke`,
			response_types_supported: ["code"],
			grant_types_supported: ["authorization_code", "refresh_token"],
			code_challenge_methods_supported: ["S256"],
			token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
			revocation_endpoint_auth_methods_supported: ["client_secret_post", "none"],
			authorization_response_iss_parameter_supported: true,
			client_id_metadata_document_supported: true,
		});
		// The legacy scopes plus the standard UCP scope tokens (identity linking).
		expect(meta.scopes_supported).toEqual([
			"profile",
			"checkout",
			"orders",
			"addresses",
			"dev.ucp.shopping.checkout:manage",
			"dev.ucp.shopping.cart:manage",
			"dev.ucp.shopping.order:read",
			"dev.ucp.shopping.order:manage",
			"dev.ucp.shopping.catalog.search:read",
			"dev.ucp.shopping.catalog.lookup:read",
		]);
	});

	it("stops advertising Client ID Metadata Documents when OAUTH_CIMD_ENABLED=false", async () => {
		vi.stubEnv("OAUTH_CIMD_ENABLED", "false");
		const { asRoute } = await load();
		const meta = (await asRoute
			.GET(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))
			.json()) as Record<string, unknown>;
		expect(meta.client_id_metadata_document_supported).toBe(false);
		expect(meta.token_endpoint_auth_methods_supported).toEqual(["client_secret_post"]);
	});

	it("serves RFC 9728 protected resource metadata for /mcp/shop", async () => {
		const { prRoute } = await load();
		const res = prRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp/shop`));
		expect(res.status).toBe(200);
		const meta = (await res.json()) as Record<string, unknown>;
		expect(meta.resource).toBe(SHOP);
		expect(meta.authorization_servers).toEqual([ORIGIN]);

		const preflight = prRoute.OPTIONS(
			new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp/shop`, { method: "OPTIONS" }),
		);
		expect(preflight.status).toBe(204);
	});

	it("refuses a plain-http issuer in production", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "http://store.example");
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { asRoute } = await load();
		const res = asRoute.GET(new Request("http://store.example/.well-known/oauth-authorization-server"));
		expect(res.status).toBe(500);
	});

	it("authorization response carries iss (RFC 9207)", async () => {
		const { consent } = await load();
		const location = await authorize(consent, computeCodeChallenge(generateCodeVerifier()));
		expect(location.origin + location.pathname).toBe(REDIRECT);
		expect(location.searchParams.get("iss")).toBe(ORIGIN);
		expect(location.searchParams.get("state")).toBe("xyz");
		expect(location.searchParams.get("code")).toBeTruthy();
	});

	it("an unknown resource is invalid_target at consent", async () => {
		const { consent } = await load();
		const res = await consent.POST(
			form(`${ORIGIN}/oauth/consent`, {
				client_id: CLIENT_ID,
				redirect_uri: REDIRECT,
				scope: "profile",
				state: "s",
				code_challenge: computeCodeChallenge(generateCodeVerifier()),
				code_challenge_method: "S256",
				email: "alice@example.com",
				password: "pw",
				resource: "https://evil.example/mcp/shop",
			}),
		);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toBe("invalid_target");
	});

	it("a code requested for /mcp/shop yields a token with aud, kept across refresh", async () => {
		const { consent, token } = await load();
		const verifier = generateCodeVerifier();
		const location = await authorize(consent, computeCodeChallenge(verifier), SHOP);
		const res = await exchange(token, location.searchParams.get("code")!, verifier, SHOP);
		expect(res.status).toBe(200);
		const pair = (await res.json()) as { access_token: string; refresh_token: string };
		expect(decodeJwt(pair.access_token).aud).toBe(SHOP);

		const refreshed = await token.POST(
			form(`${ORIGIN}/oauth/token`, {
				grant_type: "refresh_token",
				client_id: CLIENT_ID,
				client_secret: CLIENT_SECRET,
				refresh_token: pair.refresh_token,
			}),
		);
		expect(refreshed.status).toBe(200);
		const next = (await refreshed.json()) as { access_token: string };
		expect(decodeJwt(next.access_token).aud).toBe(SHOP);
	});

	it("a token-request resource that contradicts the code is invalid_target", async () => {
		const { consent, token } = await load();
		const verifier = generateCodeVerifier();
		const location = await authorize(consent, computeCodeChallenge(verifier), SHOP);
		const res = await exchange(token, location.searchParams.get("code")!, verifier, `${ORIGIN}/api/ucp`);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toBe("invalid_target");
	});

	it("a token request cannot add a resource the authorization did not have", async () => {
		const { consent, token } = await load();
		const verifier = generateCodeVerifier();
		const location = await authorize(consent, computeCodeChallenge(verifier));
		const res = await exchange(token, location.searchParams.get("code")!, verifier, SHOP);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toBe("invalid_target");
	});

	it("a refresh cannot upgrade an unbound token to /mcp/shop", async () => {
		const { tokens, token } = await load();
		const pair = await tokens.createTokenPair({
			userId: "VXNlcjox",
			email: "alice@example.com",
			scope: "profile checkout",
			clientId: CLIENT_ID,
			saleorToken: "at",
			saleorRefreshToken: "rt",
		});
		const res = await token.POST(
			form(`${ORIGIN}/oauth/token`, {
				grant_type: "refresh_token",
				client_id: CLIENT_ID,
				client_secret: CLIENT_SECRET,
				refresh_token: pair.refresh_token,
				resource: SHOP,
			}),
		);
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toBe("invalid_target");
	});

	it("production without NEXT_PUBLIC_STOREFRONT_URL publishes no metadata", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "");
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { prRoute } = await load();
		const res = prRoute.GET(
			new Request("https://evil.example/.well-known/oauth-protected-resource/mcp/shop"),
		);
		expect(res.status).toBe(500);
	});

	it("without a resource the token has no aud (UCP/ACP REST unchanged)", async () => {
		const { consent, token } = await load();
		const verifier = generateCodeVerifier();
		const location = await authorize(consent, computeCodeChallenge(verifier));
		const res = await exchange(token, location.searchParams.get("code")!, verifier);
		const pair = (await res.json()) as { access_token: string };
		expect(decodeJwt(pair.access_token).aud).toBeUndefined();
	});

	it("audience rule: bound tokens only at their resource, /mcp/shop only takes bound tokens", async () => {
		const { tokens, authn } = await load();
		const base = {
			userId: "VXNlcjox",
			email: "alice@example.com",
			scope: "profile checkout",
			clientId: CLIENT_ID,
			saleorToken: "at",
			saleorRefreshToken: "rt",
		};
		const bound = (await tokens.createTokenPair({ ...base, audience: SHOP })).access_token;
		const unbound = (await tokens.createTokenPair(base)).access_token;

		const atShop = await authn.verifyAgentRequest(bearer(SHOP, bound), { expectedResource: SHOP });
		expect(atShop.ok).toBe(true);

		const replayedAtRest = await authn.verifyAgentRequest(bearer(`${ORIGIN}/api/ucp/rest/carts`, bound));
		expect(replayedAtRest).toMatchObject({ ok: false, status: 401 });

		const unboundAtShop = await authn.verifyAgentRequest(bearer(SHOP, unbound), { expectedResource: SHOP });
		expect(unboundAtShop).toMatchObject({ ok: false, status: 401 });

		const unboundAtRest = await authn.verifyAgentRequest(bearer(`${ORIGIN}/api/ucp/rest/carts`, unbound));
		expect(unboundAtRest.ok).toBe(true);
	});

	it("/mcp/shop: an OAuth token without aud gets the Bearer challenge; a bound one gets through", async () => {
		const { tokens, shop } = await load();
		const base = {
			userId: "VXNlcjox",
			email: "alice@example.com",
			scope: "profile checkout",
			clientId: CLIENT_ID,
			saleorToken: "at",
			saleorRefreshToken: "rt",
		};
		const listTools = { jsonrpc: "2.0", id: 1, method: "tools/list" };

		const unbound = (await tokens.createTokenPair(base)).access_token;
		const rejected = await shop.POST(bearer(SHOP, unbound, listTools));
		expect(rejected.status).toBe(401);
		expect(rejected.headers.get("WWW-Authenticate")).toContain(
			`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp/shop"`,
		);

		const bound = (await tokens.createTokenPair({ ...base, audience: SHOP })).access_token;
		const accepted = await shop.POST(bearer(SHOP, bound, listTools));
		expect(accepted.status).toBe(200);
	});
});
