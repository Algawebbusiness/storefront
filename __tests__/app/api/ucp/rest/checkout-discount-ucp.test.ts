/**
 * UCP discount extension (`dev.ucp.shopping.discount`) on checkout (M3, spec
 * PR 9). It replaces the custom `/carts/{id}/loyalty` routes: codes are sent
 * in `discounts.codes` on create/PUT, applied as Saleor vouchers and reported
 * in `discounts.applied` and as a negative `discount` total.
 *
 * Mirrors the upstream conformance suite's `shopping/discount` semantics:
 * case-insensitive matching, rejected codes reported in messages with the
 * price unchanged, `codes: []` clearing, a new set replacing the old one, a
 * client-supplied `applied[]` ignored, and fixed-amount codes.
 *
 * Saleor holds one voucher per checkout, so a second code is refused
 * (`discount_code_combination_disallowed`); see checkout-sessions-ucp.test.ts.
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
const { PUT: put } = await import("@/app/api/ucp/rest/checkout-sessions/[id]/route");
const { _resetPlatformProfileCache } = await import("@/lib/channels/ucp/platform-profile");
const { _resetStore } = await import("@/lib/store");
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");
const { CART, CHECKOUT, DISCOUNT, FULFILLMENT } = await import("@/lib/channels/ucp/registry");

const KEY = "test-key-a-0123456789";
const PROFILE_URL = "https://platform.example/profile.json";
const V1 = "UHJvZHVjdFZhcmlhbnQ6NDI="; // 450 Kč

type Json = Record<string, any>;

function serve(version: string, discount = true) {
	const profile = {
		ucp: {
			version,
			services: {},
			payment_handlers: {},
			capabilities: {
				[CHECKOUT]: [{ version }],
				[FULFILLMENT]: [{ version, extends: CHECKOUT }],
				...(discount && { [DISCOUNT]: [{ version, extends: [CART, CHECKOUT] }] }),
			},
		},
	};
	vi.mocked(safeFetch).mockImplementation(
		async () =>
			new Response(JSON.stringify(profile), { status: 200, headers: { "Content-Type": "application/json" } }),
	);
}

function request(method: string, path: string, body: unknown): Request {
	return new Request(`https://shop.example/api/ucp/rest${path}`, {
		method,
		headers: {
			"UCP-Agent": `profile="${PROFILE_URL}"`,
			Authorization: `Bearer ${KEY}`,
			"Idempotency-Key": crypto.randomUUID(),
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});
}

async function call(res: Promise<Response>): Promise<Json> {
	return (await (await res).json()) as Json;
}

const LINES = [{ item: { id: V1 }, quantity: 2 }]; // subtotal 900 Kč

async function newCheckout(): Promise<Json> {
	return call(create(request("POST", "/checkout-sessions", { line_items: LINES })));
}

function applyCodes(checkout: Json, discounts: Json): Promise<Json> {
	return call(
		put(request("PUT", `/checkout-sessions/${checkout.id}`, { line_items: LINES, discounts }), {
			params: Promise.resolve({ id: String(checkout.id) }),
		}),
	);
}

const totalOf = (body: Json, type: string) => body.totals.find((t: Json) => t.type === type)?.amount;
const discountTotals = (body: Json) => body.totals.filter((t: Json) => t.type === "discount");
const appliedCodes = (body: Json) => (body.discounts?.applied ?? []).map((a: Json) => a.code);

function expectValid(version: string, body: Json) {
	for (const schema of [
		"schemas/shopping/checkout.json",
		"schemas/shopping/discount.json#/$defs/dev.ucp.shopping.checkout",
	]) {
		expect(validateUcp(version, schema, body).errors, schema).toBe("");
	}
	// checkout.md "Verification": the signed non-total entries sum to the total.
	const sum = body.totals
		.filter((t: Json) => t.type !== "total")
		.reduce((acc: number, t: Json) => acc + Number(t.amount), 0);
	expect(sum).toBe(totalOf(body, "total"));
}

beforeEach(() => {
	saleor.current = createFakeSaleor();
	vi.stubEnv("UCP_ENABLED", "true");
	vi.stubEnv("AGENT_API_KEYS", KEY);
	vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example.cz");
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

describe.each([["2026-08-25"], ["2026-04-08"]])("UCP %s discount extension", (version) => {
	beforeEach(() => serve(version));

	it("a valid code lowers the total by a negative discount entry and is listed as applied", async () => {
		const base = await newCheckout();
		expect(discountTotals(base)).toEqual([]);
		const body = await applyCodes(base, { codes: ["JARO10"] });
		expectValid(version, body);
		expect(totalOf(body, "subtotal")).toBe(90000);
		expect(discountTotals(body)).toEqual([expect.objectContaining({ type: "discount", amount: -9000 })]);
		expect(totalOf(body, "total")).toBe(totalOf(base, "total") - 9000);
		expect(body.discounts).toEqual({
			codes: ["JARO10"],
			applied: [{ code: "JARO10", title: "Sleva 10 %", amount: 9000 }],
		});
	});

	it("codes match case-insensitively", async () => {
		const body = await applyCodes(await newCheckout(), { codes: ["jArO10"] });
		expectValid(version, body);
		expect(appliedCodes(body).map((c: string) => c.toUpperCase())).toEqual(["JARO10"]);
		expect(discountTotals(body)).toHaveLength(1);
		// The submitted code is echoed as sent.
		expect(body.discounts.codes).toEqual(["jArO10"]);
	});

	it("an unknown code is reported in messages and changes neither the discount nor the total", async () => {
		const base = await newCheckout();
		const body = await applyCodes(base, { codes: ["INVALID_CODE"] });
		expectValid(version, body);
		expect(discountTotals(body)).toEqual([]);
		expect(totalOf(body, "total")).toBe(totalOf(base, "total"));
		expect(appliedCodes(body)).toEqual([]);
		expect(body.messages).toContainEqual(
			expect.objectContaining({
				type: "warning",
				code: "discount_code_invalid",
				path: "$.discounts.codes[0]",
			}),
		);
	});

	it("with one valid and one invalid code only the valid one applies", async () => {
		const body = await applyCodes(await newCheckout(), { codes: ["JARO10", "INVALID_CODE"] });
		expectValid(version, body);
		expect(appliedCodes(body)).toEqual(["JARO10"]);
		// Saleor holds one voucher: trying the second code would replace the
		// first, so it is refused as a combination without being looked up.
		expect(body.messages).toContainEqual(
			expect.objectContaining({
				type: "warning",
				code: "discount_code_combination_disallowed",
				path: "$.discounts.codes[1]",
			}),
		);

		// Invalid first: it is reported as invalid and the valid one still applies.
		const swapped = await applyCodes(await newCheckout(), { codes: ["INVALID_CODE", "JARO10"] });
		expect(appliedCodes(swapped)).toEqual(["JARO10"]);
		expect(swapped.messages).toContainEqual(
			expect.objectContaining({ code: "discount_code_invalid", path: "$.discounts.codes[0]" }),
		);
	});

	it("codes: [] removes the discount", async () => {
		const applied = await applyCodes(await newCheckout(), { codes: ["JARO10"] });
		const cleared = await applyCodes(applied, { codes: [] });
		expectValid(version, cleared);
		expect(discountTotals(cleared)).toEqual([]);
		expect(cleared.discounts).toEqual({ codes: [], applied: [] });
		expect(saleor.current.checkouts.get(applied.id)!.voucherCode).toBeNull();
	});

	it("a new code set replaces the previous one", async () => {
		const first = await applyCodes(await newCheckout(), { codes: ["JARO10"] });
		const replaced = await applyCodes(first, { codes: ["LETO20"] });
		expectValid(version, replaced);
		expect(appliedCodes(replaced)).toEqual(["LETO20"]);
		expect(discountTotals(replaced)).toEqual([expect.objectContaining({ amount: -18000 })]);
	});

	it("a client-supplied applied[] is ignored: the price comes from codes[] alone", async () => {
		const clean = await applyCodes(await newCheckout(), { codes: ["JARO10"] });
		const injected = await applyCodes(await newCheckout(), {
			codes: ["JARO10"],
			applied: [
				{
					code: "__INJECT__",
					title: "injected",
					amount: 10_000_000,
					allocations: [{ path: "subtotal", amount: 10_000_000 }],
				},
			],
		});
		expect(totalOf(injected, "total")).toBe(totalOf(clean, "total"));
		expect(appliedCodes(injected)).toEqual(["JARO10"]);
	});

	it("a fixed-amount code takes its amount off", async () => {
		const body = await applyCodes(await newCheckout(), { codes: ["SLEVA100"] });
		expectValid(version, body);
		expect(body.discounts.applied).toEqual([{ code: "SLEVA100", title: "Sleva 100 Kč", amount: 10000 }]);
		expect(discountTotals(body)).toEqual([expect.objectContaining({ amount: -10000 })]);
	});

	it("codes sent on create are applied", async () => {
		const body = await call(
			create(request("POST", "/checkout-sessions", { line_items: LINES, discounts: { codes: ["LETO20"] } })),
		);
		expectValid(version, body);
		expect(appliedCodes(body)).toEqual(["LETO20"]);
	});
});

describe("without the discount extension", () => {
	beforeEach(() => serve("2026-08-25", false));

	it("discounts are neither applied nor rendered", async () => {
		const base = await newCheckout();
		expect(base.ucp.capabilities[DISCOUNT]).toBeUndefined();
		const body = await applyCodes(base, { codes: ["JARO10"] });
		expect(body.discounts).toBeUndefined();
		expect(discountTotals(body)).toEqual([]);
		expect(saleor.current.calls).not.toContain("ProtocolCheckoutAddPromoCode");
	});
});
