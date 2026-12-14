/**
 * Canonical catalog types. Prices are minor units.
 */
import type { Money } from "./money";

export interface ProductMedia {
	url: string;
	alt: string | null;
	type: "image" | "video";
}

export interface ProductAttribute {
	slug: string;
	name: string;
	values: Array<{ slug: string; name: string }>;
}

export type Availability = "in_stock" | "out_of_stock" | "preorder" | "unavailable";

export interface ProductVariant {
	id: string;
	title: string;
	sku: string | null;
	price: Money | null;
	/** `null` when Saleor does not expose stock to this caller. */
	quantityAvailable: number | null;
	availability: Availability;
	attributes: ProductAttribute[];
}

export interface Product {
	id: string;
	slug: string;
	title: string;
	/** Raw rich-text JSON (EditorJS) as Saleor stores it; render or sanitize in the adapter. */
	descriptionJson: string | null;
	productUrl: string;
	category: { id: string; slug: string; title: string } | null;
	priceRange: { min: Money; max: Money } | null;
	availability: Availability;
	media: ProductMedia[];
	defaultVariantId: string | null;
	variants: ProductVariant[];
	attributes: ProductAttribute[];
}

export interface Category {
	id: string;
	slug: string;
	title: string;
	descriptionJson: string | null;
	productCount: number;
	children: Array<{ id: string; slug: string; title: string }>;
}
