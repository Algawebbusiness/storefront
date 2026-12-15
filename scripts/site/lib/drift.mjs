/**
 * Core-drift analysis for a shop fork (used by check-core-drift.mjs and
 * update-from-template.mjs): which template (core) files has the fork changed
 * since its merge-base with the template, and is each change allowed?
 */

import fs from "node:fs";
import path from "node:path";
import { git, mergeBase, refExists, showFile } from "./git.mjs";
import { diffPackageJson } from "./package-json.mjs";
import { ALLOWLIST_PATH, globToRegExp, isBrandAsset, isSiteOwned } from "./site-paths.mjs";

/**
 * Parse the fork's allowlist: one `<glob> # <reason>` per line. A missing
 * reason is an error (the point of the list is to explain each core edit).
 */
export function parseAllowlist(text) {
	const entries = [];
	const errors = [];
	text.split(/\r?\n/).forEach((raw, index) => {
		const line = raw.trim();
		if (!line || line.startsWith("#")) return;
		const hash = line.indexOf("#");
		const pattern = (hash === -1 ? line : line.slice(0, hash)).trim();
		const reason = hash === -1 ? "" : line.slice(hash + 1).trim();
		if (!pattern) return;
		if (/[*?[]/.test(pattern.split("/")[0])) {
			errors.push(
				`line ${index + 1}: "${pattern}" is too broad — start with a concrete directory or file (e.g. src/ui/components/…)`,
			);
			return;
		}
		if (!reason) {
			errors.push(
				`line ${index + 1}: "${pattern}" has no reason (write "<path> # why this core edit is needed")`,
			);
			return;
		}
		entries.push({ pattern, reason, regex: globToRegExp(pattern), used: false, line: index + 1 });
	});
	return { entries, errors };
}

/**
 * New files here change core behaviour (src/proxy.ts, instrumentation, loading.tsx
 * in core routes, scripts, workflows, root config) and later collide with template
 * files at the same path. Elsewhere (public/, docs/, e2e/…) a new file is a warning.
 */
export function isBehaviourPath(p) {
	if (/^(src|scripts|\.github)\//.test(p)) return true;
	return !p.includes("/") && !/\.md$/i.test(p);
}

/** Changed paths between `base` and the working tree (or `head` when given). */
function changedFiles(base, head, cwd) {
	const args = ["diff", "--name-status", "--no-renames", "-z", base];
	if (head) args.push(head);
	const r = git(args, { cwd });
	if (r.status !== 0) throw new Error(`git diff failed: ${r.stderr.trim()}`);
	const parts = r.stdout.split("\0").filter(Boolean);
	const files = [];
	for (let i = 0; i < parts.length; i += 2) files.push({ status: parts[i][0], path: parts[i + 1] });
	if (!head) {
		// Working-tree mode: new files not yet `git add`-ed count too (git diff skips them).
		const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"], { cwd });
		for (const p of untracked.stdout.split("\0").filter(Boolean)) files.push({ status: "A", path: p });
	}
	return files;
}

function readFork(pathname, head, cwd) {
	if (head) return showFile(head, pathname, { cwd });
	const full = path.join(cwd, pathname);
	return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
}

/**
 * @param {object} opts
 * @param {string} opts.cwd       repository root of the fork
 * @param {string} opts.baseRef   template ref, e.g. "template/main"
 * @param {string} [opts.head]    compare this commit instead of the working tree
 * @param {string} [opts.allowlistPath]
 * @returns {{ ok: boolean, mergeBase: string, errors: object[], warnings: object[], allowed: object[], siteFiles: string[], allowlistErrors: string[] }}
 */
export function analyzeDrift({ cwd, baseRef, head, allowlistPath = ALLOWLIST_PATH }) {
	if (!refExists(baseRef, { cwd })) {
		const err = new Error(
			`Template ref "${baseRef}" not found. Add and fetch the template remote first:\n` +
				"  git remote add template https://github.com/Algawebbusiness/storefront.git\n" +
				"  git fetch template",
		);
		err.code = "NO_REF";
		throw err;
	}
	const base = mergeBase(head ?? "HEAD", baseRef, { cwd });
	if (!base) {
		const err = new Error(
			`This repository shares no history with ${baseRef}. A copied (not forked) shop must be adopted first:\n` +
				'  pnpm site:update --adopt   (docs/SITES.md, "Převzetí zkopírovaného shopu")',
		);
		err.code = "NO_MERGE_BASE";
		throw err;
	}

	const allowText = readFork(allowlistPath, head, cwd) ?? "";
	const { entries, errors: allowlistErrors } = parseAllowlist(allowText);

	const errors = [];
	const warnings = [];
	const allowed = [];
	const siteFiles = [];
	let packageJsonAdditive = null;

	const files = changedFiles(base, head, cwd);
	const byPath = new Map(files.map((f) => [f.path, f]));

	// package.json first: its verdict decides the lockfile's.
	const pkg = byPath.get("package.json");
	if (pkg && pkg.status === "M") {
		const templateText = showFile(base, "package.json", { cwd });
		const forkText = readFork("package.json", head, cwd);
		try {
			const { additions, changes } = diffPackageJson(JSON.parse(templateText), JSON.parse(forkText));
			packageJsonAdditive = changes.length === 0 ? additions : null;
			pkg.packageDetail = { additions, changes };
		} catch (e) {
			pkg.packageDetail = { additions: [], changes: [`unparseable: ${e.message}`] };
		}
	}

	for (const file of files) {
		const { status, path: p } = file;
		if (isSiteOwned(p)) {
			siteFiles.push(p);
			continue;
		}
		const entry = entries.find((e) => e.regex.test(p));
		if (entry) {
			entry.used = true;
			allowed.push({ status, path: p, why: `allowlisted: ${entry.reason}` });
			continue;
		}
		if (isBrandAsset(p) && status !== "D") {
			allowed.push({ status, path: p, why: "brand asset (no seam possible)" });
			continue;
		}
		if (p === "package.json" && file.packageDetail) {
			if (packageJsonAdditive) {
				allowed.push({
					status,
					path: p,
					why: `site additions only: ${packageJsonAdditive.join(", ") || "(formatting)"}`,
				});
			} else {
				errors.push({
					status,
					path: p,
					why: `changes template entries: ${file.packageDetail.changes.join("; ")}`,
				});
			}
			continue;
		}
		if (p === "pnpm-lock.yaml") {
			if (packageJsonAdditive) {
				allowed.push({ status, path: p, why: "lockfile for site dependencies" });
			} else if (!byPath.has("package.json")) {
				warnings.push({
					status,
					path: p,
					why: "lockfile differs from the template without package.json changes (run pnpm install)",
				});
			} else {
				errors.push({ status, path: p, why: "lockfile follows core package.json changes" });
			}
			continue;
		}
		if (status === "A" && isBehaviourPath(p)) {
			errors.push({
				status,
				path: p,
				why: "new code/config file outside the site layer (move it to src/site/ or a (site) route group, or allowlist it with a reason)",
			});
			continue;
		}
		if (status === "A") {
			warnings.push({
				status,
				path: p,
				why: "new file outside the site layer (move it to src/site/, public/site/ or a (site) route group)",
			});
			continue;
		}
		errors.push({
			status,
			path: p,
			why:
				status === "D"
					? "core file deleted"
					: "core file changed (move the change into the site layer, or allowlist it with a reason)",
		});
	}

	for (const entry of entries) {
		if (!entry.used) {
			warnings.push({
				status: "-",
				path: entry.pattern,
				why: `stale allowlist entry (line ${entry.line}) matches no changed file`,
			});
		}
	}

	return {
		ok: errors.length === 0 && allowlistErrors.length === 0,
		mergeBase: base,
		errors,
		warnings,
		allowed,
		siteFiles,
		allowlistErrors,
	};
}

/** Human-readable report (plain text; also valid Markdown inside a code block). */
export function formatDriftReport(result, { baseRef, strict = false } = {}) {
	const lines = [];
	lines.push(
		`site:drift — core files changed versus ${baseRef} (merge-base ${result.mergeBase.slice(0, 10)})`,
	);
	lines.push(`  site layer files changed: ${result.siteFiles.length}`);
	const section = (title, items) => {
		if (items.length === 0) return;
		lines.push("", `${title} (${items.length}):`);
		for (const item of items) lines.push(`  ${item.status} ${item.path} — ${item.why}`);
	};
	section("ALLOWED core changes", result.allowed);
	section(strict ? "WARNINGS (fail in --strict)" : "WARNINGS", result.warnings);
	section("CORE DRIFT (not allowed)", result.errors);
	if (result.allowlistErrors.length > 0) {
		lines.push("", `ALLOWLIST ERRORS in ${ALLOWLIST_PATH}:`);
		for (const e of result.allowlistErrors) lines.push(`  ${e}`);
	}
	lines.push("");
	const failed = !result.ok || (strict && result.warnings.length > 0);
	lines.push(
		failed
			? "FAIL: move these changes into the site layer, or list them in src/site/core-drift-allow.txt with a reason (docs/SITES.md)."
			: "OK: no unexplained core drift.",
	);
	return lines.join("\n");
}
