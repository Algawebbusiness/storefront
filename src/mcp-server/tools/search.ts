import { registerAppTool } from "../apps/feature-flag";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { APP_RESOURCES } from "../apps/registry";
import { wrapAsData } from "../apps/sanitize";
import { getDefaultChannel } from "@/lib/commerce/saleor/client";
import { searchProductCards } from "@/lib/commerce/services/catalog";
import type { ProductCardPayload, ProductListPayload } from "@/mcp-apps/src/types";

export function registerSearchTools(server: McpServer) {
	registerAppTool(
		server,
		"search_products",
		{
			title: "Search products",
			description:
				"Search for products by text query. Returns product names, prices, availability, and URLs.",
			inputSchema: {
				query: z.string().describe("Search query text"),
				first: z.number().min(1).max(50).default(10).describe("Number of results (default 10, max 50)"),
				channel: z.string().default(getDefaultChannel()).describe("Sales channel slug"),
			},
			_meta: {
				ui: { resourceUri: APP_RESOURCES.productList.uri },
			},
		},
		async ({ query, first, channel }) => {
			const result = await searchProductCards({ search: query, first, channel });

			if (!result.ok) {
				return { content: [{ type: "text" as const, text: `Error: ${result.error.message}` }] };
			}

			const data = result.value;

			const products: ProductCardPayload[] = data.products.edges.map((e) => {
				const min = e.node.pricing?.priceRange?.start?.gross?.amount ?? 0;
				const max = e.node.pricing?.priceRange?.stop?.gross?.amount ?? min;
				return {
					name: e.node.name,
					slug: e.node.slug,
					category: e.node.category?.name ?? null,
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
				totalCount: data.products.totalCount,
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
