/**
 * UCP MCP binding at `/api/ucp/mcp` (M7, spec PR 16): `tools/list` is the 13
 * tools of `mcp.openrpc.json`, and `tools/call` runs the same operation
 * pipeline as `/api/ucp/rest` (negotiation, auth, idempotency, `runGuarded`,
 * commerce core) against an in-memory Saleor, for both UCP releases and both
 * MCP eras. Business outcomes are JSON-RPC results whose `structuredContent`
 * validates against the vendored schemas; protocol errors are JSON-RPC errors
 * carrying the HTTP status (overview, "Error Handling").
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeCatalog, type FakeCatalog } from "../../../../lib/channels/ucp/fake-catalog";
import { createFakeSaleor, type FakeSaleor } from "../../../../lib/channels/ucp/fake-saleor";
import { validateUcp } from "../../../../lib/protocols/ucp/validate-ucp";
import {
	legacyRequest,
	MODERN_REVISION,
	modernMeta,
	modernRequest,
	readJsonRpc,
	type JsonRpcResponse,
} from "../../../../mcp-server/jsonrpc-helpers";

const fakes: { saleor: FakeSaleor; catalog: FakeCatalog } = {
	saleor: createFakeSaleor(),
	catalog: createFakeCatalog(),
};

vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: vi.fn((q: string, v?: Record<string, unknown>) =>
		/(?:query|mutation)\s+ProtocolCatalog/.test(q) ? fakes.catalog.query(q, v) : fakes.saleor.query(q, v),
	),
	getDefaultChannel: () => "default-channel",
}));

vi.mock("@/lib/commerce/identity/outbound-fetch", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/commerce/identity/outbound-fetch")>();
	return { ...real, safeFetch: vi.fn() };
});

vi.mock("@/lib/channels/shared/payment", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/channels/shared/payment")>();
	return { ...real, processStripePayment: vi.fn() };
});

const { safeFetch } = await import("@/lib/commerce/identity/outbound-fetch");
const { processStripePayment } = await import("@/lib/channels/shared/payment");
const { POST, GET } = await import("@/app/api/ucp/mcp/route");
const { _resetPlatformProfileCache } = await import("@/lib/channels/ucp/platform-profile");
const { _resetStore } = await import("@/lib/store");
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");
const { _resetEnvRegistryCache } = await import("@/lib/commerce/identity/registry");
const { publishedSigningKeys } = await import("@/lib/channels/shared/signing");
const { contentDigestHeader, signMessage, verifyMessage } = await import("@/lib/http/http-signatures");
const { CART, CATALOG_LOOKUP, CATALOG_SEARCH, CHECKOUT, DISCOUNT, FULFILLMENT, ORDER } =
	await import("@/lib/channels/ucp/registry");

const URL_MCP = "https://shop.example/api/ucp/mcp";
const KEY_A = "test-key-a-0123456789";
const KEY_B = "test-key-b-0123456789";
const PROFILE_URL = "https://platform.example/profile.json";
const V1 = "UHJvZHVjdFZhcmlhbnQ6NDI="; // 450 Kč
const ZASILKOVNA = "U2hpcHBpbmdNZXRob2Q6MQ==";

type Json = Record<string, any>;
type Era = "modern" | "legacy";

const ERROR_RESPONSE: Record<string, string> = {
	"2026-08-25": "schemas/common/types/error_response.json",
	"2026-04-08": "schemas/shopping/types/error_response.json",
};

function openrpcToolNames(version: string): string[] {
	const file = join(
		process.cwd(),
		`src/lib/channels/ucp/v${version}/schemas/services/shopping/mcp.openrpc.json`,
	);
	return (JSON.parse(readFileSync(file, "utf8")) as { methods: Array<{ name: string }> }).methods.map(
		(m) => m.name,
	);
}

function profile(version: string, extra: Json = {}) {
	return {
		ucp: {
			version,
			services: {},
			payment_handlers: {},
			capabilities: {
				[CHECKOUT]: [{ version }],
				[FULFILLMENT]: [{ version, extends: CHECKOUT }],
				[DISCOUNT]: [{ version, extends: [CART, CHECKOUT] }],
				[CART]: [{ version }],
				[CATALOG_SEARCH]: [{ version }],
				[CATALOG_LOOKUP]: [{ version }],
				[ORDER]: [{ version }],
			},
		},
		...extra,
	};
}

function serve(version: string, extra: Json = {}) {
	vi.mocked(safeFetch).mockImplementation(
		async () =>
			new Response(JSON.stringify(profile(version, extra)), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			}),
	);
}

interface CallOptions {
	era?: Era;
	key?: string | null;
	headers?: Record<string, string>;
	id?: number;
}

function toolRequest(name: string, args: unknown, options: CallOptions = {}): Request {
	const key = options.key === undefined ? KEY_A : options.key;
	const headers = { ...(key && { Authorization: `Bearer ${key}` }), ...options.headers };
	const call = { method: "tools/call", params: { name, arguments: args }, id: options.id ?? 7 };
	return options.era === "legacy"
		? legacyRequest(URL_MCP, call, headers)
		: modernRequest(URL_MCP, call, headers);
}

function meta(idempotencyKey: string | null = crypto.randomUUID(), profileUrl = PROFILE_URL): Json {
	return {
		"ucp-agent": { profile: profileUrl },
		...(idempotencyKey && { "idempotency-key": idempotencyKey }),
	};
}

async function callTool(
	name: string,
	args: unknown,
	options: CallOptions = {},
): Promise<{ status: number; rpc: JsonRpcResponse; res: Response }> {
	const res = await POST(toolRequest(name, args, options));
	const rpc = await readJsonRpc(res.clone());
	return { status: res.status, rpc, res };
}

/** The UCP body of a successful tool result (structuredContent, mirrored as JSON text). */
function resultBody(rpc: JsonRpcResponse): Json {
	expect(rpc.error, JSON.stringify(rpc.error)).toBeUndefined();
	const result = rpc.result as Json;
	expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
	return result.structuredContent as Json;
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

function checkoutPayload(selectOption = true): Json {
	return {
		line_items: [{ item: { id: V1 }, quantity: 2 }],
		buyer: { email: "jana@example.cz", first_name: "Jana", last_name: "Nováková" },
		fulfillment: {
			methods: [
				{
					type: "shipping",
					destinations: [
						{
							id: "dest_1",
							street_address: "Náměstí 1",
							address_locality: "Brno",
							postal_code: "602 00",
							address_country: "CZ",
						},
					],
					selected_destination_id: "dest_1",
					...(selectOption && { groups: [{ selected_option_id: ZASILKOVNA }] }),
				},
			],
		},
	};
}

const PAYMENT = {
	payment: {
		instruments: [
			{
				id: "instr_1",
				handler_id: "stripe_spt",
				type: "card",
				credential: { type: "token", token: "tok_ok" },
			},
		],
	},
};

beforeEach(() => {
	fakes.saleor = createFakeSaleor();
	fakes.catalog = createFakeCatalog();
	vi.mocked(processStripePayment).mockReset();
	vi.mocked(processStripePayment).mockResolvedValue({ ok: true, transactionId: "tr_1", status: "CHARGED" });
	vi.stubEnv("UCP_ENABLED", "true");
	vi.stubEnv("AGENT_API_KEYS", `${KEY_A},${KEY_B}`);
	vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example");
	vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_ucp");
	vi.stubEnv("UCP_CONFORMANCE_MODE", "");
	vi.stubEnv("APPROVAL_THRESHOLD_CENTS", "");
	vi.stubEnv("PAYLOAD_API_URL", "");
	vi.stubEnv("UCP_SIGN_RESPONSES", "");
	_resetPlatformProfileCache();
	_resetStore();
	_resetLimitBuckets();
	_resetEnvRegistryCache();
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("UCP MCP — tools/list", () => {
	it.each([["modern" as Era], ["legacy" as Era]])(
		"lists exactly the 13 tools of mcp.openrpc.json (%s era), without credentials",
		async (era) => {
			const expected = openrpcToolNames("2026-08-25");
			expect(openrpcToolNames("2026-04-08")).toEqual(expected);
			expect(expected).toHaveLength(13);
			const call = { method: "tools/list", id: 1 };
			const res = await POST(era === "modern" ? modernRequest(URL_MCP, call) : legacyRequest(URL_MCP, call));
			expect(res.status).toBe(200);
			const rpc = await readJsonRpc(res);
			const tools = (rpc.result as { tools: Array<{ name: string; inputSchema: Json }> }).tools;
			expect(tools.map((t) => t.name)).toEqual(expected);
			const complete = tools.find((t) => t.name === "complete_checkout")!;
			expect(complete.inputSchema.required).toEqual(expect.arrayContaining(["meta", "id", "checkout"]));
			expect(complete.inputSchema.properties.meta.required).toEqual(
				expect.arrayContaining(["ucp-agent", "idempotency-key"]),
			);
			const get = tools.find((t) => t.name === "get_checkout")!;
			expect(get.inputSchema.properties.meta.required).toEqual(["ucp-agent"]);
		},
	);

	it("answers 404 when UCP is disabled", async () => {
		vi.stubEnv("UCP_ENABLED", "false");
		const res = await POST(modernRequest(URL_MCP, { method: "tools/list", id: 1 }));
		expect(res.status).toBe(404);
		const res2 = await GET(new Request(URL_MCP));
		expect(res2.status).toBe(404);
	});
});

describe.each([["2026-08-25"], ["2026-04-08"]])("UCP %s over MCP", (version) => {
	beforeEach(() => serve(version));

	it.each([["modern" as Era], ["legacy" as Era]])(
		"create → get → update → complete, schema-valid (%s MCP era)",
		async (era) => {
			const created = await callTool(
				"create_checkout",
				{ meta: meta(), checkout: checkoutPayload(false) },
				{ era },
			);
			expect(created.status).toBe(200);
			const checkout = resultBody(created.rpc);
			expectCheckoutValid(version, checkout);
			expect(checkout.ucp.version).toBe(version);
			expect(checkout.status).toBe("incomplete");

			const got = resultBody(
				(await callTool("get_checkout", { meta: meta(null), id: checkout.id }, { era })).rpc,
			);
			expect(got.id).toBe(checkout.id);

			const updated = resultBody(
				(
					await callTool(
						"update_checkout",
						{ meta: meta(), id: checkout.id, checkout: checkoutPayload() },
						{ era },
					)
				).rpc,
			);
			expectCheckoutValid(version, updated);
			expect(updated.status).toBe("ready_for_complete");

			const completed = await callTool(
				"complete_checkout",
				{ meta: meta(), id: checkout.id, checkout: PAYMENT },
				{ era },
			);
			expect(completed.status).toBe(200);
			const done = resultBody(completed.rpc);
			expectCheckoutValid(version, done);
			expect(done.status).toBe("completed");
			expect(done.order?.id).toBeTruthy();

			// complete_checkout replies are always signed (RFC 9421), like the REST reply.
			const raw = await completed.res.text();
			const verified = await verifyMessage(
				{ kind: "response", status: completed.res.status, headers: completed.res.headers },
				{
					keys: await publishedSigningKeys(),
					body: raw,
					required: ["@status", "content-digest", "content-type"],
				},
			);
			expect(verified.ok).toBe(true);
		},
	);

	it("cart → cancel_cart, and catalog search through the same pipeline", async () => {
		const cart = resultBody(
			(
				await callTool("create_cart", {
					meta: meta(),
					cart: { line_items: [{ item: { id: V1 }, quantity: 1 }] },
				})
			).rpc,
		);
		expect(validateUcp(version, "schemas/shopping/cart.json", cart).errors).toBe("");
		const cancelled = await callTool("cancel_cart", { meta: meta(), id: cart.id });
		expect(cancelled.status).toBe(200);

		const search = await callTool("search_catalog", { meta: meta(null), catalog: { query: "věnec" } });
		expect(search.status).toBe(200);
		const body = resultBody(search.rpc);
		expect(Object.keys(body.ucp.capabilities)).toEqual([CATALOG_SEARCH]);
		expect(body.products.length).toBeGreaterThan(0);
	});

	it("business errors stay results: an unknown checkout is a not_found error_response", async () => {
		const { status, rpc } = await callTool("get_checkout", { meta: meta(null), id: "Q2hlY2tvdXQ6bm9wZQ==" });
		expect(status).toBe(200);
		const body = resultBody(rpc);
		expect(validateUcp(version, ERROR_RESPONSE[version]!, body).errors).toBe("");
		expect(body.messages[0]).toMatchObject({ code: "not_found" });
	});

	it("another platform's checkout is not found (ownership holds over MCP)", async () => {
		const checkout = resultBody(
			(await callTool("create_checkout", { meta: meta(), checkout: checkoutPayload() })).rpc,
		);
		const other = await callTool("get_checkout", { meta: meta(null), id: checkout.id }, { key: KEY_B });
		expect(resultBody(other.rpc).messages[0]).toMatchObject({ code: "not_found" });
		const steal = await callTool(
			"complete_checkout",
			{ meta: meta(), id: checkout.id, checkout: PAYMENT },
			{ key: KEY_B },
		);
		expect(resultBody(steal.rpc).messages[0]).toMatchObject({ code: "not_found" });
		expect(processStripePayment).not.toHaveBeenCalled();
	});

	it("get_order needs identity linking: 401 identity_required as a JSON-RPC error", async () => {
		const { status, rpc } = await callTool("get_order", { meta: meta(null), id: "T3JkZXI6OTk5OQ==" });
		expect(status).toBe(401);
		expect(rpc.error).toMatchObject({ code: -32000 });
		const data = rpc.error!.data as Json;
		expect(validateUcp(version, ERROR_RESPONSE[version]!, data).errors).toBe("");
		expect(data.messages[0]).toMatchObject({ code: "identity_required" });
	});
});

describe("UCP MCP — protocol errors and idempotency", () => {
	beforeEach(() => serve("2026-08-25"));

	it('a missing meta["ucp-agent"].profile is 400 / -32001', async () => {
		const { status, rpc } = await callTool("create_checkout", { checkout: checkoutPayload() });
		expect(status).toBe(400);
		expect(rpc.id).toBe(7);
		expect(rpc.error).toMatchObject({ code: -32001, data: { code: "invalid_profile_url" } });
	});

	it("a UCP-Agent header naming another profile than meta is refused", async () => {
		const { status, rpc } = await callTool(
			"create_checkout",
			{ meta: meta(), checkout: checkoutPayload() },
			{ headers: { "UCP-Agent": 'profile="https://evil.example/profile.json"' } },
		);
		expect(status).toBe(400);
		expect(rpc.error).toMatchObject({ code: -32001, data: { code: "invalid_profile_url" } });
		expect(safeFetch).not.toHaveBeenCalled();
	});

	it("an Idempotency-Key header disagreeing with meta is refused", async () => {
		const { status, rpc } = await callTool(
			"create_checkout",
			{ meta: meta("key-1"), checkout: checkoutPayload() },
			{ headers: { "Idempotency-Key": "key-2" } },
		);
		expect(status).toBe(400);
		expect(rpc.error?.data).toMatchObject({ code: "invalid_request" });
	});

	it("unauthenticated calls are 401 / -32000 with a WWW-Authenticate challenge", async () => {
		const { status, rpc, res } = await callTool(
			"create_checkout",
			{ meta: meta(), checkout: checkoutPayload() },
			{ key: null },
		);
		expect(status).toBe(401);
		expect(rpc.error?.code).toBe(-32000);
		expect(res.headers.get("WWW-Authenticate")).toMatch(/resource_metadata=/);
	});

	it("complete_checkout without meta.idempotency-key is 400 before any charge", async () => {
		const checkout = resultBody(
			(await callTool("create_checkout", { meta: meta(), checkout: checkoutPayload() })).rpc,
		);
		const { status, rpc } = await callTool("complete_checkout", {
			meta: meta(null),
			id: checkout.id,
			checkout: PAYMENT,
		});
		expect(status).toBe(400);
		expect(rpc.error?.message).toMatch(/Idempotency-Key/);
		expect(processStripePayment).not.toHaveBeenCalled();
	});

	it("replays the same idempotency key, refuses it for a different payload", async () => {
		const key = crypto.randomUUID();
		const first = resultBody(
			(await callTool("create_checkout", { meta: meta(key), checkout: checkoutPayload() })).rpc,
		);
		const replay = resultBody(
			(await callTool("create_checkout", { meta: meta(key), checkout: checkoutPayload() })).rpc,
		);
		expect(replay.id).toBe(first.id);
		expect(fakes.saleor.checkouts.size).toBe(1);

		const conflict = await callTool("create_checkout", { meta: meta(key), checkout: checkoutPayload(false) });
		expect(conflict.status).toBe(409);
		expect(conflict.rpc.error?.code).toBe(-32000);
	});

	it("keys are per operation: the same key on another tool is its own request, not a replay", async () => {
		const key = crypto.randomUUID();
		const checkout = resultBody(
			(await callTool("create_checkout", { meta: meta(key), checkout: checkoutPayload() })).rpc,
		);
		const cancel = await callTool("cancel_checkout", { meta: meta(key), id: checkout.id });
		expect(cancel.status).toBe(200);
		expect(resultBody(cancel.rpc)).toMatchObject({ id: checkout.id, status: "canceled" });
	});

	it("a payload id differing from the top-level id is refused", async () => {
		const checkout = resultBody(
			(await callTool("create_checkout", { meta: meta(), checkout: checkoutPayload() })).rpc,
		);
		const { status } = await callTool("update_checkout", {
			meta: meta(),
			id: checkout.id,
			checkout: { ...checkoutPayload(), id: "Q2hlY2tvdXQ6b3RoZXI=" },
		});
		expect(status).toBe(400);
	});

	it("a modern call whose Mcp-Name header disagrees with params.name goes to the SDK and is rejected", async () => {
		const res = await POST(
			modernRequest(
				URL_MCP,
				{
					method: "tools/call",
					params: { name: "create_checkout", arguments: { meta: meta(), checkout: checkoutPayload() } },
				},
				{ Authorization: `Bearer ${KEY_A}`, "mcp-name": "get_checkout" },
			),
		);
		expect(res.status).toBe(400);
		expect(fakes.saleor.checkouts.size).toBe(0);
	});

	it("a modern call without the Mcp-Name header is not served directly", async () => {
		const res = await POST(
			new Request(URL_MCP, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					"mcp-protocol-version": MODERN_REVISION,
					"mcp-method": "tools/call",
					Authorization: `Bearer ${KEY_A}`,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "create_checkout",
						arguments: { meta: meta(), checkout: checkoutPayload() },
						_meta: modernMeta(),
					},
				}),
			}),
		);
		expect(res.status).toBe(400);
		expect(fakes.saleor.checkouts.size).toBe(0);
	});

	it("an unsupported legacy protocol version header is answered by the SDK, not served", async () => {
		const res = await POST(
			legacyRequest(
				URL_MCP,
				{
					method: "tools/call",
					params: { name: "create_checkout", arguments: { meta: meta(), checkout: checkoutPayload() } },
				},
				{ Authorization: `Bearer ${KEY_A}`, "mcp-protocol-version": "1999-01-01" },
			),
		);
		expect(res.status).toBe(400);
		expect(fakes.saleor.checkouts.size).toBe(0);
	});
});

