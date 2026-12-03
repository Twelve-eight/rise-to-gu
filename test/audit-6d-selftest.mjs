#!/usr/bin/env node
// Comprehensive zero-retail-asset offline unit tests for the v1.3.1 6-dimension audit suite,
// CLIP contract normalizer, RCOL agj=0x40 & base-damage audit, Lua 5.3 AST auditor,
// Switch NRO0/ARM32 indexers, and clean-room repository hygiene guard.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  parseChain48,
  patchChain48Gravity,
  buildSyntheticChain48,
} from "../re-rise/audit/chain48.mjs";
import { auditText, runSelftest as runLuaSelftest } from "../re-rise/audit/audit-lua-hooks.mjs";
import {
  evalLbsVertexY,
  evalLbsVertexPos,
  computeCogYDerivatives,
  computeSeamContinuity,
  runSelfTest as runKinematicsSelftest,
} from "../re-rise/audit/kinematics-lbs-audit.mjs";
import {
  evaluateEpvClosureGraph,
  resolveShellIdToIndex,
  resolvePackingAndIndex,
  findCompanionShells,
  auditMotlistClipContracts,
  auditRcolBaseDamage,
  buildSyntheticRcol20,
  runSelftest as runEpvSelftest,
} from "../re-rise/audit/shell-epv-closure-gate.mjs";
import {
  profileFromPositions,
  reconcileSlotHitboxes,
  parseGuAttackTsvText,
  parseGuArmCallGraphText,
  runSelfTest as runHitboxSelftest,
} from "../re-rise/audit/hitbox-reconcile.mjs";
import {
  normalizeMotlistClipContracts,
  buildSyntheticMotlist528,
  buildSyntheticTrackIR,
  runSelftest as runClipNormSelftest,
} from "../re-rise/audit/clip-contract-normalize.mjs";
import { readRcol, writeRcol } from "../re-rise/vendor/rcol.mjs";
import {
  integrateRootYaw,
  applyTailFloorClamp,
  qnorm,
  qrot,
} from "../re-rise/port/retarget-x.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS [${passed}] ${name}`);
}

// ---------------------------------------------------------------------------
// 1. chain48.mjs: 112 B Group stride + skipped settingID [0,1,2,4,5,6] + 4B patch
// ---------------------------------------------------------------------------
await test("chain48: 112B stride + skipped settingID [0,1,2,4,5,6] wrong/right 4B patch", () => {
  const bones = ["Root", "Tail_00", "Tail_fur_vib_03", "L_Arm_fur_vib_01", "R_Arm_fur_vib_01"];
  const parentFn = (i) => (i === 2 ? 1 : i > 0 ? 0 : -1);
  const buf = buildSyntheticChain48({
    modelColCount: 0,
    settings: [
      { id: 0, gy: -1.0 },
      { id: 1, gy: -1.5 },
      { id: 2, gy: -2.0 },
      { id: 4, gy: -3.0 },
      { id: 5, gy: -9.8 },
      { id: 6, gy: -9.8 },
    ],
    groups: [
      { settingId: 5, nodeCount: 4, termBone: "Tail_fur_vib_03" },
      { settingId: 6, nodeCount: 3, termBone: "L_Arm_fur_vib_01" },
      { settingId: 6, nodeCount: 3, termBone: "R_Arm_fur_vib_01" },
    ],
  });

  const parsed = parseChain48(buf, bones, parentFn);
  assert.equal(parsed.groups.length, 3);
  assert.deepEqual(parsed.settings.map((s) => s.id), [0, 1, 2, 4, 5, 6]);
  assert.equal(parsed.tailGravityRisks.length, 1);
  assert.equal(parsed.tailGravityRisks[0].settingId, 5);
  assert.equal(parsed.tailGravityRisks[0].settingIndex, 4);

  const wrong = patchChain48Gravity(buf, { settingIds: [6], gy: 0, meshBoneNames: bones, meshParentFn: parentFn });
  assert.equal(wrong.changedBytes, 4);
  assert.equal(wrong.after.tailGravityRisks.length, 1);
  assert.equal(wrong.after.groups[1].gravity[1], 0);

  const right = patchChain48Gravity(buf, { tailOnly: true, gy: 0, meshBoneNames: bones, meshParentFn: parentFn });
  assert.equal(right.changedBytes, 4);
  assert.equal(right.buffer.length, buf.length);
  assert.equal(right.after.tailGravityRisks.length, 0);
  assert.equal(right.after.groups[0].gravity[1], 0);
  assert.ok(Math.abs(right.after.groups[1].gravity[1] - -9.8) < 0.01);

  assert.throws(() => patchChain48Gravity(buf, { tailOnly: true, gy: "abc", meshBoneNames: bones, meshParentFn: parentFn }));
  assert.throws(() => patchChain48Gravity(buf, { tailOnly: true, gy: Number.NaN, meshBoneNames: bones, meshParentFn: parentFn }));
  assert.throws(() => patchChain48Gravity(buf, { tailOnly: true, gy: Number.POSITIVE_INFINITY, meshBoneNames: bones, meshParentFn: parentFn }));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "chain48-guard-"));
  try {
    const inFile = path.join(tmpDir, "in.chain.48");
    const outFile = path.join(tmpDir, "out.chain.48");
    fs.writeFileSync(inFile, buf);
    const badCli = spawnSync(
      process.execPath,
      [path.join(ROOT, "re-rise/audit/chain48.mjs"), "patch", inFile, outFile, "--tail-only", "--gy", "abc", "--bones", bones.join(",")],
      { encoding: "utf8" },
    );
    assert.notEqual(badCli.status, 0, "CLI patch with --gy abc must exit non-zero");
    assert.equal(fs.existsSync(outFile), false, "CLI patch must not write output on invalid --gy");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const cliOut = execFileSync(process.execPath, [path.join(ROOT, "re-rise/audit/chain48.mjs"), "--selftest"], { encoding: "utf8" });
  assert.match(cliOut, /SELFTEST PASS/);
});

