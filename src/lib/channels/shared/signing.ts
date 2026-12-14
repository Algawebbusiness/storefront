/**
 * The store's own signing keys and RFC 9421 message signing
 * (signatures.md; docs/specs/ucp-2026-08-25.md §4.4).
 *
 *  - **ES256 (P-256)** signs every outbound signature: UCP responses and agent
 *    webhooks. `UCP_SIGNING_KEY_ES256` holds the private key as a JWK (JSON);
 *    its `kid` is the `keyid` platforms look up in our profile's `keys[]`.
 *  - **Ed25519 (optional)**: when `UCP_SIGNING_PRIVATE_KEY` /
 *    `UCP_SIGNING_PUBLIC_KEY` / `UCP_SIGNING_KEY_ID` are set (the pre-M5 key),
 *    its public part is published as a second `keys[]` entry for Web Bot Auth
 *    audiences. Nothing is signed with it.
 *
 * Generate both with `node scripts/generate-signing-keys.mjs`.
 *
 * Missing ES256 key: production throws; any other NODE_ENV generates an
 * ephemeral P-256 key with a warning.
 *
 * Web Crypto only (`globalThis.crypto.subtle`): edge-safe.
 */
import { contentDigestHeader, signMessage, type SignableMessage } from "@/lib/http/http-signatures";

/** A public signing key as published in a UCP profile (`jwk_public_key`). */
export type PublicSigningJwk = {
	kid: string;
	kty: "EC" | "OKP";
	crv: "P-256" | "Ed25519";
	x: string;
	y?: string;
	use: "sig";
	alg: "ES256" | "EdDSA";
};

interface StoreSigningKey {
	privateKey: CryptoKey;
	publicJwk: PublicSigningJwk;
}

const DEFAULT_ES256_KID = "algaweb-es256";

let cachedEs256: Promise<StoreSigningKey> | null = null;

/** The ES256 key that signs responses and webhooks. */
export function getStoreSigningKey(): Promise<StoreSigningKey> {
	if (!cachedEs256) {
		cachedEs256 = loadEs256Key();
		// A rejected load (bad env) must not poison the cache for later calls.
		cachedEs256.catch(() => {
			cachedEs256 = null;
		});
	}
	return cachedEs256;
}

/** Every key this store publishes in `keys[]` (ES256 first, then the optional Ed25519 key). */
export async function publishedSigningKeys(): Promise<PublicSigningJwk[]> {
	const { publicJwk } = await getStoreSigningKey();
	const ed25519 = optionalEd25519Jwk();
	if (!ed25519) return [publicJwk];
	if (ed25519.kid === publicJwk.kid) {
		console.warn("[ucp/signing] the Ed25519 key shares the ES256 kid; only the ES256 key is published.");
		return [publicJwk];
	}
	return [publicJwk, ed25519];
}

async function signBytes(data: Uint8Array): Promise<Uint8Array> {
	const { privateKey } = await getStoreSigningKey();
	return new Uint8Array(
		await subtle().sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, data as BufferSource),
	);
}

/**
 * Sign a response: `Content-Digest` over `body`, then a signature over
 * `@status` (+ `content-digest`, `content-type` when there is a body).
 * Mutates and returns `headers`.
 */
export async function signResponseHeaders(status: number, body: string, headers: Headers): Promise<Headers> {
	const components = ["@status"];
	if (body.length > 0) {
		headers.set("Content-Digest", await contentDigestHeader(body));
		if (!headers.has("content-type")) headers.set("Content-Type", "application/json");
		components.push("content-digest", "content-type");
	}
	await attachSignature({ kind: "response", status, headers }, components);
	return headers;
}

/**
 * Sign an outbound request (webhooks): `Content-Digest`, then a signature over
 * the target, the body, and `ucp-agent` / `idempotency-key` when present.
 * Mutates and returns `headers`.
 */
export async function signRequestHeaders(
	method: string,
	url: string,
	body: string,
	headers: Headers,
): Promise<Headers> {
	const components = ["@method", "@authority", "@path"];
	if (new URL(url).search) components.push("@query");
	if (headers.has("ucp-agent")) components.push("ucp-agent");
	if (headers.has("idempotency-key")) components.push("idempotency-key");
	// Order webhooks: bind the event id and time so a captured delivery can't be replayed as another event.
	if (headers.has("webhook-id")) components.push("webhook-id");
	if (headers.has("webhook-timestamp")) components.push("webhook-timestamp");
	if (body.length > 0) {
		headers.set("Content-Digest", await contentDigestHeader(body));
		if (!headers.has("content-type")) headers.set("Content-Type", "application/json");
		components.push("content-digest", "content-type");
	}
	await attachSignature({ kind: "request", method, url, headers }, components);
	return headers;
}

