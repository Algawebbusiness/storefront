/**
 * UCP MCP binding (`services/shopping/mcp.openrpc.json`, both releases):
 * the 13 spec tools at `/api/ucp/mcp`.
 *
 * `tools/call` for a UCP tool does not go through the MCP SDK. The route hands
 * it to {@link callUcpTool}, which runs the same pipeline as a REST call:
 * `authenticateUcpRequest` over the HTTP request (RFC 9421 signature with
 * `Content-Digest` over the JSON-RPC body, OAuth, API key, or the
 * conformance identity), then `dispatchUcpOperation` with the operation from
 * `operations.ts` (negotiation, root capability, idempotency, `runGuarded`,
 * handler). That is what lets protocol errors carry their HTTP status next to
 * the JSON-RPC error (overview, "Error Handling": "servers MUST return the
 * corresponding HTTP status code … alongside the JSON-RPC error") and replies
 * be signed like REST replies.
 *
 * Everything else (`initialize`, `server/discover`, `tools/list`, `ping`, …)
 * is the SDK's, for both MCP eras, from {@link createUcpMcpServer}.
 *
 * Mapping (checkout/mcp.md, overview "Error Handling"):
 *   - `arguments.meta["ucp-agent"].profile` is the platform profile; a
 *     `UCP-Agent` header, when sent (signed requests), must name the same one.
 *   - `arguments.meta["idempotency-key"]` (or the `Idempotency-Key` header,
 *     which must then agree) is the idempotency key.
 *   - `id` identifies the resource; `checkout` / `cart` / `catalog` is the
 *     payload the REST body would carry.
 *   - A reply below 300 is a JSON-RPC `result` with the UCP body as
 *     `structuredContent` and as JSON text (business outcomes, including
 *     `error_response`); anything else a JSON-RPC `error` whose `code` is
 *     -32001 (negotiation), -32600 (digest), -32602 (invalid params),
 *     -32603 (internal) or -32000, with the UCP body as `data`.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { brandConfig } from "@/config/brand";
import packageJson from "../../../../package.json";
import {
	mcpErrorCode,
	TRANSPORT_ERROR_STATUS,
	transportError,
	type TransportErrorCode,
	type UcpReply,
} from "./errors";
import { parseUcpAgentHeader } from "./negotiate";
import {
	CANCEL_CART,
	CANCEL_CHECKOUT,
	COMPLETE_CHECKOUT,
	CREATE_CART,
	CREATE_CHECKOUT,
	GET_CART,
	GET_CHECKOUT,
	GET_ORDER,
	GET_PRODUCT,
	LOOKUP_CATALOG,
	SEARCH_CATALOG,
	UPDATE_CART,
	UPDATE_CHECKOUT,
	type NoParams,
	type ResourceParams,
} from "./operations";
import {
	authenticateUcpRequest,
	dispatchUcpOperation,
	replyToResponse,
	signsResponses,
	storefrontUrl,
	type UcpOperationDef,
} from "./route";

type Payload = "checkout" | "cart" | "catalog";

interface ToolBase {
	name: string;
	description: string;
	payload: Payload | null;
}

/** A tool on an existing resource (`id` argument) or one without (create, catalog). */
type UcpMcpTool =
	| (ToolBase & { takesId: true; def: UcpOperationDef<ResourceParams> })
	| (ToolBase & { takesId: false; def: UcpOperationDef<NoParams> });

/** The 13 tools of `mcp.openrpc.json`, in its order. */
export const UCP_MCP_TOOLS: readonly UcpMcpTool[] = [
	{
		name: "create_checkout",
		description: "Create a checkout session.",
		takesId: false,
		payload: "checkout",
		def: CREATE_CHECKOUT,
	},
	{
		name: "get_checkout",
		description: "Get a checkout session.",
		takesId: true,
		payload: null,
		def: GET_CHECKOUT,
	},
	{
		name: "update_checkout",
		description: "Update a checkout session (full replacement).",
		takesId: true,
		payload: "checkout",
		def: UPDATE_CHECKOUT,
	},
	{
		name: "complete_checkout",
		description: "Place the order. Requires meta.idempotency-key.",
		takesId: true,
		payload: "checkout",
		def: COMPLETE_CHECKOUT,
	},
	{
		name: "cancel_checkout",
		description: "Cancel a checkout session. Requires meta.idempotency-key.",
		takesId: true,
		payload: null,
		def: CANCEL_CHECKOUT,
	},
	{ name: "create_cart", description: "Create a cart.", takesId: false, payload: "cart", def: CREATE_CART },
	{ name: "get_cart", description: "Get a cart.", takesId: true, payload: null, def: GET_CART },
	{
		name: "update_cart",
		description: "Update a cart (full replacement).",
		takesId: true,
		payload: "cart",
		def: UPDATE_CART,
	},
	{
		name: "cancel_cart",
		description: "Cancel a cart. Requires meta.idempotency-key.",
		takesId: true,
		payload: null,
		def: CANCEL_CART,
	},
	{
		name: "search_catalog",
		description: "Search the product catalog.",
		takesId: false,
		payload: "catalog",
		def: SEARCH_CATALOG,
	},
	{
		name: "lookup_catalog",
		description: "Look up products or variants by identifier.",
		takesId: false,
		payload: "catalog",
		def: LOOKUP_CATALOG,
	},
	{ name: "get_order", description: "Get an order.", takesId: true, payload: null, def: GET_ORDER },
	{
		name: "get_product",
		description: "Get one product with its variants.",
		takesId: false,
		payload: "catalog",
		def: GET_PRODUCT,
	},
];

