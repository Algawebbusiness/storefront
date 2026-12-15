import { getRequestConfig } from "next-intl/server";
import { cookies, headers } from "next/headers";
import { locales, type Locale } from "./config";
import { detectLocale } from "./detect";
import { loadMessages } from "@/lib/site/messages";

// Messages = core src/messages/<locale>.json + the site layer's
// src/site/messages/<locale>.json merged on top (src/lib/site/messages.ts).
export default getRequestConfig(async () => {
	const cookieStore = await cookies();
	const headerStore = await headers();

	// 1. Check cookie
	const cookieLocale = cookieStore.get("NEXT_LOCALE")?.value as Locale | undefined;
	if (cookieLocale && locales.includes(cookieLocale)) {
		return {
			locale: cookieLocale,
			messages: await loadMessages(cookieLocale),
		};
	}

	// 2. Detect from Accept-Language (PERF-01: no middleware cookie any more —
	//    an explicit choice is stored only when the visitor uses LocaleSwitcher)
	const locale = detectLocale(headerStore.get("accept-language"));

	return {
		locale,
		messages: await loadMessages(locale),
	};
});
