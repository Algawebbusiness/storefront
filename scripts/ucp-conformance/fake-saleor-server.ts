/**
 * A stand-in Saleor GraphQL endpoint for the UCP conformance run.
 *
 * The conformance suite creates checkouts, applies codes and places orders.
 * Doing that against a shared Saleor would leave real orders behind, so the
 * storefront is built and started against this server instead:
 *
 *  - the checkout, order and catalog operations the commerce core sends
 *    (`Protocol*`) are answered in memory by the same fakes the unit tests use
 *    (`__tests__/lib/channels/ucp/fake-saleor.ts`, `fake-catalog.ts`);
 *  - any other read-only query (the pages `next build` prerenders) is
 *    forwarded to `SALEOR_UPSTREAM_URL` when it is set;
 *  - every other mutation or subscription is refused, so nothing the run does
 *    can write to a real Saleor.
 *
 * Run with Node's type stripping (Node >= 23.6):
 *   node scripts/ucp-conformance/fake-saleor-server.ts
 *
 * Env: FAKE_SALEOR_PORT (default 8300), SALEOR_UPSTREAM_URL (optional).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { createFakeCatalog } from "../../__tests__/lib/channels/ucp/fake-catalog.ts";
import { createFakeSaleor } from "../../__tests__/lib/channels/ucp/fake-saleor.ts";

const PORT = Number(process.env.FAKE_SALEOR_PORT ?? 8300);
const UPSTREAM = process.env.SALEOR_UPSTREAM_URL?.trim() || null;
const MAX_BODY_BYTES = 1_000_000;

const CHECKOUT_OPS = new Set([
	"ProtocolCheckoutById",
	"ProtocolCheckoutCreate",
	"ProtocolUpdateMetadata",
	"ProtocolCheckoutEmailUpdate",
	"ProtocolCheckoutShippingAddressUpdate",
	"ProtocolCheckoutBillingAddressUpdate",
	"ProtocolCheckoutDeliveryMethodUpdate",
	"ProtocolCheckoutLinesAdd",
	"ProtocolCheckoutLinesUpdate",
	"ProtocolCheckoutLinesDelete",
	"ProtocolCheckoutAddPromoCode",
	"ProtocolCheckoutRemovePromoCode",
	"ProtocolCheckoutComplete",
	"ProtocolOrderById",
]);

const CATALOG_OPS = new Set([
	"ProtocolCatalogSearch",
	"ProtocolCatalogLookup",
	"ProtocolCatalogCategoryIds",
	"ProtocolCatalogCurrency",
]);

const saleor = createFakeSaleor();
const catalog = createFakeCatalog();

type GraphQLBody = { query?: unknown; variables?: unknown; operationName?: unknown };
type GraphQLReply = { data?: unknown; errors?: Array<{ message: string }> };

const fail = (message: string): GraphQLReply => ({ data: null, errors: [{ message }] });

/** True when the document defines anything but queries (or is not a document at all). */
function writes(document: string): boolean {
	const withoutStrings = document.replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|#[^\n]*/g, " ");
	return /(^|[\s}])(mutation|subscription)\b/.test(withoutStrings);
}

async function forward(body: GraphQLBody, headers: IncomingMessage["headers"]): Promise<GraphQLReply> {
	if (!UPSTREAM) return fail("fake Saleor: no SALEOR_UPSTREAM_URL for queries it does not answer");
	const response = await fetch(UPSTREAM, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(typeof headers.authorization === "string" ? { authorization: headers.authorization } : {}),
		},
		body: JSON.stringify(body),
	});
	return (await response.json()) as GraphQLReply;
}

async function answer(body: GraphQLBody, headers: IncomingMessage["headers"]): Promise<GraphQLReply> {
	if (typeof body.query !== "string") return fail("fake Saleor: missing query");
	const document = body.query;
	const variables = (body.variables ?? {}) as Record<string, unknown>;
	const op = /(?:query|mutation|subscription)\s+(\w+)/.exec(document)?.[1] ?? "(anonymous)";

	if (CHECKOUT_OPS.has(op)) {
		try {
			const result = await saleor.query(document, variables);
			log(op, "fake");
			return { data: result.data };
		} catch (error) {
			// The fake assumes the checkout exists; real Saleor answers a missing
			// node with a GraphQL error, which is what the core expects.
			log(op, "fake-error");
			return fail(error instanceof Error ? error.message : String(error));
		}
	}
	if (CATALOG_OPS.has(op)) {
		const result = await catalog.query(document, variables);
		log(op, "fake");
		return result.ok ? { data: result.data } : fail(result.error);
	}
	if (writes(document)) {
		log(op, "refused");
		return fail(`fake Saleor: refusing ${op}; the conformance run never writes to a real Saleor`);
	}
	log(op, UPSTREAM ? "upstream" : "unanswered");
	return forward(body, headers);
}

function log(op: string, route: string): void {
	process.stdout.write(`${new Date().toISOString()} ${route.padEnd(10)} ${op}\n`);
}

async function readBody(request: IncomingMessage): Promise<string> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		size += (chunk as Buffer).length;
		if (size > MAX_BODY_BYTES) throw new Error("body too large");
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function send(response: ServerResponse, status: number, payload: unknown): void {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify(payload));
}

const server = createServer(async (request, response) => {
	if (request.method === "GET" && request.url === "/healthz") return send(response, 200, { ok: true });
	if (request.method !== "POST") return send(response, 405, fail("POST a GraphQL document"));
	try {
		const parsed = JSON.parse(await readBody(request)) as GraphQLBody | GraphQLBody[];
		if (Array.isArray(parsed))
			return send(response, 400, fail("fake Saleor: batched requests are not supported"));
		send(response, 200, await answer(parsed, request.headers));
	} catch (error) {
		send(response, 400, fail(error instanceof Error ? error.message : String(error)));
	}
});

server.listen(PORT, "127.0.0.1", () => {
	process.stdout.write(
		`fake Saleor on http://127.0.0.1:${PORT}/graphql/ (upstream for other queries: ${UPSTREAM ?? "none"})\n`,
	);
});
