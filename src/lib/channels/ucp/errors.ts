/**
 * UCP error encoding (overview, "Error Handling"; checkout REST binding,
 * "Error Responses"; docs/specs/ucp-2026-08-25.md §4.3).
 *
 * Two postures, never mixed:
 *
 *  - **Transport errors** — negotiation, signature and protocol failures. A
 *    4xx/5xx status with a flat `{ code, content, continue_url? }` body.
 *  - **Business outcomes** — HTTP 200 with the UCP envelope and `messages[]`:
 *    either the resource itself carrying error messages, or, when no resource
 *    can be established, the resourceless `error_response`
 *    (`ucp.status: "error"`).
 *
 * The message, `error_response` and `ucp.$defs.error` schemas are identical in
 * 2026-04-08 and 2026-08-25 (only their `$id` paths differ), so one module
 * serves both versions.
 *
 * Content written here is neutral: no amounts, addresses, e-mails or upstream
 * diagnostics — upstream failures are logged by the core, not echoed.
 */
import type { CommerceError } from "@/lib/commerce/model/error";
import type { Message } from "@/lib/commerce/model/message";
import { NEGOTIATION_ERROR_STATUS, type NegotiationErrorCode } from "./negotiate";

export type UcpErrorSeverity =
	"recoverable" | "requires_buyer_input" | "requires_buyer_review" | "unrecoverable";

interface UcpErrorMessage {
	type: "error";
	code: string;
	content: string;
	severity: UcpErrorSeverity;
	path?: string;
}

interface UcpWarningMessage {
	type: "warning";
	code: string;
	content: string;
	path?: string;
	/** `notice` (default) or `disclosure` (must stay next to the referenced component). */
	presentation?: "notice" | "disclosure";
	url?: string;
}

interface UcpInfoMessage {
	type: "info";
	content: string;
	code?: string;
	path?: string;
}

export type UcpMessage = UcpErrorMessage | UcpWarningMessage | UcpInfoMessage;

/** Resourceless business outcome (`common/types/error_response.json`). */
interface UcpErrorResponse {
	ucp: { version: string; status: "error" };
	messages: UcpMessage[];
	continue_url?: string;
}

/** A UCP reply before it becomes a `Response` (the route wrapper signs and serializes it). */
export interface UcpReply {
	status: number;
	body?: unknown;
	headers?: Record<string, string>;
	/**
	 * `false`: the outcome depends on state that can still change (a
	 * completion in progress, a pending approval, a failed placement), so the
	 * idempotency store must not replay it; a retry with the same key runs
	 * again. Never serialized.
	 */
	replayable?: boolean;
}

export function errorMessage(
	code: string,
	content: string,
	options: { severity?: UcpErrorSeverity; path?: string } = {},
): UcpErrorMessage {
	return {
		type: "error",
		code,
		content,
		severity: options.severity ?? "recoverable",
		...(options.path && { path: options.path }),
	};
}

export function warningMessage(
	code: string,
	content: string,
	options: { path?: string; presentation?: "notice" | "disclosure"; url?: string } = {},
): UcpWarningMessage {
	return {
		type: "warning",
		code,
		content,
		...(options.path && { path: options.path }),
		...(options.presentation && { presentation: options.presentation }),
		...(options.url && { url: options.url }),
	};
}

export function infoMessage(content: string, options: { code?: string; path?: string } = {}): UcpInfoMessage {
	return {
		type: "info",
		content,
		...(options.code && { code: options.code }),
		...(options.path && { path: options.path }),
	};
}

/** The resourceless `error_response` body. */
export function errorResponseBody(
	version: string,
	messages: UcpMessage[],
	continueUrl?: string,
): UcpErrorResponse {
	if (messages.length === 0) throw new Error("error_response needs at least one message");
	return { ucp: { version, status: "error" }, messages, ...(continueUrl && { continue_url: continueUrl }) };
}

/** HTTP 200 resourceless business outcome. */
export function businessErrorReply(version: string, messages: UcpMessage[], continueUrl?: string): UcpReply {
	return { status: 200, body: errorResponseBody(version, messages, continueUrl) };
}

// ── Transport errors ────────────────────────────────────────────────────────

type SignatureErrorCode =
	| "signature_missing"
	| "signature_invalid"
	| "key_not_found"
	| "digest_mismatch"
	| "algorithm_unsupported"
	| "profile_not_trusted";

type ProtocolErrorCode =
	| "invalid_request"
	| "request_too_large"
	| "unsupported_media_type"
	| "unauthorized"
	| "forbidden"
	| "insufficient_scope"
	| "idempotency_key_required"
	| "idempotency_conflict"
	| "request_in_progress"
	| "rate_limited"
	| "internal_error"
	| "service_unavailable";

export type TransportErrorCode = NegotiationErrorCode | SignatureErrorCode | ProtocolErrorCode;

export const TRANSPORT_ERROR_STATUS: Readonly<Record<TransportErrorCode, number>> = {
	...NEGOTIATION_ERROR_STATUS,
	signature_missing: 401,
	signature_invalid: 401,
	key_not_found: 401,
	digest_mismatch: 400,
	algorithm_unsupported: 400,
	profile_not_trusted: 403,
	invalid_request: 400,
	request_too_large: 413,
	unsupported_media_type: 415,
	unauthorized: 401,
	forbidden: 403,
	insufficient_scope: 403,
	idempotency_key_required: 400,
	idempotency_conflict: 409,
	request_in_progress: 409,
	rate_limited: 429,
	internal_error: 500,
	service_unavailable: 503,
};

