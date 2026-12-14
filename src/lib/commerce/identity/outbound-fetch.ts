/**
 * SSRF-safe outbound HTTP for agent-supplied URLs (code review SEC-02/SEC-05).
 *
 * Every server-side request to a URL an agent controls — the return
 * `webhook_url` and the `UCP-Agent: profile="…"` URL — goes through
 * `safeFetch`, which:
 *
 *  1. statically validates the URL (`validateOutboundUrl`: https only, no
 *     credentials, no internal hostnames, no private/reserved IP literal in any
 *     IPv4 or IPv6 spelling);
 *  2. resolves the hostname itself and refuses the connection if ANY resolved
 *     address is private/reserved. The check runs inside the socket's `lookup`
 *     hook, so the address that is checked is the address that is connected to
 *     (no resolve-then-connect race, no DNS rebinding);
 *  3. never follows redirects (a 3xx is returned to the caller as a non-2xx
 *     response), uses a fresh agent per request (no pooled socket created by
 *     other code), and enforces a timeout and a response-size cap.
 *
 * The operator allowlist (`UCP_WEBHOOK_ALLOWED_HOSTS`) only narrows the
 * permitted hosts; it never switches the checks above off.
 *
 * Runtime: needs `node:https` + `node:dns` (Next.js Node runtime). Where they
 * are unavailable (Cloudflare Workers) it falls back to
 * `fetch(…, { redirect: "manual" })` after the static check, reading the body
 * with the same size cap — a Worker's `fetch` egresses from Cloudflare's edge,
 * not from the origin's network, so it cannot reach the origin's private
 * ranges or a cloud metadata service anyway.
 */

import type { LookupAddress } from "node:dns";
import type { IncomingHttpHeaders } from "node:http";
import {
	isBlockedIpAddress,
	validateOutboundUrl,
	type OutboundUrlOptions,
} from "@/lib/commerce/identity/url-guard";

export class OutboundUrlBlockedError extends Error {
	readonly code = "outbound_url_blocked";
	constructor(message: string) {
		super(message);
		this.name = "OutboundUrlBlockedError";
	}
}

export interface SafeFetchOptions extends OutboundUrlOptions {
	method?: "GET" | "POST";
	headers?: Record<string, string>;
	body?: string;
	/** Default 10 s. */
	timeoutMs?: number;
	/** Response bodies larger than this are rejected. Default 1 MiB. */
	maxResponseBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

type LookupCallback = (
	err: NodeJS.ErrnoException | null,
	address: string | LookupAddress[],
	family?: number,
) => void;
type LookupFn = (hostname: string, options: unknown, callback: LookupCallback) => void;

interface NodeModules {
	https: typeof import("node:https");
	dns: typeof import("node:dns");
}

async function loadNodeModules(): Promise<NodeModules | null> {
	if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") return null;
	try {
		const [https, dns] = await Promise.all([import("node:https"), import("node:dns")]);
		const httpsMod = ("default" in https ? https.default : https) as typeof import("node:https");
		const dnsMod = ("default" in dns ? dns.default : dns) as typeof import("node:dns");
		if (typeof httpsMod.request !== "function" || typeof dnsMod.lookup !== "function") return null;
		return { https: httpsMod, dns: dnsMod };
	} catch {
		return null;
	}
}

/**
 * Build a `lookup` for `net`/`tls` sockets that resolves ALL addresses and
 * refuses the connection when any of them is private/reserved.
 */
export function guardedLookup(dns: Pick<typeof import("node:dns"), "lookup">): LookupFn {
	return (hostname, options, callback) => {
		const opts = typeof options === "object" && options !== null ? (options as Record<string, unknown>) : {};
		dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
			if (err) return callback(err, []);
			const list = (Array.isArray(addresses) ? addresses : []) as LookupAddress[];
			if (list.length === 0) return callback(new OutboundUrlBlockedError(`${hostname} did not resolve`), []);
			const blocked = list.find((a) => isBlockedIpAddress(a.address));
			if (blocked) {
				return callback(
					new OutboundUrlBlockedError(`${hostname} resolves to a private/reserved address (blocked)`),
					[],
				);
			}
			if (opts.all === true) return callback(null, list);
			const first = list[0]!;
			return callback(null, first.address, first.family);
		});
	};
}

