/**
 * PERF-02 (point 2): a slow or hung Payload CMS must not hold a page (or an
 * agent-registry lookup) hostage — payloadFetch gives up after a timeout and
 * degrades to `null` like any other Payload failure.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

describe("payloadFetch timeout", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.resetModules();
	});

	it("aborts a hung request and returns null", async () => {
		vi.stubEnv("PAYLOAD_API_URL", "https://cms.example/api");
		vi.spyOn(console, "warn").mockImplementation(() => {});
		let sawSignal = false;
		vi.stubGlobal(
			"fetch",
			(_url: string, init?: RequestInit) =>
				new Promise((_resolve, reject) => {
					const signal = init?.signal;
					if (!signal) return; // never settles without a signal
					sawSignal = true;
					signal.addEventListener("abort", () => reject(signal.reason));
				}),
		);
		vi.resetModules();
		const { payloadFetch } = await import("@/lib/payload/client");

		const started = Date.now();
		const result = await Promise.race([
			payloadFetch("/product-enrichment", 3600, 50),
			new Promise((r) => setTimeout(() => r("hung"), 2000)),
		]);
		expect(result).toBeNull();
		expect(sawSignal).toBe(true);
		expect(Date.now() - started).toBeLessThan(1500);
	});
});
