/**
 * SEC-08 (code review 2026-12-13): an OAuth token bound to a registry agent
 * (`agent_id` claim) must stop working once that agent is suspended or
 * revoked — it must NOT silently fall back to the synthetic full-scope agent
 * with a $10k cap. The token endpoint must not mint new tokens for it either.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentIdentity } from "@/lib/protocols/shared/agent-registry-types";
import { verifyAgentRequest } from "@/lib/protocols/shared/auth";
import { _resetEnvRegistryCache } from "@/lib/protocols/shared/agent-registry";
import { createTokenPair } from "@/lib/oauth/tokens";
import { _resetStore } from "@/lib/store";

function registryAgent(id: string, status: AgentIdentity["status"]): AgentIdentity {
	return {
		id,
		display_name: id,
		platform: "openai",
		status,
		public_key: "",
		scope: ["catalog.read", "cart.create", "checkout.create", "checkout.complete"],
		spending_limit: { per_session_cents: 50_00, per_day_cents: 100_00, per_month_cents: null },
		rate_limit: { requests_per_minute: 60, sessions_per_day: 100 },
		created_at: "2026-05-01T00:00:00Z",
		updated_at: "2026-05-01T00:00:00Z",
	};
}

async function accessTokenFor(agentId: string): Promise<{ access: string; refresh: string }> {
	const t = await createTokenPair({
		userId: "VXNlcjox",
		email: "alice@example.com",
		scope: "profile checkout orders",
		clientId: "chatgpt",
		saleorToken: "saleor-at",
		saleorRefreshToken: "saleor-rt",
		agentId,
	});
	return { access: t.access_token, refresh: t.refresh_token };
}

function bearer(token: string): Request {
	return new Request("https://store.example/api/ucp/rest/carts", {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: "{}",
	});
}

describe("SEC-08: OAuth bearer bound to a suspended/revoked agent", () => {
	beforeEach(() => {
		_resetStore();
		_resetEnvRegistryCache();
		vi.stubEnv("OAUTH_JWT_SECRET", "test-secret-must-be-at-least-32-chars-long-yes");
		vi.stubEnv("PAYLOAD_API_URL", "");
		vi.stubEnv(
			"AGENT_REGISTRY_JSON",
			JSON.stringify([
				registryAgent("openai-active", "active"),
				registryAgent("openai-suspended", "suspended"),
				registryAgent("openai-revoked", "revoked"),
			]),
		);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		_resetEnvRegistryCache();
	});

	it("active agent → accepted with the registry identity (not the synthetic one)", async () => {
		const { access } = await accessTokenFor("openai-active");
		const res = await verifyAgentRequest(bearer(access));
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.agent.id).toBe("openai-active");
			expect(res.agent.spending_limit.per_session_cents).toBe(50_00);
		}
	});

	it.each([
		["suspended", "openai-suspended"],
		["revoked", "openai-revoked"],
	])("%s agent → 403, never the synthetic $10k agent", async (_label, agentId) => {
		const { access } = await accessTokenFor(agentId);
		const res = await verifyAgentRequest(bearer(access));
		expect(res.ok).toBe(false);
		if (!res.ok) {
			expect(res.status).toBe(403);
			expect(res.reason).toMatch(/suspended|revoked/i);
		}
	});

	it("agent_id claim for an agent the registry doesn't know → 401", async () => {
		const { access } = await accessTokenFor("openai-deleted");
		const res = await verifyAgentRequest(bearer(access));
		expect(res.ok).toBe(false);
		if (!res.ok) expect(res.status).toBe(401);
	});

	it("refresh grant refuses to mint tokens for a suspended agent", async () => {
		vi.stubEnv("OAUTH_CLIENTS", "");
		const { checkOAuthAgentStatus } = await import("@/lib/oauth/agent-status");
		expect(await checkOAuthAgentStatus("openai-suspended")).toMatchObject({ ok: false });
		expect(await checkOAuthAgentStatus("openai-revoked")).toMatchObject({ ok: false });
		expect(await checkOAuthAgentStatus("openai-active")).toEqual({ ok: true });
		expect(await checkOAuthAgentStatus(undefined)).toEqual({ ok: true });
	});
});
