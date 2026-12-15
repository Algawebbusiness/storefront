/**
 * UCP checkout routes end to end (M3, spec PR 7): POST / GET / PUT / cancel
 * through `withUcpOperation` (negotiation, auth, scope) and the commerce core,
 * against an in-memory Saleor. Every response is validated against the
 * vendored schemas of the negotiated release.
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
const { POST: create } = await import("@/app/api/ucp/rest/checkout-sessions/route");
const { GET: get, PUT: put } = await import("@/app/api/ucp/rest/checkout-sessions/[id]/route");
const { POST: cancel } = await import("@/app/api/ucp/rest/checkout-sessions/[id]/cancel/route");
const { _resetPlatformProfileCache } = await import("@/lib/channels/ucp/platform-profile");
const { _resetStore } = await import("@/lib/store");
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");
const { acquireLock, checkoutCompletionLockKey } = await import("@/lib/commerce/identity/idempotency");
const { CART, CHECKOUT, DISCOUNT, FULFILLMENT } = await import("@/lib/channels/ucp/registry");

const KEY_A = "test-key-a-0123456789";
const KEY_B = "test-key-b-0123456789";
const PROFILE_URL = "https://platform.example/profile.json";
const V1 = "UHJvZHVjdFZhcmlhbnQ6NDI=";
const V2 = "UHJvZHVjdFZhcmlhbnQ6NDM=";
const SOLD_OUT = "UHJvZHVjdFZhcmlhbnQ6OTk=";
const ZASILKOVNA = "U2hpcHBpbmdNZXRob2Q6MQ==";

type Json = Record<string, any>;

function profile(version: string, extensions = true) {
	return {
		ucp: {
			version,
			services: {},
			payment_handlers: {},
			capabilities: {
				[CHECKOUT]: [{ version }],
				...(extensions && {
					[FULFILLMENT]: [{ version, extends: CHECKOUT }],
					[DISCOUNT]: [{ version, extends: [CART, CHECKOUT] }],
				}),
				[CART]: [{ version }],
			},
		},
	};
}

function serve(version: string, extensions = true) {
	vi.mocked(safeFetch).mockImplementation(
		async () =>
			new Response(JSON.stringify(profile(version, extensions)), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
	);
}

function request(method: string, path: string, body?: unknown, key = KEY_A): Request {
	return new Request(`https://shop.example/api/ucp/rest${path}`, {
		method,
		headers: {
			"UCP-Agent": `profile="${PROFILE_URL}"`,
			Authorization: `Bearer ${key}`,
			"Idempotency-Key": crypto.randomUUID(),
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

function expectCheckoutValid(version: string, body: Json) {
	for (const schema of [
		"schemas/shopping/checkout.json",
		"schemas/shopping/fulfillment.json#/$defs/dev.ucp.shopping.checkout",
		"schemas/shopping/discount.json#/$defs/dev.ucp.shopping.checkout",
	]) {
		expect(validateUcp(version, schema, body).errors, schema).toBe("");
	}
}

const DESTINATION = {
	id: "dest_1",
	street_address: "Náměstí 1",
	address_locality: "Brno",
	postal_code: "602 00",
	address_country: "CZ",
};

function createBody(extra: Json = {}) {
	return {
		line_items: [{ item: { id: V1 }, quantity: 2 }],
		buyer: { email: "jana@example.cz", first_name: "Jana", last_name: "Nováková" },
		fulfillment: {
			methods: [{ type: "shipping", destinations: [DESTINATION], selected_destination_id: "dest_1" }],
		},
		...extra,
	};
}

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

describe.each([["2026-08-25"], ["2026-04-08"]])("UCP %s checkout lifecycle", (version) => {
	beforeEach(() => serve(version));

	it("POST creates a bound checkout with destination and options (201)", async () => {
		const { status, body } = await call(create(request("POST", "/checkout-sessions", createBody())));
		expect(status).toBe(201);
		expectCheckoutValid(version, body);
		expect(body.ucp.version).toBe(version);
		expect(Object.keys(body.ucp.capabilities).sort()).toEqual([CHECKOUT, DISCOUNT, FULFILLMENT].sort());
		expect(body.status).toBe("incomplete");
		expect(body.currency).toBe("CZK");
		expect(body.line_items[0]).toMatchObject({ item: { id: V1, price: 45000 }, quantity: 2 });
		expect(body.buyer).toEqual({ email: "jana@example.cz", first_name: "Jana", last_name: "Nováková" });
		const method = body.fulfillment.methods[0];
		expect(method.selected_destination_id).toBe("dest_1");
		expect(method.destinations[0]).toMatchObject({ id: "dest_1", address_country: "CZ", first_name: "Jana" });
		expect(method.groups[0].options.map((o: Json) => o.id)).toContain(ZASILKOVNA);
		expect(body.messages.map((m: Json) => m.path)).toEqual([
			"$.fulfillment.methods[0].groups[0].selected_option_id",
		]);
		expect(body.links.map((l: Json) => l.type)).toEqual(["terms_of_service", "privacy_policy"]);
		// Bound to the creating agent.
		const stored = saleor.current.checkouts.get(body.id)!;
		expect(stored.metadata.get("ucp.agent_id")).toMatch(/^legacy-bearer:/);
	});

	it("PUT selects the option, applies a code case-insensitively and becomes ready_for_complete", async () => {
		const created = (await call(create(request("POST", "/checkout-sessions", createBody())))).body;
		const update = {
			id: created.id,
			line_items: created.line_items.map((l: Json) => ({
				id: l.id,
				item: { id: l.item.id },
				quantity: l.quantity,
			})),
			buyer: created.buyer,
			fulfillment: {
				methods: [
					{
						id: "method_1",
						type: "shipping",
						line_item_ids: [created.line_items[0].id],
						selected_destination_id: "dest_1",
						groups: [{ id: "group_1", selected_option_id: ZASILKOVNA }],
					},
				],
			},
			discounts: { codes: ["jaro10"] },
		};
		const { status, body } = await call(
			put(request("PUT", `/checkout-sessions/${created.id}`, update), params(created.id)),
		);
		expect(status).toBe(200);
		expectCheckoutValid(version, body);
		expect(body.status).toBe("ready_for_complete");
		expect(body.messages).toBeUndefined();
		expect(body.fulfillment.methods[0].id).toBe("method_1");
		expect(body.fulfillment.methods[0].groups[0].selected_option_id).toBe(ZASILKOVNA);
		expect(body.discounts).toEqual({
			codes: ["jaro10"],
			applied: [{ code: "JARO10", title: "Sleva 10 %", amount: 9000 }],
		});
		const totals = Object.fromEntries(body.totals.map((t: Json) => [t.type, t.amount]));
		expect(totals).toMatchObject({ subtotal: 90000, discount: -9000, fulfillment: 7900, total: 88900 });
		const sum = body.totals
			.filter((t: Json) => t.type !== "total")
			.reduce((a: number, t: Json) => a + t.amount, 0);
		expect(sum).toBe(totals.total);

		// GET returns the same state, ids echoed from UCP state.
		const read = await call(get(request("GET", `/checkout-sessions/${created.id}`), params(created.id)));
		expectCheckoutValid(version, read.body);
		expect(read.body.fulfillment.methods[0].id).toBe("method_1");
		expect(read.body.discounts.codes).toEqual(["jaro10"]);
	});

	it("PUT diffs line items: update quantity, add a new item, drop a missing one", async () => {
		const created = (await call(create(request("POST", "/checkout-sessions", createBody())))).body;
		const update = { line_items: [{ item: { id: V2 }, quantity: 3 }] };
		const { body } = await call(
			put(request("PUT", `/checkout-sessions/${created.id}`, update), params(created.id)),
		);
		expectCheckoutValid(version, body);
		expect(body.line_items).toHaveLength(1);
		expect(body.line_items[0]).toMatchObject({ item: { id: V2 }, quantity: 3 });
		// Fulfillment omitted → unchanged.
		expect(body.fulfillment.methods[0].selected_destination_id).toBe("dest_1");

		const again = await call(
			put(
				request("PUT", `/checkout-sessions/${created.id}`, {
					line_items: [{ id: body.line_items[0].id, item: { id: V2 }, quantity: 5 }],
				}),
				params(created.id),
			),
		);
		expect(again.body.line_items[0]).toMatchObject({ id: body.line_items[0].id, quantity: 5 });
	});

	it("PUT over stock leaves the checkout as is with an out_of_stock error", async () => {
		const created = (await call(create(request("POST", "/checkout-sessions", createBody())))).body;
		const update = { line_items: [{ id: created.line_items[0].id, item: { id: V1 }, quantity: 9000 }] };
		const { status, body } = await call(
			put(request("PUT", `/checkout-sessions/${created.id}`, update), params(created.id)),
		);
		expect(status).toBe(200);
		expectCheckoutValid(version, body);
		expect(body.ucp.status).toBe("success");
		expect(body.line_items[0].quantity).toBe(2);
		expect(body.messages).toContainEqual(
			expect.objectContaining({
				type: "error",
				code: "out_of_stock",
				path: "$.line_items",
				severity: "recoverable",
			}),
		);
	});

	it("rejected codes become warnings; a second code is refused (Saleor holds one voucher)", async () => {
		const created = (await call(create(request("POST", "/checkout-sessions", createBody())))).body;
		const update = {
			line_items: [{ item: { id: V1 }, quantity: 2 }],
			discounts: { codes: ["NOPE", "JARO10", "LETO20"] },
		};
		const { body } = await call(
			put(request("PUT", `/checkout-sessions/${created.id}`, update), params(created.id)),
		);
		expectCheckoutValid(version, body);
		expect(body.messages).toEqual([
			expect.objectContaining({
				type: "warning",
				code: "discount_code_invalid",
				path: "$.discounts.codes[0]",
			}),
			expect.objectContaining({
				type: "warning",
				code: "discount_code_combination_disallowed",
				path: "$.discounts.codes[2]",
			}),
			expect.objectContaining({
				type: "error",
				path: "$.fulfillment.methods[0].groups[0].selected_option_id",
			}),
		]);
		expect(body.discounts.applied).toEqual([{ code: "JARO10", title: "Sleva 10 %", amount: 9000 }]);

		const cleared = await call(
			put(
				request("PUT", `/checkout-sessions/${created.id}`, { ...update, discounts: { codes: [] } }),
				params(created.id),
			),
		);
		expect(cleared.body.discounts).toEqual({ codes: [], applied: [] });
		expect(cleared.body.totals.find((t: Json) => t.type === "discount")).toBeUndefined();
	});

	it("an unknown destination selection is rejected at its path", async () => {
		const created = (await call(create(request("POST", "/checkout-sessions", createBody())))).body;
		const update = {
			line_items: [{ item: { id: V1 }, quantity: 2 }],
			fulfillment: { methods: [{ type: "shipping", selected_destination_id: "dest_other" }] },
		};
		const { body } = await call(
			put(request("PUT", `/checkout-sessions/${created.id}`, update), params(created.id)),
		);
		expect(body.messages[0]).toMatchObject({
			type: "error",
			severity: "recoverable",
			path: "$.fulfillment.methods[0].selected_destination_id",
		});
	});

	it("cancel is idempotent; a canceled checkout refuses updates at $.status", async () => {
		const created = (await call(create(request("POST", "/checkout-sessions", createBody())))).body;
		const first = await call(
			cancel(request("POST", `/checkout-sessions/${created.id}/cancel`), params(created.id)),
		);
		expect(first.status).toBe(200);
		expectCheckoutValid(version, first.body);
		expect(first.body.status).toBe("canceled");
		expect(first.body.continue_url).toBeUndefined();

		const second = await call(
			cancel(request("POST", `/checkout-sessions/${created.id}/cancel`), params(created.id)),
		);
		expect(second.body).toMatchObject({ id: created.id, status: "canceled" });

		const update = { line_items: [{ item: { id: V1 }, quantity: 3 }] };
		const refused = await call(
			put(request("PUT", `/checkout-sessions/${created.id}`, update), params(created.id)),
		);
		expect(refused.body.status).toBe("canceled");
		expect(refused.body.line_items[0].quantity).toBe(2);
		expect(refused.body.messages[0]).toMatchObject({ code: "checkout_canceled", path: "$.status" });
	});
});

describe("UCP checkout routes — errors, ownership, guards", () => {
	beforeEach(() => serve("2026-08-25"));

	it("create with a sold-out item → 200 error_response with out_of_stock", async () => {
		const body = { line_items: [{ item: { id: SOLD_OUT }, quantity: 1 }] };
		const res = await call(create(request("POST", "/checkout-sessions", body)));
		expect(res.status).toBe(200);
		expect(validateUcp("2026-08-25", "schemas/common/types/error_response.json", res.body).errors).toBe("");
		expect(res.body.ucp.status).toBe("error");
		expect(res.body.messages[0]).toMatchObject({
			code: "out_of_stock",
			path: "$.line_items",
			severity: "unrecoverable",
		});
	});

	it("create with an unknown item → item_unavailable", async () => {
		const body = { line_items: [{ item: { id: "UHJvZHVjdFZhcmlhbnQ6MA==" }, quantity: 1 }] };
		const res = await call(create(request("POST", "/checkout-sessions", body)));
		expect(res.body.messages[0]).toMatchObject({ code: "item_unavailable", path: "$.line_items" });
	});

	it("create with a malformed body → error_response naming the member", async () => {
		const res = await call(
			create(request("POST", "/checkout-sessions", { line_items: [{ item: { id: V1 }, quantity: 0 }] })),
		);
		expect(res.status).toBe(200);
		expect(res.body.messages[0]).toMatchObject({ code: "invalid_input", path: "$.line_items[0].quantity" });
		expect(saleor.current.calls).not.toContain("ProtocolCheckoutCreate");
	});

	it("another agent cannot read, update or cancel the checkout (not_found)", async () => {
		const created = (await call(create(request("POST", "/checkout-sessions", createBody())))).body;
		for (const res of [
			get(request("GET", `/checkout-sessions/${created.id}`, undefined, KEY_B), params(created.id)),
			put(request("PUT", `/checkout-sessions/${created.id}`, createBody(), KEY_B), params(created.id)),
			cancel(
				request("POST", `/checkout-sessions/${created.id}/cancel`, undefined, KEY_B),
				params(created.id),
			),
		]) {
			const { body } = await call(res);
			expect(body.ucp.status).toBe("error");
			expect(body.messages[0]).toMatchObject({ code: "not_found", severity: "unrecoverable" });
		}
		expect(saleor.current.checkouts.get(created.id)!.metadata.has("commerce.canceled_at")).toBe(false);
	});

	it("an update while a completion holds the checkout is refused with complete_in_progress", async () => {
		const created = (await call(create(request("POST", "/checkout-sessions", createBody())))).body;
		await acquireLock(checkoutCompletionLockKey(created.id));
		const update = { line_items: [{ item: { id: V1 }, quantity: 3 }] };
		const { body } = await call(
			put(request("PUT", `/checkout-sessions/${created.id}`, update), params(created.id)),
		);
		expect(body.status).toBe("complete_in_progress");
		expect(body.line_items[0].quantity).toBe(2);
		expect(body.messages[0]).toMatchObject({ code: "invalid_state", severity: "recoverable" });
		const canceled = await call(
			cancel(request("POST", `/checkout-sessions/${created.id}/cancel`), params(created.id)),
		);
		expect(canceled.body.status).toBe("complete_in_progress");
	});

	it("cancel requires an Idempotency-Key", async () => {
		const created = (await call(create(request("POST", "/checkout-sessions", createBody())))).body;
		const req = request("POST", `/checkout-sessions/${created.id}/cancel`);
		req.headers.delete("Idempotency-Key");
		const res = await call(cancel(req, params(created.id)));
		expect(res.status).toBe(400);
		expect(res.body.code).toBe("idempotency_key_required");
	});

	it("without the fulfillment extension the checkout escalates to the storefront", async () => {
		serve("2026-08-25", false);
		const res = await call(create(request("POST", "/checkout-sessions", createBody())));
		expect(res.status).toBe(201);
		expect(res.body.fulfillment).toBeUndefined();
		expect(res.body.status).toBe("requires_escalation");
		expect(res.body.continue_url).toMatch(/^https:\/\/shop\.example\.cz\/checkout\?id=/);
	});
});
