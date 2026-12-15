/**
 * Order webhooks in UCP_CONFORMANCE_MODE: the upstream suite receives order
 * events on `http://localhost:<port>`, which the outbound URL guard refuses.
 * Loopback http is accepted only with the flag on AND for an order the
 * conformance identity placed, and is re-checked at delivery; every other
 * caller keeps the https + SSRF guard.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { deliverSignedWebhook } from "@/lib/channels/shared/agent-webhooks";
import type { Negotiated } from "@/lib/channels/ucp/negotiate";
import { negotiatedOrderWebhookUrl } from "@/lib/channels/ucp/order/webhooks";
import { CONFORMANCE_AGENT_ID } from "@/lib/channels/ucp/platform-profile";
import { ORDER } from "@/lib/channels/ucp/registry";

const LOOPBACK = "http://localhost:8284/webhooks/partners/test_partner/events/order";

function negotiated(webhookUrl: string): Negotiated {
	return {
		version: "2026-08-25",
		active: new Map([[ORDER, "2026-08-25"]]),
		platform: {
			url: "http://localhost:8285/profiles/agent.json",
			version: "2026-08-25",
			capabilities: { [ORDER]: [{ version: "2026-08-25", config: { webhook_url: webhookUrl } }] },
			keys: [],
		},
	};
}

beforeEach(() => {
	vi.stubEnv("UCP_CONFORMANCE_MODE", "true");
	vi.stubEnv("NEXT_PUBLIC_STOREFRONT_URL", "http://localhost:3000");
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("registration (negotiatedOrderWebhookUrl)", () => {
	it("accepts a loopback http webhook_url for the conformance identity in conformance mode", () => {
		for (const url of [LOOPBACK, "http://127.0.0.1:8284/hook", "http://[::1]:8284/hook"]) {
			expect(negotiatedOrderWebhookUrl(negotiated(url), CONFORMANCE_AGENT_ID), url).toBe(url);
		}
	});

	it("refuses it for any other agent, even with the flag on", () => {
		expect(negotiatedOrderWebhookUrl(negotiated(LOOPBACK), "cimd:https://platform.example")).toBeNull();
		expect(negotiatedOrderWebhookUrl(negotiated(LOOPBACK), "legacy-bearer:anonymous")).toBeNull();
	});

	it("refuses it for the conformance identity when the flag is off", () => {
		vi.stubEnv("UCP_CONFORMANCE_MODE", "");
		expect(negotiatedOrderWebhookUrl(negotiated(LOOPBACK), CONFORMANCE_AGENT_ID)).toBeNull();
	});

	it("keeps refusing non-loopback http and loopback look-alikes in conformance mode", () => {
		for (const url of [
			"http://platform.example/hook",
			"http://localhost.platform.example/hook",
			"http://127.0.0.1.nip.io/hook",
			"http://user:pw@localhost:8284/hook",
			"http://169.254.169.254/latest",
		]) {
			expect(negotiatedOrderWebhookUrl(negotiated(url), CONFORMANCE_AGENT_ID), url).toBeNull();
		}
	});

	it("still accepts an ordinary https URL for everyone", () => {
		const url = "https://platform.example/hook";
		expect(negotiatedOrderWebhookUrl(negotiated(url), "cimd:https://platform.example")).toBe(url);
		expect(negotiatedOrderWebhookUrl(negotiated(url), CONFORMANCE_AGENT_ID)).toBe(url);
	});
});

describe("delivery (deliverSignedWebhook)", () => {
	const webhook = (url: string) => ({
		url,
		body: JSON.stringify({ id: "T3JkZXI6MQ==" }),
		headers: { "Webhook-Id": "1d7c7f6e-7b5b-4a43-9a3c-0d4f1b2b5f11", "Webhook-Timestamp": "1765000000" },
		log: { type: "order.event", agent_id: CONFORMANCE_AGENT_ID, resource_id: "T3JkZXI6MQ==" },
	});

	it("posts to a loopback URL only when the caller asks for conformance loopback, and never follows redirects", async () => {
		const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		const result = await deliverSignedWebhook(webhook(LOOPBACK), { conformanceLoopback: true });
		expect(result).toMatchObject({ delivered: true, attempts: 1 });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe(LOOPBACK);
		expect(init.redirect).toBe("manual");
		const headers = new Headers(init.headers);
		expect(headers.get("webhook-id")).toBe("1d7c7f6e-7b5b-4a43-9a3c-0d4f1b2b5f11");
		expect(headers.get("signature")).toBeTruthy();
	});

	it("blocks a loopback URL without the option, and a non-loopback http URL even with it", async () => {
		const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		const blocked = await deliverSignedWebhook(webhook(LOOPBACK), { sleepMs: async () => {} });
		expect(blocked).toMatchObject({ delivered: false, attempts: 0 });
		const notLoopback = await deliverSignedWebhook(webhook("http://platform.example/hook"), {
			conformanceLoopback: true,
			sleepMs: async () => {},
		});
		expect(notLoopback).toMatchObject({ delivered: false, attempts: 0 });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("blocks a conformance loopback delivery once the flag is off", async () => {
		vi.stubEnv("UCP_CONFORMANCE_MODE", "");
		const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		const result = await deliverSignedWebhook(webhook(LOOPBACK), { conformanceLoopback: true });
		expect(result).toMatchObject({ delivered: false, attempts: 0 });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("treats a 3xx from the loopback receiver as a failed attempt and retries", async () => {
		const fetchMock = vi.fn(
			async () => new Response(null, { status: 302, headers: { location: "http://x" } }),
		);
		vi.stubGlobal("fetch", fetchMock);
		const result = await deliverSignedWebhook(webhook(LOOPBACK), {
			conformanceLoopback: true,
			max_attempts: 3,
			sleepMs: async () => {},
		});
		expect(result).toMatchObject({ delivered: false, attempts: 3, last_status: 302 });
	});
});
