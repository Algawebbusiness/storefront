/**
 * UCP catalog operations: search (`dev.ucp.shopping.catalog.search`), batch
 * lookup and get product (`dev.ucp.shopping.catalog.lookup`), for both
 * published releases. Read-only public catalog data from the commerce core;
 * routes add transport, negotiation, auth and scope (`withUcpOperation`).
 *
 * Outcomes follow the catalog REST binding: 200 with `products` (possibly
 * empty) for search and lookup, unknown lookup identifiers reported as
 * `info` `not_found` messages; get product answers an unknown identifier with
 * an `error_response` (`not_found`, unrecoverable). Malformed requests are
 * 400 `invalid_request`; a lookup over the batch limit is 400
 * `request_too_large`.
 *
 * Identifiers: Saleor product and variant ids, plus the product handle
 * (slug) as a secondary identifier (lookup.md allows it: `handle` is on the
 * returned product).
 */
import type { Product } from "@/lib/commerce/model/product";
import { getCurrencyDecimals } from "@/lib/commerce/model/money";
import { parseSaleorGlobalId } from "@/lib/commerce/saleor/global-id";
import {
	type CatalogFilter,
	type CatalogLookup,
	categoryIdsBySlug,
	channelCurrency,
	lookupCatalog,
	searchCatalog,
} from "@/lib/commerce/services/catalog";
import {
	businessErrorReply,
	commerceErrorReply,
	errorMessage,
	infoMessage,
	transportError,
	type UcpReply,
} from "../errors";
import type { CapabilityMap } from "../registry";
import type { UcpVersion } from "../versions";
import {
	type CatalogFilters,
	parseGetProductRequest,
	parseLookupRequest,
	parseSearchRequest,
	type PriceFilter,
	type SelectedOption,
} from "./parse";
import {
	isPurchasable,
	optionLabel,
	type PricedVariant,
	pricedVariants,
	productOptions,
	serializeProduct,
	type UcpInputCorrelation,
	type UcpProduct,
	type UcpProductOption,
	variantOptions,
} from "./serialize";

export interface UcpCatalogContext {
	version: UcpVersion;
	/** `responseCapabilities(negotiated, <catalog capability>)`. */
	capabilities: CapabilityMap;
}

function envelope(ctx: UcpCatalogContext) {
	return { version: ctx.version, status: "success" as const, capabilities: ctx.capabilities };
}

// ── Filters ──────────────────────────────────────────────────────────────────

