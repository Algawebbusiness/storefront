/**
 * JSON Schemas of the WebMCP page tools (docs/specs/webmcp.md §4.3).
 *
 * Plain objects so the client bundle carries no schema library. Outputs
 * describe the storefront BFF shapes (`@/lib/channels/storefront/serialize`);
 * a unit test validates the serializers against them. Every output also
 * admits {@link ERROR_OUTPUT}: tools return failures as values, because a
 * rejected `execute` reaches the agent only as an opaque `OperationError`.
 */

type JsonSchema = Record<string, unknown>;

const str = (description: string, extra: JsonSchema = {}): JsonSchema => ({
	type: "string",
	description,
	...extra,
});
const int = (description: string, extra: JsonSchema = {}): JsonSchema => ({
	type: "integer",
	description,
	...extra,
});
const num: JsonSchema = { type: "number" };
const bool: JsonSchema = { type: "boolean" };
const nullable = (schema: JsonSchema): JsonSchema => ({ anyOf: [schema, { type: "null" }] });

function object(
	properties: Record<string, JsonSchema>,
	required: string[] = Object.keys(properties),
): JsonSchema {
	return { type: "object", properties, required, additionalProperties: false };
}

export const MAX_LINE_QUANTITY = 100;

// ─── Inputs ──────────────────────────────────────────────────────────────────

export const INPUTS = {
	search_products: object(
		{
			query: str("Words to search for in product names and descriptions.", { minLength: 1, maxLength: 100 }),
		},
		["query"],
	),
	get_product: object(
		{
			slug: str("Product slug from search_products or list results.", { minLength: 1, maxLength: 200 }),
			variantOffset: int("Index of the first variant to return (paging when nextVariantOffset is set).", {
				minimum: 0,
				maximum: 10_000,
			}),
		},
		["slug"],
	),
	list_categories: object({}, []),
	get_store_info: object({}, []),
	get_cart: object({}, []),
	add_to_cart: object(
		{
			variantId: str("variantId from get_product.", { minLength: 1, maxLength: 200 }),
			quantity: int("Units to add (default 1).", { minimum: 1, maximum: MAX_LINE_QUANTITY }),
		},
		["variantId"],
	),
	update_cart_line: object(
		{
			lineId: str("lineId from get_cart.", { minLength: 1, maxLength: 200 }),
			quantity: int("New quantity; 0 removes the line.", { minimum: 0, maximum: MAX_LINE_QUANTITY }),
		},
		["lineId", "quantity"],
	),
	open_checkout: object({}, []),
} as const satisfies Record<string, JsonSchema>;

// ─── Outputs ─────────────────────────────────────────────────────────────────

export const ERROR_OUTPUT = object(
	{
		error: object({ code: { type: "string" }, message: { type: "string" }, path: { type: "string" } }, [
			"code",
			"message",
		]),
	},
	["error"],
);

const priceRange = nullable(object({ from: num, to: num, currency: { type: "string" } }));

const SEARCH = object({
	query: { type: "string" },
	total: { type: "integer" },
	results: {
		type: "array",
		items: object({
			name: { type: "string" },
			slug: { type: "string" },
			category: nullable({ type: "string" }),
			available: bool,
			price: priceRange,
		}),
	},
	more: bool,
});

const PRODUCT = object({
	name: { type: "string" },
	slug: { type: "string" },
	url: { type: "string" },
	category: nullable({ type: "string" }),
	available: bool,
	price: priceRange,
	description: nullable({ type: "string" }),
	attributes: {
		type: "array",
		items: object({ name: { type: "string" }, values: { type: "array", items: { type: "string" } } }),
	},
	variants: {
		type: "array",
		items: object({
			variantId: { type: "string" },
			name: { type: "string" },
			price: nullable(num),
			currency: nullable({ type: "string" }),
			inStock: bool,
		}),
	},
	variantsTotal: { type: "integer" },
	nextVariantOffset: nullable({ type: "integer" }),
});

const CATEGORIES = object({
	categories: {
		type: "array",
		items: object({
			name: { type: "string" },
			slug: { type: "string" },
			url: { type: "string" },
			productCount: { type: "integer" },
			children: {
				type: "array",
				items: object({
					name: { type: "string" },
					slug: { type: "string" },
					productCount: { type: "integer" },
				}),
			},
			moreChildren: bool,
		}),
	},
	more: bool,
});

const STORE_INFO = object({
	name: { type: "string" },
	organization: { type: "string" },
	tagline: { type: "string" },
	url: { type: "string" },
	contact: object({ email: nullable({ type: "string" }), phone: nullable({ type: "string" }) }),
	social: object({
		twitter: nullable({ type: "string" }),
		instagram: nullable({ type: "string" }),
		facebook: nullable({ type: "string" }),
	}),
	policies: object({ returns: { type: "string" } }),
});

const CART = object({
	empty: bool,
	itemCount: { type: "integer" },
	currency: nullable({ type: "string" }),
	lines: {
		type: "array",
		items: object({
			lineId: { type: "string" },
			variantId: { type: "string" },
			title: { type: "string" },
			variant: nullable({ type: "string" }),
			quantity: { type: "integer" },
			unitPrice: num,
			lineTotal: num,
			url: nullable({ type: "string" }),
		}),
	},
	moreLines: bool,
	subtotal: num,
	total: num,
	maxLineQuantity: { type: "integer" },
	cartUrl: { type: "string" },
});

const OPEN_CHECKOUT = object({ navigating: bool, url: { type: "string" } });

/** Success shapes, without the error alternative (tests validate these). */
export const SUCCESS_OUTPUTS = {
	search_products: SEARCH,
	get_product: PRODUCT,
	list_categories: CATEGORIES,
	get_store_info: STORE_INFO,
	get_cart: CART,
	add_to_cart: CART,
	update_cart_line: CART,
	open_checkout: OPEN_CHECKOUT,
} as const satisfies Record<keyof typeof INPUTS, JsonSchema>;

export type WebMcpToolName = keyof typeof INPUTS;

/** `outputSchema` of a tool: its success shape or the error object. */
export function outputSchemaFor(name: WebMcpToolName): JsonSchema {
	return { anyOf: [SUCCESS_OUTPUTS[name], ERROR_OUTPUT] };
}
