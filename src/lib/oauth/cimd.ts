/**
 * OAuth Client ID Metadata Documents (CIMD) — draft-ietf-oauth-client-id-
 * metadata-document, as referenced by the MCP authorization spec 2026-07-28
 * (docs/specs/mcp-2026-07-28.md step 6).
 *
 * An MCP host that is not registered in `OAUTH_CLIENTS` uses an https URL as
 * its `client_id`; the document at that URL describes the client. This module
 * validates the URL, fetches the document through the SSRF-safe `safeFetch`
 * (https only, no private addresses, no redirects, 5 KB, 5 s), validates it
 * and caches the result (draft-03 §6.2: valid documents only, kept through
 * outages, never failures).
 *
 * Trust: the document proves only that whoever controls the `client_id`
 * host published it. Name and logo are self-asserted, so the consent screen
 * labels them unverified and shows the full `client_id` URL and the
 * redirect host instead (`/oauth/authorize`). Hosts where anyone can publish
 * under a shared name (raw.githubusercontent.com, jsDelivr, S3 path-style …)
 * are refused, because there the host confirms nothing.
 *
 * Public clients only: `token_endpoint_auth_method` must be `none` (the
 * default), so PKCE (mandatory here) is what binds code and token request.
 */

import { createHash } from "crypto";
import { OutboundUrlBlockedError, safeFetch } from "@/lib/commerce/identity/outbound-fetch";
import { validateOutboundUrl } from "@/lib/commerce/identity/url-guard";
import { rateLimit } from "@/lib/rate-limit";
import { getStore } from "@/lib/store";

export const CIMD_MAX_DOCUMENT_BYTES = 5 * 1024;
export const CIMD_FETCH_TIMEOUT_MS = 5_000;
export const CIMD_MAX_LOGO_BYTES = 32 * 1024;
const LOGO_FETCH_TIMEOUT_MS = 3_000;
const MAX_CLIENT_ID_LENGTH = 2048;
const MAX_REDIRECT_URIS = 20;
const MAX_REDIRECT_URI_LENGTH = 2048;
export const MAX_CLIENT_NAME_LENGTH = 80;

/** Cache window for documents, clamped from the response's Cache-Control. */
export const CIMD_CACHE_MIN_SECONDS = 60;
export const CIMD_CACHE_MAX_SECONDS = 24 * 60 * 60;
export const CIMD_CACHE_DEFAULT_SECONDS = 60 * 60;
/** How long past its cache window a document still serves when re-fetching fails transiently. */
export const CIMD_STALE_SECONDS = 60 * 60;
/** How long a client_id that once resolved is exempt from its host's fetch budget. */
const KNOWN_CLIENT_SECONDS = 30 * 24 * 60 * 60;

/** Network fetches (cache misses) allowed per minute. */
const FETCHES_PER_IP_PER_MINUTE = 20;
const FETCHES_PER_HOST_PER_MINUTE = 60;

const CACHE_PREFIX = "oauth:cimd:v2:";
const KNOWN_PREFIX = "oauth:cimd:known:v1:";

/** Reason shown for every fetch-level failure: no status, DNS or content-type oracle. */
const FETCH_FAILED = "metadata document could not be retrieved";

/**
 * Hosts where many publishers share one host name and the path names the
 * publisher. A document there proves nothing about who published it.
 */
const SHARED_CONTENT_HOSTS = new Set([
	"raw.githubusercontent.com",
	"gist.githubusercontent.com",
	"objects.githubusercontent.com",
	"cdn.jsdelivr.net",
	"fastly.jsdelivr.net",
	"unpkg.com",
	"esm.sh",
	"storage.googleapis.com",
	"firebasestorage.googleapis.com",
	"s3.amazonaws.com",
	"pastebin.com",
	"dl.dropboxusercontent.com",
]);
/** S3 path-style regional endpoints (`s3.<region>.amazonaws.com`, `s3-<region>.amazonaws.com`). */
const S3_PATH_STYLE = /^s3[.-][a-z0-9-]+\.amazonaws\.com$/;

