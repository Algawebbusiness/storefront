/** Minimal git helpers for the site scripts (no dependencies, Windows + Linux). */

import { spawnSync } from "node:child_process";

/**
 * Run git and return { status, stdout, stderr }. Never throws on a non-zero
 * exit; callers decide. `input` is written to stdin when given.
 */
export function git(args, { cwd = process.cwd(), input, env } = {}) {
	const result = spawnSync("git", args, {
		cwd,
		input,
		env: env ? { ...process.env, ...env } : process.env,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	});
	if (result.error) throw result.error;
	return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** Run git and return trimmed stdout; throw with stderr on failure. */
export function gitOut(args, opts) {
	const r = git(args, opts);
	if (r.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed (${r.status}): ${r.stderr.trim() || r.stdout.trim()}`);
	}
	return r.stdout.trim();
}

/** Contents of `path` at `rev` (e.g. "HEAD", a sha, or ":1" for a merge stage), or null. */
export function showFile(rev, path, opts) {
	const r = git(["show", `${rev}:${path}`], opts);
	return r.status === 0 ? r.stdout : null;
}

export function refExists(ref, opts) {
	return git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], opts).status === 0;
}

export function mergeBase(a, b, opts) {
	const r = git(["merge-base", a, b], opts);
	return r.status === 0 ? r.stdout.trim() : null;
}

/** Repository root of `cwd`. */
export function repoRoot(opts) {
	return gitOut(["rev-parse", "--show-toplevel"], opts);
}
