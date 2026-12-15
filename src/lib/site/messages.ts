/**
 * next-intl messages: core `src/messages/<locale>.json` with the site's
 * `src/site/messages/<locale>.json` merged on top (site wins key by key).
 *
 * Put shop-only strings under a `site.*` namespace; overriding a core key
 * (e.g. `footer.brandTagline`) is allowed and is how a shop changes core copy
 * without editing core files.
 */

import type { Locale } from "@/i18n/config";

type Messages = Record<string, unknown>;

function isPlainObject(value: unknown): value is Messages {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Deep merge: nested objects merge, everything else from `override` replaces `base`. */
export function mergeMessages(base: Messages, override: Messages): Messages {
	const out: Messages = { ...base };
	for (const [key, value] of Object.entries(override)) {
		const current = out[key];
		out[key] = isPlainObject(current) && isPlainObject(value) ? mergeMessages(current, value) : value;
	}
	return out;
}

const cache = new Map<Locale, Promise<Messages>>();

/** Core + site messages for `locale`, loaded in parallel and merged once per locale. */
export function loadMessages(locale: Locale): Promise<Messages> {
	let messages = cache.get(locale);
	if (!messages) {
		messages = Promise.all([
			import(`../../messages/${locale}.json`).then((m: { default: Messages }) => m.default),
			import(`../../site/messages/${locale}.json`).then(
				(m: { default: Messages }) => m.default,
				() => ({}),
			),
		]).then(([core, site]) => mergeMessages(core, site));
		messages.catch(() => cache.delete(locale));
		cache.set(locale, messages);
	}
	return messages;
}
