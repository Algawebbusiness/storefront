/**
 * Catalog service (docs/specs/channel-architecture.md §6 step 6).
 *
 * Owns every Saleor read of the public catalog: search, lookup by
 * identifier, categories, collections, and the bounded full-catalog walk
 * (`iterateCatalog`) behind the sitemap and the product feeds.
 *
 * Results built from the shared catalog selection (`catalog.queries.ts`)
 * carry the canonical `Product` next to the Saleor node, like the checkout
 * snapshots of step 5. The lightweight card/detail selections
 * (`product-card.queries.ts`) have no canonical mapping yet and are returned
 * as Saleor data.
 */
import { getDefaultChannel, saleorQuery } from "@/lib/commerce/saleor/client";
import {
	CATALOG_CATEGORY_IDS_QUERY,
	CATALOG_CHANNEL_CURRENCY_QUERY,
	CATALOG_LOOKUP_QUERY,
	CATALOG_SEARCH_QUERY,
	type CatalogCategoryIdsData,
	type CatalogChannelCurrencyData,
	type CatalogLookupData,
	type CatalogSearchData,
	type SaleorCatalogProduct,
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
import { mapSaleorProduct } from "@/lib/commerce/saleor/map-product";
import type { Product } from "@/lib/commerce/model/product";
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

/** Products found by identifier, keyed by Saleor's canonical ids. */
export interface CatalogLookup {
	/** Product id → product. */
	products: Map<string, ProductSnapshot>;
	/** Variant id → product id. */
	productOfVariant: Map<string, string>;
	/** Slug → product id. */
	productOfSlug: Map<string, string>;
}

/**
 * Products of the channel by product id, variant id or slug, in one Saleor
 * call. Pass canonical global ids of the right type (`parseSaleorGlobalId`):
 * anything else in an `ids` argument fails the whole Saleor request.
 */
export async function lookupCatalog(input: {
	channel?: string;
	productIds: string[];
	variantIds: string[];
	slugs: string[];
}): Promise<UpstreamResult<CatalogLookup>> {
	const channel = input.channel ?? getDefaultChannel();
	const lookup: CatalogLookup = {
		products: new Map(),
		productOfVariant: new Map(),
		productOfSlug: new Map(),
	};
	const { productIds, variantIds, slugs } = input;
	if (productIds.length + variantIds.length + slugs.length === 0) return { ok: true, value: lookup };
	const result = await run<CatalogLookupData>(CATALOG_LOOKUP_QUERY, {
		channel,
		first: Math.max(productIds.length, variantIds.length, slugs.length),
		productIds,
		variantIds,
		slugs,
		withProducts: productIds.length > 0,
		withVariants: variantIds.length > 0,
		withSlugs: slugs.length > 0,
	});
	if (!result.ok) return result;
	const add = (node: SaleorCatalogProduct) => {
		if (!lookup.products.has(node.id)) lookup.products.set(node.id, productSnapshotOf(node, channel));
	};
	for (const { node } of result.value.byId?.edges ?? []) add(node);
	for (const { node } of result.value.bySlug?.edges ?? []) {
		add(node);
		lookup.productOfSlug.set(node.slug, node.id);
	}
	for (const { node } of result.value.variants?.edges ?? []) {
		add(node.product);
		lookup.productOfVariant.set(node.id, node.product.id);
	}
	return { ok: true, value: lookup };
}

/** Category ids for slugs; unknown slugs are left out. */
export async function categoryIdsBySlug(slugs: string[]): Promise<UpstreamResult<string[]>> {
	if (slugs.length === 0) return { ok: true, value: [] };
	const result = await run<CatalogCategoryIdsData>(CATALOG_CATEGORY_IDS_QUERY, {
		slugs,
		first: Math.min(100, slugs.length),
	});
	if (!result.ok) return result;
	return { ok: true, value: result.value.categories.edges.map((e) => e.node.id) };
}

const CURRENCY_TTL_MS = 60 * 60 * 1000;
const currencyCache = new Map<string, { currency: string | null; at: number }>();

/**
 * The channel's currency (`null` when it lists no priced product), for
 * filters in minor units. Cached for an hour: a channel's currency is fixed.
 */
export async function channelCurrency(channel = getDefaultChannel()): Promise<UpstreamResult<string | null>> {
	const cached = currencyCache.get(channel);
	if (cached && Date.now() - cached.at < CURRENCY_TTL_MS) return { ok: true, value: cached.currency };
	const result = await run<CatalogChannelCurrencyData>(CATALOG_CHANNEL_CURRENCY_QUERY, { channel });
	if (!result.ok) return result;
	const currency = result.value.products.edges[0]?.node.pricing?.priceRange.start.gross.currency ?? null;
	currencyCache.set(channel, { currency, at: Date.now() });
	return { ok: true, value: currency };
}

/** Test hook. */
export function _resetChannelCurrencyCache(): void {
	currencyCache.clear();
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
