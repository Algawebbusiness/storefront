import { describe, it, expect } from "vitest";
import { parseEditorJSToHtml } from "@/lib/editorjs";
describe("parseEditorJSToHtml (editorjs-html v4)", () => {
	it("returns one sanitized html string per block", () => {
		const out = parseEditorJSToHtml(
			JSON.stringify({
				blocks: [
					{ type: "paragraph", data: { text: "Hello <b>world</b><script>alert(1)</script>" } },
					{ type: "header", data: { text: "Title", level: 2 } },
					{ type: "list", data: { style: "unordered", items: ["a", "b"] } },
				],
			}),
		);
		expect(out).toHaveLength(3);
		expect(out![0]).toContain("<b>world</b>");
		expect(out![0]).not.toContain("<script>");
		expect(out![1]).toContain("<h2>Title</h2>");
		expect(out![2]).toContain("<li>");
	});
	it("returns null for non-EditorJS input", () => {
		expect(parseEditorJSToHtml("plain text")).toBeNull();
	});
});
