import { Suspense } from "react";
import { cacheLife, cacheTag } from "next/cache";
import { ProductListByCollectionDocument, ProductOrderField, OrderDirection } from "@/gql/graphql";
import { executePublicGraphQL } from "@/lib/graphql";
import { ProductList } from "@/ui/components/product-list";

/**
 * Homepage building blocks. `DefaultHomePage` is the template's homepage body;
 * a site that replaces it (`HomePage` slot in src/site/slots.tsx) can still
 * compose `FeaturedProducts` into its own sections.
 */

/**
 * Cached function to fetch a collection's products (default: featured-products).
 * Returns [] on failure so the page always renders (never null).
 * Note: the empty array IS cached for the cacheLife duration —
 * on-demand revalidation via cacheTag is the intended recovery path.
 */
async function getCollectionProducts(channel: string, collection: string, first: number) {
	"use cache";
	cacheLife("minutes");
	cacheTag(`collection:${collection}`);

	const result = await executePublicGraphQL(ProductListByCollectionDocument, {
		variables: {
			slug: collection,
			channel,
			first,
			sortBy: { field: ProductOrderField.Collection, direction: OrderDirection.Asc },
		},
		revalidate: 300,
	});

	if (!result.ok) {
		console.warn(`[Homepage] Failed to fetch ${collection} products for ${channel}:`, result.error.message);
		return [];
	}

	return result.data.collection?.products?.edges.map(({ node }) => node) ?? [];
}

function ProductGridSkeleton({ count }: { count: number }) {
	return (
		<ul
			role="list"
			data-testid="ProductList"
			className="grid grid-cols-1 gap-8 sm:grid-cols-2 lg:grid-cols-3"
		>
			{Array.from({ length: count }).map((_, i) => (
				<li key={i} className="animate-pulse">
					<div className="aspect-square overflow-hidden bg-secondary" />
					<div className="mt-2 flex justify-between">
						<div>
							<div className="mt-1 h-4 w-32 rounded bg-secondary" />
							<div className="mt-1 h-4 w-20 rounded bg-secondary" />
						</div>
						<div className="mt-1 h-4 w-16 rounded bg-secondary" />
					</div>
				</li>
			))}
		</ul>
	);
}

async function CollectionProducts({
	channel,
	collection,
	first,
}: {
	channel: string;
	collection: string;
	first: number;
}) {
	const products = await getCollectionProducts(channel, collection, first);
	return <ProductList products={products} />;
}

/**
 * Product grid of a Saleor collection. The async grid streams inside its own
 * Suspense boundary, so the surrounding section renders immediately.
 */
export function FeaturedProducts({
	channel,
	collection = "featured-products",
	first = 12,
}: {
	channel: string;
	collection?: string;
	first?: number;
}) {
	return (
		<Suspense fallback={<ProductGridSkeleton count={first} />}>
			<CollectionProducts channel={channel} collection={collection} first={first} />
		</Suspense>
	);
}

/** The template's homepage body: the featured-products grid. */
export function DefaultHomePage({ channel }: { channel: string }) {
	return (
		<section className="mx-auto max-w-7xl p-8 pb-16">
			<h2 className="sr-only">Product list</h2>
			<FeaturedProducts channel={channel} />
		</section>
	);
}
