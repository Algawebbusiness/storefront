/**
 * Principal: the one identity object every channel hands to the commerce core.
 *
 * Built by the identity layer from whatever the transport carried (HTTP
 * message signature, OAuth JWT, legacy API key). Services and the guard chain
 * only ever see a Principal, never raw headers.
 */
import type { AgentIdentity } from "@/lib/protocols/shared/agent-registry-types";

export type PrincipalChannel = "ucp" | "acp" | "mcp" | "webmcp" | "storefront";

export type AuthMethod = "http-signature" | "oauth" | "api-key" | "session-cookie" | "anonymous";

export interface PrincipalCustomer {
	/** Saleor user id of the OAuth-linked buyer. */
	userId: string;
	email: string;
	/** Space-separated OAuth scopes the buyer consented to. */
	scope: string;
}

export interface Principal {
	channel: PrincipalChannel;
	/** Registry record of the calling agent (scopes, caps, status). */
	agent: AgentIdentity;
	/**
	 * OAuth-linked buyer, when the agent acts for a signed-in customer. The
	 * Saleor access token is not carried here: it is looked up server-side by
	 * the access token's `jti` when a call needs it.
	 */
	customer?: PrincipalCustomer;
	authMethod: AuthMethod;
	/** Negotiated protocol version for this request, when the channel has one. */
	protocolVersion?: string;
	/** Platform profile URL (UCP-Agent), already SSRF-checked. */
	platformProfileUrl?: string;
}
