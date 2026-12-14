/**
 * Adversarial review M4 + M5 (SEC-06 follow-up): what a payment attempt
 * really did must decide what happens to the paid marker and the spend
 * reservation.
 *
 *  - M4: `processStripePayment` reported success for ANY transaction result
 *    without errors (and asked Saleor for `transaction.status`, a field this
 *    Saleor schema doesn't have). The outcome now comes from
 *    `transactionEvent.type` + charged/authorized amounts.
 *  - M5: a request Saleor provably never executed (HTTP 4xx, GraphQL
 *    validation errors with no data) is a definite non-charge, not an
 *    "uncertain" one that keeps the reservation.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const mockSaleorQuery = vi.fn();
vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: (...args: unknown[]) => mockSaleorQuery(...args),
	getDefaultChannel: () => "default-channel",
}));

const { processStripePayment } = await import("@/lib/protocols/shared/payment");
const { TRANSACTION_INITIALIZE_MUTATION, TRANSACTION_PROCESS_MUTATION } =
	await import("@/lib/commerce/saleor/checkout.queries");

const money = (amount: number) => ({ amount, currency: "USD" });
function tx(charged = 0, authorized = 0) {
	return { id: "tr_1", chargedAmount: money(charged), authorizedAmount: money(authorized) };
}
function init(eventType: string | null, transaction = tx(), message: string | null = null) {
	return {
		ok: true,
		data: {
			transactionInitialize: {
				transaction,
				transactionEvent: eventType ? { type: eventType, message } : null,
				data: { client_secret: "x" },
				errors: [],
			},
		},
	};
}
function processed(eventType: string | null, transaction = tx(), message: string | null = null) {
	return {
		ok: true,
		data: {
			transactionProcess: {
				transaction,
				transactionEvent: eventType ? { type: eventType, message } : null,
				data: null,
				errors: [],
			},
		},
	};
}

afterEach(() => mockSaleorQuery.mockReset());

describe("processStripePayment outcome", () => {
	it("does not ask Saleor for transaction.status (not in the schema)", () => {
		for (const doc of [TRANSACTION_INITIALIZE_MUTATION, TRANSACTION_PROCESS_MUTATION]) {
			expect(doc).toMatch(/transactionEvent\s*\{[^}]*type/);
			expect(doc).not.toMatch(/transaction\s*\{[^}]*\bstatus\b/);
		}
	});

	it("CHARGE_SUCCESS on initialize → charged, no process call", async () => {
		mockSaleorQuery.mockResolvedValueOnce(init("CHARGE_SUCCESS", tx(50)));
		const r = await processStripePayment("co", "tok", "spt", 50);
		expect(r).toMatchObject({ ok: true, status: "CHARGED", transactionId: "tr_1" });
		expect(mockSaleorQuery).toHaveBeenCalledTimes(1);
	});

	it("a charged amount covering the total counts as charged whatever the event says", async () => {
		mockSaleorQuery.mockResolvedValueOnce(init("INFO", tx(50)));
		expect(await processStripePayment("co", "tok", "spt", 50)).toMatchObject({ ok: true, status: "CHARGED" });
	});

	it("AUTHORIZATION_SUCCESS after process → authorized", async () => {
		mockSaleorQuery
			.mockResolvedValueOnce(init("AUTHORIZATION_ACTION_REQUIRED"))
			.mockResolvedValueOnce(processed("AUTHORIZATION_SUCCESS", tx(0, 50)));
		expect(await processStripePayment("co", "tok", "spt", 50)).toMatchObject({
			ok: true,
			status: "AUTHORIZED",
		});
	});

	it("CHARGE_FAILURE is a definite refusal", async () => {
		mockSaleorQuery
			.mockResolvedValueOnce(init("CHARGE_ACTION_REQUIRED"))
			.mockResolvedValueOnce(processed("CHARGE_FAILURE", tx(), "card_declined"));
		const r = await processStripePayment("co", "tok", "spt", 50);
		expect(r.ok).toBe(false);
		expect(r.uncertain).toBeFalsy();
		expect(r.error).toMatch(/card_declined/);
	});

	it("still needing customer action after process is a definite non-charge", async () => {
		mockSaleorQuery
			.mockResolvedValueOnce(init("CHARGE_ACTION_REQUIRED"))
			.mockResolvedValueOnce(processed("CHARGE_ACTION_REQUIRED"));
		const r = await processStripePayment("co", "tok", "spt", 50);
		expect(r.ok).toBe(false);
		expect(r.uncertain).toBeFalsy();
	});

	it("a pending charge (CHARGE_REQUEST) is reported as uncertain, never as success", async () => {
		mockSaleorQuery
			.mockResolvedValueOnce(init("CHARGE_REQUEST"))
			.mockResolvedValueOnce(processed("CHARGE_REQUEST"));
		const r = await processStripePayment("co", "tok", "spt", 50);
		expect(r.ok).toBe(false);
		expect(r.uncertain).toBe(true);
	});

	it("a request Saleor never executed is definite; a transport failure is uncertain", async () => {
		mockSaleorQuery.mockResolvedValueOnce({ ok: false, error: "Cannot query field", definite: true });
		expect((await processStripePayment("co", "tok", "spt", 50)).uncertain).toBeFalsy();
		mockSaleorQuery.mockResolvedValueOnce({ ok: false, error: "Upstream request failed" });
		expect((await processStripePayment("co", "tok", "spt", 50)).uncertain).toBe(true);
	});
});

describe("saleorQuery failure classification", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	async function realSaleorQuery() {
		vi.stubEnv("NEXT_PUBLIC_SALEOR_API_URL", "https://saleor.example/graphql/");
		vi.resetModules();
		vi.doUnmock("@/lib/commerce/saleor/client");
		const mod = await import("@/lib/commerce/saleor/client");
		vi.doMock("@/lib/commerce/saleor/client", () => ({
			saleorQuery: (...args: unknown[]) => mockSaleorQuery(...args),
			getDefaultChannel: () => "default-channel",
		}));
		return mod.saleorQuery;
	}

	it.each([
		["HTTP 400", true, () => new Response("bad", { status: 400 })],
		["HTTP 429", true, () => new Response("slow down", { status: 429 })],
		[
			"GraphQL validation error, no data",
			true,
			() => Response.json({ errors: [{ message: "Cannot query field" }] }),
		],
		["HTTP 503", false, () => new Response("down", { status: 503 })],
		[
			"resolver error with partial data",
			false,
			() => Response.json({ data: { transactionInitialize: null }, errors: [{ message: "boom" }] }),
		],
	])("%s → definite=%s", async (_label, definite, respond) => {
		const saleorQuery = await realSaleorQuery();
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => respond());
		vi.spyOn(console, "error").mockImplementation(() => {});
		const r = await saleorQuery("mutation X { x }");
		expect(r.ok).toBe(false);
		expect(!r.ok && r.definite === true).toBe(definite);
	});

	it("a network failure is not definite", async () => {
		const saleorQuery = await realSaleorQuery();
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed"));
		vi.spyOn(console, "error").mockImplementation(() => {});
		const r = await saleorQuery("mutation X { x }");
		expect(!r.ok && r.definite === true).toBe(false);
	});
});
