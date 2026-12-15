/**
 * UCP REST — Cancel Cart (`POST /carts/{id}/cancel`), both releases.
 * `Idempotency-Key` is required.
 *
 * The operation (settings + handler) lives in `@/lib/channels/ucp/operations`,
 * shared with the MCP binding; `withUcpOperation` adds the REST transport,
 * negotiation, authentication, idempotency and the guard chain.
 */
import { CANCEL_CART } from "@/lib/channels/ucp/operations";
import { withUcpOperation } from "@/lib/channels/ucp/route";

export const POST = withUcpOperation(CANCEL_CART);
