import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/commerce/identity/outbound-fetch", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/commerce/identity/outbound-fetch")>();
	return { ...real, safeFetch: vi.fn(real.safeFetch) };
});

import { safeFetch } from "@/lib/commerce/identity/outbound-fetch";
import { _resetPlatformProfileCache } from "@/lib/channels/ucp/platform-profile";
import { CART, CHECKOUT, DISCOUNT, FULFILLMENT } from "@/lib/channels/ucp/registry";
import { readBodyCapped, withUcpOperation, type UcpOperation } from "@/lib/channels/ucp/route";
import { currentUcpVersion } from "@/lib/channels/ucp/versions";
import { _resetStore, getStore } from "@/lib/store";

const safeFetchMock = vi.mocked(safeFetch);
const V = currentUcpVersion();
const PROFILE_URL = "https://platform.example/profile.json";
const KEY_A = "test-key-a-0123456789";
const KEY_B = "test-key-b-0123456789";

function platformProfile(version: string = V, capabilities?: Record<string, unknown>) {
	return {
		ucp: {
			version,
			services: {},
			payment_handlers: {},
			capabilities: capabilities ?? {
				[CHECKOUT]: [{ version }],
				[FULFILLMENT]: [{ version, extends: CHECKOUT }],
				[DISCOUNT]: [{ version, extends: [CART, CHECKOUT] }],
				[CART]: [{ version }],
			},
		},
	};
}

function serveProfile(body: unknown = platformProfile(), status = 200) {
	safeFetchMock.mockImplementation(
		async () =>
			new Response(typeof body === "string" ? body : JSON.stringify(body), {
				status,
				headers: { "Content-Type": "application/json" },
			}),
	);
}

function req(
	init: { method?: string; body?: string; headers?: Record<string, string>; path?: string } = {},
): Request {
	const method = init.method ?? "POST";
	const headers: Record<string, string> = {
		"UCP-Agent": `profile="${PROFILE_URL}"`,
		Authorization: `Bearer ${KEY_A}`,
		...(init.body !== undefined && { "Content-Type": "application/json" }),
		...init.headers,
	};
	for (const [k, v] of Object.entries(headers)) if (v === "") delete headers[k];
	return new Request(`https://shop.example${init.path ?? "/api/ucp/rest/checkout-sessions"}`, {
		method,
		headers,
		...(init.body !== undefined && { body: init.body }),
	});
}

const CREATE: UcpOperation<Record<string, never>> = {
	operation: "create_checkout",
	action: "checkout.create",
	scope: "checkout.create",
	root: CHECKOUT,
	mutating: true,
};

function okHandler() {
	return vi.fn(async (ctx: { version: string; capabilities: unknown; body: unknown }) => ({
		status: 201,
		body: { ucp: { version: ctx.version, capabilities: ctx.capabilities }, echo: ctx.body, n: Math.random() },
	}));
}