/**
 * Fetch an agent-supplied URL safely. Resolves with a standard `Response`
 * (3xx responses are returned, never followed); rejects with
 * `OutboundUrlBlockedError` when the URL or any resolved address is internal.
 */
export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<Response> {
	const guard = validateOutboundUrl(rawUrl, options.allowlist ? { allowlist: options.allowlist } : {});
	if (!guard.ok) throw new OutboundUrlBlockedError(`outbound URL blocked: ${guard.reason}`);

	const method = options.method ?? "GET";
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

	const node = await loadNodeModules();
	if (!node) return fallbackFetch(guard.url, method, options, timeoutMs, maxBytes);

	const lookup = guardedLookup(node.dns);

	return new Promise<Response>((resolve, reject) => {
		const req = node.https.request(
			guard.url,
			{
				method,
				headers: {
					...(options.headers ?? {}),
					...(options.body !== undefined
						? { "Content-Length": String(Buffer.byteLength(options.body)) }
						: {}),
				},
				agent: false,
				lookup: lookup as unknown as typeof import("node:dns").lookup,
				signal: AbortSignal.timeout(timeoutMs),
			},
			(res) => {
				const chunks: Buffer[] = [];
				let size = 0;
				res.on("data", (chunk: Buffer) => {
					size += chunk.length;
					if (size > maxBytes) {
						res.destroy(new Error(`response exceeds ${maxBytes} bytes`));
						return;
					}
					chunks.push(chunk);
				});
				res.on("error", reject);
				res.on("end", () => {
					const status = res.statusCode ?? 502;
					resolve(toResponse(status, res.headers, Buffer.concat(chunks)));
				});
			},
		);
		req.on("error", reject);
		if (options.body !== undefined) req.write(options.body);
		req.end();
	});
}

function toResponse(status: number, headers: IncomingHttpHeaders, body: Buffer): Response {
	const h = new Headers();
	for (const [k, v] of Object.entries(headers)) {
		if (v === undefined) continue;
		for (const value of Array.isArray(v) ? v : [v]) h.append(k, value);
	}
	const nullBody = status === 204 || status === 205 || status === 304;
	const safeStatus = status >= 200 && status <= 599 ? status : 502;
	return new Response(nullBody ? null : new Uint8Array(body), { status: safeStatus, headers: h });
}

async function fallbackFetch(
	url: URL,
	method: "GET" | "POST",
	options: SafeFetchOptions,
	timeoutMs: number,
	maxBytes: number,
): Promise<Response> {
	const res = await fetch(url, {
		method,
		...(options.headers ? { headers: options.headers } : {}),
		...(options.body !== undefined ? { body: options.body } : {}),
		redirect: "manual",
		signal: AbortSignal.timeout(timeoutMs),
	});
	const buf = await readCapped(res, maxBytes);
	const nullBody = res.status === 204 || res.status === 205 || res.status === 304 || res.status === 0;
	return new Response(nullBody ? null : buf, {
		status: res.status >= 200 && res.status <= 599 ? res.status : 502,
		headers: res.headers,
	});
}

/** Read a response body, aborting as soon as it grows past `maxBytes`. */
async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
	const declared = Number(res.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > maxBytes) {
		await res.body?.cancel();
		throw new Error(`response exceeds ${maxBytes} bytes`);
	}
	if (!res.body) return new Uint8Array(new ArrayBuffer(0));
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > maxBytes) {
			await reader.cancel();
			throw new Error(`response exceeds ${maxBytes} bytes`);
		}
		chunks.push(value);
	}
	const out = new Uint8Array(new ArrayBuffer(size));
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}
