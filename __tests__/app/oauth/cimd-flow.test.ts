/**
 * MCP step 6 remainder: the OAuth flow for a client identified by a Client ID
 * Metadata Document — consent → code → token (public client, PKCE, no secret)
 * → refresh → revoke — next to an unchanged registered client.
 */
import { createHash, randomBytes } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/oauth/saleor-auth", () => ({
	saleorLogin: async () => ({
		ok: true,
		data: {
			accessToken: "saleor-at",
			refreshToken: "saleor-rt",
			user: { id: "VXNlcjox", email: "alice@example.com", firstName: "", lastName: "" },
		},
	}),
	saleorTokenRefresh: async () => ({ ok: true, token: "fresh-saleor-at" }),
}));

const docMock = vi.hoisted(() => ({ body: null as unknown, fetches: 0 }));

vi.mock("@/lib/commerce/identity/outbound-fetch", async (importOriginal) => {
	const original = await importOriginal<typeof import("@/lib/commerce/identity/outbound-fetch")>();
	return {
		...original,
		safeFetch: async () => {
			docMock.fetches += 1;
			return new Response(JSON.stringify(docMock.body), {
				status: 200,
				headers: { "content-type": "application/json", "cache-control": "max-age=300" },
			});
		},
	};
});

const ORIGIN = "https://store.example";
const CIMD_ID = "https://agent.example/oauth/client.json";
const CIMD_REDIRECT = "https://agent.example/callback";
const LOOPBACK_REGISTERED = "http://127.0.0.1:33418/";
const STATIC_ID = "claude";
const STATIC_SECRET = "client-secret-value";
const STATIC_HASH = createHash("sha256").update(STATIC_SECRET).digest("hex");
const STATIC_REDIRECT = "https://host.example/cb";

function metadata(overrides: Record<string, unknown> = {}) {
	return {
		client_id: CIMD_ID,
		client_name: "Agent Example",
		redirect_uris: [CIMD_REDIRECT, LOOPBACK_REGISTERED],
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
		token_endpoint_auth_method: "none",
		...overrides,
	};
}

async function load() {
	vi.resetModules();
	const store = await import("@/lib/store");
	store._resetStore();
	return {
		consent: await import("@/app/oauth/consent/route"),
		token: await import("@/app/oauth/token/route"),
		revoke: await import("@/app/oauth/revoke/route"),
	};
}
type Routes = Awaited<ReturnType<typeof load>>;

