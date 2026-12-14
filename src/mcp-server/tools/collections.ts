import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getDefaultChannel } from "@/lib/commerce/saleor/client";
import { listCollections } from "@/lib/commerce/services/catalog";

export function registerCollectionTools(server: McpServer) {
	server.registerTool(
		"get_collections",
		{
			description: "Get product collections (seasonal offers, sales, featured).",
			inputSchema: z.object({
				channel: z.string().default(getDefaultChannel()).describe("Sales channel slug"),
			}),
		},
		async ({ channel }) => {
			const result = await listCollections({ channel, first: 100 });

			if (!result.ok) {
				return { content: [{ type: "text" as const, text: `Error: ${result.error.message}` }] };
			}

			const data = result.value;

			const collections = data.collections.edges.map((e) => ({
				name: e.node.name,
				slug: e.node.slug,
				description: e.node.description,
				productCount: e.node.products.totalCount,
			}));

			return {
				content: [{ type: "text" as const, text: JSON.stringify(collections, null, 2) }],
			};
		},
	);
}
