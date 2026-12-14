/**
 * MCP step 6 remainder: OAuth Client ID Metadata Documents
 * (draft-ietf-oauth-client-id-metadata-document; MCP authorization 2026-07-28).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => ({
	calls: [] as Array<{ url: string; options: Record<string, unknown> }>,
	impl: null as null | ((url: string) => Promise<Response>),
}));

vi.mock("@/lib/commerce/identity/outbound-fetch", async (importOriginal) => {
	const original = await importOriginal<typeof import("@/lib/commerce/identity/outbound-fetch")>();
	return {
		...original,
		safeFetch: async (url: string, options: Record<string, unknown> = {}) => {
			fetchMock.calls.push({ url, options });
			const guard = (await import("@/lib/commerce/identity/url-guard")).validateOutboundUrl(url);
			if (!guard.ok) throw new original.OutboundUrlBlockedError(guard.reason);
			if (!fetchMock.impl) throw new Error("no fetch impl");
			return fetchMock.impl(url);
		},
	};
});

const CLIENT_ID = "https://app.example.com/oauth/client.json";

function doc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		client_id: CLIENT_ID,
		client_name: "Example Agent",
		redirect_uris: ["https://app.example.com/callback", "http://127.0.0.1:33418/"],
		grant_types: ["authorization_code", "refresh_token"],
		response_types: ["code"],
		token_endpoint_auth_method: "none",
		...overrides,
	};
}

function json(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
	return new Response(JSON.stringify(body), {
		status: init.status ?? 200,
		headers: { "content-type": "application/json", ...(init.headers ?? {}) },
	});
}

const PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
]);

async function load() {
	vi.resetModules();
	const store = await import("@/lib/store");
	store._resetStore();
	return import("@/lib/oauth/cimd");
}

beforeEach(() => {
	fetchMock.calls = [];
	fetchMock.impl = null;
	vi.stubEnv("OAUTH_CIMD_ENABLED", "");
	vi.stubEnv("OAUTH_CIMD_ALLOWED_HOSTS", "");
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

describe("client_id URL", () => {
	it("accepts an https URL with a path, as real MCP hosts publish them", async () => {
		const { validateCimdClientIdUrl } = await load();
		for (const ok of [
			CLIENT_ID,
			"https://vscode.dev/oauth/client-metadata.json",
			"https://claude.ai/oauth/mcp-oauth-client-metadata",
		]) {
			expect(validateCimdClientIdUrl(ok)).toMatchObject({ ok: true });
		}
	});

	it("refuses everything the draft forbids, and what this server does not fetch", async () => {
		const { validateCimdClientIdUrl } = await load();
		for (const bad of [
			"http://app.example.com/client.json",
			"https://app.example.com",
			"https://app.example.com/",
			"https://app.example.com/client.json#x",
			"https://user:pw@app.example.com/client.json",
			"https://app.example.com/a/../client.json",
			"https://app.example.com/./client.json",
			"https://app.example.com/a/%2e%2e/client.json",
			"https://app.example.com/client.json?v=1",
			"https://APP.example.com/client.json",
			"https://app.example.com:8443/client.json",
			"https://127.0.0.1/client.json",
			"https://10.1.2.3/client.json",
			"https://[::1]/client.json",
			"https://localhost/client.json",
			"https://metadata.google.internal/client.json",
			"https://app.example.com./client.json",
			`https://app.example.com/${"a".repeat(2100)}`,
		]) {
			expect(validateCimdClientIdUrl(bad), bad).toMatchObject({ ok: false });
		}
	});

	it("refuses shared-content hosts, where the path and not the host names the publisher", async () => {
		const { validateCimdClientIdUrl } = await load();
		for (const shared of [
			"https://raw.githubusercontent.com/evil/repo/main/client.json",
			"https://gist.githubusercontent.com/evil/abc/raw/client.json",
			"https://cdn.jsdelivr.net/gh/evil/repo/client.json",
			"https://unpkg.com/evil-pkg/client.json",
			"https://storage.googleapis.com/bucket/client.json",
			"https://s3.amazonaws.com/bucket/client.json",
			"https://s3.eu-central-1.amazonaws.com/bucket/client.json",
		]) {
			expect(validateCimdClientIdUrl(shared), shared).toMatchObject({ ok: false });
		}
		// A host of its own (one bucket per host) still names its owner.
		expect(validateCimdClientIdUrl("https://agent-bucket.s3.amazonaws.com/client.json")).toMatchObject({
			ok: true,
		});
	});

	it("refuses a client_id on this store's own origin (draft §10.1)", async () => {
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example.cz");
		const { validateCimdClientIdUrl } = await load();
		expect(validateCimdClientIdUrl("https://shop.example.cz/mcp/shop")).toMatchObject({ ok: false });
		expect(validateCimdClientIdUrl(CLIENT_ID)).toMatchObject({ ok: true });
	});

	it("honours the operator allowlist", async () => {
		const { validateCimdClientIdUrl } = await load();
		expect(validateCimdClientIdUrl(CLIENT_ID, ["example.com"])).toMatchObject({ ok: true });
		expect(validateCimdClientIdUrl(CLIENT_ID, ["other.org"])).toMatchObject({
			ok: false,
			reason: "client_id host is not in OAUTH_CIMD_ALLOWED_HOSTS",
		});
	});
});

describe("metadata document", () => {
	it("reads a valid document; defaults and unsupported grants are handled", async () => {
		const { parseCimdDocument } = await load();
		const minimal = parseCimdDocument(CLIENT_ID, {
			client_id: CLIENT_ID,
			client_name: "Minimal",
			redirect_uris: ["https://app.example.com/cb"],
		});
		expect(minimal).toMatchObject({
			ok: true,
			client: { grant_types: ["authorization_code"], host: "app.example.com", name: "Minimal" },
			logoUri: null,
		});

		const extra = parseCimdDocument(
			CLIENT_ID,
			doc({
				grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
			}),
		);
		expect(extra).toMatchObject({
			ok: true,
			client: { grant_types: ["authorization_code", "refresh_token"] },
		});
	});

	it("refuses documents that do not identify the client or are confidential", async () => {
		const { parseCimdDocument } = await load();
		const cases: Array<[string, unknown]> = [
			["not an object", ["x"]],
			["client_id mismatch", doc({ client_id: "https://app.example.com/other.json" })],
			["client_id case differs", doc({ client_id: CLIENT_ID.toUpperCase() })],
			["client secret", doc({ client_secret: "s" })],
			["secret expiry", doc({ client_secret_expires_at: 0 })],
			["basic auth", doc({ token_endpoint_auth_method: "client_secret_basic" })],
			["private_key_jwt", doc({ token_endpoint_auth_method: "private_key_jwt", jwks_uri: "https://x/jwks" })],
			["no name", doc({ client_name: undefined })],
			["blank name", doc({ client_name: "‮​  " })],
			["no redirect", doc({ redirect_uris: [] })],
			["no code grant", doc({ grant_types: ["refresh_token"] })],
			["no code response", doc({ response_types: ["token"] })],
		];
		for (const [label, body] of cases) {
			expect(parseCimdDocument(CLIENT_ID, body), label).toMatchObject({ ok: false });
		}
	});

	it("accepts https, loopback and reverse-domain redirect URIs only", async () => {
		const { isAcceptableRedirectUri } = await load();
		for (const ok of [
			"https://claude.ai/api/mcp/auth_callback",
			"http://127.0.0.1:33418/",
			"http://localhost:6274/oauth/callback",
			"http://[::1]:8080/cb",
			"com.example.app:/oauth2redirect",
		]) {
			expect(isAcceptableRedirectUri(ok), ok).toBe(true);
		}
		for (const bad of [
			"http://evil.example/cb",
			"https://app.example.com/cb#frag",
			"https://u:p@app.example.com/cb",
			"javascript:alert(1)",
			"data:text/html,hi",
			"file:///etc/passwd",
			"myapp:/cb",
			"/relative",
			"",
		]) {
			expect(isAcceptableRedirectUri(bad), bad).toBe(false);
		}
	});

	it("strips bidi, control and zero-width characters from the name and caps it", async () => {
		const { sanitizeDisplayText, MAX_CLIENT_NAME_LENGTH } = await load();
		expect(sanitizeDisplayText("Good‮liaM​\n\tApp\u0000", 80)).toBe("GoodliaM App");
		const long = sanitizeDisplayText("x".repeat(500), MAX_CLIENT_NAME_LENGTH);
		expect(Array.from(long)).toHaveLength(MAX_CLIENT_NAME_LENGTH);
		expect(long.endsWith("…")).toBe(true);
	});

	it("drops symbols that could pose as trust marks and piles of combining marks, keeps real names", async () => {
		const { sanitizeDisplayText } = await load();
		expect(sanitizeDisplayText("✅ Verified ✓ App 🔒 ✔️ 1⃣", 80)).toBe("Verified App 1");
		expect(sanitizeDisplayText("Žluťoučký kůň", 80)).toBe("Žluťoučký kůň");
		expect(sanitizeDisplayText("हिन्दी ऐप", 80)).toBe("हिन्दी ऐप");
		const zalgo = sanitizeDisplayText("Z\u0351\u0352\u0353\u0354\u0355a", 80);
		expect(Array.from(zalgo)).toHaveLength(4);
	});

	it("derives the cache time from Cache-Control within bounds", async () => {
		const m = await load();
		expect(m.cimdCacheSeconds(null)).toBe(m.CIMD_CACHE_DEFAULT_SECONDS);
		expect(m.cimdCacheSeconds("max-age=5")).toBe(m.CIMD_CACHE_MIN_SECONDS);
		expect(m.cimdCacheSeconds("public, max-age=600")).toBe(600);
		expect(m.cimdCacheSeconds("max-age=99999999")).toBe(m.CIMD_CACHE_MAX_SECONDS);
		// Draft §6.2 lets the server fetch less often than the headers ask: even
		// no-store documents are kept for the minimum window.
		expect(m.cimdCacheSeconds("no-store")).toBe(m.CIMD_CACHE_MIN_SECONDS);
		expect(m.cimdCacheSeconds("no-cache, max-age=600")).toBe(m.CIMD_CACHE_MIN_SECONDS);
	});
});

describe("resolveCimdClient", () => {
	const ctx = { ip: "203.0.113.7" };
	const GENERIC = "metadata document could not be retrieved";

	// Fixed-window rate limits: start every test at the beginning of a minute.
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-14T10:00:00Z"));
	});
	const advance = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);
	const echoDoc = async (url: string) =>
		json(doc({ client_id: url }), { headers: { "cache-control": "max-age=600" } });

	it("fetches through safeFetch with the draft's limits, then serves from cache", async () => {
		const { resolveCimdClient, CIMD_MAX_DOCUMENT_BYTES, CIMD_FETCH_TIMEOUT_MS } = await load();
		fetchMock.impl = async () => json(doc(), { headers: { "cache-control": "max-age=600" } });

		const first = await resolveCimdClient(CLIENT_ID, ctx);
		expect(first).toMatchObject({
			ok: true,
			client: { name: "Example Agent", host: "app.example.com", logo: null },
		});
		expect(fetchMock.calls).toHaveLength(1);
		expect(fetchMock.calls[0]!.options).toMatchObject({
			headers: { accept: "application/json" },
			maxResponseBytes: CIMD_MAX_DOCUMENT_BYTES,
			timeoutMs: CIMD_FETCH_TIMEOUT_MS,
		});
		expect(CIMD_MAX_DOCUMENT_BYTES).toBe(5120);

		expect(await resolveCimdClient(CLIENT_ID, ctx)).toEqual(first);
		expect(fetchMock.calls).toHaveLength(1);
	});

	it("keeps even no-store documents for the minimum window, and never caches failures", async () => {
		const { resolveCimdClient, CIMD_CACHE_MIN_SECONDS } = await load();
		fetchMock.impl = async () => json(doc(), { headers: { "cache-control": "no-store" } });
		await resolveCimdClient(CLIENT_ID, ctx);
		await resolveCimdClient(CLIENT_ID, ctx);
		expect(fetchMock.calls).toHaveLength(1);
		advance(CIMD_CACHE_MIN_SECONDS + 1);
		await resolveCimdClient(CLIENT_ID, ctx);
		expect(fetchMock.calls).toHaveLength(2);
	});

	it("serves a cached document through outages and rate limits, and drops it once the document is invalid", async () => {
		const { resolveCimdClient, CIMD_STALE_SECONDS } = await load();
		fetchMock.impl = async () => json(doc(), { headers: { "cache-control": "max-age=60" } });
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({ ok: true });

		advance(61);
		fetchMock.impl = async () => json({}, { status: 503 });
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({
			ok: true,
			client: { name: "Example Agent" },
		});
		fetchMock.impl = async () => Promise.reject(new Error("socket hang up"));
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({ ok: true });

		advance(CIMD_STALE_SECONDS);
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({
			ok: false,
			error: "temporarily_unavailable",
		});

		fetchMock.impl = async () => json(doc(), { headers: { "cache-control": "max-age=60" } });
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({ ok: true });
		advance(61);
		fetchMock.impl = async () => json(doc({ client_id: "https://app.example.com/oauth/moved.json" }));
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({ ok: false, error: "invalid_client" });
		fetchMock.impl = async () => json({}, { status: 503 });
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({
			ok: false,
			error: "temporarily_unavailable",
		});
	});

	it("does not cache failures", async () => {
		const { resolveCimdClient } = await load();

		fetchMock.impl = async () => json(doc({ client_id: "https://other.example/x" }));
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({ ok: false, error: "invalid_client" });
		fetchMock.impl = async () => json(doc());
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({ ok: true });
	});

	it("maps fetch outcomes: only 200 JSON counts, redirects are not followed, outages are transient", async () => {
		const { resolveCimdClient } = await load();
		const raw = (body: string, type?: string) =>
			new Response(new TextEncoder().encode(body), {
				status: 200,
				headers: type ? { "content-type": type } : {},
			});
		const outcomes: Array<[() => Promise<Response>, string]> = [
			[
				async () => new Response(null, { status: 302, headers: { location: "https://evil.example/x" } }),
				"invalid_client",
			],
			[async () => json(doc(), { status: 201 }), "invalid_client"],
			[async () => json({}, { status: 404 }), "invalid_client"],
			[async () => new Response("not json", { status: 200 }), "invalid_client"],
			[async () => json({}, { status: 503 }), "temporarily_unavailable"],
			[async () => Promise.reject(new Error("response exceeds 5120 bytes")), "invalid_client"],
			[async () => Promise.reject(new Error("socket hang up")), "temporarily_unavailable"],
			[async () => raw(JSON.stringify(doc()), "text/plain"), "invalid_client"],
			[async () => raw(JSON.stringify(doc())), "invalid_client"],
		];
		for (const [impl, error] of outcomes) {
			fetchMock.impl = impl;
			// Fetch-level failures share one message: no status, DNS or type oracle.
			expect(await resolveCimdClient(CLIENT_ID, ctx)).toEqual({ ok: false, error, reason: GENERIC });
		}

		fetchMock.impl = async () => raw("not json", "application/json");
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({
			ok: false,
			reason: "metadata document is not valid JSON",
		});
		fetchMock.impl = async () => raw(JSON.stringify(doc()), "application/oauth-client+json; charset=utf-8");
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({ ok: true });
	});

	it("never fetches a URL that fails validation (SSRF)", async () => {
		const { resolveCimdClient } = await load();
		fetchMock.impl = async () => json(doc());
		for (const bad of [
			"https://127.0.0.1/c.json",
			"https://169.254.169.254/latest",
			"https://localhost/c.json",
		]) {
			expect(await resolveCimdClient(bad, ctx)).toMatchObject({ ok: false, error: "invalid_client" });
		}
		expect(fetchMock.calls).toHaveLength(0);

		// A host that resolves to a private address at connect time gets the generic answer.
		fetchMock.impl = async () =>
			Promise.reject(
				new (await import("@/lib/commerce/identity/outbound-fetch")).OutboundUrlBlockedError(
					"resolves to 10.0.0.1",
				),
			);
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toEqual({
			ok: false,
			error: "invalid_client",
			reason: GENERIC,
		});
	});

	it("rate-limits network lookups per IP", async () => {
		const { resolveCimdClient } = await load();
		fetchMock.impl = echoDoc;
		const results = [];
		for (let i = 0; i < 21; i++)
			results.push(await resolveCimdClient(`https://app.example.com/ip/${i}.json`, ctx));
		expect(results.slice(0, 20).every((r) => r.ok)).toBe(true);
		expect(results[20]).toMatchObject({ ok: false, error: "temporarily_unavailable" });
	});

	it("charges the per-host budget only for lookups the per-IP budget allowed", async () => {
		const { resolveCimdClient } = await load();
		fetchMock.impl = echoDoc;
		const id = (n: number) => `https://app.example.com/c/${n}.json`;
		let n = 0;
		const run = async (ip: string, count: number) => {
			const out = [];
			for (let i = 0; i < count; i++) out.push(await resolveCimdClient(id(n++), { ip }));
			return out;
		};
		const a = await run("198.51.100.1", 25);
		expect(a.filter((r) => r.ok)).toHaveLength(20);
		expect((await run("198.51.100.2", 20)).every((r) => r.ok)).toBe(true);
		expect((await run("198.51.100.3", 20)).every((r) => r.ok)).toBe(true);
		// 60 fetches for the host now: the host budget is spent.
		expect(await run("198.51.100.4", 1)).toEqual([
			{
				ok: false,
				error: "temporarily_unavailable",
				reason: "too many client metadata lookups, try again shortly",
			},
		]);
	});

	it("still resolves a client it has seen before when strangers spend its host's budget", async () => {
		const { resolveCimdClient, CIMD_STALE_SECONDS } = await load();
		fetchMock.impl = async (url) =>
			url === CLIENT_ID
				? json(doc(), { headers: { "cache-control": "max-age=60" } })
				: json({}, { status: 404 });
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({ ok: true });

		advance(60 + CIMD_STALE_SECONDS + 60);
		for (let ip = 1; ip <= 4; ip++) {
			for (let i = 0; i < 20; i++) {
				await resolveCimdClient(`https://app.example.com/junk/${ip}-${i}.json`, { ip: `198.51.100.${ip}` });
			}
		}
		expect(await resolveCimdClient("https://app.example.com/new.json", { ip: "198.51.100.9" })).toMatchObject(
			{
				ok: false,
				error: "temporarily_unavailable",
			},
		);
		expect(await resolveCimdClient(CLIENT_ID, { ip: "198.51.100.9" })).toMatchObject({ ok: true });
	});

	it("can be switched off, or narrowed to allowed hosts", async () => {
		let m = await load();
		vi.stubEnv("OAUTH_CIMD_ENABLED", "false");
		expect(await m.resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({ ok: false, error: "invalid_client" });
		vi.stubEnv("OAUTH_CIMD_ENABLED", "");
		vi.stubEnv("OAUTH_CIMD_ALLOWED_HOSTS", "trusted.example");
		m = await load();
		fetchMock.impl = async () => json(doc());
		expect(await m.resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({ ok: false, error: "invalid_client" });
		expect(fetchMock.calls).toHaveLength(0);
	});

	it("re-serves a raster logo as a data URI and drops SVG or mislabelled images", async () => {
		const { resolveCimdClient } = await load();
		const logo = async (
			body: Uint8Array | string,
			type: string,
			uri = "https://cdn.example.com/logo.png",
		) => {
			const m = await load();
			fetchMock.impl = async (url) =>
				url === CLIENT_ID
					? json(doc({ logo_uri: uri }))
					: new Response(typeof body === "string" ? body : (body.buffer as ArrayBuffer), {
							status: 200,
							headers: { "content-type": type },
						});
			const r = await m.resolveCimdClient(CLIENT_ID, ctx);
			return r.ok ? r.client.logo : "error";
		};
		void resolveCimdClient;
		expect(await logo(PNG, "image/png")).toMatch(/^data:image\/png;base64,/);
		expect(
			await logo('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "image/svg+xml"),
		).toBeNull();
		expect(await logo(PNG, "image/jpeg")).toBeNull();
		expect(await logo(PNG, "image/png", "https://10.0.0.1/logo.png")).toBeNull();
	});

	it("fetches a logo only from a plain https URL and within the logo host's budget", async () => {
		for (const uri of [
			"https://cdn.example.com/logo.png?u=victim",
			"https://cdn.example.com:8443/logo.png",
			"https://u:p@cdn.example.com/logo.png",
			"https://cdn.example.com./logo.png",
		]) {
			const m = await load();
			fetchMock.calls = [];
			fetchMock.impl = async (url) =>
				url === CLIENT_ID
					? json(doc({ logo_uri: uri }))
					: new Response(PNG, { headers: { "content-type": "image/png" } });
			expect(await m.resolveCimdClient(CLIENT_ID, ctx), uri).toMatchObject({
				ok: true,
				client: { logo: null },
			});
			expect(
				fetchMock.calls.map((c) => c.url),
				uri,
			).toEqual([CLIENT_ID]);
		}

		const m = await load();
		const { rateLimit } = await import("@/lib/rate-limit");
		for (let i = 0; i < 60; i++) await rateLimit("cimd:host:cdn.example.com", 60, 60);
		fetchMock.calls = [];
		fetchMock.impl = async (url) =>
			url === CLIENT_ID
				? json(doc({ logo_uri: "https://cdn.example.com/logo.png" }))
				: new Response(PNG, { headers: { "content-type": "image/png" } });
		expect(await m.resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({ ok: true, client: { logo: null } });
		expect(fetchMock.calls).toHaveLength(1);
	});
});

describe("redirect URI matching", () => {
	it("allows any port for loopback redirects of metadata-document clients only", async () => {
		vi.resetModules();
		const { validateRedirectUri } = await import("@/lib/oauth/config");
		const base = {
			client_id: CLIENT_ID,
			client_secret_hash: "",
			name: "x",
			allowed_scopes: [],
			grant_types: ["authorization_code"] as const,
			redirect_uris: ["http://127.0.0.1:33418/", "https://app.example.com/cb"],
		};
		const cimd = {
			...base,
			token_endpoint_auth_method: "none" as const,
			metadata_document: { host: "app.example.com", logo: null },
		};
		const registered = { ...base, token_endpoint_auth_method: "client_secret_post" as const };

		expect(validateRedirectUri(cimd, "http://127.0.0.1:51234/")).toBe(true);
		expect(validateRedirectUri(cimd, "http://127.0.0.1:51234/other")).toBe(false);
		expect(validateRedirectUri(cimd, "http://localhost:51234/")).toBe(false);
		expect(validateRedirectUri(cimd, "http://127.0.0.1:51234/#x")).toBe(false);
		expect(validateRedirectUri(cimd, "https://app.example.com:8443/cb")).toBe(false);
		expect(validateRedirectUri(cimd, "https://app.example.com/cb")).toBe(true);

		expect(validateRedirectUri(registered, "http://127.0.0.1:51234/")).toBe(false);
		expect(validateRedirectUri(registered, "http://127.0.0.1:33418/")).toBe(true);
	});
});

describe("consent display", () => {
	it("names where the approval goes, as a host or as an app on this device", async () => {
		vi.resetModules();
		const { describeRedirect } = await import("@/lib/oauth/consent-display");
		expect(describeRedirect("https://claude.ai/api/mcp/auth_callback", "claude.ai")).toEqual({
			kind: "web",
			target: "claude.ai",
			sameSiteAsClient: true,
		});
		// Exact host only: without a public-suffix list, a parent domain proves nothing.
		expect(describeRedirect("https://auth.vscode.dev/cb", "vscode.dev").sameSiteAsClient).toBe(false);
		expect(describeRedirect("https://claude.ai:8443/cb", "claude.ai")).toEqual({
			kind: "web",
			target: "claude.ai:8443",
			sameSiteAsClient: false,
		});
		expect(describeRedirect("https://evil.example/cb", "vscode.dev")).toMatchObject({
			kind: "web",
			sameSiteAsClient: false,
		});
		expect(describeRedirect("https://xn--pple-43d.com/cb", "apple.com").target).toBe("xn--pple-43d.com");
		expect(describeRedirect("http://127.0.0.1:5000/", "vscode.dev")).toEqual({
			kind: "device",
			target: "127.0.0.1",
			sameSiteAsClient: false,
		});
		expect(describeRedirect("com.example.app:/cb", "example.com")).toMatchObject({
			kind: "device",
			target: "com.example.app",
		});
	});

	it("lists only the requested scopes the client may be granted", async () => {
		vi.resetModules();
		const { consentScopes } = await import("@/lib/oauth/consent-display");
		expect(consentScopes("profile checkout orders addresses", ["profile", "checkout", "orders"])).toEqual([
			"profile",
			"checkout",
			"orders",
		]);
		expect(consentScopes("addresses", ["profile"])).toEqual([]);
	});
});
