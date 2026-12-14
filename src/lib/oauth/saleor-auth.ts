/**
 * Saleor authentication bridge for OAuth2.
 *
 * Authenticates customers against Saleor's GraphQL API and provides
 * user info for the OAuth2 flow. This is the only module that talks
 * to Saleor's auth system — all other OAuth modules work with our
 * own JWT tokens.
 */

const SALEOR_API_URL = process.env.NEXT_PUBLIC_SALEOR_API_URL;

const TOKEN_CREATE_MUTATION = `
	mutation TokenCreate($email: String!, $password: String!) {
		tokenCreate(email: $email, password: $password) {
			token
			refreshToken
			errors {
				field
				message
				code
			}
			user {
				id
				email
				firstName
				lastName
			}
		}
	}
`;

const ME_QUERY = `
	query Me {
		me {
			id
			email
			firstName
			lastName
			addresses {
				id
				firstName
				lastName
				streetAddress1
				streetAddress2
				city
				postalCode
				country {
					code
					country
				}
				phone
				isDefaultShippingAddress
				isDefaultBillingAddress
			}
		}
	}
`;

interface SaleorTokenResult {
	tokenCreate?: {
		token?: string;
		refreshToken?: string;
		errors?: Array<{ field?: string; message: string; code?: string }>;
		user?: {
			id: string;
			email: string;
			firstName: string;
			lastName: string;
		};
	};
}

interface SaleorMeResult {
	me?: {
		id: string;
		email: string;
		firstName: string;
		lastName: string;
		addresses?: Array<{
			id: string;
			firstName: string;
			lastName: string;
			streetAddress1: string;
			streetAddress2: string;
			city: string;
			postalCode: string;
			country: { code: string; country: string };
			phone: string;
			isDefaultShippingAddress: boolean;
			isDefaultBillingAddress: boolean;
		}>;
	};
}

async function saleorGraphQL<T>(
	query: string,
	variables?: Record<string, unknown>,
	token?: string,
): Promise<T | null> {
	if (!SALEOR_API_URL) return null;

	const headers: Record<string, string> = { "Content-Type": "application/json" };
	if (token) {
		headers["Authorization"] = `Bearer ${token}`;
	}

	try {
		const res = await fetch(SALEOR_API_URL, {
			method: "POST",
			headers,
			body: JSON.stringify({ query, variables }),
		});

		if (!res.ok) return null;

		const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
		if (json.errors?.length) return null;

		return json.data ?? null;
	} catch {
		return null;
	}
}

export interface SaleorLoginResult {
	accessToken: string;
	refreshToken: string;
	user: {
		id: string;
		email: string;
		firstName: string;
		lastName: string;
	};
}

/**
 * Authenticate a customer with Saleor.
 *
 * Returns Saleor tokens + user info on success.
 * Returns a generic error message on failure (doesn't leak user existence).
 */
export async function saleorLogin(
	email: string,
	password: string,
): Promise<{ ok: true; data: SaleorLoginResult } | { ok: false; error: string }> {
	const result = await saleorGraphQL<SaleorTokenResult>(TOKEN_CREATE_MUTATION, { email, password });

	if (!result?.tokenCreate) {
		return { ok: false, error: "Authentication service unavailable" };
	}

	const { token, refreshToken, errors, user } = result.tokenCreate;

	if (errors?.length || !token || !refreshToken || !user) {
		// Generic message — don't reveal whether the email exists
		return { ok: false, error: "Invalid email or password" };
	}

	return {
		ok: true,
		data: {
			accessToken: token,
			refreshToken,
			user,
		},
	};
}

const TOKEN_REFRESH_MUTATION = `
	mutation TokenRefresh($refreshToken: String!) {
		tokenRefresh(refreshToken: $refreshToken) {
			token
			errors { field message code }
		}
	}
`;

interface SaleorTokenRefreshResult {
	tokenRefresh?: {
		token?: string;
		errors?: Array<{ field?: string; message: string; code?: string }>;
	};
}

/**
 * Outcome of a Saleor `tokenRefresh` call. `transient` separates "Saleor could
 * not be reached / answered 5xx" (the refresh token is still good — retry
 * later) from "Saleor rejected the refresh token" (expired/revoked — the
 * OAuth refresh token must be burned and the customer must re-authenticate).
 */
export type SaleorTokenRefreshOutcome = { ok: true; token: string } | { ok: false; transient: boolean };

/**
 * Exchange a Saleor refresh token for a fresh Saleor access token.
 */
export async function saleorTokenRefresh(saleorRefreshToken: string): Promise<SaleorTokenRefreshOutcome> {
	if (!SALEOR_API_URL) return { ok: false, transient: true };

	let res: Response;
	try {
		res = await fetch(SALEOR_API_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				query: TOKEN_REFRESH_MUTATION,
				variables: { refreshToken: saleorRefreshToken },
			}),
		});
	} catch {
		return { ok: false, transient: true };
	}
	// 5xx / 429 → Saleor-side trouble, not a verdict on the token.
	if (res.status >= 500 || res.status === 429) return { ok: false, transient: true };
	if (!res.ok) return { ok: false, transient: false };

	let json: { data?: SaleorTokenRefreshResult; errors?: Array<{ message: string }> };
	try {
		json = (await res.json()) as typeof json;
	} catch {
		return { ok: false, transient: true };
	}
	const result = json.data?.tokenRefresh;
	if (!result) return { ok: false, transient: !json.errors?.length };
	if (result.errors?.length || !result.token) return { ok: false, transient: false };
	return { ok: true, token: result.token };
}

/**
 * Fetch user info from Saleor using an access token.
 * Used by the /oauth/userinfo endpoint.
 */
export async function saleorUserInfo(saleorAccessToken: string) {
	const result = await saleorGraphQL<SaleorMeResult>(ME_QUERY, undefined, saleorAccessToken);
	return result?.me ?? null;
}
