/**
 * Saleor catalog nodes → canonical {@link Product} / {@link Category}.
 * Pure functions; prices leave here as minor units.
 */
import { decimalToMinor } from "@/lib/commerce/model/money";
import type {
	Availability,
	Category,
	Product,
	ProductAttribute,
	ProductMedia,
	ProductVariant,
} from "@/lib/commerce/model/product";
import type {
	SaleorAttribute,
	SaleorCatalogProduct,
	SaleorCatalogVariant,
	SaleorCategoryNode,
	SaleorMedia,
} from "./catalog.queries";

export interface MapProductOptions {
	/** Storefront origin without trailing slash. */
	storefrontUrl: string;
	/** Channel slug used in storefront URLs (`/<channel>/products/<slug>`). */
	channel: string;
}

function mapAttribute(attr: SaleorAttribute): ProductAttribute {
	return {
		slug: attr.attribute.slug,
		name: attr.attribute.name,
		values: attr.values.map((v) => ({ slug: v.slug, name: v.name })),
	};
}

function mapMedia(media: SaleorMedia): ProductMedia {
	return { url: media.url, alt: media.alt, type: media.type === "VIDEO" ? "video" : "image" };
}

/** Variant availability: preorder wins, then known stock, then "in stock" when stock is hidden. */
export function variantAvailability(variant: SaleorCatalogVariant, purchasable: boolean): Availability {
	if (!purchasable) return "unavailable";
	if (variant.preorder) return "preorder";
	if (variant.quantityAvailable === null) return "in_stock";
	return variant.quantityAvailable > 0 ? "in_stock" : "out_of_stock";
}

function mapVariant(variant: SaleorCatalogVariant, purchasable: boolean): ProductVariant {
	return {
		id: variant.id,
		title: variant.name,
		sku: variant.sku,
		price: variant.pricing ? decimalToMinor(variant.pricing.price.gross) : null,
		quantityAvailable: variant.quantityAvailable,
		availability: variantAvailability(variant, purchasable),
		attributes: variant.attributes.map(mapAttribute),
	};
}

function productAvailability(product: SaleorCatalogProduct, variants: ProductVariant[]): Availability {
	if (!product.isAvailableForPurchase) return "unavailable";
	if (variants.some((v) => v.availability === "in_stock")) return "in_stock";
	if (variants.some((v) => v.availability === "preorder")) return "preorder";
	if (variants.length === 0) return product.isAvailable ? "in_stock" : "out_of_stock";
	return "out_of_stock";
}

/** Saleor product node → canonical product. */
export function mapSaleorProduct(product: SaleorCatalogProduct, opts: MapProductOptions): Product {
	const purchasable = product.isAvailableForPurchase;
	const variants = product.variants.map((v) => mapVariant(v, purchasable));
	const range = product.pricing?.priceRange;
	return {
		id: product.id,
		slug: product.slug,
		title: product.name,
		descriptionJson: product.description,
		productUrl: `${opts.storefrontUrl}/${encodeURIComponent(opts.channel)}/products/${encodeURIComponent(product.slug)}`,
		category: product.category
			? { id: product.category.id, slug: product.category.slug, title: product.category.name }
			: null,
		priceRange: range
			? { min: decimalToMinor(range.start.gross), max: decimalToMinor(range.stop.gross) }
			: null,
		availability: productAvailability(product, variants),
		media: product.media.map(mapMedia),
		defaultVariantId: product.defaultVariant?.id ?? null,
		variants,
		attributes: product.attributes.map(mapAttribute),
	};
}

/** Saleor category node → canonical category. */
export function mapSaleorCategory(node: SaleorCategoryNode): Category {
	return {
		id: node.id,
		slug: node.slug,
		title: node.name,
		descriptionJson: node.description,
		productCount: node.products.totalCount,
		children: node.children.edges.map(({ node: child }) => ({
			id: child.id,
			slug: child.slug,
			title: child.name,
		})),
	};
}
