/**
 * UCP REST — Get Product (`POST /catalog/product`), both releases.
 * Capability `dev.ucp.shopping.catalog.lookup`; read-only.
 */
import { getUcpProduct } from "@/lib/channels/ucp/catalog/operations";
import { CATALOG_LOOKUP } from "@/lib/channels/ucp/registry";
import { withUcpOperation } from "@/lib/channels/ucp/route";

export const POST = withUcpOperation(
	{ operation: "get_product", action: "catalog.product", scope: "catalog.read", root: CATALOG_LOOKUP },
	(ctx) => getUcpProduct({ version: ctx.version, capabilities: ctx.capabilities }, ctx.body),
);
