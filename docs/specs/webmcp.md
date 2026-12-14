# WebMCP — native page tools in the storefront, and how they coexist with Cloudflare WebMCP

Status: design spec, not yet implemented. Written 2026-12-14. Nothing exists in the code
today (`git grep -i "modelContext\|webmcp" src` returns nothing).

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

| Piece            | Where                                                                                                                          | Note                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Browser cart     | `src/lib/checkout.ts` — cookie `checkoutId-<channel>` (SameSite=Lax, **not** HttpOnly), Saleor checkout as cart                | The cart a WebMCP tool must act on.                                                                            |
| Cart mutations   | Server Actions in `src/app/[channel]/(main)/cart/actions.ts` and the PDP add-to-cart (`src/ui/components/pdp/add-to-cart.tsx`) | No JSON cart API exists under `src/app/api/`.                                                                  |
| Catalog reads    | `src/mcp-server/tools/*` and storefront GraphQL                                                                                | Catalog read logic is duplicated across channels (`channel-architecture.md` §2); the core refactor unifies it. |
| Security headers | `next.config.js` — `Permissions-Policy: camera=(), microphone=(), geolocation=()`, `X-Frame-Options: DENY`; no CSP             | The WebMCP permission is not mentioned, so its default applies (section 2).                                    |
| Agent discovery  | `src/app/llms.txt/route.ts` advertises `/mcp` and the product feed                                                             | Add a line about page tools.                                                                                   |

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

| Topic           | Draft of 2026-12-10                                                                                                                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Entry point     | **`document.modelContext`** (`ModelContext`, `[SecureContext]`). `navigator.modelContext` was the earlier location and is deprecated — code and blog posts using it are out of date.                                                  |
| Registering     | `registerTool(tool, { signal })`. There is **no** `unregisterTool`, `provideContext` or `clearContext` any more; a tool is removed by aborting the `AbortSignal`.                                                                     |
| Tool fields     | `name`, `title`, `description`, `inputSchema`, `outputSchema`, `execute(args, { signal })`, `annotations { readOnlyHint, untrustedContentHint, consequentialHint, … }`                                                                |
| Consumer side   | `getTools()`, `executeTool()`, `waitForToolsUntil()`, events `toolchange` / `toolactivated` / `toolcancel` — used by agents and test tools, not by us.                                                                                |
| Permission      | Permissions Policy feature **`tools`**, default allowlist `'self'`; a cross-origin iframe needs `<iframe allow="tools">`.                                                                                                             |
| Declarative API | `toolname` / `tooldescription` attributes on `<form>` are still documented by Chrome, but were **removed from the spec on 2026-10-08**. The two sources contradict each other; treat the declarative API as Chrome-only and unstable. |

Where it runs (from `implementation-status.md` and Chrome docs; I could not read
chromestatus.com because it renders only with JavaScript):

| Browser / agent                   | Status                                                                           |
| --------------------------------- | -------------------------------------------------------------------------------- |
| Chrome                            | Origin trial from Chrome 149; local flag `chrome://flags/#enable-webmcp-testing` |
| Edge                              | Origin trial in 150                                                              |
| Opera (Opera AI), ChatGPT Desktop | Listed as supporting                                                             |
| Brave (Leo)                       | Planned for 1.102.2 (expected 2027-01-05)                                        |
| Firefox, Safari                   | Standards positions only, no implementation                                      |

Consequences: (1) this is an **origin trial** — each production origin needs its own
trial token, tokens expire, and the API may change again (it already moved from
`navigator` to `document` and lost three methods); (2) it reaches only visitors who use a
supporting browser _and_ an agent; (3) it must be a progressive enhancement with zero
effect when absent.

Chrome's guidance for tool authors (`developer.chrome.com/docs/ai/webmcp`): descriptions
up to ~500 characters, parameter descriptions ~150, names ~30, tool output ~1.5K
characters. These are Chrome recommendations, not spec limits.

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

```
src/lib/channels/webmcp/
  tools.ts            # tool definitions: name, description, JSON Schemas, annotations, execute
  register.tsx        # "use client" component: feature-detect, register, abort on unmount
  api-client.ts       # fetch wrappers for the BFF endpoints below
  types.ts            # minimal ambient types for document.modelContext (or `webmcp-types`)
  origin-trial.tsx    # server component: emits <meta http-equiv="origin-trial"> per host
src/app/api/storefront/      # same-origin JSON BFF (new)
  catalog/search/route.ts
  catalog/products/[slug]/route.ts
  cart/route.ts              # GET current cart, POST add line
  cart/lines/[lineId]/route.ts   # PATCH quantity, DELETE
```

