/**
 * UCP identity linking on the REST endpoint (M6, spec PR 14), with the real
 * authentication: buyer tokens from our authorization server, platform
 * credentials, and the spec's error handling (identity linking, "Error
 * Handling"):
 *
 *  - `identity_required`: 401, `WWW-Authenticate: Bearer realm="<issuer>"`,
 *    `error="invalid_token"` when a token was sent, `resource_metadata`.
 *  - `insufficient_scope`: 403 with `error="insufficient_scope"` and the full
 *    scope set the operation needs.
 *
 * `dev.ucp.shopping.order:read` gates Get Order on the buyer's orders; the
 * platform that completed an order reads it with its own credentials.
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

vi.mock("@/lib/channels/shared/payment", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/channels/shared/payment")>();
	return { ...real, processStripePayment: vi.fn() };
});

const { safeFetch } = await import("@/lib/commerce/identity/outbound-fetch");
const { processStripePayment } = await import("@/lib/channels/shared/payment");
const { POST: create } = await import("@/app/api/ucp/rest/checkout-sessions/route");
const { POST: complete } = await import("@/app/api/ucp/rest/checkout-sessions/[id]/complete/route");
const { GET: getOrder } = await import("@/app/api/ucp/rest/orders/[id]/route");
const { _resetPlatformProfileCache } = await import("@/lib/channels/ucp/platform-profile");
const { createTokenPair, revokeGrant, signJwt, verifyJwt } = await import("@/lib/oauth/tokens");
const { _resetStore } = await import("@/lib/store");
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");
const { CHECKOUT, FULFILLMENT, ORDER, IDENTITY_LINKING } = await import("@/lib/channels/ucp/registry");

const STORE = "https://shop.example.cz";
const UCP_REST = `${STORE}/api/ucp/rest`;
const PRM = `${STORE}/.well-known/oauth-protected-resource/api/ucp/rest`;
const KEY_A = "test-key-a-0123456789";
const KEY_B = "test-key-b-0123456789";
const PROFILE_URL = "https://platform.example/.well-known/ucp";
/** A metadata-document client of the platform: bound to UCP-Agent by origin. */
const PLATFORM_CLIENT = "https://platform.example/oauth/client.json";
const V1 = "UHJvZHVjdFZhcmlhbnQ6NDI=";
const ZASILKOVNA = "U2hpcHBpbmdNZXRob2Q6MQ==";
const CURRENT = "2026-08-25";

type Json = Record<string, any>;

const ERROR_RESPONSE: Record<string, string> = {
	"2026-08-25": "schemas/common/types/error_response.json",
	"2026-04-08": "schemas/shopping/types/error_response.json",
};

function serve(version: string) {
	const profile = {
		ucp: {
			version,
			services: {},
			payment_handlers: {},
			capabilities: {
				[CHECKOUT]: [{ version }],
				[FULFILLMENT]: [{ version, extends: CHECKOUT }],
				[ORDER]: [{ version }],
				[IDENTITY_LINKING]: [{ version }],
			},
		},
	};
	vi.mocked(safeFetch).mockImplementation(async (url) => {
		if (String(url) === PROFILE_URL) {
			return new Response(JSON.stringify(profile), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		return new Response(JSON.stringify({ ucp: { version } }), { status: 200 });
	});
}

function request(
	method: string,
	path: string,
	body?: unknown,
	authorization: string | null = KEY_A,
): Request {
	return new Request(`https://shop.example/api/ucp/rest${path}`, {
		method,
		headers: {
			"UCP-Agent": `profile="${PROFILE_URL}"`,
			...(authorization && { Authorization: `Bearer ${authorization}` }),
			...(method !== "GET" && { "Idempotency-Key": crypto.randomUUID() }),
			...(body !== undefined && { "Content-Type": "application/json" }),
		},
		...(body !== undefined && { body: JSON.stringify(body) }),
	});
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function call(res: Promise<Response>): Promise<{ status: number; body: Json; challenge: string }> {
	const r = await res;
	return {
		status: r.status,
		body: (await r.json()) as Json,
		challenge: r.headers.get("www-authenticate") ?? "",
	};
}

/** Parameters of a Bearer challenge (RFC 6750 §3), or null. */
function bearerParams(header: string): Record<string, string> | null {
	const match = /^Bearer\b/i.exec(header.trim());
	if (!match) return null;
	const out: Record<string, string> = {};
	const param = /\s*,?\s*([A-Za-z0-9_.-]+)\s*=\s*"((?:[^"\\]|\\.)*)"/g;
	for (const m of header.slice(match.index + 6).matchAll(param)) out[m[1]!.toLowerCase()] = m[2]!;
	return out;
}

