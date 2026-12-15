/**
 * SITE LAYER — Next.js additions (owned by the fork), merged into the core
 * next.config.js by src/lib/site/next-config.mjs.
 *
 * Allowed keys: images.remotePatterns, redirects, rewrites, headers,
 * transpilePackages, serverExternalPackages, outputFileTracingIncludes,
 * experimental.optimizePackageImports. Core security headers always win.
 * Values are read at BUILD time (Docker build args), like next.config.js.
 *
 * Example:
 *   export default {
 *     images: { remotePatterns: [{ protocol: "https", hostname: "images.example.cz" }] },
 *     redirects: async () => [{ source: "/kontakt", destination: "/default-channel/pages/kontakt", permanent: true }],
 *   };
 */

/** @type {import("../lib/site/next-config.mjs").SiteNextConfig} */
const siteNextConfig = {};

export default siteNextConfig;
