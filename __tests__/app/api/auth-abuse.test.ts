/**
 * SEC-14 (code review 2026-12-13): customer auth endpoints.
 *
 *  1. /api/auth/register and /api/auth/set-password are rate limited
 *     (per IP + per email) like /api/auth/reset-password already was.
 *  2. The `redirectUrl` that Saleor embeds in verification / reset / deletion
 *     e-mails may only point at this storefront's own origin — a foreign one
 *     from the request body is replaced by the server-built default.
 *  3. /api/auth/set-password no longer sets the stray "token"/"refreshToken"
 *     cookies and no longer returns the JWT in the JSON body.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const gql = vi.hoisted(() => ({
	raw: vi.fn(),
	authed: vi.fn(),
}));

vi.mock("@/lib/graphql", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/graphql")>();
	return { ...actual, executeRawGraphQL: gql.raw, executeAuthenticatedGraphQL: gql.authed };
});

const cookieJar = vi.hoisted(() => ({ set: vi.fn() }));
vi.mock("next/headers", () => ({
	cookies: async () => ({ set: cookieJar.set, get: () => undefined, delete: () => {} }),
	headers: async () => new Headers(),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

import { NextRequest } from "next/server";
import { _resetStore } from "@/lib/store";

function post(path: string, body: unknown, ip = "203.0.113.20"): NextRequest {
	return new NextRequest(`http://localhost:3000${path}`, {
		method: "POST",
		headers: { "content-type": "application/json", "cf-connecting-ip": ip },
		body: JSON.stringify(body),
	});
}

function lastVariables(mock: typeof gql.raw): Record<string, unknown> {
	const call = mock.mock.calls.at(-1)?.[0] as { variables: Record<string, unknown> };
	return call.variables;
}

describe("SEC-14: auth endpoint abuse + redirectUrl", () => {
	beforeEach(() => {
		_resetStore();
		gql.raw.mockReset();
		gql.authed.mockReset();
		cookieJar.set.mockReset();
		vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "https://shop.example");
	});
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	describe("/api/auth/register", () => {
		const body = (i: number, extra: Record<string, unknown> = {}) => ({
			email: `user${i}@example.com`,
			password: "correct-horse",
			channel: "default-channel",
			redirectUrl: "https://shop.example/default-channel/login",
			...extra,
		});

		beforeEach(() => {
			gql.raw.mockResolvedValue({
				ok: true,
				data: { accountRegister: { user: { id: "U1", email: "x@example.com" }, errors: [] } },
			});
		});

		it("is rate limited per IP", async () => {
			const { POST } = await import("@/app/api/auth/register/route");
			const statuses: number[] = [];
			for (let i = 0; i < 15; i++) statuses.push((await POST(post("/api/auth/register", body(i)))).status);
			expect(statuses[0]).toBe(200);
			expect(statuses).toContain(429);
		});

		it("is rate limited per email (across IPs)", async () => {
			const { POST } = await import("@/app/api/auth/register/route");
			const statuses: number[] = [];
			for (let i = 0; i < 8; i++) {
				statuses.push((await POST(post("/api/auth/register", body(0), `198.51.100.${i}`))).status);
			}
			expect(statuses).toContain(429);
		});

		it("replaces a foreign redirectUrl with the storefront's own", async () => {
			const { POST } = await import("@/app/api/auth/register/route");
			const res = await POST(
				post("/api/auth/register", body(1, { redirectUrl: "https://evil.example/steal" })),
			);
			expect(res.status).toBe(200);
			const input = lastVariables(gql.raw).input as { redirectUrl: string };
			expect(input.redirectUrl).toBe("https://shop.example/default-channel/login");
		});

		it("keeps a same-origin redirectUrl", async () => {
			const { POST } = await import("@/app/api/auth/register/route");
			await POST(
				post(
					"/api/auth/register",
					body(2, { redirectUrl: "https://shop.example/default-channel/login?x=1" }),
				),
			);
			const input = lastVariables(gql.raw).input as { redirectUrl: string };
			expect(input.redirectUrl).toBe("https://shop.example/default-channel/login?x=1");
		});

		it("rejects a malformed channel slug", async () => {
			const { POST } = await import("@/app/api/auth/register/route");
			const res = await POST(post("/api/auth/register", body(3, { channel: "../../evil" })));
			expect(res.status).toBe(400);
			expect(gql.raw).not.toHaveBeenCalled();
		});
	});

	describe("/api/auth/reset-password", () => {
		it("replaces a foreign redirectUrl with the storefront's own", async () => {
			gql.raw.mockResolvedValue({ ok: true, data: { requestPasswordReset: { errors: [] } } });
			const { POST } = await import("@/app/api/auth/reset-password/route");
			const res = await POST(
				post("/api/auth/reset-password", {
					email: "victim@example.com",
					channel: "default-channel",
					redirectUrl: "https://evil.example/reset",
				}),
			);
			expect(res.status).toBe(200);
			expect(lastVariables(gql.raw).redirectUrl).toBe("https://shop.example/default-channel/login");
		});
	});

	describe("/api/auth/set-password", () => {
		const body = { email: "alice@example.com", token: "reset-token", password: "new-password-123" };

		it("does not set stray auth cookies or return the JWT", async () => {
			gql.raw.mockResolvedValue({
				ok: true,
				data: { setPassword: { token: "saleor-jwt", refreshToken: "saleor-rt", errors: [] } },
			});
			const { POST } = await import("@/app/api/auth/set-password/route");
			const res = await POST(post("/api/auth/set-password", body));
			expect(res.status).toBe(200);
			const json = (await res.json()) as Record<string, unknown>;
			expect(json.success).toBe(true);
			expect(json).not.toHaveProperty("token");
			expect(JSON.stringify(json)).not.toContain("saleor-jwt");
			expect(cookieJar.set).not.toHaveBeenCalled();
		});

		it("is rate limited per IP", async () => {
			gql.raw.mockResolvedValue({
				ok: true,
				data: {
					setPassword: { errors: [{ field: "token", message: "Invalid token", code: "INVALID_TOKEN" }] },
				},
			});
			const { POST } = await import("@/app/api/auth/set-password/route");
			const statuses: number[] = [];
			for (let i = 0; i < 35; i++) {
				statuses.push((await POST(post("/api/auth/set-password", { ...body, token: `guess-${i}` }))).status);
			}
			expect(statuses[0]).toBe(400);
			expect(statuses).toContain(429);
		});

		it("junk attempts with a victim's e-mail from other IPs do not lock out the real reset", async () => {
			gql.raw.mockResolvedValue({
				ok: true,
				data: {
					setPassword: { errors: [{ field: "token", message: "Invalid token", code: "INVALID_TOKEN" }] },
				},
			});
			const { POST } = await import("@/app/api/auth/set-password/route");
			for (let i = 0; i < 20; i++) {
				await POST(post("/api/auth/set-password", { ...body, token: `junk-${i}` }, `192.0.2.${i}`));
			}
			gql.raw.mockResolvedValue({
				ok: true,
				data: { setPassword: { token: "saleor-jwt", refreshToken: "saleor-rt", errors: [] } },
			});
			const res = await POST(post("/api/auth/set-password", body, "198.51.100.77"));
			expect(res.status).toBe(200);
		});
	});

	describe("requestAccountDeletion server action", () => {
		it("never forwards a foreign redirectUrl to Saleor", async () => {
			gql.authed.mockResolvedValue({ ok: true, data: { accountRequestDeletion: { errors: [] } } });
			const { requestAccountDeletion } = await import("@/app/[channel]/(main)/account/actions");
			const fd = new FormData();
			fd.set("redirectUrl", "https://evil.example/confirm");
			fd.set("channel", "default-channel");
			const result = await requestAccountDeletion(fd);
			expect(result.success).toBe(true);
			const vars = (gql.authed.mock.calls.at(-1)?.[1] as { variables: { redirectUrl: string } }).variables;
			expect(vars.redirectUrl).toBe("https://shop.example/default-channel");
		});
	});
});
