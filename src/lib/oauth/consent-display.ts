/**
 * What the consent screen says about where an approval goes (MCP
 * authorization 2026-07-28: the redirect URI host MUST be shown for
 * metadata-document clients; CIMD draft: warn for local redirects).
 */

import { isLoopbackRedirect } from "./cimd";

export interface RedirectDisplay {
	/** "web": an https site; "device": a loopback or private-use-scheme app on this computer. */
	kind: "web" | "device";
	/** Host (punycode for IDNs, so look-alike names stay visible) or the app scheme. */
	target: string;
	/** For "web": whether the target is the client_id host or shares it as a parent/sub-domain. */
	sameSiteAsClient: boolean;
}

export function describeRedirect(redirectUri: string, clientHost: string): RedirectDisplay {
	const url = new URL(redirectUri);
	if (url.protocol === "https:") {
		const host = url.hostname;
		const sameSiteAsClient =
			host === clientHost || host.endsWith(`.${clientHost}`) || clientHost.endsWith(`.${host}`);
		return { kind: "web", target: host, sameSiteAsClient };
	}
	if (isLoopbackRedirect(redirectUri))
		return { kind: "device", target: url.hostname, sameSiteAsClient: false };
	return { kind: "device", target: url.protocol.replace(/:$/, ""), sameSiteAsClient: false };
}
