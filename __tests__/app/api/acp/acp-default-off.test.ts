/**
 * ACP step 0 (docs/specs/acp-2026-04-17.md, decision R4): the ACP surface is
 * an experimental, non-conformant ACP-inspired API and stays OFF unless the
 * operator sets `ACP_ENABLED=true` explicitly. No other value enables it, and
 * a disabled route answers 404 before any authentication or Saleor call.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockSaleorQuery = vi.fn();
vi.mock("@/lib/commerce/saleor/client", () => ({
	saleorQuery: (...args: unknown[]) => mockSaleorQuery(...args),
	getDefaultChannel: () => "default-channel",
}));
const mockVerifyAgentRequest = vi.fn();
vi.mock("@/lib/commerce/identity/authenticate", async (importOriginal) => ({
	...(await importOriginal<object>()),
	verifyAgentRequest: (...args: unknown[]) => mockVerifyAgentRequest(...args),
}));

const createRoute = await import("@/app/api/acp/checkout/route");
const sessionRoute = await import("@/app/api/acp/checkout/[id]/route");
const completeRoute = await import("@/app/api/acp/checkout/[id]/complete/route");
const orderRoute = await import("@/app/api/acp/orders/[id]/route");
const feedRoute = await import("@/app/api/acp/products/feed/route");

const params = { params: Promise.resolve({ id: "x" }) };

function req(method: string, body?: unknown): Request {
	return new Request("https://store.example/api/acp/x", {
		method,
		headers: { Authorization: "Bearer key", "Content-Type": "application/json" },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});
}

async function allStatuses(): Promise<number[]> {
	const responses = await Promise.all([
		createRoute.POST(req("POST", { line_items: [] })),
		sessionRoute.GET(req("GET"), params),
		sessionRoute.PATCH(req("PATCH", {}), params),
		completeRoute.POST(req("POST", { payment_token: "tok" }), params),
		orderRoute.GET(req("GET"), params),
		feedRoute.GET(req("GET")),
	]);
	return responses.map((r) => r.status);
}

describe("ACP is experimental and off by default", () => {
	beforeEach(() => {
		mockSaleorQuery.mockReset();
		mockVerifyAgentRequest.mockReset();
	});
	afterEach(() => vi.unstubAllEnvs());

	it("every ACP route answers 404 when ACP_ENABLED is unset", async () => {
		vi.stubEnv("ACP_ENABLED", undefined);
		expect(await allStatuses()).toEqual([404, 404, 404, 404, 404, 404]);
		expect(mockVerifyAgentRequest).not.toHaveBeenCalled();
		expect(mockSaleorQuery).not.toHaveBeenCalled();
	});

	it.each(["1", "TRUE", "yes", "on", ""])("ACP_ENABLED=%j does not enable it", async (value) => {
		vi.stubEnv("ACP_ENABLED", value);
		expect(await allStatuses()).toEqual([404, 404, 404, 404, 404, 404]);
		expect(mockVerifyAgentRequest).not.toHaveBeenCalled();
	});
});
