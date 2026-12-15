/**
 * Catalog handlers of the storefront BFF (search, product, categories, store
 * info). Public data, so responses may be cached by the visitor's browser for
 * a minute; still same-origin only and rate-limited per IP.
 */
import { getBaseUrl } from "@/lib/seo";
import { buildStoreInfo } from "@/lib/channels/shared/store-info";
import { getProductDetail, listCategoryTree, searchProductCards } from "@/lib/commerce/services/catalog";
import { BFF_LIMITS, commerceErrorResponse, errorResponse, guardBffRequest, jsonResponse } from "./http";
import {
	LIMITS,
	serializeCategories,
	serializeProduct,
	serializeSearch,
	type SerializeContext,
} from "./serialize";

const CATALOG_CACHE = { "Cache-Control": "private, max-age=60" };
const MAX_QUERY_LENGTH = 100;
const MAX_SLUG_LENGTH = 200;

function ctxFor(channel: string): SerializeContext {
	return { channel, baseUrl: getBaseUrl().replace(/\/+$/, "") };
}

export async function searchHandler(request: Request, channel: string): Promise<Response> {
	const refused = await guardBffRequest(request, channel, "read", BFF_LIMITS.catalog);
	if (refused) return refused;
	const query = (new URL(request.url).searchParams.get("q") ?? "").trim();
	if (!query || query.length > MAX_QUERY_LENGTH) {
		return errorResponse(400, "invalid_input", `q must be 1–${MAX_QUERY_LENGTH} characters`, { path: "$.q" });
	}
	const r = await searchProductCards({ search: query, first: LIMITS.searchResults, channel });
	if (!r.ok) return commerceErrorResponse(r.error);
	return jsonResponse(serializeSearch(r.value, query), { headers: CATALOG_CACHE });
}

export async function productHandler(request: Request, channel: string, slug: string): Promise<Response> {
	const refused = await guardBffRequest(request, channel, "read", BFF_LIMITS.catalog);
	if (refused) return refused;
	if (!slug || slug.length > MAX_SLUG_LENGTH || slug.includes("/")) {
		return errorResponse(404, "not_found", "No such product");
	}
	const rawOffset = new URL(request.url).searchParams.get("variantOffset");
	const offset = rawOffset === null ? 0 : Number(rawOffset);
	if (!Number.isInteger(offset) || offset < 0 || offset > 10_000) {
		return errorResponse(400, "invalid_input", "variantOffset must be a non-negative integer", {
			path: "$.variantOffset",
		});
	}
	const r = await getProductDetail({ slug, channel });
	if (!r.ok) return commerceErrorResponse(r.error);
	if (!r.value.product) return commerceErrorResponse({ kind: "not_found", resource: "product" });
	return jsonResponse(serializeProduct(r.value.product, ctxFor(channel), offset), { headers: CATALOG_CACHE });
}

export async function categoriesHandler(request: Request, channel: string): Promise<Response> {
	const refused = await guardBffRequest(request, channel, "read", BFF_LIMITS.catalog);
	if (refused) return refused;
	const r = await listCategoryTree({ channel });
	if (!r.ok) return commerceErrorResponse(r.error);
	return jsonResponse(serializeCategories(r.value, ctxFor(channel)), { headers: CATALOG_CACHE });
}

export async function storeInfoHandler(request: Request, channel: string): Promise<Response> {
	const refused = await guardBffRequest(request, channel, "read", BFF_LIMITS.catalog);
	if (refused) return refused;
	return jsonResponse(buildStoreInfo(), { headers: CATALOG_CACHE });
}
