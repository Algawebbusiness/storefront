/**
 * UCP (Universal Commerce Protocol) types.
 *
 * Based on: https://ucp.dev/latest/specification/overview/
 * Spec version: 2026-04-08 (bumped from 2026-01-23 in Phase A2)
 */

export interface UcpService {
	version: string;
	spec: string;
	transport: "rest" | "mcp";
	endpoint: string;
	schema: string;
	/**
	 * Per-service error handling policy.
	 *
	 * Added in UCP 2026-04-08. The exact JSON schema for this object lives at
	 * `${UCP_SCHEMA_BASE}/services/error-handling.json` — fields here mirror the
	 * common subset; tighten when validating against the published schema.
	 */
	error_handling?: UcpServiceErrorHandling;
}

export interface UcpServiceErrorHandling {
	retry?: {
		max_attempts?: number;
		backoff?: "exponential" | "linear" | "fixed";
	};
	retryable_status_codes?: number[];
}

export interface UcpCapability {
	version: string;
	spec: string;
	schema: string;
	extends?: string;
}

/**
 * Payment instruments per UCP 2026-04-08 `available_payment_instruments`.
 *
 * Open enum — known values get IntelliSense, but agents may publish strings
 * we don't know about yet (e.g. region-specific schemes). The `string & {}`
 * trick keeps the union open without collapsing literal completion.
 */
export type UcpPaymentInstrument =
	| "card"
	| "card.visa"
	| "card.mastercard"
	| "card.amex"
	| "sepa_debit"
	| "klarna"
	| "affirm"
	| "paypal"
	| "apple_pay"
	| "google_pay"
	| "stablecoin.usdc"
	| "stablecoin.usdg"
	| "wallet.link"
	| (string & {});

/** Configuration block of a UCP payment handler. */
export interface UcpPaymentHandlerConfig {
	publishable_key?: string;
	available_payment_instruments: UcpPaymentInstrument[];
	/**
	 * Wallet provider identifier (e.g. `stripe.link`). Optional; declared by
	 * wallet-style handlers so agents can route credentials to the right
	 * processor without hard-coding the handler id.
	 */
	wallet_provider?: string;
	/**
	 * Stablecoin chains supported when `available_payment_instruments`
	 * carries `stablecoin.*` entries (Phase C8). Free-form lowercase chain
	 * identifiers ("ethereum", "solana", "base").
	 */
	supported_chains?: string[];
	/**
	 * Indicates which Machine Payments Protocol revisions the handler
	 * speaks (Phase C9). Empty / undefined when not an MPP handler.
	 */
	protocols?: string[];
	supports_streaming?: boolean;
	supports_recurring?: boolean;
	supports_micropayments?: boolean;
}

export interface UcpPaymentHandler {
	id: string;
	version: string;
	config: UcpPaymentHandlerConfig;
}

/**
 * Public signing key as published in `keys[]` (`jwk_public_key`): the ES256
 * key that signs responses and webhooks (RFC 9421), plus an optional Ed25519 key.
 */
export type { PublicSigningJwk as UcpSigningKey } from "../shared/signing";

/** UCP response wrapper — every UCP response includes this metadata */
export interface UcpResponseMeta {
	version: string;
	capabilities: Record<string, Array<{ version: string }>>;
}
