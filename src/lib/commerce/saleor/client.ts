/**
 * Lightweight Saleor GraphQL client for MCP server tools.
 *
 * Uses raw fetch instead of the main executePublicGraphQL to keep
 * MCP tool responses lean and avoid pulling in heavy generated types.
 */

const SALEOR_API_URL = process.env.NEXT_PUBLIC_SALEOR_API_URL;
const DEFAULT_CHANNEL = process.env.NEXT_PUBLIC_DEFAULT_CHANNEL || "default-channel";

export function getDefaultChannel(): string {
	return DEFAULT_CHANNEL;
}

/**
 * How a call reaches Saleor. By default `saleorQuery` uses the global `fetch`
 * at app/anonymous trust level. A channel adapter acting for a storefront
 * visitor passes the visitor's own session-aware fetch instead (the Saleor
 * auth SDK's `fetchWithAuth`), so Saleor applies its own rules to checkouts
 * attached to a signed-in customer. The core never builds one itself: that
 * needs the framework's cookies.
 */
export interface SaleorTransport {
	fetch: (input: string, init: RequestInit) => Promise<Response>;
}

export async function saleorQuery<T = unknown>(
	query: string,
	variables: Record<string, unknown> = {},
	opts: {
		/**
		 * When set, sent as `Authorization: Bearer <authToken>` so Saleor
		 * authorizes the query as that principal (e.g. a customer's own token).
		 * Omit for anonymous/public reads. Used by ownership-scoped routes.
		 */
		authToken?: string;
		/** Session-aware fetch used instead of the global one ({@link SaleorTransport}). */
		transport?: SaleorTransport;
	} = {},
): Promise<
	| { ok: true; data: T }
	| {
			ok: false;
			error: string;
			/**
			 * true when Saleor provably did NOT execute the operation: it answered
			 * with HTTP 4xx, or with GraphQL errors and no `data` (parse/validation
			 * errors). Absent when the outcome is unknown (network failure, 5xx,
			 * a resolver error with partial data) — callers on money paths must
			 * then assume a mutation may have run.
			 */
			definite?: boolean;
	  }
> {
	if (!SALEOR_API_URL) {
		return { ok: false, error: "NEXT_PUBLIC_SALEOR_API_URL is not configured" };
	}

	try {
		const doFetch = opts.transport?.fetch ?? fetch;
		const res = await doFetch(SALEOR_API_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				...(opts.authToken ? { Authorization: `Bearer ${opts.authToken}` } : {}),
			},
			body: JSON.stringify({ query, variables }),
		});

		if (!res.ok) {
			const definite = res.status >= 400 && res.status < 500 && res.status !== 408;
			return {
				ok: false,
				error: `Saleor API returned HTTP ${res.status}`,
				...(definite ? { definite: true } : {}),
			};
		}

		const json = (await res.json()) as { data?: T | null; errors?: Array<{ message: string }> };

		if (json.errors && json.errors.length > 0) {
			const definite = json.data === undefined || json.data === null;
			return {
				ok: false,
				error: json.errors.map((e) => e.message).join("; "),
				...(definite ? { definite: true } : {}),
			};
		}

		if (!json.data) {
			return { ok: false, error: "No data returned from Saleor API" };
		}

		return { ok: true, data: json.data };
	} catch (err) {
		// Log details server-side; return a generic message so internal hostnames
		// / network errors don't leak deployment topology to callers (CWE-209).
		console.error("[saleor-client] request failed:", err);
		return { ok: false, error: "Upstream request failed" };
	}
}
