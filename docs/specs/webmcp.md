# WebMCP — native page tools in the storefront, and how they coexist with Cloudflare WebMCP

Status: **steps 1–4 implemented** (branch `feat/webmcp-cimd`, 2026-12-14); steps 5–6 need a
deployed store and are prepared as checklists in §10. Written 2026-12-14 as a design spec;
§10 records where the implementation differs from the design and why.

Depends on: `channel-architecture.md` step 5 (cart service), and on the decision in
`mcp-2026-07-28.md` §4.3 about the public `/mcp` endpoint (it determines what the
Cloudflare bridge would expose).

Effort: **M**.

## 0. What WebMCP is, in one paragraph

A browser API that lets a page register JavaScript functions as "tools" for an AI agent
that is driving that page (the browser's built-in assistant, or an extension). The tools
run in the page, with the visitor's cookies and the page's state. It is the browser-side
counterpart of our server-side MCP endpoint: `/mcp` serves agents that never open the
site; WebMCP serves agents that are sitting in the visitor's tab.

## 1. Current implementation

None. Relevant existing pieces the design builds on:

| Piece            | Where                                                                                                                                                                                          | Note                                                                            |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Browser cart     | `src/lib/checkout.ts` — cookie `checkoutId-<channel>` (SameSite=Lax, **not** HttpOnly), Saleor checkout as cart                                                                                | The cart a WebMCP tool must act on.                                             |
| Cart mutations   | Server Actions in `src/app/[channel]/(main)/cart/actions.ts`, `src/ui/components/cart/actions.ts` and the PDP add-to-cart action (in `src/ui/components/pdp/variant-section-dynamic.tsx`)      | No JSON cart API exists under `src/app/api/`.                                   |
| Catalog reads    | `src/lib/commerce/services/catalog.ts` (used by `src/lib/channels/mcp/tools/*`) and storefront GraphQL                                                                                         | The channel-core refactor already unified catalog reads in `commerce/services`. |
| Security headers | `next.config.js` — `Permissions-Policy: camera=(), microphone=(), geolocation=()`, `X-Frame-Options: DENY`, CSP `object-src 'none'; base-uri 'self'; frame-ancestors 'none'` (no `script-src`) | The WebMCP permission is not mentioned, so its default applies (section 2).     |
| Agent discovery  | `src/app/llms.txt/route.ts` advertises `/mcp` and the product feed                                                                                                                             | Add a line about page tools.                                                    |

Test coverage: none (no code).

## 2. The specification and its status

Sources, all read 2026-12-14:

- Spec: "WebMCP", W3C Web Machine Learning **Community Group** draft, dated 10 December
  2026 — <https://webmachinelearning.github.io/webmcp/>; repository
  <https://github.com/webmachinelearning/webmcp>. A Community Group draft is not a W3C
  standard and has no stability promise.
- Chrome documentation: <https://developer.chrome.com/docs/ai/webmcp> (and sub-pages
  `imperative-api`, `declarative-api`, `secure-tools`), origin-trial announcement
  <https://developer.chrome.com/blog/ai-webmcp-origin-trial>.
- Implementation status: `implementation-status.md` in the spec repository.

What the current draft defines:

