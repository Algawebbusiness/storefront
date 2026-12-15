# Brand Customization (site layer)

Every shop is a git fork of this template. A shop's look and customizations live in the **site layer** only, so template updates merge without conflicts. Full contract (Czech): [`docs/SITES.md`](../../../docs/SITES.md).

> Do NOT edit `src/config/brand.ts`, `src/styles/brand.css`, `src/app/globals.css`, `src/app/layout.tsx`, header/footer components or `src/messages/*` in a shop. Those are core files; `pnpm site:drift` fails on them.

---

## Quick Start for a New Shop

### Step 1: Brand + navigation (`src/site/config.ts`)

```typescript
import { defineSiteConfig } from "@/lib/site/define";

export default defineSiteConfig({
	id: "kvetiny-jana",
	brand: {
		siteName: "Květiny Jana",
		copyrightHolder: "Jana Nováková",
		organizationName: "Květiny Jana",
		defaultBrand: "Květiny Jana",
		tagline: "Čerstvé květiny s doručením po celé ČR.",
		description: "Online květinářství s čerstvými kyticemi a dekoracemi.",
		logoAriaLabel: "Květiny Jana",
		titleTemplate: "%s | Květiny Jana",
		contactEmail: "info@kvetiny-jana.cz",
		social: { instagram: "kvetiny.jana", facebook: "https://facebook.com/kvetinyjana" },
		logo: { type: "image", src: "/site/logo.svg", darkSrc: "/site/logo-white.svg", width: 140, height: 40 },
	},
	header: { nav: { allProductsLabel: "Vše" } },
	features: { acp: false },
});
```

Only set what differs from `src/lib/site/defaults.ts`. Objects merge; arrays and `brand.logo` replace. Data only — no secrets (bundled to the client).

### Step 2: Colors + radius (`src/site/theme.css`)

Plain CSS custom properties only (also inlined into MCP Apps iframes):

```css
:root {
	--primary: oklch(0.45 0.12 145);
	--primary-foreground: oklch(0.98 0 0);
	--radius: 0.75rem;
}
.dark {
	--primary: oklch(0.7 0.12 145);
}
```

Token names: see `src/styles/brand.css` (core defaults). Tailwind-aware CSS (`@utility`, `@layer components`, `@keyframes`) goes to `src/site/site.css`.

### Step 3: Logo, images, favicons

- Logo and images → `public/site/` (served at `/site/...`), referenced from `brand.logo`.
- Favicons / OG images: overwrite the brand-asset files in place (`src/app/favicon.ico`, `icon.png`, `apple-icon.png`, `opengraph-image.png`, `twitter-image.png`, `public/favicon-*.png`, `public/apple-touch-icon*.png`, `public/site.webmanifest`).

### Step 4: Fonts (`src/site/fonts.ts`)

```ts
import { Readex_Pro } from "next/font/google";
const readex = Readex_Pro({ subsets: ["latin", "latin-ext"], variable: "--font-readex", display: "swap" });
export const fontClassName = readex.variable;
```

Then in `src/site/theme.css`: `:root { --brand-font-sans: var(--font-readex); }`.

### Step 5: Texts and locale

- Overrides / new strings → `src/site/messages/cs.json` + `en.json` (deep-merged over core; new keys under `site.*`; keep both files' keys in sync).
- Default locale → `i18n: { defaultLocale: "en" }` in `src/site/config.ts`.

### Step 6: Homepage, header actions, providers (`src/site/slots.tsx`)

```tsx
export const slots: SiteSlots = { HomePage, HeaderActions: ThemeToggle, RootProviders: Providers };
```

Components live in `src/site/components/`. PPR rules: `RootProviders` must be a client component (no cookies/headers); dynamic data only inside `<Suspense>`; Saleor reads via `"use cache"` + `cacheTag` (pattern: `src/ui/components/home/featured-products.tsx`).

## Extra pages and APIs

- Page with the shop shell: `src/app/[channel]/(main)/(site)/<route>/page.tsx`
- Root page / API: `src/app/(site)/api/<route>/route.ts`
- GraphQL documents: `src/site/graphql/*.graphql`, operation names prefixed `Site`

## Verify

```bash
pnpm site:drift      # must print "OK: no unexplained core drift"
pnpm run build
```

## Need a core change?

Promote it to the template as an option with a neutral default (`src/lib/site/types.ts` + `defaults.ts`), then `pnpm site:update` in the shop. Temporary exceptions: `src/site/core-drift-allow.txt` (`<glob>  # reason`).
