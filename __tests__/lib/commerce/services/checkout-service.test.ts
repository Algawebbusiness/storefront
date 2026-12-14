/**
 * channel-architecture step 5: the checkout/cart services own the Saleor
 * orchestration and return the canonical model next to the Saleor snapshot.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SaleorCheckout } from "@/lib/commerce/saleor/checkout.queries";
import type { CommerceCaller } from "@/lib/commerce/identity/caller";
import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";

const mockSaleorQuery = vi.fn();
vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: (...args: unknown[]) => mockSaleorQuery(...args),
	getDefaultChannel: () => "default-channel",
}));

const services = await import("@/lib/commerce/services/checkout");
const cart = await import("@/lib/commerce/services/cart");
const { acquireLock, checkoutCompletionLockKey, releaseLock } =
	await import("@/lib/commerce/identity/idempotency");

function agent(id: string): AgentIdentity {
	return {
		id,
		display_name: id,
		platform: "custom",
		status: "active",
		public_key: "",
		scope: ["checkout.create"],
		spending_limit: { per_session_cents: 100_000, per_day_cents: null, per_month_cents: null },
		rate_limit: { requests_per_minute: 60, sessions_per_day: 100 },
		created_at: "2026-01-01T00:00:00Z",
		updated_at: "2026-01-01T00:00:00Z",
	};
}

const OWNER: CommerceCaller = { agent: agent("agent-a") };
const STRANGER: CommerceCaller = { agent: agent("agent-b") };

function money(amount: number) {
	return { amount, currency: "CZK" };
}

function checkout(id: string, ownerAgentId: string, overrides: Partial<SaleorCheckout> = {}): SaleorCheckout {
	return {
		id,
		email: null,
		channel: { id: "Q2hhbm5lbDox", slug: "default-channel" },
		lines: [
			{
				id: "line_1",
				quantity: 2,
				unitPrice: { gross: money(250) },
				totalPrice: { gross: money(500) },
				variant: {
					id: "var_1",
					name: "L",
					sku: "SKU-L",
					product: { id: "prod_1", name: "Věnec", slug: "venec", thumbnail: null, media: [] },
				},
			},
		],
		totalPrice: { gross: money(500), tax: money(0) },
		subtotalPrice: { gross: money(500) },
		shippingPrice: { gross: money(0) },
		discount: null,
		shippingAddress: null,
		billingAddress: null,
		deliveryMethod: null,
		shippingMethods: [],
		isShippingRequired: true,
		authorizeStatus: "NONE",
		chargeStatus: "NONE",
		metadata: [{ key: "ucp.agent_id", value: ownerAgentId }],
		...overrides,
	};
}

describe("checkout service", () => {
	beforeEach(() => {
		mockSaleorQuery.mockReset();
	});

	it("getOwnedCheckout: owner gets the canonical checkout next to the Saleor snapshot", async () => {
		const raw = checkout("ck_1", "agent-a");
		mockSaleorQuery.mockResolvedValueOnce({ ok: true, data: { checkout: raw } });

		const result = await services.getOwnedCheckout("ck_1", OWNER);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(services.canonicalToLegacyProtocolCheckout(result.value)).toBe(raw);
		expect(result.value.checkout).toMatchObject({
			id: "ck_1",
			state: "incomplete",
			currency: "CZK",
			lineItems: [{ id: "line_1", variantId: "var_1", quantity: 2 }],
		});
		expect(result.value.checkout.totals.find((t) => t.kind === "total")?.amount).toBe(50_000);
	});

	it("getOwnedCheckout: another agent's checkout and a missing one are both not_found", async () => {
		mockSaleorQuery.mockResolvedValueOnce({ ok: true, data: { checkout: checkout("ck_1", "agent-a") } });
		expect(await services.getOwnedCheckout("ck_1", STRANGER)).toEqual({
			ok: false,
			error: { kind: "not_found", resource: "checkout" },
		});

		mockSaleorQuery.mockResolvedValueOnce({ ok: true, data: { checkout: null } });
		expect(await services.getOwnedCheckout("ck_404", OWNER)).toEqual({
			ok: false,
			error: { kind: "not_found", resource: "checkout" },
		});
	});

	it("getOwnedCheckout: a Saleor failure is upstream, never not_found", async () => {
		mockSaleorQuery.mockResolvedValueOnce({ ok: false, error: "Saleor unavailable" });
		expect(await services.getOwnedCheckout("ck_1", OWNER)).toEqual({
			ok: false,
			error: { kind: "upstream", message: "Saleor unavailable" },
		});
	});

	it("getOwnedCheckout forMutation: conflict while a completion holds the checkout", async () => {
		const lock = checkoutCompletionLockKey("ck_lock");
		expect(await acquireLock(lock)).toBe(true);
		try {
			mockSaleorQuery.mockResolvedValueOnce({ ok: true, data: { checkout: checkout("ck_lock", "agent-a") } });
			const result = await services.getOwnedCheckout("ck_lock", OWNER, { forMutation: true });
			expect(result).toMatchObject({ ok: false, error: { kind: "conflict" } });
		} finally {
			await releaseLock(lock);
		}
	});

	it("loadOwnedCheckout keeps the adapters' status/code/message shape", async () => {
		mockSaleorQuery.mockResolvedValueOnce({ ok: true, data: { checkout: checkout("ck_1", "agent-a") } });
		expect(await services.loadOwnedCheckout("ck_1", STRANGER, "Cart not found")).toEqual({
			ok: false,
			status: 404,
			code: "not_found",
			message: "Cart not found",
		});
		mockSaleorQuery.mockResolvedValueOnce({ ok: false, error: "boom" });
		expect(await services.loadOwnedCheckout("ck_1", OWNER)).toEqual({
			ok: false,
			status: 500,
			code: "server_error",
			message: "boom",
		});
	});

	it("createCheckout separates field errors (data) from upstream failures", async () => {
		mockSaleorQuery.mockResolvedValueOnce({
			ok: true,
			data: { checkoutCreate: { checkout: null, errors: [{ field: "lines", message: "Out of stock" }] } },
		});
		const invalid = await services.createCheckout({ channel: "c", lines: [{ variantId: "v", quantity: 1 }] });
		expect(invalid).toEqual({
			ok: true,
			value: {
				checkout: null,
				errors: ["Out of stock"],
				fieldErrors: [{ field: "lines", code: "", message: "Out of stock" }],
			},
		});

		mockSaleorQuery.mockResolvedValueOnce({ ok: false, error: "timeout" });
		const failed = await services.createCheckout({ channel: "c", lines: [] });
		expect(failed).toEqual({ ok: false, error: { kind: "upstream", message: "timeout" } });

		// Email only travels inside checkoutCreate when set.
		expect(mockSaleorQuery.mock.calls[1][1]).toEqual({ input: { channel: "c", lines: [] } });
	});

	it("applyCheckoutUpdates stops at the first step with field errors and no checkout", async () => {
		const start = services.snapshotOf(checkout("ck_1", "agent-a"));
		const withEmail = checkout("ck_1", "agent-a", { email: "a@example.com" });
		mockSaleorQuery
			.mockResolvedValueOnce({ ok: true, data: { checkoutEmailUpdate: { checkout: withEmail, errors: [] } } })
			.mockResolvedValueOnce({
				ok: true,
				data: {
					checkoutDeliveryMethodUpdate: {
						checkout: null,
						errors: [
							{ field: "deliveryMethodId", message: "Invalid" },
							{ field: null, message: "Nope" },
						],
					},
				},
			});

		const result = await services.applyCheckoutUpdates("ck_1", start, {
			email: "a@example.com",
			deliveryMethodId: "sm_x",
			promoCode: "NEVER",
		});

		expect(result).toEqual({
			ok: false,
			error: { kind: "invalid_input", path: "$", reason: "Invalid; Nope" },
		});
		expect(mockSaleorQuery).toHaveBeenCalledTimes(2); // promo code never sent
	});

	it("cart line operations return the updated cart, upstream failures as upstream", async () => {
		const updated = checkout("ck_1", "agent-a");
		mockSaleorQuery.mockResolvedValueOnce({
			ok: true,
			data: { checkoutLinesAdd: { checkout: updated, errors: [] } },
		});
		const added = await cart.addCartLines("ck_1", [{ variantId: "var_1", quantity: 1 }]);
		expect(added.ok && added.value.checkout?.saleor).toBe(updated);

		mockSaleorQuery.mockResolvedValueOnce({ ok: false, error: "down" });
		expect(await cart.deleteCartLines("ck_1", ["line_1"])).toEqual({
			ok: false,
			error: { kind: "upstream", message: "down" },
		});
	});
});
