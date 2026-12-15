import createNextIntlPlugin from "next-intl/plugin";
import { buildImageRemotePatterns } from "./image-remote-patterns.mjs";
import { withSiteNextConfig } from "./src/lib/site/next-config.mjs";
// Site layer additions (images, redirects, rewrites, headers, …): a shop edits
// src/site/next.config.mjs, never this file (docs/SITES.md).
import siteNextConfig from "./src/site/next.config.mjs";

const withNextIntl = createNextIntlPlugin("./src/i18n/request.ts");

/** @type {import('next').NextConfig} */
const config = {
	// Cache Components (Partial Prerendering)
	// Enables mixing static, cached, and dynamic content in a single route.
	// See: https://nextjs.org/docs/app/getting-started/cache-components
	cacheComponents: true,

	// SECURITY: don't advertise the framework/version (fingerprinting).
	poweredByHeader: false,

	// Optimize barrel file imports for better bundle size and cold start performance
	// See: https://vercel.com/blog/how-we-optimized-package-imports-in-next-js
	experimental: {
		optimizePackageImports: ["lucide-react", "lodash-es"],
		// Note: Saleor request concurrency is bounded by RequestQueue in
		// src/lib/graphql.ts (default 10 concurrent; no per-request delay unless
		// SALEOR_MIN_REQUEST_DELAY_MS is set).
	},
	images: {
		// QUAL-02: Saleor Cloud + the exact self-hosted Saleor / media CDN /
		// Payload hosts from the env (never a wildcard in production — the
		// optimiser would become an open image proxy). See image-remote-patterns.mjs.
		remotePatterns: buildImageRemotePatterns(process.env),
	},
	typedRoutes: false,

	// Bundle the built MCP Apps single-file HTML views in the server output so
	// runtimes (standalone, Cloudflare Pages, Vercel) can read them at request
	// time from `src/mcp-apps/dist/`. Without this, the MCP server falls back
	// to plain text responses on production. The theme CSS (core tokens + site
	// overrides) is read at request time too and inlined into the views.
	outputFileTracingIncludes: {
		"/mcp": ["./src/mcp-apps/dist/**/*", "./src/styles/brand.css", "./src/site/theme.css"],
		"/mcp/shop": ["./src/mcp-apps/dist/**/*", "./src/styles/brand.css", "./src/site/theme.css"],
		"/api/mcp/**": ["./src/mcp-apps/dist/**/*", "./src/styles/brand.css", "./src/site/theme.css"],
	},

	// Used in the Dockerfile
	output:
		process.env.NEXT_OUTPUT === "standalone"
			? "standalone"
			: process.env.NEXT_OUTPUT === "export"
				? "export"
				: undefined,

	// Cache headers for static assets and API routes
	async headers() {
		const isDev = process.env.NODE_ENV === "development";
		// SECURITY: baseline hardening headers on every response.
		// X-Frame-Options: DENY also covers OAuth consent/login (must never be
		// framable -> clickjacking).
		// CSP (code review SEC-10): only the directives that need no per-request
		// nonce, so they can't break cached (cacheComponents/PPR) pages. A
		// script-src policy is an open decision (nonce forces dynamic rendering;
		// hashes or 'strict-dynamic' need a build-time inventory) — see
		// docs/CODE_REVIEW_2026-12-13.md status table.
		const securityHeaders = [
			{
				key: "Content-Security-Policy",
				value: "object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
			},
			{ key: "X-Frame-Options", value: "DENY" },
			{ key: "X-Content-Type-Options", value: "nosniff" },
			{ key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
			{ key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
			// HSTS only in production (avoid pinning HTTPS during local dev).
			...(isDev
				? []
				: [
						{
							key: "Strict-Transport-Security",
							value: "max-age=63072000; includeSubDomains; preload",
						},
					]),
		];
		return [
			{
				source: "/(.*)",
				headers: securityHeaders,
			},
			// In development, prevent aggressive caching of dynamic chunks
			...(isDev
				? [
						{
							source: "/_next/static/chunks/:path*",
							headers: [{ key: "Cache-Control", value: "no-store, must-revalidate" }],
						},
					]
				: []),
			{
				// Static assets - cache for 1 year (immutable with hash in filename)
				source: "/_next/static/:path*",
				headers: [
					{
						key: "Cache-Control",
						value: "public, max-age=31536000, immutable",
					},
				],
			},
			{
				// Public folder assets - cache for 1 month (logos, favicons, etc.)
				source: "/(.*)\\.(ico|png|jpg|jpeg|gif|svg|webp|woff|woff2|webmanifest)",
				headers: [
					{
						key: "Cache-Control",
						value: "public, max-age=2592000, stale-while-revalidate=31536000",
					},
				],
			},
			{
				// OG Image API - cache for 1 day
				source: "/api/og",
				headers: [
					{
						key: "Cache-Control",
						value: "public, max-age=86400, stale-while-revalidate=604800",
					},
				],
			},
		];
	},

	// Logging configuration
	logging: {
		fetches: {
			fullUrl: process.env.NODE_ENV === "development",
		},
	},
};

export default withNextIntl(withSiteNextConfig(config, siteNextConfig));
