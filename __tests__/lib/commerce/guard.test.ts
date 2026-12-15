import { beforeEach, describe, expect, it, vi } from "vitest";

const checkLimits = vi.fn();
const logAgentAction = vi.fn();

vi.mock("@/lib/commerce/identity/limits", () => ({ checkLimits: (...a: unknown[]) => checkLimits(...a) }));
vi.mock("@/lib/commerce/identity/activity-log", async (importActual) => {
	const actual = await importActual<typeof import("@/lib/commerce/identity/activity-log")>();
	return { ...actual, logAgentAction: (...a: unknown[]) => logAgentAction(...a) };
});

import { runGuarded } from "@/lib/commerce/guard";
import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";
import type { Principal } from "@/lib/commerce/model/principal";

function principal(scope: string[]): Principal {
	return {
		channel: "mcp",
		authMethod: "oauth",
		agent: { id: "agent-1", scope } as unknown as AgentIdentity,
	};
}

beforeEach(() => {
	checkLimits.mockReset().mockResolvedValue({ allowed: true });
	logAgentAction.mockReset();
});

describe("runGuarded", () => {
	it("refuses a missing scope before computing the amount or touching limits", async () => {
		const amount = vi.fn();
		const fn = vi.fn();
		const out = await runGuarded(
			principal(["catalog.read"]),
			{ action: "checkout.complete", scope: "checkout.complete", amountCents: amount },
			fn,
		);
		expect(out).toEqual({ kind: "forbidden", reason: "Agent missing scope: checkout.complete" });
		expect(amount).not.toHaveBeenCalled();
		expect(checkLimits).not.toHaveBeenCalled();
		expect(fn).not.toHaveBeenCalled();
	});

	it("passes the amount and session to the limiter and stops on a cap", async () => {
		checkLimits.mockResolvedValue({ allowed: false, reason: "per_session cap", retry_after_s: 30 });
		const fn = vi.fn();
		const out = await runGuarded(
			principal(["checkout.complete"]),
			{
				action: "checkout.complete",
				scope: "checkout.complete",
				resourceId: "ck_1",
				amountCents: async () => 5000,
			},
			fn,
		);
		expect(out).toEqual({ kind: "rate_limited", reason: "per_session cap", retryAfterSeconds: 30 });
		expect(checkLimits).toHaveBeenCalledWith(expect.objectContaining({ id: "agent-1" }), 5000, "ck_1");
		expect(fn).not.toHaveBeenCalled();
		expect(logAgentAction).not.toHaveBeenCalled();
	});

	it("runs fn, logs one entry with the reported amount and scrubbed body", async () => {
		const out = await runGuarded(
			principal(["checkout.complete"]),
			{
				action: "checkout.complete",
				scope: "checkout.complete",
				resourceId: "ck_1",
				requestBody: JSON.stringify({ email: "jana@example.cz" }),
				statusCode: (v: { status: number }) => v.status,
			},
			async (ctx) => {
				expect(ctx.principal.agent.id).toBe("agent-1");
				ctx.reportAmountCents(1234);
				return { status: 201 };
			},
		);
		expect(out).toEqual({ kind: "ok", value: { status: 201 } });
		expect(logAgentAction).toHaveBeenCalledTimes(1);
		const entry = logAgentAction.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(entry).toMatchObject({
			agent_id: "agent-1",
			action: "checkout.complete",
			scope: "checkout.complete",
			resource_id: "ck_1",
			amount_cents: 1234,
			status: "success",
			status_code: 201,
		});
		expect(String(entry.request_summary)).not.toContain("jana@example.cz");
	});

	it("does not summarize the body when logRequestBody is false", async () => {
		await runGuarded(
			principal(["checkout.complete"]),
			{
				action: "a",
				scope: "checkout.complete",
				requestBody: '{"payment_token":"x"}',
				logRequestBody: false,
			},
			async () => "done",
		);
		expect(logAgentAction.mock.calls[0]?.[0]).not.toHaveProperty("request_summary");
	});

	it("classifies 4xx results and logs thrown errors as 500 before rethrowing", async () => {
		await runGuarded(
			principal(["cart.create"]),
			{ action: "cart.read", scope: "cart.create", statusCode: () => 404 },
			async () => null,
		);
		expect(logAgentAction.mock.calls[0]?.[0]).toMatchObject({ status: "error", status_code: 404 });

		await expect(
			runGuarded(principal(["cart.create"]), { action: "cart.read", scope: "cart.create" }, async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(logAgentAction.mock.calls[1]?.[0]).toMatchObject({ status: "error", status_code: 500 });
	});
});
