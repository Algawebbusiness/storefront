/**
 * Generic fixed-window rate limiter for unauthenticated/abuse-prone endpoints
 * (OAuth login/token, password reset). Backed by the durable store so limits
 * hold across instances (CWE-307). Distinct from `protocols/shared/limits.ts`,
 * which is per-agent.
 */

import { getStore } from "@/lib/store";

export interface RateLimitResult {
	allowed: boolean;
	/** Seconds until the current window resets (for the Retry-After header). */
	retryAfterSeconds: number;
}

const MAX_IP_LENGTH = 64;

/**
 * Best-effort client IP.
 *
 * `TRUSTED_IP_HEADER` (e.g. `cf-connecting-ip` on Cloudflare, `x-real-ip`
 * behind an nginx/Traefik proxy that overwrites it) makes this read ONLY that
 * header. Without it the historical order applies — `cf-connecting-ip`, then
 * `x-real-ip`, then the first `x-forwarded-for` hop — which a client can spoof
 * whenever the deployment is not behind Cloudflare. Set it in production.
 */
export function clientIp(request: Request): string {
	return clientIpFromHeaders(request.headers);
}

/** {@link clientIp} for server components, which have the request headers but no Request. */
export function clientIpFromHeaders(h: Headers): string {
	const trusted = process.env.TRUSTED_IP_HEADER?.trim();
	const raw = trusted
		? (h.get(trusted) ?? "").split(",")[0]?.trim()
		: h.get("cf-connecting-ip") ||
			h.get("x-real-ip") ||
			(h.get("x-forwarded-for") ?? "").split(",")[0]?.trim();
	return raw ? raw.slice(0, MAX_IP_LENGTH) : "unknown";
}

/** sha256 hex of `text` (Web Crypto: works on Node and Workers). */
async function digest(text: string): Promise<string> {
	const bytes = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Increment the counter for `key` and report whether it's within `max` per
 * `windowSeconds`. `key` may contain attacker-chosen text (e-mail, client id,
 * header value); the stored key is its digest, so it stays bounded.
 */
export async function rateLimit(key: string, max: number, windowSeconds: number): Promise<RateLimitResult> {
	const store = getStore();
	const nowS = Math.floor(Date.now() / 1000);
	const windowId = Math.floor(nowS / windowSeconds);
	const bucket = key.split(":", 1)[0]!.slice(0, 24);
	const k = `authrl:${bucket}:${(await digest(key)).slice(0, 40)}:${windowId}`;
	const count = await store.incr(k);
	if (count === 1) await store.expire(k, windowSeconds);
	if (count > max) {
		return { allowed: false, retryAfterSeconds: Math.max(1, windowSeconds - (nowS % windowSeconds)) };
	}
	return { allowed: true, retryAfterSeconds: 0 };
}
