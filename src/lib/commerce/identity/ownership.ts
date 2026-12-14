/**
 * Object-level authorization helpers (IDOR / BOLA defense, CWE-639).
 *
 * Resources are fetched from Saleor by opaque ID through a client that runs at
 * app/anonymous trust level, so "knows the ID" must NOT equal "may access it".
 * These helpers assert that the authenticated principal actually owns the
 * resource before a handler returns or mutates it.
 */

import type { UcpRouteAuth } from "@/lib/protocols/shared/route-handler";

/** Normalize an email for comparison (lowercase + trim). */
function normEmail(email: string | null | undefined): string | null {
	if (!email) return null;
	const trimmed = email.trim().toLowerCase();
	return trimmed.length > 0 ? trimmed : null;
}

/**
 * True when the OAuth-scoped customer in `auth` owns `order`.
 *
 * Ownership = the order's `userEmail` matches the customer's verified OAuth
 * email. Requires a customer context: agent-only (signed / legacy bearer)
 * tokens carry no customer identity, so they never "own" a customer order and
 * this returns false (callers should 403/404 those).
 */
export function ownsOrder(
	order: { userEmail: string | null },
	auth: Pick<UcpRouteAuth, "userContext">,
): boolean {
	const customerEmail = normEmail(auth.userContext?.email);
	if (!customerEmail) return false;
	const ownerEmail = normEmail(order.userEmail);
	if (!ownerEmail) return false;
	return ownerEmail === customerEmail;
}

/**
 * Saleor metadata key binding a checkout/cart to the agent that created it.
 * Written at create time; checked on every subsequent access so a different
 * agent can't drive a cart/checkout it doesn't own by guessing its ID.
 */
export const AGENT_BINDING_METADATA_KEY = "ucp.agent_id";

/**
 * Saleor metadata key binding a checkout/cart to the OAuth customer it was
 * created for (SEC-03). Every customer of one OAuth client shares the same
 * `agent.id`, so the agent binding alone can't tell customer A's cart from
 * customer B's: customer-scoped callers must match this binding too.
 */
export const USER_BINDING_METADATA_KEY = "ucp.user_id";

/** Metadata item to persist the agent binding at checkout/cart creation. */
export function agentBindingMetadataItem(agentId: string): { key: string; value: string } {
	return { key: AGENT_BINDING_METADATA_KEY, value: agentId };
}

/**
 * All ownership-binding metadata items to write when `auth` creates a
 * checkout/cart: the agent binding always, plus the customer binding when the
 * caller is customer-scoped (OAuth).
 */
export function ownershipBindingMetadata(
	auth: Pick<UcpRouteAuth, "agent" | "userContext">,
): Array<{ key: string; value: string }> {
	const items = [agentBindingMetadataItem(auth.agent.id)];
	const userId = auth.userContext?.userId;
	if (userId) items.push({ key: USER_BINDING_METADATA_KEY, value: userId });
	return items;
}

/**
 * Shared identity of credential-less MCP callers behind a trusted transport
 * (dev/test, or `MCP_TRUST_TRANSPORT=true`) — see `src/mcp-server/caller.ts`.
 * REST routes never produce it.
 */
export const TRUSTED_TRANSPORT_AGENT_ID = "mcp:trusted-transport";

/**
 * Behind a trusted transport the operator vouches for every caller, and MCP
 * Apps iframes relay tool calls without the `api_key` the model used. Such a
 * keyless caller may therefore act for the shared `AGENT_API_KEYS` agents
 * (`legacy-bearer:*`), whose keys add no identity it lacks — but never for a
 * registry agent or an OAuth customer.
 */
function trustedTransportActsFor(callerAgentId: string, boundAgentId: string): boolean {
	return callerAgentId === TRUSTED_TRANSPORT_AGENT_ID && boundAgentId.startsWith("legacy-bearer:");
}

/**
 * True when `auth` owns the checkout/cart (SEC-01/SEC-03).
 *
 *  1. An agent binding, when present, must equal `auth.agent.id`.
 *  2. Customer-scoped (OAuth) caller: the customer must match. With a user
 *     binding that is decisive (`ucp.user_id === userContext.userId`); without
 *     one (web checkouts, carts created before the user binding existed) the
 *     verified OAuth email must equal the checkout email. A shared `agent.id`
 *     alone NEVER grants a customer-scoped caller access.
 *  3. Agent-level caller (signed request / API key, no customer context): owns
 *     only checkouts it is bound to (the agent created them). Exception: the
 *     keyless trusted-transport MCP caller also acts for `legacy-bearer:*`
 *     bindings (see `trustedTransportActsFor`).
 *
 * Everything else → not owned → callers return 404 (fail closed; carts are
 * short-lived, so pre-binding carts simply expire).
 *
 * Residual: the binding lives in the checkout's PUBLIC metadata, which Saleor
 * lets anyone holding the checkout ID rewrite. Checkout-ID secrecy remains the
 * primary control; see docs/CODE_REVIEW_2026-12-13.md (SEC-03 notes).
 */
export function ownsCheckout(
	checkout: { email: string | null; metadata: Array<{ key: string; value: string }> },
	auth: Pick<UcpRouteAuth, "agent" | "userContext">,
): boolean {
	const boundAgent = metadataValue(checkout.metadata, AGENT_BINDING_METADATA_KEY);
	if (boundAgent && boundAgent !== auth.agent.id && !trustedTransportActsFor(auth.agent.id, boundAgent)) {
		return false;
	}

	const customer = auth.userContext;
	if (customer) {
		const boundUser = metadataValue(checkout.metadata, USER_BINDING_METADATA_KEY);
		if (boundUser) return boundUser === customer.userId;
		const customerEmail = normEmail(customer.email);
		return customerEmail !== null && normEmail(checkout.email) === customerEmail;
	}

	return Boolean(boundAgent);
}

/**
 * Ownership of agent-created server-side records (pending approvals, returns)
 * that carry the creating `agent_id` and, for customer-scoped callers, the
 * creating `user_id` (SEC-03):
 *  - the agent must match;
 *  - a customer-scoped caller must also match the record's `user_id` (records
 *    without one were not created for this customer → not owned);
 *  - an agent-level caller (no customer context) reads its own records — the
 *    documented polling contract for approvals/returns.
 */
export function ownsAgentRecord(
	record: { agent_id: string; user_id?: string | null },
	auth: Pick<UcpRouteAuth, "agent" | "userContext">,
): boolean {
	if (record.agent_id !== auth.agent.id) {
		return !record.user_id && trustedTransportActsFor(auth.agent.id, record.agent_id);
	}
	if (auth.userContext) return Boolean(record.user_id) && record.user_id === auth.userContext.userId;
	return true;
}

function metadataValue(metadata: Array<{ key: string; value: string }>, key: string): string | undefined {
	const value = metadata.find((m) => m.key === key)?.value;
	return value && value.length > 0 ? value : undefined;
}
