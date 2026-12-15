#!/usr/bin/env node
/**
 * Compare a UCP conformance run with the accepted baseline.
 *
 *   node scripts/ucp-conformance/check-results.mjs <runner-log> <version> [platform]
 *
 * Reads the `FAIL:` / `ERROR:` lines the upstream runner prints and the
 * entries for `<version>` (or `<version>+<platform>`) in
 * `expected-failures.json` next to this script. Exits 1 when a test fails
 * that the baseline doesn't list (a regression), or when the log has no test
 * summary (the run itself broke). A listed test that now passes is reported
 * so the baseline can shrink, without failing the job.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [logPath, version, platform] = process.argv.slice(2);
if (!logPath || !version) {
	console.error("usage: check-results.mjs <runner-log> <version> [platform]");
	process.exit(2);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const baseline = JSON.parse(readFileSync(path.join(here, "expected-failures.json"), "utf8"));
const key = platform ? `${version}+${platform}` : version;
const expected = new Map(Object.entries(baseline[key] ?? {}));

const log = readFileSync(logPath, "utf8");
if (!/^Ran \d+ tests? in /m.test(log)) {
	console.error(`${logPath}: no test summary; the conformance run did not complete`);
	process.exit(1);
}

const failed = new Set();
for (const match of log.matchAll(/^(?:FAIL|ERROR): \S+ \(([^)]+)\)/gm)) failed.add(match[1]);

const unexpected = [...failed].filter((id) => !expected.has(id)).sort();
const fixed = [...expected.keys()].filter((id) => !failed.has(id)).sort();

console.log(`UCP conformance ${key}: ${failed.size} failing, ${expected.size} in the baseline`);
for (const id of [...failed].filter((id) => expected.has(id)).sort()) {
	console.log(`  expected  ${id} — ${expected.get(id)}`);
}
for (const id of fixed) console.log(`  now passes (drop it from expected-failures.json): ${id}`);
for (const id of unexpected) console.log(`  REGRESSION ${id}`);
process.exit(unexpected.length > 0 ? 1 : 0);
