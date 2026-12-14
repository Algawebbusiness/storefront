/**
 * In-memory Saleor for the UCP catalog queries (`catalog.queries.ts`):
 * search with filters and cursors, batch lookup by product id / variant id /
 * slug, category slugs and the channel currency.
 *
 * Saleor fails the whole request on a malformed id in an `ids` argument
 * ("Invalid ID specified"); this fake also fails on an id of the wrong type
 * (stricter than Saleor, which returns nothing for it), so a test notices
 * when an identifier is routed to the wrong query.
 */
import type { SaleorCatalogProduct, SaleorCatalogVariant } from "@/lib/commerce/saleor/catalog.queries";

export const P_WREATH = "UHJvZHVjdDox"; // Product:1 Věnec jarní
export const P_SOLD_OUT = "UHJvZHVjdDoy"; // Product:2 Vyprodáno
export const P_CANDLE = "UHJvZHVjdDoz"; // Product:3 Svíčka
export const P_UNPRICED = "UHJvZHVjdDo0"; // Product:4 Bez ceny
export const V_BIG_GREEN = "UHJvZHVjdFZhcmlhbnQ6NDI="; // 450 Kč
export const V_SMALL_GREEN = "UHJvZHVjdFZhcmlhbnQ6NDM="; // 250 Kč
export const V_SMALL_RED = "UHJvZHVjdFZhcmlhbnQ6NDQ="; // 260 Kč, out of stock
export const V_SOLD_OUT = "UHJvZHVjdFZhcmlhbnQ6OTk=";
export const V_CANDLE = "UHJvZHVjdFZhcmlhbnQ6NTA="; // 89 Kč
export const V_UNPRICED = "UHJvZHVjdFZhcmlhbnQ6NjA=";
export const C_WREATHS = "Q2F0ZWdvcnk6MQ=="; // Věnce / vence
export const C_EXTRAS = "Q2F0ZWdvcnk6Mg=="; // Doplňky / doplnky

const CATEGORIES = [
	{ id: C_WREATHS, name: "Věnce", slug: "vence" },
	{ id: C_EXTRAS, name: "Doplňky", slug: "doplnky" },
];

const money = (amount: number) => ({ amount, currency: "CZK" });

function variant(
	id: string,
	price: number | null,
	stock: number,
	attrs: Record<string, string> = {},
): SaleorCatalogVariant {
	return {
		id,
		name: "",
		sku: `SKU-${atob(id).split(":")[1]}`,
		quantityAvailable: stock,
		pricing: price === null ? null : { price: { gross: money(price) } },
		attributes: Object.entries(attrs).map(([name, value]) => ({
			attribute: { slug: name.toLowerCase(), name },
			values: [{ name: value, slug: value.toLowerCase() }],
		})),
		preorder: null,
	};
}

function product(
	id: string,
	name: string,
	slug: string,
	category: (typeof CATEGORIES)[number],
	variants: SaleorCatalogVariant[],
): SaleorCatalogProduct {
	const prices = variants.flatMap((v) => (v.pricing ? [v.pricing.price.gross.amount] : []));
	return {
		id,
		name,
		slug,
		description: JSON.stringify({ blocks: [{ type: "paragraph", data: { text: `${name} z Brna.` } }] }),
		isAvailable: true,
		isAvailableForPurchase: true,
		category,
		pricing:
			prices.length > 0
				? {
						priceRange: {
							start: { gross: money(Math.min(...prices)) },
							stop: { gross: money(Math.max(...prices)) },
						},
					}
				: null,
		media: [{ url: `https://media.example/${slug}.jpg`, alt: name, type: "IMAGE" }],
		defaultVariant: variants[0] ? { id: variants[0].id, sku: variants[0].sku } : null,
		variants,
		attributes: [],
	};
}

export const PRODUCTS: SaleorCatalogProduct[] = [
	product(P_WREATH, "Věnec jarní", "venec-jarni", CATEGORIES[0]!, [
		variant(V_BIG_GREEN, 450, 50, { Velikost: "Velký", Barva: "Zelená" }),
		variant(V_SMALL_GREEN, 250, 50, { Velikost: "Malý", Barva: "Zelená" }),
		variant(V_SMALL_RED, 260, 0, { Velikost: "Malý", Barva: "Červená" }),
	]),
	product(P_SOLD_OUT, "Vyprodáno", "vyprodano", CATEGORIES[1]!, [variant(V_SOLD_OUT, 100, 0)]),
	product(P_CANDLE, "Svíčka", "svicka", CATEGORIES[1]!, [variant(V_CANDLE, 89, 10)]),
	product(P_UNPRICED, "Bez ceny", "bez-ceny", CATEGORIES[1]!, [variant(V_UNPRICED, null, 5)]),
];

