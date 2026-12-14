/**
 * Catalog request bodies (`catalog_search.json#/$defs/search_request`,
 * `catalog_lookup.json#/$defs/lookup_request` and `get_product_request`),
 * the same in both published releases. `context`, `signals` and
 * `attribution` are accepted and not used.
 *
 * A malformed request is a transport error (catalog REST binding: 400 for
 * "malformed JSON or missing required parameters"); the reason names the
 * member.
 */

export interface PriceFilter {
	/** Minor units, inclusive. */
	min?: number;
	max?: number;
}

export interface CatalogFilters {
	categories?: string[];
	price?: PriceFilter;
}

export interface SearchRequest {
	query?: string;
	filters: CatalogFilters;
	cursor?: string;
	limit: number;
}

export interface LookupRequest {
	/** Deduplicated, in request order. */
	ids: string[];
	filters: CatalogFilters;
}

export interface SelectedOption {
	name: string;
	label: string;
}

export interface GetProductRequest {
	id: string;
	selected: SelectedOption[];
	preferences: string[];
	filters: CatalogFilters;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Search page size when the request names none (search.md recommends 10). */
export const DEFAULT_SEARCH_LIMIT = 10;
/** The largest page served; a larger `limit` gets this many (search.md allows fewer). */
export const MAX_SEARCH_LIMIT = 50;
/** Lookup batch limit when `UCP_MAX_LOOKUP_IDS` is unset. */
export const DEFAULT_MAX_LOOKUP_IDS = 50;

const MAX_IDENTIFIER = 256;
const MAX_QUERY = 500;
const MAX_CATEGORIES = 20;
const MAX_OPTIONS = 20;

/** `UCP_MAX_LOOKUP_IDS`, the lookup batch limit (conformance `catalog.max_lookup_ids`). */
export function maxLookupIds(): number {
	const raw = Number(process.env.UCP_MAX_LOOKUP_IDS);
	return Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 100) : DEFAULT_MAX_LOOKUP_IDS;
}

const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
const isObject = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);
const isAmount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isIdentifier = (v: unknown): v is string =>
	typeof v === "string" && v.length > 0 && v.length <= MAX_IDENTIFIER;

function parseFilters(raw: unknown): Parsed<CatalogFilters> {
	if (raw === undefined) return { ok: true, value: {} };
	if (!isObject(raw)) return fail("filters must be an object");
	const filters: CatalogFilters = {};
	if (raw.categories !== undefined) {
		const c = raw.categories;
		if (!Array.isArray(c) || c.length > MAX_CATEGORIES || !c.every(isIdentifier)) {
			return fail(`filters.categories must be up to ${MAX_CATEGORIES} non-empty strings`);
		}
		if (c.length > 0) filters.categories = [...new Set(c as string[])];
	}
	if (raw.price !== undefined) {
		const p = raw.price;
		if (!isObject(p)) return fail("filters.price must be an object");
		if (p.min !== undefined && !isAmount(p.min)) return fail("filters.price.min must be an integer ≥ 0");
		if (p.max !== undefined && !isAmount(p.max)) return fail("filters.price.max must be an integer ≥ 0");
		if (isAmount(p.min) && isAmount(p.max) && p.min > p.max) {
			return fail("filters.price.min must not exceed filters.price.max");
		}
		const price: PriceFilter = {
			...(isAmount(p.min) && { min: p.min }),
			...(isAmount(p.max) && { max: p.max }),
		};
		if (price.min !== undefined || price.max !== undefined) filters.price = price;
	}
	return { ok: true, value: filters };
}

export function parseSearchRequest(body: unknown): Parsed<SearchRequest> {
	if (!isObject(body)) return fail("the request body must be a JSON object");
	if (body.query !== undefined && typeof body.query !== "string") return fail("query must be a string");
	const query = typeof body.query === "string" ? body.query.trim() : "";
	if (query.length > MAX_QUERY) return fail(`query must be at most ${MAX_QUERY} characters`);
	const filters = parseFilters(body.filters);
	if (!filters.ok) return filters;
	// search.md "Search Inputs": at least one recognized input.
	if (!query && Object.keys(filters.value).length === 0) {
		return fail("a search needs a non-empty query or filters");
	}

	let cursor: string | undefined;
	let limit = DEFAULT_SEARCH_LIMIT;
	if (body.pagination !== undefined) {
		const p = body.pagination;
		if (!isObject(p)) return fail("pagination must be an object");
		if (p.cursor !== undefined) {
			if (typeof p.cursor !== "string" || p.cursor.length === 0 || p.cursor.length > 1024) {
				return fail("pagination.cursor must be a cursor from a previous page");
			}
			cursor = p.cursor;
		}
		if (p.limit !== undefined) {
			if (!Number.isSafeInteger(p.limit) || (p.limit as number) < 1) {
				return fail("pagination.limit must be an integer ≥ 1");
			}
			limit = Math.min(p.limit as number, MAX_SEARCH_LIMIT);
		}
	}
	return {
		ok: true,
		value: { ...(query && { query }), filters: filters.value, ...(cursor && { cursor }), limit },
	};
}

export type LookupParsed = Parsed<LookupRequest> | { ok: false; tooLarge: true; reason: string };

export function parseLookupRequest(body: unknown): LookupParsed {
	if (!isObject(body)) return fail("the request body must be a JSON object");
	const ids = body.ids;
	if (!Array.isArray(ids) || ids.length === 0) return fail("ids must be a non-empty array");
	const max = maxLookupIds();
	// lookup.md "Batch Size": over the limit is request_too_large.
	if (ids.length > max) {
		return { ok: false, tooLarge: true, reason: `A lookup takes at most ${max} identifiers.` };
	}
	if (!ids.every(isIdentifier)) return fail(`ids must be strings of 1–${MAX_IDENTIFIER} characters`);
	const filters = parseFilters(body.filters);
	if (!filters.ok) return filters;
	return { ok: true, value: { ids: [...new Set(ids as string[])], filters: filters.value } };
}

export function parseGetProductRequest(body: unknown): Parsed<GetProductRequest> {
	if (!isObject(body)) return fail("the request body must be a JSON object");
	if (!isIdentifier(body.id)) return fail(`id must be a string of 1–${MAX_IDENTIFIER} characters`);
	const selected: SelectedOption[] = [];
	if (body.selected !== undefined) {
		const s = body.selected;
		if (!Array.isArray(s) || s.length > MAX_OPTIONS)
			return fail(`selected must be up to ${MAX_OPTIONS} options`);
		const names = new Set<string>();
		for (const [i, option] of s.entries()) {
			if (!isObject(option) || !isIdentifier(option.name) || !isIdentifier(option.label)) {
				return fail(`selected[${i}] needs a name and a label`);
			}
			// lookup.md "Option Selection": each option name at most once.
			if (names.has(option.name)) return fail(`selected names ${option.name} more than once`);
			names.add(option.name);
			selected.push({ name: option.name, label: option.label });
		}
	}
	let preferences: string[] = [];
	if (body.preferences !== undefined) {
		const p = body.preferences;
		if (!Array.isArray(p) || p.length > MAX_OPTIONS || !p.every(isIdentifier)) {
			return fail(`preferences must be up to ${MAX_OPTIONS} option names`);
		}
		preferences = [...new Set(p as string[])];
	}
	const filters = parseFilters(body.filters);
	if (!filters.ok) return filters;
	return { ok: true, value: { id: body.id, selected, preferences, filters: filters.value } };
}
