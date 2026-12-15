/**
 * Platform profile resolution for UCP negotiation and signature key lookup
 * (overview, "Profile Requirements → Fetching"; docs/specs/ucp-2026-08-25.md §5).
 *
 * The profile URL arrives in the caller's `UCP-Agent` header, so it is
 * attacker-controlled input:
 *
 *  - fetched only through `safeFetch` (https, no credentials, every resolved
 *    address checked at connect time, no redirects, timeout, size cap);
 *  - only a JSON media type is accepted as a profile;
 *  - bounded LRU cache with a 60 s TTL floor (spec), failures cached for 60 s
 *    so a dead or hostile endpoint cannot be used as an amplifier; failures
 *    are evicted before working profiles, so junk URLs cannot push a
 *    platform's profile out;
 *  - per-instance budgets on discovery fetches of URLs not yet known to work,
 *    one per origin and one overall; past them the request is answered
 *    `503` + `Retry-After` (the spec's "asynchronous discovery"). Refreshing
 *    a profile that worked is not budgeted: it is bounded by the TTL floor.
 *
 * `UCP_CONFORMANCE_MODE=true` additionally accepts plain-http loopback URLs
 * (`http://localhost:<port>/…`), which the upstream conformance suite serves
 * its test platform from. The spec allows a loopback target only when the
 * verifier runs on the same loopback interface (local development), so the
 * flag only takes effect when `NEXT_PUBLIC_STOREFRONT_URL` is itself a
 * loopback origin; never set it on a deployment.
 */
import type { SignerKeyResolver, UcpAuthContext } from "@/lib/commerce/identity/authenticate";
import { OutboundUrlBlockedError, safeFetch } from "@/lib/commerce/identity/outbound-fetch";
import { parseUcpAgentHeader } from "./negotiate";
import { UCP_VERSION_PATTERN } from "./versions";

/** A public key as published in a profile's `keys[]` / `signing_keys[]` (RFC 7517 JWK). */
interface ProfileJwk {
	kid?: string;
	kty?: string;
	crv?: string;
	x?: string;
	y?: string;
	d?: string;
	alg?: string;
	use?: string;
	key_ops?: string[];
	[member: string]: unknown;
}

export interface PlatformCapabilityEntry {
	version: string;
	extends?: string | string[];
	config?: Record<string, unknown>;
}

export interface PlatformProfile {
	/** The URL the profile was fetched from (normalized). */
	url: string;
	version: string;
	capabilities: Record<string, PlatformCapabilityEntry[]>;
	/** `keys[]` (2026-08-25 canonical) merged with `signing_keys[]` (2026-04-08), deduplicated by `kid`. */
	keys: ProfileJwk[];
}

type ProfileFailureCode = "invalid_profile_url" | "profile_unreachable" | "profile_malformed" | "busy";

type ProfileResult =
	{ ok: true; profile: PlatformProfile } | { ok: false; code: ProfileFailureCode; detail: string };

/** Spec floor for cached profiles, whatever the origin's Cache-Control says. */
const TTL_FLOOR_S = 60;
/** Upper bound so a key removed from a profile stops being trusted within a day. */
const TTL_CEILING_S = 24 * 60 * 60;
/** Without Cache-Control: 5 minutes. */
const DEFAULT_TTL_S = 5 * 60;
const NEGATIVE_TTL_S = 60;
const CACHE_MAX_ENTRIES = 500;
const MAX_URL_LENGTH = 2048;
/** "verifiers SHOULD set it no lower than 128 KiB" (overview, Fetching rule 8). */
const MAX_PROFILE_BYTES = 128 * 1024;
const FETCH_TIMEOUT_MS = 5000;
/** Discovery fetches per minute, all origins (`UCP_PROFILE_FETCHES_PER_MINUTE`). */
const DEFAULT_FETCHES_PER_MINUTE = 300;
/** Discovery fetches per minute, one origin (`UCP_PROFILE_FETCHES_PER_ORIGIN_PER_MINUTE`). */
const DEFAULT_FETCHES_PER_ORIGIN_PER_MINUTE = 30;

interface CacheEntry {
	result: ProfileResult;
	expiresAt: number;
	fetchedAt: number;
	/** Last forced refresh of this URL (unknown `kid` → at most once per TTL floor). */
	forcedAt?: number;
}

const cache = new Map<string, CacheEntry>();
let budgetWindow = 0;
let budgetUsed = 0;
const originBudgetUsed = new Map<string, number>();

