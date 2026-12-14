/**
 * Adversarial review M6/M7 (SEC-13/14 follow-up):
 *  - off Cloudflare a client can send any `cf-connecting-ip`; the operator can
 *    name the one header its proxy sets (`TRUSTED_IP_HEADER`);
 *  - limiter keys are built from attacker-chosen text (e-mails, client ids,
 *    header values), so the stored key must stay bounded.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { clientIp, rateLimit } from "@/lib/rate-limit";
import { _resetStore, getStore } from "@/lib/store";

const req = (headers: Record<string, string>) => new Request("https://store.example/x", { headers });

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	_resetStore();
});

describe("clientIp", () => {
	it("by default prefers cf-connecting-ip, then x-real-ip, then the first x-forwarded-for hop", () => {
		expect(clientIp(req({ "cf-connecting-ip": "1.1.1.1", "x-real-ip": "2.2.2.2" }))).toBe("1.1.1.1");
		expect(clientIp(req({ "x-real-ip": "2.2.2.2", "x-forwarded-for": "3.3.3.3" }))).toBe("2.2.2.2");
		expect(clientIp(req({ "x-forwarded-for": "3.3.3.3, 10.0.0.1" }))).toBe("3.3.3.3");
	});

	it("with TRUSTED_IP_HEADER set, reads only that header (a spoofed cf-connecting-ip is ignored)", () => {
		vi.stubEnv("TRUSTED_IP_HEADER", "X-Real-IP");
		expect(clientIp(req({ "cf-connecting-ip": "6.6.6.6", "x-real-ip": "2.2.2.2" }))).toBe("2.2.2.2");
		expect(clientIp(req({ "cf-connecting-ip": "6.6.6.6" }))).toBe("unknown");
	});

	it("bounds an absurd header value", () => {
		expect(clientIp(req({ "cf-connecting-ip": "9".repeat(5000) })).length).toBeLessThanOrEqual(64);
	});
});

describe("rateLimit", () => {
	it("limits per key and keeps the stored key bounded whatever the input", async () => {
		const incr = vi.spyOn(getStore(), "incr");
		const key = `register:email:${"a".repeat(10_000)}@example.com`;
		expect((await rateLimit(key, 2, 60)).allowed).toBe(true);
		expect((await rateLimit(key, 2, 60)).allowed).toBe(true);
		expect((await rateLimit(key, 2, 60)).allowed).toBe(false);
		expect((await rateLimit(`${key}x`, 2, 60)).allowed).toBe(true);
		for (const call of incr.mock.calls) expect(String(call[0]).length).toBeLessThan(120);
	});
});