function isSharedContentHost(hostname: string): boolean {
	return SHARED_CONTENT_HOSTS.has(hostname) || S3_PATH_STYLE.test(hostname);
}

/** This store's own origin, from `NEXT_PUBLIC_STOREFRONT_URL` (draft §10.1). */
function ownOrigin(): string | null {
	const configured = process.env.NEXT_PUBLIC_STOREFRONT_URL;
	if (!configured) return null;
	try {
		return new URL(configured).origin;
	} catch {
		return null;
	}
}

export type CimdGrantType = "authorization_code" | "refresh_token";
const SUPPORTED_GRANTS: readonly CimdGrantType[] = ["authorization_code", "refresh_token"];

/** A validated client from a metadata document (what is cached). */
export interface CimdClient {
	client_id: string;
	/** `client_name`, stripped of control/bidi characters and capped. Self-asserted. */
	name: string;
	redirect_uris: string[];
	grant_types: CimdGrantType[];
	/** Host of the `client_id` URL: the only identity the document proves. */
	host: string;
	/** `logo_uri`, fetched once and re-served as a data URI (raster images only), or null. */
	logo: string | null;
}

export type CimdResolution =
	| { ok: true; client: CimdClient }
	| { ok: false; error: "invalid_client" | "temporarily_unavailable"; reason: string };

// ─── Configuration ───────────────────────────────────────────────────────────

/** On unless `OAUTH_CIMD_ENABLED` is false/0/no/off. */
export function isCimdEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.OAUTH_CIMD_ENABLED?.trim().toLowerCase();
	return !(raw === "false" || raw === "0" || raw === "no" || raw === "off");
}

/** Optional operator allowlist of `client_id` host suffixes (`OAUTH_CIMD_ALLOWED_HOSTS`). */
export function cimdHostAllowlist(env: NodeJS.ProcessEnv = process.env): string[] {
	return (env.OAUTH_CIMD_ALLOWED_HOSTS ?? "")
		.split(",")
		.map((h) =>
			h
				.trim()
				.toLowerCase()
				.replace(/^\.+|\.+$/g, ""),
		)
		.filter(Boolean);
}

/** Whether a `client_id` is a metadata-document URL (static client ids never contain ":"). */
export function isCimdClientId(clientId: string): boolean {
	return clientId.startsWith("https://");
}

// ─── client_id URL ───────────────────────────────────────────────────────────

/**
 * Validate a `client_id` URL per the draft: https, a path other than "/", no
 * fragment, no credentials, no "." or ".." segments. Stricter where the draft
 * allows a choice: no query string, the default port only (safeFetch refuses
 * others), no trailing dot on the host, and the URL must already be in
 * canonical form, because the document's `client_id` is compared to it as a
 * plain string. Not on this store's own origin (draft §10.1), and — unless the
 * operator set an allowlist — not on a shared-content host.
 */
export function validateCimdClientIdUrl(
	raw: string,
	allowlist: readonly string[] = [],
): { ok: true; url: URL } | { ok: false; reason: string } {
	if (raw.length > MAX_CLIENT_ID_LENGTH) return { ok: false, reason: "client_id URL is too long" };
	if (!raw.startsWith("https://")) return { ok: false, reason: "client_id URL must use https" };
	if (raw.includes("#")) return { ok: false, reason: "client_id URL must not have a fragment" };
	if (raw.includes("?")) return { ok: false, reason: "client_id URL must not have a query" };

	const afterScheme = raw.slice("https://".length);
	const slash = afterScheme.indexOf("/");
	const rawPath = slash === -1 ? "" : afterScheme.slice(slash);
	if (rawPath === "" || rawPath === "/") return { ok: false, reason: "client_id URL must have a path" };
	const segments = rawPath.split("/").map((s) => s.toLowerCase());
	if (segments.some((s) => s === "." || s === ".." || /^(%2e|\.){1,2}$/.test(s))) {
		return { ok: false, reason: "client_id URL must not contain dot segments" };
	}

	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return { ok: false, reason: "client_id is not a valid URL" };
	}
	if (url.href !== raw) return { ok: false, reason: "client_id URL is not in canonical form" };
	if (url.hostname.endsWith(".")) return { ok: false, reason: "client_id host must not end with a dot" };
	if (url.origin === ownOrigin())
		return { ok: false, reason: "client_id must not be on this store's origin" };
	if (allowlist.length === 0 && isSharedContentHost(url.hostname)) {
		return { ok: false, reason: "client_id host is a shared hosting service and cannot identify a client" };
	}

	const guard = validateOutboundUrl(raw, allowlist.length > 0 ? { allowlist } : {});
	if (!guard.ok) {
		return {
			ok: false,
			reason: guard.reason.includes("UCP_WEBHOOK_ALLOWED_HOSTS")
				? "client_id host is not in OAUTH_CIMD_ALLOWED_HOSTS"
				: `client_id URL not allowed: ${guard.reason}`,
		};
	}
	return { ok: true, url };
}

