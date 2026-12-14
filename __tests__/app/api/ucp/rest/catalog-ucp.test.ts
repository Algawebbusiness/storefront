/**
 * UCP catalog routes end to end (M4, spec PR 11): POST /catalog/search,
 * /catalog/lookup and /catalog/product through `withUcpOperation` and the
 * commerce core against an in-memory Saleor catalog, for both releases.
 * Every response is validated against the vendored schemas; the lookup and
 * search cases mirror the upstream conformance suite's shopping/catalog
 * tests (envelope, integer prices, cursor round trip, dedup + `inputs`
 * correlation, `request_too_large`, requested variant first).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	C_WREATHS,
	createFakeCatalog,
	type FakeCatalog,
	P_CANDLE,
	P_UNPRICED,
	P_WREATH,
	V_BIG_GREEN,
	V_CANDLE,
	V_SMALL_GREEN,
	V_SMALL_RED,
} from "../../../../lib/channels/ucp/fake-catalog";
import { validateUcp } from "../../../../lib/protocols/ucp/validate-ucp";

const saleor: { current: FakeCatalog } = { current: createFakeCatalog() };

vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: vi.fn((q: string, v?: Record<string, unknown>) => saleor.current.query(q, v)),
	getDefaultChannel: () => "default-channel",
}));

vi.mock("@/lib/commerce/identity/outbound-fetch", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/commerce/identity/outbound-fetch")>();
	return { ...real, safeFetch: vi.fn() };
});

const { safeFetch } = await import("@/lib/commerce/identity/outbound-fetch");
const { POST: search } = await import("@/app/api/ucp/rest/catalog/search/route");
const { POST: lookup } = await import("@/app/api/ucp/rest/catalog/lookup/route");
const { POST: getProduct } = await import("@/app/api/ucp/rest/catalog/product/route");
const { _resetPlatformProfileCache } = await import("@/lib/channels/ucp/platform-profile");
const { _resetStore } = await import("@/lib/store");
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");
const { _resetChannelCurrencyCache } = await import("@/lib/commerce/services/catalog");
const { CATALOG_LOOKUP, CATALOG_SEARCH, CHECKOUT } = await import("@/lib/channels/ucp/registry");

const KEY = "test-key-a-0123456789";
const PROFILE_URL = "https://platform.example/profile.json";

type Json = Record<string, any>;

function serve(version: string, capabilities: string[] = [CATALOG_SEARCH, CATALOG_LOOKUP]) {
	const profile = {
		ucp: {
			version,
			services: {},
			payment_handlers: {},
			capabilities: Object.fromEntries(capabilities.map((c) => [c, [{ version }]])),
		},
	};
	vi.mocked(safeFetch).mockImplementation(
		async () =>
			new Response(JSON.stringify(profile), { status: 200, headers: { "Content-Type": "application/json" } }),
	);
}

function request(path: string, body: unknown, { auth = true } = {}): Request {
	return new Request(`https://shop.example/api/ucp/rest${path}`, {
		method: "POST",
		headers: {
			"UCP-Agent": `profile="${PROFILE_URL}"`,
			...(auth && { Authorization: `Bearer ${KEY}` }),
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});
}

async function call(res: Promise<Response>): Promise<{ status: number; body: Json }> {
	const r = await res;
	return { status: r.status, body: (await r.json()) as Json };
}

const doSearch = (body: unknown) => call(search(request("/catalog/search", body)));
const doLookup = (body: unknown) => call(lookup(request("/catalog/lookup", body)));
const doProduct = (body: unknown) => call(getProduct(request("/catalog/product", body)));

const ERROR_RESPONSE: Record<string, string> = {
	"2026-08-25": "schemas/common/types/error_response.json",
	"2026-04-08": "schemas/shopping/types/error_response.json",
};

function expectValid(version: string, def: string, body: Json) {
	expect(validateUcp(version, def, body).errors, def).toBe("");
}

const searchCalls = () => saleor.current.calls.filter((c) => c.op === "ProtocolCatalogSearch");
const variantIds = (product: Json) => product.variants.map((v: Json) => v.id);

beforeEach(() => {
	saleor.current = createFakeCatalog();
	vi.stubEnv("UCP_ENABLED", "true");
	vi.stubEnv("AGENT_API_KEYS", KEY);
	vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example.cz");
	vi.stubEnv("UCP_MAX_LOOKUP_IDS", "");
	_resetPlatformProfileCache();
	_resetStore();
	_resetLimitBuckets();
	_resetChannelCurrencyCache();
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe.each([["2026-08-25"], ["2026-04-08"]])("UCP %s catalog search", (version) => {
	const SEARCH_RESPONSE = "schemas/shopping/catalog_search.json#/$defs/search_response";
	beforeEach(() => serve(version));

	it("answers 200 with the ucp envelope and products with integer prices", async () => {
		const { status, body } = await doSearch({ query: "věnec" });
		expect(status).toBe(200);
		expectValid(version, SEARCH_RESPONSE, body);
		expect(body.ucp).toMatchObject({ version, status: "success" });
		expect(Object.keys(body.ucp.capabilities)).toEqual([CATALOG_SEARCH]);
		expect(body.products).toHaveLength(1);
		const [wreath] = body.products;
		expect(wreath).toMatchObject({
			id: P_WREATH,
			handle: "venec-jarni",
			title: "Věnec jarní",
			description: { plain: "Věnec jarní z Brna." },
			url: "https://shop.example.cz/default-channel/products/venec-jarni",
			categories: [{ value: "Věnce", taxonomy: "merchant" }],
			price_range: { min: { amount: 25000, currency: "CZK" }, max: { amount: 45000, currency: "CZK" } },
			media: [{ type: "image", url: "https://media.example/venec-jarni.jpg", alt_text: "Věnec jarní" }],
			options: [
				{ name: "Velikost", values: [{ label: "Velký" }, { label: "Malý" }] },
				{ name: "Barva", values: [{ label: "Zelená" }, { label: "Červená" }] },
			],
		});
		expect(variantIds(wreath)).toEqual([V_BIG_GREEN, V_SMALL_GREEN, V_SMALL_RED]);
		expect(wreath.variants[0]).toMatchObject({
			title: "Velký / Zelená",
			price: { amount: 45000, currency: "CZK" },
			availability: { available: true, status: "in_stock" },
			options: [
				{ name: "Velikost", label: "Velký" },
				{ name: "Barva", label: "Zelená" },
			],
			url: `https://shop.example.cz/default-channel/products/venec-jarni?variant=${encodeURIComponent(V_BIG_GREEN)}`,
		});
		expect(wreath.variants[2].availability).toEqual({ available: false, status: "out_of_stock" });
		for (const variant of wreath.variants) expect(Number.isInteger(variant.price.amount)).toBe(true);
	});

	it("cursor pagination: a next page names a cursor, and the cursor is accepted", async () => {
		const first = await doSearch({ filters: { categories: ["Doplňky"] }, pagination: { limit: 1 } });
		expectValid(version, SEARCH_RESPONSE, first.body);
		expect(first.body.pagination).toMatchObject({ has_next_page: true, total_count: 3 });
		expect(typeof first.body.pagination.cursor).toBe("string");

		const second = await doSearch({
			filters: { categories: ["Doplňky"] },
			pagination: { limit: 1, cursor: first.body.pagination.cursor },
		});
		expectValid(version, SEARCH_RESPONSE, second.body);
		expect(second.body.products[0].id).toBe(P_CANDLE);

		const last = await doSearch({
			filters: { categories: ["Doplňky"] },
			pagination: { limit: 5, cursor: second.body.pagination.cursor },
		});
		expect(last.body.pagination.has_next_page).toBe(false);
		expect(last.body.pagination.cursor).toBeUndefined();
		// The product without a price is never served.
		expect(last.body.products.map((p: Json) => p.id)).not.toContain(P_UNPRICED);
	});

	it("page size: 10 by default, at most 50", async () => {
		await doSearch({ query: "a" });
		await doSearch({ query: "a", pagination: { limit: 500 } });
		expect(searchCalls().map((c) => c.vars.first)).toEqual([10, 50]);
	});

	it("filters.categories accepts the category name, its slug or its id; an unknown one matches nothing", async () => {
		for (const value of ["Věnce", "vence", C_WREATHS]) {
			const { body } = await doSearch({ filters: { categories: [value] } });
			expect(
				body.products.map((p: Json) => p.id),
				value,
			).toEqual([P_WREATH]);
		}
		const before = searchCalls().length;
		const { status, body } = await doSearch({ query: "věnec", filters: { categories: ["Nábytek"] } });
		expect(status).toBe(200);
		expectValid(version, SEARCH_RESPONSE, body);
		expect(body).toMatchObject({ products: [], pagination: { has_next_page: false, total_count: 0 } });
		expect(searchCalls()).toHaveLength(before);
	});

	it("filters.price is minor units: Saleor gets the channel's major units, variants outside are left out", async () => {
		const { body } = await doSearch({ query: "věnec", filters: { price: { min: 25500, max: 30000 } } });
		expectValid(version, SEARCH_RESPONSE, body);
		expect(searchCalls().at(-1)!.vars.filter).toMatchObject({ price: { gte: 255, lte: 300 } });
		expect(variantIds(body.products[0])).toEqual([V_SMALL_RED]);
	});

	it("a request without a query or filters is 400 invalid_request", async () => {
		for (const bad of [
			{},
			{ query: "  " },
			{ query: "a", pagination: { limit: 0 } },
			{ filters: { price: { min: "x" } } },
		]) {
			const { status, body } = await doSearch(bad);
			expect(status, JSON.stringify(bad)).toBe(400);
			expect(body.code).toBe("invalid_request");
		}
		expect(searchCalls()).toHaveLength(0);
	});
});

describe.each([["2026-08-25"], ["2026-04-08"]])("UCP %s catalog lookup", (version) => {
	const LOOKUP_RESPONSE = "schemas/shopping/catalog_lookup.json#/$defs/lookup_response";
	beforeEach(() => serve(version));

	it("dedupes ids, returns a product once and correlates every variant with its inputs", async () => {
		const missing = "ucp-conformance-unknown-0123456789abcdef";
		const { status, body } = await doLookup({ ids: [P_WREATH, P_WREATH, V_SMALL_GREEN, missing] });
		expect(status).toBe(200);
		expectValid(version, LOOKUP_RESPONSE, body);
		expect(Object.keys(body.ucp.capabilities)).toEqual([CATALOG_LOOKUP]);
		expect(body.products.map((p: Json) => p.id)).toEqual([P_WREATH]);
		// The requested variant is exact, and the product id features it.
		expect(body.products[0].variants).toEqual([
			expect.objectContaining({
				id: V_SMALL_GREEN,
				inputs: [
					{ id: V_SMALL_GREEN, match: "exact" },
					{ id: P_WREATH, match: "featured" },
				],
			}),
		]);
		expect(body.messages).toEqual([{ type: "info", code: "not_found", content: missing }]);
	});

	it("a product id alone resolves to one featured variant", async () => {
		const { body } = await doLookup({ ids: [P_WREATH] });
		expectValid(version, LOOKUP_RESPONSE, body);
		expect(body.products[0].variants).toEqual([
			expect.objectContaining({ id: V_BIG_GREEN, inputs: [{ id: P_WREATH, match: "featured" }] }),
		]);
		expect(body.messages).toBeUndefined();
	});

	it("variant ids of two products and a handle resolve in one call", async () => {
		const { body } = await doLookup({ ids: [V_SMALL_RED, V_CANDLE, "svicka", V_BIG_GREEN] });
		expectValid(version, LOOKUP_RESPONSE, body);
		expect(body.products.map((p: Json) => p.id)).toEqual([P_WREATH, P_CANDLE]);
		expect(variantIds(body.products[0])).toEqual([V_SMALL_RED, V_BIG_GREEN]);
		expect(body.products[1].variants[0].inputs).toEqual([
			{ id: V_CANDLE, match: "exact" },
			{ id: "svicka", match: "featured" },
		]);
		expect(saleor.current.calls.filter((c) => c.op === "ProtocolCatalogLookup")).toHaveLength(1);
	});

	it("unknown identifiers answer 200 with no products; another Saleor type is not queried as a product", async () => {
		const { status, body } = await doLookup({ ids: [C_WREATHS, "nic-takoveho"] });
		expect(status).toBe(200);
		expectValid(version, LOOKUP_RESPONSE, body);
		expect(body.products).toEqual([]);
		expect(body.messages.map((m: Json) => m.content)).toEqual([C_WREATHS, "nic-takoveho"]);
	});

	it("a batch over the limit is 400 request_too_large (UCP_MAX_LOOKUP_IDS, default 50)", async () => {
		const ids = (n: number) => Array.from({ length: n }, (_, i) => `unknown-${i}`);
		const over = await doLookup({ ids: ids(51) });
		expect(over.status).toBe(400);
		expect(over.body.code).toBe("request_too_large");
		expect((await doLookup({ ids: ids(50) })).status).toBe(200);

		vi.stubEnv("UCP_MAX_LOOKUP_IDS", "3");
		expect((await doLookup({ ids: ids(4) })).status).toBe(400);
		expect((await doLookup({ ids: ids(3) })).status).toBe(200);
	});

	it("filters apply after resolution", async () => {
		const priced = await doLookup({ ids: [P_WREATH, P_CANDLE], filters: { price: { max: 10000 } } });
		expectValid(version, LOOKUP_RESPONSE, priced.body);
		expect(priced.body.products.map((p: Json) => p.id)).toEqual([P_CANDLE]);

		const byCategory = await doLookup({ ids: [P_WREATH, P_CANDLE], filters: { categories: ["vence"] } });
		expect(byCategory.body.products.map((p: Json) => p.id)).toEqual([P_WREATH]);
	});

	it("malformed requests are 400 invalid_request", async () => {
		for (const bad of [{}, { ids: [] }, { ids: "x" }, { ids: [""] }, { ids: [1] }]) {
			const { status, body } = await doLookup(bad);
			expect(status, JSON.stringify(bad)).toBe(400);
			expect(body.code).toBe("invalid_request");
		}
	});
});

describe.each([["2026-08-25"], ["2026-04-08"]])("UCP %s get product", (version) => {
	const PRODUCT_RESPONSE = "schemas/shopping/catalog_lookup.json#/$defs/get_product_response";
	beforeEach(() => serve(version));

	it("by product id: every variant, the featured one first, its options selected", async () => {
		const { status, body } = await doProduct({ id: P_WREATH });
		expect(status).toBe(200);
		expectValid(version, PRODUCT_RESPONSE, body);
		expect(Object.keys(body.ucp.capabilities)).toEqual([CATALOG_LOOKUP]);
		expect(variantIds(body.product)).toEqual([V_BIG_GREEN, V_SMALL_GREEN, V_SMALL_RED]);
		expect(body.product.selected).toEqual([
			{ name: "Velikost", label: "Velký" },
			{ name: "Barva", label: "Zelená" },
		]);
		// Availability relative to Velký + Zelená.
		expect(body.product.options).toEqual([
			{
				name: "Velikost",
				values: [
					{ label: "Velký", available: true, exists: true },
					{ label: "Malý", available: true, exists: true },
				],
			},
			{
				name: "Barva",
				values: [
					{ label: "Zelená", available: true, exists: true },
					{ label: "Červená", available: false, exists: false },
				],
			},
		]);
	});

	it("by variant id: the requested variant comes first and fixes the selection", async () => {
		const { body } = await doProduct({ id: V_SMALL_RED, selected: [{ name: "Velikost", label: "Velký" }] });
		expectValid(version, PRODUCT_RESPONSE, body);
		expect(body.product.variants[0].id).toBe(V_SMALL_RED);
		expect(body.product.selected).toEqual([
			{ name: "Velikost", label: "Malý" },
			{ name: "Barva", label: "Červená" },
		]);
	});

	it("selected narrows the variants; option values report available and exists", async () => {
		const { body } = await doProduct({ id: P_WREATH, selected: [{ name: "Velikost", label: "Malý" }] });
		expectValid(version, PRODUCT_RESPONSE, body);
		expect(variantIds(body.product)).toEqual([V_SMALL_GREEN, V_SMALL_RED]);
		expect(body.product.selected).toEqual([{ name: "Velikost", label: "Malý" }]);
		const barva = body.product.options.find((o: Json) => o.name === "Barva");
		expect(barva.values).toEqual([
			{ label: "Zelená", available: true, exists: true },
			{ label: "Červená", available: false, exists: true },
		]);
	});

	it("relaxation drops options from the end of preferences first", async () => {
		const selected = [
			{ name: "Velikost", label: "Velký" },
			{ name: "Barva", label: "Červená" },
		];
		const bySize = await doProduct({ id: P_WREATH, selected, preferences: ["Velikost", "Barva"] });
		expectValid(version, PRODUCT_RESPONSE, bySize.body);
		expect(bySize.body.product.selected).toEqual([{ name: "Velikost", label: "Velký" }]);
		expect(variantIds(bySize.body.product)).toEqual([V_BIG_GREEN]);

		const byColor = await doProduct({ id: P_WREATH, selected, preferences: ["Barva", "Velikost"] });
		expect(byColor.body.product.selected).toEqual([{ name: "Barva", label: "Červená" }]);
		expect(variantIds(byColor.body.product)).toEqual([V_SMALL_RED]);

		// Without preferences the last selection goes first.
		const none = await doProduct({ id: P_WREATH, selected });
		expect(none.body.product.selected).toEqual([{ name: "Velikost", label: "Velký" }]);
	});

	it("an unknown, unpriced or filtered-out product is an error_response not_found", async () => {
		for (const req of [
			{ id: "ucp-conformance-unknown-x" },
			{ id: P_UNPRICED },
			{ id: P_WREATH, filters: { price: { max: 100 } } },
			{ id: P_WREATH, filters: { categories: ["doplnky"] } },
		]) {
			const { status, body } = await doProduct(req);
			expect(status, JSON.stringify(req)).toBe(200);
			expectValid(version, ERROR_RESPONSE[version]!, body);
			expect(body.ucp.status).toBe("error");
			expect(body.messages[0]).toMatchObject({ type: "error", code: "not_found", severity: "unrecoverable" });
		}
	});

	it("malformed requests are 400 invalid_request", async () => {
		for (const bad of [
			{},
			{ id: "" },
			{
				id: P_WREATH,
				selected: [
					{ name: "Barva", label: "Zelená" },
					{ name: "Barva", label: "Červená" },
				],
			},
			{ id: P_WREATH, selected: [{ name: "Barva" }] },
		]) {
			const { status, body } = await doProduct(bad);
			expect(status, JSON.stringify(bad)).toBe(400);
			expect(body.code).toBe("invalid_request");
		}
	});
});

describe("UCP catalog transport", () => {
	it("a platform without the catalog capabilities gets capabilities_incompatible", async () => {
		serve("2026-08-25", [CHECKOUT]);
		for (const [route, path, body] of [
			[search, "/catalog/search", { query: "a" }],
			[lookup, "/catalog/lookup", { ids: [P_WREATH] }],
			[getProduct, "/catalog/product", { id: P_WREATH }],
		] as const) {
			const res = await call(route(request(path, body)));
			expect(res.status).toBe(200);
			expect(res.body.messages[0].code, path).toBe("capabilities_incompatible");
		}
		expect(saleor.current.calls).toHaveLength(0);
	});

	it("lookup alone is enough for lookup and get product", async () => {
		serve("2026-08-25", [CATALOG_LOOKUP]);
		expect((await doLookup({ ids: [P_WREATH] })).body.products).toHaveLength(1);
		expect((await doSearch({ query: "a" })).body.messages[0].code).toBe("capabilities_incompatible");
	});

	it("401 without credentials", async () => {
		serve("2026-08-25");
		const res = await search(request("/catalog/search", { query: "a" }, { auth: false }));
		expect(res.status).toBe(401);
	});

	it("503 when Saleor is unreachable", async () => {
		serve("2026-08-25");
		const { saleorQuery } = await import("@/lib/commerce/saleor/client");
		vi.mocked(saleorQuery).mockResolvedValueOnce({ ok: false, error: "connect ECONNREFUSED" } as never);
		expect((await search(request("/catalog/search", { query: "a" }))).status).toBe(503);
	});
});
