import { draftMode } from "next/headers";
import { RedirectType, redirect } from "next/navigation";
import { clientIp, rateLimit } from "@/lib/rate-limit";
import { timingSafeEqualStr } from "@/lib/timing-safe-equal";

/**
 * Enable Next.js draft mode (bypasses every cache layer for this browser).
 *
 * SECURITY (code review SEC-11): draft mode used to be handed to anyone, so
 * any visitor could force uncached origin rendering + Saleor queries on every
 * request. It now requires `DRAFT_MODE_SECRET` (header `x-draft-secret`, or
 * `?secret=` for CMS preview links), compared in constant time; without the
 * env var the endpoint is closed. Failed attempts are rate-limited per IP.
 */
export async function GET(request: Request) {
	const expected = process.env.DRAFT_MODE_SECRET;
	if (!expected) {
		return Response.json({ error: "Draft mode is not configured" }, { status: 503 });
	}

	const supplied =
		request.headers.get("x-draft-secret") ?? new URL(request.url).searchParams.get("secret") ?? "";
	if (!supplied || !timingSafeEqualStr(supplied, expected)) {
		const limit = await rateLimit(`draft:${clientIp(request)}`, 10, 600);
		if (!limit.allowed) {
			return Response.json(
				{ error: "Too many requests" },
				{ status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } },
			);
		}
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	(await draftMode()).enable();
	redirect("/", RedirectType.replace);
}
