/**
 * UCP REST — Lookup Catalog (`POST /catalog/lookup`, batch), both releases.
 * Capability `dev.ucp.shopping.catalog.lookup`; read-only.
 */
import { lookupUcpCatalog } from "@/lib/channels/ucp/catalog/operations";
import { CATALOG_LOOKUP } from "@/lib/channels/ucp/registry";
import { withUcpOperation } from "@/lib/channels/ucp/route";

export const POST = withUcpOperation(
	{ operation: "lookup_catalog", action: "catalog.lookup", scope: "catalog.read", root: CATALOG_LOOKUP },
	(ctx) => lookupUcpCatalog({ version: ctx.version, capabilities: ctx.capabilities }, ctx.body),
);
