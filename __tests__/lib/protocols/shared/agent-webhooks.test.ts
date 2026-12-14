/**
 * Unit tests for notifyAgent (Phase C3).
 *
 * Stubs the SSRF-safe `safeFetch` transport (SEC-05) and uses a no-op sleep so
 * retries run instantly. Verifies:
 *   - happy path: one attempt, signed headers, audit log.
 *   - retry until success.
 *   - exhaustion after max_attempts.
 *   - error capture from thrown fetch.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { notifyAgent } from "@/lib/channels/shared/agent-webhooks";
import { publishedSigningKeys } from "@/lib/channels/shared/signing";
import { verifyMessage } from "@/lib/http/http-signatures";

const fetchSpy = vi.fn<(url: string, init?: unknown) => Promise<Response>>();
vi.mock("@/lib/commerce/identity/outbound-fetch", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/commerce/identity/outbound-fetch")>()),
	safeFetch: (url: string, init?: unknown) => fetchSpy(url, init),
}));

describe("notifyAgent", () => {
	let logSpy: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		fetchSpy.mockReset();
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		logSpy.mockRestore();
	});

	const event = {
		type: "return.refunded",
		resource_type: "return" as const,
		resource_id: "ret_x",
		agent_id: "agent_a",
		payload: { status: "refunded" },
	};

	it("delivers on the first attempt with signed headers", async () => {
		fetchSpy.mockResolvedValueOnce(new Response(null, { status: 200 }));

		const out = await notifyAgent("https://agent.example/hook", event, {
			sleepMs: async () => {},
		});

		expect(out.delivered).toBe(true);
		expect(out.attempts).toBe(1);
		expect(fetchSpy).toHaveBeenCalledOnce();
		const call = fetchSpy.mock.calls[0]!;
		const init = call[1] as { method: string; headers: Record<string, string>; body: string };
		const headers = init.headers;
		expect(headers["ucp-event-type"]).toBe("return.refunded");
		expect(headers["ucp-agent"]).toMatch(/^profile="https?:\/\/.+\/\.well-known\/ucp"$/);
		expect(headers["ucp-signature"]).toBeUndefined();
		expect(init.method).toBe("POST");
		// RFC 9421: verifiable with the key from our published keys[].
		const verified = await verifyMessage(
			{ kind: "request", method: "POST", url: call[0], headers: new Headers(headers) },
			{
				keys: await publishedSigningKeys(),
				body: init.body,
				required: ["@method", "@authority", "@path", "ucp-agent", "content-digest", "content-type"],
			},
		);
		expect(verified.ok).toBe(true);

		// Audit log line emitted
		const auditLine = logSpy.mock.calls.find(
			(c: unknown[]) => typeof c[0] === "string" && (c[0] as string).startsWith("[agent-log] "),
		);
		expect(auditLine, "expected an [agent-log] line").toBeDefined();
	});

	it("retries on failure and succeeds on a later attempt", async () => {
		fetchSpy
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockResolvedValueOnce(new Response(null, { status: 500 }))
			.mockResolvedValueOnce(new Response(null, { status: 200 }));

		const out = await notifyAgent("https://agent.example/hook", event, {
			sleepMs: async () => {},
		});

		expect(out.delivered).toBe(true);
		expect(out.attempts).toBe(3);
		expect(fetchSpy).toHaveBeenCalledTimes(3);
	});

	it("gives up after max_attempts and reports the last error", async () => {
		fetchSpy.mockResolvedValue(new Response(null, { status: 502 }));

		const out = await notifyAgent("https://agent.example/hook", event, {
			max_attempts: 3,
			sleepMs: async () => {},
		});

		expect(out.delivered).toBe(false);
		expect(out.attempts).toBe(3);
		expect(out.last_status).toBe(502);
		expect(out.last_error).toMatch(/HTTP 502/);
	});

	it("captures thrown fetch errors and keeps retrying", async () => {
		fetchSpy
			.mockRejectedValueOnce(new Error("ECONNRESET"))
			.mockResolvedValueOnce(new Response(null, { status: 200 }));

		const out = await notifyAgent("https://agent.example/hook", event, {
			sleepMs: async () => {},
		});

		expect(out.delivered).toBe(true);
		expect(out.attempts).toBe(2);
	});

	it("does not retry (or connect) when the URL is blocked as internal", async () => {
		const out = await notifyAgent("https://[::ffff:169.254.169.254]/hook", event, {
			sleepMs: async () => {},
		});
		expect(out.delivered).toBe(false);
		expect(out.attempts).toBe(0);
		expect(out.last_error).toMatch(/blocked/);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
