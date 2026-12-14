#!/usr/bin/env node
/**
 * Generate the store's UCP signing keys (docs/agent-request-signing.md).
 *
 * Prints env lines to stdout:
 *   UCP_SIGNING_KEY_ES256    — private P-256 JWK (JSON, with `kid`). Signs every
 *                              response and webhook (RFC 9421, ES256). Required
 *                              in production.
 *   UCP_SIGNING_PRIVATE_KEY  — optional Ed25519 key, 32-byte seed, base64
 *   UCP_SIGNING_PUBLIC_KEY   — its 32-byte public key, base64
 *   UCP_SIGNING_KEY_ID       — its kid
 *     The Ed25519 key is only published (second `keys[]` entry, for Web Bot
 *     Auth audiences); nothing is signed with it. Pass --es256-only to skip it.
 *
 * Usage:
 *   node scripts/generate-signing-keys.mjs >> .env
 *   node scripts/generate-signing-keys.mjs --es256-only
 *
 * Rotation: generate a new key with a new kid, publish it next to the old one
 * for at least 7 days (signatures.md, "Key Rotation"), then remove the old one.
 *
 * Note: Web Crypto exports Ed25519 private keys via "jwk" (or "pkcs8"), not "raw"
 * — so the 32-byte seed is taken from the JWK `d` field to keep the env compact.
 */

import { webcrypto as crypto } from "node:crypto";

const month = new Date().toISOString().slice(0, 7);
const es256Only = process.argv.includes("--es256-only");

// ── ES256 (P-256) ────────────────────────────────────────────────────────────
const ecPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
	"sign",
	"verify",
]);
const ecJwk = await crypto.subtle.exportKey("jwk", ecPair.privateKey);
for (const member of ["x", "y", "d"]) {
	if (typeof ecJwk[member] !== "string" || ecJwk[member].length !== 43) {
		throw new Error(`Unexpected P-256 JWK member ${member}`);
	}
}
const es256 = { kty: "EC", crv: "P-256", kid: `algaweb-es256-${month}`, x: ecJwk.x, y: ecJwk.y, d: ecJwk.d };
// Single quotes: the JSON value contains double quotes.
console.log(`UCP_SIGNING_KEY_ES256='${JSON.stringify(es256)}'`);

if (!es256Only) {
	// ── Ed25519 (optional, published only) ──────────────────────────────────
	const edPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
	const publicKeyRaw = new Uint8Array(await crypto.subtle.exportKey("raw", edPair.publicKey));
	const privateJwk = await crypto.subtle.exportKey("jwk", edPair.privateKey);
	if (typeof privateJwk.d !== "string") throw new Error("Unexpected: exported Ed25519 JWK has no `d` field");
	const privateKeyRaw = Buffer.from(privateJwk.d, "base64url");
	if (privateKeyRaw.length !== 32 || publicKeyRaw.length !== 32) {
		throw new Error("Unexpected Ed25519 key length (expected 32 bytes)");
	}
	console.log(`UCP_SIGNING_PRIVATE_KEY="${privateKeyRaw.toString("base64")}"`);
	console.log(`UCP_SIGNING_PUBLIC_KEY="${Buffer.from(publicKeyRaw).toString("base64")}"`);
	console.log(`UCP_SIGNING_KEY_ID="algaweb-ed25519-${month}"`);
}
