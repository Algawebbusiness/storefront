/**
 * Which values must never reach a log line (code review SEC-09).
 *
 * Shared by the agent activity log (request summaries, also persisted to
 * Payload `agent-activity`) and the GraphQL retry logger. Key-based: a value
 * is redacted when its key names a credential (payment tokens, passwords,
 * API keys, secrets) or personal data (names, e-mail, phone, address).
 * Matching ignores case and separators, so `payment_token`, `paymentToken`
 * and `PAYMENT-TOKEN` are all caught.
 */

const CREDENTIAL_MARKERS = [
	"password",
	"passwd",
	"token",
	"secret",
	"apikey",
	"authorization",
	"credential",
	"signature",
	"cardnumber",
	"cvc",
	"cvv",
	// Redeemable codes: loyalty / voucher / gift card / promo codes.
	"voucher",
	"giftcard",
	"coupon",
	"promocode",
	"loyaltycode",
	// Payment instruments (card brand/last4/expiry, wallet handles).
	"instrument",
];

/** Keys that are credentials only as a whole word (`code` vs `country_code`). */
const CREDENTIAL_EXACT_KEYS: readonly string[] = ["code", "pin", "otp"];

const PERSONAL_MARKERS = [
	"firstname",
	"lastname",
	"fullname",
	"phone",
	"street",
	"postal",
	"postcode",
	"zipcode",
	"addresslocality",
	"addressregion",
	"city",
];

function normalize(key: string): string {
	return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export type LogKeyClass = "credential" | "email" | "personal" | null;

/** Classify an object key for logging purposes. */
export function classifyLogKey(key: string): LogKeyClass {
	const k = normalize(key);
	if (CREDENTIAL_EXACT_KEYS.indexOf(k) !== -1 || CREDENTIAL_MARKERS.some((m) => k.includes(m)))
		return "credential";
	if (k.includes("email")) return "email";
	if (PERSONAL_MARKERS.some((m) => k.includes(m))) return "personal";
	return null;
}

/** Placeholder written instead of a redacted value. */
export function redactionFor(cls: Exclude<LogKeyClass, null>): string {
	return cls === "email" ? "***@***" : "<redacted>";
}

/**
 * Strip query strings and fragments from URLs inside free text — they often
 * carry signatures or tokens (`?sig=…`, `#access_token=…`).
 */
export function stripUrlSecrets(text: string): string {
	return text.replace(/(https?:\/\/[^\s"'?#<>]+)[?#][^\s"'<>]*/gi, "$1?<redacted>");
}

/**
 * Deep-copy `value` with every sensitive key's value replaced. Depth-limited
 * so a hostile, deeply nested body can't make logging expensive.
 */
export function redactForLog(value: unknown, depth = 0): unknown {
	if (depth > 6) return "...";
	if (Array.isArray(value)) return value.map((v) => redactForLog(v, depth + 1));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			const cls = classifyLogKey(k);
			out[k] = cls ? redactionFor(cls) : redactForLog(v, depth + 1);
		}
		return out;
	}
	if (typeof value === "string") return stripUrlSecrets(value);
	return value;
}
