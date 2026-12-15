/**
 * The one wrapper every UCP REST operation runs through (docs/specs/
 * ucp-2026-08-25.md §5, §6; spec PR 5).
 *
 *   1. `UCP_ENABLED` — 404 when off.
 *   2. Body read with a size cap (413) and a JSON content type (415).
 *   3. `UCP-Agent` — RFC 8941 dictionary with a `profile` string (400).
 *   4. Authentication — `verifyAgentRequest` with the UCP context: RFC 9421
 *      signature (keys from the platform profile, agent from its origin) /
 *      OAuth (audience: the UCP REST endpoint) / API key, plus the `UCP-Agent`
 *      identity binding. Signature and profile failures carry their spec codes
 *      (`signature_invalid`, `digest_mismatch`, `profile_not_trusted`, …);
 *      an unusable buyer token is 401 `identity_required` (identity linking);
 *      every 401 carries `WWW-Authenticate: Bearer realm="<issuer>"` with the
 *      RFC 9728 `resource_metadata` URL.
 *   5. Platform profile resolution and version negotiation
 *      (400 / 424 / 422 / 422, 503 when the discovery budget is spent).
 *   6. The operation's root capability must be in the intersection, else a
 *      200 `error_response` with `capabilities_incompatible`.
 *   7. `Idempotency-Key` — per agent + customer + operation, fingerprint =
 *      method + path + raw body; replay, 409 on mismatch or while in flight,
 *      503 when the store is unavailable (fail closed).
 *   8. `runGuarded` — scope (403; `insufficient_scope` with a Bearer challenge
 *      when a buyer token lacks a scope of {@link UcpOperation.identityScopes}),
 *      amount + limits (429), activity log.
 *   9. The handler, which returns a {@link UcpReply}.
 *
 * Idempotency sits outside the guard chain on purpose: a replayed completion
 * must return the stored result, not be re-checked against a spending cap
 * the first call already consumed.
 *
 * Replies are JSON with `Cache-Control: no-store`. They are signed per
 * RFC 9421 (`@status`, `content-digest`, `content-type`) according to
 * {@link UcpOperation.signResponse} and `UCP_SIGN_RESPONSES`: by default
 * every mutating operation, never catalog reads, always `complete_checkout`.
 * A body whose `Content-Digest` does not match is refused (400
 * `digest_mismatch`) even when the request is not signed.
 */
import { runGuarded, type GuardContext } from "@/lib/commerce/guard";
import {
	verifyAgentRequest,
	SYNTHETIC_LEGACY_AGENT,
	type AgentAuthFailure,
	type AgentAuthSuccess,
} from "@/lib/commerce/identity/authenticate";
import type { CommerceCaller } from "@/lib/commerce/identity/caller";
import { withIdempotencyKey } from "@/lib/commerce/identity/idempotency";
import { toPrincipal } from "@/lib/commerce/identity/principal";
import type { AgentIdentity, AgentScope } from "@/lib/commerce/identity/registry-types";
import type { Principal } from "@/lib/commerce/model/principal";
import { contentDigestMatches } from "@/lib/http/http-signatures";
import { publicOrigin, ucpRestResource } from "@/lib/oauth/discovery";
import { signResponseHeaders } from "../shared/signing";
import { businessErrorReply, errorMessage, transportError, type UcpReply } from "./errors";
import { bearerChallenge, identityRequiredReply, insufficientScopeReply } from "./identity";
import { isActive, negotiate, parseUcpAgentHeader, responseCapabilities, type Negotiated } from "./negotiate";
import {
	CONFORMANCE_AGENT_ID,
	conformanceModeEnabled,
	resolvePlatformProfile,
	resolveSignerKeys,
	validateProfileUrl,
} from "./platform-profile";
import type { CapabilityMap } from "./registry";
import { currentUcpVersion, type UcpVersion } from "./versions";
import { isUcpEnabled } from "@/lib/site/features";

