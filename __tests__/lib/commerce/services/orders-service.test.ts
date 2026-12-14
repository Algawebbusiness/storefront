/**
 * channel-architecture step 6: the orders service owns the order read and the
 * two ownership rules (customer; customer or completing agent).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommerceCaller } from "@/lib/commerce/identity/caller";
import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";
import type { SaleorOrder } from "@/lib/commerce/saleor/order.queries";

const mockSaleorQuery = vi.fn();
vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: (...args: unknown[]) => mockSaleorQuery(...args),
	getDefaultChannel: () => "default-channel",
}));

const orders = await import("@/lib/commerce/services/orders");
const { recordOrderOwner } = await import("@/lib/commerce/identity/order-binding");
const { _resetStore } = await import("@/lib/store");

function agent(id: string): AgentIdentity {
	return {
		id,
		display_name: id,
		platform: "custom",
		status: "active",
		public_key: "",
		scope: ["order.read"],
		spending_limit: { per_session_cents: null, per_day_cents: null, per_month_cents: null },
		rate_limit: { requests_per_minute: 60, sessions_per_day: 100 },
		created_at: "2026-01-01T00:00:00Z",
		updated_at: "2026-01-01T00:00:00Z",
	};
}

const ORDER = {
	id: "ord_1",
	number: "1001",
	status: "UNFULFILLED",
	created: "2026-12-01T10:00:00Z",
	userEmail: "Buyer@Example.com",
	isPaid: true,
	channel: { slug: "default-channel" },
	total: { gross: { amount: 100, currency: "CZK" }, tax: { amount: 21, currency: "CZK" } },
	subtotal: { gross: { amount: 90, currency: "CZK" } },
	shippingPrice: { gross: { amount: 10, currency: "CZK" } },
	shippingAddress: null,
	billingAddress: null,
	lines: [],
	deliveryMethod: null,
	discounts: [],
	statusDisplay: "Unfulfilled",
} as unknown as SaleorOrder;

const customer = (email: string) => ({
	agent: agent("agent-x"),
	userContext: { userId: "u1", email, scope: "orders", saleorToken: "" },
});

describe("orders service", () => {
	beforeEach(() => {
		mockSaleorQuery.mockReset();
		mockSaleorQuery.mockResolvedValue({ ok: true, data: { order: ORDER } });
		_resetStore();
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("the owning customer gets the canonical order next to the Saleor order", async () => {
		const result = await orders.getCustomerOrder("ord_1", customer("buyer@example.com"));
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(orders.canonicalToLegacyProtocolOrder(result.value)).toBe(ORDER);
		expect(result.value.order).toMatchObject({ id: "ord_1", number: "1001" });
	});

	it("another customer, an agent-only caller and a missing order are all not_found", async () => {
		const notFound = { ok: false, error: { kind: "not_found", resource: "order" } };
		expect(await orders.getCustomerOrder("ord_1", customer("eve@example.com"))).toEqual(notFound);
		const agentOnly: CommerceCaller = { agent: agent("agent-x") };
		expect(await orders.getCustomerOrder("ord_1", agentOnly)).toEqual(notFound);
		mockSaleorQuery.mockResolvedValueOnce({ ok: true, data: { order: null } });
		expect(await orders.getCustomerOrder("ord_1", customer("buyer@example.com"))).toEqual(notFound);
	});

	it("a Saleor failure is upstream", async () => {
		mockSaleorQuery.mockResolvedValueOnce({ ok: false, error: "Saleor down" });
		expect(await orders.getCustomerOrder("ord_1", customer("buyer@example.com"))).toEqual({
			ok: false,
			error: { kind: "upstream", message: "Saleor down" },
		});
	});

	it("getCallerOrder also admits the agent that completed the order, and no other agent", async () => {
		const completer = { agent: agent("agent-a") };
		await recordOrderOwner("ord_1", completer);
		expect((await orders.getCallerOrder("ord_1", completer)).ok).toBe(true);
		expect((await orders.getCallerOrder("ord_1", { agent: agent("agent-b") })).ok).toBe(false);
	});
});