/** JSON-RPC `error.code` for the MCP binding (overview, error tables). */
export function mcpErrorCode(code: TransportErrorCode): number {
	if (code in NEGOTIATION_ERROR_STATUS) return -32001;
	if (code === "digest_mismatch" || code === "algorithm_unsupported") return -32600;
	if (code === "invalid_request" || code === "request_too_large" || code === "idempotency_key_required")
		return -32602;
	if (code === "internal_error") return -32603;
	return -32000;
}

interface TransportErrorOptions {
	continueUrl?: string;
	/** Seconds; sent as `Retry-After` (429, 503, in-flight 409). */
	retryAfterS?: number;
	headers?: Record<string, string>;
	/** Override the code's usual status (catalog lookup: `request_too_large` is 400, not 413). */
	status?: number;
}

/** A flat transport error: status from the code, `{ code, content, continue_url? }` body. */
export function transportError(
	code: TransportErrorCode,
	content: string,
	options: TransportErrorOptions = {},
): UcpReply {
	const status = options.status ?? TRANSPORT_ERROR_STATUS[code];
	const headers: Record<string, string> = { ...options.headers };
	if (status === 401 && !Object.keys(headers).some((h) => h.toLowerCase() === "www-authenticate")) {
		headers["WWW-Authenticate"] = 'Bearer realm="ucp"';
	}
	if (options.retryAfterS !== undefined)
		headers["Retry-After"] = String(Math.max(0, Math.ceil(options.retryAfterS)));
	return {
		status,
		body: { code, content, ...(options.continueUrl && { continue_url: options.continueUrl }) },
		...(Object.keys(headers).length > 0 && { headers }),
	};
}

// ── CommerceError → UCP ─────────────────────────────────────────────────────

const NOT_FOUND_CONTENT: Record<Extract<CommerceError, { kind: "not_found" }>["resource"], string> = {
	checkout: "Checkout session not found.",
	cart: "Cart not found.",
	order: "Order not found.",
	product: "Item not found.",
	return: "Return not found.",
};

type CommerceErrorMapping =
	| { kind: "message"; message: UcpErrorMessage; continueUrl?: string }
	| { kind: "transport"; reply: UcpReply };

/**
 * Translate a core business outcome. Most become an error message the route
 * places on the resource or in an `error_response`; an upstream failure is a
 * `503` transport error with a neutral body.
 */
export function mapCommerceError(error: CommerceError): CommerceErrorMapping {
	switch (error.kind) {
		case "not_found":
			return {
				kind: "message",
				message: errorMessage("not_found", NOT_FOUND_CONTENT[error.resource], {
					severity: "unrecoverable",
					...(error.resource === "product" && { path: "$.line_items" }),
				}),
			};
		case "invalid_input":
			return {
				kind: "message",
				message: errorMessage("invalid_input", error.reason, { path: error.path }),
			};
		case "out_of_stock":
			return {
				kind: "message",
				message: errorMessage(
					"out_of_stock",
					error.available !== undefined && error.available > 0
						? `Only ${error.available} units are available.`
						: "This item is out of stock.",
					{ path: "$.line_items" },
				),
			};
		case "payment_declined":
			return {
				kind: "message",
				message: errorMessage("payment_failed", "The payment was declined.", {
					severity: error.recoverable ? "recoverable" : "unrecoverable",
					path: "$.payment",
				}),
			};
		case "needs_buyer": {
			const byReason = {
				approval: [
					"buyer_approval_required",
					"The buyer must approve this purchase.",
					"requires_buyer_review",
				],
				"3ds": [
					"payment_authentication_required",
					"The buyer must authenticate the payment.",
					"requires_buyer_input",
				],
				sign_in: ["identity_required", "The buyer must sign in to continue.", "requires_buyer_input"],
			} as const;
			const [code, content, severity] = byReason[error.reason];
			return {
				kind: "message",
				message: errorMessage(code, content, { severity }),
				continueUrl: error.continueUrl,
			};
		}
		case "conflict":
			return { kind: "message", message: errorMessage("conflict", error.reason) };
		case "upstream":
			return {
				kind: "transport",
				reply: transportError(
					"service_unavailable",
					"The store is temporarily unavailable. Try again shortly.",
					{
						retryAfterS: 5,
					},
				),
			};
	}
}

/** A core outcome as a complete resourceless reply (200 `error_response` or a transport error). */
export function commerceErrorReply(version: string, error: CommerceError, continueUrl?: string): UcpReply {
	const mapped = mapCommerceError(error);
	if (mapped.kind === "transport") return mapped.reply;
	return businessErrorReply(version, [mapped.message], mapped.continueUrl ?? continueUrl);
}

// ── Canonical Message → UCP message ─────────────────────────────────────────

/**
 * Translate a canonical message attached to a checkout or cart. `rewritePath`
 * maps a canonical pointer (`$.shipping_address`) to the wire field
 * (`$.fulfillment`); returning `undefined` drops the path.
 */
export function toUcpMessage(
	message: Message,
	rewritePath: (path: string) => string | undefined = (p) => p,
): UcpMessage {
	const path = message.path ? rewritePath(message.path) : undefined;
	if (message.severity === "info")
		return infoMessage(message.content, { code: message.code, ...(path && { path }) });
	if (message.severity === "warning") {
		return warningMessage(message.code, message.content, {
			...(path && { path }),
			...(message.code === "disclosure" && { presentation: "disclosure" as const }),
		});
	}
	return errorMessage(message.code, message.content, {
		severity: message.code === "requires_buyer" ? "requires_buyer_input" : "recoverable",
		...(path && { path }),
	});
}