| Topic           | Draft of 2026-12-10                                                                                                                                                                                                                                                                                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entry point     | **`document.modelContext`** (`ModelContext`, `[SecureContext]`). `navigator.modelContext` was the earlier location and is deprecated — code and blog posts using it are out of date.                                                                                                                                                                                                         |
| Registering     | `registerTool(tool, { signal })` **returns a promise**; a duplicate or invalid tool (name 1–128 ASCII letters, digits, `_`, `-`, `.`; non-empty description) rejects with `InvalidStateError`, a denied `tools` policy with `NotAllowedError`. There is **no** `unregisterTool`, `provideContext` or `clearContext` any more; a tool is removed by aborting the `AbortSignal`.               |
| Tool fields     | `name`, `title`, `description`, `inputSchema`, `outputSchema`, `execute(args, { signal })`, `annotations { readOnlyHint, untrustedContentHint, consequentialHint, debugging }`. `execute` should resolve with a JSON-serialisable value (not a pre-stringified one); a rejection reaches the agent only as an opaque `OperationError`. Chrome floors: `outputSchema` 159+, `debugging` 156+. |
| Consumer side   | `getTools()` (same-origin tools of every document, sorted by name), `executeTool(toolObject, input)` — takes a Tool from `getTools()`, not a name, and resolves with the result as **JSON text** (or null when the tool navigated) — `waitForToolsUntil(promise)` (Chrome 160+), events `toolchange` / `toolactivated` / `toolcancel`. Used by agents and our browser test.                  |
| Permission      | Permissions Policy feature **`tools`**, default allowlist `'self'`; a cross-origin iframe needs `<iframe allow="tools">`.                                                                                                                                                                                                                                                                    |
| Declarative API | `toolname` / `tooldescription` attributes on `<form>` are still documented by Chrome, but were **removed from the spec on 2026-10-08**. The two sources contradict each other; treat the declarative API as Chrome-only and unstable.                                                                                                                                                        |

Where it runs (from `implementation-status.md` and Chrome docs; I could not read
chromestatus.com because it renders only with JavaScript):

| Browser / agent                   | Status                                                                                                                                                                                                                                                              |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chrome                            | Origin trial from Chrome 149; local flag `chrome://flags/#enable-webmcp-testing`, or start Chrome with `--enable-features=WebMCP` (verified 2026-12-14 on Chrome 158: `document.modelContext` with `registerTool`/`getTools`/`executeTool`, no `waitForToolsUntil`) |
| Edge                              | Origin trial in 150; `--enable-features=WebMCP` works the same on Edge 159                                                                                                                                                                                          |
| Opera (Opera AI), ChatGPT Desktop | Listed as supporting                                                                                                                                                                                                                                                |
| Brave (Leo)                       | Planned for 1.102.2 (expected 2027-01-05)                                                                                                                                                                                                                           |
| Firefox, Safari                   | Standards positions only, no implementation                                                                                                                                                                                                                         |

Consequences: (1) this is an **origin trial** — each production origin needs its own
trial token, tokens expire, and the API may change again (it already moved from
`navigator` to `document` and lost three methods); (2) it reaches only visitors who use a
supporting browser _and_ an agent; (3) it must be a progressive enhancement with zero
effect when absent.

Chrome's guidance for tool authors (`developer.chrome.com/docs/ai/webmcp`): descriptions
up to ~500 characters, parameter descriptions ~150, names ~30, tool output ~1.5K
characters. These are Chrome recommendations, not spec limits (the spec allows names up
to 128 characters).

### Cloudflare's WebMCP

Sources: Cloudflare blog only — <https://blog.cloudflare.com/webmcp/> (2026-08-06) and
<https://blog.cloudflare.com/webmcp-commerce/> (2026-10-21). **Cloudflare's developer
documentation has no WebMCP page** (checked `developers.cloudflare.com/agent-readiness/`
and its `llms.txt`), so everything below is from announcements, and the two posts disagree
on whether it is a "developer preview" or a "beta".

- A zone-level switch in the dashboard (Agent Readiness → WebMCP). Cloudflare's edge
  rewrites HTML responses and injects
  `<script type="module" src="/.webmcp/bridge.js" data-packs="c2pa,mcp-server-client" data-mcp-url="/mcp">`.
- "Packs" decide which tools the bridge registers. Two are on by default: **Content
  Credentials** (`c2pa`, reads image provenance) and **Site MCP Server**
  (`mcp-server-client`), which calls `tools/list` on the site's own same-origin MCP
  endpoint and re-registers every tool it finds as a page tool, forwarding calls with
  `credentials: "same-origin"`.
- It does nothing in a browser without native `document.modelContext` (no polyfill).

Not documented anywhere I could find: plan/pricing requirements, behaviour when the page
already registered a tool with the same name, CSP requirements, how MCP annotations map to
WebMCP annotations, and which MCP protocol revision the bridge speaks.