// ---------------------------------------------------------------------------
// 2. audit-lua-hooks.mjs: zero-dep Lua 5.3 AST + call graph + forward refs + :add_ref_permanent()
// ---------------------------------------------------------------------------
await test("audit-lua-hooks: Lua 5.3 AST --selftest & all 5 rules + syntax/CLI fail-closed + 0 false positives", () => {
  const apiSelf = runLuaSelftest({ silent: true });
  assert.equal(apiSelf.ok, true);
  assert.equal(apiSelf.engine, "lua53-ast");
  assert.equal(apiSelf.passed, 76, `expected 76 AST selftest checks, got ${apiSelf.passed}`);

  const auditCli = path.join(ROOT, "re-rise/audit/audit-lua-hooks.mjs");
  const cliOut = execFileSync(process.execPath, [auditCli, "--selftest"], { encoding: "utf8" });
  assert.match(cliOut, /SELFTEST PASS:.*engine=lua53-ast/);

  // Fail-closed CLI on empty directory and missing path (exit code 2)
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-lua-empty-"));
  try {
    const emptyRes = spawnSync(process.execPath, [auditCli, emptyDir], { encoding: "utf8" });
    assert.equal(emptyRes.status, 2, `empty dir must exit 2, got ${emptyRes.status}`);
    assert.match(emptyRes.stderr, /AUDIT FAILED: 0 Lua file\(s\) found/);

    const missingPath = path.join(emptyDir, "does-not-exist.lua");
    const missRes = spawnSync(process.execPath, [auditCli, missingPath], { encoding: "utf8" });
    assert.equal(missRes.status, 2, `missing path must exit 2, got ${missRes.status}`);
    assert.match(missRes.stderr, /AUDIT ERROR: Path not found:/);
    assert.doesNotMatch(missRes.stderr, /at collectLuaFiles/, "missing path must not leak uncaught stack trace");
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }

  const bad = [
    'local m = td:get_method("makeQuestList_Normal")',
    'local function lazy_alloc() return sdk.create_managed_string("inside_hook"):add_ref_permanent() end',
    'local h = sdk.hook(m, function() lazy_alloc() end, function(retval) return retval:get_field("_id") end)',
    'if hook_ok(h) then end',
    'local s = sdk.create_managed_string("unpinned")',
  ].join("\n");
  const badRules = new Set(auditText("bad.lua", bad).map((x) => x.rule));
  assert.ok(badRules.has("SDK_HOOK_RETVAL_CHECK"));
  assert.ok(badRules.has("SINGLE_OVERLOAD_MAKE_QUEST_LIST"));
  assert.ok(badRules.has("RAW_RETVAL_DEREF"));
  assert.ok(badRules.has("MANAGED_STRING_NO_PERM_REF"));
  assert.ok(badRules.has("HOOK_LAZY_MANAGED_STRING"));

  const synErr = auditText("broken.lua", "local function broken(");
  assert.ok(synErr.some((x) => x.rule === "LUA_SYNTAX_ERROR"), "syntax error must fail closed");

  const clean = [
    '-- comment mentioning hook_ok(x) and get_method("makeQuestList_Normal") is ignored',
    'local s = sdk.create_managed_string("pinned"):add_ref_permanent()',
    'for _, m in ipairs(td:get_methods()) do',
    '  if m:get_name() == "makeQuestList_Normal" then',
    '    sdk.hook(m, nil, function(retval) local o = sdk.to_managed_object(retval); if o then o:call("Add", s) end; return retval end)',
    '  end',
    'end',
  ].join("\n");
  assert.equal(auditText("clean.lua", clean).length, 0);
});

