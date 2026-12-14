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
afterEach(() => vi.unstubAllEnvs());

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
			`https://app.example.com/${"a".repeat(2100)}`,
		]) {
			expect(validateCimdClientIdUrl(bad), bad).toMatchObject({ ok: false });
		}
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

	it("derives the cache time from Cache-Control within bounds", async () => {
		const m = await load();
		expect(m.cimdCacheSeconds(null)).toBe(m.CIMD_CACHE_DEFAULT_SECONDS);
		expect(m.cimdCacheSeconds("max-age=5")).toBe(m.CIMD_CACHE_MIN_SECONDS);
		expect(m.cimdCacheSeconds("public, max-age=600")).toBe(600);
		expect(m.cimdCacheSeconds("max-age=99999999")).toBe(m.CIMD_CACHE_MAX_SECONDS);
		expect(m.cimdCacheSeconds("no-store")).toBe(0);
		expect(m.cimdCacheSeconds("no-cache, max-age=600")).toBe(0);
	});
});

describe("resolveCimdClient", () => {
	const ctx = { ip: "203.0.113.7" };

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

	it("does not cache no-store documents or failures", async () => {
		const { resolveCimdClient } = await load();
		fetchMock.impl = async () => json(doc(), { headers: { "cache-control": "no-store" } });
		await resolveCimdClient(CLIENT_ID, ctx);
		await resolveCimdClient(CLIENT_ID, ctx);
		expect(fetchMock.calls).toHaveLength(2);

		fetchMock.impl = async () => json(doc({ client_id: "https://other.example/x" }));
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({ ok: false, error: "invalid_client" });
		fetchMock.impl = async () => json(doc());
		expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({ ok: true });
	});

	it("maps fetch outcomes: only 200 counts, redirects are not followed, outages are transient", async () => {
		const { resolveCimdClient } = await load();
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
		];
		for (const [impl, error] of outcomes) {
			fetchMock.impl = impl;
			expect(await resolveCimdClient(CLIENT_ID, ctx)).toMatchObject({ ok: false, error });
		}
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
	});

	it("rate-limits network lookups per IP", async () => {
		const { resolveCimdClient } = await load();
		fetchMock.impl = async () => json(doc(), { headers: { "cache-control": "no-store" } });
		const results = [];
		for (let i = 0; i < 21; i++) results.push(await resolveCimdClient(CLIENT_ID, ctx));
		expect(results.slice(0, 20).every((r) => r.ok)).toBe(true);
		expect(results[20]).toMatchObject({ ok: false, error: "temporarily_unavailable" });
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
		expect(describeRedirect("https://auth.vscode.dev/cb", "vscode.dev").sameSiteAsClient).toBe(true);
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
});
