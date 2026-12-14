/**
 * Verification primitives for signed agent requests (B3, SEC-12), shared by
 * every channel that accepts them. Moved here from `protocols/shared/signing`
 * and `protocols/shared/response` in channel-architecture step 6 so the
 * commerce identity layer does not import protocol adapters.
 *
 * Web Crypto only (`globalThis.crypto.subtle`): edge-safe, no `node:crypto`.
 * The server's own response-signing key stays in `protocols/shared/signing`.
 */

/** Parse `UCP-Signature: keyid="…", alg="ed25519", sig="…"`; null when malformed. */
export function parseSignatureHeader(
	header: string | null,
): { keyId: string; alg: string; sig: string } | null {
	if (!header) return null;
	const parts = Object.fromEntries(
		header.split(",").map((segment) => {
			// Split on the FIRST "=" only — base64 values end in "=" padding.
			const trimmed = segment.trim();
			const idx = trimmed.indexOf("=");
			if (idx === -1) return [trimmed, ""];
			return [trimmed.slice(0, idx), trimmed.slice(idx + 1).replace(/^"|"$/g, "")];
		}),
	);
	if (!parts.keyid || !parts.alg || !parts.sig) return null;
	return { keyId: parts.keyid, alg: parts.alg, sig: parts.sig };
}

/**
 * Canonical string an agent must sign for a UCP/ACP request (RFC 9421-inspired).
 * Binding the method, path+query, a timestamp, a per-request nonce, and a hash
 * of the body means a captured signature can't be replayed against a different
 * verb/path/resource, and bodiless GET/DELETE no longer all sign the same
 * empty string (CWE-347). Both client and server MUST build it identically.
 */
export function buildSigningString(parts: {
	method: string;
	pathWithQuery: string;
	timestamp: string;
	nonce: string;
	bodyHashHex: string;
}): string {
	return [
		parts.method.toUpperCase(),
		parts.pathWithQuery,
		parts.timestamp,
		parts.nonce,
		parts.bodyHashHex,
	].join("\n");
}

/** SHA-256 hex of a string, via Web Crypto (edge-safe). */
export async function sha256Hex(data: string): Promise<string> {
	const digest = await subtle().digest("SHA-256", new TextEncoder().encode(data));
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/** Verify an ed25519 signature over `payload` (a string, or an object as JSON). */
export async function verifySignature(
	payload: string | object,
	signature: string,
	publicKey: CryptoKey,
): Promise<boolean> {
	try {
		const data = encodePayload(payload);
		const sigBytes = base64ToBytes(signature);
		return await subtle().verify("Ed25519", publicKey, sigBytes, data);
	} catch {
		return false;
	}
}

/** Import a base64-encoded 32-byte ed25519 public key into a CryptoKey for verification. */
export async function importPublicKeyFromBase64(base64PublicKey: string): Promise<CryptoKey> {
	return subtle().importKey("raw", base64ToBytes(base64PublicKey), { name: "Ed25519" }, true, ["verify"]);
}

/**
 * Verify a detached ed25519 signature against an arbitrary base64 public key
 * (an agent's key from the registry). Returns `false` on any error (invalid
 * base64, malformed signature, key import failure, mismatch) so callers can
 * do `if (!ok) return 401`.
 */
export async function verifyDetached(
	body: string,
	signatureBase64: string,
	publicKeyBase64: string,
): Promise<boolean> {
	try {
		const publicKey = await importPublicKeyFromBase64(publicKeyBase64);
		return await verifySignature(body, signatureBase64, publicKey);
	} catch {
		return false;
	}
}

function subtle(): SubtleCrypto {
	const c = globalThis.crypto;
	if (!c?.subtle) {
		throw new Error("Web Crypto API (globalThis.crypto.subtle) is not available in this runtime.");
	}
	return c.subtle;
}

function encodePayload(payload: string | object): Uint8Array<ArrayBuffer> {
	const text = typeof payload === "string" ? payload : JSON.stringify(payload);
	return new TextEncoder().encode(text);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
	const binary = atob(b64);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}
