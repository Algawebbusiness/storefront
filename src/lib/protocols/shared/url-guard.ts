/**
 * SSRF guard for agent-supplied outbound URLs (CWE-918): the return
 * `webhook_url` and the `UCP-Agent: profile="…"` URL (code review SEC-02/05).
 *
 * Two layers:
 *  1. `validateOutboundUrl` — static check of the URL itself: https only, no
 *     credentials, no internal hostnames (trailing dots stripped), and no IP
 *     literal in a private/reserved range. IPv6 literals are fully parsed, so
 *     IPv4-mapped / IPv4-compatible / SIIT / NAT64 / 6to4 forms are checked
 *     against the IPv4 they embed — WHATWG `URL` serialises `[::ffff:127.0.0.1]`
 *     as `[::ffff:7f00:1]`, which a substring check cannot see.
 *  2. `isBlockedIpAddress` — the same range check, applied by `safeFetch`
 *     (./safe-fetch) to every address a hostname RESOLVES to, at connect time,
 *     which closes DNS-rebinding / `127.0.0.1.nip.io` style bypasses.
 *
 * Callers must not fetch agent-supplied URLs directly — use `safeFetch`.
 */

export type UrlGuardResult = { ok: true; url: URL } | { ok: false; reason: string };

export interface OutboundUrlOptions {
	/**
	 * Optional operator allowlist of host suffixes. When non-empty, the host must
	 * ALSO match one of them exactly or as a dot-suffix. It only narrows the
	 * permitted targets: every private-range check (and, in `safeFetch`, the
	 * resolved-address check) still applies — whoever controls DNS for an
	 * allowlisted domain must not be able to point it at 127.0.0.1 or the
	 * metadata service.
	 */
	allowlist?: readonly string[];
}

/**
 * Operator allowlist for webhook hosts (`UCP_WEBHOOK_ALLOWED_HOSTS`,
 * comma-separated suffixes). Read at call time so it can change without a
 * module reload. Not used for agent profile URLs.
 */
export function webhookHostAllowlist(): string[] {
	return (process.env.UCP_WEBHOOK_ALLOWED_HOSTS || "")
		.split(",")
		.map((s) => s.trim().toLowerCase().replace(/\.+$/, ""))
		.filter(Boolean);
}

// ─────────────────────────── IPv4 ───────────────────────────────────────────

type IPv4 = [number, number, number, number];

function parseIPv4(host: string): IPv4 | null {
	const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (!m) return null;
	const octets = m.slice(1, 5).map((n) => Number(n));
	if (octets.some((n) => n > 255)) return null;
	return octets as IPv4;
}

function isPrivateOrReservedIPv4([a, b, c, d]: IPv4): boolean {
	if (a === 168 && b === 63 && c === 129 && d === 16) return true; // Azure wireserver (host agent)
	if (a === 0) return true; // 0.0.0.0/8 "this network"
	if (a === 10) return true; // private
	if (a === 127) return true; // loopback
	if (a === 169 && b === 254) return true; // link-local incl. 169.254.169.254 metadata
	if (a === 172 && b >= 16 && b <= 31) return true; // private
	if (a === 192 && b === 168) return true; // private
	if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
	if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
	if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
	if (a === 192 && b === 88 && c === 99) return true; // 6to4 relay anycast
	if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
	if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
	if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
	if (a >= 224) return true; // multicast (224/4) + reserved (240/4) + 255.255.255.255
	return false;
}

// ─────────────────────────── IPv6 ───────────────────────────────────────────

/** Parse an IPv6 address (no brackets, no zone) into 8 hextets, or null. */
function parseIPv6(input: string): number[] | null {
	let s = input.toLowerCase();
	if (s.includes("%")) return null; // zone ids are never valid outbound targets

	// Trailing embedded dotted quad (e.g. "::ffff:1.2.3.4") → two hextets.
	const lastColon = s.lastIndexOf(":");
	const tail = s.slice(lastColon + 1);
	if (tail.includes(".")) {
		const v4 = parseIPv4(tail);
		if (!v4) return null;
		const hi = ((v4[0] << 8) | v4[1]).toString(16);
		const lo = ((v4[2] << 8) | v4[3]).toString(16);
		s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
	}

	const halves = s.split("::");
	if (halves.length > 2) return null;
	const parseGroups = (part: string): number[] | null => {
		if (part === "") return [];
		const groups = part.split(":");
		const out: number[] = [];
		for (const g of groups) {
			if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
			out.push(parseInt(g, 16));
		}
		return out;
	};
	const head = parseGroups(halves[0]!);
	const rest = halves.length === 2 ? parseGroups(halves[1]!) : [];
	if (!head || !rest) return null;
	if (halves.length === 1) return head.length === 8 ? head : null;
	const missing = 8 - head.length - rest.length;
	if (missing < 1) return null;
	return [...head, ...Array<number>(missing).fill(0), ...rest];
}

