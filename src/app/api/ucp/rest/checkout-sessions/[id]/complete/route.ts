/**
 * UCP REST — Complete Checkout (`POST /checkout-sessions/{id}/complete`), both
 * releases. `Idempotency-Key` is required; the reply is always signed.
 *
 * The operation (settings + handler) lives in `@/lib/channels/ucp/operations`,
 * shared with the MCP binding; `withUcpOperation` adds the REST transport,
 * negotiation, authentication, idempotency and the guard chain.
 */
import { COMPLETE_CHECKOUT } from "@/lib/channels/ucp/operations";
import { withUcpOperation } from "@/lib/channels/ucp/route";

export const POST = withUcpOperation(COMPLETE_CHECKOUT);
