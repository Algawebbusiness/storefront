# Code review 2026-12-13 — bezpečnost, rychlost, optimalizace

- **Recenzent:** Gemini 4 Neon (xhigh), nezávislá read-only revize větve `main` (commit `19ba8dff`), před aktualizací závislostí.
- **Ruční ověření (Claude):** SEC-01, SEC-05, SEC-08, SEC-11 a PERF-03 potvrzeny přímo v kódu.
- **Už vyřešeno na větvi `chore/deps-update-2026-12`:** QUAL-01 (NextIntlClientProvider), část PERF-01 (build už nepadá, locale se čte uvnitř `<Suspense>`; statická PPR skořápka ale zůstává prázdná, dokud se locale nepřestane číst z cookie), PERF-04 bod 1 (`@headlessui/react` odstraněn), QUAL-04 bod 3 (`JSON.parse` na `/pages/[slug]`).
- **Stav po opravách:** viz [Stav oprav](#stav-oprav--větev-fixsecurity-review-2026-12) níže (větev `fix/security-review-2026-12`, 2026-12-14).

---

## Stav oprav — větev `fix/security-review-2026-12`

Základ: `origin/chore/deps-update-2026-12`. Bezpečnostní opravy jsou psané test-first: nejdřív padající Vitest test, pak oprava. Postup:

- **Kolo 1:** nezávislý agent (Fable) ověřil všechny otevřené nálezy proti kódu.
- **Kolo 2:** druhý agent (Fable) adversariálně zrevidoval celý diff `origin/chore/deps-update-2026-12...HEAD`.

Potvrzené nálezy z kola 2 jsou opravené a v tabulce označené **R2**. Testové soubory leží v `__tests__/`.

**Legenda:**

| Značka | Význam                                           |
| ------ | ------------------------------------------------ |
| ✅     | opraveno                                         |
| ◐      | opraveno částečně; zbytek je otevřené rozhodnutí |
| ✔︎      | vyřešeno už upgradem závislostí                  |
| ⊘      | není chyba / záměrně ponecháno                   |
| D*n*   | otevřené rozhodnutí (viz níže)                   |

| Nález                                                                 | Stav                                                                                                                                                                                              | Commit(y)                                                   | Test(y)                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **SEC-01** vlastnictví na 4 sub-routách košíku                        | ✅                                                                                                                                                                                                | `aef72b82`                                                  | `app/api/ucp/rest/cart-subroutes-ownership.test.ts`, `carts-loyalty.test.ts`                                                                                                                                                                |
| **SEC-02** SSRF přes `UCP-Agent: profile=`                            | ✅. Povolit jen profile URL z registru je D4.                                                                                                                                                     | `9331d443`; R2: `cd72fdcd`                                  | `lib/protocols/shared/ssrf-guard.test.ts` › „UCP-Agent profile fetch (SEC-02)“                                                                                                                                                              |
| **SEC-03** cross-customer přes sdílené `agent.id`                     | ✅                                                                                                                                                                                                | `fc0d0ce1`                                                  | `lib/protocols/shared/ownership-sec03.test.ts`, `app/api/ucp/rest/customer-isolation.test.ts`                                                                                                                                               |
| **SEC-04** MCP commerce tools bez vlastnictví/limitů                  | ◐ Tools jdou přes sdílené guardy (vlastnictví, cap, approval, lock, log). Rozdělení `/mcp` je D1.                                                                                                 | `03e2b921`; R2 M8: `822fa692`                               | `mcp-server/commerce-tools-ownership.test.ts`                                                                                                                                                                                               |
| **SEC-05** obcházení `validateOutboundWebhookUrl`                     | ✅                                                                                                                                                                                                | `9331d443`; R2 M2, L13, L14: `cd72fdcd`                     | `lib/protocols/shared/ssrf-guard.test.ts`, `agent-webhooks.test.ts`                                                                                                                                                                         |
| **SEC-06** spending cap / approval race, nepřipnutá částka            | ✅                                                                                                                                                                                                | `55c9d49f`; R2 H1, L7–L9: `5d14d473`; R2 M4, M5: `62e9b80e` | `app/api/ucp/rest/spend-cap-race.test.ts` („10 concurrent $90 completions under a $100/day cap → exactly one is charged“), `lib/protocols/shared/limits-spend.test.ts`, `payment-outcome.test.ts`, `app/api/ucp/rest/approval-loop.test.ts` |
| **SEC-07** dvojitý refund                                             | ✅                                                                                                                                                                                                | `e0de250a`; R2 H1, M3: `5d14d473`                           | `app/api/ucp/rest/refund-double-spend.test.ts`                                                                                                                                                                                              |
| **SEC-08** OAuth token suspendovaného agenta                          | ✅                                                                                                                                                                                                | `3ca6bc5f`; R2 M1, L5: `eb261e5d`                           | `lib/protocols/shared/oauth-agent-status.test.ts`, `app/oauth/agent-status-routes.test.ts`                                                                                                                                                  |
| **SEC-09** tokeny/hesla/PII v logech                                  | ✅                                                                                                                                                                                                | `02aa7e10`; R2 L12: `1e066173`                              | `lib/log-redaction.test.ts`, `lib/log-redaction-gaps.test.ts`                                                                                                                                                                               |
| **SEC-10** CSP, cookies, Packeta, rich text                           | ◐ Hotové: allowlist tagů a odkazů v rich textu, CSP direktivy bez nonce (`object-src`, `base-uri`, `frame-ancestors`). `script-src`, httpOnly auth cookies a Packeta jsou D2.                     | `504efcb8`, `b397bbb4`                                      | `lib/payload/rich-text-safety.test.ts`                                                                                                                                                                                                      |
| **SEC-11** `/api/draft` a `GET /api/revalidate`                       | ✅. Zrušení GET je D5.                                                                                                                                                                            | `bbf15e4d`                                                  | `app/api/draft-revalidate.test.ts`                                                                                                                                                                                                          |
| **SEC-12** replay okno podpisů                                        | ✅                                                                                                                                                                                                | `6b7c1f3c`; test zpřesněn v `b397bbb4`                      | `lib/protocols/shared/auth.test.ts` › „SEC-12“                                                                                                                                                                                              |
| **SEC-13** OAuth: revoke, rotace refresh tokenu, no-store, scopy      | ✅. Výchozí scopy a per-client limit jsou D6.                                                                                                                                                     | `984a334a`; R2 M7: `1e066173`; `b397bbb4`                   | `app/oauth/sec13-oauth.test.ts`                                                                                                                                                                                                             |
| **SEC-14** rate limit register/set-password, `redirectUrl`, cookies   | ✅. Saleor `ALLOWED_CLIENT_HOSTS` je D7.                                                                                                                                                          | `c8396754`; R2 M6, M7: `1e066173`; R2 L1: `b397bbb4`        | `app/api/auth-abuse.test.ts`, `lib/rate-limit.test.ts`, `lib/protocols/shared/auth.test.ts`                                                                                                                                                 |
| **PERF-01** PPR shell / `NEXT_LOCALE` cookie                          | ◐ Middleware s `Set-Cookie` je pryč, `<html lang>` se synchronizuje. Odkud brát locale pro statický shell je D3.                                                                                  | `61c67d66`                                                  | `i18n/detect-locale.test.ts`                                                                                                                                                                                                                |
| **PERF-02** PDP: dvojí LCP obrázek, Payload waterfall, `searchParams` | ◐ Body 1–2 ✅. Bod 3 ⊘: navržená oprava by rozbila galerii na `?variant=`, protože vybraná varianta určuje LCP obrázek i JSON-LD.                                                                 | `8df7e984`                                                  | `lib/payload/client-timeout.test.ts`                                                                                                                                                                                                        |
| **PERF-03** `CurrentUser` pro anonymy, duplicitní `Checkout.find`     | ✅                                                                                                                                                                                                | `be9b9355`                                                  | `lib/auth/session-cookies.test.ts`                                                                                                                                                                                                          |
| **PERF-04** obrázky a bundle                                          | ✅ body 2–5. Bod 1 ✔︎ upgrade. `GraphQLMonitor` ⊘: v produkčních chuncích není (ověřeno v `.next/static`).                                                                                         | `8e5514bd`                                                  | — (změny renderu, ověřeno buildem)                                                                                                                                                                                                          |
| **PERF-05** waterfally PLP, `/pages/[slug]`, GET před agent-log POST  | ✅                                                                                                                                                                                                | `9560c1a5`, `0b1f36ea`                                      | `lib/protocols/shared/agent-log.test.ts` › „persists each entry with a single POST“                                                                                                                                                         |
| **PERF-06** Speed Insights, duplicitní Header                         | ◐ Speed Insights jen na Vercelu ✅. Duplicitní markup Headeru ⊘, viz D8.                                                                                                                          | `e93412c3`                                                  | —                                                                                                                                                                                                                                           |
| **QUAL-01** NextIntlClientProvider, AuthProvider                      | Bod 1 ✔︎ upgrade. Bod 2 ✅ (upgrade ho nevyřešil, hlavička reportu to přeceňovala).                                                                                                                | `be9b9355`                                                  | —                                                                                                                                                                                                                                           |
| **QUAL-02** `images.remotePatterns` pro self-hosted                   | ✅                                                                                                                                                                                                | `b4be4ff0`                                                  | `lib/image-remote-patterns.test.ts`                                                                                                                                                                                                         |
| **QUAL-03** bod 1: vratky nikdy `refunded`                            | ✅ (vratky v durable store)                                                                                                                                                                       | `7806a2e6`                                                  | `lib/protocols/shared/return-store-durable.test.ts`, `app/api/webhooks/saleor-returns.test.ts`                                                                                                                                              |
| **QUAL-03** bod 2: `revalidatePath` bez `[channel]`                   | ✅                                                                                                                                                                                                | `7e9d0e8d`                                                  | `app/revalidate-paths.test.ts`                                                                                                                                                                                                              |
| **QUAL-03** bod 3: retry mutací, auth bez timeoutu                    | ✅                                                                                                                                                                                                | `f94a63cc`                                                  | `lib/graphql-retry.test.ts`                                                                                                                                                                                                                 |
| **QUAL-03** bod 4: zacyklený approval flow                            | ✅. Schvalovací endpoint a perzistence approvals jsou D9.                                                                                                                                         | `f8481bee`, `5d14d473`                                      | `app/api/ucp/rest/approval-loop.test.ts`                                                                                                                                                                                                    |
| **QUAL-04** bod 1: SearchAction `?q=`                                 | ✅ (`?query=`, starý `?q=` přesměruje)                                                                                                                                                            | `45622672`                                                  | `lib/seo/qual04-small-fixes.test.ts`                                                                                                                                                                                                        |
| **QUAL-04** bod 2: `OrderReceipt` s `total: null`                     | ✅ (zobrazí „—“, typy `null`)                                                                                                                                                                     | `45622672`                                                  | dtto                                                                                                                                                                                                                                        |
| **QUAL-04** bod 3                                                     | ✔︎ upgrade                                                                                                                                                                                         | —                                                           | —                                                                                                                                                                                                                                           |
| **QUAL-04** bod 4: `parseSignatureHeader`                             | ✅                                                                                                                                                                                                | `45622672`                                                  | dtto                                                                                                                                                                                                                                        |
| **QUAL-04** bod 5: neomezené stránkování                              | ✅ (`collectAllPages`, `CATALOG_MAX_PAGES`)                                                                                                                                                       | `370e3d7b`                                                  | `lib/paginate.test.ts`                                                                                                                                                                                                                      |
| **QUAL-04** bod 6: `robots.ts`                                        | ✅                                                                                                                                                                                                | `45622672`                                                  | `lib/seo/qual04-small-fixes.test.ts`                                                                                                                                                                                                        |
| **QUAL-04** bod 7: mrtvý kód, platební krok                           | ◐ Prázdný ternár a `parseInt` v blogu ✅ (`45622672`). `utils-legacy.ts` smazán (`b3438e81`). `src/_reference/` ⊘: zdokumentovaný referenční kód, z buildu vyřazený. Webový platební krok je D10. | `45622672`, `b3438e81`                                      | `lib/seo/qual04-small-fixes.test.ts`                                                                                                                                                                                                        |

### Dříve neodhalená chyba: agentní platby nikdy nefungovaly

Mutace `transactionInitialize` / `transactionProcess` v `src/lib/protocols/shared/checkout-queries.ts` se ptaly na `transaction { status }`. To pole `TransactionItem` ve schématu Saleoru nemá. Proti testovací instanci vrací Saleor `HTTP 400 Cannot query field "status" on type "TransactionItem"`.

- **Dopad:** platba UCP/ACP/MCP agentem tak skončila chybou od commitu `802297b7` (2026-03-30). Unit testy mockovaly odpověď, takže to nezachytily.
- **Oprava** (`62e9b80e`): mutace čtou `transaction { chargedAmount authorizedAmount }` a `transactionEvent { type message }`. Dokument je ověřený proti živému Saleoru.
- **Rozhodování o výsledku:**
  - _zaplaceno_ = účtovaná nebo autorizovaná částka ≥ total, nebo `CHARGE_SUCCESS` / `AUTHORIZATION_SUCCESS`;
  - _jistě nezaplaceno_ = `*_FAILURE`, `CANCEL_SUCCESS`, `ACTION_REQUIRED` po process, HTTP 4xx nebo GraphQL chyba bez dat;
  - _nejisté_ = vše ostatní.

### Kolo 1 — ověření (Fable) a kde jsem rozhodl jinak

Fable potvrdil SEC-01…09, SEC-11…13, PERF-03, QUAL-02 a QUAL-03 jako reálné; SEC-10, SEC-14, PERF-01, 02, 04, 05 a QUAL-04 jako částečně reálné. Rozdíly a jak jsem je vyřešil:

1. **Hlavička reportu:** QUAL-01 bod 2 (AuthProvider na `/account`) upgrade _nevyřešil_. Opraveno v `be9b9355`.
2. **SEC-03:** Fable navrhoval odmítnout volajícího bez zákaznického kontextu vždy, když checkout nese `ucp.user_id`.
   - **Ponechal jsem:** volající na úrovni agenta (vlastní podpis nebo API klíč platformy) smí na checkout svázaný se _svým_ agentem.
   - **Proč je to bezpečné:** OAuth token zákazníka nese `userContext` vždy, takže tudy se nikdy nedostane cizí zákazník.
   - Zachovává to dokumentovaný polling kontrakt approvals/returns.
   - Test: `ownership-sec03.test.ts` › „agent-level callers (no customer context) still own what they created“.
3. **SEC-05:** „fail-closed bez allowlistu v produkci“ jsem neimplementoval. Byla by to změna chování: každý `webhook_url` by dostal 400. Místo toho `safeFetch` kontroluje _resolvovanou_ adresu přímo v `lookup` hooku socketu, takže kontrolovaná adresa je ta, na kterou se připojí.
   - Decimální/oktální/hex IPv4 Fable správně označil za ne-bypass (WHATWG je normalizuje). Testy to potvrzují.
4. **SEC-06:** atomicitu Supabase RPC Fable v repu ověřit nemohl. Ověřil jsem ji v DB: `agent_store.kv_incrby` i `kv_setnx` jsou jednopříkazové `INSERT … ON CONFLICT DO UPDATE` (v Postgresu atomické) a `kv_incrby` přijímá záporný `bigint` pro rollback. Nová infrastruktura tedy není potřeba.
5. **PERF-02 bod 3:** souhlas s Fable, oprava z reportu je chybná; ponecháno.
6. **PERF-04 bod 4:** `"use client"` na `ProductCard` zůstal, protože drží quick-add. Hover obrázek je jen `display:none` pod `md`.
7. **PERF-05 bod 2:** Fable to považoval za záměr („Payload má přednost“). Přesto jsem udělal `Promise.all` + `cache()`:
   - CLAUDE.md zakazuje sekvenční Payload → Saleor;
   - zbytečný Saleor dotaz padne jen tehdy, když stránku má Payload;
   - Payload při shodě pořád vyhrává.
8. **QUAL-04 bod 7:** Fable upozornil, že `utils-legacy.ts` je re-exportovaný z barrelu. Ověřil jsem, že žádný konzument v `src/` ani `__tests__/` neexistuje, a soubor jsem smazal.
9. **QUAL-04 bod 6:** Fable našel konflikt, který report minul: `/api/` v `robots.txt` blokuje `/api/products/feed.json`, který `llms.txt` inzeruje. Neměněno, viz D11.

### Kolo 2 — adversariální revize diffu (Fable)

Výchozí stav: tsc čistý, 762/762 testů. Nic nebylo triviálně obejitelné, ale H1 podkopávala garanci „jen jednou“.

| R2          | Nález                                                                                                                                                                        | Řešení                                                                                                                                                                                                                                   |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| H1          | Zámky, claimy a markery klíčované řetězcem ID od volajícího. Saleor dekóduje global ID tolerantně: `<id>`, `<id>=` i `.<id>` vedou na stejný objekt.                         | ✅ `5d14d473`. Nejdřív načíst objekt, pak vše klíčovat kanonickým `checkout.id` / `order.id`. Testy aliasů jsou v `approval-loop` a `refund-double-spend`.                                                                               |
| M1          | `/oauth/userinfo` ignoruje stav agenta                                                                                                                                       | ✅ `eb261e5d`                                                                                                                                                                                                                            |
| M2          | Allowlist webhooků vypínal kontrolu resolvované adresy                                                                                                                       | ✅ `cd72fdcd`. Allowlist teď jen zužuje. Test používá falešné `node:https`, které spouští lookup hook.                                                                                                                                   |
| M3          | Čtení stavu refundu v Saleoru selhávalo „otevřeně“                                                                                                                           | ✅ `5d14d473` (502 a uvolnění claimu)                                                                                                                                                                                                    |
| M4          | Jakýkoli výsledek transakce bez `errors` se počítal jako zaplacený                                                                                                           | ✅ `62e9b80e` (viz výše)                                                                                                                                                                                                                 |
| M5          | „Nejisté“ bylo moc široké; opakované rezervace                                                                                                                               | ✅ `62e9b80e`: 4xx a GraphQL chyby jsou definitivní; marker `checkout-payment-unknown` (30 min) blokuje opakování. Zbytek je D15.                                                                                                        |
| M6          | Podvrhnutelná IP mimo Cloudflare                                                                                                                                             | ✅ `1e066173`: env `TRUSTED_IP_HEADER`, v produkci je potřeba ho nastavit (MIGRATION.md)                                                                                                                                                 |
| M7          | Rate limity klíčované hodnotou útočníka zamykají oběť                                                                                                                        | ✅ `1e066173`: set-password a revoke jen per-IP, klíče hashované. Per-email na register a reset-password ponechán (reset posílá oběti e-mail, mail-bombing je horší než lockout). Per-client limit na `/oauth/token` je starší vzor, D6. |
| M8          | Regrese: rozdělená MCP identita mezi klíčovanými voláními modelu a bezklíčovými voláními iframu                                                                              | ✅ `822fa692`                                                                                                                                                                                                                            |
| L1          | Odkazy v e-mailech padají na localhost                                                                                                                                       | ✅ `b397bbb4` (jednorázový `console.error` v produkci) + MIGRATION.md. Povinné `NEXT_PUBLIC_STOREFRONT_URL` je D7.                                                                                                                       |
| L2          | `/mcp` odmítne vše při špatném bearer tokenu                                                                                                                                 | ⊘ záměr (špatné credentials ≠ anonym), zdokumentováno v MIGRATION.md                                                                                                                                                                     |
| L3          | Změna formátu legacy agent ID                                                                                                                                                | ⊘ zdokumentováno v MIGRATION.md (osiřelé krátkodobé košíky, reset čítačů)                                                                                                                                                                |
| L4          | Suspendace selže „otevřeně“ při výpadku Payloadu (fallback na env registry, cache 300 s)                                                                                     | D12 (komentář v `agent-status.ts` opraven v `eb261e5d`)                                                                                                                                                                                  |
| L5          | Tokeny bez claimu `agent_id` se nekontrolovaly                                                                                                                               | ✅ `eb261e5d`                                                                                                                                                                                                                            |
| L6          | Revoke souběžně s refreshem, chybí reuse detection                                                                                                                           | D15                                                                                                                                                                                                                                      |
| L7–L9       | Zámek před ověřením vlastnictví; approval před per-session capem; approval vázaný jen na částku                                                                              | ✅ `5d14d473` (otisk košíku v approval principalu)                                                                                                                                                                                       |
| L10         | Záznam approval je bez Payloadu jen v paměti instance                                                                                                                        | D9                                                                                                                                                                                                                                       |
| L11         | Částečné vratky a vratky do store creditu nejsou omezené napříč požadavky                                                                                                    | D13                                                                                                                                                                                                                                      |
| L12         | Mezery v redakci logů                                                                                                                                                        | ✅ `1e066173`                                                                                                                                                                                                                            |
| L13         | Libovolný port v URL od agenta                                                                                                                                               | ✅ `cd72fdcd` (jen výchozí port)                                                                                                                                                                                                         |
| L14         | Fallback `safeFetch` na Workers                                                                                                                                              | ✅ `cd72fdcd`: body omezené už při čtení. Kontrolu adresy při connectu na Workers dělat nejde, tam musí platit egress policy.                                                                                                            |
| L15         | Locale pro požadavky bez cookie                                                                                                                                              | ⊘ není regrese. Stará middleware dávala `en` každému ne-`cs` `Accept-Language`; nová dává `en` stejně a bez hlavičky výchozí `cs`.                                                                                                       |
| L16         | Sitemap a feedy se useknou na 10 000 produktech                                                                                                                              | D14 (záměr, `CATALOG_MAX_PAGES` + varování v logu)                                                                                                                                                                                       |
| nits        | NaN částka; `/\t/` v rich textu; Azure 168.63.129.16; WAF 403 spálí refresh token                                                                                            | ✅ `5d14d473`, `b397bbb4`, `cd72fdcd`, `b397bbb4`                                                                                                                                                                                        |
| nits        | `robots` `/*/cart$` matchuje i produkt se slugem `cart`; `operationKind` a literály; dvojtečka v nonce; prázdné `/search?q=` → 404; chyba store mezi day a month inkrementem | ⊘ Nedosažitelné, pouze falešné odmítnutí, nebo fail-closed.                                                                                                                                                                              |
| slabé testy | SSRF test netestoval lookup; test refresh grantu volal jen helper; SEC-12 `" ${now}"`                                                                                        | ✅ `cd72fdcd`, `eb261e5d`, `b397bbb4`. `revalidate-paths` (pevná sada cest) a kontrola existence souboru v `detect-locale` ⊘.                                                                                                            |

### Otevřená rozhodnutí (produkt / architektura / provoz)

Nová infrastruktura není potřeba. Rezervace spendu, claimy refundů, markery plateb, approvals index a vratky používají existující durable `KvStore` (Supabase → Upstash → in-memory). **In-memory fallback je pro víc instancí nebezpečný**, takže produkce musí mít Supabase env (viz sekce Deployment v CLAUDE.md).

| #   | Rozhodnutí                                               | Možnosti                                                                                                                                                                                                                  | Doporučení                                                                                                                                                                                                 |
| --- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | **SEC-04 – rozdělení `/mcp`**                            | (a) jeden endpoint s ověřením transportu (stav teď); (b) `/mcp` jen katalog + `/mcp/commerce` vyžadující credentials; (c) credentials na celém `/mcp`                                                                     | **(b)** při příštím bumpu MCP specu. `api_key` v argumentech toolu končí v přepisech hosta/LLM, takže preferovat OAuth na transportu. Trusted transport (sdílené legacy košíky) jen za autentizační proxy. |
| D2  | **SEC-10 – `script-src` CSP, httpOnly cookies, Packeta** | (a) nonce CSP → dynamický render, konec PPR shellu; (b) allowlist s `'unsafe-inline'` → slabé; (c) nejdřív refresh token do httpOnly cookie (refresh přes server) a CSP v režimu `Report-Only`                            | **(c)**. Největší zisk je nečitelný refresh token. Packeta SRI je nepraktické (neverzovaný skript), jejich doménu pokrýt allowlistem v `script-src`.                                                       |
| D3  | **PERF-01 – zdroj locale pro statický shell**            | (a) locale z channelu (1 channel = 1 jazyk, přepínač = přepnutí channelu); (b) locale v URL `/[channel]/[locale]/…` (změna URL, SEO redirecty); (c) zůstat dynamicky (teď už bez `Set-Cookie`, tedy cacheovatelné na CDN) | **(c)** jako výchozí; **(a)** pro klienty, kterým stačí jeden jazyk na channel. (b) jen při skutečně vícejazyčném obchodě.                                                                                 |
| D4  | **SEC-02 – jen profile URL z registru**                  | (a) libovolná veřejná https URL přes `safeFetch` (teď: ohraničené, bez redirectů, cache LRU); (b) přijmout `profile=` jen shodné s `profile_url` agenta v registru                                                        | **(b)** spolu s migrací UCP specu (mění chování protokolu)                                                                                                                                                 |
| D5  | **SEC-11 – zrušit `GET /api/revalidate`**                | ponechat (header i query) / deprecate / zrušit                                                                                                                                                                            | Deprecate teď, zrušit až po převedení webhooků na POST nebo header                                                                                                                                         |
| D6  | **SEC-13 – výchozí scopy a per-client limit**            | Klient chybějící v `OAUTH_CLIENT_SCOPES` dostane všechny scopy. Per-client limit na `/oauth/token` lze vyčerpat před autentizací klienta (starší vzor).                                                                   | V produkci vyžadovat explicitní záznam (fail closed); per-client čítač počítat jen při chybném `client_secret`                                                                                             |
| D7  | **SEC-14 – Saleor `ALLOWED_CLIENT_HOSTS`**               | Webový checkout posílá `redirectUrl: window.location.href` přímo do Saleoru, storefront to neopraví.                                                                                                                      | Nastavit `ALLOWED_CLIENT_HOSTS` na Saleor instanci (provoz); `NEXT_PUBLIC_STOREFRONT_URL` povinné v produkci                                                                                               |
| D8  | **PERF-06 – duplicitní `SearchBar`/`NavLinks`**          | Lazy mobilní menu mění SSR a no-JS markup.                                                                                                                                                                                | Ponechat (data jsou cacheovaná, přínos malý)                                                                                                                                                               |
| D9  | **QUAL-03 bod 4 / L10 – approvals**                      | V repu není schvalovací endpoint; rozhodnutí jde jen přes Payload. Bez Payloadu je záznam approval jen v paměti instance.                                                                                                 | Záznamy approvals do `KvStore` (jako vratky) + schvalovací UI v Payload portálu (Fáze 3)                                                                                                                   |
| D10 | **QUAL-04 bod 7 – webový platební krok**                 | Paper checkout umí jen dummy bránu. Číslo karty a CVC sbírá do React state (nikam je neposílá), ale stránku to dostává do PCI scope.                                                                                      | Nahradit formulář komponentou hostovanou bránou (Stripe Payment Element / Comgate redirect) ve Fázi D; reálnou bránu do té doby nezapínat                                                                  |
| D11 | **robots vs `llms.txt`**                                 | `/api/` blokuje `/api/products/feed.json`, který `llms.txt` inzeruje                                                                                                                                                      | Povolit `Allow: /api/products/feed.json`; ACP feed (vyžaduje agenta) nechat blokovaný                                                                                                                      |
| D12 | **L4 – suspendace při výpadku Payloadu**                 | Když Payload chybuje, padá se na `AGENT_REGISTRY_JSON` a odpověď je cacheovaná 300 s.                                                                                                                                     | Je-li `PAYLOAD_API_URL` nastaveno a Payload neodpovídá, mutující routy odmítnout (stav neznámý); cache zkrátit na 60 s                                                                                     |
| D13 | **L11 – částečné vratky**                                | Jeden požadavek je omezený objednaným množstvím, ale součet přes víc požadavků ne.                                                                                                                                        | Evidovat vrácené kusy per řádek v durable store vratek                                                                                                                                                     |
| D14 | **L16 – limit katalogu**                                 | Feedy a sitemap se useknou na `CATALOG_MAX_PAGES` × 100 produktech (výchozí 10 000) s varováním v logu                                                                                                                    | U velkých katalogů sitemap index (rozdělení po 50k URL)                                                                                                                                                    |
| D15 | **Zbytková rizika plateb a OAuth**                       | Rezervace po _nejisté_ platbě zůstává do konce dne; okno 30 min pro neznámý výsledek; revoke souběžný s refreshem; chybí reuse detection refresh tokenů                                                                   | Cron, který u markerů `checkout-payment-unknown:*` dotáhne stav transakce ze Saleoru a uvolní rezervaci; reuse detection jako samostatný úkol                                                              |
| D16 | **Binding v public metadata**                            | `ucp.agent_id` / `ucp.user_id` jsou v public metadata checkoutu (zapisovat private metadata umí jen app token)                                                                                                            | Přesunout do `privateMetadata`, až bude nasazen `SALEOR_APP_TOKEN` s `MANAGE_CHECKOUTS`                                                                                                                    |

### Ověření (2026-12-14, HEAD větve)

`pnpm.exe` na tomto stroji blokuje Windows Application Control („Zásada řízení aplikací tento soubor zablokovala“). Skripty z `package.json` proto běžely přímo přes nainstalované binárky a `node`. Je to tentýž řetězec jako `pnpm generate:all && pnpm build:mcp-apps && pnpm exec tsc --noEmit && pnpm lint && pnpm test:run && pnpm build`. Pre-commit hook (`lint-staged`: eslint --fix + prettier) běžel u commitů přes lokální náhradu `pnpm exec`; hooky se nepřeskakovaly.

| Krok                                      | Výsledek                                                                                              |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `graphql-codegen` (storefront + checkout) | ✅                                                                                                    |
| `build:mcp-apps`                          | ✅ 6 views, 122–123 KB gzip každý (rozpočet 250 KB)                                                   |
| `tsc --noEmit` (root + `src/mcp-apps`)    | ✅ 0 chyb                                                                                             |
| `eslint`                                  | ✅ 0 chyb, 6 varování (vše už v základu: `_reference/`, `information-step.tsx`, generované `src/gql`) |
| `vitest run`                              | ✅ 87 souborů, **807/807** testů (základ byl 574)                                                     |
| `next build`                              | ✅ (72 stránek)                                                                                       |
| `next start` + MCP smoke test             | ✅ výsledky níže                                                                                      |

**MCP smoke test:**

- `POST /mcp initialize` → 200, `serverInfo.name = saleor-storefront`;
- `tools/list` → 200, 18 tools;
- `tools/call get_store_info` → 200;
- neplatný `Authorization: Bearer` → 401 JSON-RPC `-32001`.

**Poznámka k buildu:** při prerenderu `/[channel]/account*` loguje build `CurrentUserProfile` / `CurrentUserOrdersPaginated: Network error - retrying`. Jde o autentizované dotazy bez cookies během prerenderu stránek účtu; kód těch stránek tato větev nemění. Build s vráceným timeoutem na auth cestě (`f94a63cc`) loguje totéž, takže ho nezpůsobuje. Čistý základní build pro srovnání 1:1 se tu postavit nepodařilo: Turbopack odmítá `node_modules` mimo kořen projektu a `pnpm install` je blokovaný.

---

## Shrnutí

Opravy z předchozího auditu (Block 0–15) výrazně zlepšily základní bezpečnostní hygienu (fail-closed defaults u webhooků a legacy bearer auth, přesun Saleor tokenů mimo JWT, escapování JSON-LD, konsolidace ACP pod `withAcpRoute`, durable `KvStore`). Přesto zůstávají **závažné bezpečnostní mezery v autorizaci, SSRF a finančních limitech** a zároveň **několik zásadních brzd rychlosti načítání (CWV) a dva runtime defekty, které rozbíjejí produkční nasazení** na self-hosted Saleoru/Payloadu.

**Top 3 rizika:**

1. **IDOR/BOLA napříč agentními povrchy** — 4 mutační UCP routy košíku (`/carts/[id]/lines*`, `/loyalty*`) vůbec nekontrolují `ownsCheckout`, sdílený `agent.id` v `ownsCheckout` umožňuje cross-customer přístup mezi OAuth uživateli stejné platformy (např. ChatGPT), a `/mcp` platební/PII nástroje postrádají jakékoli ověření vlastnictví i limity.
2. **Dva nezávislé SSRF vektory** — zcela nevalidovaná hlavička `UCP-Agent: profile="..."` provádí libovolný server-side `fetch` na každé UCP routě a `validateOutboundWebhookUrl` lze triviálně obejít přes IPv4-mapped IPv6 (`[::ffff:127.0.0.1]`) nebo trailing dot (`localhost.`, `metadata.google.internal.`).
3. **Obcházení finančních limitů a dvojité refundy + zničené PPR/LCP** — neatomický spending cap a chybějící `$amount` v `transactionInitialize` umožňují obejít spending limity i approval gate, `releaseLock` v `finally` umožňuje opakovaný refund napříč instancemi; na frontendu pak `await getLocale()` v root `layout.tsx` ruší Cache Components/PPR pro celý web, `NextIntlClientProvider` zcela chybí a `images.remotePatterns` v produkci blokuje self-hosted Saleor i Payload média.

---

## Nálezy (seřazeno podle závažnosti)

### HIGH

#### `SEC-01` · High · Security · **CONFIRMED**

**Chybějící kontrola vlastnictví (IDOR/BOLA) na 4 UCP mutačních routách košíku**

- **Místo:**
  - [src/app/api/ucp/rest/carts/[id]/lines/route.ts:69-96](../src/app/api/ucp/rest/carts/%5Bid%5D/lines/route.ts#L69-L96)
  - [src/app/api/ucp/rest/carts/[id]/lines/[lineId]/route.ts:68-134](../src/app/api/ucp/rest/carts/%5Bid%5D/lines/%5BlineId%5D/route.ts#L68-L134)
  - [src/app/api/ucp/rest/carts/[id]/loyalty/route.ts:50-58](../src/app/api/ucp/rest/carts/%5Bid%5D/loyalty/route.ts#L50-L58) a [src/lib/protocols/shared/loyalty-mapper.ts:33-114](../src/lib/protocols/shared/loyalty-mapper.ts#L33-L114)
  - [src/app/api/ucp/rest/carts/[id]/loyalty/[appliedId]/route.ts:38-46](../src/app/api/ucp/rest/carts/%5Bid%5D/loyalty/%5BappliedId%5D/route.ts#L38-L46)
- **Co je špatně:** Block 3b doplnil `ownsCheckout()` do `carts/[id]/route.ts` a `checkout-sessions/[id]/*`, ale zcela minul podrouty `lines`, `lines/[lineId]`, `loyalty` a `loyalty/[appliedId]`. Všechny čtyři volají Saleor mutace (`checkoutLinesAdd`, `checkoutLinesUpdate`, `checkoutLinesDelete`, `checkoutAddPromoCode`, `checkoutRemovePromoCode`) přímo nad libovolným `id` bez kontroly vlastnictví a vrací kompletní objekt košíku (`mapCheckoutToCart`).
- **Scénář zneužití:** Jakýkoli autentizovaný agent se scopem `cart.update` může libovolnému cizímu checkoutu/košíku (včetně webového košíku zákazníka) vložit položky, změnit množství, smazat řádky nebo odebrat/spotřebovat slevový voucher či dárkovou kartu — a z odpovědi přečíst kompletní obsah a kontext cizího košíku.
- **Doporučená oprava:** Vytvořit helper `requireOwnedCheckout(id, auth)` (načte `CHECKOUT_BY_ID_QUERY`, ověří `ownsCheckout(checkout, auth)`, při neúspěchu vrátí podepsané `404`) a zavolat ho před každou mutací ve všech 4 routách (případně předat `auth` přímo do `applyLoyaltyCode` / `removeLoyaltyCode`).

---

#### `SEC-02` · High · Security · **CONFIRMED**

**SSRF přes nevalidovanou hlavičku `UCP-Agent: profile="..."` na všech UCP endpointech (+ neomezený memory leak)**

- **Místo:**
  - [src/lib/protocols/shared/auth.ts:167](../src/lib/protocols/shared/auth.ts#L167), [src/lib/protocols/shared/auth.ts:233](../src/lib/protocols/shared/auth.ts#L233), [src/lib/protocols/shared/auth.ts:309](../src/lib/protocols/shared/auth.ts#L309), [src/lib/protocols/shared/auth.ts:335-338](../src/lib/protocols/shared/auth.ts#L335-L338)
  - [src/lib/protocols/ucp/capabilities.ts:129-172](../src/lib/protocols/ucp/capabilities.ts#L129-L172)
- **Co je špatně:** Každá autentizační cesta (`verifySignedRequest`, `verifyOAuthBearer`, `verifyLegacyBearer`) extrahuje libovolné URL z hlavičky `UCP-Agent` (`profile="..."`) a předá jej do `buildUcpMeta(auth.profileUrl)` na každé UCP routě. `fetchAgentCapabilities()` provede `fetch(profileUrl, { signal: AbortSignal.timeout(5000) })` **bez jakékoli validace schématu/hostu/IP** (povolí `http://`, `127.0.0.1`, `169.254.169.254`) a s výchozím `redirect: "follow"`. Výsledky se navíc ukládají do modulu `agentProfileCache` (`Map`) bez horního limitu a evikce.
- **Scénář zneužití:** Agent s minimálním oprávněním `catalog.read` odešle `GET /api/ucp/rest/catalog/categories` s hlavičkou `UCP-Agent: id="agent",profile="http://169.254.169.254/latest/meta-data/"` nebo `http://127.0.0.1:8080/admin` — server provede interní GET a následuje případné 3xx přesměrování. Posíláním unikátních URL (`?n=1,2,3...`) lze zároveň vyčerpat paměť procesu (OOM) nebo blokovat handlery na 5 s/požadavek.
- **Doporučená oprava:** Validovat `profileUrl` opravenou funkcí `validateOutboundWebhookUrl()` (včetně DNS kontroly v Node runtime), nastavit `redirect: "manual"`, omezit maximální velikost odpovědi (např. 64 KB) a `agentProfileCache` omezit na pevnou velikost (např. LRU max 500 záznamů) — ideálně `profileUrl` brát pouze z registrovaného `AgentIdentity`, nikoli z požadavku.

---

#### `SEC-03` · High · Security · **CONFIRMED**

**Cross-customer IDOR/BOLA v `ownsCheckout` pro OAuth zákazníky na sdíleném klientu/agentovi (+ kolize `legacy-bearer` prefixu)**

- **Místo:**
  - [src/lib/protocols/shared/ownership.ts:58-68](../src/lib/protocols/shared/ownership.ts#L58-L68)
  - [src/lib/protocols/shared/auth.ts:243-258](../src/lib/protocols/shared/auth.ts#L243-L258), [src/lib/protocols/shared/auth.ts:305-316](../src/lib/protocols/shared/auth.ts#L305-L316)
  - [src/app/api/ucp/rest/approvals/[id]/route.ts:34](../src/app/api/ucp/rest/approvals/%5Bid%5D/route.ts#L34), [src/app/api/ucp/rest/orders/[id]/return/[returnId]/route.ts:44](../src/app/api/ucp/rest/orders/%5Bid%5D/return/%5BreturnId%5D/route.ts#L44)
- **Co je špatně:**
  1. V `verifyOAuthBearer` mají všichni zákazníci autorizovaní přes stejného OAuth klienta (např. `chatgpt` nebo mapovaný `agent_id: "openai-agent"`) **totožné `auth.agent.id`**. Při založení košíku/checkoutu se do Saleor metadat uloží `ucp.agent_id = auth.agent.id`. Funkce `ownsCheckout` vyhodnocuje `if (bound && bound === auth.agent.id) return true;` **jako první**, bez jakékoli kontroly `auth.userContext`.
  2. Stejně tak `approvals/[id]` a `orders/[id]/return/[returnId]` porovnávají pouze `agent_id === auth.agent.id`.
  3. U legacy klíčů (`auth.ts:305`) se ID generuje jako `legacy-bearer:${token.slice(0, 8)}`. Dva odlišné API klíče se stejným 8znakovým prefixem (např. `sk_live_...` / `algaweb_...`) dostanou stejné `agent.id` (sdílí vlastnictví košíků i limity) a prvních 8 znaků tajného klíče se zapisuje do Saleor metadat a logů.
- **Scénář zneužití:** Zákazník A vytvoří checkout přes OAuth klienta `chatgpt` (uloží e-mail, telefon, dodací a fakturační adresu). Zákazník B autentizovaný přes téhož OAuth klienta `chatgpt` zavolá `GET`/`PATCH`/`POST complete` na `checkoutId` zákazníka A (nebo `GET /approvals/[id]`). Podmínka `bound === auth.agent.id` projde a Zákazník B přečte kompletní PII zákazníka A či dokončí/upraví jeho checkout.
- **Doporučená oprava:** Při založení checkoutu/košíku s `auth.userContext` uložit také metadata `ucp.user_id = auth.userContext.userId` (a do `PendingApproval` / `OrderReturn` vázat i `user_id`). V `ownsCheckout`: pokud je checkout navázán na `ucp.user_id` NEBO je přítomen `auth.userContext`, vyžadovat shodu zákazníka (`boundUserId === auth.userContext?.userId` nebo shodu `checkout.email`) — nikdy neautorizovat pouze na základě sdíleného `agent.id`. Pro legacy klíče nahradit `token.slice(0, 8)` hashem `sha256Hex(token).slice(0, 12)`.

---

#### `SEC-04` · High · Security · **CONFIRMED**

**MCP `/mcp` nástroje pro checkout, košík a objednávky stále nemají kontrolu vlastnictví, spending limitů, approval gate ani idempotency lock**

- **Místo:**
  - [src/app/mcp/route.ts:14-35](../src/app/mcp/route.ts#L14-L35)
  - [src/mcp-server/tools/checkout.ts:112-160](../src/mcp-server/tools/checkout.ts#L112-L160), [src/mcp-server/tools/checkout.ts:194-472](../src/mcp-server/tools/checkout.ts#L194-L472)
  - [src/mcp-server/tools/cart-preview.ts:94-239](../src/mcp-server/tools/cart-preview.ts#L94-L239)
  - [src/mcp-server/tools/checkout-summary.ts:60-133](../src/mcp-server/tools/checkout-summary.ts#L60-L133)
  - [src/mcp-server/tools/order-receipt.ts:55-108](../src/mcp-server/tools/order-receipt.ts#L55-L108)
  - [src/mcp-server/tools/api-key-auth.ts:16-33](../src/mcp-server/tools/api-key-auth.ts#L16-L33)
- **Co je špatně:** Block 2 přepnul `isMcpApiKeyAuthorized(undefined)` na fail-closed v produkci, ale `TODO (Block 3b)` v `src/app/mcp/route.ts:19-20` zůstal nedokončen. Jakýkoli volající s platným klíčem z `AGENT_API_KEYS` (nebo jakýkoli klient, pokud operátor zapne `MCP_TRUST_TRANSPORT=true`, bez čehož v produkci nefungují MCP Apps iframe volání `get_cart_full` / `update_cart_line`!) obchází celý UCP/ACP bezpečnostní řetězec:
  - `get_order_full`, `get_cart_full`, `get_checkout_full` nemají `ownsOrder`/`ownsCheckout` (čtou cizí PII podle ID),
  - `update_checkout` a `update_cart_line` mění libovolný cizí checkout,
  - `complete_checkout` nemá `ownsCheckout`, `checkLimits`, `requiresApproval`, `acquireLock`, `recordSpend` ani `withAgentActivityLog`,
  - `create_checkout` nezapisuje `ucp.agent_id` metadata; `isMcpApiKeyAuthorized` navíc porovnává klíče nekonstantním `Set.has`.
- **Scénář zneužití:** Držitel jakéhokoli klíče v `AGENT_API_KEYS` (nebo libovolný útočník, pokud je povoleno `MCP_TRUST_TRANSPORT=true` kvůli funkčnosti MCP Apps) zavolá přes `POST /mcp` JSON-RPC `tools/call` na `get_order_full` (exfiltruje e-maily a adresy libovolných objednávek) nebo `complete_checkout` (strhne libovolnou částku bez spending capu, approval gate a idempotence). Atribut `visibility: ["app"]` pouze skrývá nástroj z `tools/list`, nebrání jeho přímému zavolání.
- **Doporučená oprava:** Rozdělit `/mcp` na veřejný read-only katalogový server (pouze `search`/`categories`/`products`/`collections`/`store-info`) a autentizovaný endpoint (např. `/api/mcp/commerce`) chráněný na HTTP transportní vrstvě přes `verifyAgentRequest(request)` a předávat ověřenou `AgentAuthSuccess` do `createCommerceMcpServer(auth)`, kde nástroje vynutí totožná pravidla (`ownsOrder`, `ownsCheckout`, `checkLimits`, `requiresApproval`, `acquireLock`, `recordSpend`).

---

#### `SEC-05` · High · Security · **CONFIRMED**

**Obcházení SSRF filtru `validateOutboundWebhookUrl` (IPv4-mapped IPv6 hex normalizace, trailing dot FQDN, mezery v IPv6 rozsazích)**

- **Místo:** [src/lib/protocols/shared/url-guard.ts:52-60](../src/lib/protocols/shared/url-guard.ts#L52-L60), [src/lib/protocols/shared/url-guard.ts:74-114](../src/lib/protocols/shared/url-guard.ts#L74-L114) (voláno v [src/app/api/ucp/rest/orders/[id]/return/route.ts:138](../src/app/api/ucp/rest/orders/%5Bid%5D/return/route.ts#L138) a [src/lib/protocols/shared/agent-webhooks.ts:68](../src/lib/protocols/shared/agent-webhooks.ts#L68))
- **Co je špatně:**
  1. Řádek 58 testuje `if (h.includes("::ffff:") && h.includes(".")) return true;`. WHATWG `new URL()` v Node.js ale **převádí IPv4-mapped IPv6 na čistý hex bez teček**: `new URL("https://[::ffff:127.0.0.1]/").hostname` vrací `"[::ffff:7f00:1]"` a `https://[::ffff:169.254.169.254]/` vrací `"[::ffff:a9fe:a9fe]"`. Podmínka `h.includes(".")` je vždy `false` a každá IPv4-mapped IPv6 adresa projde!
  2. Hostname není zbaven koncové tečky (FQDN trailing dot): `https://localhost./` a `https://metadata.google.internal./` projdou přes všechny kontroly `host === "localhost"` / `host.endsWith(".internal")` / `host.endsWith(".local")`.
  3. Chybí blokace `fed0::`–`fef0::` (kontrola na ř. 57 pokrývá jen `fec`), NAT64 (`64:ff9b::/96`), SIIT (`::ffff:0:0/96`) a IPv6 multicast (`ff00::/8`).
  4. Bez nastaveného `UCP_WEBHOOK_ALLOWED_HOSTS` neprobíhá DNS kontrola (projde např. `https://169.254.169.254.nip.io/`).
- **Scénář zneužití:** Autentizovaný OAuth agent zaregistruje u vratky `webhook_url: "https://[::ffff:169.254.169.254]/..."` nebo `"https://localhost./admin"` — projde validací v `return/route.ts` i v `agent-webhooks.ts` a server odešle podepsaný POST s až 5 opakováními na interní/loopback/metadata cíl.
- **Doporučená oprava:** Normalizovat `host = host.replace(/\.+$/, "")`, v `isPrivateOrReservedIPv6` blokovat jakýkoli výskyt `::ffff:` (bez podmínky na `.`), `^64:ff9b:`, `^fe[89ab]`, `^fe[c-f]`, `^ff`, `^fc|^fd`, `^::1?$`. V produkci vyžadovat explicitní `UCP_WEBHOOK_ALLOWED_HOSTS` (fail-closed) nebo v Node runtime ověřovat všechny DNS A/AAAA záznamy před spojením.

---

#### `SEC-06` · High · Security · **CONFIRMED**

**Obcházení spending limitů a approval gate přes TOCTOU mutaci košíku a souběžné checkouty**

- **Místo:**
  - [src/app/api/ucp/rest/checkout-sessions/[id]/complete/route.ts:62-74](../src/app/api/ucp/rest/checkout-sessions/%5Bid%5D/complete/route.ts#L62-L74), [src/app/api/ucp/rest/checkout-sessions/[id]/complete/route.ts:120-188](../src/app/api/ucp/rest/checkout-sessions/%5Bid%5D/complete/route.ts#L120-L188)
  - [src/app/api/acp/checkout/[id]/complete/route.ts:39-51](../src/app/api/acp/checkout/%5Bid%5D/complete/route.ts#L39-L51), [src/app/api/acp/checkout/[id]/complete/route.ts:88-154](../src/app/api/acp/checkout/%5Bid%5D/complete/route.ts#L88-L154)
  - [src/lib/protocols/shared/payment.ts:41-61](../src/lib/protocols/shared/payment.ts#L41-L61), [src/lib/protocols/shared/limits.ts:13-15](../src/lib/protocols/shared/limits.ts#L13-L15), [src/lib/protocols/shared/limits.ts:44-88](../src/lib/protocols/shared/limits.ts#L44-L88)
- **Co je špatně:**
  1. `processStripePayment()` volá `TRANSACTION_INITIALIZE_MUTATION` **bez předání proměnné `$amount`** (ačkoli ji GraphQL mutace v `checkout-queries.ts:368` definuje). Saleor tak strhne aktuální částku checkoutu v momentě platby, nikoli částku ověřenou v `checkLimits` a `requiresApproval`.
  2. `limits.ts` stále používá neatomické čtení (`checkLimits`) a až následný zápis (`recordSpend`) po dokončení platby — komentář na ř. 13–15 odkazuje na reserve/commit v Block 8, který však nebyl implementován.
- **Scénář zneužití:**
  - _Mutace během dokončení:_ Agent s limitem $50 vytvoří checkout za $10, odešle `POST /complete` a paralelně přidá položku za $5 000 přes `POST /carts/[id]/lines` mezi `fetchResult` a `processStripePayment`. Limit i `APPROVAL_THRESHOLD_CENTS` vyhodnotí $10, Saleor strhne $5 010 a `recordSpend` zapíše $10.
  - _Souběžné checkouty:_ Agent s denním limitem $100 založí 10 checkoutů po $90 (`C1..C10`) a pošle 10 souběžných `POST /complete`. Každý má jiný zámek `checkout-complete:C{i}`, všechny přečtou `spent_today = 0` a utratí celkem $900.
- **Doporučená oprava:** (1) Předávat `amount: totalCents / 100` do `TRANSACTION_INITIALIZE_MUTATION` (a po nabytí zámku znovu načíst a zkontrolovat `totalPrice`). (2) Implementovat atomický `reserveSpend(agent, amountCents)` přes `store.incrby` před platbou — při překročení limitu okamžitě dekrementovat (`incrby(-amountCents)`) a vrátit `429`, při selhání platby rovněž rollbacknout.

---

#### `SEC-07` · High · Security · **CONFIRMED**

**Dvojitý refund na multi-instance / po restartu: zámek `order-return:<id>` se vždy uvolní v `finally` a deduplikace čte jen in-memory Map**

- **Místo:**
  - [src/app/api/ucp/rest/orders/[id]/return/route.ts:174-250](../src/app/api/ucp/rest/orders/%5Bid%5D/return/route.ts#L174-L250)
  - [src/lib/protocols/shared/return-mapper.ts:96](../src/lib/protocols/shared/return-mapper.ts#L96), [src/lib/protocols/shared/return-mapper.ts:142-161](../src/lib/protocols/shared/return-mapper.ts#L142-L161), [src/lib/protocols/shared/return-mapper.ts:269-271](../src/lib/protocols/shared/return-mapper.ts#L269-L271)
- **Co je špatně:** Na rozdíl od `checkout-sessions/[id]/complete` uvolňuje `orders/[id]/return/route.ts:249` zámek `order-return:${id}` v bloku `finally` **i po úspěšném zavolání `triggerSaleorRefund`**. Jediná další kontrola proti opakovanému refundu (`checkReturnEligibility` na ř. 184) čte `listReturnsForOrder(id)`, které používá výhradně lokální in-memory `Map` (`returnsStore`) — nikdy `KvStore`, Payload ani Saleor `paymentStatus`/`totalRefunded`. Navíc pro částečné vratky `checkReturnEligibility` (ř. 150–161) neověřuje `reqLine.quantity <= orderLine.quantity` ani duplicitní `line_id`.
- **Scénář zneužití:** Na serverless/multi-instance deployi (Cloudflare Workers, Vercel, více kontejnerů) nebo po restartu odešle zákazník/agent dvakrát po sobě `POST /api/ucp/rest/orders/<id>/return` s `refund_method: "original_payment"`. První požadavek provede refund s admin tokenem `SALEOR_APP_TOKEN` a uvolní zámek; druhý na jiné instanci vidí prázdnou `returnsStore` a spustí `orderRefund` podruhé.
- **Doporučená oprava:** Při úspěšném refundu zámek neuvolňovat / zapsat persistentní záznam `return:done:${id}` do `getStore()`, před refundem ověřit stav přímo v Saleoru (`order.paymentStatus` / `totalRefunded`, dotazem v `ORDER_BY_ID_QUERY`) a kontrolovat součet požadovaného množství na řádek proti `order.lines[].quantity`.

---

#### `SEC-08` · High · Security · **CONFIRMED**

**Suspendovaný/revokovaný agent obejde blokaci přes OAuth2 bearer token**

- **Místo:**
  - [src/lib/protocols/shared/auth.ts:243-258](../src/lib/protocols/shared/auth.ts#L243-L258)
  - [src/lib/protocols/shared/agent-registry.ts:39-46](../src/lib/protocols/shared/agent-registry.ts#L39-L46)
- **Co je špatně:** V `verifyOAuthBearer`: pokud má JWT claim `payload.agent_id`, zavolá `lookupAgent(payload.agent_id)`. Jestliže je agent `suspended` nebo `revoked`, `lookupAgent` vrátí `{ found: false, reason: "suspended" | "revoked" }`. Kód na ř. 251 kontroluje pouze `if (lookup.found)` — při `false` **neodmítne požadavek**, ale potichu ponechá výchozí `SYNTHETIC_LEGACY_AGENT` se `status: "active"`, všemi odsouhlasenými scopy a limitem $10 000!
- **Scénář zneužití:** Operátor (nebo automatický `abuse-scan`) pozastaví či revokuje kompromitovaného agenta. Agent nadále používá dříve získané OAuth access/refresh tokeny (až 30 dní, protože `oauth/token/route.ts:205` `agent_id` přenáší i při rotaci), obchází blokaci a dokonce si tím zvedne svůj `spending_limit` na $10 000.
- **Doporučená oprava:** Pokud je přítomen `payload.agent_id` a `!lookup.found`, vrátit `{ ok: false, status: lookup.reason === "unknown" ? 401 : 403, reason: "Agent " + lookup.reason }` (stejně jako ve `verifySignedRequest`).

---

#### `PERF-01` · High · Speed · **CONFIRMED**

**`await getLocale()` v root `layout.tsx` (čte `cookies()`/`headers()`) mimo `<Suspense>` ruší PPR / Cache Components na celém webu**

- **Místo:**
  - [src/app/layout.tsx:16-22](../src/app/layout.tsx#L16-L22)
  - [src/i18n/request.ts:5-8](../src/i18n/request.ts#L5-L8)
  - [src/middleware.ts:12-22](../src/middleware.ts#L12-L22)
  - [next.config.js:10](../next.config.js#L10), [src/app/[channel]/(main)/products/page.tsx:36](../src/app/%5Bchannel%5D/%28main%29/products/page.tsx#L36)
- **Co je špatně:** `next.config.js` zapíná `cacheComponents: true` (Next.js 16 PPR), ale root `RootLayout` volá `await getLocale()` před `<html>` mimo jakýkoli `<Suspense>`. Protože `src/i18n/request.ts` čte `await cookies()` a `await headers()`, každá stránka webu (homepage, PDP, PLP, blog) spadne do plného dynamického SSR bez statické PPR skořápky. Navíc `middleware.ts` na první návštěvě každému návštěvníkovi i crawlerovi nastavuje hlavičku `Set-Cookie: NEXT_LOCALE=...`, což na CDN (Cloudflare/Vercel Edge) brání cachování HTML odpovědi.
- **Měřitelný dopad:** Ztráta edge/PPR statického shellu zvyšuje TTFB ze ~30–80 ms (edge HIT) na ~250–800 ms+ (origin SSR + Saleor latence) a přímo zhoršuje LCP na všech veřejných stránkách; každá návštěva crawlera prochází middleware + SSR originem.
- **Doporučená oprava:** Odvodit výchozí locale ze segmentu `[channel]` (bez čtení `cookies()` v root layoutu) nebo přesunout dynamické čtení locale pod `<Suspense>` a v `middleware.ts` nenastavovat `Set-Cookie` pro výchozí/anonymní návštěvy (nastavit cookie až po kliknutí v `LocaleSwitcher`).

---

#### `PERF-02` · High · Speed · **CONFIRMED**

**Dvojité stahování LCP obrázku na PDP + sekvenční waterfall na Payload CMS (bez timeoutu) a blokující `searchParams`**

- **Místo:**
  - [src/app/[channel]/(main)/products/[slug]/page.tsx:114-124](../src/app/%5Bchannel%5D/%28main%29/products/%5Bslug%5D/page.tsx#L114-L124), [src/app/[channel]/(main)/products/[slug]/page.tsx:160](../src/app/%5Bchannel%5D/%28main%29/products/%5Bslug%5D/page.tsx#L160), [src/app/[channel]/(main)/products/[slug]/page.tsx:168](../src/app/%5Bchannel%5D/%28main%29/products/%5Bslug%5D/page.tsx#L168)
  - [src/ui/components/ui/image-carousel.tsx:123-130](../src/ui/components/ui/image-carousel.tsx#L123-L130)
  - [src/lib/payload/client.ts:54-58](../src/lib/payload/client.ts#L54-L58)
- **Co je špatně:**
  1. Řádek 168 vkládá `<link rel="preload" as="image" href={lcpImageUrl} fetchPriority="high" />` se **surovým neoptimalizovaným URL** ze Saleoru, zatímco `ProductGallery` (`ImageCarousel`) renderuje `<Image priority={index === 0} />`, který sám emituje `<link rel="preload" imageSrcSet="/_next/image?url=...">`. Prohlížeč tak stahuje hlavní produktovou fotku **dvakrát** (originál + `/_next/image`) souběžně na kritické cestě LCP!
  2. Řádky 116–123 nejprve `await getProductData(...)` a teprve poté **sekvenčně** `await getProductEnrichment(product.id)` (v rozporu s komentářem „Fetch Payload enrichment in parallel“). `payloadFetch` navíc nemá žádný `AbortSignal.timeout`, takže pomalý nebo nedostupný Payload zablokuje celou PDP (přestože enrichment je až pod ohybem na ř. 206).
  3. Řádek 114 dělá `await searchParamsPromise` v samotném `ProductContent`, čímž znemožňuje cachovat shell PDP odděleně od `VariantSectionDynamic`.
- **Měřitelný dopad:** Zbytečných +200 KB až +2 MB stahovaných na mobilu při načtení PDP (přímé zhoršení LCP o stovky ms) + přičtení celé latence Payload API (příp. až 10–30 s timeoutu při výpadku) do TTFB/LCP každého detailu produktu.
- **Doporučená oprava:** Smazat ruční `<link rel="preload">` na ř. 168; přesunout `getProductEnrichment(product.id)` do samostatné async komponenty `<ProductEnrichment productId={product.id} />` uvnitř `<Suspense fallback={null}>`; přidat `signal: AbortSignal.timeout(3000)` do `payloadFetch`; nevyhodnocovat `searchParams` v `ProductContent` (nechat pouze ve `VariantSectionDynamic`).

---

#### `PERF-03` · High · Speed · **CONFIRMED**

**1–2 zbytečné ne-cachované Saleor GraphQL dotazy na KAŽDÉM page view (`CurrentUser` pro 100 % anonymů + duplicitní `Checkout.find`)**

- **Místo:**
  - [src/ui/components/nav/components/user-menu/user-menu-container.tsx:12-26](../src/ui/components/nav/components/user-menu/user-menu-container.tsx#L12-L26) (totožná chyba i v [src/app/[channel]/(main)/account/layout.tsx:25](../src/app/%5Bchannel%5D/%28main%29/account/layout.tsx#L25) a [src/app/[channel]/(main)/login/page.tsx:57](../src/app/%5Bchannel%5D/%28main%29/login/page.tsx#L57))
  - [src/ui/components/nav/components/cart-nav-item.tsx:5-6](../src/ui/components/nav/components/cart-nav-item.tsx#L5-L6)
  - [src/ui/components/cart/cart-drawer-wrapper.tsx:9-10](../src/ui/components/cart/cart-drawer-wrapper.tsx#L9-L10)
  - [src/lib/checkout.ts:31-43](../src/lib/checkout.ts#L31-L43)
- **Co je špatně:**
  1. `UserMenuContainer` kontroluje `cookieStore.getAll().length > 0`, aby přeskočil `CurrentUserDocument` u anonymních uživatelů. Protože ale `src/middleware.ts` nastaví každému návštěvníkovi cookie `NEXT_LOCALE`, podmínka je **vždy `true`** a pro 100 % nepřihlášených návštěvníků odchází na každé stránce ne-cachovaný dotaz `CurrentUser` na Saleor.
  2. `CartNavItem` (v Headeru) a `CartDrawerWrapper` (v `(main)/layout.tsx`) oba volají `Checkout.find(checkoutId)` s `cache: "no-cache"` a `Checkout.find` není obalen v React `cache()`. Na každé stránce s košíkem tak odcházejí **2 totožné dotazy `CheckoutFindDocument`** (na `/[channel]/cart` dokonce **3**).
- **Měřitelný dopad:** Zbytečné zdvojnásobení až ztrojnásobení živého GraphQL provozu na Saleor (který má concurrency frontu `RequestQueue`), zhoršení TTFB streamovaných částí Headeru/Cartu a rychlejší vyčerpání limitů backendu při špičce.
- **Doporučená oprava:** Obalit `Checkout.find` v `src/lib/checkout.ts` do `cache(async (checkoutId: string) => ...)` (stejně jako již dělá `getCurrentUser.ts`). Vytvořit sdílenou funkci `hasSaleorAuthCookie(cookieStore)` kontrolující konkrétní zakódované názvy auth cookies (`encodeCookieName(...)` ze `src/lib/auth/constants.ts`) a použít ji místo `cookieStore.getAll().length > 0`.

---

#### `QUAL-01` · High · Code quality · **CONFIRMED**

**Chybějící `<NextIntlClientProvider>` v celé aplikaci (15 klientských komponent volá `useTranslations`/`useLocale`) + chybějící `<AuthProvider>` v `account/layout.tsx`**

- **Místo:**
  - [src/app/layout.tsx:16-30](../src/app/layout.tsx#L16-L30) (chybí `<NextIntlClientProvider>`)
  - Volající klientské komponenty v globálním layoutu: [src/ui/components/cart/cart-drawer.tsx:118](../src/ui/components/cart/cart-drawer.tsx#L118), [src/ui/components/nav/components/mobile-menu.tsx:30](../src/ui/components/nav/components/mobile-menu.tsx#L30) (+ dalších 13 komponent: `AddToCart`, `FilterBar`, `Pagination`, `LoginMode`, `SignUpForm`, `LocaleSwitcher`, `ZasilkovnaWidget`, `CzechBusinessFields`, formuláře účtu)
  - [src/app/[channel]/(main)/account/layout.tsx:30-38](../src/app/%5Bchannel%5D/%28main%29/account/layout.tsx#L30-L38) vs [src/ui/components/auth/login-mode.tsx:18](../src/ui/components/auth/login-mode.tsx#L18)
- **Co je špatně:**
  1. `NextIntlClientProvider` není vyrenderován nikde v `src/app/` (ani v `layout.tsx`, ani v `[channel]/layout.tsx`, ani v `checkout/layout.tsx`). `createNextIntlPlugin` v `next.config.js` ho automaticky nevkládá — v `next-intl` v4 vyhodí jakákoli `"use client"` komponenta volající `useTranslations()` nebo `useLocale()` chybu `No intl context found` při renderu každé storefrontové stránky.
  2. `AccountLayout` pro nepřihlášeného uživatele vrací `<LoginForm />` bez `<AuthProvider>` (na rozdíl od `login/page.tsx:74`), takže `useSaleorAuthContext()` v `LoginMode` spadne na runtime výjimku na `/[channel]/account`.
- **Doporučená oprava:** Obalit strom v `src/app/layout.tsx` (nebo v per-route layoutech s vybranými namespace `messages`, aby se do klienta neposílalo všech ~366 řádků překladů tam, kde nejsou potřeba) do `<NextIntlClientProvider>`. V `account/layout.tsx` obalit `<LoginForm />` do `<AuthProvider>` (nebo přesměrovat na `/${channel}/login`).

---

#### `QUAL-02` · High · Code quality · **CONFIRMED**

**`next.config.js` `images.remotePatterns` v produkci povoluje jen `*.saleor.cloud` — rozbije všechny obrázky na self-hosted Saleoru i Payload CMS**

- **Místo:** [next.config.js:23-40](../next.config.js#L23-L40)
- **Co je špatně:** Block 0 správně omezil wildcard `{ hostname: "*" }` na `development`, ale v produkci ponechal pouze `*.saleor.cloud` a `*.media.saleor.cloud`. Architektura Algaweb (`CLAUDE.md`) přitom stojí na self-hosted Saleoru (např. `saleor-core.sliplane.app` / klientské domény) a self-hosted Payload CMS (`PAYLOAD_API_URL`). V produkčním buildu selže každý `<Image>` načítající produktové a blogové fotky z těchto originů (`Invalid src prop` / HTTP 400).
- **Doporučená oprava:** V `next.config.js` dynamicky vygenerovat přesné `remotePatterns` (`protocol: "https"`, přesný `hostname`) z `NEXT_PUBLIC_SALEOR_API_URL`, `NEXT_PUBLIC_MEDIA_CDN_ORIGIN` a `PAYLOAD_API_URL` přes `new URL(u).hostname` (bez wildcardu).

---

### MEDIUM

#### `SEC-09` · Medium · Security · **CONFIRMED**

**Únik citlivých údajů do logů: platební tokeny v `[agent-log]` / Payload DB a hesla při retry v `graphql.ts`**

- **Místo:**
  - [src/lib/protocols/shared/agent-log.ts:114-127](../src/lib/protocols/shared/agent-log.ts#L114-L127), [src/lib/protocols/shared/agent-log.ts:173-193](../src/lib/protocols/shared/agent-log.ts#L173-L193)
  - [src/lib/protocols/shared/route-handler.ts:162-164](../src/lib/protocols/shared/route-handler.ts#L162-L164), [src/lib/protocols/acp/route-handler.ts:91](../src/lib/protocols/acp/route-handler.ts#L91)
  - [src/lib/graphql.ts:174-183](../src/lib/graphql.ts#L174-L183), [src/lib/graphql.ts:258-276](../src/lib/graphql.ts#L258-L276), [src/lib/graphql.ts:312](../src/lib/graphql.ts#L312)
- **Co je špatně:**
  1. `withUcpRoute` i `withAcpRoute` posílají celé tělo požadavku do `buildRequestSummary(verify.bodyText)`. Funkce `scrubPii` sice skrývá adresy, e-mail a 13–19místná čísla karet, **ale nerediguje klíče `token`, `payment_token`, `first_name`, `last_name`**. Při volání `/checkout-sessions/[id]/complete` a `/acp/checkout/[id]/complete` se tak Stripe SPT / Link Wallet tokeny (třída `credential` dle `docs/mcp-apps-threat-model.md`) logují v plaintextu do stdout i do Payload kolekce `agent-activity`.
  2. V `graphql.ts:174-183` `formatVariablesForLog` vypisuje prvních 30 znaků všech GraphQL proměnných — při 429/5xx/timeout retry na `PasswordChangeDocument` (`account/actions.ts:56`) zapíše do `console.warn` plaintextové `oldPassword=...` a `newPassword=...`.
- **Doporučená oprava:** V `agent-log.ts:scrubPii` přidat mezi redigované klíče `token`, `payment_token`, `client_secret`, `password`, `api_key`, `first_name`, `last_name` (a na `/complete` routách `request_summary` vůbec neukládat). V `graphql.ts:formatVariablesForLog` maskovat každý klíč odpovídající `/pass|token|secret|auth|key|email/i`.

---

#### `SEC-10` · Medium · Security · **CONFIRMED**

**Chybějící HTTP `Content-Security-Policy` u `httpOnly: false` auth cookies + Packeta skript bez SRI + nevalidovaný tag/URL v `PayloadRichTextRenderer`**

- **Místo:**
  - [next.config.js:63-82](../next.config.js#L63-L82)
  - [src/lib/auth/server.ts:28-34](../src/lib/auth/server.ts#L28-L34), [src/lib/auth/auth-provider.tsx:25-34](../src/lib/auth/auth-provider.tsx#L25-L34), [src/lib/auth/auth-provider.tsx:45-53](../src/lib/auth/auth-provider.tsx#L45-L53)
  - [src/checkout/components/shipping/zasilkovna-widget.tsx:35-41](../src/checkout/components/shipping/zasilkovna-widget.tsx#L35-L41)
  - [src/ui/components/payload-rich-text.tsx:41](../src/ui/components/payload-rich-text.tsx#L41), [src/ui/components/payload-rich-text.tsx:136-151](../src/ui/components/payload-rich-text.tsx#L136-L151)
- **Co je špatně:** Komentář v `next.config.js:65-67` přiznává, že CSP byla odložena na Block 1, ale nikdy nebyla doplněna. Přitom `auth-provider.tsx` ukládá jak access token, tak 7denní refresh token do **`httpOnly: false`** cookies (čitelné z JS) a sám v komentáři uvádí silnou CSP jako produkční požadavek. Checkout zároveň dynamicky vkládá skript třetí strany `https://widget.packeta.com/v6/www/js/library.js` bez SRI a `PayloadRichTextRenderer` nevynucuje runtime allowlist pro `node.tag` (ř. 41 — nebezpečný type cast umožní z kompromitovaného CMS renderovat libovolný tag) ani povolené URL schéma v `<Link href={href}>` (ř. 137–150).
- **Scénář zneužití:** Jakékoli XSS (přes skript třetí strany, budoucí chybu nebo obsah CMS) bez CSP ihned odcizí 7denní `refreshToken` z `document.cookie` a převezme zákaznický účet.
- **Doporučená oprava:** Nasadit `Content-Security-Policy` (s per-request nonce v `src/middleware.ts` nebo striktním allowlistem, `object-src 'none'`, `base-uri 'self'`, `frame-ancestors 'none'`). V `payload-rich-text.tsx` validovat `node.tag` proti `Set(["h1","h2","h3","h4","h5","h6"])` a `href` omezit na `https:`, `http:`, `mailto:` nebo relativní `/`.

---

#### `SEC-11` · Medium · Security · **CONFIRMED**

**Neautentizovaný `/api/draft` endpoint (cache-bypass DoS) + nekonstantní porovnání tajného klíče v `GET /api/revalidate` a neomezený lokální rate-limit Map**

- **Místo:**
  - [src/app/api/draft/route.ts:4-7](../src/app/api/draft/route.ts#L4-L7)
  - [src/app/api/revalidate/route.ts:36-73](../src/app/api/revalidate/route.ts#L36-L73), [src/app/api/revalidate/route.ts:320](../src/app/api/revalidate/route.ts#L320)
- **Co je špatně:**
  1. `GET /api/draft` bez jakéhokoli ověření zapne `(await draftMode()).enable()` a vydá podepsanou `__prerender_bypass` cookie.
  2. `GET /api/revalidate` na ř. 320 stále porovnává `secret !== process.env.REVALIDATE_SECRET` nekonstantním `!==` (Block 15 opravil jen `POST`) a přenáší tajný klíč v URL query parametru (únik do access logů proxy/CDN). Rate limiter v `revalidate/route.ts:36` je vlastní in-memory `Map` bez čištění expirovaných záznamů, klíčovaný podle podvržitelného `x-forwarded-for`.
- **Scénář zneužití:** Neautentizovaný útočník navštíví `GET /api/draft`, získá `__prerender_bypass` cookie a následným provozem obchází veškeré ISR a `"use cache"` vrstvy, čímž vynutí plný origin SSR + Saleor dotazy na každém požadavku. Zároveň může posílat `GET /api/revalidate` s náhodnými hlavičkami `X-Forwarded-For`, čímž obejde rate limit a zaplní paměť `rateLimitStore`.
- **Doporučená oprava:** Vyžadovat na `/api/draft` tajný klíč (`DRAFT_MODE_SECRET`, ověřený `timingSafeEqualStr`, fail-closed 503 pokud není nastaven). Zrušit `GET /api/revalidate` (nebo použít `timingSafeEqualStr` + hlavičku místo query) a nahradit lokální `rateLimitStore` sdíleným `rateLimit()` z `@/lib/rate-limit`.

---

#### `SEC-12` · Medium · Security · **CONFIRMED**

**Replay okno u podepsaných ed25519 požadavků (TTL nonce 300 s vs. platnost timestampu ±300 s = 600 s)**

- **Místo:** [src/lib/protocols/shared/auth.ts:27](../src/lib/protocols/shared/auth.ts#L27), [src/lib/protocols/shared/auth.ts:159-163](../src/lib/protocols/shared/auth.ts#L159-L163), [src/lib/protocols/shared/auth.ts:204-207](../src/lib/protocols/shared/auth.ts#L204-L207)
- **Co je špatně:** Timestamp se akceptuje v intervalu `now ± 300 s` (celková životnost podpisu až 600 s), ale `setnx` ukládá nonce jen s TTL `MAX_SIGNATURE_SKEW_S = 300` sekund.
- **Scénář zneužití:** Pokud má klient hodiny napřed o δ sekund (např. +15 s, nebo útočník zachytí legitimní požadavek s `UCP-Timestamp = now + 290`), klíč `ucp:nonce:...` vyprší v čase `now + 300`, ale `Math.abs(nowS - tsNum) <= 300` zůstane pravdivé až do `tsNum + 300` (`now + 590`). V tomto okně lze zachycený podepsaný požadavek (včetně mutací) znovu přehrát se stejným nonce.
- **Doporučená oprava:** Nastavit TTL nonce na `2 * MAX_SIGNATURE_SKEW_S + 60` (660 s) a omezit délku hlavičky `UCP-Nonce` (např. max 128 znaků).

---

#### `SEC-13` · Medium · Security · **CONFIRMED**

**OAuth2 mezery po Block 10/11: neomezovaný brute-force `client_secret` na `/oauth/revoke`, TOCTOU při rotaci refresh tokenu, neúčinné `allowed_scopes`, chybějící `Cache-Control: no-store`**

- **Místo:**
  - [src/app/oauth/revoke/route.ts:38-48](../src/app/oauth/revoke/route.ts#L38-L48)
  - [src/app/oauth/token/route.ts:174-203](../src/app/oauth/token/route.ts#L174-L203), [src/app/oauth/token/route.ts:218-224](../src/app/oauth/token/route.ts#L218-L224)
  - [src/lib/oauth/config.ts:58](../src/lib/oauth/config.ts#L58)
- **Co je špatně:**
  1. `/oauth/revoke` nevolá `rateLimit()` a vrací `401 invalid_client` při chybném `client_secret` — útočník tak může neomezeně hádat `client_secret` a obejít rate-limit z `/oauth/token`. Při revokaci se navíc nemaže server-side Saleor refresh token (`deleteSaleorRefreshToken(payload.jti)`), který zůstává v KV až 30 dní.
  2. V `/oauth/token` (`handleRefreshTokenGrant`) probíhá neatomické čtení `isRefreshTokenRevoked` + `getSaleorRefreshToken`, následuje síťové volání `saleorTokenRefresh()` a teprve poté `revokeRefreshToken()`. Dva souběžné refresh požadavky se stejným tokenem projdou oba a vytvoří dva nezávislé řetězce refresh tokenů z jednoho single-use tokenu. Odpověď navíc postrádá `Cache-Control: no-store` a `Pragma: no-cache` (RFC 6749 §5.1).
  3. V `src/lib/oauth/config.ts:58` je stále natvrdo `allowed_scopes: [...VALID_SCOPES]`, takže per-client ořez scopů z Block 11 (`consent/route.ts:65-67`) je mrtvý kód (všichni klienti mají vždy všechny scopy).
- **Doporučená oprava:** Přidat `rateLimit` a `deleteSaleorRefreshToken` do `/oauth/revoke`. V `handleRefreshTokenGrant` atomicky spotřebovat `oauth:saleor_rt:${jti}` přes `getdel` (a `setnx` na `oauth:revoked:${jti}`) **před** voláním `saleorTokenRefresh`, přidat hlavičky `Cache-Control: no-store` a `Pragma: no-cache`, a v `OAUTH_CLIENTS` umožnit volitelné 4. pole s povolenými scopy per klient.

---

#### `SEC-14` · Medium · Security · **CONFIRMED**

**Chybějící rate limiting na `/api/auth/register` a `/api/auth/set-password` + klientsky kontrolované `redirectUrl` v auth tocích**

- **Místo:**
  - [src/app/api/auth/register/route.ts:36-59](../src/app/api/auth/register/route.ts#L36-L59)
  - [src/app/api/auth/set-password/route.ts:33-55](../src/app/api/auth/set-password/route.ts#L33-L55), [src/app/api/auth/set-password/route.ts:78-98](../src/app/api/auth/set-password/route.ts#L78-L98)
  - [src/app/api/auth/reset-password/route.ts:31](../src/app/api/auth/reset-password/route.ts#L31), [src/app/api/auth/reset-password/route.ts:57](../src/app/api/auth/reset-password/route.ts#L57)
  - [src/app/[channel]/(main)/account/actions.ts:162-167](../src/app/%5Bchannel%5D/%28main%29/account/actions.ts#L162-L167)
- **Co je špatně:**
  1. Block 10 doplnil `rateLimit` jen do `/api/auth/reset-password`, ale zapomněl na `/api/auth/register` (spam zakládání účtů a verifikačních e-mailů) i `/api/auth/set-password` (neomezené hádání reset tokenu).
  2. `/register`, `/reset-password` i Server Action `requestAccountDeletion` přebírají `redirectUrl` přímo z požadavku klienta a posílají ho do Saleoru. Pokud není v Saleoru striktně nastaven `ALLOWED_CLIENT_HOSTS`, útočník podstrčí vlastní doménu a získá reset/verifikační token z e-mailu oběti.
  3. `/api/auth/set-password` na ř. 78–96 nastavuje cookies `"token"` a `"refreshToken"`, které neodpovídají zakódovaným názvům používaným v `src/lib/auth/` (zůstávají v prohlížeči i po odhlášení a uživatele reálně nepřihlásí) a navíc vrací `token` i v JSON těle.
- **Doporučená oprava:** Přidat `rateLimit` (IP + e-mail) do `/register` a `/set-password`; `redirectUrl` sestavovat výhradně server-side z `getBaseUrl()` + validovaného `channel` (nikdy z body); v `/set-password` nepoužívat cizí názvy cookies ani nevracet JWT v JSON odpovědi (přihlášení řešit přes `getServerAuthClient()` / `encodeCookieName`).

---

#### `PERF-04` · Medium · Speed · **CONFIRMED**

**Zbytečný JS bundle a neoptimalizované obrázky: `@headlessui/react` v globálním Headeru, surový `<img>` v `CategoryHero`, chybějící `sizes` u `fill` obrázků, hover obrázky na mobilu**

- **Místo:**
  - [src/ui/components/nav/components/user-menu/user-menu.tsx:5](../src/ui/components/nav/components/user-menu/user-menu.tsx#L5) (jediný import `@headlessui/react` v celém repu, přitom `@radix-ui/react-dropdown-menu` už je v [src/ui/components/ui/dropdown-menu.tsx](../src/ui/components/ui/dropdown-menu.tsx))
  - [src/ui/components/plp/category-hero.tsx:27](../src/ui/components/plp/category-hero.tsx#L27)
  - [src/ui/components/cart/cart-drawer.tsx:218-223](../src/ui/components/cart/cart-drawer.tsx#L218-L223), [src/app/[channel]/(main)/blog/page.tsx:115-120](../src/app/%5Bchannel%5D/%28main%29/blog/page.tsx#L115-L120), [src/app/[channel]/(main)/blog/[slug]/page.tsx:70-76](../src/app/%5Bchannel%5D/%28main%29/blog/%5Bslug%5D/page.tsx#L70-L76)
  - [src/ui/components/plp/product-card.tsx:1](../src/ui/components/plp/product-card.tsx#L1), [src/ui/components/plp/product-card.tsx:77-85](../src/ui/components/plp/product-card.tsx#L77-L85)
  - [src/checkout/root.tsx:17](../src/checkout/root.tsx#L17), [src/checkout/root.tsx:45](../src/checkout/root.tsx#L45)
- **Co je špatně & měřitelný dopad:**
  1. `UserMenu` táhne do globálního klientského bundlu celé `@headlessui/react` (~25–35 KB min / ~9 KB gz) jen kvůli jednomu dropdownu, přestože zbytek UI jede na Radix UI.
  2. `CategoryHero` používá holý `<img src={backgroundImage} />` pro LCP banner kategorií/kolekcí (žádné WebP/AVIF, žádné `srcset`, chybí `fetchPriority="high"`).
  3. `<Image fill />` bez `sizes` v `CartDrawer` (náhled `80×96 px`), `blog/page.tsx` a `blog/[slug]/page.tsx` způsobuje, že Next.js použije `100vw` a stahuje ~1080–1920px obrázky i pro 80px miniatury.
  4. `ProductCard` renderuje druhý `<Image fill />` pro hover na každé kartě i na mobilech (zdvojené obrázky/DOM uzly) a zbytečně má `"use client"`, přestože `onQuickAdd` není nikde v kódu předáváno.
  5. `src/checkout/root.tsx:45` volá `useState<Client>(makeUrqlClient())` bez lazy funkce `() => ...` (vytváří novou URQL instanci při každém re-renderu) a staticky importuje 683řádkový dev widget `GraphQLMonitor`.
- **Doporučená oprava:** Přepsat `UserMenu` na existující `DropdownMenu` (Radix) a odinstalovat `@headlessui/react`; převést `CategoryHero` na `<Image fill priority sizes="100vw" />`; doplnit přesné `sizes` (`"80px"` v košíku, `"(max-width: 768px) 100vw, 768px"` v blogu); v `ProductCard` renderovat hover obrázek až při pointer hoveru (nebo podmíněně pro desktop); v `checkout/root.tsx` použít `useState(() => makeUrqlClient())` a `GraphQLMonitor` načítat dynamicky jen v `development`.

---

#### `PERF-05` · Medium · Speed · **CONFIRMED**

**Sekvenční datové waterfally na PLP (kategorie/kolekce), `/pages/[slug]` a zbytečný `GET /agent-activity` před každým `POST`**

- **Místo:**
  - [src/app/[channel]/(main)/categories/[slug]/page.tsx:19-22](../src/app/%5Bchannel%5D/%28main%29/categories/%5Bslug%5D/page.tsx#L19-L22), [src/app/[channel]/(main)/categories/[slug]/page.tsx:76-131](../src/app/%5Bchannel%5D/%28main%29/categories/%5Bslug%5D/page.tsx#L76-L131)
  - [src/app/[channel]/(main)/collections/[slug]/page.tsx:19-22](../src/app/%5Bchannel%5D/%28main%29/collections/%5Bslug%5D/page.tsx#L19-L22), [src/app/[channel]/(main)/collections/[slug]/page.tsx:76-134](../src/app/%5Bchannel%5D/%28main%29/collections/%5Bslug%5D/page.tsx#L76-L134)
  - [src/app/[channel]/(main)/pages/[slug]/page.tsx:17-28](../src/app/%5Bchannel%5D/%28main%29/pages/%5Bslug%5D/page.tsx#L17-L28), [src/app/[channel]/(main)/pages/[slug]/page.tsx:42-59](../src/app/%5Bchannel%5D/%28main%29/pages/%5Bslug%5D/page.tsx#L42-L59)
  - [src/lib/protocols/shared/agent-log.ts:143-154](../src/lib/protocols/shared/agent-log.ts#L143-L154)
- **Co je špatně & měřitelný dopad:**
  1. `categories/[slug]` a `collections/[slug]` nejprve zavolají `ProductListByCategoryDocument` s `first: 1`, počkají na odpověď a teprve poté ve vnořeném `<CategoryProducts>` (bez `"use cache"`) spustí tentýž GraphQL dotaz znovu (+1 plný RTT na Saleor před vykreslením produktů).
  2. `pages/[slug]/page.tsx` nejprve čeká na Payload (`getPageBySlug`) a až poté spouští Saleor (`PageGetBySlugDocument`), a to zvlášť v `generateMetadata` i v `Page` (porušuje pravidlo paralelního fetchování v `CLAUDE.md`).
  3. `agent-log.ts:143` před každým `POST /agent-activity` volá zbytečné ne-cachované `await payloadFetch("/agent-activity", 0)` a výsledek zahodí — zdvojnásobuje zatížení Payload DB u každého agentního API volání.
- **Doporučená oprava:** Vyjmout `<CategoryProducts>` / `<CollectionProducts>` jako sourozenecký `<Suspense>` vedle `<CategoryHero>` (nebo dotazovat paralelně) a pro nefiltrovaný výchozí pohled použít `"use cache"`. V `pages/[slug]` použít `Promise.all` + React `cache()`. V `agent-log.ts` smazat řádek 143.

---

#### `QUAL-03` · Medium · Code quality · **CONFIRMED**

**Rozbitý stavový automat vratek (`ORDER_REFUNDED` nikdy nenajde `approved` vratku), nefunkční `revalidatePath` bez `[channel]`, retry mutací v `graphql.ts` a zacyklený approval flow**

- **Místo:**
  - [src/app/api/ucp/rest/orders/[id]/return/route.ts:219](../src/app/api/ucp/rest/orders/%5Bid%5D/return/route.ts#L219) vs [src/lib/protocols/shared/return-mapper.ts:229-234](../src/lib/protocols/shared/return-mapper.ts#L229-L234) vs [src/app/api/webhooks/saleor/route.ts:240](../src/app/api/webhooks/saleor/route.ts#L240)
  - [src/app/[channel]/(main)/account/actions.ts:39](../src/app/%5Bchannel%5D/%28main%29/account/actions.ts#L39), [src/app/[channel]/(main)/account/actions.ts:90](../src/app/%5Bchannel%5D/%28main%29/account/actions.ts#L90), [src/app/[channel]/(main)/cart/actions.ts:30](../src/app/%5Bchannel%5D/%28main%29/cart/actions.ts#L30), [src/ui/components/cart/actions.ts:25](../src/ui/components/cart/actions.ts#L25), [src/ui/components/pdp/variant-section-dynamic.tsx:107](../src/ui/components/pdp/variant-section-dynamic.tsx#L107)
  - [src/lib/graphql.ts:230-285](../src/lib/graphql.ts#L230-L285)
  - [src/app/api/ucp/rest/checkout-sessions/[id]/complete/route.ts:121-138](../src/app/api/ucp/rest/checkout-sessions/%5Bid%5D/complete/route.ts#L121-L138) a [src/app/api/acp/checkout/[id]/complete/route.ts:89-106](../src/app/api/acp/checkout/%5Bid%5D/complete/route.ts#L89-L106)
- **Co je špatně:**
  1. Po `triggerSaleorRefund` přepne `return/route.ts:219` stav vratky na `"approved"`. Webhook `ORDER_REFUNDED` ale volá `findPendingReturnForOrder()`, která filtruje **jen `r.status === "pending"`** — vratka proto nikdy nepřejde do `"refunded"` a nikdy se neodešle agentní webhook `return.refunded` (navíc čte jen in-memory Map).
  2. Server Actions volají `revalidatePath("/cart")` a `revalidatePath("/account/addresses", "page")`, ale reálné routy jsou pod `/[channel]/cart` a `/[channel]/account/addresses` — revalidace nic neinvaliduje.
  3. `fetchWithRetry` v `graphql.ts` automaticky opakuje až 3× i **mutace** (`CheckoutAddLine`, `AccountAddressCreate`) při 5xx/timeoutu (riziko duplicitního přidání položek/adres) a autentizovaná větev (`withAuth: true` na ř. 237) nemá timeout.
  4. High-value checkouty nad `APPROVAL_THRESHOLD_CENTS` vrátí `202 pending_approval`, ale route nikdy nekontroluje existenci schváleného záznamu (`status === "approved"`), takže i po schválení obchodníkem opakované `POST /complete` navždy vrací nový `202`.
- **Doporučená oprava:** V `findPendingReturnForOrder` zahrnout `status === "pending" || status === "approved"` a přenést úložiště vratek do `KvStore`/Payloadu; v Server Actions předávat `channel` (nebo použít `revalidatePath("/[channel]/(main)/cart", "page")`); v `graphql.ts` zakázat retry pro operace začínající `mutation` a přidat `AbortSignal.timeout` do `fetchWithAuth`; v `/complete` zkontrolovat existující schválený approval před voláním `requiresApproval`.

---

### LOW

#### `QUAL-04` · Low · Code quality · **CONFIRMED**

**Drobné chyby, duplicity a mrtvý kód napříč storefrontem a protokolovou vrstvou**

- **Místa a popis:**
  1. **Rozbitý Google Sitelinks SearchAction:** [src/lib/seo/json-ld.ts:186](../src/lib/seo/json-ld.ts#L186) generuje `/${channel}/search?q={search_term_string}`, ale [src/app/[channel]/(main)/search/page.tsx:53](../src/app/%5Bchannel%5D/%28main%29/search/page.tsx#L53) čte pouze `searchParams.query` a pro `?q=` vrací `404`. _Fix:_ přijímat `searchParams.query ?? searchParams.q` nebo sjednotit URL parametr.
  2. **Crash/špatná částka ve fallbacku `OrderReceipt`:** [src/mcp-server/tools/checkout.ts:458-459](../src/mcp-server/tools/checkout.ts#L458-L459) vrací při selhání načtení objednávky `currency: null, total: null`, zatímco [src/mcp-apps/src/components/OrderReceipt.tsx:24-34](../src/mcp-apps/src/components/OrderReceipt.tsx#L24-L34) a [ř. 48](../src/mcp-apps/src/components/OrderReceipt.tsx#L48) volají `fmtCurrency(payload.total, payload.currency)` — zobrazí `$0.00` nebo vyhodí `TypeError` (`null.toFixed`). _Fix:_ ošetřit `payload.total === null` (zobrazit `"—"`).
  3. **Neošetřený `JSON.parse` na Saleor stránkách:** [src/app/[channel]/(main)/pages/[slug]/page.tsx:67](../src/app/%5Bchannel%5D/%28main%29/pages/%5Bslug%5D/page.tsx#L67) parsuje `JSON.parse(content)` bez `try/catch` (a duplikuje `edjsHTML()` stejně jako `products/[slug]/page.tsx:89`). _Fix:_ použít již existující `parseEditorJSToHtml` ze [src/lib/editorjs.ts:41](../src/lib/editorjs.ts#L41).
  4. **Ořezávání base64 `=` paddingu v `parseSignatureHeader`:** [src/lib/protocols/shared/response.ts:62](../src/lib/protocols/shared/response.ts#L62) dělá `segment.trim().split("=")` místo dělení pouze na prvním `=` (`indexOf("=")`), čímž uřízne trailing `==` a koncovou uvozovku z ed25519 podpisu (dnes náhodně funguje jen díky toleranci `atob`). _Fix:_ parsovat pomocí `const idx = segment.indexOf("=")`.
  5. **Neomezené stránkovací smyčky + duplicitní feedy:** [src/app/api/products/feed.json/route.ts:191](../src/app/api/products/feed.json/route.ts#L191), [src/app/api/acp/products/feed/route.ts:110](../src/app/api/acp/products/feed/route.ts#L110) a [src/app/sitemap.ts:105](../src/app/sitemap.ts#L105) mají `while (hasNextPage)` bez horního limitu stránek a duplikují téměř identický GraphQL dotaz. _Fix:_ přidat pojistku `MAX_PAGES` (např. 100) a sdílený paginátor.
  6. **Neplatné `disallow` cesty v `robots.ts`:** [src/app/robots.ts:12](../src/app/robots.ts#L12) blokuje `/cart`, `/account`, `/login`, `/orders` bez prefixu `/*/`, takže channel-scoped cesty (např. `/default-channel/cart`) i `/oauth/` zůstávají crawlům otevřené.
  7. **Nedokončený webový checkout platební krok & mrtvý kód:** [src/checkout/views/saleor-checkout/payment-step.tsx:238-311](../src/checkout/views/saleor-checkout/payment-step.tsx#L238-L311) podporuje pouze `mirumee.payments.dummy` (při reálné bráně zobrazí chybu, přesto sbírá PAN/CVC do lokálního React state); v repu zůstává 25 nepoužívaných souborů v [src/_reference/](../src/_reference/README.md), zastaralý [src/ui/components/pdp/variant-selection/utils-legacy.ts](../src/ui/components/pdp/variant-selection/utils-legacy.ts), prázdný ternární výraz v [src/app/api/cron/abuse-scan/route.ts:32-34](../src/app/api/cron/abuse-scan/route.ts#L32-L34) a nevalidované `parseInt(searchParams.page)` v [src/app/[channel]/(main)/blog/page.tsx:34](../src/app/%5Bchannel%5D/%28main%29/blog/page.tsx#L34).

---

#### `PERF-06` · Low · Speed · **PLAUSIBLE**

**Duplicitní `<NavLinks>`/`<SearchBar>` v RSC stromu Headeru a bezpodmínečný `@vercel/speed-insights` na non-Vercel deployích**

- **Místo:** [src/ui/components/header.tsx:40-68](../src/ui/components/header.tsx#L40-L68), [src/app/layout.tsx:27](../src/app/layout.tsx#L27)
- **Co je špatně:** `Header` renderuje `<SearchBar>` i `<NavLinks>` dvakrát (desktop + uvnitř `MobileMenu`), což zdvojnásobuje jejich serializovaný RSC payload i při `display: none`. `<SpeedInsights />` načítá klientský skript `/_vercel/speed-insights/script.js` na každé stránce i při self-hostingu (Sliplane/Docker/Cloudflare Pages, kde vrací 404).
- **Doporučená oprava:** Podmínit `<SpeedInsights />` proměnnou `process.env.VERCEL` a v Headeru sdílet data navigace / vykreslit mobilní obsah jen při otevření nebo přes jediný datový fetch.

---

## Co je již solidní (na co nesahat)

- **Escapování JSON-LD (Block 1):** [src/lib/seo/json-ld.ts:241-249](../src/lib/seo/json-ld.ts#L241-L249) a `<JsonLdScript>` korektně escapují `<`, `>`, `&`, `U+2028`, `U+2029` a jsou použity na všech stránkách bez výjimky.
- **Fail-closed základy (Block 2 & 4):** `verifyLegacyBearer`, `POST /api/webhooks/saleor` (503 bez secretu + `timingSafeEqual` HMAC) a migrace ACP na `withAcpRoute` včetně smazání starých `validateAgentApiKey`/`validateOAuthToken` fungují čistě.
- **Vlastnictví objednávek na UCP/ACP (Block 3a):** `ownsOrder` v [src/app/api/ucp/rest/orders/[id]/route.ts](../src/app/api/ucp/rest/orders/%5Bid%5D/route.ts), `return/route.ts` a `acp/orders/[id]/route.ts` korektně vrací `404` ne-vlastníkům (bez prozrazení existence objednávky).
- **OAuth2 kryptografie a úložiště tokenů (Block 6, 9, 12):** Saleor tokeny byly bezpečně přesunuty z JWT do serverového `KvStore`; `verifyJwt` striktně vyžaduje `alg === "HS256"`, dekóduje `base64url` a používá `timingSafeEqual`; autorizační kódy jsou atomicky jednorázové (`getdel`), PKCE vynucuje výhradně `S256` a `redirect_uri` má přesnou shodu.
- **Konzistentní `KvStore` abstrakce (Block 9):** [src/lib/store/index.ts](../src/lib/store/index.ts) + `SupabaseKvStore` + `PrefixedStore` jsou čisté, edge-safe a umožňují soft-izolaci tenantů.
- **Kvalita TypeScriptu a sanitizace EditorJS / MCP Apps:** V aplikačním kódu (mimo `gql/` a `_reference/`) nebyl nalezen ani jeden `as any`, `: any` ani `@ts-ignore`; žádný serverový tajný klíč neuniká přes `NEXT_PUBLIC_*`; EditorJS výstup prochází `xss()` a MCP Apps mají dobře navrženou klasifikaci dat (`FIELD_CLASSES`) a `wrapAsData` framing.
