import { createHash, timingSafeEqual } from "crypto";

/**
 * Constant-time string comparison for secrets/tokens (CWE-208).
 *
 * Hashes both inputs to a fixed-length digest before comparing, so the
 * comparison is both timing-safe and length-safe (`timingSafeEqual` throws on
 * unequal-length buffers and a naive compare leaks length). Use for any
 * attacker-supplied secret/bearer check.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
	const ha = createHash("sha256").update(a, "utf8").digest();
	const hb = createHash("sha256").update(b, "utf8").digest();
	return timingSafeEqual(ha, hb);
}

/**
 * True when `candidate` equals any of `secrets`, compared in constant time
 * against EVERY entry (no early exit), so neither the match position nor a
 * hash-bucket hit (as with `Set.has`) is observable through timing.
 */
export function matchesAnySecret(candidate: string, secrets: Iterable<string>): boolean {
	let matched = false;
	for (const secret of secrets) {
		if (timingSafeEqualStr(candidate, secret)) matched = true;
	}
	return matched;
}