// ---------------------------------------------------------------------------
// 3. kinematics-lbs-audit.mjs: 8-weight LBS + WorldCogY + seamAng + wing LBS + --selftest
// ---------------------------------------------------------------------------
await test("kinematics-lbs-audit: 8-weight LBS, WorldCogY derivatives, seam continuity & --selftest", () => {
  const s45 = Math.SQRT1_2;
  const rotX90 = [s45, 0, 0, s45];
  const WQ = new Map();
  const WP = new Map();
  const infls = [];
  for (let i = 0; i < 8; i++) {
    const name = `Tail_0${i}`;
    WQ.set(name, i < 4 ? [0, 0, 0, 1] : rotX90);
    WP.set(name, [0, 0.2, -i * 0.5]);
    infls.push({ name, w: 0.125, pLocal: [0, -1.0, 0] });
  }
  const lbsY = evalLbsVertexY(infls, WQ, WP);
  assert.ok(Math.abs(lbsY - -0.30) < 1e-6, `expected -0.30, got ${lbsY}`);
  const lbsPos = evalLbsVertexPos(infls, WQ, WP);
  assert.ok(Math.abs(lbsPos[1] - -0.30) < 1e-6);

  const cogDeriv = computeCogYDerivatives([1.0, 1.0, 1.8, 1.0, 1.0]);
  assert.ok(cogDeriv.maxD1 > 0.7 && cogDeriv.revSpike24 > 0.7, "WorldCogY spike must be detected");

  const seamOk = computeSeamContinuity(
    { endPos: [0, 1.5, 0], endQ: [0, 0, 0, 1] },
    { startPos: [0, 1.55, 0], startQ: [0, 0, 0, 1] },
  );
  assert.ok(seamOk.seamY < 0.1 && seamOk.seamAng < 1.0);

  assert.equal(runKinematicsSelftest(), true);
  const out = execFileSync(process.execPath, [path.join(ROOT, "re-rise/audit/kinematics-lbs-audit.mjs"), "--selftest"], { encoding: "utf8" });
  assert.match(out, /SELFTEST PASS/);
});

