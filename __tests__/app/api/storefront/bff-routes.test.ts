/**
 * WebMCP step 1: the same-origin storefront BFF routes. Session (cookie +
 * Saleor session) and catalog services are mocked; the guard, rate limits,
 * body handling and wire shapes are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VisitorCart } from "@/lib/commerce/services/visitor-cart";

const session = {
	readCartId: vi.fn(),
	loadCurrentCart: vi.fn(),
	addToCurrentCart: vi.fn(),
	setCurrentCartLineQuantity: vi.fn(),
};
vi.mock("@/lib/channels/storefront/session", () => session);

const catalog = {
	searchProductCards: vi.fn(),
	getProductDetail: vi.fn(),
	listCategoryTree: vi.fn(),
};
vi.mock("@/lib/commerce/services/catalog", () => catalog);

const revalidatePath = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }));

const searchRoute = await import("@/app/api/storefront/[channel]/catalog/search/route");
const productRoute = await import("@/app/api/storefront/[channel]/catalog/products/[slug]/route");
const categoriesRoute = await import("@/app/api/storefront/[channel]/catalog/categories/route");
const storeRoute = await import("@/app/api/storefront/[channel]/store/route");
const cartRoute = await import("@/app/api/storefront/[channel]/cart/route");
const lineRoute = await import("@/app/api/storefront/[channel]/cart/lines/[lineId]/route");
const checkoutRoute = await import("@/app/api/storefront/[channel]/checkout/route");

const BASE = "https://shop.example/api/storefront/default-channel";
let ipSeq = 0;

function request(
	path: string,
	init: { method?: string; headers?: Record<string, string>; body?: string } = {},
) {
	ipSeq += 1;
	return new Request(`${BASE}${path}`, {
		method: init.method ?? "GET",
		headers: {
			"sec-fetch-site": "same-origin",
			"cf-connecting-ip": `203.0.113.${ipSeq % 250}`,
			...init.headers,
		},
		...(init.body !== undefined ? { body: init.body } : {}),
	});
}

const params = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) });
const CH = { channel: "default-channel" };

function visitorCart(lines = 1): VisitorCart {
	return {
		id: "Q2hlY2tvdXQ6c2VjcmV0",
		cart: {
			id: "Q2hlY2tvdXQ6c2VjcmV0",
			state: "active",
			currency: "CZK",
			lineItems: Array.from({ length: lines }, (_, i) => ({
				id: `line_${i}`,
				variantId: `var_${i}`,
				productId: "prod_1",
				sku: null,
				title: "Věnec",
				quantity: 1,
				unitPrice: { amount: 45000, currency: "CZK" },
				totals: [
					{ kind: "subtotal" as const, amount: 45000 },
					{ kind: "total" as const, amount: 45000 },
				],
			})),
			totals: [
				{ kind: "subtotal", amount: 45000 * lines },
				{ kind: "total", amount: 45000 * lines },
			],
			messages: [],
			continueUrl: "https://shop.example/checkout?id=Q2hlY2tvdXQ6c2VjcmV0",
		},
	};
}

const JSON_HEADERS = { "content-type": "application/json" };

describe("storefront BFF routes", () => {
	beforeEach(() => {
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example");
		for (const fn of [...Object.values(session), ...Object.values(catalog), revalidatePath]) fn.mockReset();
	});
	afterEach(() => vi.unstubAllEnvs());

	describe("catalog", () => {
		it("search returns compact results and calls the catalog service with the channel", async () => {
			catalog.searchProductCards.mockResolvedValueOnce({
				ok: true,
				value: { products: { totalCount: 0, edges: [] } },
			});
			const res = await searchRoute.GET(request("/catalog/search?q=%20v%C4%9Bnec%20"), params(CH));
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ query: "věnec", total: 0, results: [], more: false });
			expect(catalog.searchProductCards).toHaveBeenCalledWith({
				search: "věnec",
				first: 8,
				channel: "default-channel",
			});
			expect(res.headers.get("cache-control")).toBe("private, max-age=60");
		});

		it("search needs a query", async () => {
			const res = await searchRoute.GET(request("/catalog/search?q="), params(CH));
			expect(res.status).toBe(400);
			expect(catalog.searchProductCards).not.toHaveBeenCalled();
		});

		it("cross-site reads are refused, invalid channels are 404", async () => {
			const res = await searchRoute.GET(
				request("/catalog/search?q=x", { headers: { "sec-fetch-site": "cross-site" } }),
				params(CH),
			);
			expect(res.status).toBe(403);
			const bad = await searchRoute.GET(request("/catalog/search?q=x"), params({ channel: "../admin" }));
			expect(bad.status).toBe(404);
			expect(catalog.searchProductCards).not.toHaveBeenCalled();
		});

		it("product detail: 404 for unknown slug, upstream errors hide Saleor text", async () => {
			catalog.getProductDetail.mockResolvedValueOnce({ ok: true, value: { product: null } });
			const missing = await productRoute.GET(
				request("/catalog/products/nope"),
				params({ ...CH, slug: "nope" }),
			);
			expect(missing.status).toBe(404);

			catalog.getProductDetail.mockResolvedValueOnce({
				ok: false,
				error: { kind: "upstream", message: "Saleor said: internal host 10.0.0.1" },
			});
			const down = await productRoute.GET(request("/catalog/products/x"), params({ ...CH, slug: "x" }));
			expect(down.status).toBe(502);
			expect(await down.text()).not.toContain("10.0.0.1");
		});

		it("categories and store info", async () => {
			catalog.listCategoryTree.mockResolvedValueOnce({ ok: true, value: { categories: { edges: [] } } });
			const cats = await categoriesRoute.GET(request("/catalog/categories"), params(CH));
			expect(await cats.json()).toEqual({ categories: [], more: false });
			const store = await storeRoute.GET(request("/store"), params(CH));
			expect(store.status).toBe(200);
			expect(await store.json()).toMatchObject({ url: "https://shop.example" });
		});

		it("rate limit per IP", async () => {
			catalog.listCategoryTree.mockResolvedValue({ ok: true, value: { categories: { edges: [] } } });
			const fixed = () =>
				new Request(`${BASE}/catalog/categories`, {
					headers: { "sec-fetch-site": "same-origin", "cf-connecting-ip": "198.51.100.77" },
				});
			let last = 200;
			for (let i = 0; i < 121; i++) last = (await categoriesRoute.GET(fixed(), params(CH))).status;
			expect(last).toBe(429);
		});
	});

	describe("cart", () => {
		it("GET returns the visitor's cart without the checkout id", async () => {
			session.loadCurrentCart.mockResolvedValueOnce({ ok: true, value: visitorCart(2) });
			const res = await cartRoute.GET(request("/cart"), params(CH));
			expect(res.status).toBe(200);
			expect(res.headers.get("cache-control")).toBe("no-store");
			const text = await res.text();
			expect(text).not.toContain("Q2hlY2tvdXQ6c2VjcmV0");
			expect(JSON.parse(text)).toMatchObject({ empty: false, itemCount: 2, total: 900 });
		});

		it("GET with no cart is an empty cart", async () => {
			session.loadCurrentCart.mockResolvedValueOnce({ ok: true, value: null });
			const res = await cartRoute.GET(request("/cart"), params(CH));
			expect(await res.json()).toMatchObject({ empty: true, lines: [] });
		});

		it("POST adds a line from a same-origin JSON request", async () => {
			session.readCartId.mockResolvedValue("Q2hlY2tvdXQ6c2VjcmV0");
			session.addToCurrentCart.mockResolvedValueOnce({ ok: true, value: visitorCart(1) });
			const res = await cartRoute.POST(
				request("/cart", {
					method: "POST",
					headers: JSON_HEADERS,
					body: '{"variantId":"var_0","quantity":2}',
				}),
				params(CH),
			);
			expect(res.status).toBe(200);
			expect(session.addToCurrentCart).toHaveBeenCalledWith("default-channel", {
				variantId: "var_0",
				quantity: 2,
			});
			expect(revalidatePath).toHaveBeenCalled();
		});

		it("POST quantity defaults to 1; unknown fields and non-JSON are rejected", async () => {
			session.readCartId.mockResolvedValue("");
			session.addToCurrentCart.mockResolvedValue({ ok: true, value: visitorCart(1) });
			await cartRoute.POST(
				request("/cart", { method: "POST", headers: JSON_HEADERS, body: '{"variantId":"var_0"}' }),
				params(CH),
			);
			expect(session.addToCurrentCart).toHaveBeenCalledWith("default-channel", {
				variantId: "var_0",
				quantity: 1,
			});

			const extra = await cartRoute.POST(
				request("/cart", {
					method: "POST",
					headers: JSON_HEADERS,
					body: '{"variantId":"v","checkoutId":"x"}',
				}),
				params(CH),
			);
			expect(extra.status).toBe(400);

			const form = await cartRoute.POST(
				request("/cart", {
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: "variantId=v",
				}),
				params(CH),
			);
			expect(form.status).toBe(415);
			expect(session.addToCurrentCart).toHaveBeenCalledTimes(1);
		});

		it("cross-origin and same-site writes are 403 and never reach the cart", async () => {
			const cases: Array<Record<string, string>> = [
				{ "sec-fetch-site": "cross-site" },
				{ "sec-fetch-site": "same-site" },
				{ "sec-fetch-site": "same-origin", origin: "https://evil.example" },
			];
			for (const headers of cases) {
				const res = await cartRoute.POST(
					request("/cart", {
						method: "POST",
						headers: { ...JSON_HEADERS, ...headers },
						body: '{"variantId":"v"}',
					}),
					params(CH),
				);
				expect(res.status).toBe(403);
			}
			const noMeta = new Request(`${BASE}/cart`, {
				method: "POST",
				headers: { ...JSON_HEADERS, "cf-connecting-ip": "192.0.2.1" },
				body: '{"variantId":"v"}',
			});
			expect((await cartRoute.POST(noMeta, params(CH))).status).toBe(403);
			expect(session.addToCurrentCart).not.toHaveBeenCalled();
		});

		it("service errors map to 400 with the path", async () => {
			session.readCartId.mockResolvedValue("");
			session.addToCurrentCart.mockResolvedValueOnce({
				ok: false,
				error: { kind: "invalid_input", path: "$.quantity", reason: "too many" },
			});
			const res = await cartRoute.POST(
				request("/cart", { method: "POST", headers: JSON_HEADERS, body: '{"variantId":"v","quantity":100}' }),
				params(CH),
			);
			expect(res.status).toBe(400);
			expect(await res.json()).toEqual({
				error: { code: "invalid_input", message: "too many", path: "$.quantity" },
			});
		});

		it("writes are limited per cart as well as per IP", async () => {
			session.readCartId.mockResolvedValue("Q2hlY2tvdXQ6b25lLWNhcnQ");
			session.setCurrentCartLineQuantity.mockResolvedValue({ ok: true, value: visitorCart(1) });
			let last = 200;
			for (let i = 0; i < 31; i++) {
				// a different IP each time: only the per-cart budget can stop it
				last = (
					await lineRoute.PATCH(
						request("/cart/lines/line_0", { method: "PATCH", headers: JSON_HEADERS, body: '{"quantity":1}' }),
						params({ ...CH, lineId: "line_0" }),
					)
				).status;
			}
			expect(last).toBe(429);
		});

		it("PATCH and DELETE change only the cookie cart's line", async () => {
			session.readCartId.mockResolvedValue("Q2hlY2tvdXQ6c2VjcmV0");
			session.setCurrentCartLineQuantity.mockResolvedValue({ ok: true, value: visitorCart(1) });
			const patched = await lineRoute.PATCH(
				request("/cart/lines/line_0", { method: "PATCH", headers: JSON_HEADERS, body: '{"quantity":3}' }),
				params({ ...CH, lineId: "line_0" }),
			);
			expect(patched.status).toBe(200);
			expect(session.setCurrentCartLineQuantity).toHaveBeenLastCalledWith("default-channel", {
				lineId: "line_0",
				quantity: 3,
			});

			const deleted = await lineRoute.DELETE(
				request("/cart/lines/line_0", { method: "DELETE" }),
				params({ ...CH, lineId: "line_0" }),
			);
			expect(deleted.status).toBe(200);
			expect(session.setCurrentCartLineQuantity).toHaveBeenLastCalledWith("default-channel", {
				lineId: "line_0",
				quantity: 0,
			});

			const crossDelete = await lineRoute.DELETE(
				request("/cart/lines/line_0", { method: "DELETE", headers: { "sec-fetch-site": "cross-site" } }),
				params({ ...CH, lineId: "line_0" }),
			);
			expect(crossDelete.status).toBe(403);
		});
	});

	describe("checkout hand-off", () => {
		it("redirects a non-empty cart to checkout and an empty one to the cart page", async () => {
			session.loadCurrentCart.mockResolvedValueOnce({ ok: true, value: visitorCart(1) });
			const go = await checkoutRoute.GET(request("/checkout"), params(CH));
			expect(go.status).toBe(303);
			expect(go.headers.get("location")).toBe("/checkout?checkout=Q2hlY2tvdXQ6c2VjcmV0");

			session.loadCurrentCart.mockResolvedValueOnce({ ok: true, value: null });
			const empty = await checkoutRoute.GET(request("/checkout"), params(CH));
			expect(empty.headers.get("location")).toBe("/default-channel/cart");
		});

		it("a cross-site navigation is refused", async () => {
			const res = await checkoutRoute.GET(
				request("/checkout", { headers: { "sec-fetch-site": "cross-site" } }),
				params(CH),
			);
			expect(res.status).toBe(403);
			expect(session.loadCurrentCart).not.toHaveBeenCalled();
		});
	});
});
