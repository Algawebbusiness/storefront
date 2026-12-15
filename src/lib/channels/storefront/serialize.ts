/**
 * Storefront BFF wire shapes (docs/specs/webmcp.md §4.3).
 *
 * Compact JSON for the storefront's own pages and the WebMCP page tools: an
 * agent reads every byte, so outputs stay around Chrome's ~1.5K-character
 * guidance by capping lists and saying so (`more…` flags). Amounts are
 * decimal numbers in `currency`. Nothing here carries buyer data or the
 * checkout id: the cart is addressed by the visitor's cookie, lines by
 * `lineId`.
 *
 * The JSON Schemas the page tools publish as `outputSchema`
 * (`@/lib/channels/webmcp/schemas`) describe exactly these shapes.
 */
import type { Cart } from "@/lib/commerce/model/cart";
import { minorToDecimal } from "@/lib/commerce/model/money";
import type {
	CategoryTreeData,
	ProductDetailData,
	ProductSearchData,
} from "@/lib/commerce/saleor/product-card.queries";
import { parseEditorJSToText } from "@/lib/editorjs";
import { sanitizeForLlm } from "@/lib/channels/mcp/apps/sanitize";
import { VISITOR_CART_MAX_LINE_QUANTITY } from "@/lib/commerce/services/visitor-cart";

export const LIMITS = {
	searchResults: 8,
	variantsPerPage: 10,
	attributes: 5,
	attributeValues: 4,
	descriptionChars: 300,
	topCategories: 20,
	childCategories: 10,
	cartLines: 20,
} as const;

export interface SerializeContext {
	channel: string;
	/** Storefront origin without trailing slash. */
	baseUrl: string;
}

export interface PriceRangeJson {
	from: number;
	to: number;
	currency: string;
}

function productUrl(ctx: SerializeContext, slug: string): string {
	return `${ctx.baseUrl}/${encodeURIComponent(ctx.channel)}/products/${encodeURIComponent(slug)}`;
}

function categoryUrl(ctx: SerializeContext, slug: string): string {
	return `${ctx.baseUrl}/${encodeURIComponent(ctx.channel)}/categories/${encodeURIComponent(slug)}`;
}

type Range = {
	priceRange: {
		start: { gross: { amount: number; currency: string } };
		stop: { gross: { amount: number; currency: string } };
	};
} | null;

function priceRange(pricing: Range): PriceRangeJson | null {
	if (!pricing) return null;
	return {
		from: pricing.priceRange.start.gross.amount,
		to: pricing.priceRange.stop.gross.amount,
		currency: pricing.priceRange.start.gross.currency,
	};
}

// ─── Catalog ─────────────────────────────────────────────────────────────────

export interface SearchJson {
	query: string;
	total: number;
	/** Pass `slug` to get_product for variants, the page URL and the description. */
	results: Array<{
		name: string;
		slug: string;
		category: string | null;
		available: boolean;
		price: PriceRangeJson | null;
	}>;
	more: boolean;
}

export function serializeSearch(data: ProductSearchData, query: string): SearchJson {
	const edges = data.products.edges.slice(0, LIMITS.searchResults);
	return {
		query,
		total: data.products.totalCount,
		results: edges.map(({ node }) => ({
			name: node.name,
			slug: node.slug,
			category: node.category?.name ?? null,
			available: node.isAvailable,
			price: priceRange(node.pricing),
		})),
		more: data.products.totalCount > edges.length,
	};
}

type DetailProduct = NonNullable<ProductDetailData["product"]>;

export interface ProductJson {
	name: string;
	slug: string;
	url: string;
	category: string | null;
	available: boolean;
	price: PriceRangeJson | null;
	/** Merchant text, HTML and markup stripped, shortened. */
	description: string | null;
	attributes: Array<{ name: string; values: string[] }>;
	variants: Array<{
		variantId: string;
		name: string;
		price: number | null;
		currency: string | null;
		inStock: boolean;
	}>;
	variantsTotal: number;
	/** Pass as `variantOffset` to read the next page of variants. */
	nextVariantOffset: number | null;
}

