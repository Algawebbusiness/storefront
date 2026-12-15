/**
 * UCP REST — Get Checkout (`GET /checkout-sessions/{id}`) and Update Checkout
 * (`PUT /checkout-sessions/{id}`), both releases.
 *
 * The operation (settings + handler) lives in `@/lib/channels/ucp/operations`,
 * shared with the MCP binding; `withUcpOperation` adds the REST transport,
 * negotiation, authentication, idempotency and the guard chain.
 */
import { GET_CHECKOUT, UPDATE_CHECKOUT } from "@/lib/channels/ucp/operations";
import { withUcpOperation } from "@/lib/channels/ucp/route";

export const GET = withUcpOperation(GET_CHECKOUT);
export const PUT = withUcpOperation(UPDATE_CHECKOUT);
