/**
 * Merge the site's Next.js additions (`src/site/next.config.mjs`) into the
 * core config (next.config.js), so a shop never edits next.config.js.
 *
 * What a site may add (everything else is core-owned and ignored):
 *   images.remotePatterns, redirects, rewrites, headers, transpilePackages,
 *   serverExternalPackages, outputFileTracingIncludes,
 *   experimental.optimizePackageImports.
 *
 * Core always wins on conflicts: site headers are emitted BEFORE the core
 * headers, so the core security headers override a site header with the same
 * key on the same path. cacheComponents, output, poweredByHeader, typedRoutes
 * cannot be changed from the site layer.
 *
 * Plain .mjs (no TS path aliases) because next.config.js loads it directly.
 */

/** @typedef {import('next').NextConfig} NextConfig */
/**
 * @typedef {object} SiteNextConfig
 * @property {{ remotePatterns?: NonNullable<NextConfig['images']>['remotePatterns'] }} [images]
 * @property {NextConfig['redirects']} [redirects]
 * @property {NextConfig['rewrites']} [rewrites]
 * @property {NextConfig['headers']} [headers]
 * @property {string[]} [transpilePackages]
 * @property {string[]} [serverExternalPackages]
 * @property {Record<string, string[]>} [outputFileTracingIncludes]
 * @property {{ optimizePackageImports?: string[] }} [experimental]
 */

const ALLOWED_KEYS = new Set([
	"images",
	"redirects",
	"rewrites",
	"headers",
	"transpilePackages",
	"serverExternalPackages",
	"outputFileTracingIncludes",
	"experimental",
]);

/** @param {unknown[] | undefined} a @param {unknown[] | undefined} b */
function concat(a, b) {
	if (!a?.length) return b?.length ? [...b] : a;
	if (!b?.length) return a;
	return [...a, ...b];
}

/**
 * Combine two async list hooks (redirects/headers). Rewrites may return an
 * object form ({ beforeFiles, afterFiles, fallback }); arrays are normalised
 * to afterFiles when the two sides disagree.
 * @param {(() => Promise<any>) | undefined} first
 * @param {(() => Promise<any>) | undefined} second
 */
function chainLists(first, second) {
	if (!first) return second;
	if (!second) return first;
	return async () => {
		const [a, b] = await Promise.all([first(), second()]);
		if (Array.isArray(a) && Array.isArray(b)) return [...a, ...b];
		/** @param {any} x */
		const norm = (x) => (Array.isArray(x) ? { beforeFiles: [], afterFiles: x, fallback: [] } : x);
		const na = norm(a);
		const nb = norm(b);
		return {
			beforeFiles: [...(na.beforeFiles ?? []), ...(nb.beforeFiles ?? [])],
			afterFiles: [...(na.afterFiles ?? []), ...(nb.afterFiles ?? [])],
			fallback: [...(na.fallback ?? []), ...(nb.fallback ?? [])],
		};
	};
}

/**
 * @param {NextConfig} core
 * @param {SiteNextConfig | undefined | null} site
 * @returns {NextConfig}
 */
export function withSiteNextConfig(core, site) {
	if (!site) return core;
	const unknown = Object.keys(site).filter((key) => !ALLOWED_KEYS.has(key));
	if (unknown.length > 0) {
		throw new Error(
			`[site] src/site/next.config.mjs sets ${unknown.join(", ")}, which the site layer cannot change. ` +
				`Allowed: ${[...ALLOWED_KEYS].join(", ")} (docs/SITES.md).`,
		);
	}

	/** @type {NextConfig} */
	const merged = { ...core };

	const remotePatterns = concat(core.images?.remotePatterns, site.images?.remotePatterns);
	if (remotePatterns !== core.images?.remotePatterns) {
		merged.images = { ...core.images, remotePatterns };
	}
	merged.redirects = chainLists(core.redirects, site.redirects);
	merged.rewrites = chainLists(core.rewrites, site.rewrites);
	// Site headers first: for the same key on the same path the later (core) one wins.
	merged.headers = chainLists(site.headers, core.headers);
	merged.transpilePackages = concat(core.transpilePackages, site.transpilePackages);
	merged.serverExternalPackages = concat(core.serverExternalPackages, site.serverExternalPackages);

	if (site.outputFileTracingIncludes) {
		/** @type {Record<string, string[]>} */
		const includes = { ...core.outputFileTracingIncludes };
		for (const [route, globs] of Object.entries(site.outputFileTracingIncludes)) {
			includes[route] = [...(includes[route] ?? []), ...globs];
		}
		merged.outputFileTracingIncludes = includes;
	}

	const optimize = concat(
		core.experimental?.optimizePackageImports,
		site.experimental?.optimizePackageImports,
	);
	if (optimize !== core.experimental?.optimizePackageImports) {
		merged.experimental = { ...core.experimental, optimizePackageImports: optimize };
	}

	// Drop keys that ended up undefined so Next's config validation stays quiet.
	for (const key of /** @type {(keyof NextConfig)[]} */ (Object.keys(merged))) {
		if (merged[key] === undefined) delete merged[key];
	}
	return merged;
}
