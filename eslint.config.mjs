import nextVitals from "eslint-config-next/core-web-vitals";

/**
 * Site-layer boundary (docs/SITES.md): core code reads the shop's site layer
 * (src/site/**) only through the gateway in src/lib/site/*, so a fork can
 * change its site layer without touching core files and the core stays
 * testable against the neutral defaults.
 */
const siteLayerPatterns = [
	{
		regex: "^@/site(/|$)",
		message: "Core code reads the site layer only through @/lib/site/* (docs/SITES.md).",
	},
	{
		regex: "^(\\.\\./)+site(/|$)",
		message: "Core code reads the site layer only through @/lib/site/* (docs/SITES.md).",
	},
];

const siteBoundary = {
	files: ["src/**/*.{ts,tsx,js,mjs}"],
	// Shop route groups ((site), (site-*)) belong to the site layer and may import @/site/*.
	ignores: ["src/site/**", "src/lib/site/**", "src/app/**/(site)/**", "src/app/**/(site-*)/**"],
	rules: {
		"no-restricted-imports": ["error", { patterns: siteLayerPatterns }],
	},
};

/** src/site/config.ts is data only: it is bundled into client code and MCP Apps iframes. */
const siteConfigPurity = {
	files: ["src/site/config.ts"],
	rules: {
		"no-restricted-imports": [
			"error",
			{
				patterns: [
					{
						regex: "^(?!@/lib/site/)",
						message: "src/site/config.ts is data only: import nothing but @/lib/site/* (docs/SITES.md).",
					},
				],
			},
		],
	},
};

/**
 * Channel-core import boundary (docs/specs/channel-architecture.md step 7):
 * the shared commerce core must not depend on any channel adapter, the Next.js
 * app, or a protocol SDK. Adapters import the core, never the other way round.
 */
const commerceBoundary = {
	files: ["src/lib/commerce/**/*.{ts,tsx}"],
	rules: {
		"no-restricted-imports": [
			"error",
			{
				patterns: [
					// Flat config does not merge rule options: repeat the site-layer patterns.
					...siteLayerPatterns,
					{
						regex: "^@/(lib/channels|lib/protocols|mcp-server|app)(/|$)",
						message:
							"src/lib/commerce must not import channel adapters or app code (channel-architecture step 7).",
					},
					{
						regex: "^(\\.\\./)+(channels|protocols|mcp-server|app)(/|$)",
						message:
							"src/lib/commerce must not import channel adapters or app code (channel-architecture step 7).",
					},
					{
						regex: "^@modelcontextprotocol/",
						message: "src/lib/commerce must stay protocol-SDK free (channel-architecture step 7).",
					},
				],
			},
		],
	},
};

const config = [
	...nextVitals,
	siteBoundary,
	siteConfigPurity,
	commerceBoundary,
	{
		ignores: [".next/**", "out/**", "build/**", "next-env.d.ts"],
	},
];

export default config;
