/**
 * UCP REST — Get order status
 *
 * GET /api/ucp/rest/orders/[id]
 *
 * Returns the order details in protocol format with UCP metadata wrapper.
 */

import { mapOrderToProtocol } from "@/lib/protocols/shared/order-mapper";
import { signedJsonResponse } from "@/lib/protocols/shared/response";
import { withUcpRoute } from "@/lib/protocols/shared/route-handler";
import { buildUcpMeta } from "@/lib/protocols/ucp/capabilities";
import { canonicalToLegacyProtocolOrder, getCustomerOrder } from "@/lib/commerce/services/orders";

interface OrderParams {
	id: string;
}

export const GET = withUcpRoute<OrderParams>(
	{
		action: "order.read",
		scope: "order.read",
		resourceId: (p) => p.id,
	},
	async (_request, auth, { id }) => {
		// SECURITY (IDOR/BOLA, CWE-639): orders carry customer PII (email,
		// addresses). Only the owning customer (OAuth-scoped) may read them.
		// Agent-only tokens have no customer identity → no ownership. A missing
		// and a not-owned order are the same 404, so existence isn't confirmed.
		const result = await getCustomerOrder(id, auth);

		if (!result.ok) {
			if (result.error.kind === "upstream") {
				return signedJsonResponse(
					{ error: { code: "server_error", message: result.error.message } },
					{ status: 500 },
				);
			}
			return signedJsonResponse(
				{ error: { code: "not_found", message: `Order ${id} not found` } },
				{ status: 404 },
			);
		}

		const ucpMeta = await buildUcpMeta(auth.profileUrl);

		return signedJsonResponse({
			ucp: ucpMeta,
			order: mapOrderToProtocol(canonicalToLegacyProtocolOrder(result.value)),
		});
	},
);
