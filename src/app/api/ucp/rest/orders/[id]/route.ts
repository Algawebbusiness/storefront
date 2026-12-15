/**
 * UCP REST — Get Order (`GET /orders/{id}`), both releases. Gated by identity
 * linking: the buyer's `dev.ucp.shopping.order:read`, or the platform that
 * completed the checkout.
 *
 * The operation (settings + handler) lives in `@/lib/channels/ucp/operations`,
 * shared with the MCP binding; `withUcpOperation` adds the REST transport,
 * negotiation, authentication, idempotency and the guard chain.
 */
import { GET_ORDER } from "@/lib/channels/ucp/operations";
import { withUcpOperation } from "@/lib/channels/ucp/route";

export const GET = withUcpOperation(GET_ORDER);
