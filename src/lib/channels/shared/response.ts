/**
 * Signed JSON responses for agent endpoints outside the UCP operation
 * pipeline (today: approval status polling, `/api/ucp/rest/approvals/{id}`).
 * UCP operations sign through `channels/ucp/route.ts`.
 *
 * Signed per RFC 9421 with the store's ES256 key (`./signing`): a
 * `Content-Digest` over the body and a signature over `@status`,
 * `content-digest` and `content-type`. Platforms verify against the key with
 * the same `kid` in `/.well-known/ucp` `keys[]`.
 *
 * Do NOT use these helpers for cacheable public responses (sitemap, llms.txt,
 * `/.well-known/ucp` itself). Sign only agent-facing endpoints.
 */

import { signResponseHeaders } from "./signing";

/** Serialize `data` as JSON and sign the response. */
export async function signedJsonResponse<T>(data: T, init?: ResponseInit): Promise<Response> {
	const body = JSON.stringify(data);
	const status = init?.status ?? 200;
	const headers = new Headers(init?.headers);
	headers.set("Content-Type", "application/json");
	await signResponseHeaders(status, body, headers);
	return new Response(body, { ...init, status, headers });
}

/** Signed 401 response (replacement for `unauthorizedResponse` on UCP/ACP routes). */
export async function signedUnauthorized(message = "Invalid or missing API key"): Promise<Response> {
	const headers = new Headers({ "WWW-Authenticate": "Bearer" });
	return signedJsonResponse({ error: { code: "unauthorized", message } }, { status: 401, headers });
}

/** Signed 404 response for protocols that aren't enabled on this deployment. */
export async function signedProtocolDisabled(protocol: string): Promise<Response> {
	return signedJsonResponse(
		{ error: { code: "not_found", message: `${protocol} is not enabled on this store` } },
		{ status: 404 },
	);
}
