#!/usr/bin/env node
// Static auditor for REFramework Lua scripts.
// Catches known silent-failure patterns:
//   1. `hook_ok` / treating `sdk.hook(...) == nil` as failure (sdk.hook returns nil on success).
//   2. Calling `:call(` / `:get_field(` on raw post-hook `retval` without `sdk.to_managed_object(retval)`.
//   3. Single-overload `get_method("makeQuestList_Normal")` (has 2 overloads in Rise; must use `get_methods()`).
//
// Zero external dependencies, zero hardcoded paths.
//
// Usage:
//   node re-rise/audit/audit-lua-hooks.mjs --selftest
//   node re-rise/audit/audit-lua-hooks.mjs <file-or-dir> [...]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function auditText(fileLabel, text) {
  const lines = text.split(/\r?\n/);
  const issues = [];

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const trimmed = ln.trim();
    if (trimmed.startsWith("--")) continue;

    // Rule 1: sdk.hook return value checked for nil / truthiness / HookId 0
    if (/\blocal\s+\w+\s*=\s*sdk\.hook\s*\(/.test(ln) || /\bhook_ok\s*\(/.test(ln)) {
      issues.push({
        file: fileLabel,
        line: i + 1,
        rule: "SDK_HOOK_RETVAL_CHECK",
        detail: `sdk.hook() returns nil on success; checking return value causes false-negative failure: ${trimmed}`,
      });
    }

    // Rule 2: single-overload get_method("makeQuestList_Normal")
    if (/get_method\s*\(\s*["']makeQuestList_Normal["']\s*\)/.test(ln)) {
      issues.push({
        file: fileLabel,
        line: i + 1,
        rule: "SINGLE_OVERLOAD_MAKE_QUEST_LIST",
        detail: `makeQuestList_Normal has 2 overloads; iterate get_methods() instead of get_method(): ${trimmed}`,
      });
    }

    // Rule 3: post-hook calling :call/:get_field directly on raw `retval` without sdk.to_managed_object
    if (/\bretval\s*:\s*(call|get_field|set_field|get_size|get_element)\s*\(/.test(ln)) {
      issues.push({
        file: fileLabel,
        line: i + 1,
        rule: "RAW_RETVAL_DEREF",
        detail: `post-hook retval is a raw pointer (void*); wrap with sdk.to_managed_object(retval) first: ${trimmed}`,
      });
    }
  }
  return issues;
}

export function collectLuaFiles(target, out = []) {
  if (!fs.existsSync(target)) throw new Error(`Path not found: ${target}`);
  const st = fs.statSync(target);
  if (st.isFile()) {
    if (target.endsWith(".lua")) out.push(target);
    return out;
  }
  for (const e of fs.readdirSync(target, { withFileTypes: true })) {
    const p = path.join(target, e.name);
    if (e.isDirectory()) collectLuaFiles(p, out);
    else if (e.name.endsWith(".lua")) out.push(p);
  }
  return out;
}

export function runSelftest() {
  const badSample = [
    'local m = td:get_method("makeQuestList_Normal")',
    'local id = sdk.hook(m, function(args) end, function(retval) retval:call("Add", 1); return retval end)',
    'if hook_ok(id) then end',
  ].join("\n");
  const badIssues = auditText("<synthetic-bad>", badSample);
  const badRules = new Set(badIssues.map((x) => x.rule));
  const mustFailOk =
    badRules.has("SDK_HOOK_RETVAL_CHECK") &&
    badRules.has("SINGLE_OVERLOAD_MAKE_QUEST_LIST") &&
    badRules.has("RAW_RETVAL_DEREF");

  const goodSample = [
    'for _, m in ipairs(td:get_methods()) do',
    '  if m:get_name() == "makeQuestList_Normal" then',
    '    sdk.hook(m, function(args) end, function(retval) local obj = sdk.to_managed_object(retval); if obj then obj:call("Add", 1) end; return retval end)',
    '  end',
    'end',
  ].join("\n");
  const goodIssues = auditText("<synthetic-good>", goodSample);
  const mustPassOk = goodIssues.length === 0;

  if (!mustFailOk || !mustPassOk) {
    throw new Error(`SELFTEST FAIL: mustFailOk=${mustFailOk} (${[...badRules].join(",")}), mustPassOk=${mustPassOk} (${goodIssues.length})`);
  }
  console.log(`SELFTEST PASS: bad=3/3 caught (${[...badRules].join(",")}), good=0 issues`);
  return true;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.error("Usage: audit-lua-hooks.mjs --selftest | <file-or-dir> [...]");
    process.exit(2);
  }
  if (args.includes("--selftest")) {
    runSelftest();
  } else {
    const files = [];
    for (const a of args) collectLuaFiles(a, files);
    const allIssues = [];
    for (const f of files) {
      allIssues.push(...auditText(f, fs.readFileSync(f, "utf8")));
    }
    if (allIssues.length > 0) {
      for (const iss of allIssues) {
        console.error(`FAIL [${iss.rule}] ${iss.file}:${iss.line} - ${iss.detail}`);
      }
      console.error(`AUDIT FAILED: ${allIssues.length} issue(s) across ${files.length} file(s)`);
      process.exit(1);
    }
    console.log(`AUDIT PASS: 0 issues across ${files.length} Lua file(s)`);
  }
}
