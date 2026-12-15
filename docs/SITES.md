# Shopy jako forky šablony (site layer)

Každý e-shop je **samostatný git repozitář, fork šablony** `Algawebbusiness/storefront`.
Šablona dodává jádro: commerce, checkout, SEO, agentic vrstvu (UCP / ACP / MCP / WebMCP / OAuth).
Shop do jádra nesahá. Vlastní vzhled a úpravy drží v **site layer**, jednom ohraničeném místě.
Aktualizace ze šablony je pak obyčejný `git merge template/main`. Ten projde bez konfliktů, protože šablona a shop nikdy neupravují stejné soubory.

```
Algawebbusiness/storefront  (šablona, remote "template")
        │  git merge template/main     ← pnpm site:update / týdenní PR
        ▼
Algawebbusiness/<shop>      (fork, remote "origin") ── Coolify (Dockerfile)
        ├─ jádro: beze změn (hlídá pnpm site:drift)
        └─ site layer: src/site/**, public/site/**, (site) route groups
```

Obsah:

1. [Co komu patří](#1-co-komu-patří)
2. [Body rozšíření (kontrakt)](#2-body-rozšíření-kontrakt)
3. [Pravidla pro PPR a cache](#3-pravidla-pro-ppr-a-cache)
4. [Založení nového shopu](#4-založení-nového-shopu)
5. [Aktualizace ze šablony](#5-aktualizace-ze-šablony)
6. [`package.json`, lockfile a závislosti shopu](#6-packagejson-lockfile-a-závislosti-shopu)
7. [Kontrola driftu jádra](#7-kontrola-driftu-jádra)
8. [Povýšení úpravy do jádra](#8-povýšení-úpravy-do-jádra)
9. [Převzetí zkopírovaných shopů (adopce)](#9-převzetí-zkopírovaných-shopů-adopce)
10. [CI workflowy pro fork](#10-ci-workflowy-pro-fork)
11. [Pravidla pro správce šablony](#11-pravidla-pro-správce-šablony)
12. [Tahák](#12-tahák)

---

## 1. Co komu patří

| Oblast                                                                                                                                                                                                                                             | Vlastník                           | V shopu smíš                                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `src/site/**`                                                                                                                                                                                                                                      | **shop**                           | cokoli: config, sloty, komponenty, knihovny, překlady, CSS, fonty, GraphQL, testy                     |
| `public/site/**`                                                                                                                                                                                                                                   | **shop**                           | statické soubory: logo, obrázky, PDF. URL je `/site/...`                                              |
| `src/app/**/(site)/**` a `src/app/**/(site-<název>)/**`                                                                                                                                                                                            | **shop**                           | vlastní stránky a API routes                                                                          |
| `.github/workflows/site-*.yml`                                                                                                                                                                                                                     | **shop**                           | workflowy shopu (kopie z `docs/site-template/workflows/`)                                             |
| Brand assety: `src/app/{favicon.ico,icon.png,apple-icon.png,opengraph-image.png,twitter-image.png}`, `public/favicon-*.png`, `public/favicon-dark-*.png`, `public/android-chrome-*.png`, `public/apple-touch-icon*.png`, `public/site.webmanifest` | jádro, ale shop je smí **přepsat** | nahradit soubor (smazat ne). Next.js je hledá na pevných cestách, jinou cestu nastavit nejde          |
| `package.json`                                                                                                                                                                                                                                     | jádro                              | **jen přidávat** závislosti a skripty, viz [§ 6](#6-packagejson-lockfile-a-závislosti-shopu)          |
| `pnpm-lock.yaml`                                                                                                                                                                                                                                   | jádro                              | mění se jen spolu s přidanými závislostmi                                                             |
| `src/site/core-drift-allow.txt`                                                                                                                                                                                                                    | shop                               | dočasné výjimky pro úpravy jádra, každá s důvodem                                                     |
| `.env`, proměnné v Coolify                                                                                                                                                                                                                         | shop (mimo git)                    | vše, co je per-deploy (Saleor URL, kanál, klíče, `UCP_ENABLED`…)                                      |
| **vše ostatní** (`src/lib/**`, `src/ui/**`, `src/app/**` mimo `(site)`, `src/messages/*`, `src/styles/brand.css`, `globals.css`, `next.config.js`, `Dockerfile`, `.github/workflows/*` kromě `site-*`, dokumentace…)                               | **jádro**                          | **nic.** Pokud to bez změny jádra nejde: bod rozšíření → povýšení do jádra → výjimka (v tomto pořadí) |

Platí jednoduché pravidlo: **co shop změní v jádře, s tím bude mít konflikt při každé aktualizaci.**
`pnpm site:drift` to hlídá lokálně i v CI.

> Workflow šablony (`ci.yml`, `lint.yml`, `update_types.yml`…) poběží i ve forku.
> Pokud některý shop nechce, **vypni ho v GitHubu** (Actions → workflow → „Disable workflow“).
> Soubor nemaž. Smazání je drift a při každém merge by se vrátil.

---

## 2. Body rozšíření (kontrakt)

Jádro čte site layer **jen** přes bránu `src/lib/site/*`. Typy v `src/lib/site/types.ts` jsou stabilní kontrakt mezi šablonou a shopy.
Šablona smí přidávat volitelná pole s výchozí hodnotou. Nic nepřejmenuje a nesmaže bez migrační poznámky v tomto dokumentu.
ESLint hlídá, aby jádro neimportovalo `@/site/*` napřímo.

| Co chci změnit                                | Kde                                                                                              | Poznámka                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Název, popisky, kontakty, sociální sítě       | `src/site/config.ts` → `brand.*`                                                                 | Náhrada `src/config/brand.ts`, ten je teď jen shim. Projeví se v metadatech, JSON-LD, `llms.txt`, MCP Apps (`window.__BRAND__`).                                                                                                                                                                                                                  |
| Logo                                          | `brand.logo` + soubory v `public/site/`                                                          | `{type:"image", src, darkSrc?, width, height, alt?}` nebo textový wordmark `{type:"text", text, className?}`. `logo` se nahrazuje celé, neslučuje se.                                                                                                                                                                                             |
| Barvy, radius, typografické tokeny            | `src/site/theme.css`                                                                             | Načte se hned po `src/styles/brand.css`, takže vyhrává. **Jen CSS proměnné** (`:root`, `.dark`). Soubor se vkládá i do MCP Apps iframů, proto žádné `@import`, `@apply`, `@theme`, selektory komponent.                                                                                                                                           |
| Vlastní CSS (utility, komponenty, animace)    | `src/site/site.css`                                                                              | Importuje se na konci `globals.css`, po Tailwindu. Smí `@utility`, `@layer components`, `@keyframes`, `@theme` pro tokeny jen tohoto shopu. Tailwind skenuje i `src/site/**`, třídy v site komponentách fungují. Pravidla mimo `@layer` přebijí utility Tailwindu. Komponentové styly proto dávej do `@layer components`, aby šly přepsat třídou. |
| Fonty                                         | `src/site/fonts.ts` → `fontClassName`, v `theme.css` `--brand-font-sans` / `--brand-font-mono`   | `next/font` loader nastaví proměnnou a `fontClassName` jde na `<html>`. Příklad je v souboru.                                                                                                                                                                                                                                                     |
| Menu v hlavičce                               | `header.nav`: `allProductsLink`, `allProductsLabel`, `saleorMenu` (slug nebo `false`), `items`   | `items` jsou statické odkazy za položkami ze Saleoru. `"/cesta"` je relativní ke kanálu, `https://…` zůstane beze změny. Navigace je cachovaná, proto `label` je prostý text (ne `{t}`).                                                                                                                                                          |
| Tlačítka v hlavičce (přepínač motivu…)        | slot `HeaderActions`                                                                             | Renderuje se před uživatelským menu, uvnitř `<Suspense fallback={null}>`.                                                                                                                                                                                                                                                                         |
| Patička                                       | `footer.saleorMenu`, `footer.columns`, `footer.legalLinks`                                       | Sloupce se zobrazí, když je Saleor menu vypnuté nebo prázdné. `label`/`title` je text nebo `{ t: "klíč" }`. `channelScoped: true` přidá prefix kanálu.                                                                                                                                                                                            |
| Homepage                                      | slot `HomePage` + `home.title` / `home.description`                                              | JSON-LD a metadata zůstávají v jádře. Hotové sekce z jádra lze použít: `FeaturedProducts` z `@/ui/components/home/featured-products`. `home.title: { absolute: "…" }` obejde title template.                                                                                                                                                      |
| Providery kolem celé aplikace                 | slot `RootProviders`                                                                             | Např. `next-themes` `ThemeProvider`. **Client component** (nebo statická server komponenta), viz [§ 3](#3-pravidla-pro-ppr-a-cache).                                                                                                                                                                                                              |
| Celá hlavička / patička                       | sloty `Header` / `Footer`                                                                        | Úniková cesta: od té chvíle udržuješ celou komponentu sám, včetně oprav ze šablony. Napřed zkus config + `HeaderActions` + překlady.                                                                                                                                                                                                              |
| Konec `<body>`: cookie lišta, chat, analytika | slot `BodyEnd`                                                                                   | Uvnitř intl provideru a vlastního `<Suspense>`. Smí `useTranslations`, `usePathname`, `useSearchParams`, `next/script` (GTM, pixel).                                                                                                                                                                                                              |
| Ověření webu (Google, Bing, Seznam)           | `seo.verification`                                                                               | Next.js `metadata.verification`, např. `{ google: "…", other: { "msvalidate.01": "…", "seznam-wmt": "…" } }`. Ověřovací HTML soubor dej do `public/` (drift ho hlásí jen jako varování).                                                                                                                                                          |
| Vlastní stránky v sitemap.xml                 | `sitemap.entries`                                                                                | `[{ path: "/vazby", priority: 0.7 }]`. Cesta je relativní ke kanálu, `channelScoped: false` pro stránky mimo kanál.                                                                                                                                                                                                                               |
| Stránky s hlavičkou a patičkou shopu          | `src/app/[channel]/(main)/(site)/<cesta>/page.tsx`                                               | Route group nemění URL: `(site)/vazby/page.tsx` → `/<kanál>/vazby`. Layout `(main)` (hlavička, patička) se použije sám.                                                                                                                                                                                                                           |
| Stránky a API mimo kanál                      | `src/app/(site)/…`                                                                               | `src/app/(site)/api/flowers/route.ts` → `/api/flowers`. Víc skupin: `(site-marketing)` apod.                                                                                                                                                                                                                                                      |
| Komponenty, knihovny, store                   | `src/site/components/**`, `src/site/lib/**`                                                      | Import přes `@/site/…`. Jádro z `@/ui`, `@/lib` importovat smíš (je to API šablony). Počítej s tím, že se interní komponenty jádra mohou změnit, opraví to `tsc` po aktualizaci.                                                                                                                                                                  |
| GraphQL dotazy shopu                          | `src/site/graphql/*.graphql`                                                                     | Codegen je načítá spolu s jádrem (`pnpm run generate`). Operace a fragmenty pojmenuj s prefixem **`Site`** (`SitePageList`), aby nekolidovaly s budoucími dotazy šablony.                                                                                                                                                                         |
| Texty a překlady                              | `src/site/messages/cs.json`, `en.json`                                                           | Hluboké sloučení přes `src/messages/*`, vyhrává shop. Přepsat existující klíč jádra smíš. Nové klíče dávej pod namespace `site.*`. Obě jazykové verze musí mít stejné klíče (hlídá test).                                                                                                                                                         |
| Výchozí jazyk                                 | `i18n.defaultLocale` (`"cs"` / `"en"`)                                                           | Pro návštěvníky bez cookie / Accept-Language.                                                                                                                                                                                                                                                                                                     |
| Zapnutí / vypnutí funkcí                      | `features.*`: `blog`, `channelSelector`, `mcp`, `webmcp`, `ucp`, `acp`, `llmsTxt`, `productFeed` | Site flag umí **jen vypínat**. `false` vypne funkci i při zapnutém env, `true` nechá rozhodnout env (`UCP_ENABLED`, `ACP_ENABLED`, `NEXT_PUBLIC_WEBMCP_ENABLED`, `PAYLOAD_API_URL`, `SALEOR_APP_TOKEN`). Commitnutý config tak nikdy nezapne protokol, který potřebuje secrets.                                                                   |
| Next.js konfigurace                           | `src/site/next.config.mjs`                                                                       | Povolené klíče: `images.remotePatterns`, `redirects`, `rewrites`, `headers`, `transpilePackages`, `serverExternalPackages`, `outputFileTracingIncludes`, `experimental.optimizePackageImports`. Jiný klíč shodí build. Bezpečnostní hlavičky jádra vždy vyhrají.                                                                                  |
| Testy shopu                                   | `src/site/**/*.test.ts`                                                                          | Vitest projekt `site` (běží v `pnpm test:run`). Na rozdíl od testů jádra vidí skutečný `src/site/config.ts`.                                                                                                                                                                                                                                      |
| Dokumentace shopu                             | `src/site/README.md`                                                                             | Co je v shopu zvláštního, potřebné env, kontakty. `CLAUDE.md` ho načítá agentům automaticky.                                                                                                                                                                                                                                                      |
| Favicony, OG obrázky                          | přepsat brand assety (viz [§ 1](#1-co-komu-patří))                                               | Drift je toleruje.                                                                                                                                                                                                                                                                                                                                |

**Pravidla pro `src/site/config.ts`:**

- Jen data. Importovat smí jen `@/lib/site/*` (hlídá ESLint).
- Soubor se dostane do klientských bundlů i do MCP iframů: **žádná tajemství**, žádné `process.env` s tajnými hodnotami.
- Vyplň jen to, co shop mění. Objekty se slučují s výchozími hodnotami (`src/lib/site/defaults.ts`). Pole (`items`, `columns`, `legalLinks`) a `brand.logo` se nahrazují celé.

Ukázka:

```ts
// src/site/config.ts
import { defineSiteConfig } from "@/lib/site/define";

export default defineSiteConfig({
	id: "zahradnictvi",
	brand: {
		siteName: "Zahradnictví Hnojice",
		organizationName: "Zahradnictví Hnojice s.r.o.",
		copyrightHolder: "Zahradnictví Hnojice s.r.o.",
		titleTemplate: "%s | Zahradnictví Hnojice",
		description: "Řezané květiny, vazby a pokojové rostliny z Hnojic.",
		contactEmail: "info@example.cz",
		logo: {
			type: "image",
			src: "/site/logo.png",
			darkSrc: "/site/logo-white.png",
			width: 160,
			height: 48,
		},
	},
	header: { nav: { allProductsLabel: "Vše", items: [{ href: "/vazby", label: "Vazby na míru" }] } },
	footer: {
		saleorMenu: false,
		columns: [
			{
				title: { t: "footer.support" },
				links: [{ href: "/vazby", label: "Vazby na míru", channelScoped: true }],
			},
		],
	},
	home: { title: { absolute: "Zahradnictví Hnojice — květiny a vazby" } },
	features: { acp: false, webmcp: false },
});
```

```tsx
// src/site/slots.tsx
import type { SiteSlots } from "@/lib/site/types";
import { HomePage } from "./components/home";
import { ThemeToggle } from "./components/theme-toggle";
import { Providers } from "./components/providers"; // "use client" + next-themes ThemeProvider

export const slots: SiteSlots = { HomePage, HeaderActions: ThemeToggle, RootProviders: Providers };
```

**Co zatím jde jen změnou jádra** (při potřebě povýšit do šablony, [§ 8](#8-povýšení-úpravy-do-jádra)):

- třetí jazyk: `locales` v `src/i18n/config.ts`;
- překládané statické položky menu: `header.nav.items[].label` je prostý text, protože navigace je cachovaná;
- pravidla `robots.txt`;
- `pnpm-workspace.yaml` (`allowBuilds`, `overrides`);
- `Dockerfile`.

---

## 3. Pravidla pro PPR a cache

Aplikace běží s `cacheComponents: true` (Partial Prerendering). Statický shell se předrenderuje při buildu, dynamická místa se streamují uvnitř `<Suspense>`.
Chybně napsaný slot dokáže udělat dynamickou celou stránku, nebo shodit `next build`.

1. **`RootProviders` je mimo jakýkoli `<Suspense>`.** Musí být client component (`"use client"`) nebo server komponenta bez `cookies()`, `headers()`, `searchParams` a nekešovaných fetchů. Také bez `useSearchParams()` a navigačních hooků. Sledování stránek, cookie lištu a podobné věci dej do slotu `BodyEnd`, ten je uvnitř `<Suspense>`.
2. **`HomePage`, `HeaderActions`, `Header`, `Footer` a stránky v `(site)`:** dynamická data (cookies, uživatel, košík) jen uvnitř vlastního `<Suspense fallback={…}>`. `HeaderActions` už v `Suspense` je.
3. **Data ze Saleoru cachuj** funkcí s `"use cache"` + `cacheLife(...)` + `cacheTag(...)`. Vzor je `src/ui/components/home/featured-products.tsx` (tag `collection:<slug>` revaliduje webhook).
4. **Funkce s `"use cache"` nesmí číst `cookies()` ani `headers()`.** Potřebné hodnoty (kanál, jazyk) jí předej jako argumenty.
5. Jazyk čti přes `getTranslations()` / `useTranslations()`. Locale se určuje z cookie / Accept-Language, ne z URL.
6. Server-only tajemství čti v server kódu přes `process.env`, nikdy v `src/site/config.ts`.
7. Po změně slotu nebo stránky spusť `pnpm run build`. Build odhalí porušení PPR („Uncached data was accessed outside of `<Suspense>`“).

---

## 4. Založení nového shopu

Fork se zakládá **klonem a pushem** do nového repozitáře.
Tlačítko GitHubu „Use this template“ **nepoužívej**: vytvoří repo bez společné historie a každá aktualizace by pak potřebovala adopci.
Fork v rámci stejné organizace GitHub nepovolí, proto klon.

```bash
# 1. prázdné privátní repo Algawebbusiness/<shop> (bez README) vytvoř v GitHubu, pak:
git clone https://github.com/Algawebbusiness/storefront.git <shop>
cd <shop>
git remote rename origin template
git remote add origin https://github.com/Algawebbusiness/<shop>.git
git push -u origin main

# 2. prostředí
cp .env.example .env            # NEXT_PUBLIC_SALEOR_API_URL, NEXT_PUBLIC_DEFAULT_CHANNEL, NEXT_PUBLIC_STOREFRONT_URL…
pnpm install
pnpm run generate:all

# 3. site layer (jen tyto soubory)
#    src/site/config.ts      id, brand, logo, navigace, patička, features
#    src/site/theme.css      barvy (OKLCH), radius, font proměnné
#    src/site/fonts.ts       next/font
#    public/site/            logo a obrázky
#    src/site/README.md      popis shopu
#    favicony / OG obrázky   přepsat brand assety
pnpm dev

# 4. CI workflowy shopu
cp docs/site-template/workflows/site-*.yml .github/workflows/
#    + v GitHubu proměnná TEMPLATE_REPO a secret TEMPLATE_TOKEN (viz § 10)

# 5. ověření a commit
pnpm site:drift                 # OK: no unexplained core drift
pnpm run build
git add src/site public/site .github/workflows/site-*.yml src/app/*.png src/app/favicon.ico
git commit -m "feat(site): <shop> branding"
git push
```

**Coolify:** nová aplikace z repozitáře shopu, build pack _Dockerfile_ (je v rootu).
Build-time proměnné `NEXT_PUBLIC_*` nastav jako build args (Next je zapéká do bundlu), ostatní jako runtime env.
Statické soubory z `public/` (včetně `public/site/`) jsou ve standalone image.

Nastavení aplikace v Coolify (ověřeno na Zahradnictví, 15. 12. 2026):

- port `3000`, doména s `http://` (TLS ukončuje Cloudflare tunel; `https://` v Coolify vede na smyčku přesměrování),
- healthcheck: host **`127.0.0.1`**, cesta `/`, port `3000`. Výchozí `localhost` se v Alpine kontejneru přeloží na IPv6
  (`::1`), server ale poslouchá na IPv4 (`HOSTNAME=0.0.0.0`) a nasazení skončí jako „unhealthy“,
- `NEXT_PUBLIC_*` jako build i runtime proměnné, tajemství (`OAUTH_JWT_SECRET`, `UCP_SIGNING_KEY_ES256`, `DRAFT_MODE_SECRET`,
  `REVALIDATE_SECRET`, `SALEOR_WEBHOOK_SECRET`) jen runtime a jako literal (bez interpolace `$`),
- za Cloudflare tunelem `TRUSTED_IP_HEADER=cf-connecting-ip`,
- `STORE_TENANT_PREFIX=<shop>`, pokud víc shopů sdílí jedno úložiště stavu.

---

## 5. Aktualizace ze šablony

### Automaticky: `pnpm site:update`

```bash
pnpm site:update                 # fetch + merge template/main + ověření
pnpm site:update --skip-build    # bez next build (rychlejší)
pnpm site:update --no-verify     # jen merge (+ pnpm install)
pnpm site:update --verify-only   # bez merge: pnpm install (+ obnova lockfilu) a ověřovací řetězec (po ručním řešení konfliktů)
pnpm site:update --ref template/release-2027-01   # jiná větev / tag šablony
```

Co skript dělá:

1. Zkontroluje remote `template`, čistý working tree a že neběží jiný merge.
2. `git fetch template` a `git merge --no-ff --no-commit template/main`.
3. **Rutinní konflikty vyřeší sám:**

   | Soubor                        | Řešení                                                                                                                          |
   | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
   | `pnpm-lock.yaml`              | vezme verzi šablony a přegeneruje ji `pnpm install` (nový commit)                                                               |
   | `package.json`                | tříbodové sloučení po klíčích: změny šablony + přidané závislosti shopu (viz [§ 6](#6-packagejson-lockfile-a-závislosti-shopu)) |
   | site layer, brand assety      | verze shopu (šablona je měnit nemá, takovou změnu zkontroluj)                                                                   |
   | cokoli jiného (soubory jádra) | **nechá konflikt člověku**, merge zůstane otevřený, skript skončí s kódem 1                                                     |

4. Commitne merge (`chore(site): merge template …`, bez husky hooku; lint běží v řetězci).
   Když se změnily závislosti, spustí `pnpm install`. Frozen install, který selže, zopakuje s přegenerováním lockfilu a ten commitne. Když selže i to, ověření přeskočí, protože by běželo na starých `node_modules`.
5. Ověřovací řetězec: `generate:all` → `build:mcp-apps` → `tsc` (root + `src/mcp-apps`) → `lint` → `test:run` → `site:drift` → `build`.
6. Vypíše shrnutí: commity šablony, vyřešené konflikty, výsledky kroků. S `--summary-file <cesta>` ho uloží i jako Markdown (tělo PR v CI).

Výstupní kódy: `0` hotovo (nebo nic nového), `1` zbyly konflikty nebo selhalo ověření, `2` chyba nastavení (chybí remote, špinavý strom, nesdílená historie).

Bez spustitelného `pnpm` (blokovaný `pnpm.exe`, CI s corepackem) nastav příkaz proměnnou `SITE_PNPM`, např. `SITE_PNPM="corepack pnpm" pnpm site:update`, nebo `SITE_PNPM="npx pnpm" node scripts/site/update-from-template.mjs`.

### Ručně

```bash
git fetch template
git merge template/main
# konflikty: lockfile → git checkout --theirs pnpm-lock.yaml && pnpm install
#            package.json → vezmi verze šablony, nech přidané závislosti shopu
#            site layer → git checkout --ours <soubor>
#            jádro → viz níže
git commit
pnpm site:update --verify-only
```

### Konflikt v souboru jádra

Konflikt v jádře znamená, že shop jádro upravil (drift).
Správně ho vyřešíš tak, že **vezmeš verzi šablony** (`git checkout --theirs <soubor>`) a úpravu shopu přesuneš do site layer, nebo ji povýšíš do jádra ([§ 8](#8-povýšení-úpravy-do-jádra)).
Ponechat vlastní verzi lze jen se záznamem v `core-drift-allow.txt` a s vědomím, že konflikt přijde znovu.

### Týdenní PR

Workflow `site-template-update.yml` ([§ 10](#10-ci-workflowy-pro-fork)) každé pondělí spustí `site:update` ve větvi `site/template-update` a otevře nebo aktualizuje PR se shrnutím.
Když zbydou konflikty, založí issue s postupem. Merge PR = aktualizace shopu.

---

## 6. `package.json`, lockfile a závislosti shopu

- **Přidat závislost smíš:** `pnpm add embla-carousel-autoplay`. Drift přidané závislosti a skripty toleruje, lockfile se změní s nimi.
- **Měnit verze závislostí šablony nesmíš.** Je to drift a šablona by je při další aktualizaci posunula jinam.
  Potřebuješ novější verzi? Zvedni ji v šabloně, pak `pnpm site:update`.
- **Jméno balíčku** (`"name"`) zůstává ze šablony. Nemá vliv na nic a změna by byla drift.
- **Konflikt v `package.json`** řeší `site:update` sloučením po klíčích:
  - změny šablony (nové verze, skripty, `pnpm` nastavení) se převezmou;
  - přidané závislosti a skripty shopu zůstanou;
  - pořadí klíčů je podle šablony, sekce závislostí se seřadí abecedně.

  Skutečný konflikt nastane jen tehdy, když šablona i shop změnily **tutéž** hodnotu (např. verzi stejného balíčku). Skript ho vypíše a nechá člověku. Typicky vezmi verzi šablony.

- **Konflikt v `pnpm-lock.yaml`** se nikdy neřeší ručně. Vezmi verzi šablony a spusť `pnpm install` (ne frozen), lockfile se doplní o závislosti shopu. Skript to dělá sám a výsledek commitne zvlášť.
- Závislost, kterou potřebují dva a více shopů, patří do šablony ([§ 8](#8-povýšení-úpravy-do-jádra)).
- `pnpm-workspace.yaml` (např. `allowBuilds`) je soubor jádra. Výjimka pro shop jde přes allowlist, lepší je doplnit ji do šablony.

---

## 7. Kontrola driftu jádra

```bash
pnpm site:drift                  # porovná shop s merge-base s template/main (včetně necommitnutých změn)
pnpm site:drift --strict         # i varování selžou (nové soubory mimo site layer, staré výjimky)
pnpm site:drift --head HEAD      # jen commitnutý stav
pnpm site:drift --base template/release-2027-01
pnpm site:drift --json           # strojový výstup
```

Výstup dělí změněné soubory na:

- **site layer:** v pořádku;
- **ALLOWED:** brand assety, přidané závislosti, lockfile k nim, položky allowlistu;
- **WARNINGS:** nový statický soubor mimo site layer (`public/…`, `docs/…`, `*.md` v kořeni) a allowlist položka, která už nic nepokrývá;
- **CORE DRIFT:** upravený nebo smazaný soubor jádra, změněná verze závislosti, přidaný hook skript (`pre*`/`post*` existujícího skriptu, `postinstall`, `prepare`…).
  Také **nový kódový nebo konfigurační soubor mimo site layer**: cokoli v `src/`, `scripts/`, `.github/` (kromě `site-*.yml`) a v kořeni repa (např. `src/proxy.ts`, `instrumentation.ts`, `loading.tsx` v routě jádra). Mění chování jádra a později koliduje se souborem šablony na stejné cestě. Kontrola selže.

Kódy: `0` OK, `1` drift, `2` chybí `template` ref nebo společná historie. Skript nepotřebuje `pnpm install`, stačí `node`.

**Allowlist** `src/site/core-drift-allow.txt`: jedna položka na řádek, `<cesta nebo glob>  # důvod`. Důvod je povinný. Glob nesmí začínat zástupným znakem (`**`, `*/…`), první úsek cesty musí být konkrétní.
Každá položka je dluh, který přinese konflikt při aktualizaci. Patří tam jen přechodné stavy, např. „oprava čeká na šablonu, PR #123“.
Po povýšení do jádra položku smaž, jinak ji drift ohlásí jako starou.

---

## 8. Povýšení úpravy do jádra

Kdy povýšit:

- úpravu potřebují **dva a více shopů**, nebo
- jde udělat jen změnou jádra (chybí bod rozšíření), nebo
- jde o opravu chyby jádra (oprava patří všem).

Postup:

1. V repozitáři **šablony** větev `feat/...`, PR do `main`.
2. Úpravu napiš jako **volbu s neutrální výchozí hodnotou**:
   - nové pole přidej do `src/lib/site/types.ts` a výchozí hodnotu do `src/lib/site/defaults.ts`;
   - nebo přidej nový slot do `SiteSlots` a jádro bez něj vykreslí dosavadní variantu.

   Shopy, které volbu nepoužijí, se nesmí změnit. Ověř, že tabulka rout v `next build` a testy jádra jsou stejné.

3. Test do `__tests__/lib/site/` (výchozí hodnota + přepsání).
4. Řádek do této dokumentace (tabulka v [§ 2](#2-body-rozšíření-kontrakt)).
5. Merge do `main` šablony. V shopu pak:
   - `pnpm site:update`;
   - smaž vlastní kopii;
   - zapni volbu v `src/site/config.ts` nebo `slots.tsx`;
   - smaž položku allowlistu;
   - `pnpm site:drift`.

Šablona **nikdy** neupravuje soubory v `src/site/**`, ty patří shopům. Nová volba proto vždy dostane výchozí hodnotu v jádře.
Pokud nový bod rozšíření potřebuje nový soubor v `src/site/` (nový import z brány `src/lib/site/*`), šablona ho smí **přidat**. Do shopů se přidá bez konfliktu. Existující soubory site layer šablona nemění.

---

## 9. Převzetí zkopírovaných shopů (adopce)

`zahradnictvi-paper` a `algaweb-site` vznikly kopií starší verze šablony a nemají s ní společnou historii.
Jednorázová adopce je napojí. Potom už běží normální `pnpm site:update`.

### Postup

```bash
cd <shop>
git status                                  # musí být čisto
git switch -c site/adoption
git remote add template https://github.com/Algawebbusiness/storefront.git
git fetch template

pnpm site:update --adopt
```

`--adopt` udělá:

1. Otaguje současný stav shopu jako `site-pre-adoption-<datum>` (záloha; všechny verze shopu z ní obnovíš).
2. Spustí `git merge --allow-unrelated-histories -X theirs template/main`. **Vyhrává šablona:** konfliktní soubory dostanou verzi šablony, soubory jen ze šablony se přidají, soubory jen ze shopu zůstanou.
3. Commitne merge. Tento jeden commit jde bez husky hooku, protože obsahuje ještě nepřenesené soubory shopu.
4. Vypíše **adopční report**:
   - soubory, kde shop přišel o svou verzi (`git diff template/main site-pre-adoption-<datum> -- <cesta>` ukáže, co přenést);
   - soubory shopu mimo site layer;
   - závislosti shopu, které šablona nemá.

Ručně (bez skriptu):

```bash
git tag site-pre-adoption-$(date +%F)
git merge --allow-unrelated-histories --no-commit -X theirs template/main
git checkout --theirs -- . && git add -A    # zbylé add/add konflikty → verze šablony
HUSKY=0 git commit -m "chore(site): adopt template (unrelated histories, template wins)"
```

Potom:

5. **Přenes úpravy** do site layer podle reportu a tabulek níže. Commituj po částech, už s hookem.
6. **Smaž pozůstatky staré šablony**, tedy soubory jen ze shopu, které nejsou úpravou shopu (`git rm`).
7. `pnpm site:update --verify-only` opakuj, dokud není vše zelené. `pnpm site:drift` musí hlásit `OK`.
8. Nasaď na staging v Coolify a **vizuálně porovnej** se současným webem (homepage, PDP, košík, checkout, vlastní stránky).
9. PR `site/adoption` → `main` shopu.

> Když se adopce nepovede: `git reset --hard site-pre-adoption-<datum>`.
> Na `main` shopu se nic nezměnilo, dokud nemergneš PR.

Pokud je shop malý, je adopce dražší než nový fork. Pak je jednodušší založit nový shop ([§ 4](#4-založení-nového-shopu)) a přenést úpravy ručně.
Výsledek je stejný: stejný site layer, čistá historie.

### Zahradnictví (`zahradnictvi-paper`)

| Ve shopu dnes                                                                                                               | Kam v site layer                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| hodnoty v `src/config/brand.ts`                                                                                             | `src/site/config.ts` → `brand`                                                                                 |
| logo, `public/logo-white.png`                                                                                               | `public/site/` + `brand.logo` (`src`, `darkSrc`)                                                               |
| barvy v `globals.css` / `brand.css`                                                                                         | `src/site/theme.css` (jen proměnné), ostatní CSS `src/site/site.css`                                           |
| fonty v `src/app/layout.tsx`                                                                                                | `src/site/fonts.ts` + `--brand-font-sans` v `theme.css`                                                        |
| homepage `src/ui/components/home/*` (hero-banner, occasions, testimonials, faq, about, trust-badges, quick-category-access) | `src/site/components/home/*` + slot `HomePage`                                                                 |
| `public/images/hero/*`                                                                                                      | `public/site/images/hero/*` (uprav cesty v komponentách)                                                       |
| `src/ui/components/theme-toggle.tsx` + `next-themes` provider                                                               | `src/site/components/theme-toggle.tsx` → slot `HeaderActions`; `ThemeProvider` (client) → slot `RootProviders` |
| stránka `src/app/[channel]/(main)/bouquet-builder/page.tsx`                                                                 | `src/app/[channel]/(main)/(site)/bouquet-builder/page.tsx` (URL se nemění)                                     |
| `src/ui/components/bouquet/*`, `src/stores/bouquet-store.ts`                                                                | `src/site/components/bouquet/*`, `src/site/lib/bouquet-store.ts`                                               |
| API `src/app/api/flowers`, `src/app/api/generate-bouquet`                                                                   | `src/app/(site)/api/flowers/route.ts`, `src/app/(site)/api/generate-bouquet/route.ts` (URL se nemění)          |
| `src/graphql/PageList.graphql`                                                                                              | `src/site/graphql/SitePageList.graphql` (přejmenuj operaci na `SitePageList`)                                  |
| `src/ui/components/blog/blog-card.tsx`                                                                                      | `src/site/components/blog-card.tsx` (nebo zahodit, pokud stačí blog šablony)                                   |
| odkazy v patičce                                                                                                            | `footer.columns` / `footer.legalLinks`                                                                         |
| texty navíc v `src/messages/*.json`                                                                                         | `src/site/messages/*.json` (jen rozdíl proti šabloně)                                                          |
| závislosti `zustand`, `next-themes`, `embla-carousel-autoplay`                                                              | `pnpm add …` (přidání drift toleruje)                                                                          |
| `src/middleware.ts` (cookie `NEXT_LOCALE`), `src/lib/i18n.tsx`                                                              | **smazat.** Šablona určuje jazyk bez middleware (next-intl + Accept-Language)                                  |
| `src/ui/components/pdp/variant-selection/utils-legacy.ts`                                                                   | pozůstatek staré šablony, smazat, pokud ho nic nepoužívá                                                       |
| favicony, `opengraph-image.png`                                                                                             | zůstanou. Adopce brand assety shopu ponechá (verze šablony je nepřepíše)                                       |

### Algaweb web (`algaweb-site`)

| Ve shopu dnes                                                                                                                                                                              | Kam                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/protocols/**`, `src/mcp-server/**`, UCP routes navíc (`carts/[id]/lines`, `…/loyalty`, `orders/[id]/return`, `payment-mandates`, `catalog/categories`, `catalog/products/[slug]`) | **smazat.** Stará agentic vrstva; šablona ji nahradila v `src/lib/channels/**` (UCP `2026-08-25`, returns a loyalty z UCP odešly) |
| stránky `agent-commerce`, `aplikace`                                                                                                                                                       | `src/app/[channel]/(main)/(site)/agent-commerce/page.tsx`, `…/(site)/aplikace/page.tsx`                                           |
| `src/ui/components/marketing/*`                                                                                                                                                            | `src/site/components/marketing/*`; `marketing/home.tsx` → slot `HomePage`                                                         |
| `src/lib/hosting-app-descriptions.ts`                                                                                                                                                      | `src/site/lib/hosting-app-descriptions.ts`                                                                                        |
| odkazy `/agent-commerce`, `/aplikace` v patičce                                                                                                                                            | `footer.columns` s `channelScoped: true`, případně `header.nav.items`                                                             |
| brand, barvy, fonty, logo                                                                                                                                                                  | `config.ts` / `theme.css` / `fonts.ts` / `public/site/`                                                                           |
| agentic funkce                                                                                                                                                                             | nechat zapnuté (výchozí). Zapínají se env proměnnými v Coolify (`UCP_ENABLED`, `UCP_SIGNING_KEY_ES256`…)                          |

Stránka v `(site)` nesmí mít stejnou URL jako stránka jádra. Build pak skončí chybou „two parallel pages that resolve to the same path“. URL jádra jsou rezervované.

---

## 10. CI workflowy pro fork

Šablona je nese v `docs/site-template/workflows/`, ne v `.github/workflows/`, protože v šabloně samotné nedávají smysl (šablona nemá remote `template`).
Do shopu je zkopíruj:

```bash
cp docs/site-template/workflows/site-*.yml .github/workflows/
```

| Soubor                     | Spouštění                       | Co dělá                                                                                                                                                                           |
| -------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `site-drift.yml`           | každý PR + push do `main`       | `check-core-drift.mjs` proti `template/main`. Selže při driftu, s anotacemi u souborů. Nastav ho jako **required check** v branch protection.                                     |
| `site-template-update.yml` | každé pondělí 05:17 UTC + ručně | `site:update` ve větvi `site/template-update`. Otevře nebo aktualizuje PR se shrnutím. Při konfliktech založí issue. Ruční commity ve větvi update nepřepíše (jen upozorní v PR). |

Nastavení v GitHubu shopu (Settings → Secrets and variables → Actions):

| Název                                                       | Typ      | Hodnota                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TEMPLATE_REPO`                                             | variable | `Algawebbusiness/storefront` (výchozí)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `TEMPLATE_TOKEN`                                            | secret   | fine-grained PAT s **Contents: read** jen na repozitář šablony. Šablona je privátní a `GITHUB_TOKEN` shopu ji nepřečte.                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `SITE_UPDATE_TOKEN`                                         | secret   | doporučené: fine-grained PAT nebo token GitHub App na repozitáři shopu s **Contents, Pull requests a Workflows: write**. **Povinné**, kdykoli šablona změní `.github/workflows/*`: `GITHUB_TOKEN` workflow soubory pushnout nesmí a job pak skončí srozumitelnou chybou. Bez tokenu založí PR `GITHUB_TOKEN`: zapni v Settings → Actions → General „Allow GitHub Actions to create and approve pull requests“ a počítej s tím, že na takovém PR GitHub **nespustí** ostatní workflowy (CI, drift). Ověřovací řetězec běží přímo v update workflow a výsledek je v těle PR. |
| `NEXT_PUBLIC_SALEOR_API_URL`, `NEXT_PUBLIC_DEFAULT_CHANNEL` | variable | volitelné: Saleor a kanál pro codegen a build v update workflow (výchozí je demo instance jako v `ci.yml`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `SITE_UPDATE_SKIP_BUILD`                                    | variable | volitelné: `true` vynechá `next build` v plánovaných bězích (ruční běh má přepínač `skip_build`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Když šablona workflowy změní, `site:update` to napíše do shrnutí („Fork workflow templates changed“). Zkopíruj je znovu.

Update workflow nikdy nepřepíše ruční commity ve větvi `site/template-update`, dokud je její PR otevřený (jen upozorní komentářem). Push dělá s `--force-with-lease`. Když se šablona od minulého běhu nezměnila, nepushuje nic a PR si nechá SHA i schválení.

> Workflow šablony `ci.yml` (core) volá codegen proti demo Saleoru (`storefront1.saleor.cloud`). Pokud má shop GraphQL dokumenty proti vlastnímu schématu, CI forku selže.
> Řešení patří do šablony (číst `vars.NEXT_PUBLIC_SALEOR_API_URL` s demo URL jako výchozí hodnotou), ne do forku.

---

## 11. Pravidla pro správce šablony

- `src/site/**` je po vzniku shopů **zamčené**: šablona nemění existující soubory site layer. Nový soubor jen při novém bodu rozšíření ([§ 8](#8-povýšení-úpravy-do-jádra)).
- Nové volby vždy s výchozí hodnotou v `src/lib/site/defaults.ts`, která zachová dosavadní chování.
- Kontrakt v `src/lib/site/types.ts` se nepřejmenovává ani nemaže. Když to jinak nejde, přidej sem migrační poznámku a deprecated alias aspoň na jednu aktualizaci.
- Brand assety (favicony, OG obrázky) a soubory s častými změnami ve shopech (`package.json`) měň v šabloně jen s důvodem.
- Před vydáním: `pnpm exec vitest run __tests__/lib/site __tests__/scripts`, plný řetězec a porovnání tabulky rout z `next build`.
- Velké změny jádra oznam v PR šablony. Týdenní update PR ve shopech je ukážou.

---

## 12. Tahák

```bash
# nový shop
git clone https://github.com/Algawebbusiness/storefront.git <shop> && cd <shop>
git remote rename origin template && git remote add origin https://github.com/Algawebbusiness/<shop>.git

# denní práce: jen src/site/**, public/site/**, (site) routes
pnpm site:drift

# aktualizace
pnpm site:update               # nebo: git fetch template && git merge template/main
pnpm site:update --verify-only # po ručním řešení konfliktů

# první napojení zkopírovaného shopu
pnpm site:update --adopt
```

| Potřebuju…                | Použij                                     |
| ------------------------- | ------------------------------------------ |
| jiný název / logo         | `src/site/config.ts` → `brand`             |
| jiné barvy                | `src/site/theme.css`                       |
| jiný font                 | `src/site/fonts.ts` + `theme.css`          |
| vlastní homepage          | slot `HomePage`                            |
| tlačítko v hlavičce       | slot `HeaderActions`                       |
| provider (téma, store)    | slot `RootProviders`                       |
| cookie lištu, analytiku   | slot `BodyEnd`                             |
| stránku v sitemap.xml     | `sitemap.entries`                          |
| ověření pro Google/Seznam | `seo.verification`                         |
| novou stránku             | `src/app/[channel]/(main)/(site)/<cesta>/` |
| nové API                  | `src/app/(site)/api/<cesta>/route.ts`      |
| jiný text                 | `src/site/messages/*.json`                 |
| vypnout funkci            | `features.<název>: false`                  |
| obrázky z jiné domény     | `src/site/next.config.mjs` → `images`      |
| upravit soubor jádra      | povýšit do jádra (§ 8), dočasně allowlist  |
