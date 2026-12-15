/**
 * Adversarial review L12 (SEC-09 follow-up): values that still reached the
 * agent activity log (console + Payload) verbatim.
 */
import { describe, expect, it } from "vitest";
import { buildRequestSummary } from "@/lib/commerce/identity/activity-log";
import { formatVariablesForLog } from "@/lib/graphql";

describe("request summaries", () => {
	it("redacts loyalty / voucher / gift-card codes", () => {
		for (const body of [
			{ code: "GIFT-1234-SECRET" },
			{ voucher_code: "SPRING50X" },
			{ giftCard: "GC-9999" },
		]) {
			const s = buildRequestSummary(JSON.stringify(body))!;
			expect(s).not.toMatch(/GIFT-1234|SPRING50X|GC-9999/);
		}
	});

	it("drops query strings (often carrying secrets) from URLs", () => {
		const s = buildRequestSummary(
			JSON.stringify({ webhook_url: "https://hooks.agent.example/cb?sig=abc123secret&t=1" }),
		)!;
		expect(s).toContain("https://hooks.agent.example/cb");
		expect(s).not.toContain("abc123secret");
	});

	it("never echoes a body it cannot parse (it may hold a payment token)", () => {
		const s = buildRequestSummary('{"payment_token":"tok_live_SECRET", oops')!;
		expect(s).not.toContain("tok_live_SECRET");
	});

	it("keeps harmless fields readable", () => {
		expect(buildRequestSummary(JSON.stringify({ quantity: 2, country_code: "CZ" }))).toContain(
			'"quantity":2',
		);
	});
});

describe("GraphQL retry log variables", () => {
	it("masks voucher / promo codes", () => {
		expect(formatVariablesForLog({ promoCode: "SPRING50X", voucherCode: "WINTER" })).not.toMatch(
			/SPRING50X|WINTER/,
		);
	});
});
