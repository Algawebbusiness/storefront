/**
 * The 13 UCP operations, one definition each: transport-independent settings
 * (scope, root capability, idempotency, signing) and the handler. The REST
 * routes under `src/app/api/ucp/rest` and the MCP binding at `/api/ucp/mcp`
 * both serve these definitions, so an operation behaves the same on either
 * transport (spec `services/shopping/rest.openapi.json` and
 * `mcp.openrpc.json` describe the same operations).
 */
import { cancelUcpCart, createUcpCart, getUcpCart, updateUcpCart } from "./cart/operations";
import { getUcpProduct, lookupUcpCatalog, searchUcpCatalog } from "./catalog/operations";
import {
	cancelUcpCheckout,
	completeUcpCheckout,
	createUcpCheckout,
	getUcpCheckout,
	updateUcpCheckout,
} from "./checkout/operations";
import { ORDER_READ_SCOPE } from "./identity";
import { getUcpOrder } from "./order/operations";
import { onUcpOrderPlaced } from "./order/webhooks";
import { CART, CATALOG_LOOKUP, CATALOG_SEARCH, CHECKOUT, ORDER } from "./registry";
import type { UcpOperationContext, UcpOperationDef } from "./route";

/** Operations on an existing resource: `{id}` in the REST path, `id` in MCP arguments. */
export interface ResourceParams {
	id: string;
}

/** Operations without a resource id. */
export type NoParams = Record<string, never>;

const resourceCtx = <P>(ctx: UcpOperationContext<P>) => ({
	version: ctx.version,
	capabilities: ctx.capabilities,
	caller: ctx.caller,
});

const byId = {
	resourceId: (p: ResourceParams) => p.id,
	sessionId: (p: ResourceParams) => p.id,
};

// ── Checkout ────────────────────────────────────────────────────────────────

export const CREATE_CHECKOUT: UcpOperationDef<NoParams> = {
	op: {
		operation: "create_checkout",
		action: "checkout.create",
		scope: "checkout.create",
		root: CHECKOUT,
		mutating: true,
		// Payment instruments may carry credentials.
		logRequestBody: false,
	},
	handler: (ctx) => createUcpCheckout(resourceCtx(ctx), ctx.body),
};

export const GET_CHECKOUT: UcpOperationDef<ResourceParams> = {
	op: {
		operation: "get_checkout",
		action: "checkout.read",
		scope: "checkout.create",
		root: CHECKOUT,
		...byId,
	},
	handler: (ctx) => getUcpCheckout(resourceCtx(ctx), ctx.params.id),
};

export const UPDATE_CHECKOUT: UcpOperationDef<ResourceParams> = {
	op: {
		operation: "update_checkout",
		action: "checkout.update",
		scope: "checkout.create",
		root: CHECKOUT,
		mutating: true,
		...byId,
		logRequestBody: false,
	},
	handler: (ctx) => updateUcpCheckout(resourceCtx(ctx), ctx.params.id, ctx.body),
};

/**
 * The instrument's `handler_id` selects a chargeable payment handler; the
 * approval gate, the atomic spending-cap reservation, the amount-pinned charge
 * and Saleor completion run in the commerce core under the per-checkout lock
 * (SEC-06). The payload carries a payment credential and is never logged; the
 * reply is always signed. When the platform negotiated
 * `dev.ucp.shopping.order` with a `webhook_url`, the new order is subscribed
 * to order webhooks and "order created" is sent after the response.
 */
export const COMPLETE_CHECKOUT: UcpOperationDef<ResourceParams> = {
	op: {
		operation: "complete_checkout",
		action: "checkout.complete",
		scope: "checkout.complete",
		root: CHECKOUT,
		mutating: true,
		idempotencyRequired: true,
		...byId,
		logRequestBody: false,
		// Checkout completion responses are always signed (signatures.md).
		signResponse: "always",
	},
	handler: (ctx) =>
		completeUcpCheckout(resourceCtx(ctx), ctx.params.id, ctx.body, {
			reportAmountCents: ctx.guard.reportAmountCents,
			onOrderPlaced: (orderId) => onUcpOrderPlaced(orderId, ctx.negotiated, ctx.caller),
		}),
};

export const CANCEL_CHECKOUT: UcpOperationDef<ResourceParams> = {
	op: {
		operation: "cancel_checkout",
		action: "checkout.cancel",
		scope: "checkout.create",
		root: CHECKOUT,
		mutating: true,
		idempotencyRequired: true,
		...byId,
	},
	handler: (ctx) => cancelUcpCheckout(resourceCtx(ctx), ctx.params.id),
};

// ── Cart ────────────────────────────────────────────────────────────────────

export const CREATE_CART: UcpOperationDef<NoParams> = {
	op: { operation: "create_cart", action: "cart.create", scope: "cart.create", root: CART, mutating: true },
	handler: (ctx) => createUcpCart(resourceCtx(ctx), ctx.body),
};

export const GET_CART: UcpOperationDef<ResourceParams> = {
	op: {
		operation: "get_cart",
		action: "cart.read",
		scope: "cart.create",
		root: CART,
		resourceId: (p) => p.id,
	},
	handler: (ctx) => getUcpCart(resourceCtx(ctx), ctx.params.id),
};

export const UPDATE_CART: UcpOperationDef<ResourceParams> = {
	op: {
		operation: "update_cart",
		action: "cart.update",
		scope: "cart.update",
		root: CART,
		mutating: true,
		resourceId: (p) => p.id,
	},
	handler: (ctx) => updateUcpCart(resourceCtx(ctx), ctx.params.id, ctx.body),
};

export const CANCEL_CART: UcpOperationDef<ResourceParams> = {
	op: {
		operation: "cancel_cart",
		action: "cart.cancel",
		scope: "cart.update",
		root: CART,
		mutating: true,
		idempotencyRequired: true,
		resourceId: (p) => p.id,
	},
	handler: (ctx) => cancelUcpCart(resourceCtx(ctx), ctx.params.id),
};

// ── Catalog ─────────────────────────────────────────────────────────────────

const catalogCtx = <P>(ctx: UcpOperationContext<P>) => ({
	version: ctx.version,
	capabilities: ctx.capabilities,
});

export const SEARCH_CATALOG: UcpOperationDef<NoParams> = {
	op: { operation: "search_catalog", action: "catalog.search", scope: "catalog.read", root: CATALOG_SEARCH },
	handler: (ctx) => searchUcpCatalog(catalogCtx(ctx), ctx.body),
};

export const LOOKUP_CATALOG: UcpOperationDef<NoParams> = {
	op: { operation: "lookup_catalog", action: "catalog.lookup", scope: "catalog.read", root: CATALOG_LOOKUP },
	handler: (ctx) => lookupUcpCatalog(catalogCtx(ctx), ctx.body),
};

export const GET_PRODUCT: UcpOperationDef<NoParams> = {
	op: { operation: "get_product", action: "catalog.product", scope: "catalog.read", root: CATALOG_LOOKUP },
	handler: (ctx) => getUcpProduct(catalogCtx(ctx), ctx.body),
};

// ── Order ───────────────────────────────────────────────────────────────────

export const GET_ORDER: UcpOperationDef<ResourceParams> = {
	op: {
		operation: "get_order",
		action: "order.read",
		scope: "order.read",
		identityScopes: [ORDER_READ_SCOPE],
		root: ORDER,
		resourceId: (p) => p.id,
	},
	handler: (ctx) => getUcpOrder({ request: ctx.request, ...resourceCtx(ctx) }, ctx.params.id),
};
