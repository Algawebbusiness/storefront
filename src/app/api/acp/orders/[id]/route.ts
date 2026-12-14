/**
 * ACP — Get order status
 *
 * GET /api/acp/orders/[id]
 *
 * Returns the order details in protocol format (no meta wrapper). Runs the
 * `withAcpRoute` guard chain (scope `order.read`) and enforces object-level
 * ownership: only the owning OAuth customer may read an order (orders carry
 * PII), so a non-owner / agent-only token gets 404 (IDOR/BOLA, CWE-639).
 */

import { NextResponse } from "next/server";
import { withAcpRoute } from "@/lib/protocols/acp/route-handler";
import { canonicalToLegacyProtocolOrder, getCustomerOrder } from "@/lib/commerce/services/orders";
import { mapOrderToProtocol } from "@/lib/protocols/shared/order-mapper";

interface OrderParams {
	id: string;
}

export const GET = withAcpRoute<OrderParams>(
	{ action: "order.read", scope: "order.read", resourceId: (p) => p.id },
	async (_request, auth, { id }) => {
		const result = await getCustomerOrder(id, auth);

		if (!result.ok) {
			if (result.error.kind === "upstream") {
				return NextResponse.json(
					{ error: { code: "server_error", message: result.error.message } },
					{ status: 500 },
				);
			}
			// 404 (not 403) so we don't confirm the order exists to a non-owner.
			return NextResponse.json(
				{ error: { code: "not_found", message: `Order ${id} not found` } },
				{ status: 404 },
			);
		}

		return NextResponse.json({ order: mapOrderToProtocol(canonicalToLegacyProtocolOrder(result.value)) });
	},
);