/** Default request body cap: a large cart or checkout is a few KiB. */
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
/** Replay window for `Idempotency-Key` (signatures.md: at least 24 h, 48 h recommended). */
const IDEMPOTENCY_TTL_S = 48 * 60 * 60;
/** Visible ASCII, 1–255 characters (keys are stored hashed). */
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,255}$/;
const REQUEST_ID_PATTERN = /^[\x21-\x7e]{1,128}$/;

export interface UcpOperation<P> {
	/** Spec operation id, e.g. `create_checkout`; also the idempotency key space. */
	operation: string;
	/** Activity-log action, e.g. `checkout.create`. */
	action: string;
	scope: AgentScope;
	/**
	 * Identity linking scopes (`config.scopes`) that gate this operation. A
	 * buyer token without them gets 403 `insufficient_scope` naming this set.
	 */
	identityScopes?: readonly string[];
	/** Root capability the operation belongs to (e.g. `dev.ucp.shopping.checkout`). */
	root: string;
	/** State-changing: `Idempotency-Key` is honoured. */
	mutating?: boolean;
	/** `Idempotency-Key` is mandatory (complete / cancel). */
	idempotencyRequired?: boolean;
	resourceId?: (params: P) => string | undefined;
	sessionId?: (params: P) => string | undefined;
	/** Amount moved, in minor units, for the spending cap (runs after the scope check). */
	computeAmountCents?: (ctx: UcpPreGuardContext<P>) => Promise<number | null> | number | null;
	/** `false` when the body carries a credential (payment instruments). */
	logRequestBody?: boolean;
	/**
	 * `"always"`: sign every reply whatever `UCP_SIGN_RESPONSES` says
	 * (`complete_checkout`). Otherwise mutating operations are signed unless
	 * `UCP_SIGN_RESPONSES=required`, and all of them with `=all`.
	 */
	signResponse?: "always";
	maxBodyBytes?: number;
	/** Fallback web experience for negotiation failures. */
	continueUrl?: (params: P) => string;
}

/** What the wrapper knows before the guard chain runs. */
interface UcpPreGuardContext<P> {
	request: Request;
	params: P;
	version: UcpVersion;
	negotiated: Negotiated;
	/** Parsed JSON body; `undefined` for bodiless requests. */
	body: unknown;
	bodyText: string;
	caller: CommerceCaller;
	principal: Principal;
}

export interface UcpOperationContext<P> extends UcpPreGuardContext<P> {
	/** `ucp.capabilities` for this response (root + its active extensions). */
	capabilities: CapabilityMap;
	guard: GuardContext;
}

export type UcpOperationHandler<P> = (ctx: UcpOperationContext<P>) => Promise<UcpReply>;

interface RouteContext<P> {
	params: Promise<P>;
}

/** Thrown by {@link readBodyCapped} when the body exceeds the cap. */
class BodyTooLargeError extends Error {}

/** Read the request body as UTF-8, refusing anything over `maxBytes` without buffering it. */
export async function readBodyCapped(request: Request, maxBytes: number): Promise<string> {
	const declared = Number(request.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLargeError();
	if (!request.body) return "";
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > maxBytes) {
			await reader.cancel().catch(() => undefined);
			throw new BodyTooLargeError();
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	// Keep a BOM: the text must re-encode to the exact bytes Content-Digest covers.
	return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes);
}

/**
 * Identity for unauthenticated calls in `UCP_CONFORMANCE_MODE` only, and only
 * for a loopback platform profile (the upstream suite's local platform). Never
 * reachable on a deployment without the flag.
 */
const CONFORMANCE_AGENT: AgentIdentity = {
	...SYNTHETIC_LEGACY_AGENT,
	id: CONFORMANCE_AGENT_ID,
	display_name: "UCP conformance suite (local, unauthenticated)",
	spending_limit: { per_session_cents: 200_000, per_day_cents: null, per_month_cents: null },
	rate_limit: { requests_per_minute: 600, sessions_per_day: 10_000 },
};

