/**
 * Bounded walker for Saleor/Relay cursor pagination (QUAL-04).
 *
 * Used by the product feeds and the sitemap. A loop that trusts the upstream's
 * `hasNextPage` forever turns a misbehaving API (always "more", a cursor that
 * never moves) into an endless stream of requests, so the walk stops at
 * `maxPages` (default `CATALOG_MAX_PAGES`, else 100 → 10 000 items at
 * `first: 100`) or when the cursor stops advancing, and logs when it does.
 */

export interface Connection<T> {
	edges: Array<{ node: T }>;
	pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

const DEFAULT_MAX_PAGES = 100;

function configuredMaxPages(): number {
	const fromEnv = Number(process.env.CATALOG_MAX_PAGES);
	return Number.isInteger(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_MAX_PAGES;
}

export async function collectAllPages<T>(
	fetchPage: (after: string | null) => Promise<Connection<T> | null>,
	options: { label: string; maxPages?: number },
): Promise<T[]> {
	const maxPages = options.maxPages ?? configuredMaxPages();
	const nodes: T[] = [];
	let after: string | null = null;

	for (let pageNo = 1; ; pageNo += 1) {
		const connection = await fetchPage(after);
		if (!connection) break;

		for (const edge of connection.edges) nodes.push(edge.node);

		const { hasNextPage, endCursor } = connection.pageInfo;
		if (!hasNextPage) break;
		if (!endCursor || endCursor === after) {
			console.warn(`[paginate] ${options.label}: cursor did not advance; stopping after ${pageNo} page(s)`);
			break;
		}
		if (pageNo >= maxPages) {
			console.warn(
				`[paginate] ${options.label}: stopped at the ${maxPages}-page cap with more pages left (${nodes.length} items); raise CATALOG_MAX_PAGES if the catalog is that large`,
			);
			break;
		}
		after = endCursor;
	}

	return nodes;
}
