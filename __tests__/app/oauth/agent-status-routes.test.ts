/**
 * SEC-08 follow-up (adversarial review M1, L5 and a weak test):
 *  - /oauth/userinfo must refuse a token bound to a suspended/revoked agent;
 *  - the refresh grant must refuse it at the route (not just the helper);
 *  - a token minted before its client was mapped to an agent (no `agent_id`
 *    claim) must still be checked against the agent the client maps to now.
 */

import { createHash } from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";

const saleor = vi.hoisted(() => ({ refreshCalls: 0, userInfoCalls: 0 }));
vi.mock("@/lib/oauth/saleor-auth", () => ({
	saleorTokenRefresh: async () => {
		saleor.refreshCalls += 1;
		return { ok: true, token: "fresh-saleor-at" };
	},
	saleorUserInfo: async () => {
		saleor.userInfoCalls += 1;
		return { id: "VXNlcjox", email: "alice@example.com", firstName: "Alice", lastName: "B", addresses: [] };
	},
}));

const CLIENT_ID = "chatgpt";
const CLIENT_SECRET = "client-secret-value";
const CLIENT_HASH = createHash("sha256").update(CLIENT_SECRET).digest("hex");

function agent(id: string, status: AgentIdentity["status"]): AgentIdentity {
	return {
		id,
		display_name: id,
		platform: "openai",
		status,
		public_key: "",
		scope: ["catalog.read", "cart.create", "checkout.create", "checkout.complete", "order.read"],
		spending_limit: { per_session_cents: 50_00, per_day_cents: 100_00, per_month_cents: null },
		rate_limit: { requests_per_minute: 60, sessions_per_day: 100 },
		created_at: "2026-05-01T00:00:00Z",
		updated_at: "2026-05-01T00:00:00Z",
	};
}

async function load() {
	vi.resetModules();
	(await import("@/lib/store"))._resetStore();
	return {
		tokens: await import("@/lib/oauth/tokens"),
		tokenRoute: await import("@/app/oauth/token/route"),
		userinfo: await import("@/app/oauth/userinfo/route"),
		auth: await import("@/lib/commerce/identity/authenticate"),
	};
}

type Loaded = Awaited<ReturnType<typeof load>>;

function pair(tokens: Loaded["tokens"], agentId?: string) {
	return tokens.createTokenPair({
		userId: "VXNlcjox",
		email: "alice@example.com",
		scope: "profile checkout orders",
		clientId: CLIENT_ID,
		saleorToken: "saleor-at",
		saleorRefreshToken: "saleor-rt",
		...(agentId ? { agentId } : {}),
	});
}

const userinfoReq = (access: string) =>
	new Request("https://store.example/oauth/userinfo", { headers: { Authorization: `Bearer ${access}` } });

const refreshReq = (refresh: string) =>
	new Request("https://store.example/oauth/token", {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "203.0.113.9" },
		body: new URLSearchParams({
			grant_type: "refresh_token",
			client_id: CLIENT_ID,
			client_secret: CLIENT_SECRET,
			refresh_token: refresh,
		}).toString(),
	});

describe("SEC-08: agent status on userinfo, refresh and unmapped-at-issue tokens", () => {
	beforeEach(() => {
		saleor.refreshCalls = 0;
		saleor.userInfoCalls = 0;
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.stubEnv("OAUTH_JWT_SECRET", "test-secret-must-be-at-least-32-chars-long-yes");
		vi.stubEnv("OAUTH_CLIENTS", `${CLIENT_ID}:${CLIENT_HASH}:https://chat.example/cb`);
		vi.stubEnv("OAUTH_CLIENT_SCOPES", "");
		vi.stubEnv("OAUTH_CLIENT_AGENT_MAPPING", "");
		vi.stubEnv("PAYLOAD_API_URL", "");
		vi.stubEnv(
			"AGENT_REGISTRY_JSON",
			JSON.stringify([agent("openai-active", "active"), agent("openai-suspended", "suspended")]),
		);
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it("userinfo serves an active agent's token", async () => {
		const { tokens, userinfo } = await load();
		const t = await pair(tokens, "openai-active");
		const res = await userinfo.GET(userinfoReq(t.access_token));
		expect(res.status).toBe(200);
		expect(saleor.userInfoCalls).toBe(1);
	});

	it("userinfo refuses a token bound to a suspended agent, before reading the profile", async () => {
		const { tokens, userinfo } = await load();
		const t = await pair(tokens, "openai-suspended");
		const res = await userinfo.GET(userinfoReq(t.access_token));
		expect(res.status).toBe(403);
		expect(saleor.userInfoCalls).toBe(0);
	});

	it("the refresh grant refuses a suspended agent's refresh token and does not call Saleor", async () => {
		const { tokens, tokenRoute } = await load();
		const t = await pair(tokens, "openai-suspended");
		const res = await tokenRoute.POST(refreshReq(t.refresh_token));
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error_description: string }).error_description).toMatch(/suspended/i);
		expect(saleor.refreshCalls).toBe(0);
	});

	it("a token issued before the client was mapped is checked against the agent it maps to now", async () => {
		const { tokens } = await load();
		const t = await pair(tokens); // no agent_id claim
		vi.stubEnv("OAUTH_CLIENT_AGENT_MAPPING", JSON.stringify({ [CLIENT_ID]: "openai-suspended" }));
		const { auth, userinfo } = await load();

		const res = await auth.verifyAgentRequest(
			new Request("https://store.example/api/ucp/rest/carts", {
				method: "POST",
				headers: { Authorization: `Bearer ${t.access_token}` },
				body: "{}",
			}),
		);
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.status).toBe(403);
		expect((await userinfo.GET(userinfoReq(t.access_token))).status).toBe(403);
	});
});
