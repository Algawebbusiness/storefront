/**
 * SEC-10 (code review 2026-12-13): CMS rich text must not be able to inject
 * arbitrary elements via `heading.tag` or script URLs via link `url`.
 */

import { describe, expect, it } from "vitest";
import { safeHeadingTag, safeRichTextHref } from "@/lib/payload/rich-text-safety";

describe("safeHeadingTag", () => {
	it("keeps h1–h6", () => {
		for (const t of ["h1", "h2", "h3", "h4", "h5", "h6"]) expect(safeHeadingTag(t)).toBe(t);
	});
	it("falls back to h2 for anything else", () => {
		for (const t of ["script", "iframe", "object", "H1 onclick", "", undefined]) {
			expect(safeHeadingTag(t)).toBe("h2");
		}
	});
});

describe("safeRichTextHref", () => {
	it("allows http(s), mailto, tel, site-relative paths and fragments", () => {
		for (const h of [
			"https://a.example/x",
			"http://a.example",
			"mailto:a@b.c",
			"tel:+420123",
			"/blog/x",
			"#top",
		]) {
			expect(safeRichTextHref(h)).toBe(h);
		}
	});
	it("neutralises script and data URLs and protocol-relative hosts", () => {
		for (const h of [
			"javascript:alert(1)",
			" JavaScript:alert(1)",
			"java\tscript:alert(1)",
			"data:text/html,<script>alert(1)</script>",
			"vbscript:msgbox(1)",
			"//evil.example/path",
			"/\\evil.example",
			// Browsers drop tabs/newlines anywhere in a URL: these become "//evil.example".
			"/\t/evil.example",
			"/\n/evil.example",
			"/\r\n/evil.example",
		]) {
			expect(safeRichTextHref(h)).toBe("#");
		}
	});
	it("treats a missing URL as #", () => {
		expect(safeRichTextHref(undefined)).toBe("#");
	});
});