const TOOLS_BY_NAME = new Map(UCP_MCP_TOOLS.map((t) => [t.name, t]));

/** Whether `name` is one of the binding's tools (the route intercepts their calls). */
export function isUcpMcpTool(name: unknown): boolean {
	return typeof name === "string" && TOOLS_BY_NAME.has(name);
}

const MAX_ID_LENGTH = 256;

// ── tools/list (SDK) ────────────────────────────────────────────────────────

const metaSchema = (idempotencyRequired: boolean) =>
	z.looseObject({
		"ucp-agent": z.object({
			profile: z.string().describe("URL of the platform's UCP profile (maps to the UCP-Agent header)."),
		}),
		"idempotency-key": idempotencyRequired
			? z.string().describe("Unique key for retry safety (maps to the Idempotency-Key header).")
			: z.string().optional().describe("Unique key for retry safety (maps to the Idempotency-Key header)."),
	});

function inputSchema(tool: UcpMcpTool) {
	return z.object({
		meta: metaSchema(tool.def.op.idempotencyRequired === true),
		...(tool.takesId && { id: z.string().describe("Identifier of the resource.") }),
		...(tool.payload && {
			[tool.payload]: z.record(z.string(), z.unknown()).describe(`The UCP ${tool.payload} payload.`),
		}),
	});
}

/**
 * The SDK server behind `/api/ucp/mcp`: lifecycle and `tools/list` for both
 * MCP eras. Its tool handlers never run for a well-formed call (the route
 * serves those); for anything that still reaches them they refuse.
 */
export function createUcpMcpServer(): McpServer {
	const server = new McpServer(
		{ name: `${packageJson.name}-ucp`, title: `${brandConfig.siteName} (UCP)`, version: packageJson.version },
		{ capabilities: { tools: { listChanged: false } } },
	);
	for (const tool of UCP_MCP_TOOLS) {
		server.registerTool(
			tool.name,
			{ description: tool.description, inputSchema: inputSchema(tool) },
			async () => ({
				isError: true,
				content: [{ type: "text" as const, text: "This call could not be routed; send it as tools/call." }],
			}),
		);
	}
	return server;
}

// ── tools/call (UCP pipeline) ───────────────────────────────────────────────