let conformanceWarned = false;

function conformanceIdentity(
	request: Request,
	bodyText: string,
	profileUrl: string,
): AgentAuthSuccess | null {
	if (!conformanceModeEnabled()) return null;
	if (request.headers.get("authorization") || request.headers.get("signature")) return null;
	const checked = validateProfileUrl(profileUrl);
	if (!checked.ok || checked.url.protocol !== "http:") return null;
	if (!conformanceWarned) {
		conformanceWarned = true;
		console.warn(
			"[ucp] UCP_CONFORMANCE_MODE is on: unauthenticated calls with a loopback platform profile are accepted. " +
				"Never enable this on a deployment reachable from the internet.",
		);
	}
	return { ok: true, agent: CONFORMANCE_AGENT, authMethod: "api-key", bodyText, isLegacy: false, profileUrl };
}

/** The verified request, re-wrapped so `verifyAgentRequest` reads the already-capped body. */
function withBody(request: Request, bodyText: string): Request {
	const hasBody = request.method !== "GET" && request.method !== "HEAD";
	return new Request(request.url, {
		method: request.method,
		headers: request.headers,
		...(hasBody && { body: bodyText }),
	});
}

function isJsonContentType(value: string | null): boolean {
	if (!value) return false;
	const type = value.split(";")[0]!.trim().toLowerCase();
	return type === "application/json" || (type.startsWith("application/") && type.endsWith("+json"));
}

/** Whether replies of `op` are signed (`UCP_SIGN_RESPONSES`: `mutating` default, `all`, `required`). */
export function signsResponses(op: Pick<UcpOperation<unknown>, "mutating" | "signResponse">): boolean {
	if (op.signResponse === "always") return true;
	const policy = process.env.UCP_SIGN_RESPONSES?.trim().toLowerCase();
	if (policy === "all") return true;
	if (policy === "required") return false;
	return op.mutating === true;
}

/** Serialize a reply; with `sign`, add `Content-Digest` and an RFC 9421 signature. */
export async function replyToResponse(reply: UcpReply, requestId?: string, sign = false): Promise<Response> {
	const headers = new Headers(reply.headers);
	headers.set("Cache-Control", "no-store");
	if (requestId) headers.set("Request-Id", requestId);
	const body = reply.body === undefined ? "" : JSON.stringify(reply.body);
	if (body) headers.set("Content-Type", "application/json");
	if (sign) {
		try {
			await signResponseHeaders(reply.status, body, headers);
		} catch (err) {
			// Never lose a reply (e.g. a completed order) over a signing failure.
			console.error(
				"[ucp] response signing failed; replying unsigned:",
				err instanceof Error ? err.message : err,
			);
		}
	}
	return new Response(body || null, { status: reply.status, headers });
}

/** An operation and its handler: one entry of the operation table (`operations.ts`). */
export interface UcpOperationDef<P> {
	op: UcpOperation<P>;
	handler: UcpOperationHandler<P>;
}

/** Wrap a UCP REST operation. Use as the export of a route file. */
export function withUcpOperation<P = Record<string, never>>(
	def: UcpOperationDef<P>,
): (request: Request, ctx?: RouteContext<P>) => Promise<Response> {
	return async (request, routeCtx) => {
		const rawRequestId = request.headers.get("request-id");
		const requestId = rawRequestId && REQUEST_ID_PATTERN.test(rawRequestId) ? rawRequestId : undefined;
		const reply = await handleRest(def, request, routeCtx);
		return replyToResponse(reply, requestId, isUcpEnabled() && signsResponses(def.op));
	};
}

