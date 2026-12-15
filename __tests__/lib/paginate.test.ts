/**
 * QUAL-04 point 5 — the catalog feeds and the sitemap walked Saleor's cursor
 * pagination with an unbounded `while (hasNextPage)`. A misbehaving upstream
 * (always hasNextPage, a cursor that never advances) turned that into an
 * endless request loop. `collectAllPages` bounds it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { collectAllPages, type Connection } from "@/lib/paginate";

const page = (ids: number[], hasNextPage: boolean, endCursor: string | null): Connection<{ id: number }> => ({
	edges: ids.map((id) => ({ node: { id } })),
	pageInfo: { hasNextPage, endCursor },
});

afterEach(() => vi.restoreAllMocks());

describe("collectAllPages", () => {
	it("collects every node and follows the cursor", async () => {
		const fetchPage = vi
			.fn()
			.mockResolvedValueOnce(page([1, 2], true, "c1"))
			.mockResolvedValueOnce(page([3], false, null));
		await expect(collectAllPages(fetchPage, { label: "test" })).resolves.toEqual([
			{ id: 1 },
			{ id: 2 },
			{ id: 3 },
		]);
		expect(fetchPage.mock.calls).toEqual([[null], ["c1"]]);
	});

	it("stops at maxPages and warns when the upstream never ends", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		let n = 0;
		const fetchPage = vi.fn(async () => {
			n += 1;
			return page([n], true, `c${n}`);
		});
		const nodes = await collectAllPages(fetchPage, { label: "feed", maxPages: 5 });
		expect(fetchPage).toHaveBeenCalledTimes(5);
		expect(nodes).toHaveLength(5);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("feed"));
	});

	it("stops when the cursor does not advance", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const fetchPage = vi.fn(async () => page([1], true, "same"));
		await collectAllPages(fetchPage, { label: "sitemap", maxPages: 50 });
		expect(fetchPage).toHaveBeenCalledTimes(2);
	});

	it("stops when a page fails to load", async () => {
		const fetchPage = vi
			.fn()
			.mockResolvedValueOnce(page([1], true, "c1"))
			.mockResolvedValueOnce(null);
		await expect(collectAllPages(fetchPage, { label: "acp" })).resolves.toEqual([{ id: 1 }]);
	});
});