function shortText(raw: string | null, max: number): string | null {
	const text = sanitizeForLlm(parseEditorJSToText(raw) ?? "")
		.replace(/\s+/g, " ")
		.trim();
	if (!text) return null;
	return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

export function serializeProduct(
	product: DetailProduct,
	ctx: SerializeContext,
	variantOffset = 0,
): ProductJson {
	const offset = Math.max(0, Math.floor(variantOffset));
	const page = product.variants.slice(offset, offset + LIMITS.variantsPerPage);
	const next = offset + page.length;
	return {
		name: product.name,
		slug: product.slug,
		url: productUrl(ctx, product.slug),
		category: product.category?.name ?? null,
		available: product.isAvailable,
		price: priceRange(product.pricing),
		description: shortText(product.description, LIMITS.descriptionChars),
		attributes: product.attributes.slice(0, LIMITS.attributes).map((a) => ({
			name: a.attribute.name,
			values: a.values.slice(0, LIMITS.attributeValues).map((v) => v.name),
		})),
		variants: page.map((v) => ({
			variantId: v.id,
			name: v.name || product.name,
			price: v.pricing?.price.gross.amount ?? null,
			currency: v.pricing?.price.gross.currency ?? null,
			inStock: (v.quantityAvailable ?? 0) > 0,
		})),
		variantsTotal: product.variants.length,
		nextVariantOffset: next < product.variants.length ? next : null,
	};
}

export interface CategoriesJson {
	categories: Array<{
		name: string;
		slug: string;
		url: string;
		productCount: number;
		children: Array<{ name: string; slug: string; productCount: number }>;
		moreChildren: boolean;
	}>;
	more: boolean;
}

/** The category tree, two levels deep. */
export function serializeCategories(data: CategoryTreeData, ctx: SerializeContext): CategoriesJson {
	const nodes = data.categories.edges.map((e) => e.node);
	const top = nodes.filter((n) => !n.parent);
	const shown = top.slice(0, LIMITS.topCategories);
	return {
		categories: shown.map((c) => {
			const children = nodes.filter((n) => n.parent?.id === c.id);
			return {
				name: c.name,
				slug: c.slug,
				url: categoryUrl(ctx, c.slug),
				productCount: c.products.totalCount,
				children: children
					.slice(0, LIMITS.childCategories)
					.map((k) => ({ name: k.name, slug: k.slug, productCount: k.products.totalCount })),
				moreChildren: children.length > LIMITS.childCategories,
			};
		}),
		more: top.length > shown.length,
	};
}

// ─── Cart ────────────────────────────────────────────────────────────────────

export interface CartJson {
	empty: boolean;
	/** Units across all lines. */
	itemCount: number;
	currency: string | null;
	lines: Array<{
		lineId: string;
		variantId: string;
		title: string;
		variant: string | null;
		quantity: number;
		unitPrice: number;
		lineTotal: number;
		url: string | null;
	}>;
	moreLines: boolean;
	subtotal: number;
	total: number;
	maxLineQuantity: number;
	/** Where a human reviews the cart; `open_checkout` takes them to checkout. */
	cartUrl: string;
}

function decimal(amount: number, currency: string): number {
	return minorToDecimal({ amount, currency }).amount;
}

/** The visitor's cart, or an empty one when they have none. */
export function serializeCart(cart: Cart | null, ctx: SerializeContext): CartJson {
	const cartUrl = `${ctx.baseUrl}/${encodeURIComponent(ctx.channel)}/cart`;
	if (!cart || cart.lineItems.length === 0) {
		return {
			empty: true,
			itemCount: 0,
			currency: cart?.currency ?? null,
			lines: [],
			moreLines: false,
			subtotal: 0,
			total: 0,
			maxLineQuantity: VISITOR_CART_MAX_LINE_QUANTITY,
			cartUrl,
		};
	}
	const currency = cart.currency;
	const total = (kind: "subtotal" | "total") => cart.totals.find((t) => t.kind === kind)?.amount ?? 0;
	return {
		empty: false,
		itemCount: cart.lineItems.reduce((sum, l) => sum + l.quantity, 0),
		currency,
		lines: cart.lineItems.slice(0, LIMITS.cartLines).map((l) => ({
			lineId: l.id,
			variantId: l.variantId,
			title: l.title,
			variant: l.variantTitle ?? null,
			quantity: l.quantity,
			unitPrice: decimal(l.unitPrice.amount, l.unitPrice.currency),
			lineTotal: decimal(l.totals.find((t) => t.kind === "total")?.amount ?? 0, currency),
			url: l.productUrl ?? null,
		})),
		moreLines: cart.lineItems.length > LIMITS.cartLines,
		subtotal: decimal(total("subtotal"), currency),
		total: decimal(total("total"), currency),
		maxLineQuantity: VISITOR_CART_MAX_LINE_QUANTITY,
		cartUrl,
	};
}
