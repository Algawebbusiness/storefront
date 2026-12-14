/**
 * Orders service (docs/specs/channel-architecture.md §6 step 6).
 *
 * Owns the Saleor order read and the two ownership rules adapters apply:
 *
 *   - `getCustomerOrder`: the OAuth customer who placed the order (UCP/ACP
 *     REST, returns). Agent-only callers never own a customer order.
 *   - `getCallerOrder`: the customer, or the agent that completed the order
 *     (MCP receipts, via the order-binding record).
 *
 * Missing and not-owned orders are the same `not_found`, so a non-owner
 * cannot probe which order IDs exist. Results carry the canonical `Order`
 * next to the Saleor order; adapters hand the Saleor order to their existing
 * mappers through `canonicalToLegacyProtocolOrder` (byte-identical output).
 */
import { saleorQuery } from "@/lib/commerce/saleor/client";
import { ORDER_BY_ID_QUERY, type OrderByIdData, type SaleorOrder } from "@/lib/commerce/saleor/order.queries";
import { mapSaleorOrder } from "@/lib/commerce/saleor/map-order";
import type { CommerceCaller } from "@/lib/commerce/identity/caller";
import { callerOwnsOrder } from "@/lib/commerce/identity/order-binding";
import { ownsOrder } from "@/lib/commerce/identity/ownership";
import type { CommerceResult } from "@/lib/commerce/model/error";
import type { Order } from "@/lib/commerce/model/order";
import type { UpstreamResult } from "./checkout";

function storefrontUrl(): string {
	return process.env.NEXT_PUBLIC_STOREFRONT_URL || "http://localhost:3000";
}

/** An order: canonical view (mapped on first access) + the Saleor order. */
export interface OrderSnapshot {
	readonly order: Order;
	readonly saleor: SaleorOrder;
}

export function orderSnapshotOf(saleor: SaleorOrder): OrderSnapshot {
	let canonical: Order | undefined;
	return {
		saleor,
		get order(): Order {
			canonical ??= mapSaleorOrder(saleor, { storefrontUrl: storefrontUrl() });
			return canonical;
		},
	};
}

/**
 * @deprecated Temporary shim (channel-architecture step 6), the order twin of
 * `canonicalToLegacyProtocolCheckout`. Remove once the adapters map from `Order`.
 */
export function canonicalToLegacyProtocolOrder(snapshot: OrderSnapshot): SaleorOrder {
	return snapshot.saleor;
}

/** Raw order read, no ownership check (`null` when Saleor has no such order). */
export async function fetchOrder(id: string): Promise<UpstreamResult<SaleorOrder | null>> {
	const result = await saleorQuery<OrderByIdData>(ORDER_BY_ID_QUERY, { id });
	if (!result.ok) return { ok: false, error: { kind: "upstream", message: result.error } };
	return { ok: true, value: result.data.order };
}

const ORDER_NOT_FOUND = { ok: false, error: { kind: "not_found", resource: "order" } } as const;

/** An order the OAuth customer in `caller` placed; `not_found` otherwise. */
export async function getCustomerOrder(
	id: string,
	caller: Pick<CommerceCaller, "userContext">,
): Promise<CommerceResult<OrderSnapshot>> {
	const result = await fetchOrder(id);
	if (!result.ok) return result;
	if (!result.value || !ownsOrder(result.value, caller)) return ORDER_NOT_FOUND;
	return { ok: true, value: orderSnapshotOf(result.value) };
}

/** An order the caller placed (customer) or completed (agent); `not_found` otherwise. */
export async function getCallerOrder(
	id: string,
	caller: Pick<CommerceCaller, "agent" | "userContext">,
): Promise<CommerceResult<OrderSnapshot>> {
	const result = await fetchOrder(id);
	if (!result.ok) return result;
	if (!result.value || !(await callerOwnsOrder(result.value, caller))) return ORDER_NOT_FOUND;
	return { ok: true, value: orderSnapshotOf(result.value) };
}
