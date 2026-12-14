import { defaultLocale, type Locale } from "./config";

/**
 * Pick the UI locale from an Accept-Language header.
 *
 * Same rule the old middleware used when it wrote the NEXT_LOCALE cookie
 * (Czech → cs, anything else → en), except that a missing header keeps the
 * default locale, which is what crawlers (no Accept-Language, no cookies)
 * always received. An explicit choice in LocaleSwitcher is stored in the
 * NEXT_LOCALE cookie and takes precedence (see ./request.ts).
 */
export function detectLocale(acceptLanguage: string | null | undefined): Locale {
	const header = (acceptLanguage ?? "").trim().toLowerCase();
	if (!header) return defaultLocale;
	return header.includes("cs") ? "cs" : "en";
}
