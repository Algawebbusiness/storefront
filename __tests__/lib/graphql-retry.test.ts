/**
 * QUAL-03 (point 3): a mutation must not be re-sent after an outcome-unknown
 * failure (5xx, timeout, connection reset) — Saleor may already have applied
 * it (e.g. checkoutLinesAdd would stack the quantity twice). Only a 429
 * (request rejected, not processed) or a refused connection (never reached
 * Saleor) is safe to retry. Queries keep the old retry behaviour. The
 * authenticated path gets the request timeout too.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TypedDocumentString } from "@/gql/graphql";

const authFetch = vi.hoisted(() => ({ init: undefined as RequestInit | undefined }));
vi.mock("@/lib/auth/server", () => ({
	getServerAuthClient: async () => ({
		fetchWithAuth: (url: string, init: RequestInit) => {
			authFetch.init = init;
			return fetch(url, init);
		},
	}),
}));

const MUTATION = new TypedDocumentString<{ ok: boolean }, { id: string }>(
	`fragment Bits on Checkout { id }
	mutation CheckoutAddLine($id: ID!) { checkoutLinesAdd(id: $id) { checkout { ...Bits } } }`,
);
const QUERY = new TypedDocumentString<{ ok: boolean }, { id: string }>(
	`# a leading comment mentioning mutation
	query ProductDetails($id: ID!) { product(id: $id) { id } }`,
);

function unavailable() {
	return new Response("busy", { status: 503, headers: { "Retry-After": "0" } });
}
function ok() {
	return new Response(JSON.stringify({ data: { ok: true } }), { status: 200 });
}

describe("graphql.ts retry policy", () => {
	beforeEach(() => {
		vi.stubEnv("NEXT_PUBLIC_SALEOR_API_URL", "https://saleor.example/graphql/");
		vi.stubEnv("NEXT_BUILD_RETRIES", "2");
		vi.spyOn(console, "warn").mockImplementation(() => {});
		authFetch.init = undefined;
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it("does NOT retry a mutation after a 5xx (outcome unknown)", async () => {
		const fetchMock = vi.fn().mockResolvedValueOnce(unavailable()).mockResolvedValue(ok());
		vi.stubGlobal("fetch", fetchMock);
		const { executePublicGraphQL } = await import("@/lib/graphql");
		const result = await executePublicGraphQL(MUTATION, { variables: { id: "1" }, cache: "no-cache" });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.ok).toBe(false);
	});

	it("retries a mutation after 429 (not processed)", async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response("slow down", { status: 429, headers: { "Retry-After": "0" } }))
			.mockResolvedValue(ok());
		vi.stubGlobal("fetch", fetchMock);
		const { executePublicGraphQL } = await import("@/lib/graphql");
		const result = await executePublicGraphQL(MUTATION, { variables: { id: "1" }, cache: "no-cache" });
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(result.ok).toBe(true);
	});

	it("does NOT retry a mutation after a timeout / reset", async () => {
		const reset = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
		const fetchMock = vi.fn().mockRejectedValueOnce(reset).mockResolvedValue(ok());
		vi.stubGlobal("fetch", fetchMock);
		const { executePublicGraphQL } = await import("@/lib/graphql");
		const result = await executePublicGraphQL(MUTATION, { variables: { id: "1" }, cache: "no-cache" });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(result.ok).toBe(false);
	});

	it("retries a mutation whose connection was refused (never reached Saleor)", async () => {
		const refused = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
		const fetchMock = vi.fn().mockRejectedValueOnce(refused).mockResolvedValue(ok());
		vi.stubGlobal("fetch", fetchMock);
		vi.stubEnv("NEXT_BUILD_RETRIES", "1");
		const { executePublicGraphQL } = await import("@/lib/graphql");
		const result = await executePublicGraphQL(MUTATION, { variables: { id: "1" }, cache: "no-cache" });
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(result.ok).toBe(true);
	});

	it("still retries a query after a 5xx", async () => {
		const fetchMock = vi.fn().mockResolvedValueOnce(unavailable()).mockResolvedValue(ok());
		vi.stubGlobal("fetch", fetchMock);
		const { executePublicGraphQL } = await import("@/lib/graphql");
		const result = await executePublicGraphQL(QUERY, { variables: { id: "1" } });
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(result.ok).toBe(true);
	});

	it("the authenticated path carries a timeout signal", async () => {
		vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok()));
		const { executeAuthenticatedGraphQL } = await import("@/lib/graphql");
		await executeAuthenticatedGraphQL(QUERY, { variables: { id: "1" }, cache: "no-cache" });
		expect(authFetch.init?.signal).toBeInstanceOf(AbortSignal);
	});
});

describe("operationKind", () => {
	it("classifies documents by their first executable definition", async () => {
		const { operationKind } = await import("@/lib/graphql");
		expect(operationKind("mutation A { a }")).toBe("mutation");
		expect(operationKind("fragment F on T { mutation }\nmutation B { b { ...F } }")).toBe("mutation");
		expect(operationKind("# mutation in a comment\nquery C { c }")).toBe("query");
		expect(operationKind("{ shorthand }")).toBe("query");
		expect(operationKind("fragment F on T { x }\nquery D { ...F }")).toBe("query");
		expect(operationKind("subscription E { e }")).toBe("subscription");
	});
});