async function handleRest<P>(
	def: UcpOperationDef<P>,
	request: Request,
	routeCtx: RouteContext<P> | undefined,
): Promise<UcpReply> {
	const { op } = def;
	if (!isUcpEnabled()) {
		return { status: 404, body: { code: "not_found", content: "UCP is not enabled on this store." } };
	}
	const params = routeCtx?.params ? await routeCtx.params : ({} as P);
	const continueUrl = op.continueUrl?.(params) ?? storefrontUrl();

	// 2. Body.
	let bodyText = "";
	if (request.method !== "GET" && request.method !== "HEAD") {
		const read = await readUcpBody(request, op.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
		if (!read.ok) return read.reply;
		bodyText = read.bodyText;
	}

	// 3. UCP-Agent.
	const agentHeader = parseUcpAgentHeader(request.headers.get("ucp-agent"));
	if (!agentHeader.ok) return transportError("invalid_profile_url", agentHeader.content, { continueUrl });

	// 4. Authentication.
	const authenticated = await authenticateUcpRequest(request, bodyText, agentHeader.profileUrl, continueUrl);
	if (!authenticated.ok) return authenticated.reply;

	const url = new URL(request.url);
	return dispatchUcpOperation(def, {
		request,
		params,
		bodyText,
		profileUrl: agentHeader.profileUrl,
		auth: authenticated.auth,
		continueUrl,
		idempotencyKey: request.headers.get("idempotency-key"),
		fingerprint: `${request.method} ${url.pathname}${url.search}\n${bodyText}`,
	});
}

/**
 * Step 2 for a transport that reads the HTTP body itself (REST, the MCP
 * binding): size cap (413), JSON content type (415), and a `Content-Digest`
 * that must match when present (400 `digest_mismatch`), signed or not.
 */
export async function readUcpBody(
	request: Request,
	maxBytes: number = DEFAULT_MAX_BODY_BYTES,
): Promise<{ ok: true; bodyText: string } | { ok: false; reply: UcpReply }> {
	let bodyText: string;
	try {
		bodyText = await readBodyCapped(request, maxBytes);
	} catch (err) {
		if (err instanceof BodyTooLargeError)
			return { ok: false, reply: transportError("request_too_large", "The request body is too large.") };
		return { ok: false, reply: transportError("invalid_request", "The request body could not be read.") };
	}
	if (bodyText.length > 0 && !isJsonContentType(request.headers.get("content-type"))) {
		return {
			ok: false,
			reply: transportError("unsupported_media_type", "Request bodies must be application/json."),
		};
	}
	const digest = request.headers.get("content-digest");
	if (digest !== null && !(await contentDigestMatches(digest, bodyText))) {
		return {
			ok: false,
			reply: transportError("digest_mismatch", "The Content-Digest header does not match the request body."),
		};
	}
	return { ok: true, bodyText };
}

/**
 * Step 4: `verifyAgentRequest` with the UCP context for `profileUrl` (RFC 9421
 * signature with keys from that profile and the profile-origin identity
 * binding / OAuth with the UCP resource as audience / API key). An
 * unauthenticated call becomes the conformance identity only in
 * `UCP_CONFORMANCE_MODE` with a loopback profile. `bodyText` is the HTTP body
 * the signature's `Content-Digest` covers.
 */
export async function authenticateUcpRequest(
	request: Request,
	bodyText: string,
	profileUrl: string,
	continueUrl: string,
): Promise<{ ok: true; auth: AgentAuthSuccess } | { ok: false; reply: UcpReply }> {
	const verified = await verifyAgentRequest(withBody(request, bodyText), {
		expectedResource: ucpRestResource(publicOrigin(request)),
		ucp: { profileUrl, resolveKeys: resolveSignerKeys },
	});
	if (verified.ok) return { ok: true, auth: { ...verified, profileUrl } };
	const unauthenticated =
		verified.status === 401 && (verified.code === undefined || verified.code === "signature_missing");
	const anonymous = unauthenticated ? conformanceIdentity(request, bodyText, profileUrl) : null;
	if (!anonymous) return { ok: false, reply: authFailureReply(verified, continueUrl, request) };
	return { ok: true, auth: anonymous };
}

/** One authenticated call of an operation, from whichever transport. */
interface UcpInvocation<P> {
	/** The HTTP request (origin, identity challenges). */
	request: Request;
	params: P;
	/** The operation's payload as text: the REST body, or the MCP tool's payload re-serialized. */
	bodyText: string;
	/** The payload already parsed (MCP); REST leaves it to be parsed after negotiation. */
	body?: unknown;
	profileUrl: string;
	auth: AgentAuthSuccess;
	continueUrl: string;
	idempotencyKey: string | null;
	/** What a replay must repeat exactly to be served the stored reply. */
	fingerprint: string;
}

/**
 * Steps 5–9 for an authenticated call: platform profile + negotiation, the
 * root capability, idempotency, the guard chain and the handler. Shared by
 * the REST routes and the MCP binding so both enforce the same rules.
 */
export async function dispatchUcpOperation<P>(
	def: UcpOperationDef<P>,
	inv: UcpInvocation<P>,
): Promise<UcpReply> {
	const { op, handler } = def;
	const { request, params, bodyText, auth, continueUrl } = inv;

	// 5. Platform profile + version.
	const profile = await resolvePlatformProfile(inv.profileUrl);
	if (!profile.ok) {
		if (profile.code === "busy") {
			return transportError("service_unavailable", "Platform profile discovery is busy; retry shortly.", {
				retryAfterS: 60,
			});
		}
		return transportError(profile.code, profileFailureContent(profile.code), { continueUrl });
	}
	const negotiation = negotiate(profile.profile);
	if (!negotiation.ok) return transportError("version_unsupported", negotiation.content, { continueUrl });
	const negotiated = negotiation.negotiated;
	const version = negotiated.version;

	// 6. Capability.
	if (!isActive(negotiated, op.root)) {
		return businessErrorReply(
			version,
			[
				errorMessage("capabilities_incompatible", `This operation needs ${op.root} at version ${version}.`, {
					severity: "unrecoverable",
				}),
			],
			continueUrl,
		);
	}

	// Parse the body only after negotiation, so the error encodes the right version.
	let body: unknown = inv.body;
	if (body === undefined && bodyText.length > 0) {
		try {
			body = JSON.parse(bodyText);
		} catch {
			return transportError("invalid_request", "The request body is not valid JSON.");
		}
	}

	const caller: CommerceCaller = {
		agent: auth.agent,
		...(auth.userContext && { userContext: auth.userContext }),
	};
	const principal = toPrincipal(auth, "ucp", { protocolVersion: version });
	const pre: UcpPreGuardContext<P> = {
		request,
		params,
		version,
		negotiated,
		body,
		bodyText,
		caller,
		principal,
	};

	const guarded = async (): Promise<{ reply: UcpReply; fromHandler: boolean }> => {
		const resourceId = op.resourceId?.(params);
		const sessionId = op.sessionId?.(params) ?? resourceId;
		const outcome = await runGuarded(
			principal,
			{
				action: op.action,
				scope: op.scope,
				...(resourceId && { resourceId }),
				...(sessionId && { sessionId }),
				...(op.computeAmountCents && { amountCents: () => op.computeAmountCents!(pre) }),
				requestBody: bodyText,
				...(op.logRequestBody === false && { logRequestBody: false }),
				statusCode: (r: UcpReply) => r.status,
			},
			(guard) => handler({ ...pre, capabilities: responseCapabilities(negotiated, op.root), guard }),
		);
		if (outcome.kind === "ok") return { reply: outcome.value, fromHandler: true };
		if (outcome.kind === "forbidden") {
			const reply =
				op.identityScopes && op.identityScopes.length > 0 && caller.userContext
					? insufficientScopeReply(request, version, op.identityScopes)
					: transportError("insufficient_scope", outcome.reason);
			return { reply, fromHandler: false };
		}
		return {
			reply: transportError("rate_limited", outcome.reason, {
				...(outcome.retryAfterSeconds !== undefined && { retryAfterS: outcome.retryAfterSeconds }),
			}),
			fromHandler: false,
		};
	};

	// 7. Idempotency.
	const key = inv.idempotencyKey;
	if (!op.mutating || (key === null && !op.idempotencyRequired)) return (await guarded()).reply;
	if (key === null)
		return transportError("idempotency_key_required", `${op.operation} requires an Idempotency-Key.`);
	if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
		return transportError("invalid_request", "Idempotency-Key must be 1–255 visible ASCII characters.");
	}

	let ran: { reply: UcpReply; fromHandler: boolean } | null = null;
	const attempt = await withIdempotencyKey<UcpReply>(
		{
			namespace: `ucp.${op.operation}:${auth.agent.id}:${auth.userContext?.userId ?? "-"}`,
			key,
			fingerprint: inv.fingerprint,
			resultTtlS: IDEMPOTENCY_TTL_S,
			shouldStore: (reply) =>
				ran !== null &&
				ran.fromHandler &&
				reply.replayable !== false &&
				reply.status < 500 &&
				reply.status !== 429 &&
				reply.status !== 409,
		},
		async () => {
			ran = await guarded();
			return ran.reply;
		},
	);
	switch (attempt.kind) {
		case "fresh":
		case "replayed":
			return attempt.value;
		case "conflict":
			return transportError(
				"idempotency_conflict",
				"This Idempotency-Key was already used with a different request.",
			);
		case "in_flight":
			return transportError(
				"request_in_progress",
				"A request with this Idempotency-Key is still being processed.",
				{
					retryAfterS: 2,
				},
			);
		case "unavailable":
			return transportError(
				"service_unavailable",
				"The request cannot be processed safely right now; retry shortly.",
				{
					retryAfterS: 5,
				},
			);
	}
}

