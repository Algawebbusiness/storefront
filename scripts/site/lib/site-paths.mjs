/**
 * Which paths belong to a shop's site layer (fork-owned) and which are core
 * (template-owned). Single source of truth for `site:drift` and `site:update`;
 * the rules are documented in docs/SITES.md.
 */

/** Fork-owned paths: a fork may add/change/delete anything here. */
export const SITE_OWNED = [
	"src/site/**",
	"public/site/**",
	// Route groups named (site) or (site-<name>) anywhere under src/app.
	/^src\/app\/(?:.+\/)?\(site(?:-[a-z0-9-]+)?\)\//,
	// The fork's own CI (copied from docs/site-template/workflows/).
	".github/workflows/site-*.yml",
];

/**
 * Core files a fork may replace because Next.js file conventions or browsers
 * give them no seam (favicons, OG images, web manifest). On a merge conflict
 * the fork's version is kept.
 */
export const BRAND_ASSETS = [
	"src/app/favicon.ico",
	"src/app/icon.png",
	"src/app/apple-icon.png",
	"src/app/opengraph-image.png",
	"src/app/twitter-image.png",
	"public/favicon-*.png",
	"public/favicon-dark-*.png",
	"public/android-chrome-*.png",
	"public/apple-touch-icon*.png",
	"public/site.webmanifest",
];

/** Where a fork lists its deliberate core edits (pattern + reason). */
export const ALLOWLIST_PATH = "src/site/core-drift-allow.txt";

/** Convert a glob (`*` = within a segment, `**` = any depth, `?` = one char) to a RegExp. */
export function globToRegExp(glob) {
	let re = "";
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		if (c === "*") {
			if (glob[i + 1] === "*") {
				// "**/" matches zero or more directories; a trailing "**" matches the rest.
				if (glob[i + 2] === "/") {
					re += "(?:.*/)?";
					i += 2;
				} else {
					re += ".*";
					i += 1;
				}
			} else {
				re += "[^/]*";
			}
		} else if (c === "?") {
			re += "[^/]";
		} else {
			re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`^${re}$`);
}

/** True when `path` matches a glob string or a RegExp. */
export function matches(path, pattern) {
	return pattern instanceof RegExp ? pattern.test(path) : globToRegExp(pattern).test(path);
}

export const isSiteOwned = (path) => SITE_OWNED.some((p) => matches(path, p));
export const isBrandAsset = (path) => BRAND_ASSETS.some((p) => matches(path, p));
