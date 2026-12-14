/**
 * Object-level ownership of carts and checkouts (IDOR/BOLA, CWE-639): unit
 * tests of `ownsCheckout`. The routes' answer to a non-owner (`not_found`)
 * is covered on the UCP wire in carts-ucp.test.ts and checkout-sessions-ucp.test.ts.
 */

import { describe, expect, it } from "vitest";
import type { AgentIdentity } from "@/lib/commerce/identity/registry-types";
import { ownsCheckout } from "@/lib/commerce/identity/ownership";

function co(metadata: Array<{ key: string; value: string }>, email: string | null = null) {
	return { email, metadata };
}
function authFor(agentId: string, email?: string) {
	const agent = { id: agentId } as AgentIdentity;
	return email !== undefined ? { agent, userContext: { email } as never } : { agent };
}

describe("ownsCheckout", () => {
	it("true when the agent-binding metadata matches the agent id", () => {
		expect(ownsCheckout(co([{ key: "ucp.agent_id", value: "agent-a" }]), authFor("agent-a"))).toBe(true);
	});
	it("false when the binding is for a different agent", () => {
		expect(ownsCheckout(co([{ key: "ucp.agent_id", value: "agent-b" }]), authFor("agent-a"))).toBe(false);
	});
	it("true when an OAuth customer email matches the checkout email", () => {
		expect(ownsCheckout(co([], "buyer@example.com"), authFor("agent-a", "Buyer@Example.com"))).toBe(true);
	});
	it("false when there is neither a binding match nor an email match", () => {
		expect(ownsCheckout(co([]), authFor("agent-a"))).toBe(false);
	});
});