beforeEach(() => {
	vi.stubEnv("UCP_ENABLED", "true");
	vi.stubEnv("AGENT_API_KEYS", `${KEY_A},${KEY_B}`);
	vi.stubEnv("UCP_CONFORMANCE_MODE", "");
	_resetPlatformProfileCache();
	_resetStore();
	safeFetchMock.mockReset();
	serveProfile();
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("withUcpOperation — gates", () => {
	it("404 when UCP is disabled", async () => {
		vi.stubEnv("UCP_ENABLED", "false");
		const res = await withUcpOperation(CREATE, okHandler())(req({ body: "{}" }));
		expect(res.status).toBe(404);
	});

	it("400 invalid_profile_url without UCP-Agent", async () => {
		const res = await withUcpOperation(
			CREATE,
			okHandler(),
		)(req({ body: "{}", headers: { "UCP-Agent": "" } }));
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "invalid_profile_url" });
	});

	it("400 for a non-string profile member", async () => {
		const res = await withUcpOperation(
			CREATE,
			okHandler(),
		)(req({ body: "{}", headers: { "UCP-Agent": "profile=https://x.example/p" } }));
		expect(res.status).toBe(400);
	});

	it("401 with WWW-Authenticate when unauthenticated", async () => {
		const handler = okHandler();
		const res = await withUcpOperation(CREATE, handler)(req({ body: "{}", headers: { Authorization: "" } }));
		expect(res.status).toBe(401);
		// Realm = the issuer of the RFC 8414 metadata; no token sent → no `error`.
		expect(res.headers.get("WWW-Authenticate")).toMatch(
			/^Bearer realm="https?:\/\/[^"/]+", resource_metadata="https?:\/\/[^"/]+\/\.well-known\/oauth-protected-resource\/api\/ucp\/rest"$/,
		);
		expect(handler).not.toHaveBeenCalled();
		expect(safeFetchMock).not.toHaveBeenCalled();
	});

	it("401 for an unknown API key", async () => {
		const res = await withUcpOperation(
			CREATE,
			okHandler(),
		)(req({ body: "{}", headers: { Authorization: "Bearer nope" } }));
		expect(res.status).toBe(401);
	});

	it("424 when the platform profile is unreachable", async () => {
		serveProfile("gone", 404);
		const res = await withUcpOperation(CREATE, okHandler())(req({ body: "{}" }));
		expect(res.status).toBe(424);
		expect(await res.json()).toMatchObject({ code: "profile_unreachable", continue_url: expect.any(String) });
	});

	it("422 profile_malformed", async () => {
		serveProfile("{nope");
		const res = await withUcpOperation(CREATE, okHandler())(req({ body: "{}" }));
		expect(res.status).toBe(422);
		expect(await res.json()).toMatchObject({ code: "profile_malformed" });
	});

	it("422 version_unsupported", async () => {
		serveProfile(platformProfile("2099-01-01"));
		const res = await withUcpOperation(CREATE, okHandler())(req({ body: "{}" }));
		expect(res.status).toBe(422);
		expect(await res.json()).toMatchObject({ code: "version_unsupported" });
	});

	it("400 for an internal profile URL, never fetched", async () => {
		const real = await vi.importActual<typeof import("@/lib/commerce/identity/outbound-fetch")>(
			"@/lib/commerce/identity/outbound-fetch",
		);
		safeFetchMock.mockImplementation(real.safeFetch);
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		const res = await withUcpOperation(
			CREATE,
			okHandler(),
		)(req({ body: "{}", headers: { "UCP-Agent": 'profile="https://169.254.169.254/latest"' } }));
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "invalid_profile_url" });
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("200 capabilities_incompatible when the root is not in the intersection", async () => {
		serveProfile(platformProfile(V, { [CART]: [{ version: V }] }));
		const handler = okHandler();
		const res = await withUcpOperation(CREATE, handler)(req({ body: "{}" }));
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({
			ucp: { version: V, status: "error" },
			messages: [{ type: "error", code: "capabilities_incompatible", severity: "unrecoverable" }],
		});
		expect(handler).not.toHaveBeenCalled();
	});

	it("413 for an oversized body", async () => {
		const res = await withUcpOperation(
			{ ...CREATE, maxBodyBytes: 10 },
			okHandler(),
		)(req({ body: JSON.stringify({ a: "x".repeat(100) }) }));
		expect(res.status).toBe(413);
	});

	it("415 for a non-JSON body", async () => {
		const res = await withUcpOperation(
			CREATE,
			okHandler(),
		)(req({ body: "a=b", headers: { "Content-Type": "application/x-www-form-urlencoded" } }));
		expect(res.status).toBe(415);
	});

	it("400 for invalid JSON", async () => {
		const res = await withUcpOperation(CREATE, okHandler())(req({ body: "{oops" }));
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "invalid_request" });
	});

	it("403 insufficient_scope when the agent lacks the scope", async () => {
		const handler = okHandler();
		const res = await withUcpOperation({ ...CREATE, scope: "order.return" }, handler)(req({ body: "{}" }));
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "insufficient_scope" });
		expect(handler).not.toHaveBeenCalled();
	});
});

describe("withUcpOperation — success", () => {
	it("passes version, response capabilities and parsed body; no-store; echoes Request-Id", async () => {
		const handler = okHandler();
		const res = await withUcpOperation(
			CREATE,
			handler,
		)(req({ body: '{"line_items":[]}', headers: { "Request-Id": "req-123" } }));
		expect(res.status).toBe(201);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(res.headers.get("Request-Id")).toBe("req-123");
		const body = (await res.json()) as { echo: unknown; ucp: { capabilities: Record<string, unknown> } };
		expect(body.echo).toEqual({ line_items: [] });
		expect(Object.keys(body.ucp.capabilities).sort()).toEqual([CHECKOUT, DISCOUNT, FULFILLMENT].sort());
		expect(handler.mock.calls[0]![0]).toMatchObject({ version: V });
	});

	it("GET operations ignore the body and Idempotency-Key", async () => {
		const handler = okHandler();
		const op = { ...CREATE, operation: "get_checkout", mutating: false };
		const res = await withUcpOperation(
			op,
			handler,
		)(req({ method: "GET", headers: { "Idempotency-Key": "k-1" } }));
		expect(res.status).toBe(201);
		expect(handler).toHaveBeenCalledTimes(1);
	});
});

