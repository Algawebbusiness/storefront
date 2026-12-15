/**
 * Thin wrapper around `@modelcontextprotocol/ext-apps` `App` (Phase F2 + F3).
 *
 * Sjednocuje API napříč všemi views — entry souborům stačí
 * `createBridge<MyPayload>("my-view")`, dostanou:
 *
 *   - `onResult(handler)` — registrace na `ui/notifications/tool-result`,
 *     auto-JSON.parse text content do typovaného payloadu.
 *   - `callTool(name, args)` — pošle `tools/call` přes hosta zpět na náš
 *     MCP server. Subject preservation: host re-injektne agent identitu
 *     z původního session, iframe nikdy nedrží api_key / OAuth token
 *     (security boundary).
 *   - `openLink(url)` — `ui/open-link`; otevře URL v novém tabu host
 *     browseru. Používá order receipt na "View order".
 *   - `sendUiMessage(msg)` (F3) — typed-enum varianta `ui/message`. Server-
 *     rendered text z `kind` + IDs, žádný free-form string. Original
 *     `sendMessage(text)` zůstává jen jako escape hatch pro budoucí
 *     non-shopping views — F4+ views ho NEpouží.
 *   - `fetchAppData(modelToolName, args)` (F3) — paired-tool fetcher.
 *     Posílá `tools/call` na `<modelToolName>_full` hidden tool, který
 *     model nemá v `tools/list` (visibility: ["app"]). Vrací plný
 *     payload včetně customer-pii / business-confidential polí.
 *
 * Handshake timeout + ErrorBoundary fallback landují v F8.
 */

import { App } from "@modelcontextprotocol/ext-apps";
import { unwrapAsData } from "@/lib/channels/mcp/apps/sanitize";
import { renderUiMessage, type UiMessage } from "./ui-messages";

export interface BridgeHandle<TPayload> {
	/** Subscribe to fresh tool results pushed from the host. */
	onResult: (handler: (payload: TPayload) => void) => void;
	/** Invoke an MCP tool on our server through the host's bridge. */
	callTool: <R = unknown>(name: string, args: Record<string, unknown>) => Promise<R>;
	/** Ask the host to open a URL in the user's browser. */
	openLink: (url: string) => Promise<void>;
	/**
	 * Send a typed UI message — bridge server-renders `kind` + IDs to
	 * a neutral natural-language string before forwarding to the host.
	 * Iframe never controls the resulting text. Use this for any
	 * chat-context comms in F-views.
	 */
	sendUiMessage: (msg: UiMessage) => Promise<void>;
	/**
	 * Fetch the paired app-only tool's full payload for a given model-
	 * facing tool. Convention: `<modelToolName>_full` (matches
	 * `pairedAppToolName` on the server). The app-only tool has
	 * `visibility: ["app"]` and is omitted from `tools/list`, so the
	 * model can't see it exists.
	 */
	fetchAppData: <R = unknown>(modelToolName: string, args: Record<string, unknown>) => Promise<R>;
	/**
	 * Free-form `ui/message`. Available as an escape hatch but F4-F7
	 * acceptance forbids it — use `sendUiMessage` instead.
	 *
	 * @deprecated Use `sendUiMessage(msg)` for any new view code.
	 */
	sendMessage: (text: string) => Promise<void>;
	/** Raw App handle — escape hatch for future view-specific extensions. */
	app: App;
}

/**
 * Handshake timeout for `ui/initialize` (Phase F8).
 *
 * Hosts that don't speak MCP Apps (older Inspector, plain JSON-RPC
 * tools) never reply to `ui/initialize` — the App.connect() promise
 * hangs forever. We race it against 5s; on timeout the iframe falls
 * back to a `<pre>` JSON dump so the user sees diagnostics instead of
 * a blank surface. Exported so unit tests can override it.
 */
export const HANDSHAKE_TIMEOUT_MS = 5000;

function renderHandshakeFallback(name: string, error: unknown): void {
	// Bypass React — the React tree may not have mounted yet, and the
	// host clearly isn't talking to us. Pure DOM keeps the fallback
	// path independent of bundle-level state.
	if (typeof document === "undefined") return;
	const body = document.body;
	if (!body) return;
	const dump = JSON.stringify(
		{
			view: name,
			error: error instanceof Error ? error.message : String(error),
			hint:
				"MCP Apps host did not complete the ui/initialize handshake within " +
				`${HANDSHAKE_TIMEOUT_MS}ms. The tool result is still available as text in the chat surface.`,
		},
		null,
		2,
	);
	body.innerHTML = `<pre style="margin:0;padding:1rem;font-family:ui-monospace,monospace;font-size:0.8125rem;white-space:pre-wrap;">${dump.replace(
		/</g,
		"\\u003c",
	)}</pre>`;
}

export function createBridge<TPayload = unknown>(name: string, version = "1.0.0"): BridgeHandle<TPayload> {
	// ext-apps 2.1 bridges App tools and `document.modelContext` (WebMCP) both
	// ways by default. These views register no tools, and a view must not
	// become a tool surface for whatever the iframe document registers, so the
	// bridge stays off (same behaviour as 2.0.x). The storefront's own WebMCP
	// tools live on the shop pages, not here (docs/specs/webmcp.md).
	const app = new App({ name, version }, undefined, { webMcpBridge: false });

	// connect() initiates the postMessage handshake (ui/initialize →
	// ui/notifications/initialized). We race it against HANDSHAKE_TIMEOUT_MS
	// (Phase F8) so hosts without MCP Apps support don't leave the iframe
	// hanging — the catch handler renders a JSON dump fallback instead.
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeoutPromise = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new Error(`ui/initialize timeout after ${HANDSHAKE_TIMEOUT_MS}ms`)),
			HANDSHAKE_TIMEOUT_MS,
		);
	});
	void Promise.race([app.connect(), timeoutPromise])
		.catch((error) => renderHandshakeFallback(name, error))
		.finally(() => {
			if (timer !== undefined) clearTimeout(timer);
		});

	return {
		onResult: (handler) => {
			app.ontoolresult = (params) => {
				const textBlock = params.content?.find(
					(c) =>
						typeof (c as { type?: unknown }).type === "string" && (c as { type: string }).type === "text",
				) as { type: "text"; text: string } | undefined;
				if (!textBlock) return;
				// F4+ tool responses are wrapped by `wrapAsData` (BEGIN/END
				// delimiter frame, per threat-model §3). Try unwrap first;
				// fall back to raw text for any future view that opts out.
				const inner = unwrapAsData(textBlock.text) ?? textBlock.text;
				try {
					handler(JSON.parse(inner) as TPayload);
				} catch {
					// Non-JSON content — view-level error handling lives in F8.
				}
			};
		},

		callTool: async <R = unknown>(toolName: string, args: Record<string, unknown>) => {
			const result = await app.callServerTool({ name: toolName, arguments: args });
			return result as unknown as R;
		},

		openLink: async (url: string) => {
			await app.openLink({ url });
		},

		sendUiMessage: async (msg: UiMessage) => {
			await app.sendMessage({
				role: "user",
				content: [{ type: "text", text: renderUiMessage(msg) }],
			});
		},

		fetchAppData: async <R = unknown>(modelToolName: string, args: Record<string, unknown>) => {
			const result = await app.callServerTool({
				name: `${modelToolName}_full`,
				arguments: args,
			});
			return result as unknown as R;
		},

		sendMessage: async (text: string) => {
			await app.sendMessage({
				role: "user",
				content: [{ type: "text", text }],
			});
		},

		app,
	};
}
