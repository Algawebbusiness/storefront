# Channel architecture — shared commerce core + thin channel adapters

Status: steps 1–8 implemented on `feat/mcp-dual-era-channel-core-impl` (see the status notes under §6). Written 2026-12-14 against branch
`chore/deps-update-2026-12` (commit `2a10a049`). Execute **after**
`fix/security-review-2026-12` is merged (see [Dependencies](#dependencies)).

Audience: an implementer agent. Read this before any of the protocol specs in this
folder — they all assume the module layout defined here.

## 1. Goal

One catalog in Saleor, many sales channels served by this one application. A new channel
must cost an adapter, not a new copy of the checkout logic.

Channels fall into two families with different shapes:

| Family                             | Channels                                                                | Shape                                                                                                                |
| ---------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| **Interactive** (request → answer) | UCP, ACP, MCP server + MCP Apps, WebMCP                                 | An agent calls an operation; we run a use case against Saleor and serialize the result in the channel's wire format. |
| **Feed** (catalog → document)      | Google Merchant Center, Heureka, Zboží.cz, Glami, OpenAI product feed … | We walk the catalog and emit a file or push a delta. No agent identity, no cart.                                     |

Feed channels are **out of scope** for implementation now. Section 7 only defines the
hook points so that the refactor done for the interactive channels leaves room for them.

## 2. Current state (verified in code)

```
src/lib/protocols/
  shared/      36 modules: Saleor queries, domain rules, wire mappers, auth, limits
  ucp/         capabilities.ts, profile-builder.ts, types.ts
  acp/         product-mapper.ts, route-handler.ts, types.ts
  handlers/    payment handler registrations (Stripe SPT, Link wallet, MPP, stablecoin)
src/app/api/ucp/rest/**   20 route files
src/app/api/acp/**         5 route files
src/mcp-server/**          McpServer factory + 12 model tools + app-only tools
src/mcp-apps/**            iframe views (React, built by scripts/build-mcp-apps.mjs)
```

Problems that make every new channel expensive:

1. **Use cases live in route handlers.** "Create checkout → set email → set shipping
   address → set billing address → write agent binding → refetch" is written three
   times: `src/app/api/ucp/rest/checkout-sessions/route.ts`,
   `src/app/api/acp/checkout/route.ts`, `src/mcp-server/tools/checkout.ts`. The three
   copies already differ (the ACP copy writes metadata before the email update, the MCP
   copy writes no agent binding at all — review finding SEC-04).
2. **Wire shape leaks into "shared".** `shared/checkout-mapper.ts` returns
   `ProtocolCheckout`, which is neither the UCP nor the ACP wire format but is sent on
   the wire by both. `shared/types.ts` defines `UcpTotals` and `UcpContext`.
   `shared/cart-mapper.ts` returns `UcpCart`. There is no channel-neutral model, so a
   protocol version bump means editing "shared" code and silently changing the other
   protocol.
3. **Inverted dependency.** Protocol routes import the Saleor client from
   `@/mcp-server/saleor-client`. The MCP server is a channel; the core must not depend
   on it.
4. **Guard chain duplicated.** `shared/route-handler.ts` (`withUcpRoute`) and
   `acp/route-handler.ts` (`withAcpRoute`) are the same 90 lines with different error
   envelopes. MCP tools have no guard chain (SEC-04).
5. **Three catalog walkers.** `src/app/api/products/feed.json/route.ts`,
   `src/app/api/acp/products/feed/route.ts` and `src/app/sitemap.ts` each paginate the
   whole catalog with their own GraphQL query and an unbounded `while (hasNextPage)`
   (review finding QUAL-04 item 5).
6. **Version is a global constant.** `UCP_VERSION` in `ucp/capabilities.ts` is read at
   module load; there is no way to answer one request at one version and the next at
   another, which both UCP (`supported_versions`) and ACP (`API-Version`) require.

## 3. Target layout

```
src/lib/commerce/                    ← the shared core. No protocol names in here.
  model/                             canonical, channel-neutral types
    money.ts  product.ts  cart.ts  checkout.ts  order.ts  return.ts
    message.ts  policy.ts  link.ts  principal.ts
  saleor/                            the only place that knows GraphQL
    client.ts                        (moved from src/mcp-server/saleor-client.ts)
    catalog.queries.ts  checkout.queries.ts  order.queries.ts  return.queries.ts
    map-*.ts                         Saleor node → canonical model
  services/                          use cases; take a Principal, return a model or a CommerceError
    catalog.ts    search · lookup · getProduct · listCategories · iterateCatalog
    cart.ts       create · get · replace · cancel
    checkout.ts   create · get · update · complete · cancel
    orders.ts     get · listEvents
    returns.ts    request · get
  identity/                          who is calling and what they may do
    principal.ts  authenticate.ts  registry.ts  ownership.ts  scopes.ts
    limits.ts  approvals.ts  idempotency.ts  activity-log.ts  outbound-fetch.ts
  payments/                          payment handler registry + PSP calls
  guard.ts                           runGuarded(): the one guard chain

src/lib/channels/                    ← thin adapters. One folder per channel.
  ucp/
    v2026-08-25/  serialize.ts  parse.ts  profile.ts  errors.ts
    v2026-04-08/  serialize.ts  parse.ts  profile.ts  errors.ts
    negotiate.ts  http-signatures.ts  route.ts (withUcpRoute)
  acp/
    v2026-04-17/  serialize.ts  parse.ts  discovery.ts  errors.ts
    route.ts (withAcpRoute)
  mcp/
    server.ts  tools/*.ts  apps/**   (moved from src/mcp-server)
  webmcp/
    tools.ts  register.tsx  bff-contract.ts
  feeds/                             (later — see section 7)
```

Rules the layout enforces:

- `src/lib/commerce/**` imports nothing from `src/lib/channels/**`, `src/app/**` or any
  protocol SDK. Enforce with an ESLint `no-restricted-imports` rule (the repo already
  runs ESLint 10; add the rule in `eslint.config.mjs`).
- A channel adapter does exactly three things: **parse** the wire request into a service
  input, **call** one service, **serialize** the result. No Saleor calls, no limits, no
  ownership checks in adapters.
- Route files under `src/app/api/**` shrink to: pick adapter, call it.

### 3.1 Canonical model (the contract every adapter maps from)

All money is integer minor units plus an ISO 4217 code. Do not carry decimal amounts
past `commerce/saleor/map-*.ts`.

```ts
// commerce/model/money.ts
export interface Money {
	amount: number;
	currency: string;
} // minor units

// commerce/model/checkout.ts
export type TotalKind = "subtotal" | "items_discount" | "discount" | "fulfillment" | "tax" | "fee" | "total";
export interface TotalLine {
	kind: TotalKind;
	amount: number;
	label?: string;
}

export interface LineItem {
	id: string; // Saleor CheckoutLine id
	variantId: string;
	productId: string;
	sku: string | null;
	title: string;
	imageUrl?: string;
	productUrl?: string;
	quantity: number;
	unitPrice: Money;
	totals: TotalLine[];
}

export type CheckoutState =
	| "incomplete" // missing data the agent can supply
	| "needs_buyer" // must hand off to a human (approval gate, 3DS, sign-in)
	| "ready" // can be completed
	| "completing"
	| "completed"
	| "canceled";

export interface Checkout {
	id: string;
	state: CheckoutState;
	currency: string;
	lineItems: LineItem[];
	totals: TotalLine[];
	buyer?: Buyer;
	shippingAddress?: Address;
	billingAddress?: Address;
	fulfillment: { options: FulfillmentOption[]; selectedOptionId?: string };
	messages: Message[]; // typed errors / warnings / info with JSONPath-like `path`
	links: Link[]; // terms, privacy, returns — legally required by UCP and ACP
	policies: Policy[];
	continueUrl: string;
	expiresAt?: string;
	order?: { id: string; number: string; permalinkUrl: string };
	agentContext?: Record<string, unknown>;
}
```

The typed-list totals (`TotalLine[]`) is deliberate: both UCP (`totals: [{type, amount}]`,
<https://ucp.dev/2026-08-25/specification/shopping/checkout/>) and ACP
(`Total { type, display_text, amount }`,
`spec/2026-04-17/json-schema/schema.agentic_checkout.json` in
<https://github.com/agentic-commerce-protocol/agentic-commerce-protocol>) use that
shape, and it is the shape MCP Apps views and feed exports can derive anything else from.
The current `UcpTotals` (`subtotal_cents`, …) matches neither spec.

`CheckoutState` is the neutral state machine; each adapter maps it to its own enum
(UCP: `incomplete | requires_escalation | ready_for_complete | complete_in_progress |
completed | canceled`; ACP 2026-04-17 has eleven values). Keep the mapping tables in the
adapter, next to the version they belong to.

### 3.2 Principal — one identity object for every channel

```ts
// commerce/model/principal.ts
export interface Principal {
	channel: "ucp" | "acp" | "mcp" | "webmcp" | "storefront";
	agent: AgentIdentity; // registry record (existing type)
	customer?: { userId: string; email: string; saleorToken: string }; // OAuth-linked buyer
	authMethod: "http-signature" | "oauth" | "api-key" | "session-cookie" | "anonymous";
	protocolVersion?: string; // negotiated per request
	platformProfileUrl?: string; // UCP-Agent profile, already SSRF-checked
}
```

`AgentAuthSuccess` (today in `shared/auth.ts`) becomes a `Principal`. WebMCP calls come
from the shopper's own browser: `channel: "webmcp"`, `authMethod: "session-cookie"` (or
`"anonymous"`), `agent` = a built-in registry record `webmcp-browser` with catalog + cart
scopes only.

### 3.3 The one guard chain

```ts
// commerce/guard.ts
export async function runGuarded<T>(
	principal: Principal,
	op: {
		action: string;
		scope: AgentScope;
		resourceId?: string;
		amountCents?: () => Promise<number | null>;
		idempotencyKey?: string;
		bodyDigest?: string;
	},
	fn: () => Promise<T>,
): Promise<GuardOutcome<T>>;
```

Order inside: scope → rate limit → (money ops) atomic spend reservation → idempotency
lookup → `fn` → commit/rollback reservation → store idempotent result → activity log.
`GuardOutcome` is a discriminated union (`ok | forbidden | rate_limited |
idempotency_conflict | idempotency_in_flight | replayed`); each adapter turns it into its
own error envelope. `withUcpRoute` and `withAcpRoute` become ~20-line wrappers that build
a `Principal`, call `runGuarded`, and format errors. MCP tool handlers call `runGuarded`
directly — this is what closes SEC-04 structurally rather than tool by tool.

### 3.4 Errors

Services never throw for business outcomes. They return

```ts
export type CommerceError =
	| { kind: "not_found"; resource: "checkout" | "cart" | "order" | "product" }
	| { kind: "invalid_input"; path: string; reason: string }
	| { kind: "out_of_stock"; lineItemId?: string; available?: number }
	| { kind: "payment_declined"; recoverable: boolean; reason?: string }
	| { kind: "needs_buyer"; reason: "approval" | "3ds" | "sign_in"; continueUrl: string }
	| { kind: "upstream"; message: string }; // Saleor failure; never leak raw text
```

Adapters own the translation: UCP puts most of these in `messages[]` with HTTP 200
(business outcomes) and reserves 4xx for protocol errors; ACP uses a flat
`{type, code, message, param}` body; MCP returns `isError: true` tool results.

`not_found` is also what ownership failures return — never reveal that a resource exists
(this is the existing behaviour of `ownsOrder`; keep it).

## 4. What the security branch already gives us

`fix/security-review-2026-12` fixes findings from `docs/CODE_REVIEW_2026-12-13.md`. Do
**not** re-plan these; move the fixed code into the core unchanged.

| Finding        | Fix on the security branch                                                  | Where it lands in the new layout                                               |
| -------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| SEC-01, SEC-03 | ownership guards on cart/checkout routes, customer-bound ownership          | `commerce/identity/ownership.ts`; called from services, not routes             |
| SEC-02, SEC-05 | SSRF-safe fetch for `UCP-Agent` profile and webhook URLs                    | `commerce/identity/outbound-fetch.ts`; the only way adapters fetch remote URLs |
| SEC-06         | atomic spending caps (reserve/commit), `$amount` on `transactionInitialize` | `commerce/identity/limits.ts`; invoked by `runGuarded`                         |
| SEC-08         | suspended/revoked agent rejected on OAuth path                              | `commerce/identity/authenticate.ts`                                            |

Not listed as covered by that branch, and therefore picked up by the specs here:
SEC-04 (MCP tools without identity → `mcp-2026-07-28.md`), SEC-07 (double refund →
`returns` service, section 6 step 6), SEC-12 (nonce TTL → removed entirely when UCP moves
to RFC 9421 + idempotency keys, see `ucp-2026-08-25.md`), SEC-09 (token redaction in
`agent-log.ts` → step 3 below). **Before starting, diff the merged branch against this
table**; if a finding was fixed there after all, delete the corresponding task instead of
redoing it.

## 5. Version handling pattern (used by UCP and ACP)

A protocol version is a **folder of pure functions**, selected per request:

```ts
// channels/ucp/negotiate.ts
export const UCP_VERSIONS = { "2026-08-25": v20260825, "2026-04-08": v20260408 } as const;
export const UCP_CURRENT: keyof typeof UCP_VERSIONS = "2026-08-25";
export function selectUcpVersion(
	platformVersion: string | undefined,
): { ok: true; version: UcpVersionModule } | { ok: false; supported: string[] };
```

Each version module exports the same interface (`parseCreateCheckout`,
`serializeCheckout`, `serializeError`, `buildProfile`, …). Rules:

- Version modules never import each other. Share code through `commerce/model` only. If
  two versions serialize a type identically, a small `channels/ucp/common.ts` helper is
  fine, but the day they diverge you copy, you do not branch on a version string.
- Removing an old version is `git rm -r v2026-04-08` plus one line in the registry.
- Every version folder has a `fixtures/` directory of request/response JSON taken from
  the upstream spec examples, validated in tests against the upstream JSON Schema of
  that version.

## 6. Refactor plan — PR-sized steps

Do these in order. Steps 1–4 change no behaviour and no wire output; prove it with the
existing test suite (`pnpm test:run`, 60 test files under `__tests__/`).

| #   | PR                                | What                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Done-check                                                                                                                                                                         |
| --- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Move the Saleor client            | `src/mcp-server/saleor-client.ts` → `src/lib/commerce/saleor/client.ts`. Leave a re-export at the old path with `/** @deprecated */`. Move `shared/*-queries.ts` to `commerce/saleor/*.queries.ts` the same way.                                                                                                                                                                                                                                             | `pnpm exec tsc --noEmit && pnpm lint && pnpm test:run` green; `git grep "mcp-server/saleor-client" src/lib src/app` returns only the re-export.                                    |
| 2   | Canonical model + Saleor mappers  | Add `commerce/model/*` and `commerce/saleor/map-checkout.ts`, `map-product.ts`, `map-order.ts`. Pure functions, unit-tested with the Saleor fixtures already used by `__tests__/lib/protocols/shared/*-mapper.test.ts`. No caller yet.                                                                                                                                                                                                                       | New tests pass; coverage for every `TotalKind`, zero-decimal currency (JPY) and three-decimal currency (KWD) via existing `shared/money.ts` helpers.                               |
| 3   | Identity package                  | Move `shared/{auth,agent-registry*,ownership,limits,approvals,idempotency,agent-log,url-guard,abuse-detection}.ts` to `commerce/identity/` with re-exports. Introduce `Principal` and make `verifyAgentRequest` return it (keep the old field names as getters until step 5). Extend `scrubPii` to redact `token`, `payment_token`, `client_secret`, `password`, `api_key`, `credential`, `instruments` unless the security branch already did (SEC-09).     | Existing `auth.test.ts`, `limits*.test.ts`, `approvals.test.ts`, `agent-log.test.ts` pass unchanged; one new test asserts a `payment` object never appears in a `request_summary`. |
| 4   | `runGuarded`                      | Implement `commerce/guard.ts`. Re-implement `withUcpRoute` and `withAcpRoute` on top of it.                                                                                                                                                                                                                                                                                                                                                                  | `route-handler.test.ts` and `acp-guard.test.ts` pass unchanged; the two wrappers are each under 40 lines.                                                                          |
| 5   | Checkout + cart services          | Implement `commerce/services/{cart,checkout}.ts` (create/get/update/complete/cancel) returning the canonical model. Port the orchestration out of the UCP route files first; have the route call the service and feed the result to the **existing** mapper through a temporary `canonicalToLegacyProtocolCheckout()` shim so the wire output stays byte-identical. Then switch the ACP routes and MCP checkout tools to the same services.                  | Existing route tests pass unchanged. `git grep -c "saleorQuery" src/app/api` drops to 0 for checkout/cart routes. MCP `create_checkout` now writes the agent binding (new test).   |
| 6   | Catalog, orders, returns services | Same move for catalog (search/lookup/product/categories), orders and returns. Returns service must hold the SEC-07 fix: persistent `return:done:<orderId>` record in `KvStore`, refund state checked in Saleor before `orderRefund`, per-line quantity validated. Add `iterateCatalog()` — an async generator with a hard page cap (`CATALOG_MAX_PAGES`, default 500) — and switch `sitemap.ts`, `api/products/feed.json` and `api/acp/products/feed` to it. | One GraphQL catalog-walk query remains (`git grep -c "products(channel" src` = 1). New test: second concurrent return for the same order is rejected after the lock is released.   |
| 7   | Import boundary lint              | Add `no-restricted-imports` so `src/lib/commerce/**` cannot import `@/lib/channels/**`, `@/app/**`, `@modelcontextprotocol/*`. Delete the deprecated re-exports from steps 1 and 3.                                                                                                                                                                                                                                                                          | `pnpm lint` green; `git grep "@deprecated" src/lib/protocols src/mcp-server` empty.                                                                                                |
| 8   | Move adapters                     | `src/lib/protocols/{ucp,acp}` → `src/lib/channels/{ucp,acp}`, `src/mcp-server` → `src/lib/channels/mcp`. Pure moves; update `scripts/build-mcp-apps.mjs`, `vitest.config.ts`, `knip.config.ts`, `tsconfig.json` paths, and the doc references in `docs/mcp-apps-*.md`, `docs/agent-*.md`, `AGENTS.md`, `CLAUDE.md`.                                                                                                                                          | Full verification line from `docs/MAINTENANCE.md` passes: `pnpm generate:all && pnpm build:mcp-apps && pnpm exec tsc --noEmit && pnpm lint && pnpm test:run && pnpm build`.        |

**Status (branch `feat/mcp-dual-era-channel-core-impl`):**

- **Step 5: done.** The services are `src/lib/commerce/services/checkout.ts` (ownership-checked loads, create, buyer/address/delivery/promo updates, metadata), `checkout-completion.ts` (the money path, moved from `protocols/shared/checkout-completion.ts`) and `cart.ts` (line operations).
  - **Callers.** They are used by:
    - every UCP cart and checkout-session route;
    - the ACP checkout routes;
    - the MCP cart, checkout and complete tools.
  - **No `saleorQuery` left** in those files.
  - **Shim.** The chosen shim, `canonicalToLegacyProtocolCheckout(snapshot)`, returns the Saleor snapshot that the service result carries next to the canonical `Checkout`. It guarantees byte-identical wire output; a reverse mapping (canonical → Saleor) could not.
  - **Payment.** The payment credential stays in the adapter: `completeCheckout` takes a `charge` function, and the routes and MCP tool close over `processStripePayment`.
  - **Tests.** Existing route tests pass unchanged.
- **Step 6: done.** New services `catalog.ts`, `orders.ts`, `returns.ts` (+ `return-records.ts`, moved from `protocols/shared/return-mapper.ts`).
  - **Callers.** UCP `catalog/*`, UCP and ACP `orders/[id]`, UCP `orders/[id]/return`, the MCP catalog tools and `get_order`(+`_full`). No `saleorQuery` left in them. Catalog/order snapshots carry the canonical `Product`/`Category`/`Order`; shims `canonicalToLegacyProtocolProduct/Category/Order` keep the wire output byte-identical. The lightweight MCP card/detail selections (`commerce/saleor/product-card.queries.ts`) have no canonical mapping yet.
  - **SEC-07.** Already fixed on the security branch; the service keeps all three guards. The durable marker is `order-refund:<orderId>` (not renamed to `return:done:`, so markers from earlier deployments still count), Saleor's `totalRefunded`/`totalRefundPending` is read before `orderRefund` (fail closed), per-line quantities are summed and capped. Fixed on the way: the per-order lock was released under the caller's ID spelling, leaking it for aliases. Not added: a cap on units across several pending partial returns (partial returns don't refund automatically; would change behaviour).
  - **`iterateCatalog`.** `iterateCatalog(fetchPage, { label, maxPages? })` is the single bounded walk (async generator). Cap stays at 100 pages × 100 = 10 000 products (code review D14), overridable by `CATALOG_MAX_PAGES`; the 500 suggested above is not adopted until a sitemap index exists. Sitemap and both feeds walk through it.
  - **Query count.** `git grep -c "products(channel" src` stays at 9: the three walkers keep their own field selections and fetch caching (sitemap: slug + updatedAt with `next.revalidate`; feeds: full variants), and the remaining hits are the category product counts, the UCP catalog search/detail and two codegen `.graphql` files. Reaching 1 needs the `CatalogProduct` superset query from §7, which changes what the sitemap fetches; that is the feed-channel work.
  - **Boundary.** `commerce/identity/request-signing.ts` now holds the request-verification primitives (`parseSignatureHeader`, `buildSigningString`, `sha256Hex`, `verifyDetached`), so nothing under `src/lib/commerce` imports `protocols/`, `mcp-server/`, `app/` or `@modelcontextprotocol/*`.
- **Step 7: done.** `eslint.config.mjs` has a `no-restricted-imports` block for `src/lib/commerce/**` that rejects `@/lib/channels/**`, `@/lib/protocols/**`, `@/mcp-server/**`, `@/app/**`, relative paths escaping into those, and `@modelcontextprotocol/*` (type imports included).
  - **Shims removed.** All deprecated re-exports from steps 1, 3, 5 and 6 are deleted: the old `protocols/shared/*` identity and query paths, `checkout-access`, `return-mapper`, the request-signing re-exports in `signing.ts`/`response.ts`, `mcp-server/saleor-client`, and `shared/money` (callers use `decimalToMinor`/`normalizeCurrency` from `commerce/model/money`). Importers and `vi.mock` paths point at the canonical modules.
  - **Kept.** The temporary `canonicalToLegacy*` shims inside `commerce/services` (they disappear when the adapters map from canonical), plus unrelated `@deprecated` markers in `src/lib/graphql.ts`, `src/lib/utils.ts` and the MCP Apps bridge's `sendMessage`.
  - **Tests.** The alias-parity test for `toMinorUnits`/`fromMinorUnits` went with the aliases; the remaining money tests use the canonical names.
- **Step 8: done.** Pure `git mv`: `src/lib/protocols/{ucp,acp}` → `src/lib/channels/{ucp,acp}`, `src/mcp-server` → `src/lib/channels/mcp`.
  - **`protocols/shared`.** Moved as a whole to `src/lib/channels/shared` (protocol mappers, signed responses, route handlers, payment, agent webhooks), together with `protocols/handlers` → `channels/handlers`. `src/lib/protocols` no longer exists, so every adapter lives under `src/lib/channels` and the core under `src/lib/commerce`.
  - **Config.** `scripts/build-mcp-apps.mjs`, `vitest.config.ts`, `knip.config.ts`, the tsconfigs and `next.config.js` needed no change: they reference `src/mcp-apps`, which did not move. `serve-html` resolves the bundles from `process.cwd()`. Updated: imports and `vi.mock` paths, `src/mcp-apps/src/bridge.ts`, `channels/mcp/index.ts`'s `package.json` import, `.github/workflows/dependency-watch.yml`, and path references in `AGENTS.md`, `CLAUDE.md`, `docs/MAINTENANCE.md`, `docs/agent-*.md`, `docs/mcp-apps-*.md` (not the frozen spec snapshot) and `skills/**/protocols.md`. Historical references to deleted files are left as written.
  - **Tests** stay where they were (`__tests__/lib/protocols/**`, `__tests__/mcp-server/**`); only their import paths changed.

After step 8 the protocol specs can proceed independently of each other. Steps 1–4 are
enough to start `mcp-2026-07-28.md`; step 5 is required before `webmcp.md` and
`ucp-2026-08-25.md`; step 6 before the UCP catalog milestone.

Effort: **L** in total (steps 1–4 ≈ M, steps 5–8 ≈ M).

## 7. Hook points for feed channels (not implemented now)

What the refactor above must leave in place so a feed channel is a small adapter later:

1. **`iterateCatalog(opts)`** (step 6) is the single catalog walker. Signature to keep
   stable:

   ```ts
   iterateCatalog(opts: { channel: string; locale?: string; pageSize?: number;
                          updatedAfter?: Date }): AsyncGenerator<CatalogProduct>
   ```

   `CatalogProduct` must already carry what feed targets require even if no interactive
   channel uses it: `gtin`, `mpn`, `brand`, category **path** (not just leaf name),
   per-variant `price`/`listPrice`/`availability`/`stockQuantity`, `weight`, all media,
   `condition`, and a `raw.attributes` map so a target-specific mapper can read
   attributes we did not model.

2. **`FeedTarget` interface** (define the type in step 6, implement nothing):

   ```ts
   export interface FeedTarget {
   	id: string; // "google-merchant", "heureka-cz", …
   	contentType: string; // application/xml, text/tab-separated-values, application/x-ndjson
   	head?(ctx: FeedContext): string;
   	item(product: CatalogProduct, ctx: FeedContext): string | null; // null = skip + report
   	tail?(ctx: FeedContext): string;
   	validate?(product: CatalogProduct): FeedIssue[]; // missing GTIN, bad category…
   }
   ```

   A generic route `src/app/feeds/[target]/route.ts` streams
   `head + items + tail` from `iterateCatalog`. Streaming, not buffering: the current
   feeds build the whole catalog in memory.

3. **Per-target attribute mapping lives in Saleor, not in code.** Reserve the metadata
   namespace `feed.<target>.<field>` on products/categories (e.g.
   `feed.heureka-cz.categorytext`, `feed.google-merchant.google_product_category`).
   Nothing reads it yet; reserving the convention now avoids a migration.

4. **Freshness.** `src/app/api/webhooks/saleor/route.ts` and `/api/revalidate` already
   receive product events. Feed routes should use `"use cache"` with a tag per target so
   the existing revalidation path can invalidate them. For push-style targets (ACP Feed
   API `PATCH /feeds/{id}/products`, changelog 2026-04-17 in the ACP repo) the same
   webhook is the trigger for a delta push; leave a single `onCatalogChange(productIds)`
   function in `commerce/services/catalog.ts` that today only revalidates cache tags.

5. **Feed channels have no `Principal`.** They are public (or protected by a per-target
   token in the URL). Do not route them through `runGuarded`; give them the shared
   `rateLimit()` only.

6. **OpenAI's product feed is a feed channel, not ACP.** As of 2026-12 OpenAI's commerce
   docs describe merchant product data as a file delivered by "manual upload, a hosted
   URL, or SFTP" and do not mention ACP
   (<https://developers.openai.com/commerce/guides/submit-product-feeds.md>, read
   2026-12-14). When feeds are built, `openai-products` is simply another `FeedTarget`
   (JSONL). See `acp-2026-04-17.md` for why this matters for prioritisation.

## Dependencies

- Requires `fix/security-review-2026-12` merged into the base branch.
- No new runtime dependencies. No Saleor schema changes.
- Derived projects (e.g. `algaweb-site`, see `docs/MAINTENANCE.md`) copy code from this
  template; steps 1 and 8 move files and will conflict with any local edits there. Land
  the moves upstream first, then port.

## Acceptance criteria

- No file under `src/app/api/{ucp,acp}/**` or `src/lib/channels/mcp/tools/**` calls
  Saleor directly.
- `src/lib/commerce/**` has no import from a channel, a route, or a protocol SDK (lint
  enforced).
- Adding a hypothetical new UCP version requires touching only
  `src/lib/channels/ucp/<new-version>/**` and one registry line.
- All pre-existing tests pass without edits to their assertions through step 6.
