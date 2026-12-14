import { McpServer, type ServerOptions } from "@modelcontextprotocol/server";
import { brandConfig } from "@/config/brand";
import packageJson from "../../package.json";
import { registerAllAppResources } from "./apps";
import { registerSearchTools } from "./tools/search";
import { registerCategoryTools } from "./tools/categories";
import { registerProductTools } from "./tools/products";
import { registerCollectionTools } from "./tools/collections";
import { registerStoreInfoTools } from "./tools/store-info";
import { registerCheckoutTools } from "./tools/checkout";
import { registerCartPreviewTools } from "./tools/cart-preview";
import { registerCheckoutSummaryTools } from "./tools/checkout-summary";
import { registerOrderReceiptTools } from "./tools/order-receipt";
import type { McpRequestContext } from "./caller";

/**
 * MCP server for the Saleor storefront.
 *
 * Exposes 12 tools for AI agents: 7 public read-only tools for
 * browsing/searching, and 5 authenticated checkout tools for purchasing.
 *
 * Read-only tools (no auth):
 * - search_products — text search across products
 * - list_categories — category tree with product counts
 * - get_category_products — products in a specific category
 * - get_product_detail — full product details with variants
 * - compare_products — side-by-side product comparison
 * - get_collections — list all collections
 * - get_store_info — store name, contact, policies
 *
 * Commerce tools (cart/checkout/order) resolve the calling agent from the
 * `/mcp` transport credentials or the `api_key` argument (see `caller.ts`)
 * and enforce ownership, scope, limits and the shared completion core.
 *
 * Checkout tools:
 * - create_checkout — create checkout with line items
 * - get_checkout — get checkout state
 * - update_checkout — update email, addresses, shipping, promo
 * - complete_checkout — process payment and finalize order
 * - cancel_checkout — cancel a checkout session
 */

/**
 * Server identity. `name` stays the technical identifier hosts may key on;
 * `title` is the human-readable store name; `version` tracks the package.
 */
export const MCP_SERVER_INFO = {
	name: packageJson.name,
	title: brandConfig.siteName,
	version: packageJson.version,
} as const;

/**
 * Protocol revisions the `/mcp` routes serve (modern first). The SDK's
 * `createMcpHandler` decides this — 2026-07-28 via `server/discover`, the
 * 2025 revisions through its stateless legacy fallback — this constant only
 * documents it for tests and the monthly dependency watch. Note that the
 * SDK's `LATEST_PROTOCOL_VERSION` names the newest *legacy* handshake
 * revision, not the newest revision served.
 */
export const MCP_SERVED_REVISIONS = ["2026-07-28", "2025-11-25"] as const;

/** Lifetime of the cacheable list results on a public server (2026-07-28 `ttlMs`). */
const PUBLIC_LIST_TTL_MS = 300_000;
/** `ui://` views are build artefacts themed per deployment; they change only on deploy. */
const VIEW_TTL_MS = 3_600_000;

/**
 * Capabilities are declared explicitly: tools and resources, never
 * `listChanged` (the lists are fixed per deployment, and serverless hosts
 * cannot keep `subscriptions/listen` streams open), no `subscribe`, no
 * `logging`.
 */
const CAPABILITIES: ServerOptions["capabilities"] = {
	tools: { listChanged: false },
	resources: { listChanged: false },
};

/**
 * Options for a server whose lists are identical for every caller: results
 * may be cached by shared caches. Only applies to 2026-07-28 responses; the
 * 2025 era has no cache fields.
 */
export function publicServerOptions(): ServerOptions {
	return {
		capabilities: CAPABILITIES,
		cacheHints: {
			"server/discover": { ttlMs: PUBLIC_LIST_TTL_MS, cacheScope: "public" },
			"tools/list": { ttlMs: PUBLIC_LIST_TTL_MS, cacheScope: "public" },
			"resources/list": { ttlMs: PUBLIC_LIST_TTL_MS, cacheScope: "public" },
			"resources/templates/list": { ttlMs: PUBLIC_LIST_TTL_MS, cacheScope: "public" },
			"resources/read": { ttlMs: VIEW_TTL_MS, cacheScope: "public" },
		},
	};
}
export function createMcpServer(ctx: McpRequestContext = {}): McpServer {
	const server = new McpServer(MCP_SERVER_INFO, publicServerOptions());

	registerSearchTools(server);
	registerCategoryTools(server);
	registerProductTools(server);
	registerCollectionTools(server);
	registerStoreInfoTools(server);
	registerCheckoutTools(server, ctx);
	registerCartPreviewTools(server, ctx);
	registerCheckoutSummaryTools(server, ctx);
	registerOrderReceiptTools(server, ctx);

	// Phase F2: expose ui:// resources for MCP Apps-aware hosts. Tools
	// reference them via `_meta.ui.resourceUri` in F4+; hosts without
	// MCP Apps support simply ignore unknown resources.
	registerAllAppResources(server);

	return server;
}
