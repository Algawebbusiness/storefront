/**
 * MCP Apps usage telemetry (Phase F9).
 *
 * Lightweight hook that records when a `ui://` resource is fetched from
 * the MCP server. Piggy-backs on the existing Phase B `logAgentAction`
 * pipeline so the events land in the same `AgentActivity` collection
 * (or the `[agent-log]` structured console line when Payload isn't
 * configured) as every other agent action.
 *
 * Event shape — one entry per resource fetch:
 *
 *     {
 *       agent_id: "anonymous" | <bound>,
 *       action:   "app.view.<resourceKey>",   // e.g. "app.view.cartPreview"
 *       scope:    "catalog.read",
 *       status:   "success",
 *       status_code: 200,
 *       duration_ms: 0,
 *     }
 *
 * Plan-noted caveat: hosts may speculatively pre-fetch every advertised
 * resource on connect, so the event stream can be noisier than per-user
 * view counts. Per-session correlation needs request context that the
 * stateless `/mcp` route doesn't carry — we log unconditionally now and
 * defer dedup to the Phase E control panel.
 *
 * Errors are swallowed: `logAgentAction` is already fire-and-forget; the
 * outer wrapper just guards the call site against an unexpected throw so
 * `loadThemedView` never fails because telemetry did.
 */

import { logAgentAction } from "@/lib/commerce/identity/activity-log";
import type { AppResourceKey } from "./registry";

/** Protocol era of an MCP request: 2026-07-28 (`modern`) or 2025-11-25 (`legacy`). */
export type McpEra = "modern" | "legacy";

export interface McpRequestRecord {
	era: McpEra;
	endpoint: string;
	method?: string;
	tool?: string;
	status: number;
	startedAt: number;
}

/**
 * One structured line per MCP HTTP request: which protocol era the client
 * speaks, which method/tool it called and the HTTP outcome. This is the data
 * behind the "when can we stop serving 2025-11-25" decision
 * (docs/specs/mcp-2026-07-28.md §4.1). No client identifiers are logged.
 * `MCP_TELEMETRY=off` silences it.
 */
export function recordMcpRequest(record: McpRequestRecord): void {
	if (process.env.MCP_TELEMETRY?.trim().toLowerCase() === "off") return;
	try {
		console.info(
			`[mcp-telemetry] ${JSON.stringify({
				era: record.era,
				endpoint: record.endpoint,
				...(record.method ? { method: record.method } : {}),
				...(record.tool ? { tool: record.tool } : {}),
				status: record.status,
				duration_ms: Date.now() - record.startedAt,
			})}`,
		);
	} catch {
		// Best-effort, like logAppView.
	}
}

export function logAppView(view: AppResourceKey, agentId?: string): void {
	try {
		logAgentAction({
			agent_id: agentId ?? "anonymous",
			action: `app.view.${view}`,
			scope: "catalog.read",
			status: "success",
			status_code: 200,
			duration_ms: 0,
		});
	} catch {
		// Telemetry is best-effort. A failure here must never break the
		// resource serve path — the iframe still needs to render.
	}
}