type Vars = Record<string, unknown>;

function typeOf(id: string): string | null {
	try {
		return atob(id).split(":")[0] ?? null;
	} catch {
		return null;
	}
}

function assertIds(ids: unknown, type: string): string[] {
	const list = (ids ?? []) as string[];
	for (const id of list) {
		if (typeOf(id) !== type)
			throw new FakeSaleorError(`Couldn't resolve id: ${id}. Must receive a ${type} id.`);
	}
	return list;
}

class FakeSaleorError extends Error {}

const edges = <T>(nodes: T[]) => ({ edges: nodes.map((node) => ({ node })) });

export function createFakeCatalog() {
	const calls: Array<{ op: string; vars: Vars }> = [];

	function search(vars: Vars) {
		const filter = (vars.filter ?? {}) as {
			search?: string;
			categories?: string[];
			price?: { gte?: number; lte?: number };
		};
		const matching = PRODUCTS.filter((p) => {
			if (filter.search && !p.name.toLowerCase().includes(filter.search.toLowerCase())) return false;
			if (filter.categories && !filter.categories.includes(p.category!.id)) return false;
			if (filter.price) {
				const { gte = -Infinity, lte = Infinity } = filter.price;
				if (
					!p.variants.some(
						(v) => v.pricing && v.pricing.price.gross.amount >= gte && v.pricing.price.gross.amount <= lte,
					)
				)
					return false;
			}
			return true;
		});
		const start = vars.after ? Number(String(vars.after).replace("cursor-", "")) : 0;
		if (!Number.isInteger(start)) throw new FakeSaleorError("Received cursor is invalid");
		const first = Number(vars.first);
		const page = matching.slice(start, start + first);
		const hasNextPage = start + first < matching.length;
		return {
			products: {
				totalCount: matching.length,
				pageInfo: { hasNextPage, endCursor: page.length > 0 ? `cursor-${start + page.length}` : null },
				...edges(page),
			},
		};
	}

	function lookup(vars: Vars) {
		const out: Record<string, unknown> = {};
		if (vars.withProducts) {
			const ids = assertIds(vars.productIds, "Product");
			out.byId = edges(PRODUCTS.filter((p) => ids.includes(p.id)).slice(0, Number(vars.first)));
		}
		if (vars.withSlugs) {
			const slugs = (vars.slugs ?? []) as string[];
			out.bySlug = edges(PRODUCTS.filter((p) => slugs.includes(p.slug)).slice(0, Number(vars.first)));
		}
		if (vars.withVariants) {
			const ids = assertIds(vars.variantIds, "ProductVariant");
			out.variants = edges(
				PRODUCTS.flatMap((p) =>
					p.variants.filter((v) => ids.includes(v.id)).map((v) => ({ id: v.id, product: p })),
				),
			);
		}
		return out;
	}

	function handle(query: string, vars: Vars): unknown {
		const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "unknown";
		calls.push({ op, vars });
		switch (op) {
			case "ProtocolCatalogSearch":
				return search(vars);
			case "ProtocolCatalogLookup":
				return lookup(vars);
			case "ProtocolCatalogCategoryIds": {
				const slugs = (vars.slugs ?? []) as string[];
				return {
					categories: edges(CATEGORIES.filter((c) => slugs.includes(c.slug)).map((c) => ({ id: c.id }))),
				};
			}
			case "ProtocolCatalogCurrency":
				return {
					products: edges([{ pricing: { priceRange: { start: { gross: { currency: "CZK" } } } } }]),
				};
			default:
				throw new Error(`fake catalog: unhandled operation ${op}`);
		}
	}

	return {
		calls,
		/** Drop-in for `saleorQuery`. */
		query: async (query: string, variables: Vars = {}) => {
			try {
				return { ok: true as const, data: handle(query, variables) };
			} catch (error) {
				if (error instanceof FakeSaleorError) return { ok: false as const, error: error.message };
				throw error;
			}
		},
	};
}

export type FakeCatalog = ReturnType<typeof createFakeCatalog>;