// ─── Document ────────────────────────────────────────────────────────────────

/**
 * Characters a name never needs: control, format (bidi, zero-width), private
 * and unassigned ones; symbols and enclosing marks that can pose as trust
 * badges (✓ ✅ 🔒 ⃣); emoji variation selectors and skin-tone modifiers.
 */
const DISPLAY_TEXT_STRIP =
	/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{So}\p{Me}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}\u{1F3FB}-\u{1F3FF}]/gu;

/**
 * Make self-asserted text safe to show: strip the characters above, keep at
 * most two combining marks in a row (real scripts need no more; stacks of
 * them draw over neighbouring text), collapse whitespace, cap the length.
 */
export function sanitizeDisplayText(text: string, maxLength: number): string {
	const cleaned = text
		.normalize("NFKC")
		.replace(/\s+/gu, " ")
		.replace(DISPLAY_TEXT_STRIP, "")
		.replace(/(\p{M}{2})\p{M}+/gu, "$1")
		.replace(/ {2,}/g, " ")
		.trim();
	const chars = Array.from(cleaned);
	return chars.length > maxLength ? `${chars.slice(0, maxLength - 1).join("")}…` : cleaned;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
const FORBIDDEN_SCHEMES = new Set([
	"javascript:",
	"data:",
	"vbscript:",
	"file:",
	"blob:",
	"about:",
	"filesystem:",
]);

/** True for an http redirect URI on a loopback host (RFC 8252 §7.3). */
export function isLoopbackRedirect(uri: string): boolean {
	try {
		const url = new URL(uri);
		return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
	} catch {
		return false;
	}
}

/**
 * A redirect URI a metadata document may register: https; http on a loopback
 * host (native apps, RFC 8252 §7.3); or a private-use scheme in reverse-domain
 * form (RFC 8252 §7.1, e.g. `com.example.app:/cb`). Never a fragment or
 * credentials, never a script-capable or local scheme.
 */
export function isAcceptableRedirectUri(uri: string): boolean {
	if (uri.length === 0 || uri.length > MAX_REDIRECT_URI_LENGTH || uri.includes("#")) return false;
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		return false;
	}
	if (url.username || url.password) return false;
	if (url.protocol === "https:") return url.hostname.length > 0;
	if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
	if (FORBIDDEN_SCHEMES.has(url.protocol)) return false;
	return /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+:$/.test(url.protocol);
}

/**
 * A `logo_uri` worth fetching: plain https on the default port, no query,
 * fragment, credentials or trailing-dot host. Anything else is dropped (no
 * logo), so the fetch cannot carry per-victim parameters.
 */
function acceptableLogoUri(value: unknown): string | null {
	if (typeof value !== "string" || value.length > MAX_REDIRECT_URI_LENGTH || !value.startsWith("https://")) {
		return null;
	}
	if (value.includes("?") || value.includes("#")) return null;
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return null;
	}
	if (url.username || url.password || url.port !== "" || url.hostname.endsWith(".")) return null;
	return url.href;
}

