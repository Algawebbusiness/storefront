/**
 * SEC-11 (code review 2026-12-13): `/api/draft` handed out the draft-mode
 * (cache bypass) cookie to anyone; `GET /api/revalidate` compared its secret
 * with `!==` and rate-limited in an unbounded per-instance Map.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const enable = vi.fn();
vi.mock("next/headers", () => ({ draftMode: async () => ({ enable, disable: vi.fn(), isEnabled: false }) }));
vi.mock("next/navigation", () => ({
	RedirectType: { replace: "replace" },
	redirect: (url: string) => {
		throw Object.assign(new Error("NEXT_REDIRECT"), { url });
	},
}));
const revalidatePath = vi.fn();
const revalidateTag = vi.fn();
vi.mock("next/cache", () => ({
	revalidatePath: (...a: unknown[]) => revalidatePath(...a),
	revalidateTag: (...a: unknown[]) => revalidateTag(...a),
}));

const { GET: draftGet } = await import("@/app/api/draft/route");
const { GET: revalidateGet } = await import("@/app/api/revalidate/route");
const { _resetStore } = await import("@/lib/store");

async function draft(url: string, headers: Record<string, string> = {}) {
	try {
		return await draftGet(new NextRequest(url, { headers }));
	} catch (err) {
		if (err instanceof Error && err.message === "NEXT_REDIRECT") return "redirected" as const;
		throw err;
	}
}

describe("SEC-11 /api/draft requires a secret", () => {
	beforeEach(() => {
		enable.mockReset();
		_resetStore();
		vi.spyOn(console, "warn").mockImplementation(() => {});
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		_resetStore();
	});

	it("fails closed (503) when DRAFT_MODE_SECRET is not configured", async () => {
		vi.stubEnv("DRAFT_MODE_SECRET", "");
		const res = await draft("https://shop.example/api/draft");
		expect(res).not.toBe("redirected");
		expect((res as Response).status).toBe(503);
		expect(enable).not.toHaveBeenCalled();
	});

	it("rejects a missing or wrong secret", async () => {
		vi.stubEnv("DRAFT_MODE_SECRET", "draft-secret-123");
		for (const url of ["https://shop.example/api/draft", "https://shop.example/api/draft?secret=nope"]) {
			const res = await draft(url);
			expect((res as Response).status).toBe(401);
		}
		expect(enable).not.toHaveBeenCalled();
	});

	it("enables draft mode with the right secret (query or header)", async () => {
		vi.stubEnv("DRAFT_MODE_SECRET", "draft-secret-123");
		expect(await draft("https://shop.example/api/draft?secret=draft-secret-123")).toBe("redirected");
		expect(await draft("https://shop.example/api/draft", { "x-draft-secret": "draft-secret-123" })).toBe(
			"redirected",
		);
		expect(enable).toHaveBeenCalledTimes(2);
	});

	it("rate-limits secret guessing", async () => {
		vi.stubEnv("DRAFT_MODE_SECRET", "draft-secret-123");
		let last: unknown;
		for (let i = 0; i < 12; i++) last = await draft("https://shop.example/api/draft?secret=guess" + i);
		expect((last as Response).status).toBe(429);
	});
});

describe("SEC-11 GET /api/revalidate", () => {
	beforeEach(() => {
		revalidatePath.mockReset();
		revalidateTag.mockReset();
		_resetStore();
		vi.stubEnv("REVALIDATE_SECRET", "reval-secret-xyz");
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		_resetStore();
	});

	it("accepts the secret in a header (keeps it out of URLs and access logs)", async () => {
		const res = await revalidateGet(
			new NextRequest("https://shop.example/api/revalidate?tag=product:x", {
				headers: { "x-revalidate-secret": "reval-secret-xyz" },
			}),
		);
		expect(res.status).toBe(200);
		expect(revalidateTag).toHaveBeenCalledOnce();
	});

	it("still accepts the legacy query secret, rejects a wrong one", async () => {
		expect(
			(
				await revalidateGet(
					new NextRequest("https://shop.example/api/revalidate?secret=reval-secret-xyz&tag=t"),
				)
			).status,
		).toBe(200);
		expect(
			(await revalidateGet(new NextRequest("https://shop.example/api/revalidate?secret=wrong&tag=t"))).status,
		).toBe(401);
	});

	it("rate-limits by the trusted client IP, not a spoofable X-Forwarded-For", async () => {
		let last: Response | undefined;
		for (let i = 0; i < 12; i++) {
			last = await revalidateGet(
				new NextRequest("https://shop.example/api/revalidate?secret=wrong&tag=t", {
					headers: { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": `10.0.0.${i}` },
				}),
			);
		}
		expect(last?.status).toBe(429);
	});
});
