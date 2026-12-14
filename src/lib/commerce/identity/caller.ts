/**
 * The identity a commerce service acts for: the verified agent and, when the
 * call came through OAuth, the customer behind it. Every channel adapter
 * passes its authenticated caller in this shape (UCP/ACP route auth, MCP
 * caller), so ownership and spending rules live in one place.
 */
import type { AgentAuthSuccess } from "./authenticate";
import type { AgentIdentity } from "./registry-types";

export interface CommerceCaller {
	agent: AgentIdentity;
	userContext?: AgentAuthSuccess["userContext"];
}
