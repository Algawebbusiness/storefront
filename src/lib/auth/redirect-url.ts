/**
 * SEC-14: server-side guard for the `redirectUrl` Saleor embeds in account
 * e-mails (registration confirmation, password reset, account deletion).
 *
 * The e-mail link carries a one-time token, so whoever controls the link's
 * origin receives that token. A `redirectUrl` taken verbatim from the request
 * body would let an attacker trigger a real e-mail to the victim whose link
 * points at the attacker's domain (Saleor's ALLOWED_CLIENT_HOSTS is the second
 * line of defence, but it is an operator setting the storefront cannot see).
 *
 * Policy: keep the client's URL only when it is http(s), carries no
 * credentials and has exactly the storefront's own origin
 * (NEXT_PUBLIC_STOREFRONT_URL); otherwise use the server-built default.
 */

import { getBaseUrl } from "@/lib/seo/config";

const CHANNEL_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

/** A Saleor channel slug safe to splice into a URL path. */
export function isValidChannelSlug(channel: unknown): channel is string {
	return typeof channel === "string" && CHANNEL_SLUG_RE.test(channel);
}

/**
 * Resolve the redirect URL to hand to Saleor.
 *
 * @param candidate   value supplied by the client (may be anything)
 * @param channel     already-validated channel slug
 * @param defaultPath path under `/<channel>` used when the candidate is rejected
 *                    (e.g. "/login"; "" for the channel home)
 */
let warnedMissingBase = false;

export function resolveAuthRedirectUrl(candidate: unknown, channel: string, defaultPath: string): string {
	if (
		!process.env.NEXT_PUBLIC_STOREFRONT_URL &&
		process.env.NODE_ENV === "production" &&
		!warnedMissingBase
	) {
		warnedMissingBase = true;
		console.error(
			"[auth] NEXT_PUBLIC_STOREFRONT_URL is not set: account e-mail links (reset, confirmation) will point at http://localhost:3000",
		);
	}
	const base = new URL(getBaseUrl());
	const fallback = new URL(`/${channel}${defaultPath}`, base.origin).href;

	if (typeof candidate !== "string" || !candidate) return fallback;
	let url: URL;
	try {
		url = new URL(candidate);
	} catch {
		return fallback;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return fallback;
	if (url.username || url.password) return fallback;
	if (url.origin !== base.origin) return fallback;
	return url.href;
}
