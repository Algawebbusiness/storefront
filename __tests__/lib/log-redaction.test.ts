/**
 * SEC-09 (code review 2026-12-13): payment tokens, passwords, API keys and
 * buyer names must never reach logs (console / Payload `agent-activity`).
 */

import { describe, expect, it } from "vitest";
import { buildRequestSummary } from "@/lib/commerce/identity/activity-log";
import { formatVariablesForLog } from "@/lib/graphql";

describe("buildRequestSummary redacts credentials and names", () => {
	it("UCP complete body: nested payment.token", () => {
		const s = buildRequestSummary(
			JSON.stringify({ payment: { type: "com.stripe.shared_payment_token", token: "spt_live_SECRET123" } }),
		);
		expect(s).not.toContain("spt_live_SECRET123");
		expect(s).toContain("com.stripe.shared_payment_token");
	});

	it("ACP complete body: payment_token", () => {
		expect(buildRequestSummary(JSON.stringify({ payment_token: "spt_live_SECRET456" }))).not.toContain(
			"SECRET456",
		);
	});

	it("secrets and passwords under any common key", () => {
		const s = buildRequestSummary(
			JSON.stringify({
				client_secret: "cs_SECRET",
				password: "hunter2-SECRET",
				newPassword: "SECRET-new",
				api_key: "sk_SECRET",
				authorization: "Bearer SECRET",
				refresh_token: "rt_SECRET",
			}),
		);
		expect(s).not.toMatch(/SECRET|hunter2/);
	});

	it("buyer names and camelCase address fields", () => {
		const s = buildRequestSummary(
			JSON.stringify({
				buyer: {
					first_name: "Alice",
					last_name: "Liddell",
					shipping_address: {
						firstName: "Alice",
						lastName: "Liddell",
						streetAddress1: "1 Rabbit Hole",
						postalCode: "11000",
					},
				},
			}),
		);
		expect(s).not.toMatch(/Alice|Liddell|Rabbit|11000/);
	});
});

describe("formatVariablesForLog masks sensitive GraphQL variables", () => {
	it("passwords and tokens (PasswordChange / tokenRefresh) are masked", () => {
		const out = formatVariablesForLog({
			oldPassword: "old-SECRET",
			newPassword: "new-SECRET",
			refreshToken: "rt-SECRET",
			email: "alice@example.com",
			slug: "red-shirt",
		});
		expect(out).not.toMatch(/SECRET|alice@example\.com/);
		expect(out).toContain("slug=red-shirt");
	});

	it("nested input objects are masked too", () => {
		const out = formatVariablesForLog({ input: { email: "alice@example.com", password: "SECRET" } });
		expect(out).not.toMatch(/SECRET|alice@/);
	});
});

describe("agent webhook delivery log", () => {
	it("logs only origin + path of the webhook URL", async () => {
		const { logSafeUrl } = await import("@/lib/protocols/shared/agent-webhooks");
		const out = logSafeUrl("https://user:pw@hooks.example.com/ucp/events?token=SECRET#frag");
		expect(out).toBe("https://hooks.example.com/ucp/events");
	});
});
