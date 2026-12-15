/**
 * Who completed an order (code review SEC-04).
 *
 * `ownsOrder` matches an order to an OAuth customer by e-mail, so agent-level
 * callers (API keys, signed agents) can never read an order — not even the one
 * they just paid for, which broke the MCP receipt view. The completion core
 * records the completing agent (and customer, if any) here; the MCP order
 * tools and UCP Get Order accept either proof.
 */

import { getStore } from "@/lib/store";
import { ownsAgentRecord, ownsOrder } from "@/lib/commerce/identity/ownership";
import type { CommerceCaller } from "@/lib/commerce/identity/caller";

const ORDER_OWNER_TTL_S = 90 * 24 * 60 * 60;

interface OrderOwnerRecord {
	agent_id: string;
	user_id?: string;
}

function key(orderId: string): string {
	return `order-owner:${orderId}`;
}

export async function recordOrderOwner(
	orderId: string,
	auth: Pick<CommerceCaller, "agent" | "userContext">,
): Promise<void> {
	const record: OrderOwnerRecord = {
		agent_id: auth.agent.id,
		...(auth.userContext ? { user_id: auth.userContext.userId } : {}),
	};
	await getStore().set(key(orderId), JSON.stringify(record), ORDER_OWNER_TTL_S);
}

/**
 * Whether `agentId` completed the order (its owner record names it). Reads
 * only the store — no upstream call, so it reveals nothing about orders the
 * agent did not complete, existing or not.
 */
export async function agentCompletedOrder(orderId: string, agentId: string): Promise<boolean> {
	const raw = await getStore().get(key(orderId));
	if (!raw) return false;
	try {
		return (JSON.parse(raw) as OrderOwnerRecord).agent_id === agentId;
	} catch {
		return false;
	}
}

/** The customer who placed the order, or the agent that completed it. */
export async function callerOwnsOrder(
	order: { id: string; userEmail: string | null },
	auth: Pick<CommerceCaller, "agent" | "userContext">,
): Promise<boolean> {
	if (ownsOrder(order, auth)) return true;
	const raw = await getStore().get(key(order.id));
	if (!raw) return false;
	try {
		return ownsAgentRecord(JSON.parse(raw) as OrderOwnerRecord, auth);
	} catch {
		return false;
	}
}
