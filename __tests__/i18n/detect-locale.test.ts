/**
 * PERF-01 (safe part): the locale is detected per request from
 * Accept-Language in one place (src/i18n/request.ts), instead of middleware
 * writing a NEXT_LOCALE cookie on every first visit (which made responses
 * uncacheable and gave a different locale on page 1 than on page 2).
 */

import { describe, expect, it } from "vitest";
import { detectLocale } from "@/i18n/detect";
import { defaultLocale } from "@/i18n/config";

describe("detectLocale", () => {
	it("Czech browsers get cs", () => {
		expect(detectLocale("cs-CZ,cs;q=0.9,en;q=0.8")).toBe("cs");
		expect(detectLocale("en-US,en;q=0.9,cs;q=0.5")).toBe("cs");
	});

	it("non-Czech browsers get en (what the old middleware cookie gave from page 2 on)", () => {
		expect(detectLocale("en-US,en;q=0.9")).toBe("en");
		expect(detectLocale("de-DE")).toBe("en");
	});

	it("no Accept-Language (most crawlers) → the default locale, as before", () => {
		expect(detectLocale(null)).toBe(defaultLocale);
		expect(detectLocale("")).toBe(defaultLocale);
		expect(detectLocale("   ")).toBe(defaultLocale);
	});

	it("the old middleware no longer exists (no Set-Cookie on first visit)", async () => {
		const { existsSync } = await import("node:fs");
		expect(existsSync("src/middleware.ts")).toBe(false);
	});
});
