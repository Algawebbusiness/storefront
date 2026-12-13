import type { McpServer } from "@modelcontextprotocol/server";
import { brandConfig } from "@/config/brand";
import { getBaseUrl } from "@/lib/seo";
import { z } from "zod";

export function registerStoreInfoTools(server: McpServer) {
	server.registerTool(
		"get_store_info",
		{
			description: "Get store information: name, contact details, return policy, and links.",
			inputSchema: z.object({}),
		},
		async () => {
			const baseUrl = getBaseUrl();

			const info = {
				name: brandConfig.siteName,
				organization: brandConfig.organizationName,
				tagline: brandConfig.tagline,
				url: baseUrl,
				contact: {
					email: brandConfig.contactEmail,
					phone: brandConfig.contactPhone,
				},
				social: {
					twitter: brandConfig.social.twitter ? `https://twitter.com/${brandConfig.social.twitter}` : null,
					instagram: brandConfig.social.instagram
						? `https://instagram.com/${brandConfig.social.instagram}`
						: null,
					facebook: brandConfig.social.facebook,
				},
				policies: {
					returns: "14 days without reason",
				},
			};

			return {
				content: [{ type: "text" as const, text: JSON.stringify(info, null, 2) }],
			};
		},
	);
}
