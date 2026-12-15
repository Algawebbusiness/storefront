/**
 * HTTP Message Signatures (RFC 9421) and Content-Digest (RFC 9530), the
 * subset UCP uses (signatures.md; docs/specs/ucp-2026-08-25.md §4.4).
 *
 *  - Algorithms: ES256 (mandatory in UCP), ES384 and EdDSA (Ed25519). The
 *    algorithm is derived from the key's `kty`/`crv`, never from the message:
 *    an `alg` signature parameter is only checked against the key.
 *  - ECDSA signatures are raw `r || s` (what Web Crypto produces), not DER.
 *  - Components: the derived components a request or response needs, plain
 *    header fields, and dictionary-member selection (`;key="…"`). Any other
 *    component parameter is refused, so a verifier never guesses what a
 *    signature covered.
 *  - A required component counts as covered only in its plain form
 *    (`"ucp-agent"`, not `"ucp-agent";key="x"`): a parameterised component
 *    signs something narrower than the field the verifier reads. The one
 *    exception is `signature-agent`, which Web Bot Auth signs as a
 *    dictionary member (`;key="<label>"`).
 *  - Replay protection is the business layer's job (the signed
 *    `Idempotency-Key`; signatures.md: `created` is OPTIONAL for default
 *    UCP signatures); this module bounds `created`/`expires` when the signer
 *    sends them, and requires both on Web Bot Auth signatures (WBA shape).
 *
 * Web Crypto only (`globalThis.crypto.subtle`): edge-safe, no `node:crypto`.
 */
import {
	ByteSequence,
	bytesToBase64,
	type InnerList,
	type Item,
	parseDictionary,
	serializeInnerList,
	serializeItem,
	serializeMember,
	StructuredFieldError,
	type Parameters,
} from "./structured-fields";

// ─── Types ───────────────────────────────────────────────────────────────────

export type SignatureAlgorithm = "ES256" | "ES384" | "EdDSA";

/** A JSON Web Key as found in a profile's key list (RFC 7517); members are untrusted. */
export interface Jwk {
	kty?: unknown;
	crv?: unknown;
	kid?: unknown;
	x?: unknown;
	y?: unknown;
	d?: unknown;
	alg?: unknown;
	use?: unknown;
	key_ops?: unknown;
	[member: string]: unknown;
}

export interface SignableRequest {
	kind: "request";
	method: string;
	url: string | URL;
	headers: Headers;
}

export interface SignableResponse {
	kind: "response";
	status: number;
	headers: Headers;
}

export type SignableMessage = SignableRequest | SignableResponse;

/** One labelled signature from `Signature-Input` + `Signature`. */
export interface SignatureCandidate {
	label: string;
	components: Item[];
	params: Parameters;
	signature: Uint8Array;
}

/** Why a candidate signature did not authenticate the message. */
export type SignatureFailure =
	"signature_missing" | "signature_invalid" | "key_not_found" | "algorithm_unsupported" | "digest_mismatch";

export type VerifyResult =
	| { ok: true; label: string; keyid: string; key: Jwk; algorithm: SignatureAlgorithm }
	| { ok: false; reason: SignatureFailure; detail: string };

export class SignatureBaseError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SignatureBaseError";
	}
}

// ─── Content-Digest (RFC 9530) ───────────────────────────────────────────────

function toBytes(body: string | Uint8Array): Uint8Array {
	return typeof body === "string" ? new TextEncoder().encode(body) : body;
}

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await subtle().digest("SHA-256", bytes as BufferSource));
}

/** `sha-256=:<base64>:` over the raw body bytes. */
export async function contentDigestHeader(body: string | Uint8Array): Promise<string> {
	return `sha-256=:${bytesToBase64(await sha256(toBytes(body)))}:`;
}

/**
 * True when `header` is a Content-Digest dictionary whose `sha-256` member
 * equals the SHA-256 of `body`. Other algorithms are ignored; without a
 * `sha-256` member the digest does not match (UCP mandates SHA-256).
 */
export async function contentDigestMatches(
	header: string | null,
	body: string | Uint8Array,
): Promise<boolean> {
	if (!header) return false;
	let member;
	try {
		member = parseDictionary(header).get("sha-256");
	} catch {
		return false;
	}
	if (!member || member.kind !== "item" || !(member.value instanceof ByteSequence)) return false;
	return constantTimeEqual(member.value.bytes, await sha256(toBytes(body)));
}

