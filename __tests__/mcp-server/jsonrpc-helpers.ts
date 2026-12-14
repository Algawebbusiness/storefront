/**
 * Test helpers for driving the MCP HTTP routes with raw JSON-RPC.
 *
 * `createMcpHandler` answers 2026-07-28 requests with a JSON body and
 * 2025-11-25 requests (stateless legacy fallback) with a single-event SSE
 * stream; both are valid Streamable HTTP responses. `readJsonRpc` accepts
 * either framing so tests can assert on the JSON-RPC message itself.
 */

export const MODERN_REVISION = "2026-07-28";
export const LEGACY_REVISION = "2025-11-25";

export interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: number | string | null;
	result?: Record<string, unknown> & {
		content?: Array<{ type: string; text: string }>;
		isError?: boolean;
	};
	error?: { code: number; message: string; data?: unknown };
}

/** Parse a Streamable HTTP response (JSON or SSE framed) into its JSON-RPC message. */
export async function readJsonRpc(res: Response): Promise<JsonRpcResponse> {
	const text = await res.text();
	const contentType = res.headers.get("content-type") ?? "";
	if (contentType.includes("text/event-stream")) {
		const data = text
			.split(/\r?\n/)
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trim())
			.filter(Boolean);
		const last = data.at(-1);
		if (!last) throw new Error(`SSE response without a data frame: ${text.slice(0, 200)}`);
		return JSON.parse(last) as JsonRpcResponse;
	}
	return JSON.parse(text) as JsonRpcResponse;
}

/** `_meta` envelope every 2026-07-28 request carries (replaces `initialize`). */
export function modernMeta(): Record<string, unknown> {
	return {
		"io.modelcontextprotocol/protocolVersion": MODERN_REVISION,
		"io.modelcontextprotocol/clientCapabilities": {},
		"io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
	};
}

export interface RpcCall {
	method: string;
	params?: Record<string, unknown>;
	id?: number;
}

/** Build a 2026-07-28 request: `_meta` envelope + `MCP-Protocol-Version`/`Mcp-Method`/`Mcp-Name` headers. */
export function modernRequest(url: string, call: RpcCall, headers: Record<string, string> = {}): Request {
	const params = { ...(call.params ?? {}), _meta: modernMeta() };
	// Mcp-Name mirrors params.name (tools/call, prompts/get) or params.uri (resources/read).
	const nameParam = call.method === "resources/read" ? call.params?.uri : call.params?.name;
	const name = typeof nameParam === "string" ? nameParam : undefined;
	return new Request(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			"mcp-protocol-version": MODERN_REVISION,
			"mcp-method": call.method,
			...(name ? { "mcp-name": name } : {}),
			...headers,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: call.id ?? 1, method: call.method, params }),
	});
}

/** Build a 2025-11-25 request (no envelope; stateless, so no session header). */
export function legacyRequest(url: string, call: RpcCall, headers: Record<string, string> = {}): Request {
	return new Request(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...(call.method === "initialize" ? {} : { "mcp-protocol-version": LEGACY_REVISION }),
			...headers,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: call.id ?? 1,
			method: call.method,
			params: call.params ?? {},
		}),
	});
}
