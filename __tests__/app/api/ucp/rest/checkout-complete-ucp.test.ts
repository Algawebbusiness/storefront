/**
 * UCP `POST /checkout-sessions/{id}/complete` end to end (M3, spec PR 8):
 * payment handler selection, the commerce core's completion (lock, spend
 * reservation, approval gate, paid marker), and the completed checkout as an
 * immutable read model — against an in-memory Saleor.
 *
 * Also carries the money-path regressions that used to be tested through the
 * custom complete API: QUAL-03 (approval reuse / single use), H1 (ID aliases
 * share one completion), M5 (unknown payment outcome) and SEC-06 (caps hold
 * against concurrent completions, the charge is pinned, no second charge
 * after "paid but not completed").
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

/** When set, every request authenticates as this agent (custom caps); else the real auth runs. */
const auth: { agent: AgentIdentity | null } = { agent: null };

vi.mock("@/lib/commerce/identity/authenticate", async (importOriginal) => {
	const real = await importOriginal<typeof import("@/lib/commerce/identity/authenticate")>();
	return {
		...real,
		verifyAgentRequest: vi.fn(async (request: Request) =>
			auth.agent
				? {
						ok: true,
						agent: auth.agent,
						authMethod: "api-key",
						bodyText: await request.text(),
						isLegacy: false,
					}
				: real.verifyAgentRequest(request),
		),
	};
});

const { safeFetch } = await import("@/lib/commerce/identity/outbound-fetch");
const { processStripePayment } = await import("@/lib/channels/shared/payment");
const { POST: create } = await import("@/app/api/ucp/rest/checkout-sessions/route");
const { GET: get, PUT: update } = await import("@/app/api/ucp/rest/checkout-sessions/[id]/route");
const { POST: complete } = await import("@/app/api/ucp/rest/checkout-sessions/[id]/complete/route");
const { POST: cancel } = await import("@/app/api/ucp/rest/checkout-sessions/[id]/cancel/route");
const { _resetPlatformProfileCache } = await import("@/lib/channels/ucp/platform-profile");
const { _resetStore } = await import("@/lib/store");
const { _resetLimitBuckets } = await import("@/lib/commerce/identity/limits");
const approvals = await import("@/lib/commerce/identity/approvals");
const { acquireLock, checkoutCompletionLockKey, checkoutMutationLockKey, releaseLock } =
	await import("@/lib/commerce/identity/idempotency");
const { loadOwnedCheckout } = await import("@/lib/commerce/services/checkout");
const { CART, CHECKOUT, DISCOUNT, FULFILLMENT } = await import("@/lib/channels/ucp/registry");

const KEY_A = "test-key-a-0123456789";
const KEY_B = "test-key-b-0123456789";
const PROFILE_URL = "https://platform.example/profile.json";
const LOOPBACK_PROFILE_URL = "http://127.0.0.1:8182/profile.json";
const V1 = "UHJvZHVjdFZhcmlhbnQ6NDI="; // 450 Kč
const V2 = "UHJvZHVjdFZhcmlhbnQ6NDM="; // 250 Kč
const ZASILKOVNA = "U2hpcHBpbmdNZXRob2Q6MQ=="; // 79 Kč

type Json = Record<string, any>;

const charge = vi.mocked(processStripePayment);

function profile(version: string) {
	return {
		ucp: {
			version,
			services: {},
			payment_handlers: {},
			capabilities: {
				[CHECKOUT]: [{ version }],
				[FULFILLMENT]: [{ version, extends: CHECKOUT }],
				[DISCOUNT]: [{ version, extends: [CART, CHECKOUT] }],
			},
		},
	};
}

const profileResponse = (version: string) =>
	new Response(JSON.stringify(profile(version)), {
		status: 200,
		headers: { "Content-Type": "application/json" },
	});

function serve(version: string) {
	vi.mocked(safeFetch).mockImplementation(async () => profileResponse(version));
}

interface RequestOptions {
	key?: string | null;
	profileUrl?: string;
	idempotencyKey?: string | null;
}

