/**
 * UCP REST — Search Catalog (`POST /catalog/search`), both releases.
 * Capability `dev.ucp.shopping.catalog.search`; read-only.
 */
import { searchUcpCatalog } from "@/lib/channels/ucp/catalog/operations";
import { CATALOG_SEARCH } from "@/lib/channels/ucp/registry";
import { withUcpOperation } from "@/lib/channels/ucp/route";

export const POST = withUcpOperation(
	{ operation: "search_catalog", action: "catalog.search", scope: "catalog.read", root: CATALOG_SEARCH },
	(ctx) => searchUcpCatalog({ version: ctx.version, capabilities: ctx.capabilities }, ctx.body),
);