/** A buyer token from our authorization server for the platform's metadata-document client. */
async function buyerToken(
	scope: string,
	{ email = "JANA@example.cz", audience = UCP_REST as string | null } = {},
): Promise<string> {
	const pair = await createTokenPair({
		userId: "VXNlcjox",
		email,
		scope,
		clientId: PLATFORM_CLIENT,
		saleorToken: "saleor-at",
		saleorRefreshToken: "saleor-rt",
		...(audience && { audience }),
	});
	return pair.access_token;
}

/** Complete a checkout as `KEY_A`; returns the new order's id. */
async function placeOrder(): Promise<string> {
	const created = await call(
		create(
			request("POST", "/checkout-sessions", {
				line_items: [{ item: { id: V1 }, quantity: 1 }],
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
							groups: [{ selected_option_id: ZASILKOVNA }],
						},
					],
				},
			}),
		),
	);
	expect(created.body.status).toBe("ready_for_complete");
	const done = await call(
		complete(
			request("POST", `/checkout-sessions/${created.body.id}/complete`, {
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
			}),
			params(created.body.id),
		),
	);
	expect(done.body.status).toBe("completed");
	return done.body.order.id as string;
}

beforeEach(() => {
	saleor.current = createFakeSaleor();
	vi.mocked(processStripePayment).mockReset();
	vi.mocked(processStripePayment).mockResolvedValue({ ok: true, transactionId: "tr_1", status: "CHARGED" });
	vi.stubEnv("UCP_ENABLED", "true");
	vi.stubEnv("AGENT_API_KEYS", `${KEY_A},${KEY_B}`);
	vi.stubEnv("AGENT_REGISTRY_JSON", "");
	vi.stubEnv("OAUTH_JWT_SECRET", "test-secret-must-be-at-least-32-chars-long-yes");
	vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", STORE);
	vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_ucp");
	vi.stubEnv("APPROVAL_THRESHOLD_CENTS", "");
	vi.stubEnv("PAYLOAD_API_URL", "");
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

describe.each([["2026-08-25"], ["2026-04-08"]])("UCP %s identity linking on REST", (version) => {
	beforeEach(() => serve(version));

	it("no credentials: 401 with the issuer's Bearer challenge and the resource metadata", async () => {
		const res = await call(getOrder(request("GET", "/orders/T3JkZXI6MQ==", undefined, null), params("x")));
		expect(res.status).toBe(401);
		expect(bearerParams(res.challenge)).toEqual({ realm: STORE, resource_metadata: PRM });
	});

	it("platform credentials only: another platform's order and an unknown order get one identity_required", async () => {
		const orderId = await placeOrder();
		const replies = [];
		for (const [id, key] of [
			[orderId, KEY_B],
			["T3JkZXI6OTk5OQ==", KEY_A],
		] as const) {
			const res = await call(getOrder(request("GET", `/orders/${id}`, undefined, key), params(id)));
			expect(res.status).toBe(401);
			// No token was sent: no `error` parameter (RFC 6750 §3.1).
			expect(bearerParams(res.challenge)).toEqual({ realm: STORE, resource_metadata: PRM });
			expect(validateUcp(version, ERROR_RESPONSE[version]!, res.body).errors).toBe("");
			expect(res.body.ucp).toEqual({ version, status: "error" });
			expect(res.body.messages).toEqual([
				expect.objectContaining({
					type: "error",
					code: "identity_required",
					severity: "requires_buyer_review",
				}),
			]);
			replies.push(res.body);
		}
		expect(replies[0]).toEqual(replies[1]);
	});

	it("the platform that completed the order still reads it with its own credentials", async () => {
		const orderId = await placeOrder();
		const res = await call(getOrder(request("GET", `/orders/${orderId}`), params(orderId)));
		expect(res.status).toBe(200);
		expect(res.body.id).toBe(orderId);
	});

	it("the linked buyer reads their order with a dev.ucp.shopping.order:read token", async () => {
		const orderId = await placeOrder();
		const token = await buyerToken("dev.ucp.shopping.order:read");
		const res = await call(getOrder(request("GET", `/orders/${orderId}`, undefined, token), params(orderId)));
		expect(res.status).toBe(200);
		expect(validateUcp(version, "schemas/shopping/order.json", res.body).errors).toBe("");
		expect(res.body.id).toBe(orderId);
	});

	it("a linked buyer gets not_found for an order that is not theirs", async () => {
		const orderId = await placeOrder();
		const token = await buyerToken("dev.ucp.shopping.order:read", { email: "petr@example.cz" });
		const res = await call(getOrder(request("GET", `/orders/${orderId}`, undefined, token), params(orderId)));
		expect(res.status).toBe(200);
		expect(res.body.messages[0]).toMatchObject({ code: "not_found" });
	});

	it("a valid token without the order scope: 403 insufficient_scope naming the full required set", async () => {
		const orderId = await placeOrder();
		const token = await buyerToken("dev.ucp.shopping.checkout:manage");
		const res = await call(getOrder(request("GET", `/orders/${orderId}`, undefined, token), params(orderId)));
		expect(res.status).toBe(403);
		expect(bearerParams(res.challenge)).toEqual({
			realm: STORE,
			error: "insufficient_scope",
			scope: "dev.ucp.shopping.order:read",
			resource_metadata: PRM,
		});
		expect(validateUcp(version, ERROR_RESPONSE[version]!, res.body).errors).toBe("");
		expect(res.body.ucp).toEqual({ version, status: "error" });
		expect(res.body.messages[0]).toMatchObject({
			type: "error",
			code: "insufficient_scope",
			severity: "requires_buyer_review",
		});
	});

	it("an unusable token: 401 identity_required with error=invalid_token", async () => {
		const orderId = await placeOrder();
		const valid = await buyerToken("dev.ucp.shopping.order:read");
		const revoked = await buyerToken("dev.ucp.shopping.order:read");
		await revokeGrant(verifyJwt(revoked)!.gid!);
		const tokens = {
			forged: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.bm9wZQ",
			expired: signJwt({ ...verifyJwt(valid)!, type: "access" } as Parameters<typeof signJwt>[0], -60),
			"without the UCP audience": await buyerToken("dev.ucp.shopping.order:read", { audience: null }),
			revoked,
		};
		for (const [label, token] of Object.entries(tokens)) {
			const res = await call(
				getOrder(request("GET", `/orders/${orderId}`, undefined, token), params(orderId)),
			);
			expect(res.status, label).toBe(401);
			const challenge = bearerParams(res.challenge);
			expect(challenge, label).toMatchObject({
				realm: STORE,
				error: "invalid_token",
				resource_metadata: PRM,
			});
			// Authentication runs before the platform profile is read, so the
			// error_response carries the current release.
			expect(validateUcp(CURRENT, ERROR_RESPONSE[CURRENT]!, res.body).errors, label).toBe("");
			expect(res.body.messages[0], label).toMatchObject({ code: "identity_required" });
		}
	});

	it("an unusable token on an operation no scope gates gets the same challenge", async () => {
		const res = await call(
			create(
				request(
					"POST",
					"/checkout-sessions",
					{ line_items: [{ item: { id: V1 }, quantity: 1 }] },
					"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.bm9wZQ",
				),
			),
		);
		expect(res.status).toBe(401);
		expect(bearerParams(res.challenge)).toMatchObject({ realm: STORE, error: "invalid_token" });
		expect(res.body.messages[0]).toMatchObject({ code: "identity_required" });
	});

	it("a linked buyer's token alone may shop when it carries the checkout scope", async () => {
		const token = await buyerToken("dev.ucp.shopping.checkout:manage");
		const res = await call(
			create(
				request("POST", "/checkout-sessions", { line_items: [{ item: { id: V1 }, quantity: 1 }] }, token),
			),
		);
		expect(res.status).toBe(201);
		expect(res.body.id).toBeTruthy();
	});
});
