import { siteConfig } from "@/lib/site/config";

export const locales = ["cs", "en"] as const;
export type Locale = (typeof locales)[number];

/** Default UI locale: `i18n.defaultLocale` in src/site/config.ts (template: "cs"). */
export const defaultLocale: Locale = locales.includes(siteConfig.i18n.defaultLocale)
	? siteConfig.i18n.defaultLocale
	: "cs";
