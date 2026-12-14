/**
 * Catalog service (docs/specs/channel-architecture.md §6 step 6).
 *
 * Owns every Saleor read of the public catalog: search, product lookup,
 * categories, collections, and the bounded full-catalog walk
 * (`iterateCatalog`) behind the sitemap and the product feeds.
 *
 * Results built from the shared catalog selection (`catalog.queries.ts`)
 * carry the canonical `Product`/`Category` next to the Saleor node, like the
 * checkout snapshots of step 5; adapters still hand the Saleor node to their
 * existing mappers so the wire output stays byte-identical. The lightweight
 * card/detail selections (`product-card.queries.ts`) have no canonical
 * mapping yet and are returned as Saleor data.
 */
import { getDefaultChannel, saleorQuery } from "@/lib/commerce/saleor/client";
import {
	CATALOG_CATEGORIES_QUERY,
	CATALOG_PRODUCT_BY_SLUG_QUERY,
	CATALOG_SEARCH_QUERY,
	type CatalogCategoriesData,
	type CatalogProductBySlugData,
	type CatalogSearchData,
	type SaleorCatalogProduct,
	type SaleorCategoryNode,
} from "@/lib/commerce/saleor/catalog.queries";
import {
	CATEGORY_PRODUCTS_QUERY,
	CATEGORY_TREE_QUERY,
	COLLECTIONS_QUERY,
	PRODUCT_DETAIL_QUERY,
	PRODUCT_SEARCH_QUERY,
	type CategoryProductsData,
	type CategoryTreeData,
	type CollectionsData,
	type ProductDetailData,
	type ProductSearchData,
} from "@/lib/commerce/saleor/product-card.queries";
import { mapSaleorCategory, mapSaleorProduct } from "@/lib/commerce/saleor/map-product";
import type { CommerceResult } from "@/lib/commerce/model/error";
import type { Category, Product } from "@/lib/commerce/model/product";
import type { UpstreamResult } from "./checkout";

function storefrontUrl(): string {
	return process.env.NEXT_PUBLIC_STOREFRONT_URL || "http://localhost:3000";
}

async function run<T>(query: string, variables: Record<string, unknown>): Promise<UpstreamResult<T>> {
	const result = await saleorQuery<T>(query, variables);
	if (!result.ok) return { ok: false, error: { kind: "upstream", message: result.error } };
	return { ok: true, value: result.data };
}

// ─── Snapshots ───────────────────────────────────────────────────────────────

/** A catalog product: canonical view (mapped on first access) + the Saleor node. */
export interface ProductSnapshot {
	readonly product: Product;
	readonly saleor: SaleorCatalogProduct;
}

export function productSnapshotOf(saleor: SaleorCatalogProduct, channel: string): ProductSnapshot {
	let canonical: Product | undefined;
	return {
		saleor,
		get product(): Product {
			canonical ??= mapSaleorProduct(saleor, { storefrontUrl: storefrontUrl(), channel });
			return canonical;
		},
	};
}

/** A category: canonical view (mapped on first access) + the Saleor node. */
export interface CategorySnapshot {
	readonly category: Category;
	readonly saleor: SaleorCategoryNode;
}

export function categorySnapshotOf(saleor: SaleorCategoryNode): CategorySnapshot {
	let canonical: Category | undefined;
	return {
		saleor,
		get category(): Category {
			canonical ??= mapSaleorCategory(saleor);
			return canonical;
		},
	};
}

/**
 * @deprecated Temporary shim (channel-architecture step 6), the catalog twin of
 * `canonicalToLegacyProtocolCheckout`: hands the Saleor node behind a snapshot
 * to the existing protocol mappers. Remove once they map from `Product`.
 */
export function canonicalToLegacyProtocolProduct(snapshot: ProductSnapshot): SaleorCatalogProduct {
	return snapshot.saleor;
}

/** @deprecated See {@link canonicalToLegacyProtocolProduct}. */
export function canonicalToLegacyProtocolCategory(snapshot: CategorySnapshot): SaleorCategoryNode {
	return snapshot.saleor;
}

// ─── Shared catalog selection (UCP catalog) ──────────────────────────────────

export interface CatalogFilter {
	search?: string;
	categories?: string[];
	price?: { gte?: number; lte?: number };
}

export interface CatalogSearchPage {
	products: ProductSnapshot[];
	totalCount: number;
	hasNextPage: boolean;
	endCursor: string | null;
}

/** One page of a filtered catalog search (cursor pagination). */
export async function searchCatalog(input: {
	channel?: string;
	first: number;
	after?: string;
	filter: CatalogFilter | null;
}): Promise<UpstreamResult<CatalogSearchPage>> {
	const channel = input.channel ?? getDefaultChannel();
	const result = await run<CatalogSearchData>(CATALOG_SEARCH_QUERY, {
		channel,
		first: input.first,
		after: input.after,
		filter: input.filter,
	});
	if (!result.ok) return result;
	const { products } = result.value;
	return {
		ok: true,
		value: {
			products: products.edges.map((edge) => productSnapshotOf(edge.node, channel)),
			totalCount: products.totalCount,
			hasNextPage: products.pageInfo.hasNextPage,
			endCursor: products.pageInfo.endCursor,
		},
	};
}

