# Migration: `AGENT_API_KEYS` → Agent Registry (Phase B9)

> **Audience:** Algaweb client running this storefront template. If you've never set `AGENT_API_KEYS`, you're already on the new flow — skip this doc.
>
> **Why:** The flat-token bearer auth (`AGENT_API_KEYS=key1,key2`) gives you no identity, no per-agent limits, no audit trail, and no way to suspend a single agent. The Agent Registry (Phase B1–B8) replaces it with signed requests, per-agent scope/limits/spending caps, full audit log, and a public `accepted_platforms` declaration in `/.well-known/ucp`.

## Timeline

The storefront ships **dual-mode** for **180 days** so existing deployments don't break:

| Day       | What changes                                                                       | What you should do                                                     |
| --------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 0 (today) | Both flows work. Legacy bearer logs `[auth] DEPRECATED ...` warning on every call. | Read this doc.                                                         |
| 30        | Same as day 0.                                                                     | Generate keys for your active agents. Test signed requests in staging. |
| 90        | Deprecation log severity bumps from `console.warn` to `console.error` in dev mode. | Cut over production agents.                                            |
| 180       | `AGENT_API_KEYS` env var is **ignored**. Legacy bearer requests get 401.           | Remove `AGENT_API_KEYS` from your `.env`.                              |

The 180-day clock starts from **the day this storefront version is deployed to your environment**, not from when this file was committed.

## What does "signed requests" mean?

> **Updated for UCP M5 (2026-12):** signed requests are RFC 9421 HTTP message signatures, and agents are identified by their UCP profile origin. The custom `UCP-Signature` / `UCP-Timestamp` / `UCP-Nonce` scheme described in earlier versions of this file is gone. Full contract: [`docs/agent-request-signing.md`](./docs/agent-request-signing.md).

Each request to a UCP endpoint carries the agent's profile URL and an RFC 9421 signature:

```
UCP-Agent: profile="https://agent.example.com/.well-known/ucp"
Signature-Input: sig1=("@method" "@authority" "@path" "ucp-agent" "content-digest" "content-type");created=1765720800;keyid="platform-2026"
Signature: sig1=:<base64>:
Content-Digest: sha-256=:<base64>:
```

The storefront:

1. Looks up the agent whose `profile_origin` equals the origin of the `UCP-Agent` profile URL in the **agent registry** — either Payload CMS (when deployed) or the `AGENT_REGISTRY_JSON` env var. Unknown origins get `403 profile_not_trusted` before anything is fetched.
2. Fetches the agent's profile and takes the signing key named by `keyid` from its `keys[]` (2026-08-25) or `signing_keys[]` (2026-04-08); ES256 required, ES384 and Ed25519 accepted.
3. Verifies the signature over method, authority, path, query, the agent headers and the body digest.
4. Enforces the agent's `scope`, `spending_limit`, and `rate_limit` from the registry.
5. Logs the call to `agent-activity` (Payload) or stdout.
6. If above `APPROVAL_THRESHOLD_CENTS`, creates a pending approval and returns 202 instead of paying.

## 5-step migration

### Step 1 — Get the agent's profile origin

The agent platform (OpenAI, Google, Anthropic, Microsoft, or your own) publishes its UCP profile, with its public signing keys, at `https://<platform>/.well-known/ucp`. You only need the **origin** (`https://<platform>`) — no key exchange: keys are read from the profile, so the platform can rotate them without you.

A custom agent needs its own https origin serving a UCP profile with an ES256 key in `keys[]` (or `signing_keys[]` for 2026-04-08). `node scripts/generate-signing-keys.mjs` prints an ES256 JWK you can adapt.

### Step 2 — Decide on storage: Payload or env

**Option A — Payload (recommended for production):**

Once your Payload deploy ships (Algaweb Phase 2), copy `payload-collections/Agents.ts` into Payload's `payload.config.ts`, deploy, and add agents through the admin UI. The merchant gets a visual list with suspend/reactivate buttons.

**Option B — Env JSON (works today):**

Add the agents to `.env`:

```env
AGENT_REGISTRY_JSON=[
  {
    "id": "openai-chatgpt-prod",
    "display_name": "ChatGPT (production)",
    "platform": "openai",
    "status": "active",
    "profile_origin": "https://chatgpt.com",
    "scope": ["catalog.read","cart.create","cart.update","checkout.create","checkout.complete"],
    "spending_limit": { "per_session_cents": 50000, "per_day_cents": null, "per_month_cents": null },
    "rate_limit": { "requests_per_minute": 60, "sessions_per_day": 1000 },
    "contact_email": "abuse@openai.com",
    "created_at": "2026-05-11T00:00:00Z",
    "updated_at": "2026-05-11T00:00:00Z"
  }
]
```

(Single line for env — pretty-printed here only for clarity.)

### Step 3 — Verify the signed flow works

In a staging environment, ask the agent to send a signed request. The storefront responds with a normal 2xx and **does not** emit the `[auth] DEPRECATED` warning that legacy bearer triggers.

Check the activity log:

```bash
# stdout (works without Payload)
docker logs storefront 2>&1 | grep '\[agent-log\]'
```

You should see one entry per request with `agent_id`, `action`, `status`, `duration_ms`.

### Step 4 — Cut over production

Update each agent's deployment to send signed requests instead of bearer tokens. The storefront accepts both during the dual-mode window — there's no flag day, agents migrate independently.

When the last agent is on the new flow, you'll stop seeing `[auth] DEPRECATED` warnings in the storefront logs.

### Step 5 — Remove `AGENT_API_KEYS`

After day 180 the env var is ignored. Removing it earlier (once all agents are on signed requests) is safe — legacy bearer requests will start getting 401 and the agents will know they need to migrate.

## What if I don't migrate?

After day 180:

- Bearer tokens in `Authorization: Bearer <key>` get 401.
- The agent platform sees the storefront refuse traffic and either complains to you or stops sending agents.
- Your audit log loses entries for the failed calls but the deployment is otherwise unaffected.

## Questions

- **Q: Does this affect customer OAuth2 flows?** No. OAuth2 (where a user grants an agent customer-scoped access) is a separate auth path and is unchanged. Phase B7 added an `agent_id` JWT claim that ties the OAuth client to a registered agent — opt-in via `OAUTH_CLIENT_AGENT_MAPPING`, not required.
- **Q: What about the MCP transport?** MCP tools at `/mcp` use the same `verifyAgentRequest` middleware once they're migrated (currently still on the legacy path).
- **Q: Can I keep AGENT_API_KEYS forever?** No — the Day 180 cutover is hard. The legacy code path will be deleted from the storefront codebase.
- **Q: Where do I report bugs in this migration?** GitHub issues on the storefront repo, or email Algaweb directly.

---

## Note: Phase F (MCP Apps) does NOT require a migration

The MCP Apps surface added in Phase F (May 2026) is purely additive — tools that previously returned plain JSON still return plain JSON to clients that don't understand `_meta.ui`. Specifically:

- Older MCP clients that ignore unknown `_meta.*` fields keep working (JSON-RPC mandates that tolerance).
- Hosts that _do_ understand MCP Apps render the tool result in a sandboxed iframe instead of a JSON dump — the underlying tool call response is unchanged.
- The `wrapAsData(...)` BEGIN/END delimiter wrapping is also additive — it sits inside the existing `text` content block and parses fine as plain text.

If a deployment ever needs to roll back the Apps surface (host crashes on an unknown `_meta` key, etc.), set `MCP_APPS_ENABLED=false` and restart. See [`docs/mcp-apps-spec-pinning.md`](./docs/mcp-apps-spec-pinning.md) §4 for the escape-hatch details. No migration steps required.

---

## Note: security review 2026-12 — operator-visible changes

The `fix/security-review-2026-12` branch (see [`docs/CODE_REVIEW_2026-12-13.md`](./docs/CODE_REVIEW_2026-12-13.md)) keeps the UCP (`2026-04-08`) and ACP (`2026-01-30`) wire formats unchanged. A few things do behave differently for operators and integrators:

**At deploy time**

- **Legacy agent IDs changed.** An `AGENT_API_KEYS` caller is now `legacy-bearer:<first 16 hex of sha256(key)>` instead of `legacy-bearer:<first 8 key characters>`. Carts, approvals and returns created by a legacy key _before_ the deploy return 404 afterwards, and that key's rate and spend counters start from zero. Carts are short-lived; deploy outside peak hours. Signed (registry) agents are not affected.
- **Set `TRUSTED_IP_HEADER` in production when you are not behind Cloudflare** (for example `x-real-ip` set by your nginx/Traefik). Without it the per-IP rate limits (OAuth, register, set-password, draft, revalidate) trust `cf-connecting-ip` / `x-real-ip` / `X-Forwarded-For`, which a client can spoof.
- **`NEXT_PUBLIC_STOREFRONT_URL` must be set in production.** Password-reset, sign-up confirmation and account-deletion links now accept only a `redirectUrl` on the storefront's own origin; with the variable unset they fall back to `http://localhost:3000` (logged once as an error).
- **Image hosts are derived at build time** from `NEXT_PUBLIC_SALEOR_API_URL`, `NEXT_PUBLIC_MEDIA_CDN_ORIGIN` and `PAYLOAD_API_URL`. The Dockerfile passes them as build args; other build pipelines must provide them too.
- **`/api/draft` is closed until `DRAFT_MODE_SECRET` is set.** CMS preview links must carry `?secret=` or the `x-draft-secret` header. `GET /api/revalidate` also accepts the secret in an `x-revalidate-secret` header — prefer it over the query string.
- Optional: `OAUTH_CLIENT_SCOPES` (JSON `{ "client_id": ["profile", "checkout"] }`) narrows a client's scopes. Clients not listed keep all scopes.

**For agents and integrators**