async function attachSignature(message: SignableMessage, components: string[]): Promise<void> {
	const { publicJwk } = await getStoreSigningKey();
	const signed = await signMessage(message, {
		components,
		keyid: publicJwk.kid,
		created: Math.floor(Date.now() / 1000),
		sign: signBytes,
	});
	message.headers.set("Signature-Input", signed.signatureInput);
	message.headers.set("Signature", signed.signature);
}

// ─────────────────────────────────────────────────────────────────────────────
// Internals
// ─────────────────────────────────────────────────────────────────────────────

const B64URL = /^[A-Za-z0-9_-]+$/;

async function loadEs256Key(): Promise<StoreSigningKey> {
	const raw = process.env.UCP_SIGNING_KEY_ES256?.trim();
	if (raw) {
		let jwk: Record<string, unknown>;
		try {
			jwk = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			throw new Error(
				"UCP_SIGNING_KEY_ES256 is not valid JSON. Regenerate with `node scripts/generate-signing-keys.mjs`.",
			);
		}
		const { kty, crv, x, y, d } = jwk;
		const coordinate = (v: unknown): v is string =>
			typeof v === "string" && v.length === 43 && B64URL.test(v);
		if (kty !== "EC" || crv !== "P-256" || !coordinate(x) || !coordinate(y) || !coordinate(d)) {
			throw new Error(
				"UCP_SIGNING_KEY_ES256 must be a private P-256 JWK (kty EC, crv P-256, x, y, d). " +
					"Regenerate with `node scripts/generate-signing-keys.mjs`.",
			);
		}
		const kid = typeof jwk.kid === "string" && jwk.kid.length > 0 ? jwk.kid : DEFAULT_ES256_KID;
		const privateKey = await subtle().importKey(
			"jwk",
			{ kty: "EC", crv: "P-256", x, y, d },
			{ name: "ECDSA", namedCurve: "P-256" },
			false,
			["sign"],
		);
		return { privateKey, publicJwk: { kid, kty: "EC", crv: "P-256", x, y, use: "sig", alg: "ES256" } };
	}

	if (process.env.NODE_ENV === "production") {
		throw new Error(
			"UCP_SIGNING_KEY_ES256 must be set in production. " +
				"Run `node scripts/generate-signing-keys.mjs` and add the output to your environment.",
		);
	}

	console.warn(
		"[ucp/signing] UCP_SIGNING_KEY_ES256 not set — generating an ephemeral P-256 key. " +
			"Run `node scripts/generate-signing-keys.mjs` and persist the output for stable signatures across restarts.",
	);
	const pair = (await subtle().generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const pub = await subtle().exportKey("jwk", pair.publicKey);
	return {
		privateKey: pair.privateKey,
		publicJwk: {
			kid: "ucp-dev-ephemeral-es256",
			kty: "EC",
			crv: "P-256",
			x: String(pub.x),
			y: String(pub.y),
			use: "sig",
			alg: "ES256",
		},
	};
}

/** The pre-M5 Ed25519 key's public part, when configured (published only). */
function optionalEd25519Jwk(): PublicSigningJwk | null {
	const publicB64 = process.env.UCP_SIGNING_PUBLIC_KEY?.trim();
	if (!publicB64 || !process.env.UCP_SIGNING_PRIVATE_KEY) return null;
	let raw: string;
	try {
		raw = atob(publicB64);
	} catch {
		console.warn("[ucp/signing] UCP_SIGNING_PUBLIC_KEY is not base64; the Ed25519 key is not published.");
		return null;
	}
	if (raw.length !== 32) {
		console.warn("[ucp/signing] UCP_SIGNING_PUBLIC_KEY is not 32 bytes; the Ed25519 key is not published.");
		return null;
	}
	return {
		kid: process.env.UCP_SIGNING_KEY_ID?.trim() || "algaweb-ed25519",
		kty: "OKP",
		crv: "Ed25519",
		x: btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
		use: "sig",
		alg: "EdDSA",
	};
}

/** Test helper: forget the cached key so the next call re-reads the environment. */
export function _resetStoreSigningKey(): void {
	cachedEs256 = null;
}

function subtle(): SubtleCrypto {
	const c = globalThis.crypto;
	if (!c?.subtle) {
		throw new Error("Web Crypto API (globalThis.crypto.subtle) is not available in this runtime.");
	}
	return c.subtle;
}
