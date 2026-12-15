/**
 * Outbound agent webhook delivery (Phase C3).
 *
 * When an agent registers a `webhook_url` on a long-running operation (e.g.,
 * a pending return), we push status changes to that URL instead of forcing
 * the agent to poll. The wire format:
 *
 *   POST <webhook_url>
 *   Content-Type: application/json
 *   UCP-Agent: profile="<store>/.well-known/ucp"
 *   UCP-Event-Type: <event.type>
 *   Content-Digest: sha-256=:<base64>:
 *   Signature-Input: sig1=("@method" "@authority" "@path" "ucp-agent" "content-digest" "content-type");created=…;keyid="<kid>"
 *   Signature: sig1=:<base64>:
 *   { ...event JSON... }
 *
 * Signed per RFC 9421 with the store's ES256 key; the receiver verifies
 * against `keys[]` of the business profile named in `UCP-Agent`
 * (signatures.md, "When Signatures Apply": webhooks MUST be signed).
 *
 * Delivery is best-effort with exponential backoff (2^attempt seconds).
 * Failures are logged via `[agent-log]` and `[agent-webhook]` so an external
 * shipper can surface them. We never throw — webhook delivery must not
 * abort the originating webhook handler / cron / route.
 *
 * Edge runtime: this module uses `globalThis.crypto.subtle` indirectly via
 * `signRequestHeaders`, and `fetch` is global. No `node:crypto` imports.
 */

import { logAgentAction } from "@/lib/commerce/identity/activity-log";
import { signRequestHeaders } from "./signing";
import { OutboundUrlBlockedError, safeFetch } from "@/lib/commerce/identity/outbound-fetch";
import { validateOutboundWebhookUrl, webhookHostAllowlist } from "@/lib/commerce/identity/url-guard";
import { isConformanceLoopbackUrl } from "../ucp/platform-profile";

/** A single status-change event delivered to the agent. */
export interface AgentEvent {
	type: string;
	resource_type: "return" | "order" | "checkout";
	resource_id: string;
	agent_id: string;
	/** Snapshot of the new state (status, currency, amounts…). */
	payload: Record<string, unknown>;
	/** Caller may pre-stamp; otherwise the helper fills with Date.now ISO. */
	emitted_at?: string;
}

export interface NotifyResult {
	delivered: boolean;
	attempts: number;
	last_status?: number;
	last_error?: string;
}

/**
 * Send `event` to `webhook_url` with up to `MAX_ATTEMPTS` tries, backing off
 * exponentially (2s, 4s, 8s, 16s, 32s by default). Each attempt:
 *   - signs the request per RFC 9421 with our ES256 key,
 *   - attaches `UCP-Agent` (our profile) and `UCP-Event-Type`,
 *   - treats any 2xx as success.
 *
 * Final outcome is logged to `agent-activity` for auditability.
 *
 * @param sleepMs   Pluggable for tests — they pass a no-op to avoid waiting.
 */
export async function notifyAgent(
	webhook_url: string,
	event: AgentEvent,
	opts: DeliveryOptions = {},
): Promise<NotifyResult> {
	const enriched: AgentEvent = {
		...event,
		emitted_at: event.emitted_at ?? new Date().toISOString(),
	};
	return deliverSignedWebhook(
		{
			url: webhook_url,
			body: JSON.stringify(enriched),
			headers: { "UCP-Event-Type": enriched.type },
			log: { type: enriched.type, agent_id: enriched.agent_id, resource_id: enriched.resource_id },
		},
		opts,
	);
}

export interface DeliveryOptions {
	max_attempts?: number;
	/** Pluggable for tests — they pass a no-op to avoid waiting. */
	sleepMs?: (ms: number) => Promise<void>;
	/**
	 * UCP_CONFORMANCE_MODE only: the receiver is the conformance suite on a
	 * plain-http loopback URL (the caller has checked the order belongs to the
	 * conformance identity). Re-checked here; ignored for any other URL.
	 */
	conformanceLoopback?: boolean;
}

/** One outbound webhook: JSON body plus extra headers; signing and `UCP-Agent` are added here. */
export interface SignedWebhook {
	url: string;
	body: string;
	headers?: Record<string, string>;
	/** Activity-log fields. */
	log: { type: string; agent_id: string; resource_id: string };
}

/**
 * POST `webhook.body` with up to `MAX_ATTEMPTS` tries and exponential
 * backoff. Every attempt carries `Content-Type: application/json`,
 * `UCP-Agent` (the store's profile) and a fresh RFC 9421 signature (its
 * `created` stays current across retries); any 2xx is success. Never throws.
 */
