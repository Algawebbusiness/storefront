import { describe, expect, it } from "vitest";
import { parseSaleorGlobalId } from "@/lib/commerce/saleor/global-id";

describe("parseSaleorGlobalId", () => {
	it("reads the type and keeps the canonical spelling", () => {
		expect(parseSaleorGlobalId("UHJvZHVjdDox")).toEqual({ type: "Product", id: "UHJvZHVjdDox" });
		expect(parseSaleorGlobalId("UHJvZHVjdFZhcmlhbnQ6NDI=")).toEqual({
			type: "ProductVariant",
			id: "UHJvZHVjdFZhcmlhbnQ6NDI=",
		});
	});

	it("an unpadded spelling maps to the padded canonical id (H1)", () => {
		expect(parseSaleorGlobalId("UHJvZHVjdFZhcmlhbnQ6NDI")?.id).toBe("UHJvZHVjdFZhcmlhbnQ6NDI=");
	});

	it("anything that is not a global id is null, including slugs that happen to be base64", () => {
		for (const raw of [
			"",
			"ucp-conformance-unknown-0123",
			".UHJvZHVjdDox",
			"UHJvZHVjdDox=",
			"venec",
			"svicka",
			"Zm9v", // "foo"
			"x".repeat(300),
		]) {
			expect(parseSaleorGlobalId(raw), raw).toBeNull();
		}
	});
});
