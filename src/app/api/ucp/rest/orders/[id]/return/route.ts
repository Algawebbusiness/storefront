/**
 * UCP REST — Initiate an order return (Phase C1).
 *
 * POST /api/ucp/rest/orders/:id/return
 *
 * Body: {
 *   reason: "defective" | "not_as_described" | "changed_mind" | "wrong_item",
 *   note?: string,
 *   lines?: { line_id: string, quantity: number }[],   // empty = full order
 *   refund_method: "original_payment" | "store_credit",
 *   webhook_url?: string,
 * }
 *
 * Access:
 *   - The agent must hold `order.return` scope.
 *   - The request must carry an OAuth user-scoped token (only customers can
 *     return their own orders). Agent-only bearer tokens get 403.
 *
 * Saleor mutations (OrderRefund / FulfillmentReturnProducts) wire up in C2;
 * C1 persists the return intent and returns `status: "pending"` with the
 * estimated refund amount.
 */

import { signedJsonResponse } from "@/lib/protocols/shared/response";
import { validateOutboundWebhookUrl } from "@/lib/commerce/identity/url-guard";
import type { RefundMethod, ReturnLineRequest, ReturnReason } from "@/lib/commerce/services/return-records";
import { requestReturn } from "@/lib/commerce/services/returns";
import { withUcpRoute } from "@/lib/protocols/shared/route-handler";
import { buildUcpMeta } from "@/lib/protocols/ucp/capabilities";

interface ReturnRouteBody {
	reason?: string;
	note?: string;
	lines?: Array<{ line_id?: string; quantity?: number }>;
	refund_method?: string;
	webhook_url?: string;
}

interface OrderParams {
	id: string;
}

const ALLOWED_REASONS: ReadonlySet<ReturnReason> = new Set([
	"defective",
	"not_as_described",
	"changed_mind",
	"wrong_item",
]);

const ALLOWED_REFUND_METHODS: ReadonlySet<RefundMethod> = new Set(["original_payment", "store_credit"]);

export const POST = withUcpRoute<OrderParams>(
	{
		action: "order.return",
		scope: "order.return",
		resourceId: (p) => p.id,
	},
	async (_request, auth, { id }) => {
		// Returns are customer actions surfaced through an agent. Without an
		// OAuth-bound customer we won't know whose order this is; refuse early.
		if (!auth.userContext) {
			return signedJsonResponse(
				{
					error: {
						code: "oauth_required",
						message: "Order returns require a customer-scoped OAuth token",
					},
				},
				{ status: 403 },
			);
		}

		let body: ReturnRouteBody;
		try {
			body = JSON.parse(auth.bodyText) as ReturnRouteBody;
		} catch {
			return signedJsonResponse(
				{ error: { code: "bad_request", message: "Invalid JSON body" } },
				{ status: 400 },
			);
		}

		const reason = body.reason as ReturnReason | undefined;
		if (!reason || !ALLOWED_REASONS.has(reason)) {
			return signedJsonResponse(
				{
					error: {
						code: "bad_request",
						message: `reason must be one of: ${Array.from(ALLOWED_REASONS).join(", ")}`,
					},
				},
				{ status: 400 },
			);
		}

		const refundMethod = body.refund_method as RefundMethod | undefined;
		if (!refundMethod || !ALLOWED_REFUND_METHODS.has(refundMethod)) {
			return signedJsonResponse(
				{
					error: {
						code: "bad_request",
						message: `refund_method must be one of: ${Array.from(ALLOWED_REFUND_METHODS).join(", ")}`,
					},
				},
				{ status: 400 },
			);
		}

		const lines = normalizeRequestedLines(body.lines);
		if (lines === "invalid") {
			return signedJsonResponse(
				{
					error: {
						code: "bad_request",
						message: "lines[] entries must have a line_id and positive integer quantity",
					},
				},
				{ status: 400 },
			);
		}

		// SECURITY (SSRF): the webhook_url is fetched server-side on refund, so
		// validate before persisting it (CWE-918).
		if (body.webhook_url !== undefined) {
			const guard = validateOutboundWebhookUrl(body.webhook_url);
			if (!guard.ok) {
				return signedJsonResponse(
					{ error: { code: "bad_request", message: `webhook_url rejected: ${guard.reason}` } },
					{ status: 400 },
				);
			}
		}

		// Ownership (404 to a non-owner — IDOR/BOLA, CWE-639), the per-order lock
		// (CWE-367) and the SEC-07 double-refund guards live in the service.
		const result = await requestReturn({
			orderId: id,
			caller: { agent: auth.agent, userContext: auth.userContext },
			reason,
			...(body.note ? { note: body.note } : {}),
			...(lines ? { lines } : {}),
			refundMethod,
			...(body.webhook_url ? { webhookUrl: body.webhook_url } : {}),
		});

		if (!result.ok) {
			const error = result.error;
			switch (error.kind) {
				case "not_found":
					return signedJsonResponse(
						{ error: { code: "not_found", message: `Order ${id} not found` } },
						{ status: 404 },
					);
				case "upstream":
					return signedJsonResponse(
						{ error: { code: "server_error", message: error.message } },
						{ status: 500 },
					);
				case "in_progress":
					return signedJsonResponse(
						{ error: { code: "conflict", message: "A return for this order is already being processed" } },
						{ status: 409 },
					);
				case "ineligible": {
					const status = error.code === "unknown_line" || error.code === "invalid_quantity" ? 400 : 409;
					return signedJsonResponse({ error: { code: error.code, message: error.message } }, { status });
				}
				case "already_returned":
					return signedJsonResponse(
						{ error: { code: "already_returned", message: error.message } },
						{ status: 409 },
					);
				case "refund_state_unknown":
					return signedJsonResponse(
						{
							error: {
								code: "refund_failed",
								message: "Could not verify the order's refund state; try again later",
							},
						},
						{ status: 502 },
					);
				case "refund_failed":
					return signedJsonResponse(
						{ error: { code: "refund_failed", message: error.message }, return_id: error.returnId },
						{ status: 502 },
					);
			}
		}

		const record = result.value;
		const ucpMeta = await buildUcpMeta(auth.profileUrl);
		return signedJsonResponse(
			{
				ucp: ucpMeta,
				return_id: record.id,
				status: record.status,
				estimated_refund_cents: record.estimated_refund_cents,
				currency: record.currency,
			},
			{ status: 200 },
		);
	},
);

function normalizeRequestedLines(raw: ReturnRouteBody["lines"]): ReturnLineRequest[] | undefined | "invalid" {
	if (!raw) return undefined;
	if (!Array.isArray(raw)) return "invalid";
	if (raw.length === 0) return undefined;

	const out: ReturnLineRequest[] = [];
	for (const entry of raw) {
		const lineId = entry.line_id;
		const quantity = entry.quantity;
		if (!lineId || typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1) {
			return "invalid";
		}
		out.push({ line_id: lineId, quantity });
	}
	return out;
}
