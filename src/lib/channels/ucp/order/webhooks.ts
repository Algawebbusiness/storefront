/**
 * UCP order webhooks (order.md, "Webhooks"; OpenAPI `webhooks.orderEvent`).
 *
 * The platform declares where it wants order events in its own profile: the
 * `dev.ucp.shopping.order` capability's `config.webhook_url`. When a checkout
 * completes and the order capability was negotiated, the URL (SSRF-checked)
 * is recorded against the new order with the negotiated version; from then on
 * every Saleor order event POSTs the full order snapshot there, starting with
 * "order created" right after completion. Nothing an agent sends in a request
 * body can choose the destination (SEC-05).
 *
 * Each delivery: body = the order exactly as `GET /orders/{id}` serializes it;
 * headers `Webhook-Id` (UUID, one per event, kept across retries) and
 * `Webhook-Timestamp` (event time, unix seconds), `UCP-Agent` naming the
 * store's profile, and an RFC 9421 signature with the store's ES256 key that
 * also covers `webhook-id` and `webhook-timestamp`. Retries: exponential
 * backoff inside one invocation (no durable queue).
 */
import { runAfterResponse } from "@/lib/after-response";
import type { CommerceCaller } from "@/lib/commerce/identity/caller";
import { validateOutboundWebhookUrl } from "@/lib/commerce/identity/url-guard";
import { fetchOrder, orderSnapshotOf } from "@/lib/commerce/services/orders";
import { getStore } from "@/lib/store";
import { deliverSignedWebhook, type DeliveryOptions, type NotifyResult } from "../../shared/agent-webhooks";
import type { Negotiated } from "../negotiate";
import { CONFORMANCE_AGENT_ID, isConformanceLoopbackUrl } from "../platform-profile";
import { ORDER } from "../registry";
import { isPublishedUcpVersion, type UcpVersion } from "../versions";
import { serializeOrder } from "./serialize";

/** Keep sending events for an order this long after it was placed. */
const SUBSCRIPTION_TTL_S = 180 * 24 * 60 * 60;

export interface OrderWebhookSubscription {
	version: UcpVersion;
	webhook_url: string;
	agent_id: string;
}

function key(orderId: string): string {
	return `ucp:order-webhook:${orderId}`;
}

/** UCP_CONFORMANCE_MODE: the suite's loopback receiver, for orders the conformance identity placed. */
function conformanceLoopback(url: string, agentId: string): boolean {
	return agentId === CONFORMANCE_AGENT_ID && isConformanceLoopbackUrl(url);
}

/**
 * The platform's order webhook URL for this negotiation, or null: the order
 * capability must be active and the platform's entry for that version must
 * carry a `config.webhook_url` that passes the outbound URL guard (or, in
 * conformance mode and for the conformance identity only, is plain-http
 * loopback).
 */
export function negotiatedOrderWebhookUrl(negotiated: Negotiated, agentId: string): string | null {
	const version = negotiated.active.get(ORDER);
	if (!version) return null;
	const entry = negotiated.platform.capabilities[ORDER]?.find((e) => e.version === version);
	const url = entry?.config?.webhook_url;
	if (typeof url !== "string" || url.length > 2048) return null;
	if (conformanceLoopback(url, agentId)) return url;
	const guard = validateOutboundWebhookUrl(url);
	if (!guard.ok) {
		console.warn(`[ucp] ignoring order webhook_url of ${negotiated.platform.url}: ${guard.reason}`);
		return null;
	}
	return url;
}

/** Record where `orderId`'s events go; null when the platform did not ask for them. */
export async function subscribeOrderWebhook(
	orderId: string,
	negotiated: Negotiated,
	caller: Pick<CommerceCaller, "agent">,
): Promise<OrderWebhookSubscription | null> {
	const webhook_url = negotiatedOrderWebhookUrl(negotiated, caller.agent.id);
	if (!webhook_url) return null;
	const subscription: OrderWebhookSubscription = {
		version: negotiated.version,
		webhook_url,
		agent_id: caller.agent.id,
	};
	await getStore().set(key(orderId), JSON.stringify(subscription), SUBSCRIPTION_TTL_S);
	return subscription;
}

export async function getOrderWebhookSubscription(orderId: string): Promise<OrderWebhookSubscription | null> {
	const raw = await getStore().get(key(orderId));
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as Partial<OrderWebhookSubscription>;
		if (
			!isPublishedUcpVersion(parsed.version) ||
			typeof parsed.webhook_url !== "string" ||
			typeof parsed.agent_id !== "string"
		) {
			return null;
		}
		return { version: parsed.version, webhook_url: parsed.webhook_url, agent_id: parsed.agent_id };
	} catch {
		return null;
	}
}

export interface SendOrderEventOptions extends DeliveryOptions {
	/** When the event happened (unix seconds); defaults to now. */
	occurredAt?: number;
}

/**
 * Send the current order snapshot to the subscribed platform. `null` when the
 * order has no subscription (not placed through UCP, or the platform asked
 * for no events); otherwise the delivery outcome. Never throws.
 */
export async function sendOrderEvent(
	orderId: string,
	options: SendOrderEventOptions = {},
): Promise<NotifyResult | null> {
	const subscription = await getOrderWebhookSubscription(orderId);
	if (!subscription) return null;
	const fetched = await fetchOrder(orderId);
	if (!fetched.ok || !fetched.value) {
		const reason = fetched.ok ? "order not found" : fetched.error.message;
		console.error(`[ucp] order webhook for ${orderId} not sent: ${reason}`);
		return { delivered: false, attempts: 0, last_error: reason };
	}
	const order = orderSnapshotOf(fetched.value).order;
	const body = serializeOrder(order, {
		version: subscription.version,
		capabilities: { [ORDER]: [{ version: subscription.version }] },
	});
	return deliverSignedWebhook(
		{
			url: subscription.webhook_url,
			body: JSON.stringify(body),
			headers: {
				"Webhook-Id": crypto.randomUUID(),
				"Webhook-Timestamp": String(options.occurredAt ?? Math.floor(Date.now() / 1000)),
			},
			log: { type: "order.event", agent_id: subscription.agent_id, resource_id: order.id },
		},
		{
			...options,
			conformanceLoopback: conformanceLoopback(subscription.webhook_url, subscription.agent_id),
		},
	);
}

/**
 * At checkout completion: subscribe the platform (if it asked) and send the
 * "order created" event after the response. Failures are logged; the order
 * and the completion reply are never affected.
 */
export async function onUcpOrderPlaced(
	orderId: string,
	negotiated: Negotiated,
	caller: Pick<CommerceCaller, "agent">,
): Promise<void> {
	try {
		const subscription = await subscribeOrderWebhook(orderId, negotiated, caller);
		if (!subscription) return;
		const occurredAt = Math.floor(Date.now() / 1000);
		runAfterResponse(`order webhook ${orderId}`, () => sendOrderEvent(orderId, { occurredAt }));
	} catch (error) {
		console.error(`[ucp] could not subscribe order ${orderId} to webhooks`, error);
	}
}
