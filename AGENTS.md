# AI Agent Guidelines for Saleor Storefront

This document provides essential context for AI agents. For detailed task-specific instructions, see the **Skills** below.

---

## Site layer — template vs. shop forks (read first)

Every e-shop is a **git fork of this template** (remote `template`) updated with `git merge template/main`. Shop code lives ONLY in the site layer, so updates merge cleanly. Contract and procedures (Czech): [`docs/SITES.md`](docs/SITES.md).

**Which repo am I in?** `git remote get-url template` succeeds → a **shop fork**. Otherwise → the **template**.

**In a shop fork:**

- Edit only: `src/site/**`, `public/site/**`, `src/app/**/(site)/**` (route groups `(site)` / `(site-*)`), `.github/workflows/site-*.yml`, brand-asset files (favicons, OG images), and `package.json` **additions** (`pnpm add <new-dep>`).
- Never edit core files (`src/lib/**`, `src/ui/**`, `src/app/**` outside `(site)`, `src/messages/*`, `src/styles/brand.css`, `globals.css`, `next.config.js`, `Dockerfile`, template workflows, versions of existing deps). `pnpm site:drift` fails on them in CI.
- Extension points (all via `src/lib/site/*`):
  - `src/site/config.ts`: brand, logo, header nav, footer links, homepage title, default locale, `seo.verification`, `sitemap.entries`, feature switches (OFF-only);
  - `src/site/slots.tsx`: `HomePage`, `HeaderActions`, `RootProviders`, `BodyEnd`, `Header`, `Footer`;
  - `src/site/theme.css` (CSS variables only) and `src/site/site.css` (Tailwind-aware);
  - `src/site/fonts.ts`;
  - `src/site/messages/{cs,en}.json` (deep-merged over core);
  - `src/site/graphql/*.graphql` (prefix `Site`);
  - `src/site/next.config.mjs` (allow-listed keys);
  - `src/site/**/*.test.ts`.
- Need a core change? Promote it to the template as an option with a neutral default (`src/lib/site/types.ts` + `defaults.ts`). A temporary exception goes in `src/site/core-drift-allow.txt` (`<glob>  # reason`).
- Shop-specific notes: `src/site/README.md`.

**In the template:**

- Never modify existing files under `src/site/**` (they belong to the shops). New options get a default in `src/lib/site/defaults.ts` that keeps current behaviour.
- Core code must not import `@/site/*` directly: read it through `src/lib/site/*` (ESLint enforces this).
- Slot/PPR rules: `RootProviders` renders outside Suspense (client component, no cookies/headers/useSearchParams); all other slots render inside one.

```bash
pnpm site:drift                # fork: list/fail core files changed vs template/main
pnpm site:update               # fork: merge template/main, auto-resolve routine conflicts, run full verification
pnpm site:update --verify-only # fork: verification chain only (after resolving conflicts by hand)
pnpm site:update --adopt       # copied shop without shared history: one-time adoption
```

---

## Quick Reference

### Critical Commands

```bash
pnpm run generate           # After ANY src/graphql/*.graphql file change
pnpm run generate:checkout  # After ANY src/checkout/graphql/*.graphql file change
pnpm exec tsc --noEmit      # Type check
pnpm run build              # Full build
pnpm run dev                # Development server
pnpm test                   # Run tests (watch mode)
pnpm site:drift             # Shop forks: fail on core files changed vs template/main
pnpm site:update            # Shop forks: merge template/main + verify
```

### Skills Architecture

Skills are organized in two locations:

| Location                          | Purpose                           | Contents                                                                 |
| --------------------------------- | --------------------------------- | ------------------------------------------------------------------------ |
| `skills/saleor-paper-storefront/` | Project-specific domain knowledge | 13 rules covering caching, PDP, checkout, GraphQL, etc.                  |
| `.agents/skills/`                 | Installed community skills        | Vercel React best practices, composition patterns, web design guidelines |

### When to Use Which Skill

**Project skill** ([`saleor-paper-storefront`](skills/saleor-paper-storefront/SKILL.md)) -- use for all Saleor storefront tasks:

| Task                           | Rule                  |
| ------------------------------ | --------------------- |
| Modifying `.graphql` files     | `data-graphql`        |
| Caching, ISR, webhooks         | `data-caching`        |
| Product detail page (PDP)      | `product-pdp`         |
| Variant/attribute selection    | `product-variants`    |
| Product list filtering/sorting | `product-filtering`   |
| Checkout flow debugging        | `checkout-management` |
| Checkout UI components         | `checkout-components` |
| Creating/styling components    | `ui-components`       |
| Channels, fulfillment & stock  | `ui-channels`         |
| SEO, metadata, OG images       | `seo-metadata`        |
| Investigating Saleor API       | `dev-investigation`   |

