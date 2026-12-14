import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireLock, releaseLock, withIdempotencyKey } from "@/lib/commerce/identity/idempotency";
import { _resetStore, getStore } from "@/lib/store";

describe("idempotency lock (CWE-367)", () => {
	beforeEach(() => _resetStore());
	afterEach(() => _resetStore());

	it("a second acquire of the same key fails until released", async () => {
		expect(await acquireLock("checkout-complete:co_1")).toBe(true);
		// Concurrent / duplicate attempt is rejected.
		expect(await acquireLock("checkout-complete:co_1")).toBe(false);
		// After release, the key is free again (retry path).
		await releaseLock("checkout-complete:co_1");
		expect(await acquireLock("checkout-complete:co_1")).toBe(true);
	});

	it("locks are independent per key", async () => {
		expect(await acquireLock("order-return:ord_1")).toBe(true);
		expect(await acquireLock("order-return:ord_2")).toBe(true);
	});
});

describe("withIdempotencyKey", () => {
	beforeEach(() => _resetStore());
	afterEach(() => {
		_resetStore();
		vi.restoreAllMocks();
	});

	const opts = (key: string, fingerprint = "fp") => ({
		namespace: "test:agent-1:-",
		key,
		fingerprint,
		shouldStore: () => true,
	});

	it("replays a stored result without running fn again", async () => {
		const fn = vi.fn(async () => ({ n: 1 }));
		expect(await withIdempotencyKey(opts("k"), fn)).toEqual({ kind: "fresh", value: { n: 1 } });
		expect(await withIdempotencyKey(opts("k"), fn)).toEqual({ kind: "replayed", value: { n: 1 } });
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("conflict on a different fingerprint", async () => {
		await withIdempotencyKey(opts("k", "a"), async () => 1);
		expect(await withIdempotencyKey(opts("k", "b"), async () => 2)).toEqual({ kind: "conflict" });
	});

	it("fails closed when the store cannot be read: fn never runs", async () => {
		vi.spyOn(getStore(), "setnx").mockRejectedValue(new Error("down"));
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const fn = vi.fn(async () => 1);
		expect(await withIdempotencyKey(opts("k"), fn)).toEqual({ kind: "unavailable" });
		expect(fn).not.toHaveBeenCalled();
	});

	it("a failure to record the result keeps the fresh value", async () => {
		vi.spyOn(getStore(), "set").mockRejectedValue(new Error("down"));
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		expect(await withIdempotencyKey(opts("k"), async () => 7)).toEqual({ kind: "fresh", value: 7 });
	});

	it("honours a custom replay window", async () => {
		const set = vi.spyOn(getStore(), "set");
		await withIdempotencyKey({ ...opts("k"), resultTtlS: 172_800 }, async () => 1);
		expect(set).toHaveBeenCalledWith(expect.any(String), expect.any(String), 172_800);
	});
});
