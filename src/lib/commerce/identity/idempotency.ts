/**
 * Idempotency / mutual-exclusion locks for money-moving operations (CWE-367).
 *
 * Backed by the durable store's atomic `setnx`, so two concurrent requests (or
 * a retry racing the original) cannot both charge / refund the same resource —
 * across instances, not just within one process. The lock is held only briefly
 * (a single request's lifetime); release it on failure so a genuine retry can
 * proceed, keep it on success so a duplicate submit is rejected.
 */

import { getStore } from "@/lib/store";

/** Default lock lifetime — long enough to cover a charge + complete round-trip. */
const DEFAULT_LOCK_TTL_S = 120;

/** Try to acquire `key`. Returns true if acquired, false if already held. */
export async function acquireLock(key: string, ttlSeconds: number = DEFAULT_LOCK_TTL_S): Promise<boolean> {
	return getStore().setnx(`lock:${key}`, "1", ttlSeconds);
}

/** Release a previously acquired lock (call when the operation failed/should be retryable). */
export async function releaseLock(key: string): Promise<void> {
	await getStore().del(`lock:${key}`);
}

/** True while `key` is held by an in-flight (or just-succeeded) operation. */
export async function isLocked(key: string): Promise<boolean> {
	return (await getStore().get(`lock:${key}`)) !== null;
}

/** Lock key held while a checkout is being paid + completed. */
export function checkoutCompletionLockKey(checkoutId: string): string {
	return `checkout-complete:${checkoutId}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Caller-supplied idempotency keys (MCP `complete_checkout`, mcp-2026-07-28 §4.3)
// ─────────────────────────────────────────────────────────────────────────────

/** How long a finished result is replayed for the same key. */
const IDEMPOTENT_RESULT_TTL_S = 24 * 60 * 60;
/** How long an in-flight marker blocks a concurrent duplicate (covers a slow PSP call). */
const IDEMPOTENT_IN_FLIGHT_TTL_S = 10 * 60;

export type IdempotentOutcome<T> =
	{ kind: "fresh"; value: T } | { kind: "replayed"; value: T } | { kind: "in_flight" } | { kind: "conflict" };

interface IdempotencyRecord<T> {
	state: "in_flight" | "done";
	fingerprint: string;
	value?: T;
}

async function sha256(text: string): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Run `fn` at most once per (`namespace`, `key`). This is additive to the
 * per-resource locks: it lets a client that lost the response (a dropped
 * stream, a retried `tools/call`) get the first result back instead of an
 * error, and it rejects reusing one key for a different request.
 *
 * - First call: marks the key in flight, runs `fn`; the result is stored for
 *   replay only when `shouldStore(value)` (e.g. a completed order), otherwise
 *   the key is released so the client may retry with it.
 * - Same key while the first call runs: `in_flight`.
 * - Same key after a stored result: `replayed` with that result.
 * - Same key with a different `fingerprint` (another checkout): `conflict`.
 *
 * Keys and fingerprints are stored hashed. `namespace` must include the
 * caller identity so two agents can never share a key space.
 */
export async function withIdempotencyKey<T>(
	opts: { namespace: string; key: string; fingerprint: string; shouldStore: (value: T) => boolean },
	fn: () => Promise<T>,
): Promise<IdempotentOutcome<T>> {
	const store = getStore();
	const recordKey = `idem:${opts.namespace}:${await sha256(opts.key)}`;
	const fingerprint = await sha256(opts.fingerprint);
	const marker: IdempotencyRecord<T> = { state: "in_flight", fingerprint };

	if (!(await store.setnx(recordKey, JSON.stringify(marker), IDEMPOTENT_IN_FLIGHT_TTL_S))) {
		const raw = await store.get(recordKey);
		if (raw === null) return { kind: "in_flight" }; // expired between calls; treat as busy, client retries
		const existing = JSON.parse(raw) as IdempotencyRecord<T>;
		if (existing.fingerprint !== fingerprint) return { kind: "conflict" };
		if (existing.state === "done" && existing.value !== undefined)
			return { kind: "replayed", value: existing.value };
		return { kind: "in_flight" };
	}

	let value: T;
	try {
		value = await fn();
	} catch (err) {
		await store.del(recordKey);
		throw err;
	}
	if (opts.shouldStore(value)) {
		const done: IdempotencyRecord<T> = { state: "done", fingerprint, value };
		await store.set(recordKey, JSON.stringify(done), IDEMPOTENT_RESULT_TTL_S);
	} else {
		await store.del(recordKey);
	}
	return { kind: "fresh", value };
}