describe("UCP MCP — RFC 9421 signed tool calls", () => {
	async function platformKey(kid = "platform-2026") {
		const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
		return { privateKey: pair.privateKey, publicJwk: { kid, kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y! } };
	}

	function registerPlatform() {
		vi.stubEnv(
			"AGENT_REGISTRY_JSON",
			JSON.stringify([
				{
					id: "platform-agent",
					display_name: "Platform",
					platform: "custom",
					status: "active",
					profile_origin: "https://platform.example",
					scope: ["checkout.create"],
					spending_limit: { per_session_cents: null, per_day_cents: null, per_month_cents: null },
					rate_limit: { requests_per_minute: 60, sessions_per_day: 100 },
					created_at: "2026-12-01T00:00:00Z",
					updated_at: "2026-12-01T00:00:00Z",
				},
			]),
		);
		_resetEnvRegistryCache();
	}

	async function signedToolRequest(
		key: Awaited<ReturnType<typeof platformKey>>,
		args: Json,
	): Promise<Request> {
		const body = JSON.stringify({
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: { name: "create_checkout", arguments: args, _meta: modernMeta() },
		});
		const headers = new Headers({
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": MODERN_REVISION,
			"Mcp-Method": "tools/call",
			"Mcp-Name": "create_checkout",
			"UCP-Agent": `profile="${PROFILE_URL}"`,
			"Content-Digest": await contentDigestHeader(body),
		});
		const sig = await signMessage(
			{ kind: "request", method: "POST", url: URL_MCP, headers },
			{
				components: ["@method", "@authority", "@path", "ucp-agent", "content-digest", "content-type"],
				keyid: key.publicJwk.kid,
				created: Math.floor(Date.now() / 1000),
				sign: async (data) =>
					new Uint8Array(
						await crypto.subtle.sign(
							{ name: "ECDSA", hash: "SHA-256" },
							key.privateKey,
							data as BufferSource,
						),
					),
			},
		);
		headers.set("Signature-Input", sig.signatureInput);
		headers.set("Signature", sig.signature);
		return new Request(URL_MCP, { method: "POST", headers, body });
	}

	it("authenticates a signed tools/call over its JSON-RPC body", async () => {
		registerPlatform();
		const key = await platformKey();
		serve("2026-08-25", { keys: [key.publicJwk] });
		const res = await POST(await signedToolRequest(key, { meta: meta(), checkout: checkoutPayload() }));
		expect(res.status).toBe(200);
		const checkout = resultBody(await readJsonRpc(res));
		expect(checkout.status).toBe("ready_for_complete");
	});

	it("rejects a forged signature with signature_invalid", async () => {
		registerPlatform();
		const key = await platformKey();
		const forger = await platformKey();
		serve("2026-08-25", { keys: [key.publicJwk] });
		const res = await POST(await signedToolRequest(forger, { meta: meta(), checkout: checkoutPayload() }));
		expect(res.status).toBe(401);
		expect((await readJsonRpc(res)).error).toMatchObject({
			code: -32000,
			data: { code: "signature_invalid" },
		});
	});

	it("a tampered JSON-RPC body fails the Content-Digest (400 / -32600)", async () => {
		registerPlatform();
		const key = await platformKey();
		serve("2026-08-25", { keys: [key.publicJwk] });
		const signed = await signedToolRequest(key, { meta: meta(), checkout: checkoutPayload() });
		const tampered = new Request(URL_MCP, {
			method: "POST",
			headers: signed.headers,
			body: (await signed.text()).replace('"quantity":2', '"quantity":20'),
		});
		const res = await POST(tampered);
		expect(res.status).toBe(400);
		expect((await readJsonRpc(res)).error).toMatchObject({ code: -32600, data: { code: "digest_mismatch" } });
	});
});