- **`/mcp` checks transport credentials.** A request without credentials still gets the public catalog tools. A request with an invalid or expired `Authorization: Bearer`, or a bad signature, now gets 401/403 on every method — before, the header was ignored. Cart, checkout and order tools act only on objects that the calling agent (or OAuth customer) created.
- **Keyless MCP Apps relays** (iframe calls without `api_key`) work in production only with `MCP_TRUST_TRANSPORT=true` behind an authenticating proxy. Even then they can act only on carts bound to the shared `AGENT_API_KEYS` agents, never on a registry agent's or an OAuth customer's.
- **Agent webhook and profile URLs:** `https` on the default port only. Every resolved address is checked when the connection is made, and redirects are not followed. `UCP_WEBHOOK_ALLOWED_HOSTS` now only _narrows_ the hosts allowed; it no longer switches the internal-address checks off.
- **Checkout completion** is once-only per checkout. If the payment outcome is unknown, retries return 409 for up to 30 minutes unless Saleor reports the checkout as paid. A high-value approval is single-use and tied to the amount and cart contents.
- **Full-order refunds** (`original_payment`) are once-only per order. If Saleor's refund state cannot be read, the endpoint returns 502 instead of refunding blind.
- `/api/auth/set-password` no longer sets cookies or returns the Saleor token in its JSON body; the UI already redirects to sign-in.

---

## Note: MCP dual-era + shared commerce core (branch `feat/mcp-dual-era-channel-core-impl`, 2026-12)

Plan: [`docs/specs/README.md`](./docs/specs/README.md). Changes that integrators and operators can see:

**MCP protocol revisions (`/mcp`)**

- `/mcp` now serves MCP **2026-07-28** (stateless: `server/discover`, per-request `_meta` envelope, `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name` headers) **and 2025-11-25** (`initialize`) from the same URL. Existing 2025-era clients need no change.
- 2025-era responses are now framed as a single-event SSE stream (`content-type: text/event-stream`, `event: message` / `data: {…}`) instead of a bare JSON body. Both framings are valid Streamable HTTP; MCP SDK clients accept either. Hand-written `curl`/scripted clients that did `JSON.parse(body)` must read the `data:` line (see `docs/mcp-apps-readme.md` §5.1). 2026-07-28 responses are plain JSON.
- `GET` and `DELETE` on `/mcp` (2025 session operations) answer `405` in stateless mode.
- Each MCP request logs one `[mcp-telemetry]` line (era, method, tool, HTTP status; no client identifiers). `MCP_TELEMETRY=off` disables it.

**MCP endpoint split (`/mcp` + `/mcp/shop`) — breaking for MCP agents that buy**

- `/mcp` is now the **public catalog** only: `search_products`, `list_categories`, `get_category_products`, `get_product_detail`, `compare_products`, `get_collections`, `get_store_info`, plus the product MCP Apps views. It reads no credentials at all; an `Authorization` header there is ignored (it no longer causes a 401).
- Carts, checkout, payment and orders moved to **`/mcp/shop`** (`create_checkout`, `get_checkout`, `cancel_checkout`, `get_cart`, `get_order`, and the app-only `*_full`, `update_checkout`, `update_cart_line`, `complete_checkout`). Credentials are required at the HTTP layer: `Authorization: Bearer <OAuth access token | AGENT_API_KEYS key>` or a signed UCP request. Without valid credentials the answer is `401` with `WWW-Authenticate: Bearer … resource_metadata="<origin>/.well-known/oauth-protected-resource/mcp/shop"`; a suspended/revoked agent gets `403`.
- **The `api_key` tool argument is gone** from every tool. Agents that passed `api_key` must send the same key as a Bearer header to `/mcp/shop` instead. MCP Apps hosts must re-send the connection's transport credentials for iframe-relayed calls (they no longer work keyless).
- **`MCP_TRUST_TRANSPORT` is removed** (operators: delete it from the environment). There is no keyless "trusted transport" identity any more, so carts created through it are not reachable; they expire normally.
- **`complete_checkout` requires `idempotency_key`** (8–200 chars, e.g. a UUID). A retry with the same key returns the first completed result without charging again; the same key on another checkout returns `idempotency_conflict`; a retry while the first call runs returns `in_progress`.
- Commerce tool calls now go through the same guard chain as the REST routes (`runGuarded`): per-agent rate limits, and `sessions_per_day` counted per checkout ID like UCP/ACP. Every call writes one activity-log entry (`action: mcp.<tool>`).
- Until anonymous carts are decided (spec step 5, open decision), the product-detail view served from `/mcp` hides its "add to cart" button (the payload carries `cartAvailable: false`); it is shown on `/mcp/shop`.
- The idempotency record of `complete_checkout` is scoped per agent **and** per customer, so two customers of one OAuth client never share a key.
- Commerce tool failures are now error results (`isError: true`, JSON `{error, code}` with `code` such as `upstream_error`, `invalid_input`, `not_found`) instead of plain `Error: …` text. `create_checkout` and `update_cart_line` cap `quantity` at 10 000, like the REST routes.

**OAuth discovery and resource-bound tokens (MCP step 6)**

