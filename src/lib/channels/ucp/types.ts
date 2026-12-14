/**
 * UCP (Universal Commerce Protocol) types.
 *
 * Based on: https://ucp.dev/latest/specification/overview/
 * Spec version: 2026-04-08 (bumped from 2026-01-23 in Phase A2)
 */

/**
 * UCP business profile — served at /.well-known/ucp. Validated against the
 * vendored 2026-04-08 `discovery/profile_schema.json` (`business_profile`).
 */
export interface UcpProfile {
	ucp: {
		version: string;
		services: Record<string, UcpService[]>;
		capabilities: Record<string, UcpCapability[]>;
		payment_handlers: Record<string, UcpPaymentHandler[]>;
	};
	/** Response-signing public keys as JWKs (2026-04-08 `signing_keys[]`). */
	signing_keys: UcpSigningKey[];
	/**
	 * How agents must sign requests (B3 signed-request scheme). Not a spec
	 * member (the profile allows additional top-level members); kept until
	 * M5 replaces the scheme with RFC 9421, because the scheme is enforced.
	 */
	request_signing: UcpRequestSigning;
}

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
 * Public signing key as an RFC 8037 OKP JWK (Ed25519), per the 2026-04-08
 * `signing_key` schema. `algorithm` / `public_key` are the pre-M1 members,
 * kept as permitted extra JWK members so existing verifiers keep working;
 * removed with M5.
 */
export interface UcpSigningKey {
	kid: string;
	kty: "OKP";
	crv: "Ed25519";
	/** Raw 32-byte public key, base64url (no padding). */
	x: string;
	use: "sig";
	alg: "EdDSA";
	/** @deprecated pre-M1 member; read `kty`/`crv`/`alg` instead. */
	algorithm: "ed25519";
	/** @deprecated pre-M1 member (standard base64 of the raw key); read `x` instead. */
	public_key: string;
}

/**
 * How an agent must sign requests to this storefront (discovery for the B3
 * signed-request scheme). Published in the UCP profile so integrators can
 * implement it without out-of-band docs.
 */
export interface UcpRequestSigning {
	algorithm: "ed25519";
	/** Headers every signed request must carry. */
	required_headers: string[];
	/** The exact string that is signed, with `\n` between the listed fields. */
	canonical_string: string;
	canonical_string_fields: string[];
	/** Format of the `UCP-Signature` header value. */
	signature_header_format: string;
	timestamp: string;
	nonce: string;
	body_hash: string;
	max_clock_skew_seconds: number;
}

/** UCP response wrapper — every UCP response includes this metadata */
export interface UcpResponseMeta {
	version: string;
	capabilities: Record<string, Array<{ version: string }>>;
}