export async function deliverSignedWebhook(
	webhook: SignedWebhook,
	opts: DeliveryOptions = {},
): Promise<NotifyResult> {
	const webhook_url = webhook.url;
	const loopback = opts.conformanceLoopback === true && isConformanceLoopbackUrl(webhook_url);
	// SECURITY (SSRF): defense-in-depth. The URL is validated when it is
	// registered, but re-check here before every server-side fetch in case a
	// stored value predates the guard or arrives via another path (CWE-918).
	const guard = loopback ? ({ ok: true } as const) : validateOutboundWebhookUrl(webhook_url);
	if (!guard.ok) {
		const result: NotifyResult = { delivered: false, attempts: 0, last_error: `blocked: ${guard.reason}` };
		logDelivery(webhook.log, webhook_url, result);
		return result;
	}

	const max = opts.max_attempts ?? MAX_ATTEMPTS;
	const sleep = opts.sleepMs ?? defaultSleep;
	const body = webhook.body;

	let lastStatus: number | undefined;
	let lastError: string | undefined;
	let attemptsMade = 0;

	for (let attempt = 1; attempt <= max; attempt++) {
		attemptsMade = attempt;
		try {
			const headers = await signRequestHeaders(
				"POST",
				webhook_url,
				body,
				new Headers({
					"Content-Type": "application/json",
					"UCP-Agent": `profile="${storeProfileUrl()}"`,
					...webhook.headers,
				}),
			);
			// SECURITY (SSRF, SEC-05): safeFetch re-validates the URL, checks every
			// resolved address at connect time (DNS rebinding) and never follows a
			// redirect — a 3xx is a failed attempt, so the signed request can't be
			// bounced to an internal target.
			const res = loopback
				? await fetch(webhook_url, {
						method: "POST",
						headers: Object.fromEntries(headers),
						body,
						redirect: "manual",
						signal: AbortSignal.timeout(10_000),
					})
				: await safeFetch(webhook_url, {
						method: "POST",
						headers: Object.fromEntries(headers),
						body,
						allowlist: webhookHostAllowlist(),
						timeoutMs: 10_000,
						maxResponseBytes: 64 * 1024,
					});
			lastStatus = res.status;
			if (res.ok) {
				logDelivery(webhook.log, webhook_url, {
					delivered: true,
					attempts: attempt,
					last_status: res.status,
				});
				return { delivered: true, attempts: attempt, last_status: res.status };
			}
			lastError = `HTTP ${res.status}`;
		} catch (err) {
			lastError = err instanceof Error ? err.message : String(err);
			if (err instanceof OutboundUrlBlockedError) break; // not transient — don't retry
		}

		if (attempt < max) {
			await sleep(backoffMs(attempt));
		}
	}

	const result: NotifyResult = {
		delivered: false,
		attempts: attemptsMade,
		...(lastStatus !== undefined ? { last_status: lastStatus } : {}),
		...(lastError ? { last_error: lastError } : {}),
	};
	logDelivery(webhook.log, webhook_url, result);
	return result;
}

const MAX_ATTEMPTS = 5;

/** The business profile receivers resolve our signing keys from. */
export function storeProfileUrl(): string {
	return `${(process.env.NEXT_PUBLIC_STOREFRONT_URL || "http://localhost:3000").replace(/\/+$/, "")}/.well-known/ucp`;
}

function backoffMs(attempt: number): number {
	return Math.pow(2, attempt) * 1000;
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Origin + path only: a webhook URL's query string or userinfo can carry the
 * agent's own secrets (SEC-09).
 */
export function logSafeUrl(url: string): string {
	try {
		const u = new URL(url);
		return `${u.origin}${u.pathname}`.replace(/[\r\n]/g, "");
	} catch {
		return "<invalid-url>";
	}
}

function logDelivery(event: SignedWebhook["log"], url: string, result: NotifyResult): void {
	const safeUrl = logSafeUrl(url);
	console.log(
		`[agent-webhook] ${event.type} → ${safeUrl} delivered=${result.delivered} attempts=${result.attempts}${
			result.last_status ? ` status=${result.last_status}` : ""
		}${result.last_error ? ` error="${result.last_error.replace(/"/g, '\\"')}"` : ""}`,
	);
	logAgentAction({
		agent_id: event.agent_id,
		action: "webhook.deliver",
		resource_id: event.resource_id,
		status: result.delivered ? "success" : "error",
		status_code: result.last_status ?? 0,
		duration_ms: 0,
	});
}
