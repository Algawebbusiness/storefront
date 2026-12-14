/**
 * Checkout summary tools (Phase F7).
 *
 * Paired `get_checkout` + `get_checkout_full` bound to
 * `ui://saleor/checkout-summary.html`. Same auth contract as F6's
 * `get_cart` pair: `api_key` optional, iframe-relayed calls omit it
 * (host preserves agent identity on the HTTP hop, threat-model §3).
 *
 * This file owns `get_checkout`; the legacy version in
 * `tools/checkout.ts` has been removed in F7 to avoid duplicate
 * registration. Mutating tools (`update_checkout`, `complete_checkout`)
 * stay in `tools/checkout.ts` and are app-only.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { APP_RESOURCES } from "../apps/registry";
import {
	mapCheckoutToCheckoutSummary,
	mapCheckoutToCheckoutSummaryFull,
} from "../apps/checkout-summary-mapper";
import { registerToolPair, pairedAppToolName } from "../apps/paired-tools";
import { wrapAsData } from "../apps/sanitize";
import { getDefaultChannel } from "@/lib/commerce/saleor/client";
import { guardMcpTool, mcpError, type McpRequestContext } from "../caller";
import { loadOwnedCheckout } from "@/lib/protocols/shared/checkout-access";

const RESOURCE_URI = APP_RESOURCES.checkoutSummary.uri;
const KIND = "checkout-summary";

/** Authenticate the caller and load a checkout it owns (SEC-04). */
async function loadCallerCheckout(ctx: McpRequestContext, apiKey: string | undefined, checkoutId: string) {
	const guard = await guardMcpTool(ctx, apiKey, "checkout.create");
	if (!guard.ok) return { ok: false as const, result: guard.result };
	const owned = await loadOwnedCheckout(checkoutId, guard.caller, "Checkout not found");
	if (!owned.ok) {
		return {
			ok: false as const,
			result:
				owned.status === 404
					? { content: [{ type: "text" as const, text: "Checkout not found" }] }
					: mcpError(owned.code, owned.message),
		};
	}
	return { ok: true as const, checkout: owned.checkout };
}

const inputSchema = {
	checkout_id: z.string().describe("Saleor checkout ID"),
	api_key: z
		.string()
		.optional()
		.describe(
			"Optional agent API key. Iframe calls omit it (host preserves identity); HTTP agents may still pass it.",
		),
	channel: z.string().default(getDefaultChannel()).describe("Sales channel slug"),
};

export function registerCheckoutSummaryTools(server: McpServer, ctx: McpRequestContext = {}) {
	registerToolPair(server, {
		resourceUri: RESOURCE_URI,
		model: {
			name: "get_checkout",
			config: {
				title: "Get checkout summary",
				description:
					"Get the pre-pay checkout summary for visual review. Returns lines, totals, selected + available shipping methods, and status flags (no buyer/address PII — use `get_checkout_full` from the iframe).",
				inputSchema,
			},
			handler: async ({
				checkout_id,
				api_key,
				channel: _channel,
			}: {
				checkout_id: string;
				api_key?: string;
				channel?: string;
			}) => {
				const loaded = await loadCallerCheckout(ctx, api_key, checkout_id);
				if (!loaded.ok) return loaded.result;

				const payload = mapCheckoutToCheckoutSummary(loaded.checkout);
				return {
					content: [
						{
							type: "text" as const,
							text: wrapAsData(JSON.stringify(payload, null, 2), KIND),
						},
					],
				};
			},
		},
		app: {
			name: pairedAppToolName("get_checkout"),
			config: {
				title: "Get checkout summary (full, app-only)",
				description:
					"App-only paired sibling of `get_checkout`. Same shape + buyer email/phone + shipping_address + billing_address. Iframe calls through `bridge.fetchAppData('get_checkout', {...})`.",
				inputSchema,
			},
			handler: async ({
				checkout_id,
				api_key,
				channel: _channel,
			}: {
				checkout_id: string;
				api_key?: string;
				channel?: string;
			}) => {
				const loaded = await loadCallerCheckout(ctx, api_key, checkout_id);
				if (!loaded.ok) return loaded.result;

				const payload = mapCheckoutToCheckoutSummaryFull(loaded.checkout);
				return {
					content: [
						{
							type: "text" as const,
							text: wrapAsData(JSON.stringify(payload, null, 2), KIND),
						},
					],
				};
			},
		},
	});
}
