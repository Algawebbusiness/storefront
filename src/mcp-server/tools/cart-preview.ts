/**
 * Cart preview tools (Phase F6) — first usage of `registerToolPair`.
 *
 * Three tools all bound to `ui://saleor/cart-preview.html`:
 *
 *   - `get_cart`           (paired model, default visibility)
 *     returns `CartPreviewPayload` — no PII; gates the model's reasoning
 *     about cart state with boolean flags only (`hasEmail`, ...).
 *
 *   - `get_cart_full`      (paired app, `visibility: ["app"]`)
 *     returns `CartPreviewFullPayload` — adds `buyer` + addresses. Hidden
 *     from `tools/list`, callable only from the iframe via
 *     `bridge.fetchAppData("get_cart", {...})` (the bridge auto-appends
 *     `_full` per `pairedAppToolName` convention).
 *
 *   - `update_cart_line`   (standalone app-only, `visibility: ["app"]`)
 *     `quantity > 0` → `checkoutLinesUpdate`; `quantity === 0` →
 *     `checkoutLinesDelete`. Returns the refreshed `CartPreviewPayload`
 *     so the iframe re-renders against authoritative totals.
 *
 * Auth: registered only on `/mcp/shop`; the caller is the Principal the
 * route verified from the transport credentials (`../caller.ts`) — the
 * iframe never holds a credential (threat-model §3). Every call runs through
 * `runMcpTool` → `runGuarded`, and every checkout ID through the shared
 * ownership guard (`loadOwnedCheckout`, SEC-04): another agent's cart is
 * "not found".
 */

import { registerAppTool } from "../apps/feature-flag";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { APP_RESOURCES } from "../apps/registry";
import { mapCheckoutToCartPreview, mapCheckoutToCartPreviewFull } from "../apps/cart-preview-mapper";
import { registerToolPair, pairedAppToolName } from "../apps/paired-tools";
import { wrapAsData } from "../apps/sanitize";
import { saleorQuery, getDefaultChannel } from "@/lib/commerce/saleor/client";
import { mcpError, runMcpTool, tagStatus, type McpCaller, type McpShopContext } from "../caller";
import { loadOwnedCheckout, type LoadOwnedCheckoutOptions } from "@/lib/protocols/shared/checkout-access";
import {
	CHECKOUT_LINES_UPDATE_MUTATION,
	CHECKOUT_LINES_DELETE_MUTATION,
	type CheckoutLinesUpdateData,
	type CheckoutLinesDeleteData,
	type SaleorCheckout,
} from "@/lib/commerce/saleor/checkout.queries";

const RESOURCE_URI = APP_RESOURCES.cartPreview.uri;
const KIND = "cart-preview";

function notFoundResponse() {
	return tagStatus({ content: [{ type: "text" as const, text: "Cart not found" }] }, 404);
}

/** Load a cart the (already guarded) caller owns (SEC-04). */
async function loadCallerCart(caller: McpCaller, checkoutId: string, options: LoadOwnedCheckoutOptions = {}) {
	const owned = await loadOwnedCheckout(checkoutId, caller, "Cart not found", options);
	if (!owned.ok) {
		return {
			ok: false as const,
			result: owned.status === 404 ? notFoundResponse() : mcpError(owned.code, owned.message),
		};
	}
	return { ok: true as const, checkout: owned.checkout satisfies SaleorCheckout };
}

/** Shared zod fields — keeps the get_cart pair in lockstep. */
const getCartInput = {
	checkout_id: z.string().describe("Saleor checkout ID (cart ID)"),
	channel: z.string().default(getDefaultChannel()).describe("Sales channel slug"),
};