/** `application/json` or a structured `application/<x>+json` type (draft §4). */
function isJsonContentType(header: string | null): boolean {
	const type = (header ?? "").split(";", 1)[0]!.trim().toLowerCase();
	return type === "application/json" || /^application\/[a-z0-9!#$&^_.+-]+\+json$/.test(type);
}

function stringList(value: unknown): string[] | null {
	if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) return null;
	return value as string[];
}

/**
 * Validate a fetched document against the URL it came from. Returns the
 * client, or the reason the document is unusable (→ `invalid_client`).
 */
export function parseCimdDocument(
	clientId: string,
	body: unknown,
): { ok: true; client: Omit<CimdClient, "logo">; logoUri: string | null } | { ok: false; reason: string } {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return { ok: false, reason: "metadata document is not a JSON object" };
	}
	const doc = body as Record<string, unknown>;

	if (doc.client_id !== clientId) {
		return { ok: false, reason: "metadata document client_id does not match its URL" };
	}
	if ("client_secret" in doc || "client_secret_expires_at" in doc) {
		return { ok: false, reason: "metadata document must not contain a client secret" };
	}

	const authMethod = doc.token_endpoint_auth_method ?? "none";
	if (authMethod !== "none") {
		// The document's own value is not echoed: error pages show only our text.
		return { ok: false, reason: 'token_endpoint_auth_method is not supported (only "none")' };
	}

	const rawName =
		typeof doc.client_name === "string" ? sanitizeDisplayText(doc.client_name, MAX_CLIENT_NAME_LENGTH) : "";
	if (!rawName) return { ok: false, reason: "metadata document needs a client_name" };

	const redirectUris = stringList(doc.redirect_uris);
	if (!redirectUris || redirectUris.length === 0) {
		return { ok: false, reason: "metadata document needs redirect_uris" };
	}
	if (redirectUris.length > MAX_REDIRECT_URIS) {
		return { ok: false, reason: `metadata document lists more than ${MAX_REDIRECT_URIS} redirect_uris` };
	}
	const badRedirect = redirectUris.find((u) => !isAcceptableRedirectUri(u));
	if (badRedirect !== undefined) {
		return { ok: false, reason: "metadata document has a redirect_uri this server does not accept" };
	}

	const declaredGrants = doc.grant_types === undefined ? ["authorization_code"] : stringList(doc.grant_types);
	if (!declaredGrants) return { ok: false, reason: "grant_types must be a list of strings" };
	const grants = SUPPORTED_GRANTS.filter((g) => declaredGrants.includes(g));
	if (!grants.includes("authorization_code")) {
		return { ok: false, reason: "the client does not use the authorization_code grant" };
	}

	const responseTypes = doc.response_types === undefined ? ["code"] : stringList(doc.response_types);
	if (!responseTypes || !responseTypes.includes("code")) {
		return { ok: false, reason: "the client does not use response_type code" };
	}

	const logoUri = acceptableLogoUri(doc.logo_uri);

	return {
		ok: true,
		client: {
			client_id: clientId,
			name: rawName,
			redirect_uris: [...new Set(redirectUris)],
			grant_types: grants,
			host: new URL(clientId).hostname,
		},
		logoUri,
	};
}

/**
 * Seconds to cache a valid document, from its Cache-Control: `max-age`
 * clamped to [min, max], absent → the default. `no-store`/`no-cache`/
 * `private` → the minimum: draft-03 §6.2 lets the server fetch less often
 * than the headers ask, and without a floor every authorize, consent and
 * token request would re-fetch (VS Code's document is `no-store`).
 */
export function cimdCacheSeconds(cacheControl: string | null): number {
	const value = (cacheControl ?? "").toLowerCase();
	if (/(^|[\s,])(no-store|no-cache|private)\b/.test(value)) return CIMD_CACHE_MIN_SECONDS;
	const maxAge = /(^|[\s,])max-age\s*=\s*"?(\d+)"?/.exec(value);
	if (!maxAge) return CIMD_CACHE_DEFAULT_SECONDS;
	const seconds = Number(maxAge[2]);
	return Math.min(CIMD_CACHE_MAX_SECONDS, Math.max(CIMD_CACHE_MIN_SECONDS, seconds));
}

// ─── Logo ────────────────────────────────────────────────────────────────────

