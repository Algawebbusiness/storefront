/**
 * Browser tests for the WebMCP page tools (docs/specs/webmcp.md §6 "E2E").
 *
 * Local only: they need a Chrome or Edge build with WebMCP and a storefront
 * built with NEXT_PUBLIC_WEBMCP_ENABLED=true against a Saleor that has
 * products. CI has neither, so the CI workflow does not run them.
 *
 *   NEXT_PUBLIC_WEBMCP_ENABLED=true pnpm build
 *   pnpm test:e2e:webmcp            # starts `next start` on E2E_PORT (3100)
 *
 * Or point E2E_BASE_URL at a running storefront. WEBMCP_E2E_BROWSER picks the
 * installed browser channel ("chrome" by default, or "msedge").
 */
import { defineConfig } from "@playwright/test";

const port = Number(process.env.E2E_PORT ?? 3100);
const baseURL = process.env.E2E_BASE_URL ?? `http://localhost:${port}`;
const browserChannel = process.env.WEBMCP_E2E_BROWSER ?? "chrome";

export default defineConfig({
	testDir: "e2e",
	timeout: 90_000,
	expect: { timeout: 15_000 },
	fullyParallel: false,
	workers: 1,
	retries: 0,
	reporter: [["list"]],
	use: {
		baseURL,
		channel: browserChannel,
		headless: process.env.E2E_HEADED !== "true",
		trace: "retain-on-failure",
	},
	projects: [
		{
			name: "webmcp",
			testMatch: /(^|[\\/])webmcp\.spec\.ts$/,
			use: { launchOptions: { args: ["--enable-features=WebMCP"] } },
		},
		{
			name: "no-webmcp",
			testMatch: /no-webmcp\.spec\.ts$/,
		},
	],
	webServer: process.env.E2E_BASE_URL
		? undefined
		: {
				command: `node node_modules/next/dist/bin/next start -p ${port}`,
				url: `${baseURL}/llms.txt`,
				reuseExistingServer: true,
				timeout: 120_000,
			},
});