## 3. Gap analysis

Everything is missing; the work is additive. The real questions are design ones:

1. **Which tools** — the page can do things the server MCP cannot (act on the visitor's
   own cart and session) and must not do things an invisible agent should not (pay).
2. **Where the logic lives** — in the commerce core, behind a small same-origin JSON API,
   so WebMCP is an adapter and not a fourth implementation.
3. **Native vs. Cloudflare** — two mechanisms that would register tools on the same page.

## 4. Design

### 4.1 Native tools are the source of truth

Build WebMCP support into the template. Reasons:

- It works on any host (Vercel, Coolify, Cloudflare Pages), not only behind a Cloudflare
  zone with a preview feature enabled.
- Page tools can act on the **visitor's cart** (cookie `checkoutId-<channel>`). The
  Cloudflare bridge proxies the _server_ MCP tools, which know nothing about the browser
  cart: `create_checkout` through the bridge creates a second, separate Saleor checkout
  the visitor never sees in the header cart icon.
- We control names, descriptions, annotations and output size; the bridge copies whatever
  `/mcp` lists.
- It is testable in our CI.

### 4.2 Module layout

As implemented (the design's `api-client.ts`, `types.ts` and `origin-trial.tsx` were
folded into these files):

```
src/lib/commerce/services/visitor-cart.ts   # the visitor's own cart: read, add, set quantity (caps, ownership)
src/lib/channels/storefront/                # same-origin JSON BFF
  http.ts            # same-origin guard, JSON body reader, rate limits, error mapping
  serialize.ts       # compact tool-sized JSON shapes (no checkout id, no buyer data)
  session.ts         # server-only: cart cookie + the visitor's Saleor session transport
  catalog-routes.ts, cart-routes.ts
src/app/api/storefront/[channel]/           # route files (thin)
  catalog/search, catalog/products/[slug], catalog/categories, store,
  cart (GET, POST), cart/lines/[lineId] (PATCH, DELETE), checkout (303 to /checkout)
src/lib/channels/webmcp/
  schemas.ts         # input/output JSON Schemas (plain objects, client-safe)
  tools.ts           # the eight tool definitions; execute → BFF fetch; failures as { error } values
  register.ts        # getModelContext() + registerWebMcpTools(): pure, unit-tested with a fake
  config.ts          # NEXT_PUBLIC_WEBMCP_ENABLED, WEBMCP_ORIGIN_TRIAL_TOKENS
src/ui/components/webmcp-tools.tsx          # "use client" mount: register on mount, abort on unmount
```

The BFF does not go through `runGuarded` (agent-scoped limits and an activity log that
would record visitor cart contents); it has its own per-IP and per-cart limits. The Server
Actions (PDP add-to-cart, cart drawer, cart page) call the same `visitor-cart` service as
the BFF, so the page UI and the agent cannot drift.

Mounted once in `src/app/[channel]/(main)/layout.tsx`, gated by
`NEXT_PUBLIC_WEBMCP_ENABLED` (default off). Checkout pages are outside that layout and
register nothing. No fallback to `navigator.modelContext`: it is deprecated and has the
old method set.

### 4.3 Tool set

