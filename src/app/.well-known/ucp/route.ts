import { buildUcpProfile } from "@/lib/channels/ucp/profile-builder";
import { protocolDisabledResponse } from "@/lib/commerce/identity/authenticate";

/**
 * UCP discovery endpoint.
 *
 * Returns the business profile JSON that UCP-compatible agents
 * (Google Gemini, etc.) read to discover what this store supports.
 *
 * GET /.well-known/ucp
 *
 * Hosting rules (UCP overview, "Hosting"): `public` caching with
 * `max-age >= 60`, and an `ETag` so platforms can revalidate cheaply. The ETag
 * is a strong validator over the exact serialized body; a matching
 * `If-None-Match` gets `304 Not Modified`.
 */

const CACHE_CONTROL = "public, max-age=3600";

async function strongEtag(body: string): Promise<string> {
	const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
	const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
	return `"${hex}"`;
}

/** RFC 9110 §13.1.2: If-None-Match uses the weak comparison; `*` matches any current representation. */
function ifNoneMatchHits(header: string | null, etag: string): boolean {
	if (!header) return false;
	if (header.trim() === "*") return true;
	const opaque = etag.replace(/^W\//, "");
	return header
		.split(",")
		.map((tag) => tag.trim().replace(/^W\//, ""))
		.some((tag) => tag === opaque);
}

export async function GET(request: Request) {
	if (process.env.UCP_ENABLED !== "true") {
		return protocolDisabledResponse("UCP");
	}

	const body = JSON.stringify(await buildUcpProfile());
	const etag = await strongEtag(body);
	const headers = { "Cache-Control": CACHE_CONTROL, ETag: etag };

	if (ifNoneMatchHits(request.headers.get("If-None-Match"), etag)) {
		return new Response(null, { status: 304, headers });
	}

	return new Response(body, {
		headers: { ...headers, "Content-Type": "application/json" },
	});
}
