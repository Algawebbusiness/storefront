/**
 * UCP order capability end to end (M6, spec PR 13): `GET /orders/{id}` and
 * order webhooks, through `withUcpOperation`, the completion core and an
 * in-memory Saleor. Orders are validated against the vendored `order.json`
 * of the negotiated release; webhooks are verified with RFC 9421.
 *
 * Replaces the custom order route tests (orders.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";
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

/** When set, every request authenticates as this caller (buyer tokens); else the real auth runs. */
const auth: { as: { agent: AgentIdentity; userContext?: Record<string, string> } | null } = { as: null };

vi.mock("@/lib/commerce/identity/authenticate", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/commerce/identity/authenticate")>();
	return {
		...real,
		verifyAgentRequest: vi.fn(async (request: Request) =>
			auth.as
				? {
						ok: true,
						agent: auth.as.agent,
						authMethod: "oauth",
						bodyText: await request.text(),
						isLegacy: false,
						...(auth.as.userContext && { userContext: auth.as.userContext }),
					}
				: real.verifyAgentRequest(request),
		),
	};
});

const { safeFetch } = await import("@/lib/commerce/identity/outbound-fetch");
const { processStripePayment } = await import("@/lib/channels/shared/payment");
const { POST: create } = await import("@/app/api/ucp/rest/checkout-sessions/route");
const { POST: complete } = await import("@/app/api/ucp/rest/checkout-sessions/[id]/complete/route");
const { GET: getOrder } = await import("@/app/api/ucp/rest/orders/[id]/route");
const { _resetPlatformProfileCache } = await import("@/lib/channels/ucp/platform-profile");
const { getOrderWebhookSubscription, sendOrderEvent } = await import("@/lib/channels/ucp/order/webhooks");
const { publishedSigningKeys, _resetStoreSigningKey } = await import("@/lib/channels/shared/signing");
const { verifyMessage } = await import("@/lib/http/http-signatures");
const { _resetStore } = await import("@/lib/store");
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");
const { CHECKOUT, FULFILLMENT, ORDER } = await import("@/lib/channels/ucp/registry");

const KEY_A = "test-key-a-0123456789";
const KEY_B = "test-key-b-0123456789";
const PROFILE_URL = "https://platform.example/.well-known/ucp";
const WEBHOOK_URL = "https://platform.example/webhooks/ucp/orders";
const V1 = "UHJvZHVjdFZhcmlhbnQ6NDI=";
const ZASILKOVNA = "U2hpcHBpbmdNZXRob2Q6MQ==";

type Json = Record<string, any>;

interface Delivery {
	url: string;
	headers: Record<string, string>;
	body: string;
}

let deliveries: Delivery[] = [];

