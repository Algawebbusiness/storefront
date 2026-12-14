/**
 * MCP checkout tools for AI agent purchasing via the UCP protocol.
 *
 * Registered only on the authenticated `/mcp/shop` endpoint (SEC-04). The
 * caller is the Principal the route verified (`../caller.ts`); every tool
 * runs through `runMcpTool` → `runGuarded`, and every checkout ID goes
 * through the same ownership guard and completion core as the UCP/ACP REST
 * routes. No tool takes credentials as an argument.
 */

import { registerAppTool } from "../apps/feature-flag";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { APP_RESOURCES } from "../apps/registry";
import { mapCheckoutToCartPreview } from "../apps/cart-preview-mapper";
import { mapCheckoutToCheckoutSummary } from "../apps/checkout-summary-mapper";
import { mapOrderToOrderReceipt } from "../apps/order-receipt-mapper";
import { wrapAsData } from "../apps/sanitize";
import { saleorQuery, getDefaultChannel } from "@/lib/commerce/saleor/client";
import {
	CHECKOUT_CREATE_MUTATION,
	CHECKOUT_BY_ID_QUERY,
	CHECKOUT_EMAIL_UPDATE_MUTATION,
	CHECKOUT_SHIPPING_ADDRESS_UPDATE_MUTATION,
	CHECKOUT_BILLING_ADDRESS_UPDATE_MUTATION,
	CHECKOUT_DELIVERY_METHOD_UPDATE_MUTATION,
	CHECKOUT_ADD_PROMO_CODE_MUTATION,
	UPDATE_METADATA_MUTATION,
	type CheckoutCreateData,
	type CheckoutByIdData,
	type CheckoutEmailUpdateData,
	type CheckoutShippingAddressUpdateData,
	type CheckoutBillingAddressUpdateData,
	type CheckoutDeliveryMethodUpdateData,
	type CheckoutAddPromoCodeData,
	type UpdateMetadataData,
} from "@/lib/commerce/saleor/checkout.queries";
import { loadOwnedCheckout } from "@/lib/protocols/shared/checkout-access";
import { completeCheckoutForAgent } from "@/lib/protocols/shared/checkout-completion";
import { ORDER_BY_ID_QUERY, type OrderByIdData } from "@/lib/commerce/saleor/order.queries";
import { ownershipBindingMetadata } from "@/lib/commerce/identity/ownership";
import { buildApprovalUrl } from "@/lib/commerce/identity/approvals";
import { withIdempotencyKey } from "@/lib/commerce/identity/idempotency";
import { mcpError, runMcpTool, type McpShopContext, type McpToolResult } from "../caller";

/** Zod schema for an address input */
const addressSchema = z.object({
	firstName: z.string().optional(),
	lastName: z.string().optional(),
	companyName: z.string().optional(),
	streetAddress1: z.string(),
	streetAddress2: z.string().optional(),
	city: z.string(),
	cityArea: z.string().optional(),
	postalCode: z.string(),
	country: z.string().describe("ISO 3166-1 alpha-2 country code (e.g. CZ, US)"),
	countryArea: z.string().optional(),
	phone: z.string().optional(),
});

