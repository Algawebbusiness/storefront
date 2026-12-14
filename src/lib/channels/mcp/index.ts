import { McpServer, type ServerOptions } from "@modelcontextprotocol/server";
import { brandConfig } from "@/config/brand";
import packageJson from "../../../../package.json";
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
import type { McpShopContext } from "./caller";

/**
 * MCP servers for the Saleor storefront. Two endpoints, split by trust level
 * (code review SEC-04, `docs/specs/mcp-2026-07-28.md` §4.3):
 *
 * `/mcp` — public, no credentials read. Catalog tools only:
 * - search_products, list_categories, get_category_products
 * - get_product_detail, compare_products, get_collections, get_store_info
 * plus the product MCP Apps views.
 *
 * `/mcp/shop` — authenticated at the HTTP layer (OAuth bearer, signed request
 * or registry/legacy API key as bearer). Everything on `/mcp` plus:
 * - create_checkout, get_checkout (+ app-only get_checkout_full),
 *   cancel_checkout; app-only update_checkout and complete_checkout
 * - get_cart (+ app-only get_cart_full), app-only update_cart_line
 * - get_order (+ app-only get_order_full)
 * Every one of them runs through `runMcpTool` → `runGuarded` with the
 * Principal of the verified caller; ownership and the money path are the
 * same code as the UCP/ACP REST routes.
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
/**
 * Options for the authenticated server. Its lists are the same for every
 * caller too, but they are only ever served behind credentials: mark them
 * private so no shared cache keeps them, and do not ask for reuse.
 */
export function shopServerOptions(): ServerOptions {
	return {
		capabilities: CAPABILITIES,
		cacheHints: {
			"server/discover": { ttlMs: 0, cacheScope: "private" },
			"tools/list": { ttlMs: 0, cacheScope: "private" },
			"resources/list": { ttlMs: 0, cacheScope: "private" },
			"resources/templates/list": { ttlMs: 0, cacheScope: "private" },
			"resources/read": { ttlMs: 0, cacheScope: "private" },
		},
	};
}

/** MCP Apps views served on the public endpoint: the catalog ones. */
export const PUBLIC_VIEWS = ["productCard", "productList", "productDetail"] as const;

function registerCatalogTools(server: McpServer, opts: { cartAvailable: boolean }): void {
	registerSearchTools(server);
	registerCategoryTools(server);
	registerProductTools(server, opts);
	registerCollectionTools(server);
	registerStoreInfoTools(server);
}

/** The public catalog server behind `/mcp`. Never sees credentials. */
export function createPublicServer(): McpServer {
	const server = new McpServer(MCP_SERVER_INFO, publicServerOptions());
	registerCatalogTools(server, { cartAvailable: false });
	registerAllAppResources(server, PUBLIC_VIEWS);
	return server;
}

/**
 * The commerce server behind `/mcp/shop`, built per request around the
 * verified caller. Without a caller every commerce tool refuses (defense in
 * depth; the route never builds one without).
 */
export function createShopServer(ctx: McpShopContext): McpServer {
	const server = new McpServer(MCP_SERVER_INFO, shopServerOptions());
	registerCatalogTools(server, { cartAvailable: true });
	registerCheckoutTools(server, ctx);
	registerCartPreviewTools(server, ctx);
	registerCheckoutSummaryTools(server, ctx);
	registerOrderReceiptTools(server, ctx);
	registerAllAppResources(server);
	return server;
}
