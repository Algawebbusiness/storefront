/**
 * UCP identity linking (M6, spec PR 14), the authorization-server side:
 *
 *  - RFC 9728 protected resource metadata for the UCP REST endpoint, built
 *    from the endpoint the business profile lists (identity linking,
 *    "Discovery", step 1).
 *  - RFC 8414 metadata lists the UCP scope tokens in `scopes_supported`.
 *  - An authorization for UCP scopes without a `resource` yields a token
 *    whose `aud` is the UCP endpoint ("verify aud").
 *  - Revoking a refresh token invalidates every token of its grant,
 *    including access tokens and rotated refresh tokens.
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
const UCP_REST = `${ORIGIN}/api/ucp/rest`;
const CLIENT_ID = "platform";
const CLIENT_SECRET = "client-secret-value";
const CLIENT_HASH = createHash("sha256").update(CLIENT_SECRET).digest("hex");
const REDIRECT = "https://platform.example/cb";

async function load() {
	vi.resetModules();
	const store = await import("@/lib/store");
	store._resetStore();
	return {
		asRoute: await import("@/app/.well-known/oauth-authorization-server/route"),
		ucpPrm: await import("@/app/.well-known/oauth-protected-resource/api/ucp/rest/route"),
		consent: await import("@/app/oauth/consent/route"),
		token: await import("@/app/oauth/token/route"),
		revoke: await import("@/app/oauth/revoke/route"),
		userinfo: await import("@/app/oauth/userinfo/route"),
		authn: await import("@/lib/commerce/identity/authenticate"),
		profile: await import("@/lib/channels/ucp/profile"),
	};
}

type Loaded = Awaited<ReturnType<typeof load>>;

function form(url: string, fields: Record<string, string>): Request {
	return new Request(url, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.9" },
		body: new URLSearchParams(fields).toString(),
	});
}

function decodeJwt(token: string): Record<string, unknown> {
	return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf-8")) as Record<
		string,
		unknown
	>;
}

interface Pair {
	access_token: string;
	refresh_token: string;
	scope: string;
}

/** Consent + code exchange; returns the token response. */
async function link(m: Loaded, scope: string, resource?: string): Promise<Pair> {
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const consented = await m.consent.POST(
		form(`${ORIGIN}/oauth/consent`, {
			client_id: CLIENT_ID,
			redirect_uri: REDIRECT,
			scope,
			state: "s",
			code_challenge: challenge,
			code_challenge_method: "S256",
			email: "alice@example.com",
			password: "pw",
			...(resource && { resource }),
		}),
	);
	expect(consented.status).toBe(307);
	const location = new URL(consented.headers.get("location") ?? "");
	expect(location.searchParams.get("iss")).toBe(ORIGIN);
	const res = await m.token.POST(
		form(`${ORIGIN}/oauth/token`, {
			grant_type: "authorization_code",
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
			code: location.searchParams.get("code")!,
			redirect_uri: REDIRECT,
			code_verifier: verifier,
		}),
	);
	expect(res.status).toBe(200);
	return (await res.json()) as Pair;
}

async function refresh(m: Loaded, refreshToken: string): Promise<Response> {
	return m.token.POST(
		form(`${ORIGIN}/oauth/token`, {
			grant_type: "refresh_token",
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
			refresh_token: refreshToken,
		}),
	);
}

async function revoke(m: Loaded, token: string): Promise<Response> {
	return m.revoke.POST(
		form(`${ORIGIN}/oauth/revoke`, { token, client_id: CLIENT_ID, client_secret: CLIENT_SECRET }),
	);
}

