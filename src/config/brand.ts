/**
 * Brand Configuration
 *
 * Centralized branding settings for the storefront. The values come from the
 * site layer: set them in `src/site/config.ts` (`brand`), not here — this
 * file is core and a shop fork must not edit it (docs/SITES.md). Defaults live
 * in `src/lib/site/defaults.ts`.
 *
 * @example
 * ```tsx
 * import { brandConfig } from "@/config/brand";
 *
 * <title>{brandConfig.siteName}</title>
 * <p>© {new Date().getFullYear()} {brandConfig.copyrightHolder}</p>
 * ```
 */

import { siteConfig } from "@/lib/site/config";

export const brandConfig = siteConfig.brand;

/**
 * Helper to format page title using brand template.
 */
export function formatPageTitle(title: string): string {
	return brandConfig.titleTemplate.replace("%s", title);
}

/**
 * Get copyright text with specified year.
 * Use CopyrightText component for dynamic year in Server Components.
 */
export function getCopyrightText(year: number = new Date().getFullYear()): string {
	return `© ${year} ${brandConfig.copyrightHolder}. All rights reserved.`;
}
