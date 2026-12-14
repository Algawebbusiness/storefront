/**
 * The store's signing keys (ES256 + optional Ed25519) and RFC 9421 signing of
 * responses and outbound requests, verified the way a platform verifies
 * them: with the key from our published `keys[]`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	_resetStoreSigningKey,
	publishedSigningKeys,
	signRequestHeaders,
	signResponseHeaders,
} from "@/lib/channels/shared/signing";
import { verifyMessage } from "@/lib/http/http-signatures";

afterEach(() => {
	vi.unstubAllEnvs();
	_resetStoreSigningKey();
});

async function privateP256Jwk(kid: string): Promise<string> {
	const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
	return JSON.stringify({ kty: "EC", crv: "P-256", kid, x: jwk.x, y: jwk.y, d: jwk.d });
}

describe("store signing keys", () => {
	it("loads the ES256 key from UCP_SIGNING_KEY_ES256 and publishes only its public part", async () => {
		vi.stubEnv("UCP_SIGNING_KEY_ES256", await privateP256Jwk("algaweb-2026-12"));
		const [key, ...rest] = await publishedSigningKeys();
		expect(rest).toHaveLength(0);
		expect(key).toMatchObject({ kid: "algaweb-2026-12", kty: "EC", crv: "P-256", use: "sig", alg: "ES256" });
		expect(key).not.toHaveProperty("d");
	});

	it("throws in production when UCP_SIGNING_KEY_ES256 is missing", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("UCP_SIGNING_KEY_ES256", "");
		await expect(publishedSigningKeys()).rejects.toThrow(/UCP_SIGNING_KEY_ES256/);
	});

	it("rejects a malformed or public-only JWK", async () => {
		vi.stubEnv("UCP_SIGNING_KEY_ES256", "{not json");
		await expect(publishedSigningKeys()).rejects.toThrow(/not valid JSON/);
		_resetStoreSigningKey();
		const pub = JSON.parse(await privateP256Jwk("k")) as Record<string, unknown>;
		delete pub.d;
		vi.stubEnv("UCP_SIGNING_KEY_ES256", JSON.stringify(pub));
		await expect(publishedSigningKeys()).rejects.toThrow(/private P-256 JWK/);
	});

	it("generates an ephemeral key outside production", async () => {
		vi.stubEnv("UCP_SIGNING_KEY_ES256", "");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const [key] = await publishedSigningKeys();
		expect(key).toMatchObject({ kid: "ucp-dev-ephemeral-es256", kty: "EC", crv: "P-256" });
		expect(warn).toHaveBeenCalled();
	});

	it("publishes the configured Ed25519 key as a second entry", async () => {
		vi.stubEnv("UCP_SIGNING_KEY_ES256", await privateP256Jwk("es"));
		const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
		vi.stubEnv("UCP_SIGNING_PUBLIC_KEY", btoa(String.fromCharCode(...raw)));
		vi.stubEnv("UCP_SIGNING_PRIVATE_KEY", "present");
		vi.stubEnv("UCP_SIGNING_KEY_ID", "algaweb-ed25519-2026");
		const keys = await publishedSigningKeys();
		expect(keys.map((k) => k.kid)).toEqual(["es", "algaweb-ed25519-2026"]);
		expect(keys[1]).toMatchObject({ kty: "OKP", crv: "Ed25519", alg: "EdDSA" });
		expect(keys[1]!.x).toMatch(/^[A-Za-z0-9_-]{43}$/);
	});
});

describe("RFC 9421 signing with the store key", () => {
	it("signs a response over @status, content-digest and content-type", async () => {
		const body = '{"id":"chk_1","status":"completed"}';
		const headers = await signResponseHeaders(200, body, new Headers({ "Content-Type": "application/json" }));
		expect(headers.get("Content-Digest")).toMatch(/^sha-256=:[A-Za-z0-9+/]+=*:$/);
		expect(headers.get("Signature-Input")).toMatch(
			/^sig1=\("@status" "content-digest" "content-type"\);created=\d+;keyid="[^"]+"$/,
		);
		const keys = await publishedSigningKeys();
		const ok = await verifyMessage(
			{ kind: "response", status: 200, headers },
			{ keys, body, required: ["@status", "content-digest", "content-type"] },
		);
		expect(ok.ok).toBe(true);
		const tampered = await verifyMessage(
			{ kind: "response", status: 200, headers },
			{ keys, body: '{"id":"chk_1","status":"canceled"}', required: [] },
		);
		expect(tampered).toMatchObject({ ok: false, reason: "digest_mismatch" });
		const otherStatus = await verifyMessage(
			{ kind: "response", status: 500, headers },
			{ keys, body, required: [] },
		);
		expect(otherStatus).toMatchObject({ ok: false, reason: "signature_invalid" });
	});

	it("signs a bodiless response over @status only", async () => {
		const headers = await signResponseHeaders(204, "", new Headers());
		expect(headers.get("Content-Digest")).toBeNull();
		expect(headers.get("Signature-Input")).toMatch(/^sig1=\("@status"\);/);
	});

	it("signs an outbound request over the target, ucp-agent and the body", async () => {
		const url = "https://platform.example/webhooks/ucp?tenant=a";
		const body = '{"type":"order.updated"}';
		const headers = await signRequestHeaders(
			"POST",
			url,
			body,
			new Headers({
				"Content-Type": "application/json",
				"UCP-Agent": 'profile="https://store.example/.well-known/ucp"',
			}),
		);
		expect(headers.get("Signature-Input")).toMatch(
			/^sig1=\("@method" "@authority" "@path" "@query" "ucp-agent" "content-digest" "content-type"\);/,
		);
		const result = await verifyMessage(
			{ kind: "request", method: "POST", url, headers },
			{
				keys: await publishedSigningKeys(),
				body,
				required: ["@method", "@authority", "@path", "@query", "ucp-agent", "content-digest", "content-type"],
			},
		);
		expect(result.ok).toBe(true);
	});
});
