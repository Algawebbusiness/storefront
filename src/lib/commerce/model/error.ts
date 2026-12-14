/**
 * Business outcomes a commerce service can return instead of throwing.
 * Adapters own the translation into their wire envelopes (UCP `messages[]`,
 * ACP `{type, code, message, param}`, MCP `isError` tool results).
 *
 * `not_found` is also what ownership failures return: never reveal that a
 * resource exists to a caller that does not own it.
 */
export type CommerceError =
	| { kind: "not_found"; resource: "checkout" | "cart" | "order" | "product" | "return" }
	| { kind: "invalid_input"; path: string; reason: string }
	| { kind: "out_of_stock"; lineItemId?: string; available?: number }
	| { kind: "payment_declined"; recoverable: boolean; reason?: string }
	| { kind: "needs_buyer"; reason: "approval" | "3ds" | "sign_in"; continueUrl: string }
	| { kind: "conflict"; reason: string }
	| { kind: "upstream"; message: string };

/** Result of a service call: a value or a typed business outcome. */
export type CommerceResult<T> = { ok: true; value: T } | { ok: false; error: CommerceError };
