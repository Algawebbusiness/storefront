# Agent request signing — RFC 9421 HTTP Message Signatures

The storefront's UCP endpoints (`/api/ucp/rest/*`, and `/mcp/shop`) accept
requests signed per [RFC 9421](https://www.rfc-editor.org/rfc/rfc9421), exactly
as the UCP specification defines it (`docs/specification/signatures.md` at
2026-08-25). There is no store-specific scheme: any UCP platform that signs its
requests correctly can authenticate here once the operator has registered its
profile origin.

The previous custom scheme (ed25519 over a canonical string in a
`UCP-Signature` header, with timestamp and nonce headers) was removed on
2026-12-14 without a transition period (owner decision R11). Requests that
send only those headers are treated as unauthenticated (`401`).

## How a platform is identified

1. The request carries `UCP-Agent: profile="https://platform.example/.well-known/ucp"`.
2. The store looks up the **registry agent whose `profile_origin` is that URL's
   origin** (`https://platform.example`). Unknown origin → `403
profile_not_trusted`, and the profile is not fetched. With
   `UCP_OPEN_ONBOARDING=true` an unknown origin is served instead as
   `anonymous-ucp:<origin>`: catalog and cart only, never checkout completion.
3. The store fetches the platform profile (https only, no redirects, 128 KiB cap,
   cached ≥ 60 s) and reads its keys: `keys[]` (2026-08-25) or `signing_keys[]`
   (2026-04-08).
4. The signature's `keyid` selects the key. An unknown `keyid` triggers one
   forced profile refresh (at most once per minute per origin), for key rotation.

The signature proves control of the profile origin; what the platform may do
(scopes, spending caps, rate limits) comes from its registry record.

To register a platform, add `profile_origin` to its record in the agent
registry (Payload `agents` collection or `AGENT_REGISTRY_JSON`):

```json
{
	"id": "acme-shopping-agent",
	"display_name": "Acme shopping agent",
	"platform": "custom",
	"status": "active",
	"profile_origin": "https://platform.example",
	"scope": [
		"catalog.read",
		"cart.create",
		"cart.update",
		"checkout.create",
		"checkout.complete",
		"order.read"
	],
	"spending_limit": { "per_session_cents": 200000, "per_day_cents": null, "per_month_cents": null },
	"rate_limit": { "requests_per_minute": 60, "sessions_per_day": 500 },
	"created_at": "2026-12-14T00:00:00Z",
	"updated_at": "2026-12-14T00:00:00Z"
}
```

## What to sign

| Component         | When                                                                   |
| ----------------- | ---------------------------------------------------------------------- |
| `@method`         | always                                                                 |
| `@authority`      | always — the store's public host (`NEXT_PUBLIC_STOREFRONT_URL`)        |
| `@path`           | always                                                                 |
| `@query`          | when the URL has a query string                                        |
| `ucp-agent`       | always (the header is required on UCP endpoints)                       |
| `idempotency-key` | when the header is sent (all state-changing operations should send it) |
| `content-digest`  | when there is a body                                                   |
| `content-type`    | when there is a body                                                   |

A signature that leaves out any applicable component is rejected
(`signature_invalid`), even if it is otherwise valid. Cover each component in
its plain form: `"ucp-agent"`, not `"ucp-agent";key="profile"` (a dictionary
member signs less than the field the store reads). The only parameterised
component accepted for this rule is Web Bot Auth's `"signature-agent";key="<label>"`.

- **Algorithms:** ES256 (P-256, required by UCP), ES384 and EdDSA (Ed25519). The
  algorithm comes from the JWK's `kty`/`crv`; an `alg` signature parameter, if
  sent, must agree with it. ECDSA signatures are raw `r‖s` (64 bytes for P-256),
  not DER — what Web Crypto produces.
- **`Content-Digest`:** `sha-256=:<base64 of SHA-256 of the raw body bytes>:`
  (RFC 9530). On a signed request it is covered and always checked against the
  bytes the store received. The UCP operation routes also check it on unsigned
  requests that send it.
- **`created` / `expires`:** optional for default UCP signatures (signatures.md),
  required on `tag="web-bot-auth"` signatures. When sent, `created` may be at
  most 60 s in the future and 300 s in the past; an `expires` in the past is
  rejected. Sending `created` is recommended: it bounds how long a captured
  request without an `Idempotency-Key` (reads) stays valid.
- **Replay protection** is the signed `Idempotency-Key` (UCP: business layer).
  A replayed request with the same key returns the stored response; a changed
  body with the same key gets `409`.
- **Tags:** untagged signatures and `tag="web-bot-auth"` are accepted. For
  `web-bot-auth` the `keyid` must be the key's RFC 7638 thumbprint.
- **Several signatures:** the request is authenticated when one verifies.

Example:

```http
POST /api/ucp/rest/checkout-sessions HTTP/1.1
Host: store.example
Content-Type: application/json
UCP-Agent: profile="https://platform.example/.well-known/ucp"
Idempotency-Key: 550e8400-e29b-41d4-a716-446655440000
Content-Digest: sha-256=:X48E9qOokqqrvdts8nOJRJN3OWDUoyWxBf7kbu9DBPE=:
Signature-Input: sig1=("@method" "@authority" "@path" "ucp-agent" "idempotency-key" "content-digest" "content-type");created=1765720800;keyid="platform-2026"
Signature: sig1=:MEQCIH…:
```

## Reference (JavaScript / Web Crypto)

```js
async function signUcpRequest({ method, url, body = "", idempotencyKey, profileUrl, privateKey, kid }) {
	const u = new URL(url);
	const enc = new TextEncoder();
	const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes)));

	const headers = { "UCP-Agent": `profile="${profileUrl}"` };
	const lines = [`"@method": ${method}`, `"@authority": ${u.host}`, `"@path": ${u.pathname}`];
	const names = ["@method", "@authority", "@path"];
	if (u.search) {
		lines.push(`"@query": ${u.search}`);
		names.push("@query");
	}
	lines.push(`"ucp-agent": ${headers["UCP-Agent"]}`);
	names.push("ucp-agent");
	if (idempotencyKey) {
		headers["Idempotency-Key"] = idempotencyKey;
		lines.push(`"idempotency-key": ${idempotencyKey}`);
		names.push("idempotency-key");
	}
	if (body) {
		headers["Content-Type"] = "application/json";
		headers["Content-Digest"] = `sha-256=:${b64(await crypto.subtle.digest("SHA-256", enc.encode(body)))}:`;
		lines.push(`"content-digest": ${headers["Content-Digest"]}`, `"content-type": application/json`);
		names.push("content-digest", "content-type");
	}
	const params = `(${names.map((n) => `"${n}"`).join(" ")});created=${Math.floor(Date.now() / 1000)};keyid="${kid}"`;
	lines.push(`"@signature-params": ${params}`);

	const signature = await crypto.subtle.sign(
		{ name: "ECDSA", hash: "SHA-256" },
		privateKey, // P-256 private key; its public JWK (same kid) is in your profile's keys[]
		enc.encode(lines.join("\n")),
	);
	headers["Signature-Input"] = `sig1=${params}`;
	headers["Signature"] = `sig1=:${b64(signature)}:`;
	return headers;
}
```

The server side is `src/lib/http/http-signatures.ts` (signature base,
verification, `Content-Digest`) and `verifyAgentRequest` in
`src/lib/commerce/identity/authenticate.ts` (key resolution and identity
binding). Both are tested against the RFC 9421 Appendix B vectors
(`__tests__/lib/http/http-signatures.test.ts`).

## Other credentials and the identity binding

UCP also allows OAuth and API keys. Whatever the credential, the caller must be
authorized for the profile in `UCP-Agent` (UCP overview, "Identity Binding"):

- **OAuth access token** bound to a registry agent (`agent_id` claim, or a client
  mapped to an agent): `UCP-Agent` must be on that agent's `profile_origin`.
- **OAuth access token of a CIMD client** (an `https://` `client_id`): `UCP-Agent`
  must be on the `client_id`'s origin.
- Any other OAuth client cannot act on the UCP endpoints (`403 profile_not_trusted`).
- A signed request may also carry the buyer's OAuth token (identity linking): the
  token must belong to the same platform; the effective scope is the
  intersection of the platform's scope and the buyer's consent.
- **`AGENT_API_KEYS` bearer tokens** (deprecated, B9 timeline in `MIGRATION.md`)
  carry no platform binding and are accepted with any `UCP-Agent` until that
  timeline ends.

## Responses and webhooks the store signs

The store signs with its own ES256 key, published first in `keys[]` of
`/.well-known/ucp` (and `signing_keys[]` of the 2026-04-08 leaf profile):

- **Responses:** `@status`, plus `content-digest` and `content-type` when there is
  a body. `complete_checkout` responses are always signed; other state-changing
  operations by default (`UCP_SIGN_RESPONSES=mutating`); catalog reads only with
  `UCP_SIGN_RESPONSES=all`; `=required` signs only `complete_checkout`.
- **Webhooks:** `@method`, `@authority`, `@path` (`@query`), `ucp-agent` (our
  profile URL), `content-digest`, `content-type`, and on order webhooks also
  `webhook-id` and `webhook-timestamp`. Always signed, freshly on every retry.
  Order webhooks go to the `config.webhook_url` of the `dev.ucp.shopping.order`
  capability in **your** profile, as negotiated when the checkout completed; the
  body is the full order (same as `GET /orders/{id}`), `Webhook-Id` is a UUID per
  event (unchanged across retries), `Webhook-Timestamp` the event time (unix s).

Keys: `node scripts/generate-signing-keys.mjs` prints `UCP_SIGNING_KEY_ES256`
(a private P-256 JWK) and an optional Ed25519 key, published as a second entry
for Web Bot Auth audiences.

## Errors

| Code                    | HTTP | When                                                                                                  |
| ----------------------- | ---- | ----------------------------------------------------------------------------------------------------- |
| `signature_missing`     | 401  | only one of `Signature-Input` / `Signature` was sent                                                  |
| `signature_invalid`     | 401  | verification failed, a required component is not covered, bad `created`/`expires`/`alg`/`tag`         |
| `key_not_found`         | 401  | no key with that `keyid` in the profile, even after a refresh                                         |
| `digest_mismatch`       | 400  | `Content-Digest` does not match the body                                                              |
| `algorithm_unsupported` | 400  | the key's `kty`/`crv` is not ES256, ES384 or EdDSA                                                    |
| `profile_not_trusted`   | 403  | the profile origin is not registered (and open onboarding is off), or a credential is not bound to it |
| `invalid_profile_url`   | 400  | the profile URL is not https / not fetchable                                                          |
| `profile_unreachable`   | 424  | the profile could not be fetched                                                                      |
| `profile_malformed`     | 422  | the profile is not a valid UCP profile                                                                |

## Common pitfalls

- **`@authority` is the store's public host**, not an internal hostname: sign
  the host you call (`store.example`).
- **Sign `Content-Type` exactly as sent**, including parameters such as
  `; charset=utf-8`.
- **Compute `Content-Digest` over the exact bytes you send.** Re-serializing the
  JSON after signing breaks it.
- **ECDSA signatures are `r‖s`**, not ASN.1 DER. Libraries other than Web Crypto
  may need a conversion.
- **Publish only public keys** in your profile; a key with a `d` member is ignored.