describe("withUcpOperation — idempotency", () => {
	const COMPLETE: UcpOperation<Record<string, never>> = {
		operation: "complete_checkout",
		action: "checkout.complete",
		scope: "checkout.complete",
		root: CHECKOUT,
		mutating: true,
		idempotencyRequired: true,
	};

	it("required key missing → 400", async () => {
		const handler = okHandler();
		const res = await withUcpOperation(COMPLETE, handler)(req({ body: "{}" }));
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "idempotency_key_required" });
		expect(handler).not.toHaveBeenCalled();
	});

	it("malformed key → 400", async () => {
		const res = await withUcpOperation(
			COMPLETE,
			okHandler(),
		)(req({ body: "{}", headers: { "Idempotency-Key": "bad key with spaces" } }));
		expect(res.status).toBe(400);
	});

	it("same key + same body → stored response replayed, handler runs once", async () => {
		const handler = okHandler();
		const route = withUcpOperation(COMPLETE, handler);
		const first = await route(req({ body: '{"a":1}', headers: { "Idempotency-Key": "key-1" } }));
		const second = await route(req({ body: '{"a":1}', headers: { "Idempotency-Key": "key-1" } }));
		expect(handler).toHaveBeenCalledTimes(1);
		expect(second.status).toBe(first.status);
		expect(await second.json()).toEqual(await first.json());
	});

	it("same key + different body → 409", async () => {
		const route = withUcpOperation(COMPLETE, okHandler());
		await route(req({ body: '{"a":1}', headers: { "Idempotency-Key": "key-2" } }));
		const res = await route(req({ body: '{"a":2}', headers: { "Idempotency-Key": "key-2" } }));
		expect(res.status).toBe(409);
		expect(await res.json()).toMatchObject({ code: "idempotency_conflict" });
	});

	it("same key on another resource path → 409, not the other resource's response", async () => {
		const route = withUcpOperation(COMPLETE, okHandler());
		await route(
			req({
				body: "{}",
				path: "/api/ucp/rest/checkout-sessions/a/complete",
				headers: { "Idempotency-Key": "key-3" },
			}),
		);
		const res = await route(
			req({
				body: "{}",
				path: "/api/ucp/rest/checkout-sessions/b/complete",
				headers: { "Idempotency-Key": "key-3" },
			}),
		);
		expect(res.status).toBe(409);
	});

	it("keys are scoped per agent", async () => {
		const handler = okHandler();
		const route = withUcpOperation(COMPLETE, handler);
		await route(req({ body: '{"a":1}', headers: { "Idempotency-Key": "shared" } }));
		const other = await route(
			req({ body: '{"a":1}', headers: { "Idempotency-Key": "shared", Authorization: `Bearer ${KEY_B}` } }),
		);
		expect(other.status).toBe(201);
		expect(handler).toHaveBeenCalledTimes(2);
	});

	it("keys are scoped per operation", async () => {
		const handler = okHandler();
		await withUcpOperation(COMPLETE, handler)(req({ body: "{}", headers: { "Idempotency-Key": "op-key" } }));
		await withUcpOperation(
			{ ...COMPLETE, operation: "cancel_checkout" },
			handler,
		)(req({ body: "{}", headers: { "Idempotency-Key": "op-key" } }));
		expect(handler).toHaveBeenCalledTimes(2);
	});

	it("concurrent duplicate → 409 request_in_progress with Retry-After", async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((r) => (release = r));
		const handler = vi.fn(async () => {
			await gate;
			return { status: 200, body: { ok: true } };
		});
		const route = withUcpOperation(COMPLETE, handler);
		const first = route(req({ body: "{}", headers: { "Idempotency-Key": "slow" } }));
		await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1));
		const dup = await route(req({ body: "{}", headers: { "Idempotency-Key": "slow" } }));
		expect(dup.status).toBe(409);
		expect(dup.headers.get("Retry-After")).toBeTruthy();
		release();
		expect((await first).status).toBe(200);
	});

	it("5xx and 429 replies are not stored", async () => {
		const handler = vi
			.fn()
			.mockResolvedValueOnce({ status: 503, body: { code: "service_unavailable", content: "x" } })
			.mockResolvedValueOnce({ status: 200, body: { ok: true } });
		const route = withUcpOperation(COMPLETE, handler);
		const first = await route(req({ body: "{}", headers: { "Idempotency-Key": "retry" } }));
		const second = await route(req({ body: "{}", headers: { "Idempotency-Key": "retry" } }));
		expect(first.status).toBe(503);
		expect(second.status).toBe(200);
		expect(handler).toHaveBeenCalledTimes(2);
	});

	it("a guard denial is not stored", async () => {
		const handler = okHandler();
		const denied = await withUcpOperation(
			{ ...COMPLETE, scope: "order.return" },
			handler,
		)(req({ body: "{}", headers: { "Idempotency-Key": "deny" } }));
		expect(denied.status).toBe(403);
		const ok = await withUcpOperation(
			COMPLETE,
			handler,
		)(req({ body: "{}", headers: { "Idempotency-Key": "deny" } }));
		expect(ok.status).toBe(201);
	});

	it("store failure → 503 and the handler never runs (fail closed)", async () => {
		const store = getStore();
		vi.spyOn(store, "setnx").mockRejectedValue(new Error("store down"));
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const handler = okHandler();
		const res = await withUcpOperation(
			COMPLETE,
			handler,
		)(req({ body: "{}", headers: { "Idempotency-Key": "down" } }));
		expect(res.status).toBe(503);
		expect(res.headers.get("Retry-After")).toBeTruthy();
		expect(handler).not.toHaveBeenCalled();
	});
});