function request(method: string, path: string, body?: unknown, options: RequestOptions = {}): Request {
	const key = options.key === undefined ? KEY_A : options.key;
	const idempotencyKey = options.idempotencyKey === undefined ? crypto.randomUUID() : options.idempotencyKey;
	return new Request(`https://shop.example/api/ucp/rest${path}`, {
		method,
		headers: {
			"UCP-Agent": `profile="${options.profileUrl ?? PROFILE_URL}"`,
			...(key && { Authorization: `Bearer ${key}` }),
			...(idempotencyKey && { "Idempotency-Key": idempotencyKey }),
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

/** A checkout body complete enough to be `ready_for_complete` straight away. */
function readyBody(variant = V1, quantity = 2, selectOption = true) {
	return {
		line_items: [{ item: { id: variant }, quantity }],
		buyer: { email: "jana@example.cz", first_name: "Jana", last_name: "Nováková" },
		fulfillment: {
			methods: [
				{
					type: "shipping",
					destinations: [DESTINATION],
					selected_destination_id: "dest_1",
					...(selectOption && { groups: [{ selected_option_id: ZASILKOVNA }] }),
				},
			],
		},
	};
}

async function createReady(options: RequestOptions & { variant?: string; quantity?: number } = {}) {
	const { body, status } = await call(
		create(request("POST", "/checkout-sessions", readyBody(options.variant, options.quantity), options)),
	);
	expect(status).toBe(201);
	expect(body.status).toBe("ready_for_complete");
	return body;
}

function payment(token = "tok_ok", handlerId = "stripe_spt") {
	return {
		payment: {
			instruments: [
				{ id: "instr_1", handler_id: handlerId, type: "card", credential: { type: "token", token } },
			],
		},
	};
}

function completeCall(id: string, body: unknown = payment(), options: RequestOptions = {}) {
	return call(complete(request("POST", `/checkout-sessions/${id}/complete`, body, options), params(id)));
}

const charged = { ok: true as const, transactionId: "tr_1", status: "CHARGED" };

function agent(overrides: Partial<AgentIdentity> = {}): AgentIdentity {
	return {
		id: "capped-agent",
		display_name: "Capped agent",
		platform: "custom",
		status: "active",
		public_key: "",
		scope: ["checkout.create", "checkout.complete"],
		spending_limit: { per_session_cents: 10_000_00, per_day_cents: null, per_month_cents: null },
		rate_limit: { requests_per_minute: 10_000, sessions_per_day: 10_000 },
		created_at: "2026-05-01T00:00:00Z",
		updated_at: "2026-05-01T00:00:00Z",
		...overrides,
	};
}

beforeEach(() => {
	saleor.current = createFakeSaleor();
	auth.agent = null;
	charge.mockReset();
	charge.mockResolvedValue(charged);
	vi.stubEnv("UCP_ENABLED", "true");
	vi.stubEnv("AGENT_API_KEYS", `${KEY_A},${KEY_B}`);
	vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example.cz");
	vi.stubEnv("STRIPE_PUBLISHABLE_KEY", "pk_test_ucp");
	vi.stubEnv("UCP_CONFORMANCE_MODE", "");
	vi.stubEnv("APPROVAL_THRESHOLD_CENTS", "");
	vi.stubEnv("PAYLOAD_API_URL", "");
	_resetPlatformProfileCache();
	_resetStore();
	_resetLimitBuckets();
	approvals._resetApprovalsState();
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe.each([["2026-08-25"], ["2026-04-08"]])("UCP %s complete", (version) => {
	beforeEach(() => serve(version));

	it("charges the pinned total, places the order and returns the completed checkout", async () => {
		const ready = await createReady();
		expect(Object.keys(ready.ucp.payment_handlers)).toEqual(["com.stripe.shared_payment_token"]);

		const { status, body } = await completeCall(ready.id);
		expect(status).toBe(200);
		expectCheckoutValid(version, body);
		expect(body.status).toBe("completed");
		expect(body.order).toEqual({
			id: saleor.current.orders[0]!.id,
			permalink_url: `https://shop.example.cz/orders/${saleor.current.orders[0]!.number}`,
			label: `#${saleor.current.orders[0]!.number}`,
		});
		expect(body.continue_url).toBeUndefined();
		expect(body.line_items[0]).toMatchObject({ item: { id: V1 }, quantity: 2 });
		const total = body.totals.find((t: Json) => t.type === "total").amount;
		expect(total).toBe(97900);

		// Charged once, with the credential, pinned to the decimal total checked against the caps.
		expect(charge).toHaveBeenCalledOnce();
		expect(charge.mock.calls[0]).toEqual([ready.id, "tok_ok", "spt", 979]);
		// Saleor needs a billing address: the shipping address was copied.
		expect(saleor.current.orders[0]!.checkout.billingAddress).toMatchObject({ postalCode: "602 00" });
		expect(saleor.current.checkouts.has(ready.id)).toBe(false);
	});

	it("after completion GET and a repeated complete return the same order, without charging again", async () => {
		const ready = await createReady();
		const first = await completeCall(ready.id);

		const read = await call(get(request("GET", `/checkout-sessions/${ready.id}`), params(ready.id)));
		expect(read.status).toBe(200);
		expectCheckoutValid(version, read.body);
		expect(read.body.status).toBe("completed");
		expect(read.body.order).toEqual(first.body.order);

		const again = await completeCall(ready.id, payment("tok_other"));
		expect(again.body.status).toBe("completed");
		expect(again.body.order).toEqual(first.body.order);
		expect(again.body.messages).toBeUndefined();
		expect(charge).toHaveBeenCalledOnce();
		expect(saleor.current.orders).toHaveLength(1);
	});

	it("a declined payment leaves the checkout ready with a payment_failed error; a retry pays", async () => {
		const ready = await createReady();
		charge.mockResolvedValueOnce({ ok: false, error: "card_declined" });

		const declined = await completeCall(ready.id, payment("tok_bad"));
		expect(declined.status).toBe(200);
		expectCheckoutValid(version, declined.body);
		expect(declined.body.status).toBe("ready_for_complete");
		expect(declined.body.messages).toEqual([
			expect.objectContaining({
				type: "error",
				code: "payment_failed",
				path: "$.payment",
				severity: "recoverable",
			}),
		]);
		expect(saleor.current.orders).toHaveLength(0);

		const retry = await completeCall(ready.id);
		expect(retry.body.status).toBe("completed");
		expect(charge).toHaveBeenCalledTimes(2);
	});

	it("an incomplete checkout comes back with what is missing; nothing is charged", async () => {
		const { body: created } = await call(
			create(request("POST", "/checkout-sessions", readyBody(V1, 1, false))),
		);
		expect(created.status).toBe("incomplete");

		const { status, body } = await completeCall(created.id);
		expect(status).toBe(200);
		expectCheckoutValid(version, body);
		expect(body.status).toBe("incomplete");
		expect(body.messages.map((m: Json) => m.path)).toEqual([
			"$.fulfillment.methods[0].groups[0].selected_option_id",
		]);
		expect(charge).not.toHaveBeenCalled();
		expect(saleor.current.calls).not.toContain("ProtocolCheckoutComplete");
	});
});

describe("UCP complete — refusals and guards", () => {
	beforeEach(() => serve("2026-08-25"));

	it("an unknown payment handler is rejected at $.payment.instruments", async () => {
		const ready = await createReady();
		const { body } = await completeCall(ready.id, payment("tok_ok", "nope_handler"));
		expect(body.status).toBe("ready_for_complete");
		expect(body.messages[0]).toMatchObject({ code: "invalid_input", path: "$.payment.instruments" });
		expect(charge).not.toHaveBeenCalled();
	});

	it("a body without a payment instrument is rejected by path", async () => {
		const ready = await createReady();
		const { body } = await completeCall(ready.id, { payment: { instruments: [] } });
		expect(body.messages[0]).toMatchObject({ code: "invalid_input" });
		expect(body.messages[0].path).toMatch(/^\$\.payment/);
		expect(charge).not.toHaveBeenCalled();
	});

	it("a canceled checkout cannot be completed (checkout_canceled at $.status)", async () => {
		const ready = await createReady();
		await call(cancel(request("POST", `/checkout-sessions/${ready.id}/cancel`), params(ready.id)));
		const { body } = await completeCall(ready.id);
		expect(body.status).toBe("canceled");
		expect(body.messages[0]).toMatchObject({ code: "checkout_canceled", path: "$.status" });
		expect(charge).not.toHaveBeenCalled();
	});

	it("a completed checkout cannot be canceled", async () => {
		const ready = await createReady();
		await completeCall(ready.id);
		const { body } = await call(
			cancel(request("POST", `/checkout-sessions/${ready.id}/cancel`), params(ready.id)),
		);
		expect(body.status).toBe("completed");
		expect(body.messages[0]).toMatchObject({ code: "checkout_completed", path: "$.status" });
	});

	it("another agent cannot complete the checkout, nor read it once completed", async () => {
		const ready = await createReady();
		const other = await completeCall(ready.id, payment(), { key: KEY_B });
		expect(other.body.ucp.status).toBe("error");
		expect(other.body.messages[0]).toMatchObject({ code: "not_found" });
		expect(charge).not.toHaveBeenCalled();

		await completeCall(ready.id);
		for (const res of [
			get(request("GET", `/checkout-sessions/${ready.id}`, undefined, { key: KEY_B }), params(ready.id)),
			complete(
				request("POST", `/checkout-sessions/${ready.id}/complete`, payment(), { key: KEY_B }),
				params(ready.id),
			),
		]) {
			const { body } = await call(res);
			expect(body.ucp.status).toBe("error");
			expect(body.messages[0]).toMatchObject({ code: "not_found" });
		}
		expect(charge).toHaveBeenCalledOnce();
	});

	it("requires an Idempotency-Key; a replayed key returns the stored response", async () => {
		const ready = await createReady();
		const missing = await completeCall(ready.id, payment(), { idempotencyKey: null });
		expect(missing.status).toBe(400);
		expect(missing.body.code).toBe("idempotency_key_required");

		const key = crypto.randomUUID();
		const first = await completeCall(ready.id, payment(), { idempotencyKey: key });
		const replay = await completeCall(ready.id, payment(), { idempotencyKey: key });
		expect(replay.body).toEqual(first.body);
		expect(charge).toHaveBeenCalledOnce();
	});

	it("a completion already holding the checkout answers complete_in_progress", async () => {
		const ready = await createReady();
		await acquireLock(checkoutCompletionLockKey(ready.id));
		const { body } = await completeCall(ready.id);
		expect(body.status).toBe("complete_in_progress");
		expect(body.messages[0]).toMatchObject({ code: "invalid_state" });
		expect(charge).not.toHaveBeenCalled();
	});

	it("over the agent's spending limit the buyer finishes on the storefront; nothing is charged", async () => {
		// Legacy bearer cap: 10 000 Kč per session. 25 × 450 Kč + shipping is over it.
		const ready = await createReady({ quantity: 25 });
		const { body } = await completeCall(ready.id);
		expectCheckoutValid("2026-08-25", body);
		expect(body.status).toBe("requires_escalation");
		expect(body.continue_url).toMatch(/^https:\/\/shop\.example\.cz\/checkout\?id=/);
		expect(body.messages[0]).toMatchObject({
			code: "spending_limit_exceeded",
			severity: "requires_buyer_review",
		});
		expect(charge).not.toHaveBeenCalled();
	});
});

describe("QUAL-03: the merchant approval gate on the UCP wire", () => {
	beforeEach(() => {
		serve("2026-08-25");
		vi.stubEnv("APPROVAL_THRESHOLD_CENTS", "50000"); // 500 Kč; the ready cart is 979 Kč
	});

	it("over the threshold the checkout escalates; a retry while pending reuses the approval", async () => {
		const ready = await createReady();
		const first = await completeCall(ready.id);
		expectCheckoutValid("2026-08-25", first.body);
		expect(first.body.status).toBe("requires_escalation");
		expect(first.body.continue_url).toMatch(/^https:\/\/shop\.example\.cz\/checkout\?id=/);
		expect(first.body.messages[0]).toMatchObject({
			code: "merchant_approval_required",
			severity: "requires_buyer_review",
		});
		const pending = approvals._listApprovalsForTest();
		expect(pending).toHaveLength(1);

		await completeCall(ready.id);
		expect(approvals._listApprovalsForTest()).toHaveLength(1);
		expect(charge).not.toHaveBeenCalled();
	});

	it("once approved, the next complete charges; the approval is single-use but a decline gives it back", async () => {
		const ready = await createReady();
		await completeCall(ready.id);
		const [approval] = approvals._listApprovalsForTest();
		approvals._setApprovalStatusForTest(approval!.id, "approved");

		charge.mockResolvedValueOnce({ ok: false, error: "card_declined" });
		const declined = await completeCall(ready.id);
		expect(declined.body.messages[0]).toMatchObject({ code: "payment_failed" });

		const paid = await completeCall(ready.id);
		expect(paid.body.status).toBe("completed");
		expect(charge).toHaveBeenCalledTimes(2);
	});

	it("an approval does not cover a cart that changed after it was granted", async () => {
		const ready = await createReady();
		await completeCall(ready.id);
		const [approval] = approvals._listApprovalsForTest();
		approvals._setApprovalStatusForTest(approval!.id, "approved");
		// The cart grew after the merchant approved the old amount.
		saleor.current.checkouts.get(ready.id)!.lines[0]!.quantity = 3;

		const res = await completeCall(ready.id);
		expect(res.body.status).toBe("requires_escalation");
		expect(approvals._listApprovalsForTest()).toHaveLength(2);
		expect(charge).not.toHaveBeenCalled();
	});

	it("a cart over the per-session cap is refused without asking the merchant", async () => {
		auth.agent = agent({
			spending_limit: { per_session_cents: 900_00, per_day_cents: null, per_month_cents: null },
		});
		const ready = await createReady();
		const res = await completeCall(ready.id);
		expect(res.body.messages[0]).toMatchObject({ code: "spending_limit_exceeded" });
		expect(approvals._listApprovalsForTest()).toHaveLength(0);
	});
});

describe("H1 / M5 / SEC-06: money-path races on the UCP wire", () => {
	beforeEach(() => serve("2026-08-25"));

	it("two spellings of the same checkout id share one completion", async () => {
		const ready = await createReady();
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		charge.mockImplementation(async () => {
			await gate;
			return charged;
		});

		const a = completeCall(ready.id);
		// A holds the lock and is charging; B, under the other spelling, must see it.
		await vi.waitFor(() => expect(charge).toHaveBeenCalledOnce());
		const b = await completeCall(`${ready.id}=`);
		release();
		const statuses = [(await a).body.status, b.body.status].sort();
		expect(statuses).toEqual(["complete_in_progress", "completed"]);
		expect(charge).toHaveBeenCalledOnce();
		expect(charge.mock.calls[0]![0]).toBe(ready.id);
	});

	it("a cart mutation under an alias is refused while the checkout is being completed", async () => {
		const ready = await createReady();
		expect(await acquireLock(checkoutCompletionLockKey(ready.id))).toBe(true);
		const caller = {
			agent: { ...agent(), id: saleor.current.checkouts.get(ready.id)!.metadata.get("ucp.agent_id")! },
		};
		const res = await loadOwnedCheckout(`.${ready.id}`, caller, "not found", { forMutation: true });
		expect(res.ok).toBe(false);
		expect(res.ok ? 0 : res.status).toBe(409);
	});

	it("M5: an unknown payment outcome is not charged twice; once Saleor reports it paid, it completes", async () => {
		const ready = await createReady();
		charge.mockResolvedValueOnce({ ok: false, uncertain: true, error: "pending" });

		const first = await completeCall(ready.id);
		expect(first.body.messages[0]).toMatchObject({ code: "payment_failed" });

		const retry = await completeCall(ready.id);
		expect(retry.body.status).toBe("complete_in_progress");
		expect(retry.body.messages[0]).toMatchObject({ code: "invalid_state" });
		expect(charge).toHaveBeenCalledOnce();

		saleor.current.checkouts.get(ready.id)!.chargeStatus = "FULL";
		const done = await completeCall(ready.id);
		expect(done.body.status).toBe("completed");
		expect(charge).toHaveBeenCalledOnce();
	});

	it("SEC-06: 10 concurrent completions under a day cap that fits one → exactly one is charged", async () => {
		// Each checkout: 250 Kč + 79 Kč shipping = 329 Kč; the day cap allows one.
		auth.agent = agent({
			spending_limit: { per_session_cents: 10_000_00, per_day_cents: 500_00, per_month_cents: null },
		});
		const ids: string[] = [];
		for (let i = 0; i < 10; i++) ids.push((await createReady({ variant: V2, quantity: 1 })).id);
		charge.mockImplementation(async () => {
			await new Promise((r) => setTimeout(r, 5));
			return charged;
		});

		const replies = await Promise.all(ids.map((id) => completeCall(id)));
		expect(charge).toHaveBeenCalledTimes(1);
		expect(charge.mock.calls[0]![3]).toBe(329);
		expect(replies.filter((r) => r.body.status === "completed")).toHaveLength(1);
		const refused = replies.filter((r) => r.body.status === "requires_escalation");
		expect(refused).toHaveLength(9);
		for (const r of refused) expect(r.body.messages[0].code).toBe("spending_limit_exceeded");
	});

	it("SEC-06: a declined payment releases the reservation (the cap is not burned)", async () => {
		auth.agent = agent({
			spending_limit: { per_session_cents: 10_000_00, per_day_cents: 500_00, per_month_cents: null },
		});
		const a = await createReady({ variant: V2, quantity: 1 });
		const b = await createReady({ variant: V2, quantity: 1 });
		charge.mockResolvedValueOnce({ ok: false, error: "card_declined" });

		expect((await completeCall(a.id)).body.messages[0]).toMatchObject({ code: "payment_failed" });
		expect((await completeCall(b.id)).body.status).toBe("completed");
	});

	it("SEC-06: payment captured but the order not placed → a retry completes WITHOUT charging again", async () => {
		const ready = await createReady();
		saleor.current.failNextComplete();

		const first = await completeCall(ready.id);
		expect(first.body.status).toBe("ready_for_complete");
		expect(first.body.messages[0]).toMatchObject({ code: "completion_failed", path: "$.status" });

		const retry = await completeCall(ready.id);
		expect(retry.body.status).toBe("completed");
		expect(charge).toHaveBeenCalledOnce();
	});

	it("review #3: a paid but not completed checkout cannot be canceled or changed", async () => {
		const ready = await createReady();
		saleor.current.failNextComplete();
		expect((await completeCall(ready.id)).body.messages[0]).toMatchObject({ code: "completion_failed" });

		const canceled = await call(
			cancel(request("POST", `/checkout-sessions/${ready.id}/cancel`), params(ready.id)),
		);
		expect(canceled.body.status).not.toBe("canceled");
		expect(canceled.body.messages[0]).toMatchObject({ code: "invalid_state" });

		const shrunk = await call(
			update(
				request("PUT", `/checkout-sessions/${ready.id}`, { ...readyBody(V1, 1), id: ready.id }),
				params(ready.id),
			),
		);
		expect(shrunk.body.messages[0]).toMatchObject({ code: "invalid_state" });
		expect(shrunk.body.line_items[0].quantity).toBe(2);

		// Completing is the way forward, without a second charge.
		const retry = await completeCall(ready.id);
		expect(retry.body.status).toBe("completed");
		expect(charge).toHaveBeenCalledOnce();
	});

	it("review #4: a failed placement is not replayed for the same Idempotency-Key", async () => {
		const ready = await createReady();
		saleor.current.failNextComplete();
		const key = crypto.randomUUID();
		const first = await completeCall(ready.id, payment(), { idempotencyKey: key });
		expect(first.body.messages[0]).toMatchObject({ code: "completion_failed" });

		const retry = await completeCall(ready.id, payment(), { idempotencyKey: key });
		expect(retry.body.status).toBe("completed");
		expect(charge).toHaveBeenCalledOnce();

		// The terminal outcome is replayed.
		const again = await completeCall(ready.id, payment(), { idempotencyKey: key });
		expect(again.body).toEqual(retry.body);
		expect(charge).toHaveBeenCalledOnce();
	});

	it("review #5: a completion and a change never overlap", async () => {
		const ready = await createReady();
		const lock = checkoutMutationLockKey(ready.id);
		// A change is in flight: the completion backs off without charging.
		expect(await acquireLock(lock)).toBe(true);
		const key = crypto.randomUUID();
		const blocked = await completeCall(ready.id, payment(), { idempotencyKey: key });
		expect(blocked.body.status).not.toBe("completed");
		expect(blocked.body.messages[0]).toMatchObject({ code: "invalid_state" });
		expect(charge).not.toHaveBeenCalled();
		await releaseLock(lock);

		// Not replayed: the same key completes once the change is done.
		expect((await completeCall(ready.id, payment(), { idempotencyKey: key })).body.status).toBe("completed");

		// A completion in flight: a change is refused.
		const other = await createReady();
		expect(await acquireLock(checkoutCompletionLockKey(other.id))).toBe(true);
		const refused = await call(
			update(
				request("PUT", `/checkout-sessions/${other.id}`, { ...readyBody(V1, 1), id: other.id }),
				params(other.id),
			),
		);
		expect(refused.body.messages[0]).toMatchObject({ code: "invalid_state" });
		expect(refused.body.line_items[0].quantity).toBe(2);
	});
});

describe("conformance mock payment handler", () => {
	function serveLoopback(version: string) {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => profileResponse(version)),
		);
	}

	beforeEach(() => {
		vi.stubEnv("UCP_CONFORMANCE_MODE", "true");
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "http://localhost:3000");
		serve("2026-08-25");
		serveLoopback("2026-08-25");
	});

	const conformance: RequestOptions = { key: null, profileUrl: LOOPBACK_PROFILE_URL };

	it("pays with success_token and declines fail_token for the local conformance identity", async () => {
		const ready = await createReady(conformance);
		expect(Object.keys(ready.ucp.payment_handlers)).toContain("com.example.conformance.mock_payment");

		const declined = await completeCall(ready.id, payment("fail_token", "mock_payment_handler"), conformance);
		expect(declined.body.messages[0]).toMatchObject({ code: "payment_failed" });

		const paid = await completeCall(ready.id, payment("success_token", "mock_payment_handler"), conformance);
		expect(paid.body.status).toBe("completed");
		expect(charge).not.toHaveBeenCalled();
	});

	it("an authenticated agent cannot pay with it, even in conformance mode", async () => {
		const ready = await createReady();
		const { body } = await completeCall(ready.id, payment("success_token", "mock_payment_handler"));
		expect(body.messages[0]).toMatchObject({ code: "invalid_input", path: "$.payment.instruments" });
		expect(saleor.current.orders).toHaveLength(0);
	});

	it("outside conformance mode it is neither listed nor usable", async () => {
		vi.stubEnv("UCP_CONFORMANCE_MODE", "");
		const ready = await createReady();
		expect(Object.keys(ready.ucp.payment_handlers)).not.toContain("com.example.conformance.mock_payment");
		const { body } = await completeCall(ready.id, payment("success_token", "mock_payment_handler"));
		expect(body.messages[0]).toMatchObject({ code: "invalid_input", path: "$.payment.instruments" });
	});
});
