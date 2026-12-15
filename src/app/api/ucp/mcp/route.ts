import {
	classifyInboundRequest,
	createMcpHandler,
	SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/server";
import { recordMcpRequest } from "@/lib/channels/mcp/apps/telemetry";
import { jsonRpcError, rebuildRequest, serveMcp } from "@/lib/channels/mcp/http";
import {
	callUcpTool,
	createUcpMcpServer,
	isUcpMcpTool,
	toJsonRpcReply,
	type JsonRpcToolCall,
} from "@/lib/channels/ucp/mcp";
import { readUcpBody, replyToResponse } from "@/lib/channels/ucp/route";
import { UCP_MCP_PATH } from "@/lib/oauth/discovery";
import { isUcpEnabled } from "@/lib/site/features";

/**
 * UCP MCP binding (`mcp.openrpc.json`): the 13 UCP shopping tools over MCP,
 * both UCP releases and both MCP eras (2026-07-28 and 2025-11-25, stateless).
 *
 * The body is read once with the REST limits (size cap, JSON content type,
 * `Content-Digest`). A `tools/call` of a UCP tool is served by `callUcpTool`
 * (authentication from the HTTP request and the tool's `meta`, then the same
 * operation pipeline as `/api/ucp/rest`); every other message goes to the
 * SDK. Authentication is per tool call, not per connection: lifecycle and
 * `tools/list` describe the public spec tools and need no credentials.
 *
 * OAuth tokens are accepted with the UCP resource as audience
 * (`<origin>/api/ucp/rest`, the identity linking resource for both
 * transports); 401s point at its RFC 9728 metadata.
 */

const handler = createMcpHandler(() => createUcpMcpServer(), {
	onerror: (error) => console.error("[UCP MCP] Request handling error:", error.message),
});

const REQUEST_ID_PATTERN = /^[\x21-\x7e]{1,128}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The per-request-envelope MCP revisions this endpoint serves (the SDK's modern era). */
const MODERN_REVISIONS: ReadonlySet<string> = new Set(["2026-07-28"]);
const LEGACY_REVISIONS: ReadonlySet<string> = new Set(SUPPORTED_PROTOCOL_VERSIONS);

/**
 * The MCP era of a UCP `tools/call` this route may serve itself, or null
 * when the SDK must answer it. The SDK runs the transport checks (SEP-2243
 * standard headers, envelope, protocol version) for every message it
 * dispatches; a call served here skips the SDK, so it is served only when
 * those checks would pass: a well-formed modern envelope with a supported
 * revision and `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers
 * that match the body, or a legacy request whose version header (if any) is
 * supported. Anything else goes to the SDK, which rejects it as it would on
 * `/mcp`.
 */
function directEra(
	request: Request,
	message: Record<string, unknown>,
	toolName: string,
): "modern" | "legacy" | null {
	const protocolVersionHeader = request.headers.get("mcp-protocol-version")?.trim();
	const mcpMethodHeader = request.headers.get("mcp-method")?.trim();
	const mcpNameHeader = request.headers.get("mcp-name")?.trim();
	const outcome = classifyInboundRequest({
		httpMethod: "POST",
		...(protocolVersionHeader !== undefined && { protocolVersionHeader }),
		...(mcpMethodHeader !== undefined && { mcpMethodHeader }),
		...(mcpNameHeader !== undefined && { mcpNameHeader }),
		body: message,
	});
	if (outcome.kind === "modern") {
		const revision = outcome.messageKind === "request" ? outcome.classification.revision : undefined;
		const served =
			revision !== undefined &&
			MODERN_REVISIONS.has(revision) &&
			protocolVersionHeader === revision &&
			mcpMethodHeader === "tools/call" &&
			mcpNameHeader === toolName;
		return served ? "modern" : null;
	}
	if (outcome.kind === "legacy") {
		return protocolVersionHeader === undefined || LEGACY_REVISIONS.has(protocolVersionHeader)
			? "legacy"
			: null;
	}
	return null;
}

async function handle(request: Request): Promise<Response> {
	const startedAt = Date.now();
	if (!isUcpEnabled()) {
		return jsonRpcError(404, -32000, "UCP is not enabled on this store.");
	}
	if (request.method !== "POST") return serveMcp(handler, request, { endpoint: UCP_MCP_PATH, startedAt });

	const read = await readUcpBody(request);
	if (!read.ok) return replyToResponse(toJsonRpcReply(null, read.reply));

	let message: unknown;
	try {
		message = JSON.parse(read.bodyText);
	} catch {
		message = undefined; // the SDK answers the parse error
	}
	const era =
		isRecord(message) &&
		message.method === "tools/call" &&
		isRecord(message.params) &&
		isUcpMcpTool(message.params.name)
			? directEra(request, message, message.params.name as string)
			: null;
	if (era !== null && isRecord(message) && isRecord(message.params)) {
		const id = message.id;
		if (typeof id !== "string" && typeof id !== "number") {
			return jsonRpcError(400, -32600, "tools/call must be a request with an id.");
		}
		const rawRequestId = request.headers.get("request-id");
		const requestId = rawRequestId && REQUEST_ID_PATTERN.test(rawRequestId) ? rawRequestId : undefined;
		const response = await callUcpTool(
			request,
			read.bodyText,
			{ id, params: message.params as JsonRpcToolCall["params"] },
			requestId,
		);
		recordMcpRequest({
			era,
			endpoint: UCP_MCP_PATH,
			method: "tools/call",
			tool: message.params.name as string,
			status: response.status,
			startedAt,
		});
		return response;
	}
	return serveMcp(handler, rebuildRequest(request, read.bodyText), { endpoint: UCP_MCP_PATH, startedAt });
}

export async function GET(request: Request) {
	return handle(request);
}

export async function POST(request: Request) {
	return handle(request);
}

export async function DELETE(request: Request) {
	return handle(request);
}