function authFailureReply(failure: AgentAuthFailure, continueUrl: string, request: Request): UcpReply {
	// Authentication runs before the platform profile is read, so the version
	// of an `identity_required` body is the current release.
	if (failure.code === "invalid_token") {
		return identityRequiredReply(request, currentUcpVersion(), { invalidToken: failure.reason });
	}
	if (failure.status === 401) {
		const bearer = request.headers.get("authorization")?.startsWith("Bearer ") ?? false;
		const headers = {
			"WWW-Authenticate": bearerChallenge(
				request,
				bearer ? { error: "invalid_token", errorDescription: failure.reason } : {},
			),
		};
		return failure.code === undefined
			? transportError("unauthorized", failure.reason, { headers })
			: transportError(failure.code, failure.reason, { headers });
	}
	switch (failure.code) {
		case undefined:
			return transportError("forbidden", failure.reason);
		case "service_unavailable":
			return transportError("service_unavailable", failure.reason, { retryAfterS: 60 });
		case "invalid_profile_url":
		case "profile_unreachable":
		case "profile_malformed":
			return transportError(failure.code, failure.reason, { continueUrl });
		default:
			return transportError(failure.code, failure.reason);
	}
}

function profileFailureContent(
	code: "invalid_profile_url" | "profile_unreachable" | "profile_malformed",
): string {
	switch (code) {
		case "invalid_profile_url":
			return "The platform profile URL is not an https URL this store can fetch.";
		case "profile_unreachable":
			return "Unable to fetch the platform profile.";
		case "profile_malformed":
			return "The platform profile is not a valid UCP profile.";
	}
}

/** The storefront home page, the fallback `continue_url`. */
export function storefrontUrl(): string {
	return (process.env.NEXT_PUBLIC_STOREFRONT_URL || "http://localhost:3000").replace(/\/+$/, "") + "/";
}
