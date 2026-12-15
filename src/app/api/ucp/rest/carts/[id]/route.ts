/**
 * UCP REST — Get Cart (`GET /carts/{id}`) and Update Cart (`PUT /carts/{id}`),
 * both releases.
 *
 * The operation (settings + handler) lives in `@/lib/channels/ucp/operations`,
 * shared with the MCP binding; `withUcpOperation` adds the REST transport,
 * negotiation, authentication, idempotency and the guard chain.
 */
import { GET_CART, UPDATE_CART } from "@/lib/channels/ucp/operations";
import { withUcpOperation } from "@/lib/channels/ucp/route";

export const GET = withUcpOperation(GET_CART);
export const PUT = withUcpOperation(UPDATE_CART);