/** Agent id of the conformance-mode identity (`withUcpOperation`, loopback profiles only). */
export const CONFORMANCE_AGENT_ID = "ucp-conformance:anonymous";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

let conformanceIgnoredWarned = false;

/**
 * `UCP_CONFORMANCE_MODE=true`, honoured only while the store's own public
 * origin (`NEXT_PUBLIC_STOREFRONT_URL`) is a loopback origin: the suite runs
 * the store locally, and a deployed store with the flag set by mistake must
 * not hand its unauthenticated identity to the internet.
 */
export function conformanceModeEnabled(): boolean {
	if (process.env.UCP_CONFORMANCE_MODE !== "true") return false;
	let storefront: URL | null = null;
	try {
		storefront = new URL(process.env.NEXT_PUBLIC_STOREFRONT_URL ?? "");
	} catch {
		storefront = null;
	}
	if (storefront && /^https?:$/.test(storefront.protocol) && LOOPBACK_HOSTS.has(storefront.hostname)) {
		return true;
	}
	if (!conformanceIgnoredWarned) {
		conformanceIgnoredWarned = true;
		console.warn(
			"[ucp] UCP_CONFORMANCE_MODE is ignored: NEXT_PUBLIC_STOREFRONT_URL is not a loopback origin.",
		);
	}
	return false;
}

/** Static validation of a profile URL: absolute, https (or conformance-mode loopback http), no credentials. */
export function validateProfileUrl(raw: string): { ok: true; url: URL } | { ok: false; reason: string } {
	if (raw.length === 0 || raw.length > MAX_URL_LENGTH) return { ok: false, reason: "profile URL length" };
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return { ok: false, reason: "profile URL is not an absolute URL" };
	}
	if (url.username || url.password) return { ok: false, reason: "profile URL carries credentials" };
	url.hash = "";
	if (url.protocol === "https:") return { ok: true, url };
	if (url.protocol === "http:" && conformanceModeEnabled() && LOOPBACK_HOSTS.has(url.hostname)) {
		return { ok: true, url };
	}
	return { ok: false, reason: "profile URL must use https" };
}

