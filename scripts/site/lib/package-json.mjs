/**
 * package.json helpers for forks.
 *
 * - `diffPackageJson(template, fork)` tells site-only additions (new
 *   dependencies or scripts — allowed) from core changes (bumped/removed
 *   template dependencies, edited fields — drift).
 * - `mergePackageJson(base, ours, theirs)` is a key-level three-way merge used
 *   by `site:update` to resolve the very common package.json conflict when the
 *   template bumps dependencies and the fork added its own.
 */

export const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];

/** npm/pnpm lifecycle scripts: adding one changes how install/build of the core behave. */
const LIFECYCLE = new Set([
	"preinstall",
	"install",
	"postinstall",
	"prepare",
	"prepublish",
	"prepublishOnly",
	"prepack",
	"postpack",
	"dependencies",
]);

/** True when adding script `name` would hook into an existing script or a lifecycle event. */
function isHookScript(name, scripts) {
	if (LIFECYCLE.has(name)) return true;
	const m = /^(pre|post)(.+)$/.exec(name);
	return Boolean(m && (m[2] in scripts || LIFECYCLE.has(m[2])));
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * @returns {{ additions: string[], changes: string[] }} human-readable entries;
 *   `changes` empty means the fork only added things on top of the template.
 */
export function diffPackageJson(template, fork) {
	const additions = [];
	const changes = [];
	const keys = new Set([...Object.keys(template), ...Object.keys(fork)]);
	for (const key of keys) {
		const t = template[key];
		const f = fork[key];
		if (same(t, f)) continue;
		if (
			(DEP_SECTIONS.includes(key) || key === "scripts") &&
			(isObject(t) || t === undefined) &&
			isObject(f)
		) {
			const base = t ?? {};
			for (const name of new Set([...Object.keys(base), ...Object.keys(f)])) {
				if (same(base[name], f[name])) continue;
				if (!(name in base) && key === "scripts" && isHookScript(name, f))
					changes.push(`${key}: +${name} (hooks into an existing script / lifecycle)`);
				else if (!(name in base)) additions.push(`${key}: +${name}@${f[name]}`);
				else if (!(name in f)) changes.push(`${key}: -${name} (removed)`);
				else changes.push(`${key}: ${name} ${base[name]} -> ${f[name]}`);
			}
			continue;
		}
		changes.push(`${key}: changed`);
	}
	return { additions, changes };
}

/** Three-way merge of one JSON value; returns { value, conflicts }. */
function merge3(base, ours, theirs, path, conflicts) {
	if (same(ours, theirs)) return ours;
	if (same(base, ours)) return theirs;
	if (same(base, theirs)) return ours;
	if (isObject(ours) && isObject(theirs)) {
		const b = isObject(base) ? base : {};
		const out = {};
		// Keep the template's key order, then the fork's extra keys.
		const order = [...Object.keys(theirs), ...Object.keys(ours).filter((k) => !(k in theirs))];
		for (const key of order) {
			const value = merge3(b[key], ours[key], theirs[key], path ? `${path}.${key}` : key, conflicts);
			if (value !== undefined) out[key] = value;
		}
		return out;
	}
	conflicts.push(path || "(root)");
	return ours;
}

/**
 * Key-level three-way merge of package.json texts.
 * @returns {{ text: string | null, conflicts: string[] }} text is null when
 *   both sides changed the same key differently (left for a human).
 */
export function mergePackageJson(baseText, oursText, theirsText) {
	const base = baseText ? JSON.parse(baseText) : {};
	const ours = JSON.parse(oursText);
	const theirs = JSON.parse(theirsText);
	const conflicts = [];
	const merged = merge3(base, ours, theirs, "", conflicts);
	if (conflicts.length > 0) return { text: null, conflicts };
	// Dependency sections stay sorted (pnpm writes them sorted).
	for (const section of DEP_SECTIONS) {
		if (isObject(merged[section])) {
			merged[section] = Object.fromEntries(
				Object.entries(merged[section]).sort(([a], [b]) => a.localeCompare(b)),
			);
		}
	}
	const indent = /^\s*\{\s*\n(\t| +)/.exec(theirsText)?.[1] ?? "\t";
	return { text: `${JSON.stringify(merged, null, indent)}\n`, conflicts };
}
