import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
	test: {
		globals: true,
		environment: "node",
		projects: [
			{
				// Core suite: runs against the neutral site layer (see the setup file),
				// so a fork's own src/site/* can never break it.
				extends: true,
				test: {
					name: "core",
					include: ["src/**/*.test.ts", "__tests__/**/*.test.ts"],
					exclude: ["src/site/**", "**/node_modules/**"],
					setupFiles: ["./__tests__/setup/neutral-site.ts"],
				},
			},
			{
				// Site layer tests (src/site/**/*.test.ts) run against the real site layer.
				extends: true,
				test: {
					name: "site",
					include: ["src/site/**/*.test.ts"],
				},
			},
		],
	},
	resolve: {
		alias: {
			"@": path.resolve(__dirname, "./src"),
		},
	},
});
