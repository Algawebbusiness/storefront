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

/** Lock key held while a checkout's contents are being changed (UCP update, cart conversion). */
export function checkoutMutationLockKey(checkoutId: string): string {
	return `checkout-mutate:${checkoutId}`;
}

const MUTATION_LOCK_TTL_S = 30;

/**
 * Run `fn` (a change to checkout `checkoutId`) under the checkout's mutation
 * lock, refused while a completion holds the completion lock. Completion
 * checks the mutation lock after taking its own lock, so a change and a
 * completion never overlap: the amount charged is the amount ordered (SEC-06).
 * `busy`: another change is running; `completing`: a completion is.
 */
export async function withCheckoutMutationLock<T>(
	checkoutId: string,
	fn: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; reason: "busy" | "completing" }> {
	const key = checkoutMutationLockKey(checkoutId);
	if (!(await acquireLock(key, MUTATION_LOCK_TTL_S))) return { ok: false, reason: "busy" };
	try {
		if (await isLocked(checkoutCompletionLockKey(checkoutId))) return { ok: false, reason: "completing" };
		return { ok: true, value: await fn() };
	} finally {
		await releaseLock(key);
	}
}

// ─────────────────────────────────────────────────────────────────────────────
// Caller-supplied idempotency keys (MCP `complete_checkout`, mcp-2026-07-28 §4.3;
// UCP `Idempotency-Key`, signatures.md "Replay Protection")
// ─────────────────────────────────────────────────────────────────────────────

/** How long a finished result is replayed for the same key (default; UCP passes 48 h). */
const IDEMPOTENT_RESULT_TTL_S = 24 * 60 * 60;
/** How long an in-flight marker blocks a concurrent duplicate (covers a slow PSP call). */
const IDEMPOTENT_IN_FLIGHT_TTL_S = 10 * 60;

export type IdempotentOutcome<T> =
	| { kind: "fresh"; value: T }
	| { kind: "replayed"; value: T }
	| { kind: "in_flight" }
	| { kind: "conflict" }
	/** The store could not be read or written: fail closed, run nothing (UCP: 503). */
	| { kind: "unavailable" };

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
 * - Store failure before `fn` runs: `unavailable`, and `fn` never runs.
 *
 * Keys and fingerprints are stored hashed. `namespace` must include the
 * caller identity so two agents can never share a key space.
 */
export async function withIdempotencyKey<T>(
	opts: {
		namespace: string;
		key: string;
		fingerprint: string;
		shouldStore: (value: T) => boolean;
		/** Replay window in seconds; default 24 h. */
		resultTtlS?: number;
	},
	fn: () => Promise<T>,
): Promise<IdempotentOutcome<T>> {
	const store = getStore();
	const recordKey = `idem:${opts.namespace}:${await sha256(opts.key)}`;
	const fingerprint = await sha256(opts.fingerprint);
	const marker: IdempotencyRecord<T> = { state: "in_flight", fingerprint };

	let claimed: boolean;
	let existingRaw: string | null = null;
	try {
		claimed = await store.setnx(recordKey, JSON.stringify(marker), IDEMPOTENT_IN_FLIGHT_TTL_S);
		if (!claimed) existingRaw = await store.get(recordKey);
	} catch (err) {
		console.error("[idempotency] store unavailable; refusing the request", err);
		return { kind: "unavailable" };
	}
	if (!claimed) {
		if (existingRaw === null) return { kind: "in_flight" }; // expired between calls; treat as busy, client retries
		let existing: IdempotencyRecord<T>;
		try {
			existing = JSON.parse(existingRaw) as IdempotencyRecord<T>;
		} catch {
			return { kind: "unavailable" };
		}
		if (existing.fingerprint !== fingerprint) return { kind: "conflict" };
		if (existing.state === "done" && existing.value !== undefined)
			return { kind: "replayed", value: existing.value };
		return { kind: "in_flight" };
	}

	let value: T;
	try {
		value = await fn();
	} catch (err) {
		await store.del(recordKey).catch(() => undefined);
		throw err;
	}
	try {
		if (opts.shouldStore(value)) {
			const done: IdempotencyRecord<T> = { state: "done", fingerprint, value };
			await store.set(recordKey, JSON.stringify(done), opts.resultTtlS ?? IDEMPOTENT_RESULT_TTL_S);
		} else {
			await store.del(recordKey);
		}
	} catch (err) {
		// The operation already ran; its result stands. The in-flight marker
		// expires on its own, and money paths keep their own locks.
		console.error("[idempotency] could not record the result", err);
	}
	return { kind: "fresh", value };
}
