"use client";

import { useEffect } from "react";
import { useLocale } from "next-intl";

/**
 * PERF-01: the root <html> is static (so cacheComponents can prerender it) and
 * therefore carries the default locale. This keeps `lang` correct for
 * assistive technology once the visitor's real locale is known on the client.
 */
export function HtmlLangSync() {
	const locale = useLocale();
	useEffect(() => {
		document.documentElement.lang = locale;
	}, [locale]);
	return null;
}
