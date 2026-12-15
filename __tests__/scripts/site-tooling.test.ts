/**
 * Site tooling (docs/SITES.md): `site:drift` and `site:update` against real
 * throwaway git repositories — a "template" repo and a fork cloned from it
 * with the remote renamed to `template`, exactly like a shop repository.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = process.cwd();
const DRIFT = path.join(ROOT, "scripts", "site", "check-core-drift.mjs");
const UPDATE = path.join(ROOT, "scripts", "site", "update-from-template.mjs");

const ENV = {
	...process.env,
	GIT_AUTHOR_NAME: "Site Test",
	GIT_AUTHOR_EMAIL: "site-test@example.invalid",
	GIT_COMMITTER_NAME: "Site Test",
	GIT_COMMITTER_EMAIL: "site-test@example.invalid",
	GIT_CONFIG_NOSYSTEM: "1",
	HUSKY: "0",
	// Deterministic output when the suite itself runs in GitHub Actions.
	GITHUB_ACTIONS: "",
	// A no-op stand-in for pnpm (`node --version install …` exits 0).
	SITE_PNPM: `"${process.execPath}" --version`,
};

let dir: string;
let tpl: string;
let fork: string;

function git(cwd: string, ...args: string[]) {
	const r = spawnSync("git", ["-c", "core.autocrlf=false", "-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		env: ENV,
		encoding: "utf8",
	});
	if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trim();
}

function write(root: string, file: string, content: string) {
	const full = path.join(root, file);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, content);
}

function commitAll(root: string, message: string) {
	git(root, "add", "-A");
	git(root, "commit", "-q", "-m", message);
}

function runNode(script: string, cwd: string, ...args: string[]) {
	const r = spawnSync(process.execPath, [script, ...args], { cwd, env: ENV, encoding: "utf8" });
	return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const pkg = (deps: Record<string, string>, extra: Record<string, unknown> = {}) =>
	`${JSON.stringify({ name: "saleor-storefront", private: true, ...extra, dependencies: deps }, null, "\t")}\n`;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "site-tooling-"));
	tpl = path.join(dir, "template");
	fork = path.join(dir, "fork");
	fs.mkdirSync(tpl);
	git(tpl, "init", "-q", "-b", "main");
	git(tpl, "config", "core.autocrlf", "false");
	write(tpl, "src/ui/header.tsx", "export const Header = 1;\n");
	write(tpl, "src/lib/core.ts", "export const core = 1;\n");
	write(tpl, "src/site/config.ts", "export default {};\n");
	write(tpl, "src/site/core-drift-allow.txt", "# allowlist\n");
	write(tpl, "src/app/icon.png", "png-template\n");
	write(tpl, "package.json", pkg({ alpha: "1.0.0", zeta: "1.0.0" }));
	write(tpl, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
	commitAll(tpl, "template v1");
	git(dir, "clone", "-q", tpl, fork);
	git(fork, "config", "core.autocrlf", "false");
	git(fork, "remote", "rename", "origin", "template");
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

// Each case spawns a dozen git processes; Windows needs more than the 5 s default.
const SLOW = { timeout: 60_000 };

describe("site:drift", SLOW, () => {
	it("passes when the fork only changed its site layer, route groups and brand assets", () => {
		write(fork, "src/site/config.ts", "export default { id: 'shop' };\n");
		write(fork, "public/site/logo.svg", "<svg/>\n");
		write(fork, "src/app/[channel]/(main)/(site)/about/page.tsx", "export default 1;\n");
		write(fork, "src/app/(site)/api/flowers/route.ts", "export const GET = 1;\n");
		write(fork, "src/app/icon.png", "png-shop\n");
		commitAll(fork, "site customizations");
		const r = runNode(DRIFT, fork);
		expect(r.out).toContain("OK: no unexplained core drift");
		expect(r.status).toBe(0);
	});

	it("fails when the fork edits a core file", () => {
		write(fork, "src/ui/header.tsx", "export const Header = 2;\n");
		commitAll(fork, "edit core");
		const r = runNode(DRIFT, fork);
		expect(r.status).toBe(1);
		expect(r.out).toMatch(/CORE DRIFT[\s\S]*M src\/ui\/header\.tsx/);
		expect(r.out).not.toContain("::error");

		// In GitHub Actions the same findings are also emitted as file annotations.
		const gha = spawnSync(process.execPath, [DRIFT], {
			cwd: fork,
			env: { ...ENV, GITHUB_ACTIONS: "true" },
			encoding: "utf8",
		});
		expect(gha.status).toBe(1);
		expect(gha.stdout).toContain("::error file=src/ui/header.tsx,title=site%3Adrift::core file changed");
	});

	it("checks uncommitted working-tree edits too, including untracked new files", () => {
		write(fork, "src/lib/core.ts", "export const core = 2;\n");
		expect(runNode(DRIFT, fork).status).toBe(1);
		git(fork, "checkout", "--", "src/lib/core.ts");

		write(fork, "src/proxy.ts", "export function proxy() {}\n");
		write(fork, "src/site/components/new.tsx", "export const New = 1;\n");
		const r = runNode(DRIFT, fork);
		expect(r.status).toBe(1);
		expect(r.out).toContain("A src/proxy.ts — new code/config file");
		expect(r.out).toContain("site layer files changed: 1");
		// Committed-only mode ignores the working tree.
		expect(runNode(DRIFT, fork, "--head", "HEAD").status).toBe(0);
	});

	it("refuses allowlist globs that start with a wildcard", () => {
		write(fork, "src/ui/header.tsx", "export const Header = 2;\n");
		write(fork, "src/site/core-drift-allow.txt", "**  # everything\n");
		commitAll(fork, "broad allowlist");
		const r = runNode(DRIFT, fork);
		expect(r.status).toBe(1);
		expect(r.out).toContain("too broad");
	});

	it("accepts a core edit listed in the allowlist with a reason, and rejects one without", () => {
		write(fork, "src/ui/header.tsx", "export const Header = 2;\n");
		write(
			fork,
			"src/site/core-drift-allow.txt",
			"src/ui/header.tsx  # extra phone number in the header bar\n",
		);
		commitAll(fork, "allowlisted core edit");
		const ok = runNode(DRIFT, fork);
		expect(ok.status).toBe(0);
		expect(ok.out).toContain("allowlisted: extra phone number in the header bar");

		write(fork, "src/site/core-drift-allow.txt", "src/ui/header.tsx\n");
		commitAll(fork, "reason removed");
		const bad = runNode(DRIFT, fork);
		expect(bad.status).toBe(1);
		expect(bad.out).toContain("has no reason");
	});

	it("allows site dependencies added to package.json (and the lockfile), not bumps of template ones", () => {
		write(fork, "package.json", pkg({ alpha: "1.0.0", zeta: "1.0.0", zustand: "5.0.0" }));
		write(fork, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n# zustand\n");
		commitAll(fork, "site dep");
		const ok = runNode(DRIFT, fork);
		expect(ok.status).toBe(0);
		expect(ok.out).toContain("+zustand@5.0.0");

		write(fork, "package.json", pkg({ alpha: "2.0.0", zeta: "1.0.0", zustand: "5.0.0" }));
		commitAll(fork, "bump template dep");
		const bad = runNode(DRIFT, fork);
		expect(bad.status).toBe(1);
		expect(bad.out).toContain("alpha 1.0.0 -> 2.0.0");
	});

	it("warns about new static files outside the site layer, failing only with --strict", () => {
		write(fork, "public/google1234.html", "google-site-verification\n");
		commitAll(fork, "extra file");
		const r = runNode(DRIFT, fork);
		expect(r.status).toBe(0);
		expect(r.out).toContain("new file outside the site layer");
		expect(runNode(DRIFT, fork, "--strict").status).toBe(1);
	});

	it("fails on new code/config files outside the site layer (src/, scripts/, workflows, root)", () => {
		for (const file of ["src/proxy.ts", "scripts/x.mjs", ".github/workflows/deploy.yml", "wrangler.jsonc"]) {
			write(fork, file, "x\n");
		}
		write(fork, "NOTES.md", "shop notes\n");
		commitAll(fork, "new files");
		const r = runNode(DRIFT, fork);
		expect(r.status).toBe(1);
		for (const file of ["src/proxy.ts", "scripts/x.mjs", ".github/workflows/deploy.yml", "wrangler.jsonc"]) {
			expect(r.out).toMatch(
				new RegExp(`CORE DRIFT[\\s\\S]*A ${file.replace(/\./g, "\\.")} — new code/config file`),
			);
		}
		expect(r.out).toMatch(/WARNINGS[\s\S]*A NOTES\.md/);
	});

	it("exits 2 with guidance when the template ref is missing", () => {
		const r = runNode(DRIFT, fork, "--base", "nope/main");
		expect(r.status).toBe(2);
		expect(r.out).toContain("git remote add template");
	});
});

describe("site:update", SLOW, () => {
	it("merges a template core change cleanly into a fork with site customizations", () => {
		write(fork, "src/site/config.ts", "export default { id: 'shop' };\n");
		commitAll(fork, "site customization");
		write(tpl, "src/lib/core.ts", "export const core = 2;\n");
		write(tpl, "docs/site-template/workflows/site-drift.yml", "name: drift v2\n");
		commitAll(tpl, "template v2: core change");

		const r = runNode(UPDATE, fork, "--no-verify");
		expect(r.status, r.out).toBe(0);
		expect(r.out).toMatch(
			/Fork workflow templates changed[\s\S]*docs\/site-template\/workflows\/site-drift\.yml/,
		);
		expect(fs.readFileSync(path.join(fork, "src/lib/core.ts"), "utf8")).toContain("core = 2");
		expect(fs.readFileSync(path.join(fork, "src/site/config.ts"), "utf8")).toContain("shop");
		expect(git(fork, "log", "-1", "--format=%s")).toContain("merge template template/main");
		expect(runNode(DRIFT, fork).status).toBe(0);
	});

	it("auto-resolves package.json/lockfile and site-layer conflicts", () => {
		write(fork, "package.json", pkg({ alpha: "1.0.0", zeta: "1.0.0", zustand: "5.0.0" }));
		write(fork, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n# fork\n");
		write(fork, "src/site/config.ts", "export default { id: 'shop' };\n");
		commitAll(fork, "site dep + config");
		write(tpl, "package.json", pkg({ alpha: "1.1.0", zeta: "1.0.1" }));
		write(tpl, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n# template\n");
		write(tpl, "src/site/config.ts", "export default { changedByTemplate: true };\n");
		commitAll(tpl, "template v2: bumps + (forbidden) site edit");

		const r = runNode(UPDATE, fork, "--no-verify");
		expect(r.status, r.out).toBe(0);
		const merged = JSON.parse(fs.readFileSync(path.join(fork, "package.json"), "utf8")) as {
			dependencies: Record<string, string>;
		};
		expect(merged.dependencies).toEqual({ alpha: "1.1.0", zeta: "1.0.1", zustand: "5.0.0" });
		expect(fs.readFileSync(path.join(fork, "pnpm-lock.yaml"), "utf8")).toContain("# template");
		expect(fs.readFileSync(path.join(fork, "src/site/config.ts"), "utf8")).toContain("shop");
		expect(r.out).toContain("three-way JSON merge");
	});

	it("stops with the merge open when a core file conflicts", () => {
		write(fork, "src/ui/header.tsx", "export const Header = 'fork';\n");
		commitAll(fork, "fork edits core");
		write(tpl, "src/ui/header.tsx", "export const Header = 'template';\n");
		commitAll(tpl, "template edits the same core file");

		const r = runNode(UPDATE, fork, "--no-verify");
		expect(r.status).toBe(1);
		expect(r.out).toContain("src/ui/header.tsx");
		expect(fs.existsSync(path.join(fork, ".git", "MERGE_HEAD"))).toBe(true);
	});

	it("reports up to date when there is nothing to merge", () => {
		const r = runNode(UPDATE, fork, "--no-verify");
		expect(r.status).toBe(0);
		expect(r.out).toContain("Already up to date");
	});

	it("adopts a copied shop with no shared history (template wins, report lists what to port)", () => {
		const copy = path.join(dir, "copy");
		fs.mkdirSync(copy);
		git(copy, "init", "-q", "-b", "main");
		git(copy, "config", "core.autocrlf", "false");
		write(copy, "src/ui/header.tsx", "export const Header = 'copied + customized';\n");
		write(copy, "src/ui/bouquet/builder.tsx", "export const Builder = 1;\n");
		write(copy, "package.json", pkg({ alpha: "0.9.0", "next-themes": "0.4.0" }));
		write(copy, "src/app/icon.png", "png-shop\n");
		commitAll(copy, "copied shop");
		git(copy, "remote", "add", "template", tpl);

		expect(runNode(UPDATE, copy, "--no-verify").status).toBe(2);
		const r = runNode(UPDATE, copy, "--adopt");
		expect(r.out).toContain("Adoption report");
		expect(r.out).toContain("`src/ui/header.tsx`");
		expect(r.out).toContain("`src/ui/bouquet/builder.tsx`");
		expect(r.out).toContain("+next-themes@0.4.0");
		expect(fs.readFileSync(path.join(copy, "src/ui/header.tsx"), "utf8")).toContain("Header = 1");
		// Brand assets stay the shop's.
		expect(fs.readFileSync(path.join(copy, "src/app/icon.png"), "utf8")).toBe("png-shop\n");
		expect(r.out).not.toMatch(/replaced[\s\S]*`src\/app\/icon\.png`[\s\S]*shop-only/);
		// From now on the shop shares history with the template.
		expect(runNode(DRIFT, copy).status).not.toBe(2);
	});
});
