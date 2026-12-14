/**
 * Typed messages attached to a checkout or cart: errors the agent can fix,
 * warnings, and plain information. `path` is a JSONPath-like pointer into the
 * canonical object (`$.buyer.email`, `$.line_items[0].quantity`); adapters
 * rewrite it to their own wire field names.
 */
export type MessageSeverity = "error" | "warning" | "info";

/** Stable, channel-neutral reason codes. Adapters map them to their own enums. */
export type MessageCode =
	"missing" | "invalid" | "out_of_stock" | "price_changed" | "disclosure" | "requires_buyer" | "other";

export interface Message {
	severity: MessageSeverity;
	code: MessageCode;
	/** JSONPath-like pointer into the canonical object, e.g. `$.shipping_address`. */
	path?: string;
	/** Neutral, human-readable text. Never contains amounts, addresses or e-mails. */
	content: string;
}
