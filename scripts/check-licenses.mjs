#!/usr/bin/env node
// License gate for installed dependencies (prod + dev), based on
// `pnpm licenses list --json`. Replaces Saleor's internal license action,
// whose pinned cdxgen cannot parse pnpm 11+ multi-document lockfiles.
//
// Rules (same intent as the previous grant rules):
//   - LGPL is allowed,
//   - any other GPL family license (GPL, AGPL) is denied,
//   - proprietary / UNLICENSED is denied,
//   - unknown licenses are reported as warnings, not failures.
// Exceptions: package names listed in ALLOW below, with a reason.
import { execFileSync } from "node:child_process";

const ALLOW = {
	// "package-name": "reason",
};

const raw = process.argv[2]
	? (await import("node:fs")).readFileSync(process.argv[2], "utf8")
	: execFileSync("pnpm", ["licenses", "list", "--json"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const byLicense = JSON.parse(raw);

const denied = [];
const unknown = [];
const counts = [];
for (const [license, pkgs] of Object.entries(byLicense)) {
	counts.push(`${String(pkgs.length).padStart(5)}  ${license}`);
	const l = license.toLowerCase();
	const isGpl = /\b(a)?gpl/.test(l) && !/\blgpl/.test(l);
	const isProprietary = /proprietary|unlicensed/.test(l);
	const isUnknown = l === "unknown" || l === "";
	for (const p of pkgs) {
		if (ALLOW[p.name]) continue;
		const id = `${p.name}@${(p.versions ?? []).join(",")} (${license})`;
		if (isGpl || isProprietary) denied.push(id);
		else if (isUnknown) unknown.push(id);
	}
}

console.log("Licenses in the dependency tree:\n" + counts.sort().join("\n"));
for (const u of unknown) console.log(`::warning::Unknown license: ${u}`);
if (denied.length) {
	for (const d of denied) console.log(`::error::Denied license: ${d}`);
	console.error(
		`\n${denied.length} package(s) with a denied license. Add a justified ALLOW entry or replace the dependency.`,
	);
	process.exit(1);
}
console.log(`\nOK: no denied licenses (${unknown.length} unknown).`);
