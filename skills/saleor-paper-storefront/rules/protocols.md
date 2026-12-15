# Skill rule: agentic commerce protocols (ACP + UCP)

> **Scope:** anything under `src/lib/channels`, `src/app/api/(ucp|acp)/`, `src/app/.well-known/ucp/`, `src/app/api/webhooks/saleor/`, `src/lib/channels/mcp/`, or any task touching how AI agents (ChatGPT, Gemini, MCP-compatible) talk to this storefront.
>
> **Status:** UCP `2026-08-25` with `2026-04-08` served side by side, spec-conformant (M1–M7, December 2026). Plan, decisions and deviations: `docs/specs/ucp-2026-08-25.md`. ACP is experimental and frozen (`docs/specs/acp-2026-04-17.md`).

---

## When this rule applies

Use this rule when:

- adding/modifying any route under `/api/ucp/rest/*`, `/api/ucp/mcp`, `/api/acp/*`, `/.well-known/ucp`, `/api/webhooks/saleor`
- changing the UCP profile (capabilities, services, payment handlers, signing keys)
- changing how cart, checkout, order, or catalog data is mapped to/from Saleor
- handling agent-supplied `context` (intent, buyer_preferences, session_id)
- working on signed responses or signature verification

Skip this rule for storefront UI work, Payload integration, or pure Saleor admin operations — those have their own rules.

---

## Architecture in 60 seconds

```
src/lib/commerce                # shared core: services (cart, checkout, catalog, orders), runGuarded, identity
src/lib/channels
├── shared/                     # used by ACP, MCP and UCP
│   ├── types.ts                # ProtocolMoney, UcpContext, UcpTotals (ACP/MCP internal shapes)
│   ├── money.ts / address.ts   # toMinorUnits, Saleor ↔ protocol address
│   ├── response.ts             # signedJsonResponse, signedProtocolDisabled (non-UCP-operation routes)
│   ├── signing.ts              # ES256 store key, RFC 9421 response signing
│   ├── route-handler.ts        # routeAuthFrom / guardOperationFor (used by ACP withAcpRoute)
│   ├── payment-handlers.ts     # payment handler registry (Stripe SPT, Link, stablecoin, MPP)
│   ├── agent-webhooks.ts       # signed outbound webhooks (UCP order events)
│   └── *-mapper.ts             # Saleor → ACP / MCP shapes
├── acp/                        # frozen ACP: withAcpRoute + product feed mapper
└── ucp/
    ├── operations.ts           # the 13 spec operations — the ONLY place a UCP route / MCP tool is defined
    ├── route.ts                # pipeline: body limits + Content-Digest → auth → negotiation → idempotency → runGuarded
    ├── negotiate.ts            # UCP-Agent parsing, version + capability intersection, negotiation errors
    ├── platform-profile.ts     # SSRF-safe platform profile fetch + cache
    ├── identity.ts             # OAuth scopes / audience for identity linking
    ├── registry.ts             # capability registry (profile and negotiation read the same list)
    ├── profile.ts              # /.well-known/ucp business profile
    ├── mcp.ts                  # MCP binding at /api/ucp/mcp
    ├── errors.ts               # transport errors vs. error_response / messages[]
    ├── versions.ts             # served versions (current + previous)
    ├── checkout/ cart/ catalog/ order/   # parse + serialize the wire format
    └── v2026-08-25/, v2026-04-08/        # per-version fulfillment + vendored schemas
```

**Routes:**

| Path                                                                            | Purpose                                                        |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `GET /.well-known/ucp`, `GET /.well-known/ucp/2026-04-08`                       | Discovery profiles (NOT signed — bootstrap of trust)           |
| `POST /api/ucp/rest/checkout-sessions`, `GET/PUT …/{id}`, `POST …/{id}/complete | cancel`                                                        | Checkout operations |
| `POST /api/ucp/rest/carts`, `GET/PUT …/{id}`, `POST …/{id}/cancel`              | Cart operations                                                |
| `POST /api/ucp/rest/catalog/search                                              | lookup                                                         | product`            | Catalog operations |
| `GET /api/ucp/rest/orders/{id}`                                                 | `get_order`                                                    |
| `POST /api/ucp/mcp`                                                             | The same 13 operations as MCP tools                            |
| `GET /api/ucp/rest/approvals/{id}`                                              | B6 approval polling for MCP/ACP — not a UCP operation          |
| `/api/acp/*`                                                                    | Frozen ACP (behind `ACP_ENABLED`)                              |
| `POST /mcp`, `POST /mcp/shop`                                                   | Storefront MCP server (public catalog / authenticated shop)    |
| `POST /api/webhooks/saleor`                                                     | Saleor order events → context propagation + UCP order webhooks |

---

## Hard rules

### 1. Edge-runtime safety in signing.ts

`src/lib/channels/shared/signing.ts` MUST NOT import from `node:crypto`. UCP/ACP routes deploy to edge runtimes (Vercel Edge, Cloudflare Workers) where Node crypto is unavailable. Use `globalThis.crypto.subtle` only. The keygen script (`scripts/generate-signing-keys.mjs`) is the only place where `node:crypto` is allowed — it runs on Node.

