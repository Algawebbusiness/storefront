import type { McpServer } from "@modelcontextprotocol/server";
import { buildStoreInfo } from "@/lib/channels/shared/store-info";
import { z } from "zod";

export function registerStoreInfoTools(server: McpServer) {
	server.registerTool(
		"get_store_info",
		{
			description: "Get store information: name, contact details, return policy, and links.",
			inputSchema: z.object({}),
		},
		async () => ({
			content: [{ type: "text" as const, text: JSON.stringify(buildStoreInfo(), null, 2) }],
		}),
	);
}