| Tool               | Annotations                            | Does                                                                                                                                                                                                                              |
| ------------------ | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search_products`  | `readOnlyHint`                         | Query; returns ≤ 8 results with name, slug, category, availability, price range (no URL; variant IDs come from `get_product`).                                                                                                    |
| `get_product`      | `readOnlyHint`, `untrustedContentHint` | Detail by slug incl. variants (10 per call, `variantOffset` pages); description is merchant text, sanitized and cut to 300 characters.                                                                                            |
| `list_categories`  | `readOnlyHint`                         | Category tree, two levels.                                                                                                                                                                                                        |
| `get_store_info`   | `readOnlyHint`                         | Name, tagline, URL, contact, social links, return policy — from `brandConfig` (shared with the MCP tool).                                                                                                                         |
| `get_cart`         | `readOnlyHint`                         | The visitor's current cart: lines, totals, checkout URL. No address or email.                                                                                                                                                     |
| `add_to_cart`      | `consequentialHint`                    | Variant ID + quantity (1–100 per line, the Server Actions use the same cap); returns the updated cart.                                                                                                                            |
| `update_cart_line` | `consequentialHint`                    | Set quantity; 0 removes.                                                                                                                                                                                                          |
| `open_checkout`    | —                                      | Returns `{ navigating, url }`, then navigates the tab to `/api/storefront/<channel>/checkout`, which 303-redirects to the checkout with the cart (so the checkout id never appears in a tool result). The human reviews and pays. |

Deliberately **not** tools: submitting an address, choosing a payment method, placing the
order, logging in, reading order history. Checkout stays human-driven (decision D8): the
agent in the tab acts with the visitor's full session and no spending limit, and the
browser's own confirmation UX is still changing. Revisit when the spec has a stable
user-consent story for consequential actions.

Rules for tool authors:

- Names are stable, snake_case, ≤ 30 characters, and **identical in meaning** to the
  server MCP tools with the same name. Where semantics differ (page cart vs. agent
  checkout), the names differ.
- Descriptions say when to use the tool, in English, within Chrome's budgets. Product
  data is returned in the store's language.
- Output: compact JSON text ≤ ~1.5K characters; truncate lists and say so in the output
  (`"more": true`). Provide `outputSchema` (JSON Schema generated from the zod schema of
  the BFF response).
- After a cart mutation call `router.refresh()` so the visible cart matches what the agent
  was told.
- Every `execute` honours the `signal` (pass it to `fetch`).

### 4.4 Origin trial tokens and headers

- Tokens are per origin, so they are per client store. Config: `WEBMCP_ORIGIN_TRIAL_TOKENS`
  — a comma-separated list; `origin-trial.tsx` emits one `<meta http-equiv="origin-trial">`
  per token (a browser ignores tokens for other origins). Registration and renewal of the
  token is a manual step per store → add to the deployment checklist in
  `docs/MAINTENANCE.md`.
- `Permissions-Policy`: the feature's default is `'self'`, so the top-level storefront
  works without a change. **Not added** to the header: browsers that do not know the
  `tools` feature log a console error for it on every page, which would break criterion 4.
- Implemented as a meta tag per token in the root layout (`src/app/layout.tsx`); malformed
  entries (anything that is not base64) are dropped. The layout is prerendered into the
  static shell, so the variable is read at build time.
- No third-party iframe gets `allow="tools"`.
- `llms.txt`: one line stating that the site exposes WebMCP page tools for product search
  and cart.

### 4.5 Coexistence with Cloudflare WebMCP

Both can be active on one page; both call `document.modelContext.registerTool`. What
happens on a name collision is not documented by Cloudflare, and the spec's behaviour
(reject the second registration) would silently drop one of them depending on script
order.

**Recommendation (decision D7):** for stores built from this template, the native tools
are primary and the Cloudflare **Site MCP Server pack is switched off**; the Content
Credentials pack may stay on (it does not overlap with anything we register).

If a store owner wants the Cloudflare pack anyway:

- it must point only at the public `/mcp` endpoint (read-only catalog + anonymous cart,
  `mcp-2026-07-28.md` §4.3), never at `/mcp/shop` — otherwise the visitor's OAuth session
  cookies are irrelevant and it fails, or worse, a future cookie-authenticated endpoint
  would be driven from any injected script;
- expect duplicate catalog tools under the same names (`search_products` exists in both);
  either rename the native ones with a prefix via `NEXT_PUBLIC_WEBMCP_TOOL_PREFIX`, or
  disable the native read tools with `NEXT_PUBLIC_WEBMCP_TOOLS=cart` and keep only the
  cart tools native. Do not ship both sets under the same names.

Comparison:

|                            | Native (this spec)                          | Cloudflare bridge                                      |
| -------------------------- | ------------------------------------------- | ------------------------------------------------------ |
| Works without Cloudflare   | yes                                         | no                                                     |
| Acts on the visitor's cart | yes                                         | no (server-side checkout, separate from the page cart) |
| Effort for us              | M, once in the template                     | none, but per-zone dashboard setting                   |
| Control over tool quality  | full                                        | none beyond what `/mcp` lists                          |
| Stability                  | follows the CG draft; we update the adapter | preview/beta, documented only in blog posts            |
| Good for                   | stores from this template                   | third-party sites that only have an MCP endpoint       |

### 4.6 Versioning

There is no version negotiation in WebMCP. The compatibility strategy is feature detection
at the method level (`typeof mc.registerTool === "function"`), a single adapter file that
touches the API (`register.ts`), and a quarterly check of the spec's changelog (add to
the dependency-watch workflow: latest commit date of `webmachinelearning/webmcp` `index.bs`).
No old/new side by side.

## 5. Security considerations

- **The agent has the visitor's authority.** Any tool we register can be called by any
  agent in the tab, including one steered by a malicious page the user visited earlier.
  Hence no tool that spends money or reveals PII; cart changes are visible and reversible.
- **Tool results are prompts.** Product descriptions, reviews and CMS text flow into the
  agent's context. Strip HTML, cap length, and set `untrustedContentHint` on tools that
  return free text. Never include another user's content (reviews) in v1 outputs.
- **BFF endpoints are ordinary web endpoints.** They must be safe without WebMCP:
  same-origin check on mutations (`Origin`/`Sec-Fetch-Site`), JSON content type only (no
  form posts → no classic CSRF), rate limit per IP and per cart, quantity caps, variant
  must belong to the channel.
- **Cart cookie** `checkoutId-<channel>` is readable by scripts today. The BFF reads it
  server-side; no tool returns the raw checkout ID. Making the cookie HttpOnly is a
  separate hardening worth doing if nothing client-side reads it.
- **Third-party scripts** on the page (analytics, chat widgets, the Cloudflare bridge) can
  register tools too and can call `executeTool`. Keep the script inventory small; a CSP
  (review finding SEC-10) is the real control.
- **Fingerprinting / privacy**: registering tools reveals nothing about the visitor; do
  not log tool calls with cart contents to analytics without consent.
- **Origin-trial tokens** are public by design (they are in the HTML); they are not
  secrets, but they are origin-bound — do not reuse across stores.

## 6. Testing plan

| Layer       | What              | How                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unit        | tool definitions  | Each tool's `inputSchema` is valid JSON Schema; names ≤ 30 chars, descriptions ≤ 500; outputs ≤ 1.5K for worst-case fixtures; annotations present.                                                                                                                                                                                                                                                                                                                                               |
| Unit        | registration      | `register.ts` with a fake `document.modelContext`: registers N tools, aborts on unmount, survives one throwing registration, does nothing when the API is absent.                                                                                                                                                                                                                                                                                                                                |
| Integration | BFF routes        | Catalog and cart routes against mocked `commerce/services`; cross-origin POST rejected; rate limit; quantity cap.                                                                                                                                                                                                                                                                                                                                                                                |
| Browser     | real API          | `e2e/webmcp.spec.ts` + `e2e/no-webmcp.spec.ts` (`pnpm test:e2e:webmcp`): installed Chrome (or Edge, `WEBMCP_E2E_BROWSER=msedge`) with `--enable-features=WebMCP` against `next start`; `getTools()` superset, `executeTool(tool, …)` for every tool, header cart badge follows, checkout page has no tools, cross-site write 403; a browser without the flag renders the shop without errors. **Local only**: needs the browser and a Saleor with products, which CI does not have. No polyfill. |
| Manual      | agent in the loop | Chrome with the origin-trial token on a staging store: Model Context Tool Inspector extension and DevTools → Application → WebMCP; then a real agent (Gemini in Chrome, Opera AI or ChatGPT Desktop) asked to "find X and put two in my cart". Record results per browser.                                                                                                                                                                                                                       |
| Coexistence | Cloudflare        | On one Cloudflare-proxied staging zone, enable the bridge with and without the Site MCP Server pack and record what `getTools()` returns — this fills the documentation gap in section 2.                                                                                                                                                                                                                                                                                                        |

## 7. Acceptance criteria

1. In a supporting browser with the feature enabled, `document.modelContext.getTools()` on
   any shop page includes all tools of section 4.3 (a superset check: `getTools()` also
   lists tools other same-origin documents or scripts registered).
2. An agent can search, read a product, add it to the cart and open the checkout; the
   header cart shows the same contents the tool returned.
3. No registered tool can place an order, set an address or return personal data.
4. With `NEXT_PUBLIC_WEBMCP_ENABLED` unset, or in a browser without the API, the page
   ships no WebMCP network requests and no console errors.
5. Cart mutations from another origin are rejected.
6. Catalog and cart logic is not duplicated: BFF routes and Server Actions call
   `commerce/services`.
7. The coexistence test result is documented, and `docs/MAINTENANCE.md` has the
   origin-trial token step.

## 8. Open questions

- Collision behaviour between native tools and the Cloudflare bridge (test in step 6).
- Whether Chrome will keep, re-specify or drop the declarative form API. Until that is
  settled, do not add `toolname` attributes to forms.
- Whether the origin trial is extended, and when the API ships by default — check the
  Chrome status entry before each release of the template.
- Which agents actually call page tools on Czech-language stores; measure with a
  privacy-safe counter (tool name only) before investing in more tools.

## 9. Task breakdown

| #   | PR                                                                                                                                                                | Size | Done-check                                                                                                    |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------- |
| 1   | **Storefront BFF.** `src/app/api/storefront/{catalog,cart}` on `commerce/services`, same-origin guard, rate limits; Server Actions switched to the same services. | M    | Route tests green; manual: cart page still works; cross-origin POST → 403.                                    |
| 2   | **Tool definitions + registration.** `src/lib/channels/webmcp/*`, mounted in the main layout behind `NEXT_PUBLIC_WEBMCP_ENABLED`.                                 | M    | Unit tests green; with the Chrome flag, Tool Inspector lists 8 tools.                                         |
| 3   | **Origin-trial plumbing and docs.** `WEBMCP_ORIGIN_TRIAL_TOKENS`, meta tags, `.env.example`, `llms.txt` line, MAINTENANCE checklist entry.                        | S    | Token meta present in HTML for a configured host; absent otherwise.                                           |
| 4   | **Browser test.** Playwright spec driving `getTools`/`executeTool`.                                                                                               | S    | Runs in CI (or documented as local-only if the flag is unavailable in the CI Chromium).                       |
| 5   | **Agent verification.** Manual matrix on a staging store; results table committed.                                                                                | S    | Table of browser × agent × outcome in this folder.                                                            |
| 6   | **Cloudflare coexistence test** and final wording of the recommendation in section 4.5.                                                                           | S    | Observed `getTools()` output with the bridge on/off recorded; README decision D7 updated if the facts change. |

**Status 2026-12-14:** steps 1–4 done (`f7e03de8` BFF, `68dbd585` tools + registration,
`bd5dfe76` origin trial, `e1933c0b` browser test). Steps 5–6 need a deployed store with an
origin-trial token; their checklists are in §10.2–10.3. No results are recorded yet.

## 10. Implementation notes and remaining checklists

### 10.1 Where the implementation differs from the design, and why

| Design                                                       | Implemented                                                                                    | Why                                                                                                                                                        |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BFF at `/api/storefront/{catalog,cart}`                      | `/api/storefront/[channel]/…`                                                                  | The cart cookie and the catalog are per channel; the channel is validated as a slug.                                                                       |
| `registerTool` in a `try` loop                               | promises collected with `Promise.allSettled`, handed to `waitForToolsUntil` when present       | `registerTool` returns a promise and rejects (spec); a `try` alone misses rejections.                                                                      |
| Outputs as "compact JSON text"                               | JSON values; failures as `{ error: { code, message, path? } }` values                          | The spec serialises the value itself; a rejected `execute` reaches the agent only as `OperationError`.                                                     |
| `search_products` with URL and variant IDs, filters          | query only; name, slug, category, availability, price range                                    | Keeps 8 results under Chrome's ~1.5K budget; variant IDs come from `get_product`. Filters deferred until agents ask for them (open question §8).           |
| `open_checkout` via `router.push`                            | `window.location.assign("/api/storefront/<channel>/checkout")` → 303 to `/checkout?checkout=…` | The checkout id never appears in a tool result; the checkout is a separate app route.                                                                      |
| `Permissions-Policy: tools=(self)` after verification        | not added                                                                                      | Unknown feature names log console errors in other browsers; the default is already `'self'`.                                                               |
| `NEXT_PUBLIC_WEBMCP_TOOL_PREFIX`, `NEXT_PUBLIC_WEBMCP_TOOLS` | not implemented                                                                                | Only needed when the Cloudflare Site MCP Server pack runs next to the native tools, and the owner decided it stays off (D7).                               |
| Per-agent guard chain                                        | per-IP and per-cart `rateLimit()`; same-origin guard; quantity cap 100 per line                | `runGuarded` limits and logs per agent; the visitor is not an agent, and its activity log would store cart contents.                                       |
| CI browser test                                              | local only                                                                                     | CI has no Chrome with WebMCP and no Saleor with products; this branch cannot change workflows. Locally verified on Chrome 158 and Edge 159 (5/5, 4/4 + 1). |

Verified locally on 2026-12-14 against the project's test Saleor (channel `hosting`, the
only channel with public products): all tools, the cart badge following each change, the
checkout hand-off, no tools on `/checkout`, cross-site POST → 403, and a browser without
the flag rendering home, product and cart pages without errors. Re-run after the review
hardening (BFF bodies now read as a stream and cut off at 2 KB, so a chunked body without
`Content-Length` is never buffered whole): same result, Chrome 158.

Known limits, accepted for now (adversarial review, 2026-12-14): the 100-unit line cap is
checked against the cart as read, then written, so two parallel requests can exceed it on the
visitor's own cart (Saleor still enforces stock; no other cart is affected). The per-IP
limits are only as good as the client IP: set `TRUSTED_IP_HEADER` in production (see
`src/lib/rate-limit.ts`). Saleor's own search
returned no hits for any query on that instance (its search index is empty), so the search
test checks the contract and only checks hits when there are any.

### 10.2 Step 5 — agent matrix on a staging store (to do)

Prerequisites: a deployed store built with `NEXT_PUBLIC_WEBMCP_ENABLED=true` and a valid
`WEBMCP_ORIGIN_TRIAL_TOKENS` for its origin (`docs/MAINTENANCE.md`).

1. DevTools → Application → Frames → Origin trials: token status "Success".
2. Console on a product page: `(await document.modelContext.getTools()).map(t => t.name)`
   includes the eight tools.
3. Model Context Tool Inspector extension: the tools are listed with schemas; run
   `get_store_info` and `search_products`.
4. For each agent below, ask: "Find <a product on this store> and put two in my cart, then
   take me to checkout." Record whether it found the tools, the calls it made, whether the
   header cart matched, and whether it stopped at the checkout page.

| Browser / version | Agent | Found tools | Cart correct | Stopped at checkout | Notes |
| ----------------- | ----- | ----------- | ------------ | ------------------- | ----- |
| Chrome (OT)       |       |             |              |                     |       |
| Edge (OT)         |       |             |              |                     |       |
| Opera (Opera AI)  |       |             |              |                     |       |
| ChatGPT Desktop   |       |             |              |                     |       |

### 10.3 Step 6 — Cloudflare coexistence (to do)

On one Cloudflare-proxied staging zone (the template's decision stays: Site MCP Server pack
off):

1. Bridge off: record `getTools()` names (expect the eight native tools).
2. Bridge on, packs `c2pa` only: record names; expect the native tools plus the content
   credentials tools, no collisions.
3. Bridge on with `mcp-server-client` (test only): record names and which registration
   failed on `search_products` (both register it); note script order and console errors.
4. Update §4.5 and README decision D7 if the observed behaviour differs from the
   assumption there.