**Community skills** (`.agents/skills/`) -- use for generic best practices:

| Task                           | Skill                         |
| ------------------------------ | ----------------------------- |
| Writing React components       | `vercel-react-best-practices` |
| Component composition patterns | `vercel-composition-patterns` |
| UI accessibility/UX review     | `web-design-guidelines`       |

---

## Architecture Overview

### Tech Stack

- **Framework**: Next.js 16 (App Router, Server Components, Server Actions)
- **Language**: TypeScript (strict mode)
- **Styling**: Tailwind CSS with CSS custom properties
- **UI Components**: shadcn/ui pattern (Radix UI primitives)
- **GraphQL**: Saleor API with `graphql-codegen`
- **State**: React Context (cart), Zustand (checkout only)

### Project Structure

```
src/
├── app/                    # Next.js App Router pages
│   ├── [channel]/          # Channel-scoped routes
│   │   └── (main)/         # Main layout (header/footer, + blog/, pages/)
│   ├── api/                # API routes (og/, revalidate/, acp/, ucp/, webhooks/)
│   ├── oauth/              # OAuth2 Authorization Server (authorize, token, userinfo, revoke)
│   └── checkout/           # Checkout flow
├── graphql/                # GraphQL queries (run `pnpm run generate` after changes)
├── gql/                    # AUTO-GENERATED - Do not edit (storefront types)
├── ui/components/          # UI components
│   ├── pdp/                # Product detail page
│   ├── plp/                # Product listing page
│   ├── cart/               # Cart drawer
│   ├── nav/                # Navigation
│   └── ui/                 # Base primitives (Button, Badge, etc.)
├── lib/                    # Utilities
│   ├── seo/                # SEO helpers (JSON-LD, metadata)
│   ├── oauth/              # OAuth2 library (JWT, PKCE, codes, client registry)
│   ├── commerce/           # Shared commerce core: model, identity, guard, services, Saleor client
│   ├── channels/           # Channel adapters (import the core, never the reverse)
│   │   ├── shared/         # Payment handler registry + charge, agent webhooks, signing keys, ACP/MCP mappers
│   │   ├── handlers/       # Payment handlers (Stripe SPT/Link/stablecoin/MPP, conformance mock)
│   │   ├── acp/            # ACP types + product mapper
│   │   ├── ucp/            # UCP 2026-08-25 + 2026-04-08: profile, negotiation, REST + MCP binding, wire formats, vendored schemas
│   │   └── mcp/            # MCP server (public /mcp + authenticated /mcp/shop tools)
│   │       └── apps/       # MCP Apps surface (Phase F): visual ui:// resources + paired-tool helpers
│   ├── payload/            # Payload CMS client (REST API, graceful degradation)
│   └── search/             # Search abstraction
├── mcp-apps/               # Iframe bundles served as ui:// resources (Vite single-file per view)
├── i18n/                   # next-intl config (cs/en)
├── messages/               # Translation files (cs.json, en.json)
└── styles/brand.css        # Design tokens (CSS variables)
```

---

## UCP — Universal Commerce Protocol

Spec-conformant UCP `2026-08-25`, with `2026-04-08` served side by side (plan, decisions and status: [`docs/specs/ucp-2026-08-25.md`](docs/specs/ucp-2026-08-25.md)). Behind `UCP_ENABLED=true`.

- **Discovery:** `/.well-known/ucp` (current release, `supported_versions` → `/.well-known/ucp/2026-04-08`), rendered per request. Services: `rest` (`/api/ucp/rest`) and `mcp` (`/api/ucp/mcp`).
- **Operations:** exactly the 13 of the spec, defined once in `src/lib/channels/ucp/operations.ts`. REST routes are one line over `withUcpOperation(DEF)`; the MCP binding (`ucp/mcp.ts`) dispatches `tools/call` through the same pipeline.
- **Pipeline** (`ucp/route.ts`): body limits + `Content-Digest` → auth (RFC 9421 signature bound to the platform profile origin, OAuth with the UCP resource as audience, registry API key) → negotiation (`negotiate.ts`: `UCP-Agent` / `meta["ucp-agent"]`, SSRF-safe profile fetch, version + capability intersection) → idempotency (per agent + operation) → `runGuarded` (scope, spend cap, rate limit, activity log) → commerce core → wire format (`checkout/`, `cart/`, `catalog/`, `order/`, per-version `v*/fulfillment.ts`).
- **Never** add a route under `/api/ucp` outside `operations.ts`, and never return a top-level `error` key from one — protocol errors are `errors.ts` transport errors, business outcomes `messages[]`.
- **Tests:** every response is validated against the vendored schemas (`validateUcp(version, schema, body)`). Conformance: `scripts/ucp-conformance/run.sh` + `expected-failures.json`.