export function registerCheckoutTools(server: McpServer, ctx: McpShopContext = {}) {
	// ---------------------------------------------------------------
	// create_checkout — wired to ui://saleor/cart-preview.html (F6).
	//
	// Response is now `CartPreviewPayload` (model-visible only — no PII,
	// per threat-model §2), wrapped by `wrapAsData(..., "cart-preview")`
	// for indirect-prompt-injection defense. Agents that need the full
	// protocol shape (`ProtocolCheckout` with addresses) should call the
	// paired `get_cart_full` from `cart-preview.ts` via the iframe, or
	// fall back to the UCP REST `/api/ucp/rest/checkout-sessions` route
	// which still returns the full payload.
	//
	// Identity comes from the /mcp/shop transport credentials only; MCP Apps
	// hosts re-send them for iframe-relayed calls.
	// ---------------------------------------------------------------
	registerAppTool(
		server,
		"create_checkout",
		{
			title: "Create checkout",
			description:
				"Create a new checkout session with line items. Returns a cart-preview payload (lines, totals, status flags) — addresses/buyer surfaced only via the paired `get_cart_full` (app-only).",
			inputSchema: {
				line_items: z
					.array(
						z.object({
							variant_id: z.string().describe("Saleor product variant ID"),
							quantity: z.number().int().positive(),
						}),
					)
					.min(1)
					.describe("Items to add to the checkout"),
				email: z.string().email().optional().describe("Customer email"),
				channel: z.string().default(getDefaultChannel()).describe("Sales channel slug"),
			},
			_meta: {
				ui: { resourceUri: APP_RESOURCES.cartPreview.uri },
			},
		},
		async ({ line_items, email, channel }) =>
			runMcpTool(ctx, { action: "create_checkout", scope: "checkout.create" }, async ({ caller, note }) => {
				// Create checkout with lines
				const createResult = await saleorQuery<CheckoutCreateData>(CHECKOUT_CREATE_MUTATION, {
					input: {
						channel,
						lines: line_items.map((li) => ({
							variantId: li.variant_id,
							quantity: li.quantity,
						})),
						...(email && { email }),
					},
				});

				if (!createResult.ok) {
					return { content: [{ type: "text" as const, text: `Error: ${createResult.error}` }] };
				}

				const { checkout, errors } = createResult.data.checkoutCreate;

				if (errors.length > 0) {
					return {
						content: [
							{
								type: "text" as const,
								text: JSON.stringify({ errors: errors.map((e) => e.message) }, null, 2),
							},
						],
					};
				}

				if (!checkout) {
					return { content: [{ type: "text" as const, text: "Error: No checkout returned" }] };
				}

				// Bind the checkout to the caller (SEC-04) — without the binding no one,
				// including the caller, could use it through the ownership guard.
				const bind = await saleorQuery<UpdateMetadataData>(UPDATE_METADATA_MUTATION, {
					id: checkout.id,
					input: ownershipBindingMetadata(caller),
				});
				if (!bind.ok || bind.data.updateMetadata.errors.length > 0) {
					note({
						resourceId: checkout.id,
						statusCode: 500,
					});
					return mcpError("server_error", "Checkout created but could not be bound to the agent; retry");
				}
				note({
					resourceId: checkout.id,
					statusCode: 201,
				});

				const payload = mapCheckoutToCartPreview(checkout);
				return {
					content: [
						{
							type: "text" as const,
							text: wrapAsData(JSON.stringify(payload, null, 2), "cart-preview"),
						},
					],
				};
			}),
	);

	// ---------------------------------------------------------------
	// update_checkout — app-only mutator, wired to checkout-summary view (F7).
	//
	// Visibility `["app"]` — not in `tools/list`, callable only from the
	// iframe (`bridge.callTool("update_checkout", {...})`) or from a host
	// LLM that already knows it exists. Response is the model-visible
	// `CheckoutSummaryPayload`; the iframe re-fetches the full payload
	// (with addresses) via `bridge.fetchAppData("get_checkout", ...)`.
	// ---------------------------------------------------------------
	registerAppTool(
		server,
		"update_checkout",
		{
			title: "Update checkout (app-only)",
			description:
				"Update a checkout session (email, addresses, shipping method, promo code). Returns the refreshed checkout-summary payload (no PII).",
			inputSchema: {
				checkout_id: z.string().describe("Saleor checkout ID"),
				email: z.string().email().optional().describe("Update customer email"),
				shipping_address: addressSchema.optional().describe("Update shipping address"),
				billing_address: addressSchema.optional().describe("Update billing address"),
				delivery_method_id: z.string().optional().describe("Shipping/delivery method ID"),
				promo_code: z.string().optional().describe("Promo/voucher code to apply"),
			},
			_meta: {
				ui: { resourceUri: APP_RESOURCES.checkoutSummary.uri, visibility: ["app"] as const },
			},
		},
		async ({ checkout_id, email, shipping_address, billing_address, delivery_method_id, promo_code }) =>
			runMcpTool(
				ctx,
				{ action: "update_checkout", scope: "checkout.create", resourceId: checkout_id },
				async ({ caller, note }) => {
					const owned = await loadOwnedCheckout(checkout_id, caller, "Checkout not found", {
						forMutation: true,
					});
					if (!owned.ok) {
						note({
							resourceId: checkout_id,
							statusCode: owned.status,
						});
						return mcpError(owned.code, owned.message);
					}

					// Apply each update sequentially (order matters: address before delivery method)
					const allErrors: string[] = [];

					if (email) {
						const r = await saleorQuery<CheckoutEmailUpdateData>(CHECKOUT_EMAIL_UPDATE_MUTATION, {
							id: checkout_id,
							email,
						});
						if (!r.ok) {
							allErrors.push(`Email update failed: ${r.error}`);
						} else if (r.data.checkoutEmailUpdate.errors.length > 0) {
							allErrors.push(...r.data.checkoutEmailUpdate.errors.map((e) => `Email: ${e.message}`));
						}
					}

					if (shipping_address) {
						const r = await saleorQuery<CheckoutShippingAddressUpdateData>(
							CHECKOUT_SHIPPING_ADDRESS_UPDATE_MUTATION,
							{ id: checkout_id, shippingAddress: shipping_address },
						);
						if (!r.ok) {
							allErrors.push(`Shipping address update failed: ${r.error}`);
						} else if (r.data.checkoutShippingAddressUpdate.errors.length > 0) {
							allErrors.push(
								...r.data.checkoutShippingAddressUpdate.errors.map((e) => `Shipping address: ${e.message}`),
							);
						}
					}

					if (billing_address) {
						const r = await saleorQuery<CheckoutBillingAddressUpdateData>(
							CHECKOUT_BILLING_ADDRESS_UPDATE_MUTATION,
							{ id: checkout_id, billingAddress: billing_address },
						);
						if (!r.ok) {
							allErrors.push(`Billing address update failed: ${r.error}`);
						} else if (r.data.checkoutBillingAddressUpdate.errors.length > 0) {
							allErrors.push(
								...r.data.checkoutBillingAddressUpdate.errors.map((e) => `Billing address: ${e.message}`),
							);
						}
					}

					if (delivery_method_id) {
						const r = await saleorQuery<CheckoutDeliveryMethodUpdateData>(
							CHECKOUT_DELIVERY_METHOD_UPDATE_MUTATION,
							{ id: checkout_id, deliveryMethodId: delivery_method_id },
						);
						if (!r.ok) {
							allErrors.push(`Delivery method update failed: ${r.error}`);
						} else if (r.data.checkoutDeliveryMethodUpdate.errors.length > 0) {
							allErrors.push(
								...r.data.checkoutDeliveryMethodUpdate.errors.map((e) => `Delivery method: ${e.message}`),
							);
						}
					}

					if (promo_code) {
						const r = await saleorQuery<CheckoutAddPromoCodeData>(CHECKOUT_ADD_PROMO_CODE_MUTATION, {
							checkoutId: checkout_id,
							promoCode: promo_code,
						});
						if (!r.ok) {
							allErrors.push(`Promo code failed: ${r.error}`);
						} else if (r.data.checkoutAddPromoCode.errors.length > 0) {
							allErrors.push(...r.data.checkoutAddPromoCode.errors.map((e) => `Promo code: ${e.message}`));
						}
					}

					// Fetch updated checkout state
					const result = await saleorQuery<CheckoutByIdData>(CHECKOUT_BY_ID_QUERY, {
						id: checkout_id,
					});

					if (!result.ok) {
						return { content: [{ type: "text" as const, text: `Error fetching checkout: ${result.error}` }] };
					}

					if (!result.data.checkout) {
						return { content: [{ type: "text" as const, text: "Checkout not found" }] };
					}

					note({
						resourceId: checkout_id,
						statusCode: allErrors.length > 0 ? 207 : 200,
					});

					const summary = mapCheckoutToCheckoutSummary(result.data.checkout);
					const payload =
						allErrors.length > 0
							? {
									...summary,
									warnings: [
										...(summary.warnings ?? []),
										...allErrors.map((message) => ({ code: "update_partial", message })),
									],
								}
							: summary;

					return {
						content: [
							{
								type: "text" as const,
								text: wrapAsData(JSON.stringify(payload, null, 2), "checkout-summary"),
							},
						],
					};
				},
			),
	);

	// ---------------------------------------------------------------
	// complete_checkout — app-only finaliser, wired to order-receipt view (F7).
	//
	// Visibility `["app"]` per threat-model §4: payment-token-bearing
	// tool calls should never leak into `tools/list`. Response is the
	// model-visible `OrderReceiptPayload` (7 fields) wrapped by
	// `wrapAsData(..., "order-receipt")`; the iframe pulls the full
	// payload (lines, totals, addresses, buyer email) via
	// `bridge.fetchAppData("get_order", {order_id})`.
	// ---------------------------------------------------------------
	registerAppTool(
		server,
		"complete_checkout",
		{
			title: "Complete checkout (app-only)",
			description:
				"Complete a checkout with a Stripe payment token. Returns the model-visible order receipt payload; iframe pulls full details (lines, addresses) via `get_order_full`.",
			inputSchema: {
				checkout_id: z.string().describe("Saleor checkout ID"),
				payment_token: z.string().describe("Stripe shared payment token (one-time)"),
				idempotency_key: z
					.string()
					.min(8)
					.max(200)
					.describe(
						"Unique key for this purchase attempt (e.g. a UUID). Retrying with the same key returns the first result instead of charging again.",
					),
				payment_gateway_id: z
					.string()
					.optional()
					.describe("Payment gateway ID (defaults to STRIPE_GATEWAY_ID or 'app.saleor.stripe')"),
			},
			_meta: {
				ui: { resourceUri: APP_RESOURCES.orderReceipt.uri, visibility: ["app"] as const },
			},
		},
		async ({ checkout_id, payment_token, idempotency_key, payment_gateway_id: _payment_gateway_id }) =>
			runMcpTool(
				ctx,
				{ action: "complete_checkout", scope: "checkout.complete", resourceId: checkout_id },
				async ({ caller, note }) => {
					let completed = false;
					const completeOnce = async (): Promise<McpToolResult> => {
						// Same path as the UCP/ACP complete routes (SEC-04/SEC-06): ownership,
						// approval gate, atomic spending-cap reservation, amount-pinned charge,
						// completion lock, no second charge on retry.
						let amountCents: number | undefined;
						const outcome = await completeCheckoutForAgent({
							checkoutId: checkout_id,
							auth: caller,
							paymentToken: payment_token,
							paymentMethod: "spt",
							onAmount: (cents) => {
								amountCents = cents;
							},
						});
						const log = (statusCode: number) =>
							note({
								resourceId: checkout_id,
								statusCode,
								...(amountCents !== undefined ? { amountCents } : {}),
							});

						if (outcome.kind === "error") {
							log(outcome.status);
							return mcpError(outcome.code, outcome.message, {
								...(outcome.transactionId ? { transaction_id: outcome.transactionId } : {}),
							});
						}

						if (outcome.kind === "pending_approval") {
							log(202);
							return {
								content: [
									{
										type: "text" as const,
										text: JSON.stringify(
											{
												status: "pending_approval",
												approval_id: outcome.approval.id,
												approval_url: buildApprovalUrl(outcome.approval.id),
												approval_expires_at: outcome.approval.expires_at,
											},
											null,
											2,
										),
									},
								],
							};
						}

						log(200);
						completed = true;
						const order = outcome.order;
						if (!order) {
							return mcpError("server_error", "Checkout completed but no order was returned");
						}

						// Fetch the freshly-created order so we can render a real receipt.
						// `checkoutComplete` only echoes back {id, number, status} — not
						// enough for `OrderReceiptPayload`'s 7 fields.
						const orderResult = await saleorQuery<OrderByIdData>(ORDER_BY_ID_QUERY, { id: order.id });
						if (orderResult.ok && orderResult.data.order) {
							const payload = mapOrderToOrderReceipt(orderResult.data.order);
							return {
								content: [
									{
										type: "text" as const,
										text: wrapAsData(JSON.stringify(payload, null, 2), "order-receipt"),
									},
								],
							};
						}

						// Fallback: order fetch failed AFTER payment + completion succeeded — report
						// the order as PAID (it is) with totals unknown, never as unpaid/zero.
						return {
							content: [
								{
									type: "text" as const,
									text: wrapAsData(
										JSON.stringify(
											{
												id: order.id,
												number: order.number,
												status: order.status,
												statusDisplay: order.status,
												currency: null,
												total: null,
												isPaid: true,
												detail: "Order created and paid; full receipt could not be loaded.",
											},
											null,
											2,
										),
										"order-receipt",
									),
								},
							],
						};
					};

					// A lost response must not become a second purchase (2026-07-28 has no
					// stream resumability): the first completed result is replayed for the
					// same key. Additive to the per-checkout completion lock in the core.
					const attempt = await withIdempotencyKey(
						{
							namespace: `mcp.complete_checkout:${caller.agent.id}`,
							key: idempotency_key,
							fingerprint: checkout_id,
							shouldStore: () => completed,
						},
						completeOnce,
					);
					if (attempt.kind === "fresh" || attempt.kind === "replayed") return attempt.value;
					note({ resourceId: checkout_id, statusCode: 409 });
					return attempt.kind === "conflict"
						? mcpError(
								"idempotency_conflict",
								"This idempotency_key was already used for a different checkout",
							)
						: mcpError(
								"in_progress",
								"A completion with this idempotency_key is still running; retry shortly",
							);
				},
			),
	);

	// ---------------------------------------------------------------
	// cancel_checkout
	// ---------------------------------------------------------------
	server.registerTool(
		"cancel_checkout",
		{
			description:
				"Cancel a checkout session. Saleor has no native cancel — this returns a cancelled status.",
			inputSchema: z.object({
				checkout_id: z.string().describe("Saleor checkout ID"),
			}),
		},
		async ({ checkout_id }) =>
			runMcpTool(
				ctx,
				{ action: "cancel_checkout", scope: "checkout.create", resourceId: checkout_id },
				async ({ caller }) => {
					const owned = await loadOwnedCheckout(checkout_id, caller, "Checkout not found");
					if (!owned.ok) return mcpError(owned.code, owned.message);

					// Saleor doesn't have a native checkout cancel mutation.
					// Checkouts auto-expire. We return cancelled status for protocol compliance.
					return {
						content: [
							{
								type: "text" as const,
								text: JSON.stringify(
									{
										id: checkout_id,
										status: "cancelled",
										message: "Checkout marked as cancelled. It will auto-expire in Saleor.",
									},
									null,
									2,
								),
							},
						],
					};
				},
			),
	);
}
