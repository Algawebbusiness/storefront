"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { getModelContext, registerWebMcpTools } from "@/lib/channels/webmcp/register";
import { buildTools } from "@/lib/channels/webmcp/tools";

/**
 * Registers the storefront's WebMCP page tools (docs/specs/webmcp.md) while a
 * shop page is open, and unregisters them when it unmounts. Renders nothing.
 * In browsers without `document.modelContext` it does nothing at all.
 */
export function WebMcpTools({ channel }: { channel: string }) {
	const router = useRouter();

	useEffect(() => {
		const modelContext = getModelContext(document);
		if (!modelContext) return;

		const controller = new AbortController();
		const tools = buildTools({
			channel,
			fetch: (url, init) => window.fetch(url, init),
			onCartChange: () => router.refresh(),
			navigate: (url) => window.location.assign(url),
		});

		void registerWebMcpTools(modelContext, tools, controller.signal).then(({ failed }) => {
			if (failed.length > 0 && !controller.signal.aborted && process.env.NODE_ENV !== "production") {
				console.warn(`[webmcp] tools not registered: ${failed.join(", ")}`);
			}
		});

		return () => controller.abort();
	}, [channel, router]);

	return null;
}
