/**
 * Order receipt tools (Phase F7).
 *
 * Paired `get_order` + `get_order_full` bound to
 * `ui://saleor/order-receipt.html`. The model variant is the 7-field
 * allow-listed summary (`id, number, status, statusDisplay, currency,
 * total, isPaid`); the app variant carries lines, totals breakdown,
 * delivery method, buyer email, and addresses for the iframe.
 *
 * `/mcp/shop` only; same transport-identity contract as the F6
 * cart-preview pair.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { APP_RESOURCES } from "../apps/registry";
import { mapOrderToOrderReceipt, mapOrderToOrderReceiptFull } from "../apps/order-receipt-mapper";
import { registerToolPair, pairedAppToolName } from "../apps/paired-tools";
import { wrapAsData } from "../apps/sanitize";
import { saleorQuery } from "@/lib/commerce/saleor/client";
import { runMcpTool, tagStatus, type McpCaller, type McpShopContext } from "../caller";
import { callerOwnsOrder } from "@/lib/commerce/identity/order-binding";
import { ORDER_BY_ID_QUERY, type OrderByIdData } from "@/lib/commerce/saleor/order.queries";

const RESOURCE_URI = APP_RESOURCES.orderReceipt.uri;
const KIND = "order-receipt";

const orderNotFound = () => tagStatus({ content: [{ type: "text" as const, text: "Order not found" }] }, 404);

/**
 * Authenticate the caller and load an order it may read (SEC-04): the OAuth
 * customer who placed it, or the agent that completed it. Anyone else gets
 * the same "not found" as for a missing order.
 */
async function loadCallerOrder(caller: McpCaller, orderId: string) {
	const result = await saleorQuery<OrderByIdData>(ORDER_BY_ID_QUERY, { id: orderId });
	if (!result.ok) {
		return {
			ok: false as const,
			result: { content: [{ type: "text" as const, text: `Error: ${result.error}` }] },
		};
	}
	const order = result.data.order;
	if (!order || !(await callerOwnsOrder(order, caller)))
		return { ok: false as const, result: orderNotFound() };
	return { ok: true as const, order };
}

const inputSchema = {
	order_id: z.string().describe("Saleor order ID"),
};

export function registerOrderReceiptTools(server: McpServer, ctx: McpShopContext = {}) {
	registerToolPair(server, {
		resourceUri: RESOURCE_URI,
		model: {
			name: "get_order",
			config: {
				title: "Get order receipt",
				description:
					"Get a post-pay order receipt. Returns id, number, status, currency, total, isPaid. Use `get_order_full` (app-only) for line items, totals breakdown, and addresses.",
				inputSchema,
			},
			handler: async ({ order_id }: { order_id: string }) =>
				runMcpTool(
					ctx,
					{ action: "get_order", scope: "order.read", resourceId: order_id },
					async ({ caller }) => {
						const loaded = await loadCallerOrder(caller, order_id);
						if (!loaded.ok) return loaded.result;

						const payload = mapOrderToOrderReceipt(loaded.order);
						return {
							content: [
								{
									type: "text" as const,
									text: wrapAsData(JSON.stringify(payload, null, 2), KIND),
								},
							],
						};
					},
				),
		},
		app: {
			name: pairedAppToolName("get_order"),
			config: {
				title: "Get order receipt (full, app-only)",
				description:
					"App-only paired sibling of `get_order`. Same shape + lines, totals breakdown, delivery method, buyer email, shipping/billing addresses. Iframe calls through `bridge.fetchAppData('get_order', {...})`.",
				inputSchema,
			},
			handler: async ({ order_id }: { order_id: string }) =>
				runMcpTool(
					ctx,
					{ action: "get_order_full", scope: "order.read", resourceId: order_id },
					async ({ caller }) => {
						const loaded = await loadCallerOrder(caller, order_id);
						if (!loaded.ok) return loaded.result;

						const payload = mapOrderToOrderReceiptFull(loaded.order);
						return {
							content: [
								{
									type: "text" as const,
									text: wrapAsData(JSON.stringify(payload, null, 2), KIND),
								},
							],
						};
					},
				),
		},
	});
}