function isLoopbackHttp(url: URL): boolean {
	return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

/**
 * Conformance mode only: a plain-http loopback URL without credentials, where
 * the upstream suite receives order webhooks. Callers must also check that the
 * order belongs to {@link CONFORMANCE_AGENT_ID}.
 */
export function isConformanceLoopbackUrl(raw: string): boolean {
	if (!conformanceModeEnabled()) return false;
	try {
		const url = new URL(raw);
		return isLoopbackHttp(url) && !url.username && !url.password;
	} catch {
		return false;
	}
}

/**
 * One discovery fetch of a URL not yet known to work, against the overall and
 * the per-origin budget: junk URLs on one platform's origin cannot starve the
 * others.
 */
function takeBudget(origin: string): boolean {
	const limit = Number(process.env.UCP_PROFILE_FETCHES_PER_MINUTE) || DEFAULT_FETCHES_PER_MINUTE;
	const perOrigin =
		Number(process.env.UCP_PROFILE_FETCHES_PER_ORIGIN_PER_MINUTE) || DEFAULT_FETCHES_PER_ORIGIN_PER_MINUTE;
	const window = Math.floor(Date.now() / 60_000);
	if (window !== budgetWindow) {
		budgetWindow = window;
		budgetUsed = 0;
		originBudgetUsed.clear();
	}
	const usedByOrigin = originBudgetUsed.get(origin) ?? 0;
	if (budgetUsed >= limit || usedByOrigin >= perOrigin) return false;
	budgetUsed++;
	originBudgetUsed.set(origin, usedByOrigin + 1);
	return true;
}

/** `max-age` from Cache-Control, clamped to [floor, ceiling]. */
function ttlFrom(cacheControl: string | null): number {
	const match = cacheControl ? /(?:^|,)\s*max-age=(\d+)/i.exec(cacheControl) : null;
	const maxAge = match ? Number(match[1]) : DEFAULT_TTL_S;
	return Math.min(TTL_CEILING_S, Math.max(TTL_FLOOR_S, maxAge));
}

function remember(key: string, result: ProfileResult, ttlS: number, forcedAt?: number): ProfileResult {
	cache.delete(key);
	const now = Date.now();
	cache.set(key, {
		result,
		expiresAt: now + ttlS * 1000,
		fetchedAt: now,
		...(forcedAt !== undefined && { forcedAt }),
	});
	while (cache.size > CACHE_MAX_ENTRIES) {
		// Least recently used failure first; a working profile only when the
		// cache holds nothing else.
		let victim: string | undefined;
		for (const [k, entry] of cache) {
			if (!entry.result.ok) {
				victim = k;
				break;
			}
		}
		victim ??= cache.keys().next().value;
		if (victim === undefined) break;
		cache.delete(victim);
	}
	return result;
}

/** Mark `key` most recently used. */
function touch(key: string, entry: CacheEntry): void {
	cache.delete(key);
	cache.set(key, entry);
}

/** Bounded body read: stops at `max + 1` bytes, so a hostile endpoint cannot make us buffer more. */
async function readCapped(res: Response, max: number): Promise<string | null> {
	const reader = res.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > max) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

function isJsonMediaType(contentType: string | null): boolean {
	const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
	return type === "application/json" || (type.startsWith("application/") && type.endsWith("+json"));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural validation: what negotiation and key lookup rely on. */
export function parsePlatformProfile(url: string, body: unknown): ProfileResult {
	const malformed = (detail: string): ProfileResult => ({ ok: false, code: "profile_malformed", detail });
	if (!isRecord(body)) return malformed("profile is not a JSON object");
	const ucp = body.ucp;
	if (!isRecord(ucp)) return malformed("profile has no `ucp` object");
	if (typeof ucp.version !== "string" || !UCP_VERSION_PATTERN.test(ucp.version)) {
		return malformed("`ucp.version` is not a YYYY-MM-DD string");
	}
	for (const registry of ["services", "payment_handlers"] as const) {
		if (ucp[registry] !== undefined && !isRecord(ucp[registry]))
			return malformed(`\`ucp.${registry}\` is not an object`);
	}
	const capabilities: Record<string, PlatformCapabilityEntry[]> = {};
	if (ucp.capabilities !== undefined) {
		if (!isRecord(ucp.capabilities)) return malformed("`ucp.capabilities` is not an object");
		for (const [name, entries] of Object.entries(ucp.capabilities)) {
			if (!Array.isArray(entries)) return malformed(`capability ${name} is not an array`);
			const parsed: PlatformCapabilityEntry[] = [];
			for (const entry of entries) {
				if (!isRecord(entry) || typeof entry.version !== "string") {
					return malformed(`capability ${name} has an entry without a version`);
				}
				parsed.push({
					version: entry.version,
					...((typeof entry.extends === "string" || Array.isArray(entry.extends)) && {
						extends: entry.extends as string | string[],
					}),
					...(isRecord(entry.config) && { config: entry.config }),
				});
			}
			capabilities[name] = parsed;
		}
	}
	const keys: ProfileJwk[] = [];
	const seen = new Set<string>();
	for (const field of ["keys", "signing_keys"] as const) {
		const list = body[field];
		if (list === undefined) continue;
		if (!Array.isArray(list)) return malformed(`\`${field}\` is not an array`);
		for (const key of list) {
			if (!isRecord(key)) continue;
			const id = typeof key.kid === "string" ? key.kid : JSON.stringify(key);
			if (seen.has(id)) continue;
			seen.add(id);
			keys.push(key as ProfileJwk);
		}
	}
	return { ok: true, profile: { url, version: ucp.version, capabilities, keys } };
}

async function fetchProfile(url: URL): Promise<{ result: ProfileResult; ttlS: number }> {
	const href = url.href;
	let res: Response;
	try {
		if (isLoopbackHttp(url)) {
			// Conformance mode only (validateProfileUrl): the suite's local platform.
			res = await fetch(href, {
				headers: { Accept: "application/json" },
				redirect: "manual",
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			});
		} else {
			res = await safeFetch(href, {
				headers: { Accept: "application/json" },
				timeoutMs: FETCH_TIMEOUT_MS,
				maxResponseBytes: MAX_PROFILE_BYTES,
			});
		}
	} catch (err) {
		if (err instanceof OutboundUrlBlockedError) {
			// Internal / reserved target: refused before connecting, never fetched.
			return {
				result: { ok: false, code: "invalid_profile_url", detail: err.message },
				ttlS: NEGATIVE_TTL_S,
			};
		}
		const detail = err instanceof Error ? err.message : "fetch failed";
		return { result: { ok: false, code: "profile_unreachable", detail }, ttlS: NEGATIVE_TTL_S };
	}
	if (res.status < 200 || res.status > 299) {
		await res.body?.cancel().catch(() => undefined);
		return {
			result: { ok: false, code: "profile_unreachable", detail: `profile answered HTTP ${res.status}` },
			ttlS: NEGATIVE_TTL_S,
		};
	}
	if (!isJsonMediaType(res.headers.get("content-type"))) {
		await res.body?.cancel().catch(() => undefined);
		return {
			result: { ok: false, code: "profile_malformed", detail: "profile is not served as JSON" },
			ttlS: NEGATIVE_TTL_S,
		};
	}
	let text: string | null;
	try {
		text = await readCapped(res, MAX_PROFILE_BYTES);
	} catch {
		return {
			result: { ok: false, code: "profile_unreachable", detail: "profile body unreadable" },
			ttlS: NEGATIVE_TTL_S,
		};
	}
	if (text === null || text.length > MAX_PROFILE_BYTES) {
		return {
			result: { ok: false, code: "profile_malformed", detail: "profile too large" },
			ttlS: NEGATIVE_TTL_S,
		};
	}
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return {
			result: { ok: false, code: "profile_malformed", detail: "profile is not JSON" },
			ttlS: NEGATIVE_TTL_S,
		};
	}
	const result = parsePlatformProfile(href, body);
	return { result, ttlS: result.ok ? ttlFrom(res.headers.get("cache-control")) : NEGATIVE_TTL_S };
}

interface ResolveOptions {
	/**
	 * Re-fetch even if cached (signature with an unknown `kid`). Honoured at
	 * most once per TTL floor per URL (overview, Fetching rule 6).
	 */
	forceRefresh?: boolean;
}

/** Resolve (fetch or reuse) the platform profile at `rawUrl`. */
export async function resolvePlatformProfile(
	rawUrl: string,
	options: ResolveOptions = {},
): Promise<ProfileResult> {
	const checked = validateProfileUrl(rawUrl);
	if (!checked.ok) return { ok: false, code: "invalid_profile_url", detail: checked.reason };
	const key = checked.url.href;
	const now = Date.now();
	const cached = cache.get(key);

	let refresh = !cached || now >= cached.expiresAt;
	let forcedAt = cached?.forcedAt;
	if (!refresh && cached && options.forceRefresh && now - (cached.forcedAt ?? 0) >= TTL_FLOOR_S * 1000) {
		forcedAt = now;
		refresh = true;
	}
	if (!refresh && cached) {
		touch(key, cached);
		return cached.result;
	}

	// Refreshing a profile that worked is bounded by the TTL floor; only URLs
	// not yet known to work spend discovery budget.
	const knownGood = cached?.result.ok === true;
	if (!knownGood && !takeBudget(checked.url.origin)) {
		return cached?.result ?? { ok: false, code: "busy", detail: "profile discovery budget exhausted" };
	}
	const { result, ttlS } = await fetchProfile(checked.url);
	return remember(key, result, ttlS, forcedAt);
}

/**
 * RFC 9421 signer keys for `verifyAgentRequest`: the merged `keys[]` /
 * `signing_keys[]` of the platform profile, through the same cache, budget
 * and SSRF-safe fetch as negotiation (one fetch serves both).
 */
export const resolveSignerKeys: SignerKeyResolver = async (profileUrl, options) => {
	const result = await resolvePlatformProfile(profileUrl, options);
	return result.ok ? { ok: true, keys: result.profile.keys } : result;
};

/**
 * The UCP auth context for a request whose `UCP-Agent` header parses (RFC
 * 9421 signatures + identity binding), else undefined. For the routes that do
 * not run through `withUcpOperation`.
 */
export function ucpAuthContextFor(request: Request): UcpAuthContext | undefined {
	const header = parseUcpAgentHeader(request.headers.get("ucp-agent"));
	return header.ok ? { profileUrl: header.profileUrl, resolveKeys: resolveSignerKeys } : undefined;
}

/** Test helper: forget cached profiles, refresh timestamps and the fetch budget. */
export function _resetPlatformProfileCache(): void {
	cache.clear();
	originBudgetUsed.clear();
	budgetWindow = 0;
	budgetUsed = 0;
	conformanceIgnoredWarned = false;
}

/** Test helper: number of cached profiles. */
export function _platformProfileCacheSize(): number {
	return cache.size;
}
