/**
 * What the consent screen says about where an approval goes (MCP
 * authorization 2026-07-28: the redirect URI host MUST be shown for
 * metadata-document clients; CIMD draft: warn for local redirects).
 */

import { isLoopbackRedirect } from "./cimd";
import { parseScopes, type OAuthScope } from "./scopes";

export interface RedirectDisplay {
	/** "web": an https site; "device": a loopback or private-use-scheme app on this computer. */
	kind: "web" | "device";
	/** Host with a non-default port (punycode for IDNs, so look-alike names stay visible) or the app scheme. */
	target: string;
	/**
	 * For "web": whether the target is exactly the client_id host. No
	 * parent/sub-domain match: without a public-suffix list, a shared parent
	 * (github.io, co.uk) would pass for "the same site".
	 */
	sameSiteAsClient: boolean;
}

export function describeRedirect(redirectUri: string, clientHost: string): RedirectDisplay {
	const url = new URL(redirectUri);
	if (url.protocol === "https:") {
		return { kind: "web", target: url.host, sameSiteAsClient: url.host === clientHost };
	}
	if (isLoopbackRedirect(redirectUri))
		return { kind: "device", target: url.hostname, sameSiteAsClient: false };
	return { kind: "device", target: url.protocol.replace(/:$/, ""), sameSiteAsClient: false };
}

/** The scopes the consent screen lists: those requested that this client may be granted. */
export function consentScopes(requested: string, allowed: readonly OAuthScope[]): OAuthScope[] {
	return parseScopes(requested).filter((s) => allowed.includes(s));
}
