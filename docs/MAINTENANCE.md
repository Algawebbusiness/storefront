# Údržba šablony — co hlídat, aby projekt nezastaral

Šablona stojí na technologiích, které se vyvíjejí rychle: Next.js, React, MCP SDK
a hlavně protokoly agentního nakupování (UCP, ACP, MCP, WebMCP). Tento soubor
říká, co a jak často kontrolovat a co je vědomě odložené.

## Automatická kontrola

Workflow `.github/workflows/dependency-watch.yml` běží 1. den v měsíci (a jde
spustit ručně). Založí nebo aktualizuje issue **„Měsíční kontrola verzí“**
s výstupem `pnpm outdated` a s nejnovějšími verzemi protokolů a SDK. Issue je
připomínka, nic se samo neaktualizuje.

## Ruční postup aktualizace

1. `pnpm outdated` → minor/patch hromadně, major po jednom (changelog + Context7).
2. Ověření: `pnpm generate:all && pnpm build:mcp-apps && pnpm exec tsc --noEmit && pnpm lint && pnpm test:run && pnpm build`.
   Lokální `next build` potřebuje dočasné UCP podpisové klíče: `node scripts/generate-signing-keys.mjs`.
3. U vizuálních knihoven (Tailwind, Radix) porovnat screenshoty před/po.
4. Smoke test MCP serveru na `next start`, pro **obě** revize: `server/discover` (2026-07-28) a `initialize` (2025-11-25), pak `tools/list` a `tools/call get_store_info` na `/mcp`; nakonec volání nákupního nástroje na `/mcp/shop` bez tokenu musí vrátit `401` s hlavičkou `WWW-Authenticate` (`resource_metadata=…/mcp/shop`). Odpověď revize 2025-11-25 chodí jako SSE (`event: message` / `data: …`), revize 2026-07-28 jako JSON. Hotové požadavky jsou v `docs/mcp-apps-readme.md` (sekce Smoke test).

## Nasazení klientského obchodu — WebMCP

Jen pokud má obchod zapnuté WebMCP (`NEXT_PUBLIC_WEBMCP_ENABLED=true`, viz `docs/specs/webmcp.md`):

1. Zaregistrovat origin trial „WebMCP“ pro **každý** origin obchodu (`https://www.klient.cz`, případně i varianta bez `www`) na <https://developer.chrome.com/origintrials> a stejně tak pro Edge, pokud ho trial pokrývá.
2. Tokeny dát do `WEBMCP_ORIGIN_TRIAL_TOKENS` (čárkami oddělené) **před buildem** — root layout se předrenderuje, tokeny se čtou při buildu.
3. Po nasazení ověřit v Chrome DevTools → Application → Frames → Origin trials, že token je platný (status „Success“).
4. Token má omezenou platnost: datum vypršení zapsat do kalendáře; e-mail o obnovení chodí na účet, který trial registroval. Po obnově nový token + nový build.
5. Ruční kontrola: na stránce produktu v Chrome s WebMCP `await document.modelContext.getTools()` vrací osm nástrojů obchodu (`search_products` … `open_checkout`).

## Vědomě odložené (stav 2026-12-14)

Plán, doporučené pořadí a seznam rozhodnutí k těmto položkám: [`docs/specs/README.md`](specs/README.md).

| Co                                   | Máme                                                                                                                   | Nejnovější                             | Proč čekáme                                                                           | Kdy znovu zkusit                                                                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript                           | 6.0.3                                                                                                                  | 7.x                                    | `typescript-eslint` a `eslint-config-next` podporují jen `<6.1`                       | až typescript-eslint vydá podporu TS 7                                                                                                                    |
| Specifikace MCP — vypnutí 2025-11-25 | `/mcp` obsluhuje 2026-07-28 **i** 2025-11-25 (`createMcpHandler`)                                                      | 2026-07-28                             | Starou revizi stále používá většina klientů; souběh nic nestojí (rozhodnutí R6)       | Až bude stará revize pod 1 % provozu 90 dní po sobě (řádky `[mcp-telemetry]` v logu, pole `era`) a SDK oznámí konec; pak `legacy: "reject"`               |
| UCP                                  | vlastní API inspirované 2026-04-08                                                                                     | 2026-08-25                             | nutný přepis na skutečnou shodu se specifikací                                        | viz plán v `docs/specs/`                                                                                                                                  |
| ACP                                  | **experimentální**, ve výchozím stavu vypnuté vlastní API inspirované ACP (zapne ho jen `ACP_ENABLED=true`)            | 2026-04-17                             | protokol vypadá zastavený; zmrazeno rozhodnutím R4                                    | při spouštěči z `docs/specs/acp-2026-04-17.md` §8 (měsíční kontrola hlídá nové commity)                                                                   |
| WebMCP                               | stránkové nástroje za `NEXT_PUBLIC_WEBMCP_ENABLED` (vypnuto), API `document.modelContext` podle návrhu CG z 2026-12-10 | návrh W3C CG, Chrome/Edge origin trial | API se ještě mění (už se přesunulo z `navigator` a ztratilo metody); jen origin trial | při každé verzi šablony: changelog `webmachinelearning/webmcp` (`index.bs`) a stav origin trialu; postup a kontrolní seznamy v `docs/specs/webmcp.md` §10 |

Kde se verze protokolů v kódu nastavují:

- UCP: `src/lib/channels/ucp/capabilities.ts` (`UCP_VERSION`)
- ACP: `src/lib/channels/acp/types.ts` (hlavička „Spec version“)
- MCP: obsluhované revize určuje vstupní bod routy (`createMcpHandler` v `src/app/mcp/route.ts` a `src/app/mcp/shop/route.ts`), dokumentuje je `MCP_SERVED_REVISIONS` v `src/lib/channels/mcp/index.ts`. Konstanta `LATEST_PROTOCOL_VERSION` ze SDK označuje jen nejnovější revizi starého handshaku (`initialize`), ne nejnovější obsluhovanou revizi.

## Zdroje pro sledování protokolů

- UCP: https://github.com/Universal-Commerce-Protocol/ucp/releases, https://developers.google.com/merchant/ucp/latest-updates
- ACP: https://github.com/agentic-commerce-protocol/agentic-commerce-protocol, https://agentcommerceoptimization.com/data/protocol-changelog
- MCP: https://blog.modelcontextprotocol.io/, https://www.npmjs.com/package/@modelcontextprotocol/server
- WebMCP: https://github.com/webmachinelearning/webmcp

Odvozené projekty (např. `algaweb-site`) přebírají kód z této šablony. Po každé
větší aktualizaci nebo bezpečnostní opravě je potřeba změny přenést i tam.
