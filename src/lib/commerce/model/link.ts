/**
 * Links the merchant must show next to a checkout (terms, privacy, returns).
 * UCP and ACP both require them; feed channels reuse them.
 */
export type LinkKind =
	"terms_of_service" | "privacy_policy" | "refund_policy" | "shipping_policy" | "faq" | "other";

export interface Link {
	kind: LinkKind;
	url: string;
	title?: string;
}