// ─── Parsing (RFC 9421 §4) ───────────────────────────────────────────────────

/** Longest Signature-Input / Signature header accepted before parsing. */
const MAX_SIGNATURE_HEADER_LENGTH = 8192;
/** At most this many signatures are tried per message (bounds verification work). */
const MAX_SIGNATURES = 5;

/**
 * Pair every `Signature-Input` member with the `Signature` member of the same
 * label. Throws {@link StructuredFieldError} on malformed headers.
 */
export function parseSignatures(signatureInput: string, signature: string): SignatureCandidate[] {
	if (signatureInput.length > MAX_SIGNATURE_HEADER_LENGTH || signature.length > MAX_SIGNATURE_HEADER_LENGTH) {
		throw new StructuredFieldError("Signature header too long");
	}
	const inputs = parseDictionary(signatureInput);
	const values = parseDictionary(signature);
	const out: SignatureCandidate[] = [];
	for (const [label, member] of inputs) {
		if (member.kind !== "inner-list")
			throw new StructuredFieldError(`Signature-Input ${label} is not an inner list`);
		const value = values.get(label);
		if (!value) continue;
		if (value.kind !== "item" || !(value.value instanceof ByteSequence)) {
			throw new StructuredFieldError(`Signature ${label} is not a byte sequence`);
		}
		for (const component of member.items) {
			if (typeof component.value !== "string") {
				throw new StructuredFieldError(`Signature-Input ${label} has a non-string component`);
			}
		}
		out.push({ label, components: member.items, params: member.params, signature: value.value.bytes });
	}
	return out;
}

// ─── Signature base (RFC 9421 §2.5) ──────────────────────────────────────────

function derivedValue(message: SignableMessage, name: string): string {
	if (name === "@status") {
		if (message.kind !== "response") throw new SignatureBaseError("@status on a request");
		return String(message.status);
	}
	if (message.kind !== "request") throw new SignatureBaseError(`${name} on a response`);
	const url = typeof message.url === "string" ? new URL(message.url) : message.url;
	switch (name) {
		case "@method":
			return message.method;
		case "@authority":
			return url.host.toLowerCase();
		case "@scheme":
			return url.protocol.slice(0, -1).toLowerCase();
		case "@path":
			return url.pathname || "/";
		case "@query":
			return url.search || "?";
		case "@request-target":
			return (url.pathname || "/") + url.search;
		case "@target-uri":
			return `${url.protocol}//${url.host.toLowerCase()}${url.pathname || "/"}${url.search}`;
		default:
			throw new SignatureBaseError(`unsupported derived component ${name}`);
	}
}

function fieldValue(message: SignableMessage, name: string, params: Parameters): string {
	const raw = message.headers.get(name);
	if (raw === null) throw new SignatureBaseError(`header ${name} is not present`);
	if (params.size === 0) return raw;
	const key = params.get("key");
	if (params.size !== 1 || typeof key !== "string") {
		throw new SignatureBaseError(`unsupported parameters on component ${name}`);
	}
	let member;
	try {
		member = parseDictionary(raw).get(key);
	} catch {
		throw new SignatureBaseError(`header ${name} is not a dictionary`);
	}
	if (!member) throw new SignatureBaseError(`header ${name} has no member ${key}`);
	return serializeMember(member);
}

function componentValue(message: SignableMessage, component: Item): string {
	const name = component.value as string;
	if (name.startsWith("@")) {
		if (component.params.size > 0) throw new SignatureBaseError(`unsupported parameters on ${name}`);
		return derivedValue(message, name);
	}
	if (name !== name.toLowerCase() || name.length === 0)
		throw new SignatureBaseError(`bad component name ${name}`);
	const value = fieldValue(message, name, component.params);
	if (/[^\x20-\x7e]/.test(value)) throw new SignatureBaseError(`header ${name} is not visible ASCII`);
	return value;
}

