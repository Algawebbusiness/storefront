/**
 * SITE LAYER — this shop's settings (owned by the fork, never by the template).
 *
 * Empty = the template's neutral defaults (src/lib/site/defaults.ts).
 * Override only what this shop changes; objects merge over the defaults,
 * arrays and `brand.logo` replace them. All options with docs:
 * src/lib/site/types.ts (`SiteConfig`) and docs/SITES.md.
 *
 * Data only: this module is bundled into client components and MCP Apps
 * iframes — no secrets, no imports besides `@/lib/site/*`.
 *
 * Example:
 *   export default defineSiteConfig({
 *     id: "zahradnictvi",
 *     brand: {
 *       siteName: "Zahradnictví Hnojice",
 *       titleTemplate: "%s | Zahradnictví Hnojice",
 *       logo: { type: "image", src: "/site/logo.png", darkSrc: "/site/logo-white.png", width: 160, height: 48 },
 *     },
 *     header: { nav: { allProductsLink: false } },
 *     features: { acp: false },
 *   });
 */

import { defineSiteConfig } from "@/lib/site/define";

export default defineSiteConfig({});
