/**
 * SEC-13 (code review 2026-12-13): OAuth token/revoke endpoint gaps.
 *
 *  1. A single-use refresh token must be redeemable exactly once, even when
 *     two requests race (the old code read "revoked?" and only marked the
 *     token used after the Saleor network round-trip).
 *  2. A transient Saleor failure during refresh must not burn the token; a
 *     definite rejection must.
 *  3. `/oauth/revoke` must be rate limited (it is a client_secret oracle) and
 *     must drop the server-side Saleor refresh-token binding.
 *  4. Token responses carry `Cache-Control: no-store` + `Pragma: no-cache`.
 *  5. Per-client allowed scopes are configurable (`OAUTH_CLIENT_SCOPES`) and
 *     enforced again at refresh time.
 */

import { createHash } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type RefreshOutcome = { ok: true; token: string } | { ok: false; transient: boolean };

const saleorRefreshMock = vi.hoisted(() => ({
	impl: (async () => ({ ok: true, token: "fresh-saleor-at" })) as (rt: string) => Promise<RefreshOutcome>,
}));

vi.mock("@/lib/oauth/saleor-auth", () => ({
	saleorTokenRefresh: (rt: string) => saleorRefreshMock.impl(rt),
}));

const CLIENT_ID = "chatgpt";
const CLIENT_SECRET = "client-secret-value";
const CLIENT_HASH = createHash("sha256").update(CLIENT_SECRET).digest("hex");

async function loadAll() {
	vi.resetModules();
	const store = await import("@/lib/store");
	store._resetStore();
	const tokens = await import("@/lib/oauth/tokens");
	const tokenRoute = await import("@/app/oauth/token/route");
	const revokeRoute = await import("@/app/oauth/revoke/route");
	const config = await import("@/lib/oauth/config");
	return { tokens, tokenRoute, revokeRoute, config };
}

function form(url: string, fields: Record<string, string>, ip = "203.0.113.7"): Request {
	return new Request(url, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip },
		body: new URLSearchParams(fields).toString(),
	});
}

function refreshRequest(refreshToken: string, ip?: string): Request {
	return form(
		"https://store.example/oauth/token",
		{
			grant_type: "refresh_token",
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
			refresh_token: refreshToken,
		},
		ip,
	);
}

async function issuePair(
	tokens: Awaited<ReturnType<typeof loadAll>>["tokens"],
	scope = "profile checkout orders",
) {
	return tokens.createTokenPair({
		userId: "VXNlcjox",
		email: "alice@example.com",
		scope,
		clientId: CLIENT_ID,
		saleorToken: "saleor-at",
		saleorRefreshToken: "saleor-rt",
	});
}

