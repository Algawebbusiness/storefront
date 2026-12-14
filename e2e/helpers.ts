/**
 * Helpers for the WebMCP browser tests: they drive the page's tools the way an
 * agent in the browser would, through `document.modelContext.getTools()` and
 * `executeTool(tool, input)` (which resolves with the result as JSON text).
 */
import { expect, type Page } from "@playwright/test";

export const CHANNEL =
	process.env.E2E_CHANNEL ?? process.env.NEXT_PUBLIC_DEFAULT_CHANNEL ?? "default-channel";

export const STORE_TOOLS = [
	"add_to_cart",
	"get_cart",
	"get_product",
	"get_store_info",
	"list_categories",
	"open_checkout",
	"search_products",
	"update_cart_line",
] as const;

interface PageTool {
	name: string;
}
interface ModelContextForTests {
	getTools(): Promise<PageTool[]>;
	executeTool(tool: PageTool, input?: object): Promise<string | null>;
}

/** Names of the tools the page offers; empty without WebMCP. */
export async function toolNames(page: Page): Promise<string[]> {
	return page.evaluate(async () => {
		const mc = (document as unknown as { modelContext?: ModelContextForTests }).modelContext;
		if (!mc || typeof mc.getTools !== "function") return [];
		return (await mc.getTools()).map((tool) => tool.name);
	});
}

/** Waits until every storefront tool is registered (registration runs after hydration). */
export async function waitForStoreTools(page: Page): Promise<void> {
	await expect.poll(() => toolNames(page)).toEqual(expect.arrayContaining([...STORE_TOOLS]));
}

/** Runs one tool through the browser and returns its parsed result. */
export async function runTool<T = Record<string, unknown>>(
	page: Page,
	name: string,
	input: object = {},
): Promise<T> {
	const text = await page.evaluate(
		async ([toolName, toolInput]) => {
			const mc = (document as unknown as { modelContext: ModelContextForTests }).modelContext;
			const tool = (await mc.getTools()).find((t) => t.name === toolName);
			if (!tool) throw new Error(`tool ${toolName} is not registered`);
			return mc.executeTool(tool, toolInput);
		},
		[name, input] as const,
	);
	if (text === null) throw new Error(`tool ${name} started a navigation instead of returning`);
	return JSON.parse(text) as T;
}

/** Collects uncaught page errors and console errors that mention WebMCP. */
export function watchErrors(page: Page): string[] {
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
	page.on("console", (message) => {
		if (message.type() === "error" && /webmcp|modelcontext|registertool/i.test(message.text())) {
			errors.push(`console: ${message.text()}`);
		}
	});
	return errors;
}

/** Slugs of the products on the first listing page. */
export async function listedProductSlugs(page: Page): Promise<string[]> {
	await page.goto(`/${CHANNEL}/products`);
	const hrefs = await page
		.locator(`a[href*="/${CHANNEL}/products/"]`)
		.evaluateAll((links) => links.map((a) => a.getAttribute("href") ?? ""));
	const slugs = hrefs
		.map((href) => decodeURIComponent(href.split("/products/")[1]?.split(/[?#/]/)[0] ?? ""))
		.filter(Boolean);
	return [...new Set(slugs)];
}