### 2. Signing — never `/.well-known/ucp`

UCP operations sign through the pipeline in `ucp/route.ts` (`UCP_SIGN_RESPONSES`: `mutating` by default, `complete_checkout` always). Other agent routes (`/api/acp/*`, `/approvals/{id}`) use `signedJsonResponse(data, init?)` from `response.ts`. Do NOT sign `/.well-known/ucp` (cacheable, bootstrap of trust comes from HTTPS), sitemap, llms.txt, or the product feed.

Signatures follow RFC 9421 (`Signature-Input` + `Signature`, with `Content-Digest` per RFC 9530), signed with the store's ES256 key. Agents verify against the JWK in `keys[]` (2026-08-25) / `signing_keys[]` (2026-04-08) of the profile. Contract: `docs/agent-request-signing.md`.

### 3. Adding a capability

Add the definition to `CAPABILITY_DEFS` in `src/lib/channels/ucp/registry.ts` (spec path per version, schema path, `extends` for extensions). The profiles and negotiation both read that list, so what is advertised is what is served — only add a capability once the wire format and tests for it exist. Vendor its schemas under `v*/schemas/` (keep `SOURCE` current) and validate every response with `validateUcp(version, schema, body)`.

### 4. Saleor metadata key naming for agent context

Per Phase A7 plan, agent context lives under bare keys (no `ucp.` prefix):

- `intent` — free-form string, max 500 chars
- `buyer_preferences` — JSON-stringified, max 2000 chars after stringify
- `agent_session_id` — opaque string

Use the helpers in `context-mapper.ts` (`validateContext`, `contextToMetadataInput`, `extractContextFromMetadata`) — never read/write these keys directly.

### 5. UCP wire shapes come from the vendored schemas

The UCP serializers (`ucp/checkout/serialize.ts`, `cart/`, `catalog/`, `order/`) emit the shape of the negotiated version; tests validate them against `v*/schemas/`. `UcpTotals` in `shared/types.ts` is the ACP/MCP internal shape — do not reuse it on the UCP wire.

### 6. Money: always pass through `toMinorUnits`

Saleor returns decimal amounts. `toMinorUnits({amount, currency})` converts to integer cents and uppercase-normalizes the currency. Never multiply by 100 inline — JPY/KRW are zero-decimal, KWD/BHD are three-decimal.

### 7. Don't expose admin Saleor mutations through MCP or the protocols layer

The protocols layer is for buying. Anything that mutates products, channels, staff, vouchers, etc. must NOT be reachable via `/api/ucp/*`, `/api/acp/*`, or any MCP tool. Use `executeAuthenticatedGraphQL` with `SALEOR_APP_TOKEN` server-side only, behind admin-scoped routes.

### 8. Go through the commerce core

UCP operations call `src/lib/commerce/services/*` inside `runGuarded` (scope, spend cap, rate limit, activity log) — never Saleor directly from a route. Ownership (`ownsCheckout` / `ownsOrder`) is checked in the operation; a non-owner gets `not_found`.

---

## Adding a UCP operation — checklist

The spec defines exactly 13 operations, and all of them exist. A new one only arrives with a new spec release.

1. Add a `UcpOperationDef` to `src/lib/channels/ucp/operations.ts` (operation name from the spec, action, scope, root capability, `mutating`, idempotency, signing).
2. Add the REST route as one line: `export const POST = withUcpOperation(MY_OPERATION);` — no logic in route files.
3. Add the tool to `UCP_MCP_TOOLS` in `ucp/mcp.ts` so the MCP binding serves it.
4. Business outcomes go into `messages[]` / `error_response` (`errors.ts`); never return a top-level `error` key from a UCP route.
5. Test both versions and both transports; validate every body against the vendored schema.

---

## Common gotchas

- **Edge runtime warning:** if you see `node:crypto` errors at build/deploy, you've leaked a Node-only import into an edge route. Hunt down the import chain.
- **Verify signatures, don't measure them:** tests sign and verify with `src/lib/http/http-signatures.ts` (RFC 9421 vectors in `__tests__/lib/http/`). ES256 signatures are 64 bytes (r‖s), not DER.
- **Saleor pagination is cursor-based.** UCP catalog search passes the Saleor cursor through the spec `pagination` object. Don't try to emulate `page=N`.
- **UCP carts and checkout sessions both wrap a Saleor `Checkout`.** A cart is marked as such in metadata (`cart/state.ts`); `create_checkout` with a cart id converts it. Don't merge the two operation groups.
- **Webhook intent propagation needs `SALEOR_APP_TOKEN`.** Without it the propagation silently logs+skips. The order is otherwise unaffected.

---

## Testing

UCP: `__tests__/lib/channels/ucp/` (wire, negotiation, errors, registry) and `__tests__/app/api/ucp/` (REST routes per operation group, MCP binding) run against a fake Saleor and validate against the vendored schemas. Conformance against the upstream suite: `scripts/ucp-conformance/run.sh` (known failures in `expected-failures.json`). Shared mappers: `__tests__/lib/protocols/`.

```bash
pnpm exec vitest run __tests__/lib/channels/ucp __tests__/app/api/ucp __tests__/lib/protocols
```