describe("SEC-13: OAuth refresh rotation, revoke, cache headers, client scopes", () => {
	beforeEach(() => {
		vi.stubEnv("OAUTH_JWT_SECRET", "test-secret-must-be-at-least-32-chars-long-yes");
		vi.stubEnv("OAUTH_CLIENTS", `${CLIENT_ID}:${CLIENT_HASH}:https://chat.example/cb`);
		vi.stubEnv("OAUTH_CLIENT_SCOPES", "");
		vi.stubEnv("OAUTH_CLIENT_AGENT_MAPPING", "");
		vi.stubEnv("AGENT_REGISTRY_JSON", "");
		vi.stubEnv("PAYLOAD_API_URL", "");
		saleorRefreshMock.impl = async () => ({ ok: true, token: "fresh-saleor-at" });
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});

	it("two concurrent refreshes with the same token → exactly one succeeds", async () => {
		const { tokens, tokenRoute } = await loadAll();
		const pair = await issuePair(tokens);

		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		saleorRefreshMock.impl = async () => {
			await gate;
			return { ok: true, token: "fresh-saleor-at" };
		};

		const a = tokenRoute.POST(refreshRequest(pair.refresh_token));
		const b = tokenRoute.POST(refreshRequest(pair.refresh_token));
		// Let both requests reach the Saleor round-trip before it resolves.
		await new Promise((r) => setTimeout(r, 20));
		release();
		const statuses = (await Promise.all([a, b])).map((r) => r.status).sort();
		expect(statuses).toEqual([200, 400]);
	});

	it("transient Saleor failure → 503 and the refresh token is NOT burned", async () => {
		const { tokens, tokenRoute } = await loadAll();
		const pair = await issuePair(tokens);

		saleorRefreshMock.impl = async () => ({ ok: false, transient: true });
		const first = await tokenRoute.POST(refreshRequest(pair.refresh_token));
		expect(first.status).toBe(503);
		expect(((await first.json()) as { error: string }).error).toBe("temporarily_unavailable");

		saleorRefreshMock.impl = async () => ({ ok: true, token: "fresh-saleor-at" });
		const retry = await tokenRoute.POST(refreshRequest(pair.refresh_token));
		expect(retry.status).toBe(200);
	});

	it("definite Saleor rejection → 400 and the refresh token is burned", async () => {
		const { tokens, tokenRoute } = await loadAll();
		const pair = await issuePair(tokens);

		saleorRefreshMock.impl = async () => ({ ok: false, transient: false });
		const first = await tokenRoute.POST(refreshRequest(pair.refresh_token));
		expect(first.status).toBe(400);

		saleorRefreshMock.impl = async () => ({ ok: true, token: "fresh-saleor-at" });
		const retry = await tokenRoute.POST(refreshRequest(pair.refresh_token));
		expect(retry.status).toBe(400);
	});

	it("token responses (success and error) carry Cache-Control: no-store + Pragma: no-cache", async () => {
		const { tokens, tokenRoute } = await loadAll();
		const pair = await issuePair(tokens);

		const ok = await tokenRoute.POST(refreshRequest(pair.refresh_token));
		expect(ok.status).toBe(200);
		expect(ok.headers.get("cache-control")).toBe("no-store");
		expect(ok.headers.get("pragma")).toBe("no-cache");

		const bad = await tokenRoute.POST(refreshRequest("not-a-jwt"));
		expect(bad.status).toBe(400);
		expect(bad.headers.get("cache-control")).toBe("no-store");
		expect(bad.headers.get("pragma")).toBe("no-cache");
	});

	it("revoke drops the server-side Saleor refresh-token binding", async () => {
		const { tokens, revokeRoute } = await loadAll();
		const pair = await issuePair(tokens);
		const jti = tokens.verifyJwt(pair.refresh_token)!.jti;
		expect(await tokens.getSaleorRefreshToken(jti)).toBe("saleor-rt");

		const res = await revokeRoute.POST(
			form("https://store.example/oauth/revoke", {
				token: pair.refresh_token,
				client_id: CLIENT_ID,
				client_secret: CLIENT_SECRET,
			}),
		);
		expect(res.status).toBe(200);
		expect(await tokens.isRefreshTokenRevoked(jti)).toBe(true);
		expect(await tokens.getSaleorRefreshToken(jti)).toBeNull();
	});

	it("revoke is rate limited per IP (no unlimited client_secret oracle)", async () => {
		const { revokeRoute } = await loadAll();
		const statuses: number[] = [];
		for (let i = 0; i < 40; i++) {
			const res = await revokeRoute.POST(
				form(
					"https://store.example/oauth/revoke",
					{ token: "x", client_id: CLIENT_ID, client_secret: `guess-${i}` },
					"198.51.100.9",
				),
			);
			statuses.push(res.status);
		}
		expect(statuses.slice(0, 5).every((s) => s === 401)).toBe(true);
		expect(statuses).toContain(429);
		const limited = statuses.indexOf(429);
		expect(statuses.slice(limited).every((s) => s === 429)).toBe(true);
	});

	it("OAUTH_CLIENT_SCOPES restricts a client's allowed scopes; unlisted clients keep all", async () => {
		vi.stubEnv(
			"OAUTH_CLIENTS",
			`${CLIENT_ID}:${CLIENT_HASH}:https://chat.example/cb,other:${CLIENT_HASH}:https://other.example/cb`,
		);
		vi.stubEnv("OAUTH_CLIENT_SCOPES", JSON.stringify({ [CLIENT_ID]: ["profile", "checkout", "bogus"] }));
		const { config } = await loadAll();
		expect(config.getClient(CLIENT_ID)!.allowed_scopes).toEqual(["profile", "checkout"]);
		expect(config.getClient("other")!.allowed_scopes).toEqual([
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

	it("malformed OAUTH_CLIENT_SCOPES fails closed (no scopes for anyone)", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.stubEnv("OAUTH_CLIENT_SCOPES", "{not json");
		const { config } = await loadAll();
		expect(config.getClient(CLIENT_ID)!.allowed_scopes).toEqual([]);
	});

	it("refresh narrows the token scope to the client's current allowed scopes", async () => {
		vi.stubEnv("OAUTH_CLIENT_SCOPES", JSON.stringify({ [CLIENT_ID]: ["profile"] }));
		const { tokens, tokenRoute } = await loadAll();
		const pair = await issuePair(tokens, "profile checkout orders");

		const res = await tokenRoute.POST(refreshRequest(pair.refresh_token));
		expect(res.status).toBe(200);
		const body = (await res.json()) as { scope: string; access_token: string };
		expect(body.scope).toBe("profile");
		expect(tokens.verifyJwt(body.access_token)!.scope).toBe("profile");
	});
});

describe("SEC-13: saleorTokenRefresh outcome classification", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	async function realRefresh() {
		vi.stubEnv("NEXT_PUBLIC_SALEOR_API_URL", "https://saleor.example/graphql/");
		vi.resetModules();
		const actual = await vi.importActual<typeof import("@/lib/oauth/saleor-auth")>("@/lib/oauth/saleor-auth");
		return actual.saleorTokenRefresh;
	}

	it("an HTTP 403 in front of Saleor (WAF, proxy) does not burn the refresh token", async () => {
		const refresh = await realRefresh();
		vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("blocked", { status: 403 }));
		expect(await refresh("rt")).toEqual({ ok: false, transient: true });
	});

	it("Saleor rejecting the token is definite", async () => {
		const refresh = await realRefresh();
		vi.spyOn(globalThis, "fetch").mockResolvedValue(
			Response.json({ data: { tokenRefresh: { token: null, errors: [{ message: "Invalid token" }] } } }),
		);
		expect(await refresh("rt")).toEqual({ ok: false, transient: false });
	});
});
