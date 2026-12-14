/**
 * WebMCP step 1: the storefront visitor's own cart (cookie-identified) as a
 * commerce service, shared by the same-origin BFF and the Server Actions.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SaleorCheckout } from "@/lib/commerce/saleor/checkout.queries";
import type { SaleorTransport } from "@/lib/commerce/saleor/client";

const mockSaleorQuery = vi.fn();
vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: (...args: unknown[]) => mockSaleorQuery(...args),
	getDefaultChannel: () => "default-channel",
}));

const svc = await import("@/lib/commerce/services/visitor-cart");

const transport: SaleorTransport = { fetch: vi.fn() };
const CTX = { channel: "default-channel", transport };

function money(amount: number) {
	return { amount, currency: "CZK" };
}

function line(id: string, variantId: string, quantity: number) {
	return {
		id,
		quantity,
		unitPrice: { gross: money(250) },
		totalPrice: { gross: money(250 * quantity) },
		variant: {
			id: variantId,
			name: "L",
			sku: "SKU-L",
			product: { id: "prod_1", name: "Věnec", slug: "venec", thumbnail: null, media: [] },
		},
	};
}

function cart(id: string, overrides: Partial<SaleorCheckout> = {}): SaleorCheckout {
	return {
		id,
		email: "buyer@example.cz",
		channel: { id: "Q2hhbm5lbDox", slug: "default-channel" },
		lines: [line("line_1", "var_1", 2)],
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
		metadata: [],
		...overrides,
	};
}

const ok = (data: unknown) => ({ ok: true, data });

describe("visitor cart service", () => {
	beforeEach(() => {
		mockSaleorQuery.mockReset();
	});

	it("reads the cart through the visitor's own Saleor transport", async () => {
		mockSaleorQuery.mockResolvedValueOnce(ok({ checkout: cart("ck_1") }));
		const result = await svc.getVisitorCart("ck_1", CTX);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.id).toBe("ck_1");
		expect(result.value.cart.lineItems).toHaveLength(1);
		expect(mockSaleorQuery).toHaveBeenCalledWith(
			expect.stringContaining("checkout(id"),
			{ id: "ck_1" },
			{
				transport,
			},
		);
	});

	it("a missing cookie, an unknown id, another channel or an agent cart are all not_found", async () => {
		expect(await svc.getVisitorCart("", CTX)).toEqual({
			ok: false,
			error: { kind: "not_found", resource: "cart" },
		});
		expect(mockSaleorQuery).not.toHaveBeenCalled();

		mockSaleorQuery.mockResolvedValueOnce(ok({ checkout: null }));
		expect((await svc.getVisitorCart("ck_x", CTX)).ok).toBe(false);

		mockSaleorQuery.mockResolvedValueOnce(
			ok({ checkout: cart("ck_2", { channel: { id: "Q2hhbm5lbDoy", slug: "other" } }) }),
		);
		expect(await svc.getVisitorCart("ck_2", CTX)).toEqual({
			ok: false,
			error: { kind: "not_found", resource: "cart" },
		});

		// A cart an agent created (UCP/ACP/MCP binding) is not the visitor's,
		// even if its id was planted in the cookie.
		mockSaleorQuery.mockResolvedValueOnce(
			ok({ checkout: cart("ck_3", { metadata: [{ key: "ucp.agent_id", value: "agent-a" }] }) }),
		);
		expect(await svc.getVisitorCart("ck_3", CTX)).toEqual({
			ok: false,
			error: { kind: "not_found", resource: "cart" },
		});
	});

	it("the canonical cart carries no buyer data", async () => {
		mockSaleorQuery.mockResolvedValueOnce(ok({ checkout: cart("ck_1") }));
		const result = await svc.getVisitorCart("ck_1", CTX);
		if (!result.ok) throw new Error("expected ok");
		expect(JSON.stringify(result.value.cart)).not.toContain("buyer@example.cz");
	});

	it("addToVisitorCart creates a cart with the line when the visitor has none", async () => {
		mockSaleorQuery.mockResolvedValueOnce(
			ok({ checkoutCreate: { checkout: cart("ck_new", { lines: [line("l1", "var_9", 1)] }), errors: [] } }),
		);
		const result = await svc.addToVisitorCart(null, { variantId: "var_9", quantity: 1 }, CTX);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.created).toBe(true);
		expect(result.value.id).toBe("ck_new");
		expect(mockSaleorQuery).toHaveBeenCalledTimes(1);
		expect(mockSaleorQuery).toHaveBeenCalledWith(
			expect.stringContaining("checkoutCreate"),
			{ input: { channel: "default-channel", lines: [{ variantId: "var_9", quantity: 1 }] } },
			{ transport },
		);
	});

	it("addToVisitorCart adds to the existing cart, and replaces a stale or foreign cookie cart", async () => {
		mockSaleorQuery
			.mockResolvedValueOnce(ok({ checkout: cart("ck_1") }))
			.mockResolvedValueOnce(
				ok({
					checkoutLinesAdd: { checkout: cart("ck_1", { lines: [line("line_1", "var_1", 3)] }), errors: [] },
				}),
			);
		const added = await svc.addToVisitorCart("ck_1", { variantId: "var_1", quantity: 1 }, CTX);
		expect(added.ok && added.value.created).toBe(false);
		expect(mockSaleorQuery.mock.calls[1]![1]).toEqual({
			id: "ck_1",
			lines: [{ variantId: "var_1", quantity: 1 }],
		});

		mockSaleorQuery.mockReset();
		mockSaleorQuery
			.mockResolvedValueOnce(
				ok({ checkout: cart("ck_agent", { metadata: [{ key: "ucp.agent_id", value: "agent-a" }] }) }),
			)
			.mockResolvedValueOnce(ok({ checkoutCreate: { checkout: cart("ck_fresh"), errors: [] } }));
		const replaced = await svc.addToVisitorCart("ck_agent", { variantId: "var_1", quantity: 1 }, CTX);
		expect(replaced.ok && replaced.value).toMatchObject({ id: "ck_fresh", created: true });
		// The agent's cart was never written to.
		expect(mockSaleorQuery.mock.calls.some(([q]) => String(q).includes("checkoutLinesAdd"))).toBe(false);
	});

	it("caps quantity per line, including what the cart already holds", async () => {
		const bad = [0, -1, 1.5, Number.NaN, svc.VISITOR_CART_MAX_LINE_QUANTITY + 1];
		for (const quantity of bad) {
			const r = await svc.addToVisitorCart("ck_1", { variantId: "var_1", quantity }, CTX);
			expect(r).toMatchObject({ ok: false, error: { kind: "invalid_input", path: "$.quantity" } });
		}
		expect(mockSaleorQuery).not.toHaveBeenCalled();

		mockSaleorQuery.mockResolvedValueOnce(
			ok({
				checkout: cart("ck_1", { lines: [line("line_1", "var_1", svc.VISITOR_CART_MAX_LINE_QUANTITY)] }),
			}),
		);
		const over = await svc.addToVisitorCart("ck_1", { variantId: "var_1", quantity: 1 }, CTX);
		expect(over).toMatchObject({ ok: false, error: { kind: "invalid_input", path: "$.quantity" } });
		expect(mockSaleorQuery).toHaveBeenCalledTimes(1);
	});

	it("rejects an empty or oversized variant id before calling Saleor", async () => {
		for (const variantId of ["", "x".repeat(300)]) {
			const r = await svc.addToVisitorCart(null, { variantId, quantity: 1 }, CTX);
			expect(r).toMatchObject({ ok: false, error: { kind: "invalid_input", path: "$.variantId" } });
		}
		expect(mockSaleorQuery).not.toHaveBeenCalled();
	});

	it("Saleor field errors become invalid_input, transport failures stay upstream", async () => {
		mockSaleorQuery.mockResolvedValueOnce(
			ok({
				checkoutCreate: {
					checkout: null,
					errors: [{ field: "lines", message: "Variant not available in channel", code: "UNAVAILABLE" }],
				},
			}),
		);
		expect(await svc.addToVisitorCart(null, { variantId: "var_x", quantity: 1 }, CTX)).toEqual({
			ok: false,
			error: { kind: "invalid_input", path: "$.variantId", reason: "Variant not available in channel" },
		});

		mockSaleorQuery.mockResolvedValueOnce({ ok: false, error: "Upstream request failed" });
		expect(await svc.getVisitorCart("ck_1", CTX)).toEqual({
			ok: false,
			error: { kind: "upstream", message: "Upstream request failed" },
		});
	});

	it("setVisitorCartLineQuantity updates, removes at 0, and refuses a line from another cart", async () => {
		mockSaleorQuery
			.mockResolvedValueOnce(ok({ checkout: cart("ck_1") }))
			.mockResolvedValueOnce(
				ok({
					checkoutLinesUpdate: {
						checkout: cart("ck_1", { lines: [line("line_1", "var_1", 5)] }),
						errors: [],
					},
				}),
			);
		const updated = await svc.setVisitorCartLineQuantity("ck_1", { lineId: "line_1", quantity: 5 }, CTX);
		expect(updated.ok && updated.value.cart.lineItems[0]!.quantity).toBe(5);
		expect(mockSaleorQuery.mock.calls[1]![1]).toEqual({
			id: "ck_1",
			lines: [{ lineId: "line_1", quantity: 5 }],
		});

		mockSaleorQuery.mockReset();
		mockSaleorQuery
			.mockResolvedValueOnce(ok({ checkout: cart("ck_1") }))
			.mockResolvedValueOnce(
				ok({ checkoutLinesDelete: { checkout: cart("ck_1", { lines: [] }), errors: [] } }),
			);
		const removed = await svc.setVisitorCartLineQuantity("ck_1", { lineId: "line_1", quantity: 0 }, CTX);
		expect(removed.ok && removed.value.cart.lineItems).toEqual([]);
		expect(mockSaleorQuery.mock.calls[1]![1]).toEqual({ id: "ck_1", linesIds: ["line_1"] });

		mockSaleorQuery.mockReset();
		mockSaleorQuery.mockResolvedValueOnce(ok({ checkout: cart("ck_1") }));
		const foreign = await svc.setVisitorCartLineQuantity(
			"ck_1",
			{ lineId: "line_of_someone_else", quantity: 1 },
			CTX,
		);
		expect(foreign).toMatchObject({ ok: false, error: { kind: "invalid_input", path: "$.lineId" } });
		expect(mockSaleorQuery).toHaveBeenCalledTimes(1);
	});

	it("setVisitorCartLineQuantity without a cart is not_found", async () => {
		expect(await svc.setVisitorCartLineQuantity(null, { lineId: "line_1", quantity: 1 }, CTX)).toEqual({
			ok: false,
			error: { kind: "not_found", resource: "cart" },
		});
	});
});
