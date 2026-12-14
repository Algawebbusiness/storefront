import { getRequestConfig } from "next-intl/server";
import { cookies, headers } from "next/headers";
import { locales, type Locale } from "./config";
import { detectLocale } from "./detect";

export default getRequestConfig(async () => {
	const cookieStore = await cookies();
	const headerStore = await headers();

	// 1. Check cookie
	const cookieLocale = cookieStore.get("NEXT_LOCALE")?.value as Locale | undefined;
	if (cookieLocale && locales.includes(cookieLocale)) {
		return {
			locale: cookieLocale,
			messages: (await import(`../messages/${cookieLocale}.json`)).default,
		};
	}

	// 2. Detect from Accept-Language (PERF-01: no middleware cookie any more —
	//    an explicit choice is stored only when the visitor uses LocaleSwitcher)
	const locale = detectLocale(headerStore.get("accept-language"));

	return {
		locale,
		messages: (await import(`../messages/${locale}.json`)).default,
	};
});
