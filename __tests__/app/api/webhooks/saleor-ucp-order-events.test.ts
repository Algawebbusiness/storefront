/**
 * Saleor order events → UCP order webhooks (spec PR 13). Every order event
 * but ORDER_CREATED forwards the order's snapshot to the subscribed platform
 * (the completion that placed the order sends "order created" itself); an
 * unauthenticated Saleor call forwards nothing.
 */
import { createHmac } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sendOrderEvent = vi.fn(async () => null);
vi.mock("@/lib/channels/ucp/order/webhooks", () => ({ sendOrderEvent }));

const { POST: saleorWebhook } = await import("@/app/api/webhooks/saleor/route");

const SECRET = "test-webhook-secret";

function saleorEvent(event: string, orderId = "T3JkZXI6MQ==", signature?: string): Request {
	const body = JSON.stringify({ event, order: { id: orderId, number: "1001" } });
	return new Request("https://store.example/api/webhooks/saleor", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"Saleor-Signature": signature ?? createHmac("sha256", SECRET).update(body).digest("hex"),
		},
		body,
	});
}

beforeEach(() => {
	sendOrderEvent.mockClear();
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.stubEnv("SALEOR_WEBHOOK_SECRET", SECRET);
	vi.stubEnv("SALEOR_APP_TOKEN", "");
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("Saleor order events → UCP order webhooks", () => {
	it.each([
		"ORDER_UPDATED",
		"ORDER_FULFILLED",
		"ORDER_CANCELLED",
		"ORDER_EXPIRED",
		"ORDER_PAID",
		"ORDER_FULLY_PAID",
		"ORDER_REFUNDED",
		"ORDER_FULLY_REFUNDED",
		"ORDER_RETURN_REQUESTED",
	])("%s forwards the order snapshot", async (event) => {
		const res = await saleorWebhook(saleorEvent(event));
		expect(res.status).toBe(200);
		await vi.waitFor(() => expect(sendOrderEvent).toHaveBeenCalledOnce());
		expect(sendOrderEvent).toHaveBeenCalledWith("T3JkZXI6MQ==", { occurredAt: expect.any(Number) });
	});

	it("ORDER_CREATED does not (the completion already sent 'order created')", async () => {
		expect((await saleorWebhook(saleorEvent("ORDER_CREATED"))).status).toBe(200);
		await new Promise((r) => setTimeout(r, 10));
		expect(sendOrderEvent).not.toHaveBeenCalled();
	});

	it("an event with a bad Saleor signature forwards nothing", async () => {
		expect((await saleorWebhook(saleorEvent("ORDER_FULFILLED", "T3JkZXI6MQ==", "00"))).status).toBe(401);
		await new Promise((r) => setTimeout(r, 10));
		expect(sendOrderEvent).not.toHaveBeenCalled();
	});
});
