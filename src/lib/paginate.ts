/**
 * Bounded walker for Saleor/Relay cursor pagination (QUAL-04).
 *
 * The walk now lives in the catalog service (`iterateCatalog`,
 * channel-architecture step 6); this module keeps the original array-returning
 * API for its tests and any caller that wants the whole list.
 */
import { collectCatalog, type CatalogConnection } from "@/lib/commerce/services/catalog";

export type Connection<T> = CatalogConnection<T>;

export function collectAllPages<T>(
	fetchPage: (after: string | null) => Promise<Connection<T> | null>,
	options: { label: string; maxPages?: number },
): Promise<T[]> {
	return collectCatalog(fetchPage, options);
}
