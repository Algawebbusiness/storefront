/**
 * Lightweight storefront catalog queries (product cards, category tree,
 * product detail, collections). Moved verbatim from the MCP catalog tools in
 * channel-architecture step 6; the operation names are kept so request logs
 * and test fixtures keyed on them stay valid.
 *
 * The UCP catalog uses the richer `catalog.queries.ts` selection instead.
 */

interface GrossMoney {
	gross: { amount: number; currency: string };
}

interface PriceRange {
	priceRange: { start: GrossMoney; stop: GrossMoney };
}

interface Thumbnail {
	url: string;
	alt: string | null;
}

export const PRODUCT_SEARCH_QUERY = `
	query MCPSearchProducts($search: String!, $first: Int!, $channel: String!) {
		products(
			first: $first
			channel: $channel
			filter: { search: $search }
		) {
			totalCount
			edges {
				node {
					id
					name
					slug
					isAvailable
					category { name slug }
					pricing {
						priceRange {
							start { gross { amount currency } }
							stop { gross { amount currency } }
						}
					}
					thumbnail(size: 512, format: WEBP) { url alt }
				}
			}
		}
	}
`;

export interface ProductCardNode {
	id: string;
	name: string;
	slug: string;
	isAvailable: boolean;
	category: { name: string; slug: string } | null;
	pricing: PriceRange | null;
	thumbnail: Thumbnail | null;
}

export interface ProductSearchData {
	products: {
		totalCount: number;
		edges: Array<{ node: ProductCardNode }>;
	};
}

export const CATEGORY_TREE_QUERY = `
	query MCPAllCategories($first: Int!, $channel: String!) {
		categories(first: $first) {
			edges {
				node {
					id
					name
					slug
					description
					parent { id name slug }
					products(channel: $channel, first: 0) { totalCount }
				}
			}
		}
	}
`;

export interface CategoryTreeData {
	categories: {
		edges: Array<{
			node: {
				id: string;
				name: string;
				slug: string;
				description: string | null;
				parent: { id: string; name: string; slug: string } | null;
				products: { totalCount: number };
			};
		}>;
	};
}

export const CATEGORY_PRODUCTS_QUERY = `
	query MCPCategoryProducts($slug: String!, $channel: String!, $first: Int!) {
		category(slug: $slug) {
			id
			name
			slug
			description
			products(channel: $channel, first: $first) {
				totalCount
				edges {
					node {
						id
						name
						slug
						isAvailable
						pricing {
							priceRange {
								start { gross { amount currency } }
								stop { gross { amount currency } }
							}
						}
						thumbnail(size: 512, format: WEBP) { url alt }
					}
				}
			}
		}
	}
`;

export interface CategoryProductsData {
	category: {
		id: string;
		name: string;
		slug: string;
		description: string | null;
		products: {
			totalCount: number;
			edges: Array<{ node: Omit<ProductCardNode, "category"> }>;
		};
	} | null;
}

export const PRODUCT_DETAIL_QUERY = `
	query MCPProductDetail($slug: String!, $channel: String!) {
		product(slug: $slug, channel: $channel) {
			id
			name
			slug
			description
			isAvailable
			category { name slug }
			productType { name }
			pricing {
				priceRange {
					start { gross { amount currency } }
					stop { gross { amount currency } }
				}
			}
			media { url alt type }
			variants {
				id
				name
				sku
				quantityAvailable
				pricing { price { gross { amount currency } } }
				attributes {
					attribute { slug name }
					values { name slug }
				}
			}
			attributes {
				attribute { slug name }
				values { name slug }
			}
		}
	}
`;

export interface ProductDetailData {
	product: {
		id: string;
		name: string;
		slug: string;
		description: string | null;
		isAvailable: boolean;
		category: { name: string; slug: string } | null;
		productType: { name: string };
		pricing: PriceRange | null;
		media: Array<{ url: string; alt: string | null; type: string }>;
		variants: Array<{
			id: string;
			name: string;
			sku: string | null;
			quantityAvailable: number | null;
			pricing: { price: GrossMoney } | null;
			attributes: Array<{
				attribute: { slug: string; name: string };
				values: Array<{ name: string; slug: string }>;
			}>;
		}>;
		attributes: Array<{
			attribute: { slug: string; name: string };
			values: Array<{ name: string; slug: string }>;
		}>;
	} | null;
}

export const COLLECTIONS_QUERY = `
	query MCPAllCollections($channel: String!, $first: Int!) {
		collections(channel: $channel, first: $first) {
			edges {
				node {
					id
					name
					slug
					description
					products(first: 0) { totalCount }
				}
			}
		}
	}
`;

export interface CollectionsData {
	collections: {
		edges: Array<{
			node: {
				id: string;
				name: string;
				slug: string;
				description: string | null;
				products: { totalCount: number };
			};
		}>;
	};
}
