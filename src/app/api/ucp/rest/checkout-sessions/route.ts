/**
 * UCP REST — Create Checkout (`POST /checkout-sessions`), both releases.
 *
 * The operation (settings + handler) lives in `@/lib/channels/ucp/operations`,
 * shared with the MCP binding; `withUcpOperation` adds the REST transport,
 * negotiation, authentication, idempotency and the guard chain.
 */
import { CREATE_CHECKOUT } from "@/lib/channels/ucp/operations";
import { withUcpOperation } from "@/lib/channels/ucp/route";

export const POST = withUcpOperation(CREATE_CHECKOUT);
