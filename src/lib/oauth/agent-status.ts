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
 * Unknown agents → 401; suspended/revoked → 403.
 *
 * Caveat: `lookupAgent` reads Payload first and falls back to
 * `AGENT_REGISTRY_JSON` when Payload has no answer (miss, error, timeout), and
 * Payload answers are cached for up to 5 minutes. A suspension recorded only
 * in Payload therefore does not hold during a Payload outage if the env
 * registry still lists the agent as active.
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
