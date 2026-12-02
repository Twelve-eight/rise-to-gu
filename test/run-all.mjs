#!/usr/bin/env node
// Unified offline zero-asset test runner for the bidirectional MHGU <-> MHRS toolkit (v1.3.0).
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const suites = [
  ["mtf-gu/rise-to-gu.selftest.mjs", []],
  ["mtf-gu/ctc-sbc.selftest.mjs", []],
  ["mtf-gu/arc-lmt-moddiff.selftest.mjs", []],
  ["mtf-gu/player-combat.selftest.mjs", []],
  ["mtf-gu/gui-mss.selftest.mjs", []],
  ["mtf-gu/nro.selftest.mjs", []],
  ["mtf-gu/arm32-static-index.selftest.mjs", []],
  ["re-rise/newem/quest-text-wrap.mjs", ["--selftest"]],
  ["re-rise/newem/backup-steam-delta.mjs", ["--selftest"]],
  ["re-rise/audit/clip-contract-normalize.mjs", ["--selftest"]],
  ["test/re-rise-smoke.mjs", []],
  ["test/audit-6d-selftest.mjs", []],
];

let passed = 0;
for (const [script, args] of suites) {
  const full = path.join(ROOT, script);
  console.log(`\n=== Running ${script} ${args.join(" ")} ===`.trimEnd());
  execFileSync(process.execPath, [full, ...args], { stdio: "inherit", cwd: ROOT });
  passed++;
}
console.log(`\nALL ${passed}/${suites.length} OFFLINE CLEAN-ROOM SUITES PASSED`);
