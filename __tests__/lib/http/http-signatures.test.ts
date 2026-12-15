/**
 * RFC 9421 HTTP Message Signatures + RFC 9530 Content-Digest, tested against
 * the RFC's own worked examples (Appendix B) and the UCP coverage rules
 * (signatures.md, "REST Request Verification").
 */
import { describe, expect, it } from "vitest";
import {
	buildSignatureBase,
	contentDigestHeader,
	contentDigestMatches,
	isSignatureCapable,
	jwkAlgorithm,
	jwkThumbprint,
	parseSignatures,
	signMessage,
	verifyMessage,
	verifyWithJwk,
	type Jwk,
	type SignableMessage,
} from "@/lib/http/http-signatures";

// RFC 9421 Appendix B.1.3 / B.1.4 test keys.
const P256_PRIVATE: Jwk = {
	kty: "EC",
	crv: "P-256",
	kid: "test-key-ecc-p256",
	d: "UpuF81l-kOxbjf7T4mNSv0r5tN67Gim7rnf6EFpcYDs",
	x: "qIVYZVLCrPZHGHjP17CTW0_-D9Lfw0EkjqF7xB4FivA",
	y: "Mc4nN9LTDOBhfoUeg8Ye9WedFRhnZXZJA12Qp0zZ6F0",
};
const P256_PUBLIC: Jwk = {
	kty: "EC",
	crv: "P-256",
	kid: "test-key-ecc-p256",
	x: P256_PRIVATE.x,
	y: P256_PRIVATE.y,
};
const ED25519_PRIVATE: Jwk = {
	kty: "OKP",
	crv: "Ed25519",
	kid: "test-key-ed25519",
	d: "n4Ni-HpISpVObnQMW0wOhCKROaIKqKtW_2ZYb2p9KcU",
	x: "JrQLj5P_89iXES9-vFgrIy29clF9CC_oPPsw3c5D0bs",
};
const ED25519_PUBLIC: Jwk = { kty: "OKP", crv: "Ed25519", kid: "test-key-ed25519", x: ED25519_PRIVATE.x };

// RFC 9421 Appendix B.2 test-request / test-response.
function testRequest(): SignableMessage {
	return {
		kind: "request",
		method: "POST",
		url: "https://example.com/foo?param=Value&Pet=dog",
		headers: new Headers({
			Date: "Tue, 20 Apr 2021 02:07:55 GMT",
			"Content-Type": "application/json",
			"Content-Digest":
				"sha-512=:WZDPaVn/7XgHaAy8pmojAkGWoRx2UFChF41A2svX+TaPm+AbwAgBWnrIiYllu7BNNyealdVLvRwEmTHWXvJwew==:",
			"Content-Length": "18",
		}),
	};
}

function testResponse(): SignableMessage {
	return {
		kind: "response",
		status: 200,
		headers: new Headers({
			Date: "Tue, 20 Apr 2021 02:07:56 GMT",
			"Content-Type": "application/json",
			"Content-Digest":
				"sha-512=:mEWXIS7MaLRuGgxOBdODa3xqM1XdEvxoYhvlCFJ41QJgJc4GTsPp29l5oGX69wWdXymyU0rjJuahq4l5aGgfLQ==:",
			"Content-Length": "23",
		}),
	};
}

async function importPrivate(jwk: Jwk): Promise<CryptoKey> {
	const algorithm = jwk.kty === "EC" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "Ed25519" };
	return crypto.subtle.importKey("jwk", jwk as JsonWebKey, algorithm, false, ["sign"]);
}

function signerFor(jwk: Jwk) {
	return async (data: Uint8Array): Promise<Uint8Array> => {
		const key = await importPrivate(jwk);
		const params = jwk.kty === "EC" ? { name: "ECDSA", hash: "SHA-256" } : { name: "Ed25519" };
		return new Uint8Array(await crypto.subtle.sign(params, key, data as BufferSource));
	};
}

