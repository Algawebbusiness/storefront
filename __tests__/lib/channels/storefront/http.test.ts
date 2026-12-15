/**
 * WebMCP step 1: the storefront BFF is an ordinary web API that must be safe
 * without WebMCP — same-origin only for anything that changes state, JSON
 * bodies only (no form posts → no classic CSRF), bounded bodies.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	isValidChannelSlug,
	readJsonBody,
	sameOriginViolation,
	commerceErrorResponse,
} from "@/lib/channels/storefront/http";

const URL_ = "https://shop.example/api/storefront/default-channel/cart";

function req(method: string, headers: Record<string, string>, body?: string) {
	return new Request(URL_, { method, headers, ...(body !== undefined ? { body } : {}) });
}

describe("storefront BFF same-origin guard", () => {
	beforeEach(() => vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example"));
	afterEach(() => vi.unstubAllEnvs());

	it("mutations: Fetch Metadata decides when present", () => {
		expect(sameOriginViolation(req("POST", { "sec-fetch-site": "same-origin" }), "mutation")).toBeNull();
		for (const site of ["cross-site", "same-site", "none"]) {
			expect(sameOriginViolation(req("POST", { "sec-fetch-site": site }), "mutation")).not.toBeNull();
		}
	});

	it("mutations without Fetch Metadata need a matching Origin", () => {
		expect(sameOriginViolation(req("POST", { origin: "https://shop.example" }), "mutation")).toBeNull();
		expect(sameOriginViolation(req("POST", { origin: "https://evil.example" }), "mutation")).not.toBeNull();
		expect(sameOriginViolation(req("POST", { origin: "null" }), "mutation")).not.toBeNull();
		expect(sameOriginViolation(req("POST", {}), "mutation")).not.toBeNull();
	});

	it("a contradicting Origin is refused even with same-origin Fetch Metadata", () => {
		expect(
			sameOriginViolation(
				req("POST", { "sec-fetch-site": "same-origin", origin: "https://evil.example" }),
				"mutation",
			),
		).not.toBeNull();
	});

	it("the configured storefront origin counts as same-origin behind a proxy", () => {
		const internal = new Request("http://10.0.0.5:3000/api/storefront/x/cart", {
			method: "POST",
			headers: { origin: "https://shop.example" },
		});
		expect(sameOriginViolation(internal, "mutation")).toBeNull();
	});

	it("reads: refuse cross-site and same-site, allow same-origin, direct navigation and non-browser clients", () => {
		expect(sameOriginViolation(req("GET", { "sec-fetch-site": "same-origin" }), "read")).toBeNull();
		expect(sameOriginViolation(req("GET", { "sec-fetch-site": "none" }), "read")).toBeNull();
		expect(sameOriginViolation(req("GET", {}), "read")).toBeNull();
		expect(sameOriginViolation(req("GET", { "sec-fetch-site": "cross-site" }), "read")).not.toBeNull();
		expect(sameOriginViolation(req("GET", { "sec-fetch-site": "same-site" }), "read")).not.toBeNull();
	});
});

describe("readJsonBody", () => {
	it("accepts application/json", async () => {
		const r = await readJsonBody(
			req("POST", { "content-type": "application/json; charset=utf-8" }, '{"a":1}'),
		);
		expect(r).toEqual({ ok: true, value: { a: 1 } });
	});

	it("refuses form and text bodies with 415 (no CORS-simple requests)", async () => {
		for (const type of [
			"application/x-www-form-urlencoded",
			"text/plain",
			"multipart/form-data; boundary=x",
			"",
		]) {
			const r = await readJsonBody(req("POST", type ? { "content-type": type } : {}, '{"a":1}'));
			expect(r.ok).toBe(false);
			if (!r.ok) expect(r.response.status).toBe(415);
		}
	});

	it("refuses oversized and malformed bodies", async () => {
		const big = await readJsonBody(
			req("POST", { "content-type": "application/json" }, `{"a":"${"x".repeat(5000)}"}`),
		);
		expect(!big.ok && big.response.status).toBe(413);
		const bad = await readJsonBody(req("POST", { "content-type": "application/json" }, "{nope"));
		expect(!bad.ok && bad.response.status).toBe(400);
	});

	it("stops reading a body without Content-Length once it passes the limit", async () => {
		let pulled = 0;
		let cancelled = false;
		const endless = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled += 1;
				controller.enqueue(new Uint8Array(1024).fill(0x20));
			},
			cancel() {
				cancelled = true;
			},
		});
		const request = new Request(URL_, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: endless,
			duplex: "half",
		} as RequestInit & { duplex: "half" });
		const r = await readJsonBody(request);
		expect(!r.ok && r.response.status).toBe(413);
		expect(pulled).toBeLessThan(8);
		expect(cancelled).toBe(true);
	});

	it("reads a streamed body within the limit", async () => {
		const chunks = ['{"variantId":', '"UHJvZHVjdFZhcmlhbnQ6MQ==",', '"quantity":2}'];
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
				controller.close();
			},
		});
		const request = new Request(URL_, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: stream,
			duplex: "half",
		} as RequestInit & { duplex: "half" });
		expect(await readJsonBody(request)).toEqual({
			ok: true,
			value: { variantId: "UHJvZHVjdFZhcmlhbnQ6MQ==", quantity: 2 },
		});
	});
});

describe("helpers", () => {
	it("channel slugs", () => {
		expect(isValidChannelSlug("default-channel")).toBe(true);
		expect(isValidChannelSlug("cz_b2b")).toBe(true);
		for (const bad of ["", "../x", "a b", "x".repeat(101), "a/b", "%2e%2e"]) {
			expect(isValidChannelSlug(bad)).toBe(false);
		}
	});

	it("upstream errors never leak Saleor text", async () => {
		const res = commerceErrorResponse({ kind: "upstream", message: "connect ECONNREFUSED 10.1.2.3:8000" });
		expect(res.status).toBe(502);
		expect(await res.text()).not.toContain("10.1.2.3");
	});

	it("error responses are not cacheable", () => {
		const res = commerceErrorResponse({ kind: "not_found", resource: "cart" });
		expect(res.status).toBe(404);
		expect(res.headers.get("cache-control")).toBe("no-store");
	});
});
