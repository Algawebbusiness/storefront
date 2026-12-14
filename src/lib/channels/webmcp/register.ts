/**
 * WebMCP registration against `document.modelContext` (docs/specs/webmcp.md §4.1).
 *
 * Follows the current Imperative API in webmachinelearning/webmcp:
 * `registerTool(tool, { signal })` returns a promise and rejects for a bad or
 * duplicate tool or when the `tools` permissions policy denies it; aborting the
 * signal unregisters the tool. `waitForToolsUntil` (newer Chrome only) lets an
 * agent wait for the registrations to settle.
 *
 * Plain TypeScript with no DOM globals, so the unit tests can drive it with a
 * fake model context. Browsers without WebMCP have no `document.modelContext`;
 * {@link getModelContext} then returns null and nothing is registered.
 */

export interface WebMcpToolAnnotations {
	readOnlyHint?: boolean;
	untrustedContentHint?: boolean;
	consequentialHint?: boolean;
}

/** `ToolExecuteCallbackOptions`: the browser passes the execution's abort signal. */
export interface WebMcpExecuteOptions {
	signal?: AbortSignal;
}

/** `ModelContextTool` as this storefront uses it. */
export interface WebMcpTool {
	name: string;
	title?: string;
	description: string;
	inputSchema: Record<string, unknown>;
	outputSchema?: Record<string, unknown>;
	annotations?: WebMcpToolAnnotations;
	/** Resolves with a JSON-serialisable value; never rejects (failures are `{ error }` values). */
	execute: (input: unknown, options?: WebMcpExecuteOptions) => Promise<unknown>;
}

/** The part of `ModelContext` this module calls. */
export interface ModelContextLike {
	registerTool: (tool: WebMcpTool, options?: { signal?: AbortSignal }) => unknown;
	waitForToolsUntil?: (promise: Promise<unknown>) => void;
}

/** `doc.modelContext` when it offers `registerTool`, else null. */
export function getModelContext(doc: unknown): ModelContextLike | null {
	if (typeof doc !== "object" || doc === null || !("modelContext" in doc)) return null;
	const mc: unknown = (doc as { modelContext: unknown }).modelContext;
	if (typeof mc !== "object" || mc === null) return null;
	if (typeof (mc as { registerTool?: unknown }).registerTool !== "function") return null;
	return mc as ModelContextLike;
}

export interface RegistrationResult {
	registered: string[];
	failed: string[];
}

/**
 * Registers every tool with the given signal. One failing registration (thrown
 * or rejected) does not stop the others. Abort the signal to unregister them all.
 */
export async function registerWebMcpTools(
	mc: ModelContextLike,
	tools: readonly WebMcpTool[],
	signal: AbortSignal,
): Promise<RegistrationResult> {
	if (signal.aborted) return { registered: [], failed: [] };

	const attempts = tools.map((tool) => {
		try {
			return Promise.resolve(mc.registerTool(tool, { signal }));
		} catch (error) {
			return Promise.reject(error instanceof Error ? error : new Error(String(error)));
		}
	});
	const settled = Promise.allSettled(attempts);

	if (typeof mc.waitForToolsUntil === "function") {
		try {
			mc.waitForToolsUntil(settled);
		} catch {
			// An agent that cannot wait still sees the tools once they are registered.
		}
	}

	const outcomes = await settled;
	const result: RegistrationResult = { registered: [], failed: [] };
	outcomes.forEach((outcome, i) => {
		const name = tools[i]?.name ?? String(i);
		(outcome.status === "fulfilled" ? result.registered : result.failed).push(name);
	});
	return result;
}