/** The signature base for `components` with the signature parameters `params`. */
export function buildSignatureBase(message: SignableMessage, components: Item[], params: Parameters): string {
	const lines: string[] = [];
	const seen = new Set<string>();
	for (const component of components) {
		if (typeof component.value !== "string") throw new SignatureBaseError("component name is not a string");
		const identifier = serializeItem(component);
		if (seen.has(identifier)) throw new SignatureBaseError(`component ${identifier} is listed twice`);
		seen.add(identifier);
		lines.push(`${identifier}: ${componentValue(message, component)}`);
	}
	const signatureParams: InnerList = { kind: "inner-list", items: components, params };
	lines.push(`"@signature-params": ${serializeInnerList(signatureParams)}`);
	return lines.join("\n");
}

// ─── Keys ────────────────────────────────────────────────────────────────────

/** The signing algorithm a JWK implies, or null if this verifier does not support it. */
export function jwkAlgorithm(jwk: Jwk): SignatureAlgorithm | null {
	if (jwk.kty === "EC" && jwk.crv === "P-256")
		return jwk.alg === undefined || jwk.alg === "ES256" ? "ES256" : null;
	if (jwk.kty === "EC" && jwk.crv === "P-384")
		return jwk.alg === undefined || jwk.alg === "ES384" ? "ES384" : null;
	if (jwk.kty === "OKP" && jwk.crv === "Ed25519") {
		return jwk.alg === undefined || jwk.alg === "EdDSA" || jwk.alg === "Ed25519" ? "EdDSA" : null;
	}
	return null;
}

/**
 * Usable for verification (RFC 7517 §4.2, §4.3): not `use:"enc"`, `key_ops`
 * absent or containing `verify`, and never a key that carries private
 * material (`d`) — a profile publishing one is misconfigured.
 */
export function isSignatureCapable(jwk: Jwk): boolean {
	if (jwk.use === "enc") return false;
	if (jwk.key_ops !== undefined && !(Array.isArray(jwk.key_ops) && jwk.key_ops.includes("verify")))
		return false;
	if (jwk.d !== undefined) return false;
	return true;
}

/** RFC 7638 SHA-256 thumbprint, base64url without padding. */
export async function jwkThumbprint(jwk: Jwk): Promise<string> {
	let canonical: string;
	if (jwk.kty === "EC") {
		canonical = JSON.stringify({ crv: jwk.crv, kty: "EC", x: jwk.x, y: jwk.y });
	} else if (jwk.kty === "OKP") {
		canonical = JSON.stringify({ crv: jwk.crv, kty: "OKP", x: jwk.x });
	} else {
		throw new Error(`unsupported kty for thumbprint: ${String(jwk.kty)}`);
	}
	return base64url(await sha256(new TextEncoder().encode(canonical)));
}

/** RFC 9421 §6.2 algorithm names, for the optional `alg` signature parameter. */
const RFC9421_ALG: Record<SignatureAlgorithm, string> = {
	ES256: "ecdsa-p256-sha256",
	ES384: "ecdsa-p384-sha384",
	EdDSA: "ed25519",
};

function isBase64url(value: unknown, bytes: number): value is string {
	return (
		typeof value === "string" && value.length === Math.ceil((bytes * 4) / 3) && /^[A-Za-z0-9_-]+$/.test(value)
	);
}

async function importVerifyKey(jwk: Jwk, algorithm: SignatureAlgorithm): Promise<CryptoKey> {
	if (algorithm === "EdDSA") {
		if (!isBase64url(jwk.x, 32)) throw new Error("bad Ed25519 x");
		return subtle().importKey("jwk", { kty: "OKP", crv: "Ed25519", x: jwk.x }, { name: "Ed25519" }, false, [
			"verify",
		]);
	}
	const size = algorithm === "ES256" ? 32 : 48;
	if (!isBase64url(jwk.x, size) || !isBase64url(jwk.y, size)) throw new Error("bad EC coordinates");
	const crv = algorithm === "ES256" ? "P-256" : "P-384";
	return subtle().importKey(
		"jwk",
		{ kty: "EC", crv, x: jwk.x, y: jwk.y },
		{ name: "ECDSA", namedCurve: crv },
		false,
		["verify"],
	);
}