// ---------------------------------------------------------------------------
// 4. shell-epv-closure-gate.mjs + vendor/rcol.mjs agj=0x40 + .rcol.20 base damage
// ---------------------------------------------------------------------------
await test("shell-epv-closure-gate & vendor/rcol: closure, Bank-7000, CLIP+0x24, agj=0x40 & _BaseDamage", () => {
  assert.equal(resolveShellIdToIndex(2, "2", 6, ["a.pfb", "b.pfb", "c.pfb"]).index, 2);
  assert.equal(resolveShellIdToIndex(0, "Max", 13, ["a.pfb"]).sentinel, "max");
  const p7000 = resolvePackingAndIndex(
    { orig: ["o0.pfb"], nushi: ["n0.pfb", "n1.pfb"], rare: [], sub: [], special: [] },
    { shellIdRaw: 7001, shellIdText: "7001", shellIdType: 6 },
    "snow.shell.Em002_07ShellManager",
  );
  assert.equal(p7000.packingName, "_NushiShellPacking");
  assert.equal(p7000.idxRes.index, 1);

  const mgr = { infos: new Map([["001", { orig: ["enemy/em001/highpowerexplode.pfb", "enemy/em001/other.pfb"], nushi: [] }]]) };
  const comps = findCompanionShells(mgr, "000", "enemy/em001/highpowerfireball.pfb");
  assert.equal(comps.length, 1);
  assert.equal(comps[0].shellNum, "001");

  // Direct vendor/rcol.mjs agj=0x40 (56B rest preservation) + version < 2 round-trip
  const synthRcol = buildSyntheticRcol20({
    agjCount: 3,
    shapeRadius: 1.5,
    rows: [{ id: 11, name: "TailSwipe", baseDamage: 72, power: 45 }],
  });
  const parsedRcol = readRcol(synthRcol.buf);
  assert.equal(parsedRcol.header.version, 1);
  assert.equal(parsedRcol.agj.length, 3);
  assert.equal(parsedRcol.agj[2].rest.length, 0x38);
  const rebuiltRcol = writeRcol(parsedRcol);
  assert.equal(Buffer.compare(synthRcol.buf, rebuiltRcol), 0, "rcol.mjs agj=0x40 round-trip must be byte-identical");

  // Null string offset (0) must stay 0 when container grows (strDelta > 0), never 0 + strDelta
  const grownModel = readRcol(synthRcol.buf);
  grownModel.shapes[0].jointBOff = 0;
  grownModel.shapes[0].jointB = null;
  grownModel.rszBytes = Buffer.concat([grownModel.rszBytes, Buffer.alloc(16)]);
  const grownBuf = writeRcol(grownModel);
  const reparsedGrown = readRcol(grownBuf);
  assert.equal(reparsedGrown.shapes[0].jointBOff, 0, "NULL jointBOff=0 must stay 0 after strDelta > 0");
  assert.throws(() => readRcol(Buffer.alloc(2)), /truncated buffer/);

  const rAudit = auditRcolBaseDamage(synthRcol.buf, synthRcol.dump, { requiredIds: [11], minBaseDamage: 1, maxBaseDamage: 200 });
  assert.equal(rAudit.ok, true);

  assert.equal(runEpvSelftest(), true);
  const out = execFileSync(process.execPath, [path.join(ROOT, "re-rise/audit/shell-epv-closure-gate.mjs"), "--selftest"], { encoding: "utf8" });
  assert.match(out, /SELFTEST PASS/);

  // Explicit positive/negative controls for broken shell routing
  const baseEv = [{
    motlist: "em001_03_02.motlist.528",
    slotId: 30010,
    trackClass: "snow.enemy.Em001_00_CreateEmShell000Track",
    trackEm: "em001",
    trackVar: "00",
    shellNum: "000",
    shellIdRaw: 0,
    shellIdText: "0",
    shellIdType: 6,
  }];
  const validMgrs = new Map([[
    "snow.shell.Em001_07ShellManager",
    { className: "snow.shell.Em001_07ShellManager", infos: new Map([["000", { orig: ["enemy/em001/03/shell/fire.pfb"], nushi: [] }]]) },
  ]]);
  const okRes = evaluateEpvClosureGraph({
    em: "em001", variant: "03", managers: validMgrs, shellEvents: baseEv,
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: () => ({ ok: true, epvcs: ["vfx/epv_em001/epvc_em001_03.pfb"], effectRequests: [{ userRel: "u.user.2", containerID: 1, elementID: 2 }] }),
    loadEpvChain: () => ({ ok: true, containers: new Map([[1, { elements: new Map([[2, { id: 2, efx: ["a.efx"] }]]) }]]) }),
    hasEfx: () => ({ ok: true }),
  });
  assert.equal(okRes.ok, true);

  const missMgr = evaluateEpvClosureGraph({
    em: "em001", variant: "03", managers: new Map(), shellEvents: baseEv,
    hostEpvcs: [], loadShell: () => ({ ok: false }), loadEpvChain: () => ({ ok: false }), hasEfx: () => ({ ok: false }),
  });
  assert.equal(missMgr.ok, false);
  assert.ok(missMgr.failures.some((f) => f.code === "MISSING_SHELL_MANAGER"));
});

