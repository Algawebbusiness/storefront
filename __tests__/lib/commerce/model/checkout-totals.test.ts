import { describe, expect, it } from "vitest";
import { buildTotals, TOTAL_KINDS, totalOf, type TotalKind } from "@/lib/commerce/model/checkout";

describe("buildTotals", () => {
	it("emits every TotalKind in canonical order when all parts are present", () => {
		const totals = buildTotals({
			subtotal: 10000,
			itemsDiscount: 500,
			discount: 1000,
			fulfillment: 9900,
			tax: 1700,
			fees: [{ amount: 2500, label: "Dobírka" }],
			total: 22600,
		});
		const kinds: TotalKind[] = totals.map((t) => t.kind);
		expect(kinds).toEqual([...TOTAL_KINDS]);
		expect(totals.find((t) => t.kind === "fee")).toEqual({ kind: "fee", amount: 2500, label: "Dobírka" });
	});

	it("always has subtotal and total, drops zero optionals, keeps a free fulfillment line", () => {
		expect(buildTotals({ subtotal: 100, total: 100 }).map((t) => t.kind)).toEqual(["subtotal", "total"]);
		const free = buildTotals({
			subtotal: 100,
			discount: 0,
			fulfillment: 0,
			tax: 0,
			fees: [{ amount: 0, label: "x" }],
			total: 100,
		});
		expect(free.map((t) => t.kind)).toEqual(["subtotal", "fulfillment", "total"]);
	});

	it("stores discounts as non-negative amounts", () => {
		const totals = buildTotals({ subtotal: 100, itemsDiscount: -10, discount: -20, total: 70 });
		expect(totalOf(totals, "items_discount")).toBe(10);
		expect(totalOf(totals, "discount")).toBe(20);
		expect(totalOf(totals, "tax")).toBeUndefined();
	});
});