- New public discovery documents: `/.well-known/oauth-authorization-server` (RFC 8414) and `/.well-known/oauth-protected-resource/mcp/shop` (RFC 9728). MCP hosts find them from the `401` challenge on `/mcp/shop`.
- **OAuth tokens for `/mcp/shop` must be requested for it**: send `resource=<origin>/mcp/shop` (RFC 8707) on `/oauth/authorize`. The token request may repeat the same `resource` but cannot add or change it: the audience is fixed when the customer authorizes. The token then carries `aud` and is accepted **only** on `/mcp/shop`; it keeps the `aud` across refreshes. An OAuth token without `aud` gets the `401` challenge on `/mcp/shop`. Agent API keys and signed requests are not affected.
- **UCP/ACP REST is unchanged for existing tokens** (no `aud`). A token bound to `/mcp/shop` is rejected there (`401`), so a client that uses both channels needs two authorizations.
- An unknown `resource` is `invalid_target` (consent `400`, token `400`), as is a token-request or refresh `resource` that differs from the one authorized (including one when none was authorized).
- The authorization response now includes `iss` (RFC 9207, equal to the metadata `issuer`). Clients that check `iss` compare it against the discovered issuer; others can ignore it.
- **Operators:** the issuer and resource identifiers derive from `NEXT_PUBLIC_STOREFRONT_URL` (else the request origin). In production it **must be set** to the public `https` origin: if it is missing or plain http, the metadata routes answer `500` instead of publishing a document derived from the request's Host header.
- Client ID Metadata Documents (CIMD) are not supported yet (open decision); clients stay registered through `OAUTH_CLIENTS`. **Superseded by phase 2 below: CIMD is supported.**

**Returns: per-order lock released correctly for ID aliases (core step 6)**

- `POST /api/ucp/rest/orders/:id/return` sent with an alias of the order ID (Saleor decodes IDs leniently, e.g. a trailing `=`) used to leave the per-order lock held after the request finished, so the next return for that order got `409 conflict` until the lock expired. The lock is now released under the canonical ID it was taken under. No other change to the returns API; the durable refund marker (`order-refund:<orderId>`) and its semantics are unchanged.

**UCP discovery profile (M1) — `GET /.well-known/ucp`**

The profile now claims only what the store serves today and validates against the official UCP `2026-04-08` profile schema (vendored under `src/lib/channels/ucp/v2026-04-08/schemas`). Integrators that read these members must adapt:

- **`accepted_platforms` is removed.** The agent allow-list (with public keys) is no longer published; the registry still enforces it. Ask the operator to register your agent instead of looking yourself up in the profile.
- **The `transport: "mcp"` service entry is removed.** `/mcp` serves this store's own MCP tools, not UCP's MCP binding (planned for M7). Only the `rest` service at `/api/ucp/rest` is advertised. Its `schema` URL is now the spec's `…/services/shopping/rest.openapi.json` (was `…/openapi.json`, which does not exist).
- **Capabilities:** only spec-defined IDs are advertised: `dev.ucp.shopping.checkout`, `.fulfillment`, `.discount`, `.cart`. `dev.ucp.shopping.catalog`, `.returns` and `.loyalty` are gone from the profile **and from the `ucp.capabilities` block of every UCP REST response** (negotiation reads the same list). The catalog, returns and loyalty routes themselves are unchanged.
- **`signing_keys[]` entries are Ed25519 JWKs** (`kid`, `kty: "OKP"`, `crv: "Ed25519"`, `x` = raw key base64url, `use: "sig"`, `alg: "EdDSA"`). The pre-M1 members `algorithm: "ed25519"` and `public_key` (standard base64) are still included as extra JWK members, so existing response verifiers keep working; they will be removed with M5 (RFC 9421 signatures). Switch to `x`.
- `request_signing` is unchanged and stays until M5.
- **Superseded by M5 below:** `algorithm`, `public_key` and `request_signing` are gone.
- **Caching:** the response carries a strong `ETag` (SHA-256 of the body) next to `Cache-Control: public, max-age=3600`; send `If-None-Match` to get `304 Not Modified`. The `ETag` changes whenever the profile changes (e.g. a signing-key rotation).

## Note: WebMCP, CIMD and ext-apps 2.1 (branch `feat/webmcp-cimd`, 2026-12)

**OAuth: Client ID Metadata Documents (MCP step 6, rest)**