## MCP Apps — UI hint on tool calls

MCP-Apps-aware hosts (Claude Desktop, VS Code Copilot, Goose, Postman, MCPJam) read `_meta.ui.resourceUri` on tool definitions and render the result inside a sandboxed iframe (`ui://saleor/*.html`). Eleven of the storefront's tools advertise a view today; calling them in such a host swaps the chat from JSON-dump to a real product carousel / cart preview / checkout summary / order receipt.

- Public catalog tools (`search_products`, `get_category_products`, `get_product_detail`, `compare_products`) are model-visible by default.
- Cart and post-pay tools (`get_cart`, `get_checkout`, `get_order`) ship as **paired** — model variant carries no PII; iframe pulls the `_full` sibling (`visibility: ["app"]`) for buyer email + addresses.
- Mutating tools (`update_cart_line`, `update_checkout`, `complete_checkout`) are `visibility: ["app"]` — hidden from `tools/list`, callable only via iframe relay.
- See [`docs/mcp-apps-readme.md`](docs/mcp-apps-readme.md) for the full developer guide and [`docs/mcp-apps-threat-model.md`](docs/mcp-apps-threat-model.md) for the data-class policy.

Emergency rollback: set `MCP_APPS_ENABLED=false` and restart — strips `_meta.ui` from `tools/list` and skips paired `_full` siblings; tools keep functioning as plain JSON.

---

## Environment Variables

```env
# Required
NEXT_PUBLIC_SALEOR_API_URL=https://your-instance.saleor.cloud/graphql/

# Optional
NEXT_PUBLIC_STOREFRONT_URL=   # For canonical URLs and OG images
REVALIDATE_SECRET=            # Manual cache invalidation
SALEOR_WEBHOOK_SECRET=        # Webhook HMAC verification
SALEOR_APP_TOKEN=             # For channels query (server-side only)

# Rate Limiting (for build-time API calls)
SALEOR_MAX_CONCURRENT_REQUESTS=3   # Max parallel requests to Saleor (default: 3)
SALEOR_MIN_REQUEST_DELAY_MS=200    # Min delay between requests in ms (default: 200)
SALEOR_REQUEST_TIMEOUT_MS=15000    # Request timeout in ms (default: 15000)
NEXT_BUILD_RETRIES=1               # GraphQL retries during build (default: 3, use 1 for flaky APIs)

# Channel Configuration (required)
NEXT_PUBLIC_DEFAULT_CHANNEL=       # Your Saleor channel slug (e.g., "default-channel")

# Multi-channel builds (optional) - discovers additional channels at build time
# SALEOR_APP_TOKEN=                # If set, fetches all active channels from API

# Note: Product pages are NOT pre-rendered (all on-demand via ISR) due to Cache Components limitations

# Agentic Commerce Protocols (optional) — UCP 2026-08-25 + 2026-04-08
ACP_ENABLED=false                    # Experimental, frozen ACP endpoints (OpenAI/ChatGPT)
# ACP_API_KEY=                       # API key for ACP requests
UCP_ENABLED=false                    # Enable UCP (REST /api/ucp/rest + MCP /api/ucp/mcp)
# STRIPE_PUBLISHABLE_KEY=            # For UCP payment handler
# STRIPE_AVAILABLE_INSTRUMENTS=card,apple_pay,...   # available_payment_instruments (default ["card"]; A6)
# AGENT_API_KEYS=                    # Comma-separated API keys for agent access
# SALEOR_WEBHOOK_SECRET=             # HMAC secret for Saleor webhook verification

# UCP signing (RFC 9421, ES256) — responses and order webhooks
# Generate values:  node scripts/generate-signing-keys.mjs
# Required in production; ephemeral keypair (with warning) in dev.
# UCP_SIGNING_KEY_ES256=             # Private P-256 JWK; public half published in keys[]
# UCP_SIGNING_PRIVATE_KEY=           # Optional Ed25519 key (base64 seed), only published in keys[]
# UCP_SIGNING_PUBLIC_KEY=            #   its public key, base64
# UCP_SIGNING_KEY_ID=                #   its kid

# Payload CMS (content layer — blog, pages, product enrichment)
# PAYLOAD_API_URL=                    # Payload REST API (e.g., https://cms.example.com/api)
# PAYLOAD_API_KEY=                    # Payload API key for authentication

# OAuth2 Authorization Server (for customer-scoped agent access)
# OAUTH_JWT_SECRET=                  # Min 32 chars, for signing JWTs (REQUIRED for OAuth)
# OAUTH_CLIENTS=                     # Client registry: id:secret_hash:redirect_uri
# OAUTH_ACCESS_TOKEN_TTL=3600        # Access token lifetime in seconds (default: 1h)
# OAUTH_REFRESH_TOKEN_TTL=2592000    # Refresh token lifetime in seconds (default: 30d)

# Note: Product pages are NOT pre-rendered (all on-demand via ISR) due to Cache Components limitations
```

