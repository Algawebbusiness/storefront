/**
 * Owner decision (14. 12. 2026, after phase 2): an OAuth client that is not
 * mapped to a registered agent — a registered `OAUTH_CLIENTS` entry without
 * `OAUTH_CLIENT_AGENT_MAPPING`, or a CIMD client (https `client_id`) — may
 * spend at most 2 000 CZK per session, expressed in the channel currency's
 * minor units (200 000) and configurable per store with
 * `OAUTH_UNREGISTERED_SESSION_CAP_MINOR`. Registered agents keep their own
 * limits; the legacy API-key agent is unchanged.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";
import {
	DEFAULT_UNREGISTERED_OAUTH_SESSION_CAP_MINOR,
	unregisteredOAuthSessionCapMinor,
	verifyAgentRequest,
} from "@/lib/commerce/identity/authenticate";
import { reserveSpend } from "@/lib/commerce/identity/limits";
import { _resetEnvRegistryCache } from "@/lib/commerce/identity/registry";
import { createTokenPair } from "@/lib/oauth/tokens";
import { _resetStore } from "@/lib/store";

const CIMD_CLIENT = "https://claude.ai/oauth/mcp-client.json";

function registryAgent(id: string): AgentIdentity {
	return {
		id,
		display_name: id,
		platform: "openai",
		status: "active",
		public_key: "",
		scope: ["catalog.read", "cart.create", "checkout.create", "checkout.complete"],
		spending_limit: { per_session_cents: 9_999_99, per_day_cents: null, per_month_cents: null },
		rate_limit: { requests_per_minute: 60, sessions_per_day: 100 },
		created_at: "2026-05-01T00:00:00Z",
		updated_at: "2026-05-01T00:00:00Z",
	};
}

async function accessToken(clientId: string, agentId?: string): Promise<string> {
	const t = await createTokenPair({
		userId: "VXNlcjox",
		email: "alice@example.com",
		scope: "profile checkout orders",
		clientId,
		saleorToken: "saleor-at",
		saleorRefreshToken: "saleor-rt",
		...(agentId ? { agentId } : {}),
	});
	return t.access_token;
}

function bearer(token: string): Request {
	return new Request("https://store.example/api/ucp/rest/carts", {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: "{}",
	});
}

async function sessionCapFor(token: string): Promise<number | null> {
	const res = await verifyAgentRequest(bearer(token));
	expect(res.ok).toBe(true);
	if (!res.ok) throw new Error(res.reason);
	return res.agent.spending_limit.per_session_cents;
}

describe("spending cap of OAuth clients without a registered agent", () => {
	beforeEach(() => {
		_resetStore();
		_resetEnvRegistryCache();
		vi.stubEnv("OAUTH_JWT_SECRET", "test-secret-must-be-at-least-32-chars-long-yes");
		vi.stubEnv("PAYLOAD_API_URL", "");
		vi.stubEnv("OAUTH_CLIENT_AGENT_MAPPING", "");
		vi.stubEnv("OAUTH_UNREGISTERED_SESSION_CAP_MINOR", "");
		vi.stubEnv("AGENT_REGISTRY_JSON", JSON.stringify([registryAgent("openai-prod")]));
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		_resetEnvRegistryCache();
	});

	it("defaults to 2 000 CZK in minor units (200 000)", () => {
		expect(DEFAULT_UNREGISTERED_OAUTH_SESSION_CAP_MINOR).toBe(200_000);
		expect(unregisteredOAuthSessionCapMinor()).toBe(200_000);
	});

	it("a registered OAuth client without an agent mapping gets the default cap", async () => {
		expect(await sessionCapFor(await accessToken("chatgpt"))).toBe(200_000);
	});

	it("a CIMD client (https client_id) gets the default cap", async () => {
		expect(await sessionCapFor(await accessToken(CIMD_CLIENT))).toBe(200_000);
	});

	it("the cap is configurable per store", async () => {
		vi.stubEnv("OAUTH_UNREGISTERED_SESSION_CAP_MINOR", "50000");
		expect(await sessionCapFor(await accessToken(CIMD_CLIENT))).toBe(50_000);
	});

	it("0 is allowed and means the client cannot pay at all", async () => {
		vi.stubEnv("OAUTH_UNREGISTERED_SESSION_CAP_MINOR", "0");
		expect(unregisteredOAuthSessionCapMinor()).toBe(0);
	});

	it.each(["abc", "-5", "1.5", "1e6", " ", "200000x"])(
		"an invalid value (%j) falls back to the default instead of lifting the cap",
		(value) => {
			vi.stubEnv("OAUTH_UNREGISTERED_SESSION_CAP_MINOR", value);
			expect(unregisteredOAuthSessionCapMinor()).toBe(200_000);
		},
	);

	it("a client mapped to a registered agent keeps the agent's own limit", async () => {
		expect(await sessionCapFor(await accessToken("chatgpt", "openai-prod"))).toBe(9_999_99);
	});

	it("a client mapped through OAUTH_CLIENT_AGENT_MAPPING keeps the agent's own limit", async () => {
		vi.stubEnv("OAUTH_CLIENT_AGENT_MAPPING", JSON.stringify({ [CIMD_CLIENT]: "openai-prod" }));
		expect(await sessionCapFor(await accessToken(CIMD_CLIENT))).toBe(9_999_99);
	});

	it("the legacy API-key agent is not affected", async () => {
		vi.stubEnv("AGENT_API_KEYS", "k-legacy-1");
		expect(await sessionCapFor("k-legacy-1")).toBe(10_000_00);
	});

	it("reserveSpend refuses a completion above the cap and accepts one at it", async () => {
		const res = await verifyAgentRequest(bearer(await accessToken(CIMD_CLIENT)));
		if (!res.ok) throw new Error(res.reason);
		expect(await reserveSpend(res.agent, 200_001)).toMatchObject({ allowed: false });
		expect(await reserveSpend(res.agent, 200_000)).toMatchObject({ allowed: true });
	});
});