describe("withUcpOperation — conformance mode", () => {
	const LOOPBACK = "http://localhost:8285/profiles/agent.json";

	it("accepts an unauthenticated caller with a loopback profile", async () => {
		vi.stubEnv("UCP_CONFORMANCE_MODE", "true");
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify(platformProfile()), { status: 200 })),
		);
		const handler = okHandler();
		const res = await withUcpOperation(
			CREATE,
			handler,
		)(req({ body: "{}", headers: { Authorization: "", "UCP-Agent": `profile="${LOOPBACK}"` } }));
		expect(res.status).toBe(201);
		expect(handler.mock.calls[0]![0]).toMatchObject({
			caller: { agent: { id: "ucp-conformance:anonymous" } },
		});
	});

	it("still requires credentials for an https profile", async () => {
		vi.stubEnv("UCP_CONFORMANCE_MODE", "true");
		const res = await withUcpOperation(
			CREATE,
			okHandler(),
		)(req({ body: "{}", headers: { Authorization: "" } }));
		expect(res.status).toBe(401);
	});

	it("without the flag a loopback profile is refused before any fetch", async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		const res = await withUcpOperation(
			CREATE,
			okHandler(),
		)(req({ body: "{}", headers: { Authorization: "", "UCP-Agent": `profile="${LOOPBACK}"` } }));
		expect(res.status).toBe(401);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

describe("readBodyCapped", () => {
	it("reads within the cap and refuses beyond it", async () => {
		await expect(
			readBodyCapped(new Request("https://x.example", { method: "POST", body: "abc" }), 3),
		).resolves.toBe("abc");
		await expect(
			readBodyCapped(new Request("https://x.example", { method: "POST", body: "abcd" }), 3),
		).rejects.toThrow();
	});

	it("refuses a declared Content-Length over the cap without reading", async () => {
		const request = new Request("https://x.example", {
			method: "POST",
			body: "a",
			headers: { "Content-Length": "999999" },
		});
		await expect(readBodyCapped(request, 10)).rejects.toThrow();
	});
});

// ── RFC 9421 (M5) ─────────────────────────────────────────────────────────────

describe("withUcpOperation — RFC 9421 signatures", () => {
	async function platformKey(kid = "platform-2026") {
		const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
		return { privateKey: pair.privateKey, publicJwk: { kid, kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y! } };
	}

	async function signed(
		key: Awaited<ReturnType<typeof platformKey>>,
		body: string,
		extra: Record<string, string> = {},
	) {
		const { contentDigestHeader, signMessage } = await import("@/lib/http/http-signatures");
		const url = "https://shop.example/api/ucp/rest/checkout-sessions";
		const headers = new Headers({
			"UCP-Agent": `profile="${PROFILE_URL}"`,
			"Content-Type": "application/json",
			"Content-Digest": await contentDigestHeader(body),
			...extra,
		});
		const components = ["@method", "@authority", "@path", "ucp-agent", "content-digest", "content-type"];
		if (headers.has("idempotency-key")) components.push("idempotency-key");
		const sig = await signMessage(
			{ kind: "request", method: "POST", url, headers },
			{
				components,
				keyid: key.publicJwk.kid,
				created: Math.floor(Date.now() / 1000),
				sign: async (data) =>
					new Uint8Array(
						await crypto.subtle.sign(
							{ name: "ECDSA", hash: "SHA-256" },
							key.privateKey,
							data as BufferSource,
						),
					),
			},
		);
		headers.set("Signature-Input", sig.signatureInput);
		headers.set("Signature", sig.signature);
		return new Request(url, { method: "POST", headers, body });
	}

	function registerPlatform() {
		vi.stubEnv("PAYLOAD_API_URL", "");
		vi.stubEnv(
			"AGENT_REGISTRY_JSON",
			JSON.stringify([
				{
					id: "platform-agent",
					display_name: "Platform",
					platform: "custom",
					status: "active",
					profile_origin: "https://platform.example",
					scope: ["checkout.create"],
					spending_limit: { per_session_cents: null, per_day_cents: null, per_month_cents: null },
					rate_limit: { requests_per_minute: 60, sessions_per_day: 100 },
					created_at: "2026-12-01T00:00:00Z",
					updated_at: "2026-12-01T00:00:00Z",
				},
			]),
		);
	}

	beforeEach(async () => {
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example");
		const { _resetEnvRegistryCache } = await import("@/lib/commerce/identity/registry");
		_resetEnvRegistryCache();
	});

	it("authenticates a signed request with the key from the platform profile (one profile fetch)", async () => {
		registerPlatform();
		const key = await platformKey();
		serveProfile({ ...platformProfile(), keys: [key.publicJwk] });
		const handler = vi.fn(async (ctx: { caller: { agent: { id: string } }; version: string }) => ({
			status: 201,
			body: { ucp: { version: ctx.version }, agent: ctx.caller.agent.id },
		}));
		const res = await withUcpOperation(CREATE, handler)(await signed(key, "{}"));
		expect(res.status).toBe(201);
		expect(await res.json()).toMatchObject({ agent: "platform-agent" });
		expect(safeFetchMock).toHaveBeenCalledTimes(1);
	});

	it("rejects a forged signature with signature_invalid before the handler runs", async () => {
		registerPlatform();
		const key = await platformKey();
		const forger = await platformKey();
		serveProfile({ ...platformProfile(), keys: [key.publicJwk] });
		const handler = okHandler();
		const res = await withUcpOperation(CREATE, handler)(await signed(forger, "{}"));
		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({ code: "signature_invalid" });
		expect(handler).not.toHaveBeenCalled();
	});

	it("an unregistered platform gets 403 profile_not_trusted without a profile fetch", async () => {
		vi.stubEnv("AGENT_REGISTRY_JSON", "[]");
		vi.stubEnv("PAYLOAD_API_URL", "");
		const key = await platformKey();
		const res = await withUcpOperation(CREATE, okHandler())(await signed(key, "{}"));
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ code: "profile_not_trusted" });
		expect(safeFetchMock).not.toHaveBeenCalled();
	});

	it("refuses an unsigned body whose Content-Digest does not match (400 digest_mismatch)", async () => {
		const handler = okHandler();
		const res = await withUcpOperation(
			CREATE,
			handler,
		)(
			req({
				body: '{"a":1}',
				headers: { "Content-Digest": "sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:" },
			}),
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "digest_mismatch" });
		expect(handler).not.toHaveBeenCalled();
	});

	it("signs mutating replies, not catalog reads, and always signs signResponse=always", async () => {
		const { publishedSigningKeys } = await import("@/lib/channels/shared/signing");
		const { verifyMessage } = await import("@/lib/http/http-signatures");
		const mutating = await withUcpOperation(CREATE, okHandler())(req({ body: "{}" }));
		const body = await mutating.clone().text();
		expect(
			(
				await verifyMessage(
					{ kind: "response", status: mutating.status, headers: mutating.headers },
					{
						keys: await publishedSigningKeys(),
						body,
						required: ["@status", "content-digest", "content-type"],
					},
				)
			).ok,
		).toBe(true);

		const read: UcpOperation<Record<string, never>> = {
			...CREATE,
			operation: "search_catalog",
			mutating: false,
		};
		const catalog = await withUcpOperation(read, okHandler())(req({ body: "{}" }));
		expect(catalog.headers.get("Signature")).toBeNull();

		vi.stubEnv("UCP_SIGN_RESPONSES", "required");
		const quiet = await withUcpOperation(CREATE, okHandler())(req({ body: "{}" }));
		expect(quiet.headers.get("Signature")).toBeNull();
		const always = await withUcpOperation(
			{ ...CREATE, signResponse: "always" },
			okHandler(),
		)(req({ body: "{}" }));
		expect(always.headers.get("Signature")).toMatch(/^sig1=:/);

		vi.stubEnv("UCP_SIGN_RESPONSES", "all");
		const all = await withUcpOperation(read, okHandler())(req({ body: "{}" }));
		expect(all.headers.get("Signature")).toMatch(/^sig1=:/);
	});
});