export function registerCartPreviewTools(server: McpServer, ctx: McpShopContext = {}) {
	// ───────────────────────────────────────────────────────────────
	// get_cart  +  get_cart_full   (paired)
	// ───────────────────────────────────────────────────────────────
	registerToolPair(server, {
		resourceUri: RESOURCE_URI,
		model: {
			name: "get_cart",
			config: {
				title: "Get cart preview",
				description:
					"Get a preview of the cart for visual rendering. Returns lines, totals, and boolean status flags — no buyer email or address. Use `get_cart_full` (app-only) for the address-bearing payload.",
				inputSchema: getCartInput,
			},
			handler: async ({ checkout_id, channel: _channel }: { checkout_id: string; channel?: string }) =>
				runMcpTool(
					ctx,
					{ action: "get_cart", scope: "cart.create", resourceId: checkout_id },
					async ({ caller }) => {
						const loaded = await loadCallerCart(caller, checkout_id);
						if (!loaded.ok) return loaded.result;

						const payload = mapCheckoutToCartPreview(loaded.checkout);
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
			name: pairedAppToolName("get_cart"),
			config: {
				title: "Get cart preview (full, app-only)",
				description:
					"App-only paired sibling of `get_cart`. Returns the same shape plus buyer email/phone and shipping/billing addresses. Iframe calls this through `bridge.fetchAppData('get_cart', {...})`.",
				inputSchema: getCartInput,
			},
			handler: async ({ checkout_id, channel: _channel }: { checkout_id: string; channel?: string }) =>
				runMcpTool(
					ctx,
					{ action: "get_cart_full", scope: "cart.create", resourceId: checkout_id },
					async ({ caller }) => {
						const loaded = await loadCallerCart(caller, checkout_id);
						if (!loaded.ok) return loaded.result;

						const payload = mapCheckoutToCartPreviewFull(loaded.checkout);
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

	// ───────────────────────────────────────────────────────────────
	// update_cart_line   (standalone app-only)
	// ───────────────────────────────────────────────────────────────
	registerAppTool(
		server,
		"update_cart_line",
		{
			title: "Update cart line (app-only)",
			description:
				"Iframe-only tool: change the quantity of a single cart line. quantity=0 removes the line. Returns the refreshed cart preview payload (no PII). Not surfaced to the model — it's a UI affordance, not a reasoning step.",
			inputSchema: {
				checkout_id: z.string().describe("Saleor checkout ID"),
				line_id: z.string().describe("Cart line ID to update"),
				quantity: z
					.number()
					.int()
					.min(0)
					.describe("New quantity. Zero removes the line via checkoutLinesDelete."),
			},
			_meta: {
				ui: { resourceUri: RESOURCE_URI, visibility: ["app"] as const },
			},
		},
		async ({ checkout_id, line_id, quantity }) =>
			runMcpTool(
				ctx,
				{ action: "update_cart_line", scope: "cart.update", resourceId: checkout_id },
				async ({ caller }) => {
					const loaded = await loadCallerCart(caller, checkout_id, { forMutation: true });
					if (!loaded.ok) return loaded.result;

					if (quantity === 0) {
						const r = await saleorQuery<CheckoutLinesDeleteData>(CHECKOUT_LINES_DELETE_MUTATION, {
							id: checkout_id,
							linesIds: [line_id],
						});
						if (!r.ok) {
							return { content: [{ type: "text" as const, text: `Error: ${r.error}` }] };
						}
						const updated = r.data.checkoutLinesDelete.checkout;
						if (!updated) return notFoundResponse();
						const payload = mapCheckoutToCartPreview(updated);
						return {
							content: [
								{
									type: "text" as const,
									text: wrapAsData(JSON.stringify(payload, null, 2), KIND),
								},
							],
						};
					}

					const r = await saleorQuery<CheckoutLinesUpdateData>(CHECKOUT_LINES_UPDATE_MUTATION, {
						id: checkout_id,
						lines: [{ lineId: line_id, quantity }],
					});
					if (!r.ok) {
						return { content: [{ type: "text" as const, text: `Error: ${r.error}` }] };
					}
					const updated = r.data.checkoutLinesUpdate.checkout;
					if (!updated) return notFoundResponse();
					const payload = mapCheckoutToCartPreview(updated);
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
	);
}
