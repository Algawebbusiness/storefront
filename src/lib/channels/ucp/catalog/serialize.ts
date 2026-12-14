/**
 * Canonical product → UCP catalog product (`types/product.json`,
 * `types/variant.json`), the same shape in both published releases.
 *
 * - Prices are minor units. A variant without a price in the channel is left
 *   out (a variant requires `price`); a product with no priced variant is not
 *   served (a product requires at least one variant).
 * - `options` are the variants' attributes: one option per attribute name,
 *   one selection per variant (the attribute's first value).
 * - `categories` carry the merchant category name (`taxonomy: "merchant"`);
 *   `filters.categories` accepts it, its slug or the category id.
 * - Descriptions are plain text from Saleor's rich text. A variant's own
 *   `description` is its title: Saleor variants have none.
 */
import type { Product, ProductVariant } from "@/lib/commerce/model/product";
import { parseEditorJSToText } from "@/lib/editorjs";
import type { SelectedOption } from "./parse";

export interface UcpPrice {
	amount: number;
	currency: string;
}

export interface UcpInputCorrelation {
	id: string;
	match: "exact" | "featured";
}

export interface UcpVariant {
	id: string;
	sku?: string;
	title: string;
	description: { plain: string };
	url: string;
	price: UcpPrice;
	availability: { available: boolean; status?: string };
	options?: SelectedOption[];
	inputs?: UcpInputCorrelation[];
}

export interface UcpOptionValue {
	label: string;
	available?: boolean;
	exists?: boolean;
}

export interface UcpProductOption {
	name: string;
	values: UcpOptionValue[];
}

export interface UcpProduct {
	id: string;
	handle: string;
	title: string;
	description: { plain: string };
	url: string;
	categories?: Array<{ value: string; taxonomy: string }>;
	price_range: { min: UcpPrice; max: UcpPrice };
	media?: Array<{ type: string; url: string; alt_text?: string }>;
	options?: UcpProductOption[];
	variants: UcpVariant[];
	/** Get product only: the effective option selections. */
	selected?: SelectedOption[];
}

/** A canonical variant with a price in the channel. */
export type PricedVariant = ProductVariant & { price: NonNullable<ProductVariant["price"]> };

export function pricedVariants(product: Product): PricedVariant[] {
	return product.variants.filter((v): v is PricedVariant => v.price !== null);
}

/** The variant's option selections: each attribute's first value. */
export function variantOptions(variant: ProductVariant): SelectedOption[] {
	return variant.attributes.flatMap((a) => (a.values[0] ? [{ name: a.name, label: a.values[0].name }] : []));
}

export function optionLabel(variant: ProductVariant, name: string): string | undefined {
	return variantOptions(variant).find((o) => o.name === name)?.label;
}

export function isPurchasable(variant: ProductVariant): boolean {
	return variant.availability === "in_stock" || variant.availability === "preorder";
}

function availability(variant: ProductVariant): UcpVariant["availability"] {
	switch (variant.availability) {
		case "in_stock":
			return { available: true, status: "in_stock" };
		case "preorder":
			return { available: true, status: "preorder" };
		case "out_of_stock":
			return { available: false, status: "out_of_stock" };
		case "unavailable":
			return { available: false };
	}
}

function variantTitle(product: Product, variant: ProductVariant): string {
	if (variant.title.trim()) return variant.title;
	const labels = variantOptions(variant).map((o) => o.label);
	return labels.length > 0 ? labels.join(" / ") : product.title;
}

export function serializeVariant(
	product: Product,
	variant: PricedVariant,
	inputs?: UcpInputCorrelation[],
): UcpVariant {
	const title = variantTitle(product, variant);
	const options = variantOptions(variant);
	return {
		id: variant.id,
		...(variant.sku && { sku: variant.sku }),
		title,
		description: { plain: title },
		url: `${product.productUrl}?variant=${encodeURIComponent(variant.id)}`,
		price: { amount: variant.price.amount, currency: variant.price.currency },
		availability: availability(variant),
		...(options.length > 0 && { options }),
		...(inputs && { inputs }),
	};
}

/** Option names and values across the product's priced variants, in first-seen order. */
export function productOptions(variants: ProductVariant[]): Array<{ name: string; labels: string[] }> {
	const byName = new Map<string, string[]>();
	for (const variant of variants) {
		for (const { name, label } of variantOptions(variant)) {
			const labels = byName.get(name) ?? [];
			if (!labels.includes(label)) labels.push(label);
			byName.set(name, labels);
		}
	}
	return [...byName].map(([name, labels]) => ({ name, labels }));
}

function priceRange(product: Product, variants: PricedVariant[]): UcpProduct["price_range"] {
	if (product.priceRange) {
		const { min, max } = product.priceRange;
		return {
			min: { amount: min.amount, currency: min.currency },
			max: { amount: max.amount, currency: max.currency },
		};
	}
	const sorted = [...variants].sort((a, b) => a.price.amount - b.price.amount);
	const [low, high] = [sorted[0]!.price, sorted[sorted.length - 1]!.price];
	return { min: { ...low }, max: { ...high } };
}

export interface SerializeProductOptions {
	/** The variants to return, in order (first = featured). Non-empty. */
	variants: PricedVariant[];
	/** Lookup correlation per variant id. */
	inputs?: Map<string, UcpInputCorrelation[]>;
	/** Get product: option values with availability relative to these selections. */
	detail?: { selected: SelectedOption[]; options: UcpProductOption[] };
}

export function serializeProduct(product: Product, options: SerializeProductOptions): UcpProduct {
	const all = pricedVariants(product);
	const productOpts =
		options.detail?.options ??
		productOptions(all).map(({ name, labels }) => ({ name, values: labels.map((label) => ({ label })) }));
	const media = product.media.map((m) => ({
		// Saleor video media are external (oEmbed) URLs.
		type: m.type === "video" ? "external_video" : "image",
		url: m.url,
		...(m.alt && { alt_text: m.alt }),
	}));
	return {
		id: product.id,
		handle: product.slug,
		title: product.title,
		description: { plain: parseEditorJSToText(product.descriptionJson) ?? "" },
		url: product.productUrl,
		...(product.category && { categories: [{ value: product.category.title, taxonomy: "merchant" }] }),
		price_range: priceRange(product, all),
		...(media.length > 0 && { media }),
		...(productOpts.length > 0 && { options: productOpts }),
		variants: options.variants.map((v) => serializeVariant(product, v, options.inputs?.get(v.id))),
		...(options.detail && productOpts.length > 0 && { selected: options.detail.selected }),
	};
}