- An MCP host that is **not** in `OAUTH_CLIENTS` can now use an https URL as `client_id` (draft-ietf-oauth-client-id-metadata-document, checked against -03 of November 2026). The server fetches the document at that URL (5 KB, 5 s, no redirects, no private addresses, `Content-Type` must be `application/json` or `application/*+json`), checks it and caches it (1 h by default, per Cache-Control between 60 s and 24 h; `no-store` documents are kept for 60 s). A cached document keeps serving for up to 1 h past its window while the client's host is down or over its lookup budget; failures are never cached.
- Not accepted as `client_id`: a URL on the store's own origin (`NEXT_PUBLIC_STOREFRONT_URL`), a host with a trailing dot, and — unless `OAUTH_CIMD_ALLOWED_HOSTS` is set — shared-content hosts where the path, not the host, names the publisher (raw.githubusercontent.com, gist, jsDelivr, unpkg, esm.sh, storage.googleapis.com, S3 path-style, Dropbox, Pastebin).
- **Scopes:** a CIMD client may be granted `profile checkout orders` by default — not `addresses` (write access to the customer's address book). `OAUTH_CIMD_DEFAULT_SCOPES` changes the default; an `OAUTH_CLIENT_SCOPES` entry for the `client_id` URL overrides it. The consent page lists only the scopes that will be granted.
- Such clients are **public**: `token_endpoint_auth_method` must be `none` (or absent). `/oauth/token` and `/oauth/revoke` accept them **without** `client_secret`, and answer `invalid_client` if they send one (or an `Authorization` header). PKCE (S256) is required as before. Without `refresh_token` in the document's `grant_types` the token response has no `refresh_token` and refresh is `unauthorized_client`.
- Redirect URIs must be listed in the document and match exactly; a loopback `http://127.0.0.1|[::1]|localhost` redirect matches with any port. Allowed: https, http on loopback, and private-use schemes in reverse-domain form.
- The consent page shows such clients as **unverified**: the headline names the `client_id` host, not the name the document gives; it shows the full `client_id` URL and where the approval goes (host with any non-default port), and warns for a local app or any redirect host other than the `client_id` host itself. The stated name loses symbols that could pose as trust marks (✓, emoji, enclosing marks) and stacks of combining marks. A `logo_uri` is fetched only from a plain https URL (no query, default port) and counts against that host's lookup budget.
- Fetch-level failures (blocked address, HTTP status, size, content type, timeout) are reported as one message, "metadata document could not be retrieved"; the detail goes to the server log.
- `OAUTH_CLIENT_SCOPES` and `OAUTH_CLIENT_AGENT_MAPPING` can be keyed by the `client_id` URL like any other client id.
- **Token endpoint rate limits:** the per-IP limit (60/min) is checked first. The per-client limit (120/min) now applies only to registered (confidential) clients, after the client is known; public CIMD clients have none, because one `client_id` is shared by every user of that host and anyone could spend its budget.
- **Registered clients are unchanged** and take precedence (a registered id can never be a URL, as the `OAUTH_CLIENTS` format splits on `:`). The token endpoint now checks `client_id` first and reports a missing secret of a registered client with the same `invalid_client` error as before.
- Discovery (`/.well-known/oauth-authorization-server`): `client_id_metadata_document_supported: true`; `token_endpoint_auth_methods_supported` and `revocation_endpoint_auth_methods_supported` are `["client_secret_post", "none"]`.
- **Operators:** `OAUTH_CIMD_ENABLED=false` turns CIMD off (discovery then reverts to `false` / `client_secret_post` only); `OAUTH_CIMD_ALLOWED_HOSTS=claude.ai,vscode.dev` accepts only those hosts. Behind a proxy set `TRUSTED_IP_HEADER`: the per-IP limit on metadata lookups (20/min) uses it.

**Storefront: same-origin BFF and WebMCP page tools**

- New JSON endpoints for the storefront's own pages under `/api/storefront/<channel>/`: `catalog/search?q=`, `catalog/products/<slug>`, `catalog/categories`, `store`, `cart` (GET, POST `{variantId, quantity?}`), `cart/lines/<lineId>` (PATCH `{quantity}`, DELETE) and `checkout` (303 to the checkout). They are **not an integration API**: requests from another site are refused (`403`; `Origin` / `Sec-Fetch-Site` checked), writes need `Content-Type: application/json` with a body of at most 2 KB (`413` beyond, also for chunked bodies), and they are rate limited per IP and per cart. They act on the visitor's own cart cookie only; carts created by agents (UCP/MCP) are not reachable through them.
- **Quantity cap:** a cart line holds at most **100** units through the storefront (PDP button, cart drawer, cart page, BFF). Agent channels keep their own cap (10 000).
- **Server Action signatures changed** (only matters for code derived from this template): `deleteCartLine(channel, lineId)`, `updateCartLineQuantity(channel, lineId, quantity)` (`src/ui/components/cart/actions.ts`), `deleteLineFromCheckout({ lineId, channel })` (`src/app/[channel]/(main)/cart/actions.ts`). `findOrCreate` / `create` were removed from `src/lib/checkout.ts`; use `src/lib/channels/storefront/session.ts`.
- **WebMCP** is off by default. `NEXT_PUBLIC_WEBMCP_ENABLED=true` (build time) registers eight page tools on `document.modelContext` in browsers that have it; `WEBMCP_ORIGIN_TRIAL_TOKENS` (build time) adds the origin-trial meta tags. Per-store token registration and renewal: `docs/MAINTENANCE.md`. Nothing changes in browsers without WebMCP.

**MCP Apps: `@modelcontextprotocol/ext-apps` 2.1.0**

- No change for hosts or agents: same resources, same `_meta.ui`. The views opt out of the SDK's new WebMCP bridge, so an MCP Apps view never exposes tools of its own.

## Note: UCP 2026-08-25 and spend cap (branch `feat/ucp-2026-08-25`, 2026-12)

**Spending cap of OAuth clients without a registered agent**

- An OAuth client that is not mapped to a registered agent — a CIMD client (https `client_id`) or an `OAUTH_CLIENTS` entry without `OAUTH_CLIENT_AGENT_MAPPING` — may now complete checkouts of at most **200 000 minor units of the channel currency per session** (2 000 CZK; was 1 000 000, i.e. 10 000 CZK). Larger carts are refused before any payment is attempted, like any other spending-cap refusal.
- **Operators:** `OAUTH_UNREGISTERED_SESSION_CAP_MINOR` sets the cap per store. The unit is the channel currency's minor unit, so a USD store that keeps the default allows 2 000 USD — set it explicitly for non-CZK stores. `0` means such clients cannot pay; an invalid value falls back to the default.
- Registered agents (registry records, and OAuth clients mapped to one) keep their own `spending_limit`. `AGENT_API_KEYS` callers are unchanged.

**UCP wire: checkout, cart, catalog on the spec (M2–M4) — breaking**

The custom UCP API is replaced outright (owner decision R1, no legacy routes). `/api/ucp/rest` serves exactly the 13 operations of `services/shopping/rest.openapi.json`, in both releases:

- `POST /checkout-sessions`, `GET`/`PUT /checkout-sessions/{id}`, `POST …/{id}/complete`, `POST …/{id}/cancel`; `POST /carts`, `GET`/`PUT /carts/{id}`, `POST /carts/{id}/cancel`; `POST /catalog/search`, `POST /catalog/lookup`, `POST /catalog/product`; `GET /orders/{id}` (M6).
- **Removed:** `PATCH /checkout-sessions/{id}` (use `PUT`, full replacement), `PATCH`/`DELETE /carts/{id}`, the cart line sub-routes (`/carts/{id}/lines…`), `POST`/`DELETE /carts/{id}/loyalty` (promo codes are `discounts.codes`, the `dev.ucp.shopping.discount` extension), `GET /catalog/search`, `GET /catalog/products/{slug}`, `GET /catalog/categories` (categories stay a search filter).
- **Every operation needs `UCP-Agent: profile="https://…"`.** The store fetches the platform profile (https, public address, no redirects, 128 KiB, cached ≥ 60 s), picks the version and intersects capabilities. Errors: `invalid_profile_url` (400), `profile_unreachable` (424), `profile_malformed` and `version_unsupported` (422); a platform without the operation's root capability gets a 200 `error_response` with `capabilities_incompatible`.
- **Bodies are the spec's:** `line_items[{item:{id}, quantity}]`, `buyer`, `fulfillment.methods[]` (destinations, `groups[].selected_option_id`), `payment.instruments[]`, integer minor units, `messages[]` with JSONPath. Responses carry the `ucp` envelope of the negotiated version (`ucp.version`, `ucp.capabilities`, `ucp.payment_handlers`); there is no top-level `checkout_session` or `error`. Protocol errors are flat `{code, content}` bodies with the HTTP status; business outcomes are HTTP 200 with `messages[]` (or `error_response` when there is no resource).
- **`Idempotency-Key`** is honoured on every mutating operation and required on complete and cancel (48 h replay window, keyed per agent + customer + operation; a different body with the same key is `409`).
- **Completion:** the instrument's `handler_id` picks a chargeable handler from `ucp.payment_handlers`; only tokenized credentials are accepted (`credential.token`). A decline is `payment_failed` at `$.payment`; a spending limit or merchant approval is `requires_escalation` with the storefront `continue_url`. A completed checkout is an immutable read model: `GET` and a repeated complete return the same order without charging again.
- **Carts:** a cart is converted with `cart_id` on create checkout (the checkout id is the cart id; a second conversion returns the same checkout).
- **Discovery:** `/.well-known/ucp` is the 2026-08-25 profile and lists 2026-04-08 in `supported_versions` (`/.well-known/ucp/2026-04-08`); both carry strong `ETag`s. The `UCP_VERSION` env var is gone: the served versions are fixed in code (`src/lib/channels/ucp/versions.ts`). 2026-04-08 is dropped 90 days after Google publishes its 2026-08-25 guides (R2).

**Signatures: RFC 9421 replaces the custom scheme (M5) — breaking**

- **Agents → store:** `UCP-Signature`, `UCP-Timestamp` and `UCP-Nonce` are no longer read; a request that sends only them is treated as unauthenticated (`401`). Sign with RFC 9421 instead (`Signature-Input`, `Signature`, `Content-Digest`), covering `@method`, `@authority`, `@path`, `@query` when there is a query, `content-digest` and `content-type` when there is a body, and `idempotency-key`, `ucp-agent`, `signature-agent` when sent. Keys come from the agent's own profile (`UCP-Agent: profile="…"`). Replay protection is the signed `Idempotency-Key`. Contract and reference code: `docs/agent-request-signing.md`.
- HTTP message signatures are accepted on UCP endpoints (`/api/ucp/rest/*`, and `/mcp/shop` when the request is signed) only. ACP accepts OAuth and API keys, as before.
- **Registry:** agents are matched by the new `profile_origin` field (https origin of their profile URL). `public_key` is deprecated and ignored. Add `profile_origin` to each signed agent in Payload or `AGENT_REGISTRY_JSON`; a signature from an unregistered origin gets `403 profile_not_trusted`.
- **Open onboarding (opt-in):** `UCP_OPEN_ONBOARDING=true` lets an unregistered origin through as `anonymous-ucp:<origin>` with catalog and cart scopes only, no spending, 30 requests/min. Checkout completion can never be granted to it.
- **OAuth on UCP:** a buyer token used on a UCP endpoint must belong to the platform named in `UCP-Agent`: the mapped agent's `profile_origin`, or a CIMD client's `client_id` origin, must equal the profile origin. Registered OAuth clients without an agent mapping get `403` on UCP. `AGENT_API_KEYS` stay accepted and unbound (B9 timeline).
- **Store → agents:** responses carry RFC 9421 `Signature-Input`/`Signature` over `@status` (+ `content-digest`, `content-type`), signed with the store's **ES256** key. `UCP-Signature` is gone. Checkout completion is always signed; other mutating operations by default (`UCP_SIGN_RESPONSES=mutating`; `all` or `required` = completion only). Agent webhooks are signed the same way over `@method @authority @path` + `ucp-agent content-digest content-type`.
- **Profile:** `keys[]` / `signing_keys[]` now list the ES256 key first (`kty: "EC"`, `crv: "P-256"`, `alg: "ES256"`); an Ed25519 key, if configured, is published after it but not used to sign. The extra members `algorithm` and `public_key` and the `request_signing` block are removed.
- **Operators:** set `UCP_SIGNING_KEY_ES256` (private P-256 JWK as JSON; `node scripts/generate-signing-keys.mjs`). It is **required in production**; dev and test generate an ephemeral key. `UCP_SIGNING_PRIVATE_KEY`/`_PUBLIC_KEY`/`_KEY_ID` (Ed25519) are now optional and only published. `@authority` is checked against `NEXT_PUBLIC_STOREFRONT_URL`, so it must be the public origin agents call.

**Orders: `dev.ucp.shopping.order` and order webhooks (M6) — breaking**

- The profile now advertises `dev.ucp.shopping.order`. `GET /api/ucp/rest/orders/{id}` speaks the UCP wire: `UCP-Agent` is required, the platform must negotiate the order capability (else `capabilities_incompatible`), and the body is the UCP order (`line_items[].quantity` `{original, total, fulfilled}` with derived `status`, `fulfillment.expectations` / `events`, `adjustments`, `totals`, `checkout_id`, `permalink_url`, `label`). The old `{ ucp, order }` envelope is gone.
- **Who may read an order:** the platform that completed its checkout, or the buyer through identity linking (OAuth token with `dev.ucp.shopping.order:read` whose e-mail placed the order) from any platform. Without a buyer token, any other order — and an unknown one — gets the same `401 identity_required` (see identity linking below); with a buyer token, the same `not_found` business error (HTTP 200 `error_response`). Agent-level callers can now read the orders they placed (before, REST required a buyer token).
- **Order webhooks:** a platform that wants order events declares `"dev.ucp.shopping.order": [{ "version": "…", "config": { "webhook_url": "https://…" } }]` in its profile. When it completes a checkout, that URL (https, public address) is recorded for the new order; the store then POSTs the full order snapshot: "order created" right after completion, and again on every later Saleor order event. Headers: `Webhook-Id` (UUID per event), `Webhook-Timestamp` (unix seconds), `UCP-Agent` naming the store's profile, RFC 9421 signature (covers `webhook-id` and `webhook-timestamp`). Retries: 5 attempts with exponential backoff within one invocation; there is no durable queue.
- **Returns left the UCP surface** (owner decision R3; UCP has no returns capability): `POST /api/ucp/rest/orders/{id}/return` and `GET …/return/{returnId}` are removed. The returns service and its double-refund guards stay in the commerce core; refunds made in Saleor show up as order `adjustments`. A vendor extension is an open decision.
- **Operators:** subscribe the Saleor webhook (`/api/webhooks/saleor`) to `ORDER_CREATED`, `ORDER_UPDATED`, `ORDER_FULFILLED`, `ORDER_CANCELLED`, `ORDER_EXPIRED`, `ORDER_PAID`, `ORDER_FULLY_PAID`, `ORDER_REFUNDED`, `ORDER_FULLY_REFUNDED` and `ORDER_RETURN_REQUESTED`; only subscribed events reach platforms. The order read uses public Saleor fields only (no staff token needed).

**Identity linking: `dev.ucp.common.identity_linking` (M6) — breaking for OAuth on UCP**

- The profile advertises identity linking. Its only hard gate (`config.scopes`) is `dev.ucp.shopping.order:read`: Get Order on the buyer's orders. Checkout, cart and catalog stay open to agent-authenticated platforms.
- **Discovery:** RFC 9728 metadata for the UCP REST endpoint at `/.well-known/oauth-protected-resource/api/ucp/rest` (`resource` = the profile's REST `endpoint`, `authorization_servers` = the store origin; 404 while UCP is off). RFC 8414 `scopes_supported` gains the standard UCP scope tokens: `dev.ucp.shopping.checkout:manage`, `dev.ucp.shopping.cart:manage`, `dev.ucp.shopping.order:read`, `dev.ucp.shopping.order:manage`, `dev.ucp.shopping.catalog.search:read`, `dev.ucp.shopping.catalog.lookup:read`. They appear on the consent screen and are allowed by default for metadata-document clients; `OAUTH_CLIENT_SCOPES` / `OAUTH_CIMD_DEFAULT_SCOPES` narrow them as before.
- **Audience:** a token used on a UCP endpoint must carry `aud` = the UCP REST endpoint (`https://<store>/api/ucp/rest`). An authorization for UCP scope tokens without a `resource` parameter gets that audience automatically (UCP platforms send none); `resource=https://<store>/api/ucp/rest` also works. **Breaking:** tokens without an audience (legacy scopes `profile checkout orders addresses`) are refused on UCP with `401 identity_required`; they keep working on ACP. Re-link with UCP scopes.
- **Errors:** an unusable buyer token (malformed, expired, wrong audience, revoked) on any UCP operation is `401` with `WWW-Authenticate: Bearer realm="<issuer>", error="invalid_token", resource_metadata="…"` and an `error_response` with `identity_required` (its `ucp.version` is the current release: authentication runs before negotiation). Get Order without a buyer token for an order the platform did not complete: the same without `error`. A valid buyer token without the order scope: `403` `insufficient_scope` with `scope="dev.ucp.shopping.order:read"`. Every UCP `401` now names the issuer as `realm` (was `realm="ucp"`).
- **Buyer token on a signed request:** the platform keeps its own operation scopes (a token consented for order history no longer takes checkout away); the buyer's records (`order.read`, `order.return`, `customer.*`) need the buyer's consent on top. A token without a signature still acts only within what the buyer consented to.
- **Revocation:** revoking a refresh token at `/oauth/revoke` now ends its whole grant — every access token and every rotated refresh token issued from the same authorization (tokens carry a grant id `gid`). Revoking an access token ends its grant too. Tokens minted before this change carry no grant id: their access tokens only expire (≤ 1 h).

**UCP MCP binding and clean-up (M7)**

- **New: the UCP MCP binding at `/api/ucp/mcp`** (`services/shopping/mcp.openrpc.json`, both UCP releases, MCP revisions 2026-07-28 and 2025-11-25), and the profile's `dev.ucp.shopping` service lists it again as `transport: "mcp"` next to `rest`. `tools/list` returns the 13 spec tools (`create_checkout` … `get_product`) without credentials. A `tools/call` authenticates like REST (RFC 9421 signature over the JSON-RPC body, OAuth with the UCP REST endpoint as audience, or an agent key) and runs the same operation: `arguments.meta["ucp-agent"].profile` is the platform profile (a `UCP-Agent` header, if sent, must name the same), `meta["idempotency-key"]` the idempotency key (required for `complete_checkout`, `cancel_checkout`, `cancel_cart`), `id` the resource, and `checkout` / `cart` / `catalog` the payload. Business outcomes are results with the UCP body as `structuredContent`; protocol errors are JSON-RPC errors with the HTTP status (`-32001` negotiation, `-32600` digest, `-32602` invalid params, `-32000` auth/conflict/rate). The store's own MCP server (`/mcp`, `/mcp/shop`) is unchanged.
- **Removed:** `POST /api/ucp/rest/payment-mandates` (the MPP mandate skeleton; off unless `MPP_ENABLED`, not a UCP operation — its spec home would be the `dev.ucp.common.payment.ap2_mandate` extension).
- **Approval polling** (`GET /api/ucp/rest/approvals/{id}`, the `approval_url` that MCP store tools and ACP return) keeps its path and body except the `ucp` member, which is no longer sent.
- Payment handler entries keep `version: "2026-04-08"` (the handler declaration version) in both profiles; it no longer follows an env var.
- **Operators:** `UCP_CONFORMANCE_MODE=true` is for the conformance suite only (`scripts/ucp-conformance/run.sh`); never set it in a deployment. It is ignored unless `NEXT_PUBLIC_STOREFRONT_URL` is a loopback origin.
- **Hardening after the adversarial review:** platform profiles must be served as JSON; discovery fetches are budgeted per origin (`UCP_PROFILE_FETCHES_PER_ORIGIN_PER_MINUTE`, default 30) as well as overall (`UCP_PROFILE_FETCHES_PER_MINUTE`, now 300); required signature components must be covered without parameters, and `web-bot-auth` signatures need `created` and `expires`. A checkout that was charged but not placed can no longer be changed or canceled — completing it is the only way forward — and `complete_checkout` replays only terminal outcomes for a repeated `Idempotency-Key`.