/** A product by slug; `not_found` when the channel doesn't list it. */
export async function getCatalogProduct(input: {
	slug: string;
	channel?: string;
}): Promise<CommerceResult<ProductSnapshot>> {
	const channel = input.channel ?? getDefaultChannel();
	const result = await run<CatalogProductBySlugData>(CATALOG_PRODUCT_BY_SLUG_QUERY, {
		slug: input.slug,
		channel,
	});
	if (!result.ok) return result;
	if (!result.value.product) return { ok: false, error: { kind: "not_found", resource: "product" } };
	return { ok: true, value: productSnapshotOf(result.value.product, channel) };
}

/** Top-level categories with channel-scoped product counts. */
export async function listCatalogCategories(input: {
	channel?: string;
	first?: number;
}): Promise<UpstreamResult<CategorySnapshot[]>> {
	const result = await run<CatalogCategoriesData>(CATALOG_CATEGORIES_QUERY, {
		first: input.first ?? 100,
		channel: input.channel ?? getDefaultChannel(),
	});
	if (!result.ok) return result;
	return { ok: true, value: result.value.categories.edges.map((edge) => categorySnapshotOf(edge.node)) };
}

// ─── Lightweight selections (product cards, detail, collections) ────────────

/** Free-text product search returning product-card fields. */
export function searchProductCards(input: {
	search: string;
	first: number;
	channel: string;
}): Promise<UpstreamResult<ProductSearchData>> {
	return run<ProductSearchData>(PRODUCT_SEARCH_QUERY, {
		search: input.search,
		first: input.first,
		channel: input.channel,
	});
}

/** Every category with parent link and channel-scoped product count. */
export function listCategoryTree(input: {
	channel: string;
	first?: number;
}): Promise<UpstreamResult<CategoryTreeData>> {
	return run<CategoryTreeData>(CATEGORY_TREE_QUERY, { first: input.first ?? 100, channel: input.channel });
}

/** Product cards in one category (`category: null` when the slug is unknown). */
export function listCategoryProducts(input: {
	slug: string;
	channel: string;
	first: number;
}): Promise<UpstreamResult<CategoryProductsData>> {
	return run<CategoryProductsData>(CATEGORY_PRODUCTS_QUERY, {
		slug: input.slug,
		channel: input.channel,
		first: input.first,
	});
}

/** Full product detail (`product: null` when the slug is unknown). */
export function getProductDetail(input: {
	slug: string;
	channel: string;
}): Promise<UpstreamResult<ProductDetailData>> {
	return run<ProductDetailData>(PRODUCT_DETAIL_QUERY, { slug: input.slug, channel: input.channel });
}

/** Channel collections with product counts. */
export function listCollections(input: {
	channel: string;
	first?: number;
}): Promise<UpstreamResult<CollectionsData>> {
	return run<CollectionsData>(COLLECTIONS_QUERY, { channel: input.channel, first: input.first ?? 100 });
}

// ─── Bounded full-catalog walk ───────────────────────────────────────────────

/** A Relay connection page as Saleor returns it. */
export interface CatalogConnection<T> {
	edges: Array<{ node: T }>;
	pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

/**
 * Default page cap: 100 pages × `first: 100` = 10 000 products. Code review
 * decision D14 fixed this limit (with a log warning when it is hit and the
 * `CATALOG_MAX_PAGES` override); the spec's suggested 500 is not adopted
 * until a sitemap index exists for larger catalogs.
 */
export const DEFAULT_CATALOG_MAX_PAGES = 100;

export function catalogMaxPages(): number {
	const fromEnv = Number(process.env.CATALOG_MAX_PAGES);
	return Number.isInteger(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_CATALOG_MAX_PAGES;
}

/**
 * Walk a cursor-paginated catalog listing, yielding nodes page by page.
 *
 * Never trusts the upstream forever (QUAL-04): stops at `maxPages` (default
 * `CATALOG_MAX_PAGES`, else {@link DEFAULT_CATALOG_MAX_PAGES}), when the
 * cursor stops advancing, or when `fetchPage` returns `null` (the caller's
 * transport failed), and logs the first two cases.
 *
 * Each caller passes its own page fetcher because the sitemap and the feeds
 * select different fields and use different fetch caching; the walk itself
 * (limits, cursor handling) lives only here.
 */
export async function* iterateCatalog<T>(
	fetchPage: (after: string | null) => Promise<CatalogConnection<T> | null>,
	options: { label: string; maxPages?: number },
): AsyncGenerator<T, void, undefined> {
	const maxPages = options.maxPages ?? catalogMaxPages();
	let after: string | null = null;
	let count = 0;

	for (let pageNo = 1; ; pageNo += 1) {
		const connection = await fetchPage(after);
		if (!connection) return;

		for (const edge of connection.edges) {
			count += 1;
			yield edge.node;
		}

		const { hasNextPage, endCursor } = connection.pageInfo;
		if (!hasNextPage) return;
		if (!endCursor || endCursor === after) {
			console.warn(`[paginate] ${options.label}: cursor did not advance; stopping after ${pageNo} page(s)`);
			return;
		}
		if (pageNo >= maxPages) {
			console.warn(
				`[paginate] ${options.label}: stopped at the ${maxPages}-page cap with more pages left (${count} items); raise CATALOG_MAX_PAGES if the catalog is that large`,
			);
			return;
		}
		after = endCursor;
	}
}

/** Drain {@link iterateCatalog} into an array (the feeds still build in memory). */
export async function collectCatalog<T>(
	fetchPage: (after: string | null) => Promise<CatalogConnection<T> | null>,
	options: { label: string; maxPages?: number },
): Promise<T[]> {
	const nodes: T[] = [];
	for await (const node of iterateCatalog(fetchPage, options)) nodes.push(node);
	return nodes;
}