function serve(version: string, { order = true, webhookUrl = WEBHOOK_URL as string | null } = {}) {
	const profile = {
		ucp: {
			version,
			services: {},
			payment_handlers: {},
			capabilities: {
				[CHECKOUT]: [{ version }],
				[FULFILLMENT]: [{ version, extends: CHECKOUT }],
				...(order && {
					[ORDER]: [{ version, ...(webhookUrl !== null && { config: { webhook_url: webhookUrl } }) }],
				}),
			},
		},
	};
	vi.mocked(safeFetch).mockImplementation(async (url, init) => {
		if (String(url) === PROFILE_URL) {
			return new Response(JSON.stringify(profile), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		}
		deliveries.push({
			url: String(url),
			headers: (init?.headers ?? {}) as Record<string, string>,
			body: String(init?.body ?? ""),
		});
		return new Response(JSON.stringify({ ucp: { version } }), { status: 200 });
	});
}

function request(method: string, path: string, body?: unknown, key: string | null = KEY_A): Request {
	return new Request(`https://shop.example/api/ucp/rest${path}`, {
		method,
		headers: {
			"UCP-Agent": `profile="${PROFILE_URL}"`,
			...(key && { Authorization: `Bearer ${key}` }),
			...(method !== "GET" && { "Idempotency-Key": crypto.randomUUID() }),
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

const ERROR_RESPONSE: Record<string, string> = {
	"2026-08-25": "schemas/common/types/error_response.json",
	"2026-04-08": "schemas/shopping/types/error_response.json",
};

/** Complete a checkout as `KEY_A`; returns the new order's id. */
async function placeOrder(): Promise<string> {
	const created = await call(
		create(
			request("POST", "/checkout-sessions", {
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

async function webhookVerified(delivery: Delivery): Promise<void> {
	const headers = new Headers(delivery.headers);
	const result = await verifyMessage(
		{ kind: "request", method: "POST", url: delivery.url, headers },
		{
			keys: await publishedSigningKeys(),
			body: delivery.body,
			required: [
				"@method",
				"@authority",
				"@path",
				"ucp-agent",
				"content-digest",
				"content-type",
				"webhook-id",
			],
		},
	);
	expect(result).toMatchObject({ ok: true });
}

beforeEach(() => {
	saleor.current = createFakeSaleor();
	auth.as = null;
	deliveries = [];
	vi.mocked(processStripePayment).mockReset();
	vi.mocked(processStripePayment).mockResolvedValue({ ok: true, transactionId: "tr_1", status: "CHARGED" });
	vi.stubEnv("UCP_ENABLED", "true");
	vi.stubEnv("AGENT_API_KEYS", `${KEY_A},${KEY_B}`);
	vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example.cz");
	vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_ucp");
	vi.stubEnv("APPROVAL_THRESHOLD_CENTS", "");
	vi.stubEnv("PAYLOAD_API_URL", "");
	_resetPlatformProfileCache();
	_resetStore();
	_resetLimitBuckets();
	_resetStoreSigningKey();
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe.each([["2026-08-25"], ["2026-04-08"]])("UCP %s order capability", (version) => {
	beforeEach(() => serve(version));

	it("the platform that completed the checkout reads the order", async () => {
		const orderId = await placeOrder();
		const { status, body } = await call(getOrder(request("GET", `/orders/${orderId}`), params(orderId)));
		expect(status).toBe(200);
		expect(validateUcp(version, "schemas/shopping/order.json", body).errors).toBe("");
		expect(body).toMatchObject({
			ucp: { version, status: "success", capabilities: { [ORDER]: [{ version }] } },
			id: orderId,
			label: `#${saleor.current.orders[0]!.number}`,
			currency: "CZK",
		});
		expect(body.checkout_id).toBe(saleor.current.orders[0]!.checkout.id);
		expect(body.line_items).toEqual([
			expect.objectContaining({
				item: expect.objectContaining({ id: V1 }),
				quantity: { original: 2, total: 2, fulfilled: 0 },
				status: "processing",
			}),
		]);
		expect(body.fulfillment.expectations[0]).toMatchObject({
			method_type: "shipping",
			description: "Zásilkovna",
		});
	});

	it("another platform, and an unknown order, get the same identity_required (identity linking gates the rest)", async () => {
		const orderId = await placeOrder();
		const bodies: Json[] = [];
		for (const [id, key] of [
			[orderId, KEY_B],
			["T3JkZXI6OTk5OQ==", KEY_A],
		] as const) {
			const res = await call(getOrder(request("GET", `/orders/${id}`, undefined, key), params(id)));
			expect(res.status).toBe(401);
			expect(validateUcp(version, ERROR_RESPONSE[version]!, res.body).errors).toBe("");
			expect(res.body.id).toBeUndefined();
			expect(res.body.messages[0]).toMatchObject({ code: "identity_required" });
			bodies.push(res.body);
		}
		expect(bodies[0]).toEqual(bodies[1]);
	});

	it("the buyer reads their order through identity linking, from any platform", async () => {
		const orderId = await placeOrder();
		const linked: AgentIdentity = {
			id: "other-platform",
			display_name: "Other platform",
			platform: "custom",
			status: "active",
			scope: ["order.read"],
			spending_limit: { per_session_cents: null, per_day_cents: null, per_month_cents: null },
			rate_limit: { requests_per_minute: 600, sessions_per_day: 1000 },
			created_at: "2026-05-01T00:00:00Z",
			updated_at: "2026-05-01T00:00:00Z",
		};
		auth.as = {
			agent: linked,
			userContext: { userId: "VXNlcjox", email: "JANA@example.cz", scope: "orders", saleorToken: "" },
		};
		expect((await call(getOrder(request("GET", `/orders/${orderId}`), params(orderId)))).body.id).toBe(
			orderId,
		);

		auth.as = {
			agent: linked,
			userContext: { userId: "VXNlcjoy", email: "petr@example.cz", scope: "orders", saleorToken: "" },
		};
		const other = await call(getOrder(request("GET", `/orders/${orderId}`), params(orderId)));
		expect(other.body.messages[0].code).toBe("not_found");

		auth.as = { agent: { ...linked, scope: ["catalog.read"] } };
		expect((await getOrder(request("GET", `/orders/${orderId}`), params(orderId))).status).toBe(403);
	});

	it("a platform that does not negotiate the order capability gets capabilities_incompatible", async () => {
		const orderId = await placeOrder();
		serve(version, { order: false });
		_resetPlatformProfileCache();
		const { body } = await call(getOrder(request("GET", `/orders/${orderId}`), params(orderId)));
		expect(body.messages[0]).toMatchObject({ code: "capabilities_incompatible", severity: "unrecoverable" });
	});

	it("completion subscribes the profile's webhook_url and sends a signed 'order created' snapshot", async () => {
		const orderId = await placeOrder();
		expect(await getOrderWebhookSubscription(orderId)).toMatchObject({
			version,
			webhook_url: WEBHOOK_URL,
			agent_id: expect.stringMatching(/^legacy-bearer:/),
		});
		await vi.waitFor(() => expect(deliveries).toHaveLength(1));
		const created = deliveries[0]!;
		expect(created.url).toBe(WEBHOOK_URL);
		expect(created.headers["webhook-id"]).toMatch(/^[0-9a-f-]{36}$/);
		expect(Number(created.headers["webhook-timestamp"])).toBeGreaterThan(1_700_000_000);
		expect(created.headers["ucp-agent"]).toBe('profile="https://shop.example.cz/.well-known/ucp"');
		await webhookVerified(created);
		const body = JSON.parse(created.body) as Json;
		expect(validateUcp(version, "schemas/shopping/order.json", body).errors).toBe("");
		expect(body).toMatchObject({ id: orderId, ucp: { version } });

		// A shipment: the next event carries the new snapshot under a new Webhook-Id.
		saleor.current.ship(orderId, 0, 2, "Z123");
		const result = await sendOrderEvent(orderId, { sleepMs: async () => {} });
		expect(result).toMatchObject({ delivered: true, attempts: 1 });
		const shipped = deliveries[1]!;
		expect(shipped.headers["webhook-id"]).not.toBe(created.headers["webhook-id"]);
		await webhookVerified(shipped);
		const after = JSON.parse(shipped.body) as Json;
		expect(validateUcp(version, "schemas/shopping/order.json", after).errors).toBe("");
		expect(after.line_items[0]).toMatchObject({
			quantity: { original: 2, total: 2, fulfilled: 2 },
			status: "fulfilled",
		});
		expect(after.fulfillment.events[0]).toMatchObject({ type: "shipped", tracking_number: "Z123" });
	});

	it("no subscription without a webhook_url, or with one pointing at a private address", async () => {
		for (const webhookUrl of [null, "https://169.254.169.254/latest", "http://platform.example/hook"]) {
			// A fresh fake Saleor reuses checkout ids: start from an empty store too.
			saleor.current = createFakeSaleor();
			deliveries = [];
			_resetStore();
			_resetPlatformProfileCache();
			serve(version, { webhookUrl });
			const orderId = await placeOrder();
			expect(await getOrderWebhookSubscription(orderId)).toBeNull();
			expect(await sendOrderEvent(orderId)).toBeNull();
			expect(deliveries).toEqual([]);
		}
	});
});