// ---------------------------------------------------------------------------
// 5. hitbox-reconcile.mjs: H0a/H0b ARM32 call-graph + H1-H4 kinematics/TSV + --selftest
// ---------------------------------------------------------------------------
await test("hitbox-reconcile: ARM32 H0a/H0b, TSV parser, kinematic profiler, H1-H4 & --selftest", () => {
  const tsv = [
    "c0\tvar\ttbl\trowId\tc4\tactionNo\tstart\tdur\tdmg\treact",
    "x\t03\tbase\t13\tx\t514\t48\t34\t60\t3",
  ].join("\n");
  const parsed = parseGuAttackTsvText(tsv, "synth.tsv");
  assert.equal(parsed.totalRows, 1);
  assert.equal(parsed.byAction.get(514)[0].end, 82);

  const armGraph = parseGuArmCallGraphText(
    "fn\tsite\tkind\tcall\tslot\trow_or_motion\tflags\n0x1000\t0x1004\tmotion\tbl\t\t1033\t\n0x1000\t0x1008\tmotion\tb\t\t1035\t\n",
    { em: "em001" },
  );
  assert.equal(armGraph.byMotion.get(1035).isTailCallDerivedOnly, true);
  assert.equal(armGraph.byMotion.get(1033).entryCallCount, 1);

  const prof = profileFromPositions({
    frames: 40,
    rootPos: Array.from({ length: 40 }, (_, f) => [0, 0, f >= 10 && f <= 20 ? (f - 10) * 0.4 : f > 20 ? 4.0 : 0]),
    cogPos: Array.from({ length: 40 }, (_, f) => [0, 1.5, f >= 10 && f <= 20 ? (f - 10) * 0.4 : f > 20 ? 4.0 : 0]),
  });
  assert.ok(prof.peakSpeed > 0.3 && prof.peakFrame >= 10 && prof.peakFrame <= 20);
  const clean = reconcileSlotHitboxes({ frames: 40, riseTracks: [{ trackIndex: 0, start: 10, end: 22 }], kin: prof });
  assert.equal(clean.issues.length, 0);

  assert.equal(runHitboxSelftest(), true);
  const out = execFileSync(process.execPath, [path.join(ROOT, "re-rise/audit/hitbox-reconcile.mjs"), "--selftest"], { encoding: "utf8" });
  assert.match(out, /SELFTEST PASS/);
});

// ---------------------------------------------------------------------------
// 6. clip-contract-normalize.mjs: lossless cat=0/1/2 split + sentinel + cell-pad + motsim
// ---------------------------------------------------------------------------
await test("clip-contract-normalize: synthetic mixed-category normalization, audit closure & --selftest", async () => {
  const dirty = buildSyntheticMotlist528({
    slots: [{
      slotId: 30010,
      frames: 50,
      blocks: [{
        cat: 1,
        frames: 50,
        trackIRs: [
          buildSyntheticTrackIR({
            cls: "snow.enemy.EnemyHitAttackTrack",
            keys: [{ field: "_hitDataId", type: 6, start: 10, end: 20, params: [{ frame: 10, kind: 1, value: 1 }] }],
            trailingCells: [{ start: 10, len: 10 }],
          }),
          buildSyntheticTrackIR({
            cls: "via.effect.script.VFXRangeTrack",
            keys: [
              { field: "_EffectId", type: 13, start: 10, end: 20, params: [{ frame: 10, kind: 1, strVal: "50-7" }] },
              { field: "_JointName", type: 13, start: 1, end: 5, params: [] },
            ],
            trailingCells: [{ start: 10, len: 10 }],
          }),
        ],
      }],
    }],
  });
  const norm = normalizeMotlistClipContracts(dirty, { label: "test_norm" });
  assert.equal(norm.changed, true);
  assert.equal(norm.stats.sentinelsRepaired, 1);
  const gate = auditMotlistClipContracts(norm.outBuf, "test_norm.motlist.528");
  assert.equal(gate.ok, true, `normalized motlist failed gate: ${JSON.stringify(gate.failures)}`);

  assert.equal(await runClipNormSelftest(), true);
});

// ---------------------------------------------------------------------------
// 7. retarget-x.mjs: rootYawIntegrate & bone-length-preserving 3D FK tailFloorClamp
// ---------------------------------------------------------------------------
await test("retarget-x: rootYawIntegrate (local-step / local-midpoint / world-unrotated)", () => {
  const q0 = [0, 0, 0, 1];
  const q90 = qnorm([0, Math.sin(Math.PI / 4), 0, Math.cos(Math.PI / 4)]);
  const root = [[0, 0, 0], [0, 0, 100], [0, 0, 200]];
  const scale = 0.01;

  const wUnrot = integrateRootYaw(root, [q0, q90, q90], scale, "world-unrotated");
  assert.ok(Math.abs(wUnrot[2][2] - 2.0) < 1e-6 && Math.abs(wUnrot[2][0]) < 1e-6);

  const lStep = integrateRootYaw(root, [q0, q90, q90], scale, "local-step");
  assert.ok(Math.abs(lStep[2][0] - 2.0) < 1e-5 && Math.abs(lStep[2][2]) < 1e-5);

  const lMid = integrateRootYaw(root, [q0, q90, q90], scale, "local-midpoint");
  assert.ok(Math.abs(lMid[2][0] - (1 + Math.SQRT1_2)) < 1e-5);
  assert.ok(Math.abs(lMid[2][2] - Math.SQRT1_2) < 1e-5);

  assert.throws(() => integrateRootYaw(root, [q0, q90, q90], scale, "invalid-mode"));
});