The BFF routes are thin: build a `Principal { channel: "webmcp" | "web", authMethod:
"session-cookie" | "anonymous" }`, call `commerce/services/catalog` or
`commerce/services/cart`, map the canonical model to a compact JSON shape. The existing
Server Actions should call the same services, so the page UI and the agent cannot drift.

`register.tsx` (shape, not final code):

```ts
"use client";
useEffect(() => {
	const mc = (document as any).modelContext; // native only; no polyfill in production
	if (!mc?.registerTool) return;
	const controller = new AbortController();
	for (const tool of buildTools({ channel, locale, router })) {
		try {
			mc.registerTool(tool, { signal: controller.signal });
		} catch {
			/* one bad tool must not block the rest */
		}
	}
	return () => controller.abort(); // unregisters everything
}, [channel, locale]);
```

Mounted once in `src/app/[channel]/(main)/layout.tsx`, gated by
`NEXT_PUBLIC_WEBMCP_ENABLED` (default off until the first store is verified). Do not fall
back to `navigator.modelContext`: it is deprecated and has the old method set.

### 4.3 Tool set

| Tool               | Annotations                            | Does                                                                                                                   |
| ------------------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `search_products`  | `readOnlyHint`                         | Query, optional category/price/in-stock filters; returns ≤ 8 results with name, price, availability, URL, variant IDs. |
| `get_product`      | `readOnlyHint`, `untrustedContentHint` | Detail by slug or ID incl. variants; description is merchant text.                                                     |
| `list_categories`  | `readOnlyHint`                         | Category tree, two levels.                                                                                             |
| `get_store_info`   | `readOnlyHint`                         | Shipping, returns, payment methods, contact — from `brandConfig` and Saleor.                                           |
| `get_cart`         | `readOnlyHint`                         | The visitor's current cart: lines, totals, checkout URL. No address or email.                                          |
| `add_to_cart`      | `consequentialHint`                    | Variant ID + quantity; returns the updated cart.                                                                       |
| `update_cart_line` | `consequentialHint`                    | Set quantity; 0 removes.                                                                                               |
| `open_checkout`    | —                                      | Navigates the tab to the checkout page (`router.push`). The human reviews and pays.                                    |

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
  works without a change. Add `tools=(self)` explicitly to the header in `next.config.js`
  only after confirming in Chrome that the origin-trial build accepts the token name —
  an unknown feature name only logs a console warning, but verify rather than assume.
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
touches the API (`register.tsx`), and a quarterly check of the spec's changelog (add to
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

| Layer       | What              | How                                                                                                                                                                                                                                                                                                                                          |
| ----------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit        | tool definitions  | Each tool's `inputSchema` is valid JSON Schema; names ≤ 30 chars, descriptions ≤ 500; outputs ≤ 1.5K for worst-case fixtures; annotations present.                                                                                                                                                                                           |
| Unit        | registration      | `register.tsx` with a fake `document.modelContext`: registers N tools, aborts on unmount, survives one throwing registration, does nothing when the API is absent.                                                                                                                                                                           |
| Integration | BFF routes        | Catalog and cart routes against mocked `commerce/services`; cross-origin POST rejected; rate limit; quantity cap.                                                                                                                                                                                                                            |
| Browser     | real API          | Playwright + Chromium started with `--enable-features` for WebMCP testing (flag name per Chrome docs at implementation time): `document.modelContext.getTools()` lists our tools; `executeTool("add_to_cart", …)` changes the visible cart badge. Optional `@w3c/webmcp-polyfill` as a **dev** dependency for environments without the flag. |
| Manual      | agent in the loop | Chrome with the origin-trial token on a staging store: Model Context Tool Inspector extension and DevTools → Application → WebMCP; then a real agent (Gemini in Chrome, Opera AI or ChatGPT Desktop) asked to "find X and put two in my cart". Record results per browser.                                                                   |
| Coexistence | Cloudflare        | On one Cloudflare-proxied staging zone, enable the bridge with and without the Site MCP Server pack and record what `getTools()` returns — this fills the documentation gap in section 2.                                                                                                                                                    |

## 7. Acceptance criteria

1. In a supporting browser with the feature enabled, `document.modelContext.getTools()` on
   any storefront page returns exactly the tools of section 4.3.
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
