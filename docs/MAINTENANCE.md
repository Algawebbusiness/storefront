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
4. Smoke test MCP serveru: `initialize`, `tools/list`, `tools/call get_store_info` na `/mcp`.

## Vědomě odložené (stav 2026-12-14)

Plán, doporučené pořadí a seznam rozhodnutí k těmto položkám: [`docs/specs/README.md`](specs/README.md). Pozor: důvod u řádku „Specifikace MCP“ už neplatí (SDK 2.x revizi 2026-07-28 umí, jen se musí zapnout) — viz tamtéž.

| Co | Máme | Nejnovější | Proč čekáme | Kdy znovu zkusit |
|---|---|---|---|---|
| TypeScript | 6.0.3 | 7.x | `typescript-eslint` a `eslint-config-next` podporují jen `<6.1` | až typescript-eslint vydá podporu TS 7 |
| Specifikace MCP | 2025-11-25 | 2026-07-28 (bezstavová) | oficiální SDK `@modelcontextprotocol/server` 2.5 ji ještě neumí | až SDK vydá podporu 2026-07-28 |
| UCP | 2026-04-08 | 2026-08-25 | nekompatibilní změny, samostatný vývoj | viz plán v `docs/specs/` |
| ACP | 2026-01-30 (deprecated) | 2026-04-17 | samostatný vývoj | viz plán v `docs/specs/` |
| WebMCP | — | návrh W3C | nová funkce, ne aktualizace | viz plán v `docs/specs/` |

Kde se verze protokolů v kódu nastavují:

- UCP: `src/lib/protocols/ucp/capabilities.ts` (`UCP_VERSION`)
- ACP: `src/lib/protocols/acp/types.ts` (hlavička „Spec version“)
- MCP: `LATEST_PROTOCOL_VERSION` z `@modelcontextprotocol/server`

## Zdroje pro sledování protokolů

- UCP: https://github.com/Universal-Commerce-Protocol/ucp/releases, https://developers.google.com/merchant/ucp/latest-updates
- ACP: https://github.com/agentic-commerce-protocol/agentic-commerce-protocol, https://agentcommerceoptimization.com/data/protocol-changelog
- MCP: https://blog.modelcontextprotocol.io/, https://www.npmjs.com/package/@modelcontextprotocol/server
- WebMCP: https://github.com/webmachinelearning/webmcp

Odvozené projekty (např. `algaweb-site`) přebírají kód z této šablony. Po každé
větší aktualizaci nebo bezpečnostní opravě je potřeba změny přenést i tam.
