/**
 * Per-shop feature switches (site layer, docs/SITES.md).
 *
 * A site flag can only switch a feature OFF. The env still decides whether a
 * protocol is on, exactly as before; `features.<name>: false` in
 * `src/site/config.ts` keeps it off for this shop even when the env says on.
 */

import { siteConfig } from "./config";
import type { SiteFeature } from "./types";

/** False only when the site config switched `feature` off. */
export function siteAllows(feature: SiteFeature): boolean {
	return siteConfig.features[feature] !== false;
}

/** UCP REST + MCP binding + discovery: `UCP_ENABLED=true` and not switched off by the site. */
export function isUcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.UCP_ENABLED === "true" && siteAllows("ucp");
}

/** Frozen ACP endpoints: `ACP_ENABLED=true` and not switched off by the site. */
export function isAcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.ACP_ENABLED === "true" && siteAllows("acp");
}
