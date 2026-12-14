/**
 * Registry status gate for OAuth tokens bound to an agent (code review SEC-08).
 *
 * A token's `agent_id` claim (Phase B7 client→agent mapping) names the
 * registry agent the customer delegated to. Once that agent is suspended or
 * revoked — by an operator or the abuse scanner — neither existing tokens nor
 * the token endpoint may keep acting for it.
 */

import { lookupAgent } from "@/lib/protocols/shared/agent-registry";

export type OAuthAgentStatus = { ok: true } | { ok: false; status: 401 | 403; reason: string };

/**
 * `{ ok: true }` when there is no agent binding or the bound agent is active.
 * Unknown agents → 401; suspended/revoked → 403. A registry outage surfaces as
 * "unknown" and therefore fails closed.
 */
export async function checkOAuthAgentStatus(agentId: string | undefined): Promise<OAuthAgentStatus> {
	if (!agentId) return { ok: true };
	const lookup = await lookupAgent(agentId);
	if (lookup.found) return { ok: true };
	if (lookup.reason === "unknown") return { ok: false, status: 401, reason: "Unknown agent" };
	return {
		ok: false,
		status: 403,
		reason: lookup.reason === "suspended" ? "Agent suspended" : "Agent revoked",
	};
}