const RASTER_SIGNATURES: Array<{ type: string; test: (b: Uint8Array) => boolean }> = [
	{ type: "image/png", test: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
	{ type: "image/jpeg", test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
	{ type: "image/gif", test: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 },
	{
		type: "image/webp",
		test: (b) =>
			b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45,
	},
];

/**
 * Fetch `logo_uri` once and return it as a data URI, so the consent page never
 * loads a third-party URL (no tracking pixel, no swap after review). Only
 * PNG/JPEG/GIF/WebP whose bytes match the type; SVG (scriptable) and
 * everything else is dropped. The fetch is charged to the logo host's budget,
 * like a document fetch. Any failure → null (the page shows no logo).
 */
async function fetchLogo(logoUri: string, allowlist: readonly string[]): Promise<string | null> {
	try {
		const budget = await rateLimit(`cimd:host:${new URL(logoUri).hostname}`, FETCHES_PER_HOST_PER_MINUTE, 60);
		if (!budget.allowed) return null;
		const res = await safeFetch(logoUri, {
			headers: { accept: "image/png, image/jpeg, image/gif, image/webp" },
			timeoutMs: LOGO_FETCH_TIMEOUT_MS,
			maxResponseBytes: CIMD_MAX_LOGO_BYTES,
			...(allowlist.length > 0 ? { allowlist } : {}),
		});
		if (res.status !== 200) return null;
		const bytes = new Uint8Array(await res.arrayBuffer());
		if (bytes.length < 12) return null;
		const declared = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
		const match = RASTER_SIGNATURES.find((s) => s.test(bytes));
		if (!match || (declared && declared !== match.type)) return null;
		return `data:${match.type};base64,${Buffer.from(bytes).toString("base64")}`;
	} catch {
		return null;
	}
}

// ─── Resolution ──────────────────────────────────────────────────────────────

function digestOf(clientId: string): string {
	return createHash("sha256").update(clientId).digest("hex").slice(0, 48);
}

interface CacheEntry {
	client: CimdClient;
	/** Epoch ms until which the entry is fresh; after it, it only serves through transient failures. */
	fresh_until: number;
}

function isCimdClient(value: unknown, clientId: string): value is CimdClient {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Partial<CimdClient>;
	return (
		v.client_id === clientId &&
		typeof v.name === "string" &&
		Array.isArray(v.redirect_uris) &&
		Array.isArray(v.grant_types) &&
		typeof v.host === "string"
	);
}

async function readCache(clientId: string): Promise<CacheEntry | null> {
	const raw = await getStore().get(CACHE_PREFIX + digestOf(clientId));
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as Partial<CacheEntry>;
		return isCimdClient(parsed.client, clientId) && typeof parsed.fresh_until === "number"
			? { client: parsed.client, fresh_until: parsed.fresh_until }
			: null;
	} catch {
		return null;
	}
}

type FetchOutcome =
	| { ok: true; client: CimdClient; ttl: number }
	| { ok: false; error: "invalid_client" | "temporarily_unavailable"; reason: string };

function fetchFailed(
	host: string,
	error: "invalid_client" | "temporarily_unavailable",
	detail: string,
): FetchOutcome {
	console.warn(`[OAuth] Client metadata document on ${host}: ${detail}`);
	return { ok: false, error, reason: FETCH_FAILED };
}

/** Fetch and validate the document. Fetch-level failures all carry the same reason. */
async function fetchDocument(
	clientId: string,
	host: string,
	allowlist: readonly string[],
): Promise<FetchOutcome> {
	let res: Response;
	try {
		res = await safeFetch(clientId, {
			headers: { accept: "application/json" },
			timeoutMs: CIMD_FETCH_TIMEOUT_MS,
			maxResponseBytes: CIMD_MAX_DOCUMENT_BYTES,
			...(allowlist.length > 0 ? { allowlist } : {}),
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (error instanceof OutboundUrlBlockedError)
			return fetchFailed(host, "invalid_client", `blocked: ${message}`);
		if (message.includes("exceeds")) return fetchFailed(host, "invalid_client", "larger than 5 KB");
		return fetchFailed(host, "temporarily_unavailable", `fetch failed: ${message}`);
	}

	if (res.status !== 200) {
		await res.body?.cancel().catch(() => undefined);
		return fetchFailed(
			host,
			res.status >= 500 ? "temporarily_unavailable" : "invalid_client",
			`HTTP ${res.status}`,
		);
	}
	if (!isJsonContentType(res.headers.get("content-type"))) {
		await res.body?.cancel().catch(() => undefined);
		return fetchFailed(host, "invalid_client", "not served as JSON");
	}

	let body: unknown;
	try {
		body = JSON.parse(await res.text());
	} catch {
		return { ok: false, error: "invalid_client", reason: "metadata document is not valid JSON" };
	}

	const parsed = parseCimdDocument(clientId, body);
	if (!parsed.ok) return { ok: false, error: "invalid_client", reason: parsed.reason };

	const logo = parsed.logoUri ? await fetchLogo(parsed.logoUri, allowlist) : null;
	return {
		ok: true,
		client: { ...parsed.client, logo },
		ttl: cimdCacheSeconds(res.headers.get("cache-control")),
	};
}

/**
 * Per-IP budget first; the host's budget is charged only for lookups the IP
 * budget allowed, and not at all for a client_id that resolved before, so
 * strangers spending a popular host's budget cannot lock its real clients out.
 */
async function fetchBudgetAllows(ip: string, host: string, known: boolean): Promise<boolean> {
	const ipLimit = await rateLimit(`cimd:ip:${ip}`, FETCHES_PER_IP_PER_MINUTE, 60);
	if (!ipLimit.allowed) return false;
	if (known) return true;
	return (await rateLimit(`cimd:host:${host}`, FETCHES_PER_HOST_PER_MINUTE, 60)).allowed;
}

/**
 * Resolve a metadata-document `client_id`: fresh cache, else fetch and
 * validate. A cached document keeps serving for {@link CIMD_STALE_SECONDS}
 * past its window while re-fetching fails transiently or is rate-limited
 * (draft-03 §6.1); a terminal failure drops it. Failures are never cached.
 * `ip` feeds the per-IP fetch budget.
 */
export async function resolveCimdClient(clientId: string, ctx: { ip: string }): Promise<CimdResolution> {
	if (!isCimdEnabled()) {
		return { ok: false, error: "invalid_client", reason: "client metadata documents are not accepted here" };
	}
	const allowlist = cimdHostAllowlist();
	const checked = validateCimdClientIdUrl(clientId, allowlist);
	if (!checked.ok) return { ok: false, error: "invalid_client", reason: checked.reason };
	const host = checked.url.hostname;

	const store = getStore();
	const key = digestOf(clientId);
	const cached = await readCache(clientId);
	if (cached && cached.fresh_until > Date.now()) return { ok: true, client: cached.client };

	const known = cached !== null || (await store.get(KNOWN_PREFIX + key)) !== null;
	if (!(await fetchBudgetAllows(ctx.ip, host, known))) {
		if (cached) return { ok: true, client: cached.client };
		return {
			ok: false,
			error: "temporarily_unavailable",
			reason: "too many client metadata lookups, try again shortly",
		};
	}

	const outcome = await fetchDocument(clientId, host, allowlist);
	if (!outcome.ok) {
		if (outcome.error === "temporarily_unavailable" && cached) return { ok: true, client: cached.client };
		if (outcome.error === "invalid_client") {
			await Promise.all([store.del(CACHE_PREFIX + key), store.del(KNOWN_PREFIX + key)]);
		}
		return outcome;
	}

	const entry: CacheEntry = { client: outcome.client, fresh_until: Date.now() + outcome.ttl * 1000 };
	await Promise.all([
		store.set(CACHE_PREFIX + key, JSON.stringify(entry), outcome.ttl + CIMD_STALE_SECONDS),
		store.set(KNOWN_PREFIX + key, "1", KNOWN_CLIENT_SECONDS),
	]);
	return { ok: true, client: outcome.client };
}
