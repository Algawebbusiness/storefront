#!/usr/bin/env node
/**
 * site:drift — list the core (template) files this fork has changed versus
 * its merge-base with the template, and fail unless each one is allowed:
 *
 *   - site layer (src/site/**, public/site/**, (site) route groups, site-*.yml workflows) — free;
 *   - brand assets with no seam (favicons, OG images, web manifest);
 *   - package.json additions (new site dependencies/scripts) + their lockfile;
 *   - entries in src/site/core-drift-allow.txt (`<glob> # reason`).
 *
 * Usage: node scripts/site/check-core-drift.mjs [--base template/main] [--strict] [--json] [--head <rev>]
 *   --base    template ref (default: $SITE_TEMPLATE_REF or template/main)
 *   --head    compare a commit instead of the working tree (CI uses the checkout, so either works)
 *   --strict  warnings (new files outside the site layer, stale allowlist entries) fail too
 * Exit: 0 OK · 1 drift · 2 setup error (no template ref / no shared history).
 * Dependency-free: runs with plain `node` before `pnpm install`.
 */

import { analyzeDrift, formatDriftReport } from "./lib/drift.mjs";
import { repoRoot } from "./lib/git.mjs";

function parseArgs(argv) {
	const opts = {
		base: process.env.SITE_TEMPLATE_REF || "template/main",
		strict: false,
		json: false,
		head: undefined,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--strict") opts.strict = true;
		else if (a === "--json") opts.json = true;
		else if (a === "--base") opts.base = argv[++i];
		else if (a === "--head") opts.head = argv[++i];
		else if (a === "--help" || a === "-h") opts.help = true;
		else throw new Error(`unknown option ${a}`);
	}
	return opts;
}

function main() {
	let opts;
	try {
		opts = parseArgs(process.argv.slice(2));
	} catch (e) {
		console.error(`site:drift: ${e.message}`);
		return 2;
	}
	if (opts.help) {
		console.log(
			"Usage: node scripts/site/check-core-drift.mjs [--base template/main] [--strict] [--json] [--head <rev>]",
		);
		return 0;
	}
	let result;
	try {
		result = analyzeDrift({ cwd: repoRoot(), baseRef: opts.base, head: opts.head });
	} catch (e) {
		console.error(`site:drift: ${e.message}`);
		return e.code === "NO_REF" || e.code === "NO_MERGE_BASE" ? 2 : 1;
	}
	const failed = !result.ok || (opts.strict && result.warnings.length > 0);
	if (process.env.GITHUB_ACTIONS === "true" && !opts.json) {
		// Inline PR annotations; the plain report below stays the source of truth.
		const esc = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
		const prop = (s) => esc(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
		for (const e of result.errors)
			console.log(`::error file=${prop(e.path)},title=site%3Adrift::${esc(e.why)}`);
		const level = opts.strict ? "error" : "warning";
		for (const w of result.warnings)
			console.log(`::${level} file=${prop(w.path)},title=site%3Adrift::${esc(w.why)}`);
	}
	if (opts.json) {
		console.log(JSON.stringify({ ...result, failed, base: opts.base }, null, 2));
	} else {
		console.log(formatDriftReport(result, { baseRef: opts.base, strict: opts.strict }));
	}
	return failed ? 1 : 0;
}

process.exitCode = main();
