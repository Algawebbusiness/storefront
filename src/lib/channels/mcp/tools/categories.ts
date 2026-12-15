import { registerAppTool } from "../apps/feature-flag";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { APP_RESOURCES } from "../apps/registry";
import { wrapAsData } from "../apps/sanitize";
import { getDefaultChannel } from "@/lib/commerce/saleor/client";
import { listCategoryProducts, listCategoryTree } from "@/lib/commerce/services/catalog";
import type { ProductCardPayload, ProductListPayload } from "@/mcp-apps/src/types";

export function registerCategoryTools(server: McpServer) {
	server.registerTool(
		"list_categories",
		{
			description: "List all product categories with product counts and hierarchy.",
			inputSchema: z.object({
				channel: z.string().default(getDefaultChannel()).describe("Sales channel slug"),
			}),
		},
		async ({ channel }) => {
			const result = await listCategoryTree({ first: 100, channel });

			if (!result.ok) {
				return { content: [{ type: "text" as const, text: `Error: ${result.error.message}` }] };
			}

			const data = result.value;

			const categories = data.categories.edges.map((e) => ({
				name: e.node.name,
				slug: e.node.slug,
				parentSlug: e.node.parent?.slug ?? null,
				productCount: e.node.products.totalCount,
			}));

			return {
				content: [{ type: "text" as const, text: JSON.stringify(categories, null, 2) }],
			};
		},
	);

	registerAppTool(
		server,
		"get_category_products",
		{
			title: "Get category products",
			description: "Get products in a specific category.",
			inputSchema: {
				categorySlug: z.string().describe("Category URL slug"),
				first: z.number().min(1).max(50).default(10).describe("Number of results"),
				channel: z.string().default(getDefaultChannel()).describe("Sales channel slug"),
			},
			_meta: {
				ui: { resourceUri: APP_RESOURCES.productList.uri },
			},
		},
		async ({ categorySlug, first, channel }) => {
			const result = await listCategoryProducts({ slug: categorySlug, channel, first });

			if (!result.ok) {
				return { content: [{ type: "text" as const, text: `Error: ${result.error.message}` }] };
			}

			const data = result.value;

			if (!data.category) {
				return { content: [{ type: "text" as const, text: "Category not found" }] };
			}

			const categoryName = data.category.name;
			const products: ProductCardPayload[] = data.category.products.edges.map((e) => {
				const min = e.node.pricing?.priceRange?.start?.gross?.amount ?? 0;
				const max = e.node.pricing?.priceRange?.stop?.gross?.amount ?? min;
				return {
					name: e.node.name,
					slug: e.node.slug,
					category: categoryName,
					inStock: e.node.isAvailable,
					price: {
						currency: e.node.pricing?.priceRange?.start?.gross?.currency ?? "",
						min,
						max: max === min ? null : max,
					},
					thumbnail: e.node.thumbnail?.url ?? null,
				};
			});

			const payload: ProductListPayload = {
				totalCount: data.category.products.totalCount,
				products,
			};

			return {
				content: [
					{
						type: "text" as const,
						text: wrapAsData(JSON.stringify(payload, null, 2), "product-list"),
					},
				],
			};
		},
	);
}
