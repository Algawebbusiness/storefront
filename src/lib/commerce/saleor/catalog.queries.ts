/**
 * Saleor GraphQL queries for the UCP catalog REST endpoints (Phase A5).
 *
 * Uses the saleorQuery raw-string pattern (no codegen) to keep the protocol
 * layer independent from the main storefront's typed query layer.
 */

/** Common product fragment used by search and detail queries */
export const CATALOG_PRODUCT_FRAGMENT = `
  fragment CatalogProduct on Product {
    id
    name
    slug
    description
    isAvailable
    isAvailableForPurchase
    category {
      id
      name
      slug
    }
    pricing {
      priceRange {
        start {
          gross {
            amount
            currency
          }
        }
        stop {
          gross {
            amount
            currency
          }
        }
      }
    }
    media {
      url
      alt
      type
    }
    defaultVariant {
      id
      sku
    }
    variants {
      id
      name
      sku
      quantityAvailable
      pricing {
        price {
          gross {
            amount
            currency
          }
        }
      }
      attributes {
        attribute {
          slug
          name
        }
        values {
          name
          slug
        }
      }
      preorder {
        endDate
      }
    }
    attributes {
      attribute {
        slug
        name
      }
      values {
        name
        slug
      }
    }
  }
`;

/** Search products with optional filters and cursor pagination */
export const CATALOG_SEARCH_QUERY = `
  ${CATALOG_PRODUCT_FRAGMENT}
  query ProtocolCatalogSearch(
    $channel: String!
    $first: Int!
    $after: String
    $filter: ProductFilterInput
  ) {
    products(channel: $channel, first: $first, after: $after, filter: $filter) {
      totalCount
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
          ...CatalogProduct
        }
      }
    }
  }
`;

/**
 * Batch lookup by product id, variant id and handle (slug). Each part runs
 * only when it has identifiers: an empty `ids` filter would match every
 * product.
 */
export const CATALOG_LOOKUP_QUERY = `
  ${CATALOG_PRODUCT_FRAGMENT}
  query ProtocolCatalogLookup(
    $channel: String!
    $first: Int!
    $productIds: [ID!]
    $variantIds: [ID!]
    $slugs: [String!]
    $withProducts: Boolean!
    $withVariants: Boolean!
    $withSlugs: Boolean!
  ) {
    byId: products(channel: $channel, first: $first, filter: { ids: $productIds })
      @include(if: $withProducts) {
      edges {
        node {
          ...CatalogProduct
        }
      }
    }
    bySlug: products(channel: $channel, first: $first, filter: { slugs: $slugs })
      @include(if: $withSlugs) {
      edges {
        node {
          ...CatalogProduct
        }
      }
    }
    variants: productVariants(channel: $channel, first: $first, ids: $variantIds)
      @include(if: $withVariants) {
      edges {
        node {
          id
          product {
            ...CatalogProduct
          }
        }
      }
    }
  }
`;

/** Category ids for slugs (search `filters.categories`). */
export const CATALOG_CATEGORY_IDS_QUERY = `
  query ProtocolCatalogCategoryIds($slugs: [String!], $first: Int!) {
    categories(first: $first, filter: { slugs: $slugs }) {
      edges {
        node {
          id
        }
      }
    }
  }
`;

/** The channel's currency, read from any listed product's price (public). */
export const CATALOG_CHANNEL_CURRENCY_QUERY = `
  query ProtocolCatalogCurrency($channel: String!) {
    products(channel: $channel, first: 1) {
      edges {
        node {
          pricing {
            priceRange {
              start {
                gross {
                  currency
                }
              }
            }
          }
        }
      }
    }
  }
`;

// -------------------------------------------------------------------
// Saleor response types (consumed by saleorQuery generic + catalog-mapper)
// -------------------------------------------------------------------

export interface SaleorMoney {
	amount: number;
	currency: string;
}

export interface SaleorMedia {
	url: string;
	alt: string | null;
	type: string;
}

export interface SaleorAttribute {
	attribute: { slug: string; name: string };
	values: Array<{ name: string; slug: string }>;
}

export interface SaleorCatalogVariant {
	id: string;
	name: string;
	sku: string | null;
	quantityAvailable: number | null;
	pricing: { price: { gross: SaleorMoney } } | null;
	attributes: SaleorAttribute[];
	preorder: { endDate: string | null } | null;
}

export interface SaleorCatalogProduct {
	id: string;
	name: string;
	slug: string;
	description: string | null;
	isAvailable: boolean;
	isAvailableForPurchase: boolean;
	category: { id: string; name: string; slug: string } | null;
	pricing: {
		priceRange: {
			start: { gross: SaleorMoney };
			stop: { gross: SaleorMoney };
		};
	} | null;
	media: SaleorMedia[];
	defaultVariant: { id: string; sku: string | null } | null;
	variants: SaleorCatalogVariant[];
	attributes: SaleorAttribute[];
}

export interface CatalogSearchData {
	products: {
		totalCount: number;
		pageInfo: {
			hasNextPage: boolean;
			endCursor: string | null;
		};
		edges: Array<{ node: SaleorCatalogProduct }>;
	};
}

type Edges<T> = { edges: Array<{ node: T }> };

export interface CatalogLookupData {
	byId?: Edges<SaleorCatalogProduct>;
	bySlug?: Edges<SaleorCatalogProduct>;
	variants?: Edges<{ id: string; product: SaleorCatalogProduct }>;
}

export interface CatalogCategoryIdsData {
	categories: Edges<{ id: string }>;
}

export interface CatalogChannelCurrencyData {
	products: Edges<{ pricing: { priceRange: { start: { gross: { currency: string } } } } | null }>;
}

export interface SaleorCategoryNode {
	id: string;
	name: string;
	slug: string;
	description: string | null;
	children: { edges: Array<{ node: { id: string; name: string; slug: string } }> };
	products: { totalCount: number };
}