describe("RFC 9421 Appendix B vectors", () => {
	it("B.2.6 ed25519: builds the exact signature base and verifies the published signature", async () => {
		const [candidate] = parseSignatures(
			'sig-b26=("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"',
			"sig-b26=:wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==:",
		);
		const base = buildSignatureBase(testRequest(), candidate!.components, candidate!.params);
		expect(base).toBe(
			[
				'"date": Tue, 20 Apr 2021 02:07:55 GMT',
				'"@method": POST',
				'"@path": /foo',
				'"@authority": example.com',
				'"content-type": application/json',
				'"content-length": 18',
				'"@signature-params": ("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"',
			].join("\n"),
		);
		expect(await verifyWithJwk(ED25519_PUBLIC, new TextEncoder().encode(base), candidate!.signature)).toBe(
			true,
		);
	});

	it("B.2.6 ed25519: signing reproduces the published (deterministic) signature", async () => {
		const signed = await signMessage(testRequest(), {
			label: "sig-b26",
			components: ["date", "@method", "@path", "@authority", "content-type", "content-length"],
			created: 1618884473,
			keyid: "test-key-ed25519",
			sign: signerFor(ED25519_PRIVATE),
		});
		expect(signed.signatureInput).toBe(
			'sig-b26=("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"',
		);
		expect(signed.signature).toBe(
			"sig-b26=:wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==:",
		);
	});

	it("B.2.4 ecdsa-p256-sha256: verifies the published response signature", async () => {
		const [candidate] = parseSignatures(
			'sig-b24=("@status" "content-type" "content-digest" "content-length");created=1618884473;keyid="test-key-ecc-p256"',
			"sig-b24=:wNmSUAhwb5LxtOtOpNa6W5xj067m5hFrj0XQ4fvpaCLx0NKocgPquLgyahnzDnDAUy5eCdlYUEkLIj+32oiasw==:",
		);
		const base = buildSignatureBase(testResponse(), candidate!.components, candidate!.params);
		expect(base.split("\n")[0]).toBe('"@status": 200');
		expect(await verifyWithJwk(P256_PUBLIC, new TextEncoder().encode(base), candidate!.signature)).toBe(true);
		// The same signature does not verify a different status.
		const other = buildSignatureBase(
			{ ...testResponse(), status: 201 } as SignableMessage,
			candidate!.components,
			candidate!.params,
		);
		expect(await verifyWithJwk(P256_PUBLIC, new TextEncoder().encode(other), candidate!.signature)).toBe(
			false,
		);
	});

	it("§2.2.7: @query is the raw query with its leading ?, or ? alone when absent", () => {
		const components = parseSignatures('s=("@query");keyid="k"', "s=:AA==:")[0]!;
		const withQuery = buildSignatureBase(
			{
				kind: "request",
				method: "GET",
				url: "https://www.example.com/path?param=value&foo=bar&baz=bat%2Dman",
				headers: new Headers(),
			},
			components.components,
			components.params,
		);
		expect(withQuery.split("\n")[0]).toBe('"@query": ?param=value&foo=bar&baz=bat%2Dman');
		const without = buildSignatureBase(
			{ kind: "request", method: "GET", url: "https://www.example.com/path", headers: new Headers() },
			components.components,
			components.params,
		);
		expect(without.split("\n")[0]).toBe('"@query": ?');
	});

	it("rejects a duplicated component, a missing field and response-only components on a request", () => {
		const dup = parseSignatures('s=("@method" "@method");keyid="k"', "s=:AA==:")[0]!;
		expect(() => buildSignatureBase(testRequest(), dup.components, dup.params)).toThrow();
		const missing = parseSignatures('s=("x-missing");keyid="k"', "s=:AA==:")[0]!;
		expect(() => buildSignatureBase(testRequest(), missing.components, missing.params)).toThrow();
		const status = parseSignatures('s=("@status");keyid="k"', "s=:AA==:")[0]!;
		expect(() => buildSignatureBase(testRequest(), status.components, status.params)).toThrow();
		const unknownParam = parseSignatures('s=("content-type";bs);keyid="k"', "s=:AA==:")[0]!;
		expect(() => buildSignatureBase(testRequest(), unknownParam.components, unknownParam.params)).toThrow();
	});

	it("selects a dictionary member with the key parameter", () => {
		const message: SignableMessage = {
			kind: "request",
			method: "GET",
			url: "https://example.com/",
			headers: new Headers({
				"Signature-Agent": 'sig1="https://platform.example/.well-known/ucp";type=jwks_uri, sig2="x"',
			}),
		};
		const c = parseSignatures('s=("signature-agent";key="sig1");keyid="k"', "s=:AA==:")[0]!;
		expect(buildSignatureBase(message, c.components, c.params).split("\n")[0]).toBe(
			'"signature-agent";key="sig1": "https://platform.example/.well-known/ucp";type=jwks_uri',
		);
	});
});

