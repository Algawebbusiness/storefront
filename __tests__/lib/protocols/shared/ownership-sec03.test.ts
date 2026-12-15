/**
 * SEC-03 (code review 2026-12-13): every customer of one OAuth client shares
 * `auth.agent.id`, so ownership of checkouts / approvals / returns must never
 * be granted on the shared agent id alone; legacy API keys sharing an 8-char
 * prefix must not collapse into one agent identity.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";
import { verifyAgentRequest } from "@/lib/commerce/identity/authenticate";
import { _resetEnvRegistryCache } from "@/lib/commerce/identity/registry";
import { ownsAgentRecord, ownsCheckout, ownershipBindingMetadata } from "@/lib/commerce/identity/ownership";

const CLIENT_AGENT = { id: "chatgpt" } as AgentIdentity;

function customer(userId: string, email: string) {
	return {
		agent: CLIENT_AGENT,
		userContext: { userId, email, scope: "checkout", saleorToken: "" },
	};
}
const alice = customer("VXNlcjox", "alice@example.com");
const bob = customer("VXNlcjoy", "bob@example.com");

describe("ownsCheckout — customers sharing one OAuth client (SEC-03)", () => {
	const aliceCheckout = {
		email: "alice@example.com",
		metadata: ownershipBindingMetadata(alice),
	};

	it("binding metadata carries the customer, not only the shared agent", () => {
		expect(aliceCheckout.metadata).toEqual([
			{ key: "ucp.agent_id", value: "chatgpt" },
			{ key: "ucp.user_id", value: "VXNlcjox" },
		]);
	});

	it("the creating customer owns it", () => {
		expect(ownsCheckout(aliceCheckout, alice)).toBe(true);
	});

	it("another customer of the SAME client does not (shared agent.id is not enough)", () => {
		expect(ownsCheckout(aliceCheckout, bob)).toBe(false);
	});

	it("a user binding wins over a matching checkout email", () => {
		// Alice typed Bob's email into her own checkout: Bob still may not open it.
		const co = { email: "bob@example.com", metadata: ownershipBindingMetadata(alice) };
		expect(ownsCheckout(co, bob)).toBe(false);
	});

	it("pre-fix checkouts (agent binding only) fall back to the verified email, never the shared agent id", () => {
		const legacyCo = { email: "alice@example.com", metadata: [{ key: "ucp.agent_id", value: "chatgpt" }] };
		expect(ownsCheckout(legacyCo, alice)).toBe(true);
		expect(ownsCheckout(legacyCo, bob)).toBe(false);
		const noEmail = { email: null, metadata: [{ key: "ucp.agent_id", value: "chatgpt" }] };
		expect(ownsCheckout(noEmail, bob)).toBe(false);
	});

	it("an agent binding for a different agent is never overridden by an email match", () => {
		const co = { email: "alice@example.com", metadata: [{ key: "ucp.agent_id", value: "other-agent" }] };
		expect(ownsCheckout(co, alice)).toBe(false);
	});

	it("agent-level callers (no customer context) still own what they created", () => {
		const co = {
			email: null,
			metadata: ownershipBindingMetadata({ agent: { id: "signed-agent" } as AgentIdentity }),
		};
		expect(ownsCheckout(co, { agent: { id: "signed-agent" } as AgentIdentity })).toBe(true);
		expect(ownsCheckout(co, { agent: { id: "other" } as AgentIdentity })).toBe(false);
	});
});

describe("ownsAgentRecord — approvals / returns (SEC-03)", () => {
	it("customer-scoped callers must match the record's user_id", () => {
		expect(ownsAgentRecord({ agent_id: "chatgpt", user_id: "VXNlcjox" }, alice)).toBe(true);
		expect(ownsAgentRecord({ agent_id: "chatgpt", user_id: "VXNlcjox" }, bob)).toBe(false);
	});
	it("a record without user_id is not owned by a customer-scoped caller", () => {
		expect(ownsAgentRecord({ agent_id: "chatgpt" }, bob)).toBe(false);
	});
	it("agent-level callers poll their own records (documented contract)", () => {
		expect(ownsAgentRecord({ agent_id: "a1", user_id: "u" }, { agent: { id: "a1" } as AgentIdentity })).toBe(
			true,
		);
		expect(ownsAgentRecord({ agent_id: "a1" }, { agent: { id: "a2" } as AgentIdentity })).toBe(false);
	});
});

describe("legacy bearer identity (SEC-03 point 3)", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		_resetEnvRegistryCache();
	});

	async function legacyIdFor(token: string): Promise<string> {
		const res = await verifyAgentRequest(
			new Request("https://store.example/api/ucp/rest/carts", {
				method: "POST",
				headers: { Authorization: `Bearer ${token}` },
				body: "{}",
			}),
		);
		if (!res.ok) throw new Error(res.reason);
		return res.agent.id;
	}

	it("two keys sharing an 8-char prefix get distinct agent ids that don't leak the key", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.stubEnv("AGENT_REGISTRY_JSON", "");
		vi.stubEnv("AGENT_API_KEYS", "sk_live_AAAAAAAAAAAA,sk_live_BBBBBBBBBBBB");
		const a = await legacyIdFor("sk_live_AAAAAAAAAAAA");
		const b = await legacyIdFor("sk_live_BBBBBBBBBBBB");
		expect(a).toMatch(/^legacy-bearer:/);
		expect(b).toMatch(/^legacy-bearer:/);
		expect(a).not.toBe(b);
		expect(a).not.toContain("sk_live");
		expect(b).not.toContain("sk_live");
		// Stable per key.
		expect(await legacyIdFor("sk_live_AAAAAAAAAAAA")).toBe(a);
	});
});