---

## Common Gotchas

### 1. GraphQL Types Not Found

```bash
pnpm run generate           # Regenerate types after src/graphql/*.graphql changes
pnpm run generate:checkout  # Regenerate types after src/checkout/graphql/*.graphql changes
```

### 2. Nullable Fields

Saleor's GraphQL schema has many nullable fields. Check the generated types and handle nulls intentionally -- optional chaining with a fallback for display values, early returns or errors when null indicates a real problem:

```typescript
// Display value with fallback
const name = product.category?.name ?? "Uncategorized";

// Guard when null means something is wrong
if (!product.defaultVariant) {
	throw new Error(`Product ${product.slug} has no default variant`);
}
```

### 3. Permission Errors

Some Saleor GraphQL fields require admin permissions. If you see `"To access this path, you need one of the following permissions: MANAGE_..."`, the field isn't available to anonymous/customer tokens. Either remove it from the storefront query or fetch it server-side with `SALEOR_APP_TOKEN`.

### 4. Server vs Client Components

Default to Server Components. Only use `"use client"` when you need:

- `useState`, `useEffect`, event handlers
- Browser APIs

### 5. GraphQL Auth Defaults

Two explicit GraphQL helpers ensure you always know what data access level you're using:

```typescript
import { executePublicGraphQL, executeAuthenticatedGraphQL } from "@/lib/graphql";

// Public queries (menus, products, categories) - no auth, only public data
await executePublicGraphQL(MenuDocument, {
	variables: { slug: "footer" },
});

// User queries - requires session cookies
try {
	const { me } = await executeAuthenticatedGraphQL(CurrentUserDocument, { cache: "no-cache" });
} catch {
	// Expired token = not logged in
}

// Checkout/cart mutations - requires session cookies
await executeAuthenticatedGraphQL(CheckoutAddLineDocument, {
	variables: { id: checkoutId, productVariantId: variantId },
	cache: "no-cache",
});
```

### 6. State-to-State Sync in Effects

Don't derive state in effects -- compute inline or in the handler:

```tsx
// Bad - extra render, hard to trace
useEffect(() => {
	setDerivedValue(computeFrom(sourceValue));
}, [sourceValue]);

// Good - compute inline
const derivedValue = computeFrom(sourceValue);
```

### 7. Child Updating Parent State via Effect

Don't use effects to push state up to a parent on mount:

```tsx
// Bad - child uses effect to update parent
useEffect(() => {
	onLayoutChange(true);
}, []);

// Good - parent derives state from what it knows, or callback on user action
```

---

## Caching Strategy

| Layer            | TTL          | Purpose                |
| ---------------- | ------------ | ---------------------- |
| ISR              | 5 min        | Product/category pages |
| GraphQL          | 5 min - 1 hr | API responses          |
| Static Assets    | 1 year       | JS/CSS bundles         |
| Category Lookups | 1 hour       | Slug → ID resolution   |

### On-Demand Revalidation

```bash
curl "/api/revalidate?secret=xxx&path=/channel/products/slug"
```

Or configure Saleor webhooks pointing to `/api/revalidate`.

---

## Skills Reference

### Project Skill

**[saleor-paper-storefront](skills/saleor-paper-storefront/SKILL.md)** -- 13 rules covering all Saleor storefront patterns. Follows the [agentskills.io](https://agentskills.io) specification.

Rules by category:

1. **Data Layer** (CRITICAL): `data-caching`, `data-graphql`
2. **Product Pages** (HIGH): `product-pdp`, `product-variants`, `product-filtering`
3. **Checkout Flow** (HIGH): `checkout-management`, `checkout-components`
4. **UI & Channels** (MEDIUM): `ui-components`, `ui-channels`
5. **SEO** (MEDIUM): `seo-metadata`
6. **Development** (MEDIUM): `dev-investigation`

Full compiled document: [`skills/saleor-paper-storefront/AGENTS.md`](skills/saleor-paper-storefront/AGENTS.md)

### Installed Community Skills

Installed via `npx skills add vercel-labs/agent-skills`:

1. **[vercel-react-best-practices](.agents/skills/vercel-react-best-practices/SKILL.md)** - 57 React/Next.js performance rules
2. **[vercel-composition-patterns](.agents/skills/vercel-composition-patterns/SKILL.md)** - React composition patterns (compound components, state management)
3. **[web-design-guidelines](.agents/skills/web-design-guidelines/SKILL.md)** - 100+ accessibility, UX, and performance rules