await test("retarget-x: bone-length-preserving 3D FK tailFloorClamp lifts dipping tail cleanly", () => {
  const hostFrames = 12;
  const nB = 5;
  const segLen = 0.6;
  const idQ = [0, 0, 0, 1];
  const parentWorldQ = Array.from({ length: hostFrames + 1 }, () => idQ);
  const rootWorldP = Array.from({ length: hostFrames + 1 }, () => [0, 0, 0]);
  const cogWorldQ = Array.from({ length: hostFrames + 1 }, () => idQ);

  const origQ = Array.from({ length: nB }, () => new Array(hostFrames + 1));
  const origP = Array.from({ length: nB }, () => new Array(hostFrames + 1));
  for (let f = 0; f <= hostFrames; f++) {
    const dip = Math.exp(-((f - 6) ** 2) / 6) * (50 * Math.PI / 180);
    const qDip = qnorm([Math.sin(-dip / 2), 0, 0, Math.cos(-dip / 2)]);
    origQ[0][f] = qDip;
    origP[0][f] = [0, 1.0, -0.5];
    for (let i = 1; i < nB; i++) {
      origQ[i][f] = qDip;
      const off = qrot(origQ[i - 1][f], [0, 0, -segLen]);
      origP[i][f] = [origP[i - 1][f][0] + off[0], origP[i - 1][f][1] + off[1], origP[i - 1][f][2] + off[2]];
    }
  }

  const res = applyTailFloorClamp({
    origQ, origP, parentWorldQ, rootWorldP, cogWorldQ,
    hostFrames, minBoneY: 0.75, tipExtraY: 0.15, smoothFrames: 2,
  });

  assert.ok(res.clampedFrames > 0);
  assert.ok(res.minBeforeY < 0.0);
  assert.ok(res.minAfterY >= 0.749);

  let maxLenErr = 0;
  for (let f = 0; f <= hostFrames; f++) {
    for (let i = 1; i < nB; i++) {
      const a = res.P[i - 1][f];
      const b = res.P[i][f];
      const d = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
      maxLenErr = Math.max(maxLenErr, Math.abs(d - segLen));
    }
  }
  assert.ok(maxLenErr < 1e-6, `bone length drift detected: ${maxLenErr}`);
});

// ---------------------------------------------------------------------------
// 8. Upgraded & new v1.3.0 core modules import cleanly with zero external deps
// ---------------------------------------------------------------------------
await test("v1.3.0 core & tool modules import cleanly with zero external deps", async () => {
  const mods = [
    "../mtf-gu/mod.mjs",
    "../mtf-gu/nro.mjs",
    "../mtf-gu/arm32-static-index.mjs",
    "../re-rise/gu2mesh.mjs",
    "../re-rise/gunm2nrrt.mjs",
    "../re-rise/clip-edit.mjs",
    "../re-rise/clip-track-add.mjs",
    "../re-rise/vendor/rcol.mjs",
    "../re-rise/newem/motsim.mjs",
    "../re-rise/newem/quest-text-wrap.mjs",
    "../re-rise/newem/backup-steam-delta.mjs",
    "../re-rise/audit/lua53-ast.mjs",
    "../re-rise/audit/clip-contract-normalize.mjs",
    "../re-rise/port/retarget-x.mjs",
    "../re-rise/stage/mcol-oracle.mjs",
    "../re-rise/stage/mdf2-clone.mjs",
    "../re-rise/stage/ainvm-gen.mjs",
    "../re-rise/stage/stage-mesh-multi.mjs",
  ];
  for (const m of mods) {
    const ns = await import(m);
    assert.ok(Object.keys(ns).length > 0, `${m} must export symbols`);
  }
});