describe("RFC 9530 Content-Digest", () => {
	it("matches the RFC 9530 example digests", async () => {
		expect(await contentDigestHeader('{"hello": "world"}\n')).toBe(
			"sha-256=:RK/0qy18MlBSVnWgjwz6lZEWjP/lF5HF9bvEF8FabDg=:",
		);
		expect(await contentDigestHeader('{"hello": "world"}')).toBe(
			"sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:",
		);
	});

	it("accepts a matching sha-256 member next to other algorithms and rejects anything else", async () => {
		const body = '{"hello": "world"}';
		expect(await contentDigestMatches("sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:", body)).toBe(
			true,
		);
		expect(
			await contentDigestMatches(
				"sha-512=:AA==:, sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:",
				body,
			),
		).toBe(true);
		expect(await contentDigestMatches("sha-256=:RK/0qy18MlBSVnWgjwz6lZEWjP/lF5HF9bvEF8FabDg=:", body)).toBe(
			false,
		);
		expect(await contentDigestMatches("sha-512=:AA==:", body)).toBe(false);
		expect(await contentDigestMatches("not a dictionary ((", body)).toBe(false);
		expect(await contentDigestMatches(null, body)).toBe(false);
	});
});

describe("JWK handling", () => {
	it("derives the algorithm from kty/crv, never from a request parameter", () => {
		expect(jwkAlgorithm(P256_PUBLIC)).toBe("ES256");
		expect(jwkAlgorithm({ ...P256_PUBLIC, alg: "ES256" })).toBe("ES256");
		expect(jwkAlgorithm({ kty: "EC", crv: "P-384", x: "a", y: "b" })).toBe("ES384");
		expect(jwkAlgorithm(ED25519_PUBLIC)).toBe("EdDSA");
		expect(jwkAlgorithm({ ...P256_PUBLIC, alg: "ES384" })).toBeNull();
		expect(jwkAlgorithm({ kty: "RSA", n: "x", e: "AQAB" })).toBeNull();
		expect(jwkAlgorithm({ kty: "EC", crv: "secp256k1", x: "a", y: "b" })).toBeNull();
	});

	it("skips encryption keys, keys without verify in key_ops and private keys", () => {
		expect(isSignatureCapable(P256_PUBLIC)).toBe(true);
		expect(isSignatureCapable({ ...P256_PUBLIC, use: "sig" })).toBe(true);
		expect(isSignatureCapable({ ...P256_PUBLIC, use: "enc" })).toBe(false);
		expect(isSignatureCapable({ ...P256_PUBLIC, key_ops: ["encrypt"] })).toBe(false);
		expect(isSignatureCapable({ ...P256_PUBLIC, key_ops: ["verify"] })).toBe(true);
		expect(isSignatureCapable(P256_PRIVATE)).toBe(false);
	});

	it("computes the RFC 7638 thumbprint (RFC 8037 Appendix A.3 vector)", async () => {
		expect(
			await jwkThumbprint({ kty: "OKP", crv: "Ed25519", x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" }),
		).toBe("kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k");
	});
});

// ── UCP request verification ───────────────────────────────────────────────

const PROFILE = 'profile="https://platform.example/.well-known/ucp"';
const BODY = '{"line_items":[{"item":{"id":"x"},"quantity":1}]}';
const UCP_COMPONENTS = [
	"@method",
	"@authority",
	"@path",
	"ucp-agent",
	"idempotency-key",
	"content-digest",
	"content-type",
];

async function signedUcpRequest(
	options: {
		jwk?: Jwk;
		components?: string[];
		body?: string;
		url?: string;
		created?: number;
		expires?: number;
		keyid?: string;
		tag?: string;
	} = {},
): Promise<{ message: SignableMessage; body: string }> {
	const body = options.body ?? BODY;
	const headers = new Headers({
		"Content-Type": "application/json",
		"UCP-Agent": PROFILE,
		"Idempotency-Key": "550e8400-e29b-41d4-a716-446655440000",
		"Content-Digest": await contentDigestHeader(body),
	});
	const message: SignableMessage = {
		kind: "request",
		method: "POST",
		url: options.url ?? "https://store.example/api/ucp/rest/checkout-sessions",
		headers,
	};
	const jwk = options.jwk ?? P256_PRIVATE;
	const signed = await signMessage(message, {
		components: options.components ?? UCP_COMPONENTS,
		keyid: options.keyid ?? String(jwk.kid),
		...(options.created !== undefined && { created: options.created }),
		...(options.expires !== undefined && { expires: options.expires }),
		...(options.tag !== undefined && { tag: options.tag }),
		sign: signerFor(jwk),
	});
	headers.set("Signature-Input", signed.signatureInput);
	headers.set("Signature", signed.signature);
	return { message, body };
}

function requiredFor(message: SignableMessage, body: string): string[] {
	if (message.kind !== "request") throw new Error("request expected");
	const url = new URL(message.url);
	const required = ["@method", "@authority", "@path"];
	if (url.search) required.push("@query");
	if (body.length > 0) required.push("content-digest", "content-type");
	for (const h of ["idempotency-key", "ucp-agent", "signature-agent"])
		if (message.headers.has(h)) required.push(h);
	return required;
}

describe("verifyMessage (UCP request rules)", () => {
	it("accepts an ES256-signed UCP request and reports the key", async () => {
		const { message, body } = await signedUcpRequest();
		const result = await verifyMessage(message, {
			keys: [P256_PUBLIC],
			body,
			required: requiredFor(message, body),
		});
		expect(result).toMatchObject({ ok: true, keyid: "test-key-ecc-p256" });
	});

	it("accepts an Ed25519-signed UCP request", async () => {
		const { message, body } = await signedUcpRequest({ jwk: ED25519_PRIVATE });
		const result = await verifyMessage(message, {
			keys: [ED25519_PUBLIC],
			body,
			required: requiredFor(message, body),
		});
		expect(result.ok).toBe(true);
	});

	it("rejects a tampered body as digest_mismatch", async () => {
		const { message } = await signedUcpRequest();
		const tampered = BODY.replace('"quantity":1', '"quantity":9');
		const result = await verifyMessage(message, {
			keys: [P256_PUBLIC],
			body: tampered,
			required: requiredFor(message, tampered),
		});
		expect(result).toMatchObject({ ok: false, reason: "digest_mismatch" });
	});

	it("rejects a body re-digested by an attacker as signature_invalid", async () => {
		const { message } = await signedUcpRequest();
		const tampered = BODY.replace('"quantity":1', '"quantity":9');
		message.headers.set("Content-Digest", await contentDigestHeader(tampered));
		const result = await verifyMessage(message, {
			keys: [P256_PUBLIC],
			body: tampered,
			required: requiredFor(message, tampered),
		});
		expect(result).toMatchObject({ ok: false, reason: "signature_invalid" });
	});

	it("rejects a replayed signature on another path or method", async () => {
		const { message, body } = await signedUcpRequest();
		if (message.kind !== "request") throw new Error();
		const moved: SignableMessage = { ...message, url: "https://store.example/api/ucp/rest/carts" };
		expect(
			await verifyMessage(moved, { keys: [P256_PUBLIC], body, required: requiredFor(moved, body) }),
		).toMatchObject({
			ok: false,
			reason: "signature_invalid",
		});
		const put: SignableMessage = { ...message, method: "PUT" };
		expect(
			await verifyMessage(put, { keys: [P256_PUBLIC], body, required: requiredFor(put, body) }),
		).toMatchObject({
			ok: false,
			reason: "signature_invalid",
		});
	});

	it("rejects a changed Idempotency-Key (the replay-protection anchor)", async () => {
		const { message, body } = await signedUcpRequest();
		message.headers.set("Idempotency-Key", "another-key-0000000000000000000000");
		expect(
			await verifyMessage(message, { keys: [P256_PUBLIC], body, required: requiredFor(message, body) }),
		).toMatchObject({
			ok: false,
			reason: "signature_invalid",
		});
	});

	it("skips a signature that does not cover a required component (coverage)", async () => {
		const { message, body } = await signedUcpRequest({
			components: ["@method", "@authority", "@path", "content-digest", "content-type"],
		});
		expect(
			await verifyMessage(message, { keys: [P256_PUBLIC], body, required: requiredFor(message, body) }),
		).toMatchObject({
			ok: false,
			reason: "signature_invalid",
		});
	});

	it("requires @query coverage when the request has a query string", async () => {
		const { message, body } = await signedUcpRequest({ url: "https://store.example/api/ucp/rest/x?a=1" });
		expect(
			await verifyMessage(message, { keys: [P256_PUBLIC], body, required: requiredFor(message, body) }),
		).toMatchObject({
			ok: false,
			reason: "signature_invalid",
		});
		const covered = await signedUcpRequest({
			url: "https://store.example/api/ucp/rest/x?a=1",
			components: [...UCP_COMPONENTS, "@query"],
		});
		expect(
			(
				await verifyMessage(covered.message, {
					keys: [P256_PUBLIC],
					body: covered.body,
					required: requiredFor(covered.message, covered.body),
				})
			).ok,
		).toBe(true);
	});

	it("reports key_not_found for an unknown keyid and algorithm_unsupported for an unusable key", async () => {
		const { message, body } = await signedUcpRequest();
		expect(
			await verifyMessage(message, { keys: [ED25519_PUBLIC], body, required: requiredFor(message, body) }),
		).toMatchObject({
			ok: false,
			reason: "key_not_found",
		});
		const rsa: Jwk = { kty: "RSA", kid: "test-key-ecc-p256", n: "x", e: "AQAB" };
		expect(
			await verifyMessage(message, { keys: [rsa], body, required: requiredFor(message, body) }),
		).toMatchObject({
			ok: false,
			reason: "algorithm_unsupported",
		});
	});

	it("rejects an Ed25519 key published under the ES256 signer's kid (no algorithm confusion)", async () => {
		const { message, body } = await signedUcpRequest();
		const confused: Jwk = { ...ED25519_PUBLIC, kid: "test-key-ecc-p256" };
		expect(
			await verifyMessage(message, { keys: [confused], body, required: requiredFor(message, body) }),
		).toMatchObject({
			ok: false,
			reason: "signature_invalid",
		});
	});

	it("rejects an alg parameter that contradicts the key", async () => {
		const { message, body } = await signedUcpRequest();
		const input = message.headers.get("Signature-Input")!;
		message.headers.set("Signature-Input", `${input};alg="ed25519"`);
		expect(
			await verifyMessage(message, { keys: [P256_PUBLIC], body, required: requiredFor(message, body) }),
		).toMatchObject({
			ok: false,
			reason: "signature_invalid",
		});
	});

	it("accepts when one of several signatures verifies (RFC 9421 §4.3)", async () => {
		const { message, body } = await signedUcpRequest();
		const input = message.headers.get("Signature-Input")!;
		const sig = message.headers.get("Signature")!;
		message.headers.set("Signature-Input", `bogus=("@method");keyid="nope", ${input}`);
		message.headers.set("Signature", `bogus=:AAAA:, ${sig}`);
		expect(
			(await verifyMessage(message, { keys: [P256_PUBLIC], body, required: requiredFor(message, body) })).ok,
		).toBe(true);
	});

	it("skips tags other than web-bot-auth and enforces the thumbprint keyid for web-bot-auth", async () => {
		const tagged = await signedUcpRequest({ tag: "other-purpose" });
		expect(
			await verifyMessage(tagged.message, {
				keys: [P256_PUBLIC],
				body: tagged.body,
				required: requiredFor(tagged.message, tagged.body),
			}),
		).toMatchObject({ ok: false });

		const wbaWrongKid = await signedUcpRequest({ tag: "web-bot-auth" });
		expect(
			await verifyMessage(wbaWrongKid.message, {
				keys: [P256_PUBLIC],
				body: wbaWrongKid.body,
				required: requiredFor(wbaWrongKid.message, wbaWrongKid.body),
			}),
		).toMatchObject({ ok: false, reason: "signature_invalid" });

		const thumbprint = await jwkThumbprint(P256_PUBLIC);
		const now = Math.floor(Date.now() / 1000);
		const wbaKeys = [{ ...P256_PUBLIC, kid: thumbprint }];
		const wba = await signedUcpRequest({
			tag: "web-bot-auth",
			keyid: thumbprint,
			created: now,
			expires: now + 3600,
		});
		expect(
			(
				await verifyMessage(wba.message, {
					keys: wbaKeys,
					body: wba.body,
					required: requiredFor(wba.message, wba.body),
				})
			).ok,
		).toBe(true);

		// WBA shape requires created and expires (signatures.md, WBA Interop rule 5).
		const wbaUndated = await signedUcpRequest({ tag: "web-bot-auth", keyid: thumbprint });
		expect(
			await verifyMessage(wbaUndated.message, {
				keys: wbaKeys,
				body: wbaUndated.body,
				required: requiredFor(wbaUndated.message, wbaUndated.body),
			}),
		).toMatchObject({ ok: false, reason: "signature_invalid" });
	});

	it("counts a required component as covered only without parameters", async () => {
		// "ucp-agent";key="x" signs one dictionary member, not the field the verifier reads.
		const narrowed = UCP_COMPONENTS.filter((c) => c !== "ucp-agent");
		const { message, body } = await signedUcpRequest({ components: narrowed });
		const input = message.headers.get("Signature-Input") ?? "";
		message.headers.set(
			"Signature-Input",
			input.replace('"content-type")', '"content-type" "ucp-agent";key="profile")'),
		);
		expect(
			await verifyMessage(message, { keys: [P256_PUBLIC], body, required: requiredFor(message, body) }),
		).toMatchObject({ ok: false, reason: "signature_invalid" });
	});

	it("rejects an expired signature and a created time far in the future", async () => {
		const now = 1_800_000_000;
		const old = await signedUcpRequest({ created: now - 3600 });
		expect(
			await verifyMessage(old.message, {
				keys: [P256_PUBLIC],
				body: old.body,
				required: requiredFor(old.message, old.body),
				now,
			}),
		).toMatchObject({ ok: false, reason: "signature_invalid" });
		const future = await signedUcpRequest({ created: now + 3600 });
		expect(
			await verifyMessage(future.message, {
				keys: [P256_PUBLIC],
				body: future.body,
				required: requiredFor(future.message, future.body),
				now,
			}),
		).toMatchObject({ ok: false, reason: "signature_invalid" });
		const fresh = await signedUcpRequest({ created: now - 10 });
		expect(
			(
				await verifyMessage(fresh.message, {
					keys: [P256_PUBLIC],
					body: fresh.body,
					required: requiredFor(fresh.message, fresh.body),
					now,
				})
			).ok,
		).toBe(true);
	});

	it("reports signature_missing / malformed headers", async () => {
		const { message, body } = await signedUcpRequest();
		message.headers.delete("Signature");
		expect(await verifyMessage(message, { keys: [P256_PUBLIC], body, required: [] })).toMatchObject({
			ok: false,
			reason: "signature_missing",
		});
		message.headers.set("Signature", "sig1=not-a-byte-sequence");
		expect(await verifyMessage(message, { keys: [P256_PUBLIC], body, required: [] })).toMatchObject({
			ok: false,
			reason: "signature_invalid",
		});
	});

	it("signs and verifies a response over @status, content-digest and content-type", async () => {
		const body = '{"ok":true}';
		const headers = new Headers({
			"Content-Type": "application/json",
			"Content-Digest": await contentDigestHeader(body),
		});
		const response: SignableMessage = { kind: "response", status: 201, headers };
		const signed = await signMessage(response, {
			components: ["@status", "content-digest", "content-type"],
			keyid: "test-key-ecc-p256",
			created: 1_800_000_000,
			sign: signerFor(P256_PRIVATE),
		});
		headers.set("Signature-Input", signed.signatureInput);
		headers.set("Signature", signed.signature);
		expect(signed.signatureInput).toBe(
			'sig1=("@status" "content-digest" "content-type");created=1800000000;keyid="test-key-ecc-p256"',
		);
		const result = await verifyMessage(response, {
			keys: [P256_PUBLIC],
			body,
			required: ["@status", "content-digest", "content-type"],
			now: 1_800_000_000,
		});
		expect(result.ok).toBe(true);
	});
});