function form(path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Request {
	return new Request(`${ORIGIN}${path}`, {
		method: "POST",
		headers: {
			"content-type": "application/x-www-form-urlencoded",
			"cf-connecting-ip": "203.0.113.9",
			...headers,
		},
		body: new URLSearchParams(fields).toString(),
	});
}

function pkce() {
	const verifier = randomBytes(32).toString("base64url");
	return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

async function consentFor(
	routes: Routes,
	clientId: string,
	redirectUri: string,
	challenge: string,
	scope = "profile checkout",
) {
	return routes.consent.POST(
		form("/oauth/consent", {
			client_id: clientId,
			redirect_uri: redirectUri,
			scope,
			state: "st-1",
			code_challenge: challenge,
			code_challenge_method: "S256",
			email: "alice@example.com",
			password: "pw",
		}),
	);
}

async function codeFor(routes: Routes, redirectUri = CIMD_REDIRECT) {
	const { verifier, challenge } = pkce();
	const res = await consentFor(routes, CIMD_ID, redirectUri, challenge);
	expect(res.status).toBe(307);
	const location = new URL(res.headers.get("location") ?? "");
	return { location, code: location.searchParams.get("code") ?? "", verifier };
}

describe("OAuth with a Client ID Metadata Document client", () => {
	beforeEach(() => {
		docMock.body = metadata();
		docMock.fetches = 0;
		vi.stubEnv("OAUTH_JWT_SECRET", "test-secret-must-be-at-least-32-chars-long-yes");
		vi.stubEnv("OAUTH_CLIENTS", `${STATIC_ID}:${STATIC_HASH}:${STATIC_REDIRECT}`);
		vi.stubEnv("OAUTH_CLIENT_SCOPES", "");
		vi.stubEnv("OAUTH_CLIENT_AGENT_MAPPING", "");
		vi.stubEnv("OAUTH_CIMD_ENABLED", "");
		vi.stubEnv("OAUTH_CIMD_ALLOWED_HOSTS", "");
		vi.stubEnv("OAUTH_CIMD_DEFAULT_SCOPES", "");
		vi.stubEnv("AGENT_REGISTRY_JSON", "");
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", ORIGIN);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.useRealTimers();
	});

	it("consent → code → tokens → refresh → revoke, without a client secret", async () => {
		const routes = await load();
		const { location, code, verifier } = await codeFor(routes);
		expect(`${location.origin}${location.pathname}`).toBe(CIMD_REDIRECT);
		expect(location.searchParams.get("state")).toBe("st-1");
		expect(location.searchParams.get("iss")).toBe(ORIGIN);

		const tokenRes = await routes.token.POST(
			form("/oauth/token", {
				grant_type: "authorization_code",
				client_id: CIMD_ID,
				code,
				redirect_uri: CIMD_REDIRECT,
				code_verifier: verifier,
			}),
		);
		expect(tokenRes.status).toBe(200);
		const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string; scope: string };
		expect(tokens.scope).toBe("profile checkout");
		expect(tokens.refresh_token).toBeTruthy();
		// Consent and token request share one cached document fetch.
		expect(docMock.fetches).toBe(1);

		const refreshRes = await routes.token.POST(
			form("/oauth/token", {
				grant_type: "refresh_token",
				client_id: CIMD_ID,
				refresh_token: tokens.refresh_token,
			}),
		);
		expect(refreshRes.status).toBe(200);
		const refreshed = (await refreshRes.json()) as { refresh_token: string };

		const revokeRes = await routes.revoke.POST(
			form("/oauth/revoke", { client_id: CIMD_ID, token: refreshed.refresh_token }),
		);
		expect(revokeRes.status).toBe(200);
		const afterRevoke = await routes.token.POST(
			form("/oauth/token", {
				grant_type: "refresh_token",
				client_id: CIMD_ID,
				refresh_token: refreshed.refresh_token,
			}),
		);
		expect(afterRevoke.status).toBe(400);
	});

	it("a public client that sends a secret, or the wrong PKCE verifier, gets nothing", async () => {
		const routes = await load();
		const { code, verifier } = await codeFor(routes);
		const base = { grant_type: "authorization_code", client_id: CIMD_ID, code, redirect_uri: CIMD_REDIRECT };

		const withSecret = await routes.token.POST(
			form("/oauth/token", { ...base, client_secret: "x", code_verifier: verifier }),
		);
		expect(withSecret.status).toBe(401);
		expect(await withSecret.json()).toMatchObject({ error: "invalid_client" });

		const withBasic = await routes.token.POST(
			form("/oauth/token", { ...base, code_verifier: verifier }, { authorization: "Basic eDp5" }),
		);
		expect(withBasic.status).toBe(401);

		const wrongVerifier = await routes.token.POST(
			form("/oauth/token", { ...base, code_verifier: pkce().verifier }),
		);
		expect(wrongVerifier.status).toBe(400);
		expect(await wrongVerifier.json()).toMatchObject({ error: "invalid_grant" });
	});

	it("redirects only to registered URIs; loopback ones with any port", async () => {
		const routes = await load();
		const loopback = await codeFor(routes, "http://127.0.0.1:51234/");
		expect(loopback.location.port).toBe("51234");

		const { challenge } = pkce();
		for (const bad of [
			"https://evil.example/callback",
			"http://127.0.0.1:51234/other",
			`${CIMD_REDIRECT}?x=1`,
		]) {
			const res = await consentFor(routes, CIMD_ID, bad, challenge);
			expect(res.status, bad).toBe(400);
			expect(res.headers.get("location")).toBeNull();
		}
	});

	it("a client without the refresh_token grant gets no refresh token and cannot refresh", async () => {
		docMock.body = metadata({ grant_types: ["authorization_code"] });
		const routes = await load();
		const { code, verifier } = await codeFor(routes);
		const res = await routes.token.POST(
			form("/oauth/token", {
				grant_type: "authorization_code",
				client_id: CIMD_ID,
				code,
				redirect_uri: CIMD_REDIRECT,
				code_verifier: verifier,
			}),
		);
		const body = (await res.json()) as Record<string, unknown>;
		expect(res.status).toBe(200);
		expect(body.refresh_token).toBeUndefined();

		const refresh = await routes.token.POST(
			form("/oauth/token", { grant_type: "refresh_token", client_id: CIMD_ID, refresh_token: "whatever" }),
		);
		expect(await refresh.json()).toMatchObject({ error: "unauthorized_client" });
	});

	it("an invalid document or OAUTH_CIMD_ENABLED=false refuses the client without redirecting", async () => {
		docMock.body = metadata({ client_id: "https://agent.example/other.json" });
		let routes = await load();
		const { challenge } = pkce();
		const res = await consentFor(routes, CIMD_ID, CIMD_REDIRECT, challenge);
		expect(res.status).toBe(400);
		expect(res.headers.get("location")).toBeNull();

		docMock.body = metadata();
		vi.stubEnv("OAUTH_CIMD_ENABLED", "false");
		routes = await load();
		const off = await routes.token.POST(
			form("/oauth/token", {
				grant_type: "authorization_code",
				client_id: CIMD_ID,
				code: "c",
				redirect_uri: CIMD_REDIRECT,
				code_verifier: "v",
			}),
		);
		expect(off.status).toBe(401);
		expect(docMock.fetches).toBe(1);
	});

	it("grants metadata-document clients the CIMD default scopes unless the operator says otherwise", async () => {
		const grant = async (requested: string) => {
			const routes = await load();
			const { verifier, challenge } = pkce();
			const consent = await consentFor(routes, CIMD_ID, CIMD_REDIRECT, challenge, requested);
			if (consent.status !== 307) return `consent ${consent.status}`;
			const code = new URL(consent.headers.get("location") ?? "").searchParams.get("code") ?? "";
			const res = await routes.token.POST(
				form("/oauth/token", {
					grant_type: "authorization_code",
					client_id: CIMD_ID,
					code,
					redirect_uri: CIMD_REDIRECT,
					code_verifier: verifier,
				}),
			);
			return ((await res.json()) as { scope: string }).scope;
		};

		// Default: no write access to the customer's address book.
		expect(await grant("profile checkout orders addresses")).toBe("profile checkout orders");
		expect(await grant("addresses")).toBe("consent 400");

		vi.stubEnv("OAUTH_CIMD_DEFAULT_SCOPES", "profile");
		expect(await grant("profile checkout")).toBe("profile");

		vi.stubEnv("OAUTH_CIMD_DEFAULT_SCOPES", "nonsense");
		expect(await grant("profile")).toBe("consent 400");

		vi.stubEnv("OAUTH_CLIENT_SCOPES", JSON.stringify({ [CIMD_ID]: ["profile", "addresses"] }));
		expect(await grant("profile checkout addresses")).toBe("profile addresses");
	});

	it("does not throttle a metadata-document client as one client across all of its users", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-14T10:00:00Z"));
		const routes = await load();
		const attempt = (clientId: string, ip: number, extra: Record<string, string> = {}) =>
			routes.token.POST(
				form(
					"/oauth/token",
					{
						grant_type: "authorization_code",
						client_id: clientId,
						code: "c",
						redirect_uri: CIMD_REDIRECT,
						code_verifier: "v",
						...extra,
					},
					{ "cf-connecting-ip": `198.51.${Math.floor(ip / 250)}.${ip % 250}` },
				),
			);

		const publicStatuses = new Set<number>();
		for (let i = 0; i < 130; i++) publicStatuses.add((await attempt(CIMD_ID, i)).status);
		expect([...publicStatuses]).toEqual([400]);

		// A registered client keeps its per-client budget against secret guessing.
		const staticStatuses: number[] = [];
		for (let i = 0; i < 121; i++) {
			staticStatuses.push((await attempt(STATIC_ID, 1000 + i, { client_secret: "wrong" })).status);
		}
		expect(staticStatuses.slice(0, 120).every((s) => s === 401)).toBe(true);
		expect(staticStatuses[120]).toBe(429);
	});

	it("registered clients still authenticate with their secret", async () => {
		const routes = await load();
		const noSecret = await routes.token.POST(
			form("/oauth/token", {
				grant_type: "authorization_code",
				client_id: STATIC_ID,
				code: "c",
				redirect_uri: STATIC_REDIRECT,
				code_verifier: "v",
			}),
		);
		expect(noSecret.status).toBe(401);
		expect(await noSecret.json()).toMatchObject({ error: "invalid_client" });

		const { verifier, challenge } = pkce();
		const consent = await consentFor(routes, STATIC_ID, STATIC_REDIRECT, challenge);
		const code = new URL(consent.headers.get("location") ?? "").searchParams.get("code") ?? "";
		const ok = await routes.token.POST(
			form("/oauth/token", {
				grant_type: "authorization_code",
				client_id: STATIC_ID,
				client_secret: STATIC_SECRET,
				code,
				redirect_uri: STATIC_REDIRECT,
				code_verifier: verifier,
			}),
		);
		expect(ok.status).toBe(200);
		expect(docMock.fetches).toBe(0);
	});
});
