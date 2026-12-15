/**
 * UCP REST — Search Catalog (`POST /catalog/search`), both releases.
 *
 * The operation (settings + handler) lives in `@/lib/channels/ucp/operations`,
 * shared with the MCP binding; `withUcpOperation` adds the REST transport,
 * negotiation, authentication, idempotency and the guard chain.
 */
import { SEARCH_CATALOG } from "@/lib/channels/ucp/operations";
import { withUcpOperation } from "@/lib/channels/ucp/route";

export const POST = withUcpOperation(SEARCH_CATALOG);
