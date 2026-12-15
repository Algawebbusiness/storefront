/**
 * PERF-03: decide whether a request *might* carry a Saleor customer session
 * without calling Saleor.
 *
 * The old check (`cookieStore.getAll().length > 0`) was true for practically
 * every visitor — locale, `checkoutId-<channel>` and analytics cookies all
 * count — so every page view fired an uncached `CurrentUser` query. Only the
 * auth SDK's own cookies indicate a session. The refresh token is the one
 * that matters: the access token expires after 15 minutes while the refresh
 * token keeps the customer signed in for 7 days.
 */

import { encodeCookieName } from "./constants";

const REFRESH_TOKEN_SUFFIX = "saleor_auth_module_refresh_token";
const ACCESS_TOKEN_SUFFIX = "saleor_auth_access_token";

/** Cookie names the auth SDK writes for `saleorApiUrl` (see src/lib/auth/server.ts). */
export function saleorAuthCookieNames(saleorApiUrl: string): string[] {
	return [
		encodeCookieName(`${saleorApiUrl}+${REFRESH_TOKEN_SUFFIX}`),
		encodeCookieName(`${saleorApiUrl}+${ACCESS_TOKEN_SUFFIX}`),
	];
}

/**
 * True when the cookie jar holds a non-empty Saleor auth cookie for the
 * configured API. If the API URL is unknown, fall back to a suffix match so a
 * session is never missed.
 */
export function hasSaleorAuthCookie(
	cookies: ReadonlyArray<{ name: string; value: string }>,
	saleorApiUrl: string | undefined = process.env.NEXT_PUBLIC_SALEOR_API_URL,
): boolean {
	if (saleorApiUrl) {
		const names = new Set(saleorAuthCookieNames(saleorApiUrl));
		return cookies.some((c) => names.has(c.name) && c.value !== "");
	}
	return cookies.some(
		(c) => c.value !== "" && (c.name.endsWith(REFRESH_TOKEN_SUFFIX) || c.name.endsWith(ACCESS_TOKEN_SUFFIX)),
	);
}
