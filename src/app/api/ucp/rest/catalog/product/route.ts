/**
 * UCP REST — Get Product (`POST /catalog/product`), both releases.
 *
 * The operation (settings + handler) lives in `@/lib/channels/ucp/operations`,
 * shared with the MCP binding; `withUcpOperation` adds the REST transport,
 * negotiation, authentication, idempotency and the guard chain.
 */
import { GET_PRODUCT } from "@/lib/channels/ucp/operations";
import { withUcpOperation } from "@/lib/channels/ucp/route";

export const POST = withUcpOperation(GET_PRODUCT);
