import { brandConfig } from "@/config/brand";
import { getBaseUrl } from "@/lib/seo";
import { isWebMcpEnabled } from "@/lib/channels/webmcp/config";
import { siteAllows } from "@/lib/site/features";

const DEFAULT_CHANNEL = process.env.NEXT_PUBLIC_DEFAULT_CHANNEL || "default-channel";

export async function GET() {
	// Site layer: features.llmsTxt = false in src/site/config.ts switches the manifest off.
	if (!siteAllows("llmsTxt")) return new Response("Not Found", { status: 404 });
	const baseUrl = getBaseUrl();
	const channel = DEFAULT_CHANNEL;

	const content = `# ${brandConfig.siteName}

> ${brandConfig.tagline}

## Products

Product catalog is available at these URLs:
- [All products](${baseUrl}/${channel}/products): Complete product catalog
- [Categories](${baseUrl}/${channel}/categories): Products organized by category

## Structured Data

Every product page contains complete JSON-LD markup (schema.org/Product)
with prices, availability, variants, and images.

Category and collection pages contain CollectionPage + ItemList JSON-LD.

## For AI Agents

${
	siteAllows("productFeed")
		? `- [Product feed (JSON)](${baseUrl}/api/products/feed.json): Machine-readable feed of all products with prices, variants, and availability\n`
		: ""
}${
		siteAllows("mcp")
			? `- [MCP Server](${baseUrl}/mcp): Model Context Protocol server for structured access to product data`
			: ""
	}${
		isWebMcpEnabled()
			? "\n- WebMCP: shop pages register page tools on document.modelContext (product search and details, categories, store info, and the visitor's own cart; checkout stays with the visitor)"
			: ""
	}

## Store Information

- Name: ${brandConfig.organizationName}${brandConfig.contactEmail ? `\n- Email: ${brandConfig.contactEmail}` : ""}${brandConfig.contactPhone ? `\n- Phone: ${brandConfig.contactPhone}` : ""}
- Returns: 14 days without reason

## Pages

- [Homepage](${baseUrl}/${channel})
`;

	return new Response(content, {
		headers: {
			"Content-Type": "text/markdown; charset=utf-8",
			"Cache-Control": "public, max-age=86400",
		},
	});
}
