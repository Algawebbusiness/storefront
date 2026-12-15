/**
 * `defineSiteConfig` (used by `src/site/config.ts`) and the resolver that
 * merges a site's input over the neutral defaults.
 *
 * Merge rules: plain objects merge key by key; arrays, primitives and
 * `brand.logo` replace the default wholesale; `undefined` keeps the default.
 */

import { siteDefaults } from "./defaults";
import type { SiteConfig, SiteConfigInput } from "./types";

/** Typed identity: gives a site's config autocompletion and type checks. */
export function defineSiteConfig(input: SiteConfigInput): SiteConfigInput {
	return input;
}

/** Paths whose value is replaced as a whole instead of merged. */
const ATOMIC_PATHS = new Set(["brand.logo"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function mergeAt(base: unknown, override: unknown, path: string): unknown {
	if (override === undefined) return base;
	if (ATOMIC_PATHS.has(path) || !isPlainObject(base) || !isPlainObject(override)) return override;
	const out: Record<string, unknown> = { ...base };
	for (const [key, value] of Object.entries(override)) {
		out[key] = mergeAt(base[key], value, path ? `${path}.${key}` : key);
	}
	return out;
}

/** Merge a site's input over `defaults` (exported for tests). */
export function resolveSiteConfig(input: SiteConfigInput, defaults: SiteConfig = siteDefaults): SiteConfig {
	return mergeAt(defaults, input, "") as SiteConfig;
}