export interface JsonRpcToolCall {
	id: string | number | null;
	params: { name: string; arguments?: unknown };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The binding's checks and the operation itself, as a UCP reply. */
async function toolReply(request: Request, httpBodyText: string, call: JsonRpcToolCall): Promise<UcpReply> {
	const tool = TOOLS_BY_NAME.get(call.params.name)!;
	const continueUrl = storefrontUrl();
	const args = call.params.arguments ?? {};
	if (!isRecord(args)) return transportError("invalid_request", "Tool arguments must be an object.");

	// meta["ucp-agent"].profile, and the UCP-Agent header when sent.
	const meta = isRecord(args.meta) ? args.meta : undefined;
	const agent = meta && isRecord(meta["ucp-agent"]) ? meta["ucp-agent"] : undefined;
	const profileUrl = agent?.profile;
	if (typeof profileUrl !== "string" || profileUrl.length === 0) {
		return transportError("invalid_profile_url", 'meta["ucp-agent"].profile is required.', { continueUrl });
	}
	const header = request.headers.get("ucp-agent");
	if (header !== null) {
		const parsed = parseUcpAgentHeader(header);
		if (!parsed.ok) return transportError("invalid_profile_url", parsed.content, { continueUrl });
		if (parsed.profileUrl !== profileUrl) {
			return transportError(
				"invalid_profile_url",
				'The UCP-Agent header and meta["ucp-agent"].profile name different profiles.',
				{ continueUrl },
			);
		}
	}

	// Idempotency key: meta, or the header; both must agree when both are sent.
	const metaKey = meta?.["idempotency-key"];
	if (metaKey !== undefined && typeof metaKey !== "string") {
		return transportError("invalid_request", 'meta["idempotency-key"] must be a string.');
	}
	const headerKey = request.headers.get("idempotency-key");
	if (metaKey !== undefined && headerKey !== null && metaKey !== headerKey) {
		return transportError(
			"invalid_request",
			'The Idempotency-Key header and meta["idempotency-key"] differ.',
		);
	}
	const idempotencyKey = metaKey ?? headerKey;

	// id + payload.
	let id: string | undefined;
	if (tool.takesId) {
		if (typeof args.id !== "string" || args.id.length === 0 || args.id.length > MAX_ID_LENGTH) {
			return transportError("invalid_request", `${tool.name} requires a string id.`);
		}
		id = args.id;
	}
	let payload: Record<string, unknown> | undefined;
	if (tool.payload) {
		const value = args[tool.payload];
		if (!isRecord(value)) {
			return transportError("invalid_request", `${tool.name} requires a ${tool.payload} object.`);
		}
		// checkout/mcp.md: the payload carries no id; the top-level id names the resource.
		if (id !== undefined && value.id !== undefined && value.id !== id) {
			return transportError("invalid_request", `${tool.payload}.id must not differ from id.`);
		}
		payload = value;
	}
	const bodyText = payload ? JSON.stringify(payload) : "";

	const authenticated = await authenticateUcpRequest(request, httpBodyText, profileUrl, continueUrl);
	if (!authenticated.ok) return authenticated.reply;

	const common = {
		request,
		bodyText,
		...(payload && { body: payload }),
		profileUrl,
		auth: authenticated.auth,
		continueUrl,
		idempotencyKey,
		fingerprint: `mcp ${tool.name} ${id ?? ""}\n${bodyText}`,
	};
	return tool.takesId
		? dispatchUcpOperation(tool.def, { ...common, params: { id: id! } })
		: dispatchUcpOperation(tool.def, { ...common, params: {} });
}

/** A UCP reply as the JSON-RPC response to `call`, with the HTTP status the overview requires. */
export function toJsonRpcReply(callId: JsonRpcToolCall["id"], reply: UcpReply): UcpReply {
	const passHeaders: Record<string, string> = {};
	for (const [name, value] of Object.entries(reply.headers ?? {})) {
		const lower = name.toLowerCase();
		if (lower === "www-authenticate" || lower === "retry-after") passHeaders[name] = value;
	}
	if (reply.status < 300) {
		const body = reply.body ?? {};
		return {
			status: 200,
			body: {
				jsonrpc: "2.0",
				id: callId,
				result: { structuredContent: body, content: [{ type: "text", text: JSON.stringify(body) }] },
			},
			...(Object.keys(passHeaders).length > 0 && { headers: passHeaders }),
		};
	}
	const body = (isRecord(reply.body) ? reply.body : {}) as {
		code?: unknown;
		content?: unknown;
		messages?: Array<{ content?: unknown }>;
	};
	const code =
		typeof body.code === "string" && body.code in TRANSPORT_ERROR_STATUS
			? mcpErrorCode(body.code as TransportErrorCode)
			: reply.status >= 500
				? -32603
				: -32000;
	const message =
		typeof body.content === "string"
			? body.content
			: typeof body.messages?.[0]?.content === "string"
				? body.messages[0].content
				: "Request failed";
	const retryAfter = Number(
		Object.entries(passHeaders).find(([name]) => name.toLowerCase() === "retry-after")?.[1],
	);
	return {
		status: reply.status,
		body: {
			jsonrpc: "2.0",
			id: callId,
			error: {
				code,
				message,
				data: { ...body, ...(Number.isFinite(retryAfter) && { retry_after: retryAfter }) },
			},
		},
		...(Object.keys(passHeaders).length > 0 && { headers: passHeaders }),
	};
}

/**
 * Serve one `tools/call` of a UCP tool. `httpBodyText` is the exact JSON-RPC
 * body (what `Content-Digest` and a signature cover). Replies are signed as
 * the operation's REST replies are (always for `complete_checkout`).
 */
export async function callUcpTool(
	request: Request,
	httpBodyText: string,
	call: JsonRpcToolCall,
	requestId?: string,
): Promise<Response> {
	const tool = TOOLS_BY_NAME.get(call.params.name)!;
	const reply = toJsonRpcReply(call.id, await toolReply(request, httpBodyText, call));
	return replyToResponse(reply, requestId, signsResponses(tool.def.op));
}
