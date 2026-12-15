import { describe, expect, it } from "vitest";
import { diffPackageJson, mergePackageJson } from "../../scripts/site/lib/package-json.mjs";
import { globToRegExp, isBrandAsset, isSiteOwned } from "../../scripts/site/lib/site-paths.mjs";

const json = (value: unknown) => `${JSON.stringify(value, null, "\t")}\n`;

describe("mergePackageJson (site:update conflict resolver)", () => {
	const base = { name: "x", scripts: { dev: "next dev" }, dependencies: { a: "1.0.0", c: "1.0.0" } };

	it("combines template bumps with site additions and keeps deps sorted", () => {
		const ours = { ...base, dependencies: { ...base.dependencies, b: "2.0.0" } };
		const theirs = {
			...base,
			scripts: { dev: "next dev", "site:drift": "node x" },
			dependencies: { a: "1.1.0", c: "1.0.0" },
		};
		const { text, conflicts } = mergePackageJson(json(base), json(ours), json(theirs));
		expect(conflicts).toEqual([]);
		const merged = JSON.parse(text!) as typeof theirs;
		expect(merged.dependencies).toEqual({ a: "1.1.0", b: "2.0.0", c: "1.0.0" });
		expect(Object.keys(merged.dependencies)).toEqual(["a", "b", "c"]);
		expect(merged.scripts).toEqual({ dev: "next dev", "site:drift": "node x" });
	});

	it("takes a template removal when the fork did not touch the entry", () => {
		const theirs = { ...base, dependencies: { a: "1.0.0" } };
		const { text } = mergePackageJson(json(base), json(base), json(theirs));
		expect((JSON.parse(text!) as { dependencies: unknown }).dependencies).toEqual({ a: "1.0.0" });
	});

	it("reports a conflict when both sides changed the same entry differently", () => {
		const ours = { ...base, dependencies: { ...base.dependencies, a: "1.2.0" } };
		const theirs = { ...base, dependencies: { ...base.dependencies, a: "1.1.0" } };
		const { text, conflicts } = mergePackageJson(json(base), json(ours), json(theirs));
		expect(text).toBeNull();
		expect(conflicts).toEqual(["dependencies.a"]);
	});
});

describe("diffPackageJson (site:drift)", () => {
	it("separates site additions from changes to template entries", () => {
		const template = { name: "x", dependencies: { a: "1.0.0" }, scripts: { dev: "d" } };
		expect(diffPackageJson(template, { ...template, dependencies: { a: "1.0.0", z: "1.0.0" } })).toEqual({
			additions: ["dependencies: +z@1.0.0"],
			changes: [],
		});
		expect(diffPackageJson(template, { ...template, name: "shop" }).changes).toEqual(["name: changed"]);
		expect(diffPackageJson(template, { ...template, scripts: { dev: "other" } }).changes).toEqual([
			"scripts: dev d -> other",
		]);
	});

	it("treats added hook scripts (pre/post of an existing script, lifecycle) as changes, not additions", () => {
		const template = { name: "x", scripts: { dev: "d", build: "b" } };
		const withScripts = (extra: Record<string, string>) =>
			diffPackageJson(template, { ...template, scripts: { ...template.scripts, ...extra } });
		expect(withScripts({ prebuild: "x" }).changes).toEqual([
			"scripts: +prebuild (hooks into an existing script / lifecycle)",
		]);
		expect(withScripts({ postinstall: "x" }).changes).toHaveLength(1);
		expect(withScripts({ prepare: "x" }).changes).toHaveLength(1);
		// "preview" is not a hook (no "view" script), "bouquet:seed" is a plain addition.
		expect(withScripts({ preview: "x", "bouquet:seed": "y" })).toEqual({
			additions: ["scripts: +preview@x", "scripts: +bouquet:seed@y"],
			changes: [],
		});
	});
});

describe("site path rules", () => {
	it("knows the site layer, route groups and brand assets", () => {
		expect(isSiteOwned("src/site/components/hero.tsx")).toBe(true);
		expect(isSiteOwned("public/site/logo.png")).toBe(true);
		expect(isSiteOwned("src/app/[channel]/(main)/(site)/aplikace/page.tsx")).toBe(true);
		expect(isSiteOwned("src/app/(site)/api/flowers/route.ts")).toBe(true);
		expect(isSiteOwned("src/app/[channel]/(site-landing)/promo/page.tsx")).toBe(true);
		expect(isSiteOwned(".github/workflows/site-drift.yml")).toBe(true);
		expect(isSiteOwned("src/app/[channel]/(main)/page.tsx")).toBe(false);
		expect(isSiteOwned("src/lib/site/config.ts")).toBe(false);
		expect(isSiteOwned("src/siteX/a.ts")).toBe(false);
		expect(isBrandAsset("src/app/icon.png")).toBe(true);
		expect(isBrandAsset("public/favicon-32x32.png")).toBe(true);
		expect(isBrandAsset("public/logo.svg")).toBe(false);
	});

	it("matches globs like git pathspecs", () => {
		expect(globToRegExp("src/**/*.ts").test("src/a/b/c.ts")).toBe(true);
		expect(globToRegExp("src/**/*.ts").test("src/c.ts")).toBe(true);
		expect(globToRegExp("src/*.ts").test("src/a/c.ts")).toBe(false);
		expect(globToRegExp("next.config.js").test("next.config.jsx")).toBe(false);
	});
});