/** Verify `signature` over `data` with a public JWK; false on any error or unsupported key. */
export async function verifyWithJwk(jwk: Jwk, data: Uint8Array, signature: Uint8Array): Promise<boolean> {
	const algorithm = jwkAlgorithm(jwk);
	if (!algorithm) return false;
	try {
		const key = await importVerifyKey(jwk, algorithm);
		const params =
			algorithm === "EdDSA"
				? { name: "Ed25519" }
				: { name: "ECDSA", hash: algorithm === "ES256" ? "SHA-256" : "SHA-384" };
		return await subtle().verify(params, key, signature as BufferSource, data as BufferSource);
	} catch {
		return false;
	}
}

// ─── Verification ────────────────────────────────────────────────────────────

export interface VerifyOptions {
	/** The signer's published key set. */
	keys: readonly Jwk[];
	/** Raw body; its digest is checked when `content-digest` is covered. */
	body: string | Uint8Array;
	/** Component names the signature must cover (the caller's coverage policy). */
	required: readonly string[];
	/** Unix seconds; defaults to now. */
	now?: number;
	/** Oldest acceptable `created`, in seconds before `now`. */
	maxAgeS?: number;
	/** Largest acceptable clock skew for a `created` in the future. */
	maxSkewS?: number;
}

/** Default bound on `created` age when the signer sends it (signatures are short-lived). */
export const DEFAULT_MAX_SIGNATURE_AGE_S = 300;
export const DEFAULT_MAX_CLOCK_SKEW_S = 60;

type Attempt =
	| { ok: true; result: Extract<VerifyResult, { ok: true }> }
	| { ok: false; reason: SignatureFailure; detail: string };

/** A component whose only parameter is `key` (dictionary member selection). */
function onlyKeyParam(component: Item): boolean {
	return component.params.size === 1 && typeof component.params.get("key") === "string";
}

async function verifyCandidate(
	message: SignableMessage,
	candidate: SignatureCandidate,
	options: VerifyOptions,
): Promise<Attempt> {
	const skip = (reason: SignatureFailure, detail: string): Attempt => ({ ok: false, reason, detail });
	const { params } = candidate;

	// Tags scope a signature to a purpose; UCP accepts untagged and Web Bot Auth.
	const tag = params.get("tag");
	if (tag !== undefined && tag !== "web-bot-auth")
		return skip("signature_invalid", "unsupported signature tag");

	const keyid = params.get("keyid");
	if (typeof keyid !== "string" || keyid.length === 0) return skip("key_not_found", "signature has no keyid");
	const key = options.keys.find((k) => isSignatureCapable(k) && k.kid === keyid);
	if (!key) return skip("key_not_found", `no signing key kid=${keyid}`);

	if (tag === "web-bot-auth") {
		let thumbprint: string | null = null;
		try {
			thumbprint = await jwkThumbprint(key);
		} catch {
			thumbprint = null;
		}
		if (thumbprint !== keyid)
			return skip("signature_invalid", "web-bot-auth keyid is not the key thumbprint");
	}

	const algorithm = jwkAlgorithm(key);
	if (!algorithm) return skip("algorithm_unsupported", `key kid=${keyid} uses an unsupported algorithm`);
	const alg = params.get("alg");
	if (alg !== undefined && alg !== RFC9421_ALG[algorithm]) {
		return skip("signature_invalid", "alg parameter does not match the key");
	}

	const covered = new Set(candidate.components.map((c) => c.value as string));
	const coveredPlain = new Set(
		candidate.components
			.filter((c) => c.params.size === 0 || (c.value === "signature-agent" && onlyKeyParam(c)))
			.map((c) => c.value as string),
	);
	for (const name of options.required) {
		if (!coveredPlain.has(name)) return skip("signature_invalid", `signature does not cover ${name}`);
	}

	const now = options.now ?? Math.floor(Date.now() / 1000);
	const created = params.get("created");
	if (tag === "web-bot-auth" && (created === undefined || params.get("expires") === undefined)) {
		return skip("signature_invalid", "web-bot-auth signatures must carry created and expires");
	}
	if (created !== undefined) {
		if (typeof created !== "number" || !Number.isInteger(created))
			return skip("signature_invalid", "bad created");
		if (created > now + (options.maxSkewS ?? DEFAULT_MAX_CLOCK_SKEW_S)) {
			return skip("signature_invalid", "signature created in the future");
		}
		if (created < now - (options.maxAgeS ?? DEFAULT_MAX_SIGNATURE_AGE_S)) {
			return skip("signature_invalid", "signature is too old");
		}
	}
	const expires = params.get("expires");
	if (expires !== undefined) {
		if (typeof expires !== "number" || !Number.isInteger(expires))
			return skip("signature_invalid", "bad expires");
		if (expires < now) return skip("signature_invalid", "signature expired");
	}

	if (
		covered.has("content-digest") &&
		!(await contentDigestMatches(message.headers.get("content-digest"), options.body))
	) {
		return skip("digest_mismatch", "Content-Digest does not match the body");
	}

	let base: string;
	try {
		base = buildSignatureBase(message, candidate.components, params);
	} catch (err) {
		return skip("signature_invalid", err instanceof Error ? err.message : "bad signature base");
	}
	if (!(await verifyWithJwk(key, new TextEncoder().encode(base), candidate.signature))) {
		return skip("signature_invalid", `signature verification failed for key kid=${keyid}`);
	}
	return { ok: true, result: { ok: true, label: candidate.label, keyid, key, algorithm } };
}