/** Verify an access token the way UCP REST does (audience = the UCP endpoint). */
async function atUcp(m: Loaded, accessToken: string) {
	return m.authn.verifyAgentRequest(
		new Request(`${UCP_REST}/checkout-sessions`, {
			method: "POST",
			headers: { Authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
			body: "{}",
		}),
		{ expectedResource: UCP_REST },
	);
}

describe("UCP identity linking: authorization server", () => {
	beforeEach(() => {
		vi.stubEnv("UCP_ENABLED", "true");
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

	it("publishes RFC 9728 metadata for the REST endpoint the business profile lists", async () => {
		const m = await load();
		const profile = await m.profile.buildBusinessProfile();
		const endpoint = profile.ucp.services["dev.ucp.shopping"]![0]!.endpoint;
		expect(endpoint).toBe(UCP_REST);
		// RFC 9728 §3.1: the well-known segment goes between host and path.
		const url = `${ORIGIN}/.well-known/oauth-protected-resource${new URL(endpoint).pathname}`;
		const res = m.ucpPrm.GET(new Request(url));
		expect(res.status).toBe(200);
		const body = (await res.json()) as Record<string, unknown>;
		expect(body.resource).toBe(endpoint);
		expect(body.authorization_servers).toEqual([ORIGIN]);
		expect(body.scopes_supported).toEqual(expect.arrayContaining(["dev.ucp.shopping.order:read"]));
		expect(body.scopes_supported).not.toContain("profile");
	});

	it("the UCP resource metadata is gone while UCP is disabled", async () => {
		vi.stubEnv("UCP_ENABLED", "false");
		const m = await load();
		const res = m.ucpPrm.GET(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/api/ucp/rest`));
		expect(res.status).toBe(404);
	});

	it("RFC 8414 metadata names the issuer and lists the UCP scope tokens", async () => {
		const m = await load();
		const res = m.asRoute.GET(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`));
		const meta = (await res.json()) as Record<string, unknown>;
		expect(meta.issuer).toBe(ORIGIN);
		expect(meta.scopes_supported).toEqual(
			expect.arrayContaining([
				"dev.ucp.shopping.order:read",
				"dev.ucp.shopping.checkout:manage",
				"dev.ucp.shopping.cart:manage",
			]),
		);
		expect((meta.token_endpoint_auth_methods_supported as string[]).length).toBeGreaterThan(0);
		expect(meta.code_challenge_methods_supported).toEqual(["S256"]);
		expect(meta.authorization_response_iss_parameter_supported).toBe(true);
		// Every gated scope of the profile is in the accepted vocabulary.
		const profile = await m.profile.buildBusinessProfile();
		const gated = Object.keys(
			(profile.ucp.capabilities["dev.ucp.common.identity_linking"]![0]!.config as { scopes: object }).scopes,
		);
		for (const scope of gated) expect(meta.scopes_supported).toContain(scope);
	});

	it("a UCP-scoped authorization without a resource yields a token for the UCP endpoint", async () => {
		const m = await load();
		const pair = await link(m, "dev.ucp.shopping.order:read");
		expect(pair.scope).toBe("dev.ucp.shopping.order:read");
		expect(decodeJwt(pair.access_token).aud).toBe(UCP_REST);
		expect(decodeJwt(pair.refresh_token).aud).toBe(UCP_REST);
		expect((await atUcp(m, pair.access_token)).ok).toBe(true);

		// The audience survives a refresh.
		const refreshed = (await (await refresh(m, pair.refresh_token)).json()) as Pair;
		expect(decodeJwt(refreshed.access_token).aud).toBe(UCP_REST);
	});

	it("a legacy-scope token (no aud) is not accepted at the UCP endpoint", async () => {
		const m = await load();
		const pair = await link(m, "profile orders");
		expect(decodeJwt(pair.access_token).aud).toBeUndefined();
		expect(await atUcp(m, pair.access_token)).toMatchObject({
			ok: false,
			status: 401,
			code: "invalid_token",
		});
	});

	it("revoking a refresh token invalidates the grant's access tokens and rotated refresh tokens", async () => {
		const m = await load();
		const first = await link(m, "dev.ucp.shopping.order:read");
		const second = (await (await refresh(m, first.refresh_token)).json()) as Pair;
		expect(decodeJwt(second.access_token).gid).toBe(decodeJwt(first.access_token).gid);
		expect((await atUcp(m, second.access_token)).ok).toBe(true);

		// Revoke the first (already rotated) refresh token: the whole grant goes.
		expect((await revoke(m, first.refresh_token)).status).toBe(200);
		expect(await atUcp(m, first.access_token)).toMatchObject({ ok: false, code: "invalid_token" });
		expect(await atUcp(m, second.access_token)).toMatchObject({ ok: false, code: "invalid_token" });
		const again = await refresh(m, second.refresh_token);
		expect(again.status).toBe(400);
		expect(await again.json()).toMatchObject({ error: "invalid_grant" });

		const info = await m.userinfo.GET(
			new Request(`${ORIGIN}/oauth/userinfo`, {
				headers: { Authorization: `Bearer ${second.access_token}` },
			}),
		);
		expect(info.status).toBe(401);
	});

	it("revoking an access token ends its grant as well (RFC 7009 §2.1 MAY)", async () => {
		const m = await load();
		const pair = await link(m, "dev.ucp.shopping.order:read");
		expect((await revoke(m, pair.access_token)).status).toBe(200);
		expect(await atUcp(m, pair.access_token)).toMatchObject({ ok: false, code: "invalid_token" });
		expect((await refresh(m, pair.refresh_token)).status).toBe(400);
	});

	it("another grant of the same user is unaffected by a revocation", async () => {
		const m = await load();
		const kept = await link(m, "dev.ucp.shopping.order:read");
		const dropped = await link(m, "dev.ucp.shopping.order:read");
		await revoke(m, dropped.refresh_token);
		expect((await atUcp(m, kept.access_token)).ok).toBe(true);
	});
});
