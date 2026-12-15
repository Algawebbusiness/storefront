/**
 * HTTP plumbing of the storefront BFF (`/api/storefront/**`,
 * docs/specs/webmcp.md §4.2 and §5).
 *
 * The BFF is a same-origin JSON API for the storefront's own pages (the
 * WebMCP page tools call it). It must be safe on its own, without WebMCP:
 *
 *  - state changes are same-origin only: Fetch Metadata (`Sec-Fetch-Site`)
 *    when the browser sends it, otherwise an `Origin` equal to this site;
 *  - request bodies must be `application/json` (a cross-origin JSON request
 *    needs a CORS preflight, which the BFF never answers, so a form or
 *    `text/plain` post from another site cannot reach a handler) and small;
 *  - per-IP rate limits (and per cart for writes) through `rateLimit()`;
 *  - errors carry a code and a fixed message, never Saleor's own text.
 */
import { clientIp, rateLimit } from "@/lib/rate-limit";
import type { CommerceError } from "@/lib/commerce/model/error";

export type BffAccess = "read" | "mutation";

/** Largest JSON request body the BFF reads. */
export const MAX_BODY_BYTES = 2048;

const CHANNEL_SLUG = /^[a-z0-9][a-z0-9_-]{0,99}$/i;

export function isValidChannelSlug(channel: string): boolean {
	return CHANNEL_SLUG.test(channel);
}

function originOf(url: string | undefined): string | null {
	if (!url) return null;
	try {
		return new URL(url).origin;
	} catch {
		return null;
	}
}

/** This site's origins: the request's own and the configured public one. */
function ownOrigins(request: Request): Set<string> {
	const origins = new Set<string>();
	const own = originOf(request.url);
	if (own) origins.add(own);
	const configured = originOf(process.env.NEXT_PUBLIC_STOREFRONT_URL);
	if (configured) origins.add(configured);
	return origins;
}

/**
 * Why `request` may not use the BFF, or null when it may.
 *
 * Reads allow requests without Fetch Metadata (non-browser clients carry no
 * visitor cookie of anyone else, and browsers block cross-origin reads of
 * the response anyway) and direct navigation (`none`); they refuse
 * `cross-site` and `same-site` (a sibling subdomain receives the Lax cart
 * cookie). Mutations need `same-origin`, or, from browsers without Fetch
 * Metadata, an `Origin` of this site. An `Origin` that names another site is
 * refused in every case.
 */
export function sameOriginViolation(request: Request, access: BffAccess): string | null {
	const origin = request.headers.get("origin");
	if (origin !== null && !ownOrigins(request).has(origin)) {
		return "cross-origin request";
	}
	const site = request.headers.get("sec-fetch-site");
	if (site !== null) {
		if (site === "same-origin") return null;
		if (access === "read" && site === "none") return null;
		return `${site} request`;
	}
	if (access === "read") return null;
	return origin === null ? "missing Origin" : null;
}

function headersFor(extra: Record<string, string> = {}): Record<string, string> {
	return { "Cache-Control": "no-store", ...extra };
}

export function jsonResponse(
	body: unknown,
	init: { status?: number; headers?: Record<string, string> } = {},
) {
	return Response.json(body, {
		status: init.status ?? 200,
		headers: headersFor(init.headers),
	});
}

export function errorResponse(
	status: number,
	code: string,
	message: string,
	extra: { path?: string; headers?: Record<string, string> } = {},
): Response {
	return jsonResponse(
		{ error: { code, message, ...(extra.path ? { path: extra.path } : {}) } },
		{ status, ...(extra.headers ? { headers: extra.headers } : {}) },
	);
}

export function forbiddenResponse(): Response {
	return errorResponse(403, "forbidden", "This endpoint only serves this storefront's own pages");
}

/** A commerce service outcome as a BFF error. Upstream details stay in the server log. */
export function commerceErrorResponse(error: CommerceError): Response {
	switch (error.kind) {
		case "not_found":
			return errorResponse(404, "not_found", `No such ${error.resource}`);
		case "invalid_input":
			return errorResponse(400, "invalid_input", error.reason, { path: error.path });
		case "conflict":
			return errorResponse(409, "conflict", error.reason);
		case "out_of_stock":
			return errorResponse(409, "out_of_stock", "Not enough stock");
		case "upstream":
			console.error("[storefront-bff] upstream failure:", error.message);
			return errorResponse(502, "upstream_error", "The store is temporarily unavailable");
		default:
			return errorResponse(400, "rejected", "The request was rejected");
	}
}

export type BodyResult = { ok: true; value: unknown } | { ok: false; response: Response };

/**
 * The body as text, or null once it passes `maxBytes`. Reads the stream and
 * stops at the limit, so a chunked body without Content-Length is never
 * buffered whole.
 */
async function readCappedText(request: Request, maxBytes: number): Promise<string | null> {
	if (!request.body) return "";
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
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

/** Read a small `application/json` body. */
export async function readJsonBody(request: Request): Promise<BodyResult> {
	const type = (request.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
	if (type !== "application/json") {
		return {
			ok: false,
			response: errorResponse(415, "unsupported_media_type", "Send the body as application/json"),
		};
	}
	const tooLarge = (): BodyResult => ({
		ok: false,
		response: errorResponse(413, "payload_too_large", "Request body too large"),
	});
	const declared = Number(request.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return tooLarge();
	const text = await readCappedText(request, MAX_BODY_BYTES);
	if (text === null) return tooLarge();
	try {
		return { ok: true, value: JSON.parse(text) as unknown };
	} catch {
		return { ok: false, response: errorResponse(400, "invalid_json", "Request body is not valid JSON") };
	}
}

export interface BffLimit {
	/** Rate-limit bucket name (first key segment). */
	bucket: string;
	max: number;
	windowSeconds: number;
}

/** Per-IP and per-cart budgets. Generous for a human, bounded for a looping agent. */
export const BFF_LIMITS = {
	catalog: { bucket: "sfbff-catalog", max: 120, windowSeconds: 60 },
	cartRead: { bucket: "sfbff-cart-read", max: 120, windowSeconds: 60 },
	cartWrite: { bucket: "sfbff-cart-write", max: 30, windowSeconds: 60 },
} as const satisfies Record<string, BffLimit>;

/** Apply `limit` to each of `keys` (e.g. the IP, the cart); a 429 response when one is exhausted. */
export async function enforceLimits(limit: BffLimit, keys: string[]): Promise<Response | null> {
	for (const key of keys) {
		const r = await rateLimit(`${limit.bucket}:${key}`, limit.max, limit.windowSeconds);
		if (!r.allowed) {
			return errorResponse(429, "rate_limited", "Too many requests, slow down", {
				headers: { "Retry-After": String(r.retryAfterSeconds) },
			});
		}
	}
	return null;
}

/**
 * The checks every BFF handler starts with: a valid channel, same-origin
 * access, and the per-IP budget. Returns the response to send when the
 * request is refused.
 */
export async function guardBffRequest(
	request: Request,
	channel: string,
	access: BffAccess,
	limit: BffLimit,
): Promise<Response | null> {
	if (!isValidChannelSlug(channel)) return errorResponse(404, "not_found", "Unknown channel");
	if (sameOriginViolation(request, access)) return forbiddenResponse();
	return enforceLimits(limit, [`ip:${clientIp(request)}`]);
}
