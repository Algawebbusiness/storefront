/**
 * UCP cart routes end to end (M4, spec PR 10): POST /carts, GET / PUT
 * /carts/{id}, POST /carts/{id}/cancel and cart-to-checkout conversion
 * (`cart_id` on create checkout), through `withUcpOperation` and the commerce
 * core against an in-memory Saleor. Every cart is validated against the
 * vendored schemas of the negotiated release.
 *
 * Replaces the custom cart API tests (carts, cart-ownership, the line
 * sub-route ownership tests and the SEC-06 line-add-under-lock case).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeSaleor, type FakeSaleor } from "../../../../lib/channels/ucp/fake-saleor";
import { validateUcp } from "../../../../lib/protocols/ucp/validate-ucp";

const saleor: { current: FakeSaleor } = { current: createFakeSaleor() };

vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: vi.fn((q: string, v?: Record<string, unknown>) => saleor.current.query(q, v)),
	getDefaultChannel: () => "default-channel",
}));

vi.mock("@/lib/commerce/identity/outbound-fetch", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/commerce/identity/outbound-fetch")>();
	return { ...real, safeFetch: vi.fn() };
});

const { safeFetch } = await import("@/lib/commerce/identity/outbound-fetch");
const { POST: createCart } = await import("@/app/api/ucp/rest/carts/route");
const { GET: getCart, PUT: putCart } = await import("@/app/api/ucp/rest/carts/[id]/route");
const { POST: cancelCart } = await import("@/app/api/ucp/rest/carts/[id]/cancel/route");
const { POST: createCheckout } = await import("@/app/api/ucp/rest/checkout-sessions/route");
const { GET: getCheckout, PUT: putCheckout } =
	await import("@/app/api/ucp/rest/checkout-sessions/[id]/route");
const { POST: cancelCheckout } = await import("@/app/api/ucp/rest/checkout-sessions/[id]/cancel/route");
const { _resetPlatformProfileCache } = await import("@/lib/channels/ucp/platform-profile");
const { _resetStore } = await import("@/lib/store");
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");
const { acquireLock, checkoutCompletionLockKey } = await import("@/lib/commerce/identity/idempotency");
const { CART, CHECKOUT, DISCOUNT, FULFILLMENT } = await import("@/lib/channels/ucp/registry");

const KEY_A = "test-key-a-0123456789";
const KEY_B = "test-key-b-0123456789";
const PROFILE_URL = "https://platform.example/profile.json";
const V1 = "UHJvZHVjdFZhcmlhbnQ6NDI="; // 450 Kč
const V2 = "UHJvZHVjdFZhcmlhbnQ6NDM="; // 250 Kč
const SOLD_OUT = "UHJvZHVjdFZhcmlhbnQ6OTk=";

type Json = Record<string, any>;

function serve(version: string, { cart = true } = {}) {
	const profile = {
		ucp: {
			version,
			services: {},
			payment_handlers: {},
			capabilities: {
				[CHECKOUT]: [{ version }],
				[FULFILLMENT]: [{ version, extends: CHECKOUT }],
				[DISCOUNT]: [{ version, extends: [CART, CHECKOUT] }],
				...(cart && { [CART]: [{ version }] }),
			},
		},
	};
	vi.mocked(safeFetch).mockImplementation(
		async () =>
			new Response(JSON.stringify(profile), { status: 200, headers: { "Content-Type": "application/json" } }),
	);
}

function request(
	method: string,
	path: string,
	body?: unknown,
	{ key = KEY_A, idempotency = true }: { key?: string; idempotency?: boolean } = {},
): Request {
	return new Request(`https://shop.example/api/ucp/rest${path}`, {
		method,
		headers: {
			"UCP-Agent": `profile="${PROFILE_URL}"`,
			Authorization: `Bearer ${key}`,
			...(idempotency && { "Idempotency-Key": crypto.randomUUID() }),
			...(body !== undefined && { "Content-Type": "application/json" }),
		},
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function call(res: Promise<Response>): Promise<{ status: number; body: Json }> {
	const r = await res;
	return { status: r.status, body: (await r.json()) as Json };
}

function expectCartValid(version: string, body: Json) {
	for (const schema of [
		"schemas/shopping/cart.json",
		"schemas/shopping/discount.json#/$defs/dev.ucp.shopping.cart",
	]) {
		expect(validateUcp(version, schema, body).errors, schema).toBe("");
	}
	const sum = body.totals
		.filter((t: Json) => t.type !== "total")
		.reduce((acc: number, t: Json) => acc + Number(t.amount), 0);
	expect(sum).toBe(body.totals.find((t: Json) => t.type === "total").amount);
}

function expectCheckoutValid(version: string, body: Json) {
	for (const schema of [
		"schemas/shopping/checkout.json",
		"schemas/shopping/fulfillment.json#/$defs/dev.ucp.shopping.checkout",
		"schemas/shopping/discount.json#/$defs/dev.ucp.shopping.checkout",
	]) {
		expect(validateUcp(version, schema, body).errors, schema).toBe("");
	}
}

const ERROR_RESPONSE: Record<string, string> = {
	"2026-08-25": "schemas/common/types/error_response.json",
	"2026-04-08": "schemas/shopping/types/error_response.json",
};

function expectNotFound(version: string, res: { status: number; body: Json }) {
	expect(res.status).toBe(200);
	expect(validateUcp(version, ERROR_RESPONSE[version]!, res.body).errors).toBe("");
	expect(res.body.id).toBeUndefined();
	expect(res.body.messages[0]).toMatchObject({ code: "not_found", severity: "unrecoverable" });
}

const DESTINATION = {
	id: "dest_1",
	street_address: "Náměstí 1",
	address_locality: "Brno",
	postal_code: "602 00",
	address_country: "CZ",
};
const SHIPPING = {
	methods: [{ type: "shipping", destinations: [DESTINATION], selected_destination_id: "dest_1" }],
};

const cartBody = (extra: Json = {}) => ({
	line_items: [{ item: { id: V1 }, quantity: 2 }],
	buyer: { email: "jana@example.cz", first_name: "Jana" },
	...extra,
});

async function newCart(extra: Json = {}, key = KEY_A): Promise<Json> {
	const res = await call(createCart(request("POST", "/carts", cartBody(extra), { key })));
	expect(res.status).toBe(201);
	return res.body;
}

function convert(cartId: string, extra: Json = {}, key = KEY_A) {
	return call(createCheckout(request("POST", "/checkout-sessions", { cart_id: cartId, ...extra }, { key })));
}

const totalOf = (body: Json, type: string) => body.totals.find((t: Json) => t.type === type)?.amount;

beforeEach(() => {
	saleor.current = createFakeSaleor();
	vi.stubEnv("UCP_ENABLED", "true");
	vi.stubEnv("AGENT_API_KEYS", `${KEY_A},${KEY_B}`);
	vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example.cz");
	vi.stubEnv("UCP_CONFORMANCE_MODE", "");
	_resetPlatformProfileCache();
	_resetStore();
	_resetLimitBuckets();
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe.each([["2026-08-25"], ["2026-04-08"]])("UCP %s cart", (version) => {
	beforeEach(() => serve(version));

	it("POST /carts creates a bound cart with estimated totals and a continue_url (201)", async () => {
		const { status, body } = await call(createCart(request("POST", "/carts", cartBody())));
		expect(status).toBe(201);
		expectCartValid(version, body);
		expect(body.ucp).toMatchObject({ version, status: "success" });
		expect(Object.keys(body.ucp.capabilities).sort()).toEqual([CART, DISCOUNT].sort());
		expect(body.currency).toBe("CZK");
		expect(body.line_items[0]).toMatchObject({ item: { id: V1, price: 45000 }, quantity: 2 });
		expect(totalOf(body, "subtotal")).toBe(90000);
		expect(body.buyer).toEqual({ email: "jana@example.cz", first_name: "Jana" });
		expect(body.continue_url).toMatch(/^https:\/\/shop\.example\.cz\//);
		expect(body.discounts).toEqual({ codes: [], applied: [] });
		// No checkout lifecycle on a cart.
		for (const member of ["status", "fulfillment", "payment", "order"]) expect(body[member]).toBeUndefined();
		expect(body.messages).toBeUndefined();
		const stored = saleor.current.checkouts.get(body.id)!;
		expect(stored.metadata.get("ucp.agent_id")).toMatch(/^legacy-bearer:/);
		expect(stored.metadata.get("ucp.cart")).toBeTruthy();
	});

	it("GET returns the cart; PUT replaces lines, buyer and codes", async () => {
		const cart = await newCart();
		const got = await call(getCart(request("GET", `/carts/${cart.id}`), params(cart.id)));
		expect(got.status).toBe(200);
		expectCartValid(version, got.body);
		expect(got.body).toMatchObject({ id: cart.id, line_items: cart.line_items, totals: cart.totals });

		const put = await call(
			putCart(
				request("PUT", `/carts/${cart.id}`, {
					line_items: [{ item: { id: V2 }, quantity: 3 }],
					buyer: { email: "petr@example.cz" },
					discounts: { codes: ["jaro10"] },
				}),
				params(cart.id),
			),
		);
		expect(put.status).toBe(200);
		expectCartValid(version, put.body);
		expect(put.body.line_items).toHaveLength(1);
		expect(put.body.line_items[0]).toMatchObject({ item: { id: V2 }, quantity: 3 });
		expect(totalOf(put.body, "subtotal")).toBe(75000);
		expect(totalOf(put.body, "discount")).toBe(-7500);
		expect(put.body.discounts.applied.map((a: Json) => a.code)).toEqual(["JARO10"]);
		expect(put.body.buyer.email).toBe("petr@example.cz");

		const cleared = await call(
			putCart(
				request("PUT", `/carts/${cart.id}`, {
					line_items: [{ item: { id: V2 }, quantity: 3 }],
					discounts: { codes: [] },
				}),
				params(cart.id),
			),
		);
		expect(cleared.body.discounts).toEqual({ codes: [], applied: [] });
		expect(totalOf(cleared.body, "total")).toBe(75000);
	});

	it("a rejected code is reported and the price stays", async () => {
		const cart = await newCart({ discounts: { codes: ["NEPLATI"] } });
		expectCartValid(version, cart);
		expect(cart.messages).toEqual([
			expect.objectContaining({
				type: "warning",
				code: "discount_code_invalid",
				path: "$.discounts.codes[0]",
			}),
		]);
		expect(totalOf(cart, "total")).toBe(90000);
	});

	it("create with only unavailable items → error_response, no cart", async () => {
		const res = await call(
			createCart(request("POST", "/carts", { line_items: [{ item: { id: SOLD_OUT }, quantity: 1 }] })),
		);
		expect(res.status).toBe(200);
		expect(validateUcp(version, ERROR_RESPONSE[version]!, res.body).errors).toBe("");
		expect(res.body.messages[0]).toMatchObject({ code: "out_of_stock", severity: "unrecoverable" });
		expect(saleor.current.checkouts.size).toBe(0);
	});

	it("an invalid PUT body comes back as the unchanged cart with a recoverable error", async () => {
		const cart = await newCart();
		const res = await call(
			putCart(request("PUT", `/carts/${cart.id}`, { line_items: "nope" }), params(cart.id)),
		);
		expect(res.status).toBe(200);
		expectCartValid(version, res.body);
		expect(res.body.line_items).toEqual(cart.line_items);
		expect(res.body.messages[0]).toMatchObject({ code: "invalid_input", severity: "recoverable" });
	});

	it("cancel returns the cart as it was; afterwards the cart is not_found", async () => {
		const cart = await newCart();
		const canceled = await call(cancelCart(request("POST", `/carts/${cart.id}/cancel`), params(cart.id)));
		expect(canceled.status).toBe(200);
		expectCartValid(version, canceled.body);
		expect(canceled.body).toMatchObject({ id: cart.id, line_items: cart.line_items });

		expectNotFound(version, await call(getCart(request("GET", `/carts/${cart.id}`), params(cart.id))));
		expectNotFound(
			version,
			await call(putCart(request("PUT", `/carts/${cart.id}`, cartBody()), params(cart.id))),
		);
		expectNotFound(
			version,
			await call(cancelCart(request("POST", `/carts/${cart.id}/cancel`), params(cart.id))),
		);
		// Nor can it be converted any more.
		expectNotFound(version, await convert(cart.id));
	});

	it("cancel requires an Idempotency-Key", async () => {
		const cart = await newCart();
		const res = await cancelCart(
			request("POST", `/carts/${cart.id}/cancel`, undefined, { idempotency: false }),
			params(cart.id),
		);
		expect(res.status).toBe(400);
		expect(((await res.json()) as Json).code).toBe("idempotency_key_required");
		expect((await call(getCart(request("GET", `/carts/${cart.id}`), params(cart.id)))).body.id).toBe(cart.id);
	});

	it("another agent cannot read, update, cancel or convert the cart (not_found)", async () => {
		const cart = await newCart();
		const opts = { key: KEY_B };
		expectNotFound(
			version,
			await call(getCart(request("GET", `/carts/${cart.id}`, undefined, opts), params(cart.id))),
		);
		expectNotFound(
			version,
			await call(putCart(request("PUT", `/carts/${cart.id}`, cartBody(), opts), params(cart.id))),
		);
		expectNotFound(
			version,
			await call(cancelCart(request("POST", `/carts/${cart.id}/cancel`, undefined, opts), params(cart.id))),
		);
		expectNotFound(version, await convert(cart.id, {}, KEY_B));
		// The owner's cart is untouched.
		const got = await call(getCart(request("GET", `/carts/${cart.id}`), params(cart.id)));
		expect(got.body.line_items).toEqual(cart.line_items);
	});

	it("an unconverted cart is not a checkout session", async () => {
		const cart = await newCart();
		expectNotFound(
			version,
			await call(getCheckout(request("GET", `/checkout-sessions/${cart.id}`), params(cart.id))),
		);
		expectNotFound(
			version,
			await call(putCheckout(request("PUT", `/checkout-sessions/${cart.id}`, cartBody()), params(cart.id))),
		);
		expectNotFound(
			version,
			await call(cancelCheckout(request("POST", `/checkout-sessions/${cart.id}/cancel`), params(cart.id))),
		);
		expect((await call(getCart(request("GET", `/carts/${cart.id}`), params(cart.id)))).body.id).toBe(cart.id);
	});

	it("a checkout session is not a cart", async () => {
		const checkout = await call(createCheckout(request("POST", "/checkout-sessions", cartBody())));
		const id = String(checkout.body.id);
		expectNotFound(version, await call(getCart(request("GET", `/carts/${id}`), params(id))));
		expectNotFound(version, await call(putCart(request("PUT", `/carts/${id}`, cartBody()), params(id))));
		expectNotFound(version, await convert(id));
	});

	it("conversion: the cart's contents win, the checkout is the cart, a second conversion returns it (200)", async () => {
		const cart = await newCart({ discounts: { codes: ["JARO10"] } });
		const first = await convert(cart.id, {
			// Overlapping members are ignored in favour of the cart.
			line_items: [{ item: { id: V2 }, quantity: 9 }],
			buyer: { email: "jiny@example.cz" },
			fulfillment: SHIPPING,
		});
		expect(first.status).toBe(201);
		expectCheckoutValid(version, first.body);
		expect(first.body.id).toBe(cart.id);
		expect(first.body.line_items).toHaveLength(1);
		expect(first.body.line_items[0]).toMatchObject({ item: { id: V1 }, quantity: 2 });
		expect(first.body.buyer).toEqual({ email: "jana@example.cz", first_name: "Jana" });
		// Discount codes carry forward.
		expect(first.body.discounts.applied.map((a: Json) => a.code)).toEqual(["JARO10"]);
		// Fulfillment is the checkout's own.
		expect(first.body.fulfillment.methods[0].selected_destination_id).toBe("dest_1");

		const second = await convert(cart.id);
		expect(second.status).toBe(200);
		expectCheckoutValid(version, second.body);
		expect(second.body.id).toBe(cart.id);
		expect(saleor.current.checkouts.size).toBe(1);
	});

	it("after conversion the cart reflects checkout changes; canceling the cart keeps the checkout", async () => {
		const cart = await newCart();
		const checkout = (await convert(cart.id)).body;
		const updated = await call(
			putCheckout(
				request("PUT", `/checkout-sessions/${checkout.id}`, {
					line_items: [{ item: { id: V1 }, quantity: 5 }],
				}),
				params(checkout.id),
			),
		);
		expect(updated.body.line_items[0].quantity).toBe(5);

		const seen = await call(getCart(request("GET", `/carts/${cart.id}`), params(cart.id)));
		expectCartValid(version, seen.body);
		expect(seen.body.line_items[0].quantity).toBe(5);

		const canceled = await call(cancelCart(request("POST", `/carts/${cart.id}/cancel`), params(cart.id)));
		expect(canceled.body.line_items[0].quantity).toBe(5);
		expectNotFound(version, await call(getCart(request("GET", `/carts/${cart.id}`), params(cart.id))));

		const still = await call(
			getCheckout(request("GET", `/checkout-sessions/${checkout.id}`), params(checkout.id)),
		);
		expect(still.body).toMatchObject({ id: checkout.id, status: expect.any(String) });
		expect(still.body.status).not.toBe("canceled");
	});

	it("a completed checkout's cart is gone", async () => {
		const cart = await newCart();
		await convert(cart.id);
		// Saleor deletes a checkout once it becomes an order.
		saleor.current.checkouts.delete(cart.id);
		expectNotFound(version, await call(getCart(request("GET", `/carts/${cart.id}`), params(cart.id))));
	});

	it("SEC-06: while the checkout is being completed the cart cannot change", async () => {
		const cart = await newCart();
		await convert(cart.id);
		expect(await acquireLock(checkoutCompletionLockKey(cart.id))).toBe(true);
		const before = saleor.current.calls.length;

		const put = await call(
			putCart(
				request("PUT", `/carts/${cart.id}`, { line_items: [{ item: { id: V1 }, quantity: 100 }] }),
				params(cart.id),
			),
		);
		expect(put.status).toBe(200);
		expectCartValid(version, put.body);
		expect(put.body.line_items[0].quantity).toBe(2);
		expect(put.body.messages[0]).toMatchObject({ code: "invalid_state" });

		const canceled = await call(cancelCart(request("POST", `/carts/${cart.id}/cancel`), params(cart.id)));
		expect(canceled.body.messages[0]).toMatchObject({ code: "invalid_state" });

		const conversion = await convert(cart.id);
		expect(conversion.body.status).toBe("complete_in_progress");

		const mutations = saleor.current.calls
			.slice(before)
			.filter((op) => !op.startsWith("ProtocolCheckoutById"));
		expect(mutations).toEqual([]);
		expect((await call(getCart(request("GET", `/carts/${cart.id}`), params(cart.id)))).body.id).toBe(cart.id);
	});

	it("an invalid cart_id is refused as invalid_input at $.cart_id", async () => {
		const res = await convert("has space");
		expect(res.status).toBe(200);
		expect(res.body.messages[0]).toMatchObject({ code: "invalid_input", path: "$.cart_id" });
		expect(saleor.current.checkouts.size).toBe(0);
	});
});

describe("UCP cart transport", () => {
	it("a platform that does not negotiate the cart capability gets capabilities_incompatible", async () => {
		serve("2026-08-25", { cart: false });
		const { status, body } = await call(createCart(request("POST", "/carts", cartBody())));
		expect(status).toBe(200);
		expect(body.id).toBeUndefined();
		expect(body.messages[0]).toMatchObject({ code: "capabilities_incompatible", severity: "unrecoverable" });
		expect(saleor.current.checkouts.size).toBe(0);
	});

	it("404 when UCP is disabled", async () => {
		serve("2026-08-25");
		vi.stubEnv("UCP_ENABLED", "false");
		expect((await createCart(request("POST", "/carts", cartBody()))).status).toBe(404);
	});

	it("401 without credentials", async () => {
		serve("2026-08-25");
		const req = new Request("https://shop.example/api/ucp/rest/carts", {
			method: "POST",
			headers: { "UCP-Agent": `profile="${PROFILE_URL}"`, "Content-Type": "application/json" },
			body: JSON.stringify(cartBody()),
		});
		const res = await createCart(req);
		expect(res.status).toBe(401);
		expect(((await res.json()) as Json).code).toBe("unauthorized");
		expect(res.headers.get("WWW-Authenticate")).toMatch(
			/^Bearer realm="https?:\/\/[^"/]+", resource_metadata="https?:\/\/[^"/]+\/\.well-known\/oauth-protected-resource\/api\/ucp\/rest"$/,
		);
		expect(saleor.current.checkouts.size).toBe(0);
	});

	it("503 when Saleor is unreachable", async () => {
		serve("2026-08-25");
		const { saleorQuery } = await import("@/lib/commerce/saleor/client");
		vi.mocked(saleorQuery).mockResolvedValueOnce({
			ok: false,
			error: { kind: "network", message: "connect ECONNREFUSED" },
		} as never);
		const res = await createCart(request("POST", "/carts", cartBody()));
		expect(res.status).toBe(503);
	});
});