function embeddedIPv4(hi: number, lo: number): IPv4 {
	return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

function isPrivateOrReservedIPv6(h: number[]): boolean {
	const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [
		number,
		number,
		number,
		number,
		number,
		number,
		number,
		number,
	];

	// ::/96 — unspecified (::), loopback (::1) and deprecated IPv4-compatible (::a.b.c.d).
	if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
	// ::ffff:0:0/96 — IPv4-mapped: judge by the embedded IPv4.
	if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
		return isPrivateOrReservedIPv4(embeddedIPv4(h6, h7));
	}
	// ::ffff:0:0:0/96 — SIIT IPv4-translated.
	if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0xffff && h5 === 0) return true;
	// 64:ff9b::/96 — NAT64 well-known prefix: judge by the embedded IPv4.
	if (h0 === 0x64 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
		return isPrivateOrReservedIPv4(embeddedIPv4(h6, h7));
	}
	// 64:ff9b:1::/48 — local-use NAT64.
	if (h0 === 0x64 && h1 === 0xff9b && h2 === 1) return true;
	// 100::/64 — discard-only.
	if (h0 === 0x100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
	// 2001::/32 — Teredo (embeds an obfuscated IPv4 + relay); 2001:db8::/32 — documentation.
	if (h0 === 0x2001 && (h1 === 0 || h1 === 0xdb8)) return true;
	// 2002::/16 — 6to4: judge by the embedded IPv4.
	if (h0 === 0x2002) return isPrivateOrReservedIPv4(embeddedIPv4(h1, h2));
	// fc00::/7 — unique-local.
	if ((h0 & 0xfe00) === 0xfc00) return true;
	// fe80::/10 link-local + fec0::/10 deprecated site-local.
	if ((h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0) return true;
	// ff00::/8 — multicast.
	if ((h0 & 0xff00) === 0xff00) return true;
	return false;
}

/**
 * True when `address` (a bare IPv4 or IPv6 literal, as DNS returns it) is in a
 * private, loopback, link-local, metadata, multicast or otherwise reserved
 * range. Unparseable input is treated as blocked (fail closed).
 */
export function isBlockedIpAddress(address: string): boolean {
	let a = address.trim().toLowerCase();
	if (a.startsWith("[") && a.endsWith("]")) a = a.slice(1, -1);
	const v4 = parseIPv4(a);
	if (v4) return isPrivateOrReservedIPv4(v4);
	if (a.includes(":")) {
		const v6 = parseIPv6(a);
		return v6 ? isPrivateOrReservedIPv6(v6) : true;
	}
	return true;
}

// ─────────────────────────── hostnames ──────────────────────────────────────

function isInternalHostname(host: string): boolean {
	return (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".internal") ||
		host.endsWith(".local") ||
		host.endsWith(".home.arpa") ||
		host === "metadata.google.internal"
	);
}

/** Lowercased host without IPv6 brackets or trailing dots (`localhost.` → `localhost`). */
export function normalizedHost(url: URL): string {
	let host = url.hostname.toLowerCase();
	if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
	return host.replace(/\.+$/, "");
}

/** Statically validate an agent-supplied outbound URL. */
export function validateOutboundUrl(raw: string, options: OutboundUrlOptions = {}): UrlGuardResult {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return { ok: false, reason: "invalid URL" };
	}

	if (url.protocol !== "https:") return { ok: false, reason: "URL must use https" };
	if (url.username || url.password) return { ok: false, reason: "credentials in URL not allowed" };
	// Only the default https port: an agent-chosen port turns the store into a
	// port scanner for public hosts. (WHATWG URL drops an explicit ":443".)
	if (url.port !== "") return { ok: false, reason: "non-default port not allowed" };

	const host = normalizedHost(url);
	if (!host) return { ok: false, reason: "empty host" };

	const allowlist = options.allowlist ?? [];
	if (allowlist.length > 0 && !allowlist.some((s) => host === s || host.endsWith("." + s))) {
		return { ok: false, reason: "host not in UCP_WEBHOOK_ALLOWED_HOSTS" };
	}

	if (isInternalHostname(host)) return { ok: false, reason: "internal hostname not allowed" };

	if (parseIPv4(host)) {
		return isBlockedIpAddress(host)
			? { ok: false, reason: "private/reserved IPv4 address" }
			: { ok: true, url };
	}
	if (host.includes(":")) {
		return isBlockedIpAddress(host)
			? { ok: false, reason: "private/reserved IPv6 address" }
			: { ok: true, url };
	}

	// Numeric-only host (WHATWG URL normalises decimal/octal/hex IPv4 forms to a
	// dotted quad, so this is defense-in-depth for non-WHATWG parsers).
	if (/^(0x[0-9a-f]+|\d+)$/.test(host)) return { ok: false, reason: "numeric host not allowed" };

	return { ok: true, url };
}

/** Validate an agent-supplied webhook URL (applies `UCP_WEBHOOK_ALLOWED_HOSTS`). */
export function validateOutboundWebhookUrl(raw: string): UrlGuardResult {
	return validateOutboundUrl(raw, { allowlist: webhookHostAllowlist() });
}