// ---------------------------------------------------------------------------
// 9. Static clean-room repository hygiene guard (zero copyleft, zero private/personal paths, zero binary assets, valid doc links)
// ---------------------------------------------------------------------------
await test("repo clean-room guard: zero copyleft, zero private/personal paths, zero binary assets & valid doc links", () => {
  const allFiles = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === ".git") continue;
      assert.notEqual(ent.name, "node_modules", "repository must contain zero node_modules");
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else allFiles.push({ abs, rel: path.relative(ROOT, abs).replace(/\\/g, "/") });
    }
  };
  walk(ROOT);

  const mjsFiles = allFiles.filter((f) => f.rel.endsWith(".mjs"));
  const jsonFiles = allFiles.filter((f) => f.rel.endsWith(".json"));
  const mdFiles = allFiles.filter((f) => f.rel.endsWith(".md"));

  assert.ok(mjsFiles.length >= 65, `positive control failed: expected >=65 .mjs files, got ${mjsFiles.length}`);
  assert.ok(jsonFiles.length >= 1, `positive control failed: expected >=1 .json files, got ${jsonFiles.length}`);

  const retailExtRe = /\.(pak|mesh|tex|motlist|arc|lmt|user|pfb|scn|bnk|pck|mcol|chain|ainvm|efx|nro|exe|dll|so|dylib|bin)(\.\d+)?$/i;
  const copyleftRe = new RegExp(`\\b(?:A?L?${"G"}PL|GNU\\s+General\\s+Public\\s+License)\\b`, "i");
  const badPathRe = new RegExp(
    [
      ["MHRS", "private"].join("-"),
      ["MHGU", "private"].join("-"),
      ["o_", "Obl"].join(""),
      ["G:", "omp works"].join("[/\\\\]"),
      ["G:", "steam"].join("[/\\\\]"),
      ["Steam", "Library"].join(""),
      ["G:", "mhgu-romfs"].join("[/\\\\]"),
      ["I:", "suyu"].join("[/\\\\]"),
      ["G:", "backups"].join("[/\\\\]"),
      ["G:", "tmp"].join("[/\\\\]") + "[/\\\\]",
    ].join("|"),
    "i",
  );
  const bareNodeImportRe = /from\s+["'](fs|path|crypto|url|child_process|os|zlib|util|assert|stream|buffer|events)["']/;

  const binaryHits = [];
  const copyleftHits = [];
  const badPathHits = [];
  const bareImportHits = [];
  const brokenDocLinks = [];

  for (const f of allFiles) {
    const raw = fs.readFileSync(f.abs);
    if (retailExtRe.test(f.rel) || raw.includes(0)) {
      binaryHits.push(f.rel);
    }
    if (f.rel.endsWith(".mjs") || f.rel.endsWith(".json") || f.rel.endsWith(".md")) {
      const txt = raw.toString("utf8");
      if ((f.rel.endsWith(".mjs") || f.rel.endsWith(".json")) && copyleftRe.test(txt)) copyleftHits.push(f.rel);
      if (badPathRe.test(txt)) badPathHits.push(f.rel);
      if (f.rel.endsWith(".mjs") && bareNodeImportRe.test(txt)) bareImportHits.push(f.rel);
    }
  }

  for (const f of mdFiles) {
    const txt = fs.readFileSync(f.abs, "utf8");
    const linkRe = /\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g;
    let m;
    while ((m = linkRe.exec(txt)) !== null) {
      const target = m[1].trim();
      if (/^(https?:|mailto:|#)/i.test(target)) continue;
      const resolved = path.resolve(path.dirname(f.abs), target);
      if (!resolved.startsWith(ROOT) || !fs.existsSync(resolved)) {
        brokenDocLinks.push(`${f.rel} -> ${target}`);
      }
    }
  }

  assert.deepEqual(binaryHits, [], `unexpected binary/retail files: ${binaryHits.join(", ")}`);
  assert.deepEqual(copyleftHits, [], `copyleft license notice found in source: ${copyleftHits.join(", ")}`);
  assert.deepEqual(badPathHits, [], `private/personal path hardcoded in repo: ${badPathHits.join(", ")}`);
  assert.deepEqual(bareImportHits, [], `bare Node builtin import (missing node: prefix): ${bareImportHits.join(", ")}`);
  assert.deepEqual(brokenDocLinks, [], `broken relative markdown links: ${brokenDocLinks.join(", ")}`);
});

console.log(`audit-6d-selftest: ${passed}/${passed} assertions PASS`);
