import nextVitals from "eslint-config-next/core-web-vitals";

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
	commerceBoundary,
	{
		ignores: [".next/**", "out/**", "build/**", "next-env.d.ts"],
	},
];

export default config;