/**
 * Verify the message's signatures against `keys`. The message is
 * authenticated when at least one signature verifies (RFC 9421 §4.3); the
 * failure reported otherwise is the first candidate's.
 */
export async function verifyMessage(message: SignableMessage, options: VerifyOptions): Promise<VerifyResult> {
	const input = message.headers.get("signature-input");
	const signature = message.headers.get("signature");
	if (!input || !signature) {
		return { ok: false, reason: "signature_missing", detail: "Signature-Input and Signature are required" };
	}
	let candidates: SignatureCandidate[];
	try {
		candidates = parseSignatures(input, signature);
	} catch (err) {
		const detail = err instanceof Error ? err.message : "malformed signature headers";
		return { ok: false, reason: "signature_invalid", detail };
	}
	if (candidates.length === 0) {
		return { ok: false, reason: "signature_missing", detail: "no Signature-Input label has a Signature" };
	}
	let first: { reason: SignatureFailure; detail: string } | null = null;
	for (const candidate of candidates.slice(0, MAX_SIGNATURES)) {
		const attempt = await verifyCandidate(message, candidate, options);
		if (attempt.ok) return attempt.result;
		first ??= { reason: attempt.reason, detail: attempt.detail };
	}
	return { ok: false, ...first! };
}

// ─── Signing ─────────────────────────────────────────────────────────────────

export interface SignOptions {
	/** Signature label; `sig1` by default. */
	label?: string;
	/** Component names, in order (plain names, no parameters). */
	components: readonly string[];
	keyid: string;
	/** Unix seconds; omitted when undefined. */
	created?: number;
	/** Unix seconds; omitted when undefined. */
	expires?: number;
	tag?: string;
	/** Produces the raw signature over the signature base. */
	sign: (data: Uint8Array) => Promise<Uint8Array>;
}

/** Sign `message`; returns the `Signature-Input` and `Signature` field values. */
export async function signMessage(
	message: SignableMessage,
	options: SignOptions,
): Promise<{ signatureInput: string; signature: string }> {
	const label = options.label ?? "sig1";
	const components: Item[] = options.components.map((name) => ({
		kind: "item",
		value: name,
		params: new Map(),
	}));
	const params: Parameters = new Map();
	if (options.created !== undefined) params.set("created", options.created);
	if (options.expires !== undefined) params.set("expires", options.expires);
	params.set("keyid", options.keyid);
	if (options.tag !== undefined) params.set("tag", options.tag);
	const base = buildSignatureBase(message, components, params);
	const raw = await options.sign(new TextEncoder().encode(base));
	const signatureParams: InnerList = { kind: "inner-list", items: components, params };
	return {
		signatureInput: `${label}=${serializeInnerList(signatureParams)}`,
		signature: `${label}=${serializeItem({ kind: "item", value: new ByteSequence(raw), params: new Map() })}`,
	};
}

// ─── Internals ───────────────────────────────────────────────────────────────

function subtle(): SubtleCrypto {
	const c = globalThis.crypto;
	if (!c?.subtle)
		throw new Error("Web Crypto API (globalThis.crypto.subtle) is not available in this runtime.");
	return c.subtle;
}

function base64url(bytes: Uint8Array): string {
	return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
	return diff === 0;
}