/** Saleor-style slug: diacritics folded, lowercase, `-` between words. */
export function slugify(value: string): string {
	return value
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function categoryMatches(product: Product, values: string[]): boolean {
	const category = product.category;
	if (!category) return false;
	return values.some(
		(v) =>
			v === category.id ||
			v.toLowerCase() === category.title.toLowerCase() ||
			v.toLowerCase() === category.slug ||
			slugify(v) === category.slug,
	);
}

function priceMatches(variant: PricedVariant, price: PriceFilter | undefined): boolean {
	if (!price) return true;
	const amount = variant.price.amount;
	return (price.min === undefined || amount >= price.min) && (price.max === undefined || amount <= price.max);
}

/** `filters.categories` → Saleor category ids: ids as given, names and slugs resolved. */
async function resolveCategories(values: string[]) {
	const ids: string[] = [];
	const slugs = new Set<string>();
	for (const value of values) {
		const global = parseSaleorGlobalId(value);
		if (global?.type === "Category") ids.push(global.id);
		else {
			slugs.add(value.toLowerCase());
			const slug = slugify(value);
			if (slug) slugs.add(slug);
		}
	}
	const resolved = await categoryIdsBySlug([...slugs]);
	if (!resolved.ok) return resolved;
	return { ok: true as const, value: [...new Set([...ids, ...resolved.value])] };
}

// ── Variants ─────────────────────────────────────────────────────────────────

const matchesAll = (variant: PricedVariant, selections: SelectedOption[]) =>
	selections.every((s) => optionLabel(variant, s.name) === s.label);

/** The variant to feature: the default when purchasable, else the first purchasable, else the default. */
function featuredOf(product: Product, variants: PricedVariant[]): PricedVariant | undefined {
	const byDefault = variants.find((v) => v.id === product.defaultVariantId);
	if (byDefault && isPurchasable(byDefault)) return byDefault;
	return variants.find(isPurchasable) ?? byDefault ?? variants[0];
}

/** Featured first, then the rest in Saleor order. */
function featuredFirst(featured: PricedVariant, variants: PricedVariant[]): PricedVariant[] {
	return [featured, ...variants.filter((v) => v.id !== featured.id)];
}

/**
 * lookup.md "Option Selection": when no variant matches every selection,
 * drop options until one does: selections not named in `preferences` first
 * (last sent first), then `preferences` from its end.
 */
function narrow(variants: PricedVariant[], selected: SelectedOption[], preferences: string[]) {
	const rank = new Map(preferences.map((name, i) => [name, i]));
	const dropOrder = [
		...selected
			.filter((s) => !rank.has(s.name))
			.map((s) => s.name)
			.reverse(),
		...selected
			.filter((s) => rank.has(s.name))
			.sort((a, b) => rank.get(b.name)! - rank.get(a.name)!)
			.map((s) => s.name),
	];
	let effective = [...selected];
	for (;;) {
		const matching = variants.filter((v) => matchesAll(v, effective));
		if (matching.length > 0) return { effective, matching };
		const drop = dropOrder.shift();
		effective = effective.filter((s) => s.name !== drop);
	}
}

/** Option values with availability signals relative to the effective selections. */
function detailOptions(variants: PricedVariant[], effective: SelectedOption[]): UcpProductOption[] {
	return productOptions(variants).map(({ name, labels }) => ({
		name,
		values: labels.map((label) => {
			const candidate = [...effective.filter((s) => s.name !== name), { name, label }];
			const matching = variants.filter((v) => matchesAll(v, candidate));
			return { label, available: matching.some(isPurchasable), exists: matching.length > 0 };
		}),
	}));
}

// ── Identifiers ─────────────────────────────────────────────────────────────

type Routed =
	{ raw: string; kind: "product" | "variant" | "slug"; id: string } | { raw: string; kind: "unknown" };

const HANDLE = /^[^\s/?#]{1,250}$/u;

function route(raw: string): Routed {
	const global = parseSaleorGlobalId(raw);
	if (global?.type === "Product") return { raw, kind: "product", id: global.id };
	if (global?.type === "ProductVariant") return { raw, kind: "variant", id: global.id };
	if (!global && HANDLE.test(raw)) return { raw, kind: "slug", id: raw };
	return { raw, kind: "unknown" };
}

async function find(routed: Routed[]) {
	const ids = (kind: string) => [
		...new Set(routed.flatMap((r) => (r.kind === kind && "id" in r ? [r.id] : []))),
	];
	return lookupCatalog({ productIds: ids("product"), variantIds: ids("variant"), slugs: ids("slug") });
}

function productIdOf(found: CatalogLookup, r: Routed): string | undefined {
	switch (r.kind) {
		case "product":
			return found.products.has(r.id) ? r.id : undefined;
		case "variant":
			return found.productOfVariant.get(r.id);
		case "slug":
			return found.productOfSlug.get(r.id);
		case "unknown":
			return undefined;
	}
}

// ── Operations ───────────────────────────────────────────────────────────────

/** `POST /catalog/search`. */
export async function searchUcpCatalog(ctx: UcpCatalogContext, body: unknown): Promise<UcpReply> {
	const parsed = parseSearchRequest(body);
	if (!parsed.ok) return transportError("invalid_request", `${parsed.reason}.`);
	const { query, filters, cursor, limit } = parsed.value;
	const empty = (): UcpReply => ({
		status: 200,
		body: { ucp: envelope(ctx), products: [], pagination: { has_next_page: false, total_count: 0 } },
	});

	const filter: CatalogFilter = {};
	if (query) filter.search = query;
	if (filters.categories) {
		const categories = await resolveCategories(filters.categories);
		if (!categories.ok) return commerceErrorReply(ctx.version, categories.error);
		// AND semantics: categories that match nothing match no product.
		if (categories.value.length === 0) return empty();
		filter.categories = categories.value;
	}
	if (filters.price) {
		const currency = await channelCurrency();
		if (!currency.ok) return commerceErrorReply(ctx.version, currency.error);
		if (currency.value === null) return empty();
		const scale = 10 ** getCurrencyDecimals(currency.value);
		filter.price = {
			...(filters.price.min !== undefined && { gte: filters.price.min / scale }),
			...(filters.price.max !== undefined && { lte: filters.price.max / scale }),
		};
	}

	const page = await searchCatalog({ first: limit, ...(cursor && { after: cursor }), filter });
	if (!page.ok) return commerceErrorReply(ctx.version, page.error);
	const products: UcpProduct[] = [];
	for (const { product } of page.value.products) {
		const variants = pricedVariants(product).filter((v) => priceMatches(v, filters.price));
		const featured = featuredOf(product, variants);
		if (featured) products.push(serializeProduct(product, { variants: featuredFirst(featured, variants) }));
	}
	const next = page.value.hasNextPage && page.value.endCursor ? page.value.endCursor : null;
	return {
		status: 200,
		body: {
			ucp: envelope(ctx),
			products,
			pagination: {
				...(next && { cursor: next }),
				has_next_page: next !== null,
				total_count: page.value.totalCount,
			},
		},
	};
}

/** `POST /catalog/lookup`. */
export async function lookupUcpCatalog(ctx: UcpCatalogContext, body: unknown): Promise<UcpReply> {
	const parsed = parseLookupRequest(body);
	if (!parsed.ok) {
		return "tooLarge" in parsed
			? transportError("request_too_large", parsed.reason, { status: 400 })
			: transportError("invalid_request", `${parsed.reason}.`);
	}
	const { ids, filters } = parsed.value;
	const routed = ids.map(route);
	const found = await find(routed);
	if (!found.ok) return commerceErrorReply(ctx.version, found.error);

	// Per product: request ids resolved to one of its variants (exact) or to
	// the product (featured); products in the order of their first id.
	const entries = new Map<string, { exact: Map<string, string[]>; featured: string[] }>();
	const missing: string[] = [];
	for (const r of routed) {
		const productId = productIdOf(found.value, r);
		if (!productId) {
			missing.push(r.raw);
			continue;
		}
		const entry = entries.get(productId) ?? { exact: new Map<string, string[]>(), featured: [] };
		entries.set(productId, entry);
		if (r.kind === "variant") entry.exact.set(r.id, [...(entry.exact.get(r.id) ?? []), r.raw]);
		else entry.featured.push(r.raw);
	}

	const products: UcpProduct[] = [];
	for (const [productId, entry] of entries) {
		const product = found.value.products.get(productId)!.product;
		if (filters.categories && !categoryMatches(product, filters.categories)) continue;
		const priced = pricedVariants(product).filter((v) => priceMatches(v, filters.price));
		const inputs = new Map<string, UcpInputCorrelation[]>();
		const chosen: PricedVariant[] = [];
		for (const [variantId, raws] of entry.exact) {
			const variant = priced.find((v) => v.id === variantId);
			if (!variant) continue;
			chosen.push(variant);
			inputs.set(
				variant.id,
				raws.map((id) => ({ id, match: "exact" as const })),
			);
		}
		if (entry.featured.length > 0) {
			// lookup.md: one featured variant per product; an exactly requested
			// variant of the same product is the natural one to feature.
			const featured = chosen[0] ?? featuredOf(product, priced);
			if (featured) {
				if (!chosen.includes(featured)) chosen.unshift(featured);
				inputs.set(featured.id, [
					...(inputs.get(featured.id) ?? []),
					...entry.featured.map((id) => ({ id, match: "featured" as const })),
				]);
			}
		}
		// Variants without an `inputs` entry never appear; nor does a product without variants.
		if (chosen.length > 0) products.push(serializeProduct(product, { variants: chosen, inputs }));
	}

	const messages = missing.map((id) => infoMessage(id, { code: "not_found" }));
	return {
		status: 200,
		body: { ucp: envelope(ctx), products, ...(messages.length > 0 && { messages }) },
	};
}

function productNotFound(ctx: UcpCatalogContext, id: string): UcpReply {
	return businessErrorReply(ctx.version, [
		errorMessage("not_found", `Product not found: ${id}`, { severity: "unrecoverable" }),
	]);
}

function filtered(product: Product, filters: CatalogFilters): boolean {
	return Boolean(filters.categories && !categoryMatches(product, filters.categories));
}

/** `POST /catalog/product`. */
export async function getUcpProduct(ctx: UcpCatalogContext, body: unknown): Promise<UcpReply> {
	const parsed = parseGetProductRequest(body);
	if (!parsed.ok) return transportError("invalid_request", `${parsed.reason}.`);
	const { id, selected, preferences, filters } = parsed.value;
	const routed = route(id);
	const found = await find([routed]);
	if (!found.ok) return commerceErrorReply(ctx.version, found.error);
	const productId = productIdOf(found.value, routed);
	if (!productId) return productNotFound(ctx, id);
	const product = found.value.products.get(productId)!.product;
	const priced = pricedVariants(product);
	if (priced.length === 0 || filtered(product, filters)) return productNotFound(ctx, id);

	let effective: SelectedOption[];
	let variants: PricedVariant[];
	if (routed.kind === "variant") {
		// The variant id fully determines the selection; `selected` is ignored.
		const requested = priced.find((v) => v.id === routed.id);
		if (!requested) return productNotFound(ctx, id);
		effective = variantOptions(requested);
		variants = featuredFirst(
			requested,
			priced.filter((v) => matchesAll(v, effective)),
		);
	} else if (selected.length > 0) {
		const narrowed = narrow(priced, selected, preferences);
		effective = narrowed.effective;
		variants = featuredFirst(featuredOf(product, narrowed.matching)!, narrowed.matching);
	} else {
		// No selection: the featured variant's options, every variant to choose from.
		const featured = featuredOf(product, priced)!;
		effective = variantOptions(featured);
		variants = featuredFirst(featured, priced);
	}

	// Filters apply after option selection.
	const returned = variants.filter((v) => priceMatches(v, filters.price));
	if (returned.length === 0) return productNotFound(ctx, id);
	return {
		status: 200,
		body: {
			ucp: envelope(ctx),
			product: serializeProduct(product, {
				variants: returned,
				detail: { selected: effective, options: detailOptions(priced, effective) },
			}),
		},
	};
}
