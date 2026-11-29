#!/usr/bin/env node
// Comprehensive zero-retail-asset offline unit tests for the v1.2.0 6-dimension audit suite
// and upgraded RE Engine kinematics/CLIP tools (`re-rise/` & `re-rise/audit/`).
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
import { auditText } from "../re-rise/audit/audit-lua-hooks.mjs";
import {
  evalLbsVertexY,
  evaluatePoseSequence,
  runSelfTest as runKinematicsSelftest,
} from "../re-rise/audit/kinematics-lbs-audit.mjs";
import {
  evaluateEpvClosureGraph,
  resolveShellIdToIndex,
  findCompanionShells,
  runSelftest as runEpvSelftest,
} from "../re-rise/audit/shell-epv-closure-gate.mjs";
import {
  profileFromPositions,
  reconcileSlotHitboxes,
  parseGuAttackTsvText,
  runSelfTest as runHitboxSelftest,
} from "../re-rise/audit/hitbox-reconcile.mjs";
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
      { id: 4, gy: -3.0 }, // deliberately skips id=3
      { id: 5, gy: -9.8 }, // array index 4 -> Tail_fur_vib_03
      { id: 6, gy: -9.8 }, // array index 5 -> limbs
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

  // Wrong-offset trap: patching id=6 (array idx 5) must NOT clear tail risk (id=5 @ idx 4)
  const wrong = patchChain48Gravity(buf, { settingIds: [6], gy: 0, meshBoneNames: bones, meshParentFn: parentFn });
  assert.equal(wrong.changedBytes, 4);
  assert.equal(wrong.after.tailGravityRisks.length, 1);
  assert.equal(wrong.after.groups[1].gravity[1], 0);

  // Right-offset surgical 4B IEEE-754 patch: clears tail risk, keeps limbs at -9.8
  const right = patchChain48Gravity(buf, { tailOnly: true, gy: 0, meshBoneNames: bones, meshParentFn: parentFn });
  assert.equal(right.changedBytes, 4);
  assert.equal(right.buffer.length, buf.length);
  assert.equal(right.after.tailGravityRisks.length, 0);
  assert.equal(right.after.groups[0].gravity[1], 0);
  assert.ok(Math.abs(right.after.groups[1].gravity[1] - -9.8) < 0.01);

  // Non-finite --gy guard: API throws & CLI exits non-zero before writing NaN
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

  // Also run CLI --selftest
  const cliOut = execFileSync(process.execPath, [path.join(ROOT, "re-rise/audit/chain48.mjs"), "--selftest"], { encoding: "utf8" });
  assert.match(cliOut, /SELFTEST PASS/);
});

// ---------------------------------------------------------------------------
// 2. audit-lua-hooks.mjs: CLI --selftest + 3/3 failure modes & 0 false positives
// ---------------------------------------------------------------------------
await test("audit-lua-hooks: --selftest & API 3/3 rules caught + 0 false positives", () => {
  const cliOut = execFileSync(process.execPath, [path.join(ROOT, "re-rise/audit/audit-lua-hooks.mjs"), "--selftest"], { encoding: "utf8" });
  assert.match(cliOut, /SELFTEST PASS: bad=3\/3 caught/);

  const bad = [
    'local m = td:get_method("makeQuestList_Normal")',
    'local h = sdk.hook(m, nil, function(retval) return retval:get_field("_id") end)',
    'if hook_ok(h) then end',
  ].join("\n");
  const badRules = new Set(auditText("bad.lua", bad).map((x) => x.rule));
  assert.equal(badRules.size, 3);
  assert.ok(badRules.has("SDK_HOOK_RETVAL_CHECK"));
  assert.ok(badRules.has("SINGLE_OVERLOAD_MAKE_QUEST_LIST"));
  assert.ok(badRules.has("RAW_RETVAL_DEREF"));

  const clean = [
    '-- comment mentioning hook_ok(x) and get_method("makeQuestList_Normal") is ignored',
    'for _, m in ipairs(td:get_methods()) do',
    '  if m:get_name() == "makeQuestList_Normal" then',
    '    sdk.hook(m, nil, function(retval) local o = sdk.to_managed_object(retval); if o then o:call("Add", 1) end; return retval end)',
    '  end',
    'end',
  ].join("\n");
  assert.equal(auditText("clean.lua", clean).length, 0);
});

// ---------------------------------------------------------------------------
// 3. kinematics-lbs-audit.mjs: 8-weight multi-bone LBS math & CLI --selftest
// ---------------------------------------------------------------------------
await test("kinematics-lbs-audit: 8-weight multi-bone LBS transform & --selftest", () => {
  // 8 equal weights across 8 bones; half rotated 90 deg around X (local -Z becomes +Y, local -Y becomes -Z)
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
  // Bones 0..3 contribute y = 0.2 + (-1.0) = -0.8; bones 4..7 rotate (0,-1,0) by +90X -> (0,0,-1), y = 0.2 + 0 = 0.2
  // Weighted average = 0.5 * (-0.8) + 0.5 * 0.2 = -0.30
  const lbsY = evalLbsVertexY(infls, WQ, WP);
  assert.ok(Math.abs(lbsY - -0.30) < 1e-6, `expected -0.30, got ${lbsY}`);

  assert.equal(runKinematicsSelftest(), true);
  const out = execFileSync(process.execPath, [path.join(ROOT, "re-rise/audit/kinematics-lbs-audit.mjs"), "--selftest"], { encoding: "utf8" });
  assert.match(out, /SELFTEST PASS/);
});

// ---------------------------------------------------------------------------
// 4. shell-epv-closure-gate.mjs: graph closure + companion shells + --selftest
// ---------------------------------------------------------------------------
await test("shell-epv-closure-gate: closure graph, resolveShellIdToIndex, companion shells & --selftest", () => {
  assert.equal(resolveShellIdToIndex(2, "2", 6, ["a.pfb", "b.pfb", "c.pfb"]).index, 2);
  assert.equal(resolveShellIdToIndex(0, "Max", 13, ["a.pfb"]).sentinel, "max");
  const mgr = { infos: new Map([["001", { orig: ["enemy/em001/highpowerexplode.pfb", "enemy/em001/other.pfb"] }]]) };
  const comps = findCompanionShells(mgr, "000", "enemy/em001/highpowerfireball.pfb");
  assert.equal(comps.length, 1);
  assert.equal(comps[0].shellNum, "001");

  assert.equal(runEpvSelftest(), true);
  const out = execFileSync(process.execPath, [path.join(ROOT, "re-rise/audit/shell-epv-closure-gate.mjs"), "--selftest"], { encoding: "utf8" });
  assert.match(out, /SELFTEST PASS/);

  // Explicit positive/negative controls for broken shell routing (must FAIL by default, never silent PASS)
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
    em: "em001",
    variant: "03",
    managers: validMgrs,
    shellEvents: baseEv,
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: () => ({ ok: true, epvcs: ["vfx/epv_em001/epvc_em001_03.pfb"], effectRequests: [{ userRel: "u.user.2", containerID: 1, elementID: 2 }] }),
    loadEpvChain: () => ({ ok: true, containers: new Map([[1, { elements: new Map([[2, { id: 2, efx: ["a.efx"] }]]) }]]) }),
    hasEfx: () => ({ ok: true }),
  });
  assert.equal(okRes.ok, true, "closed shell route should PASS");

  const missMgr = evaluateEpvClosureGraph({
    em: "em001", variant: "03", managers: new Map(), shellEvents: baseEv,
    hostEpvcs: [], loadShell: () => ({ ok: false }), loadEpvChain: () => ({ ok: false }), hasEfx: () => ({ ok: false }),
  });
  assert.equal(missMgr.ok, false, "missing ShellManager must FAIL by default");
  assert.ok(missMgr.failures.some((f) => f.code === "MISSING_SHELL_MANAGER"));

  const missInfo = evaluateEpvClosureGraph({
    em: "em001", variant: "03",
    managers: new Map([["snow.shell.Em001_07ShellManager", { className: "snow.shell.Em001_07ShellManager", infos: new Map() }]]),
    shellEvents: baseEv, hostEpvcs: [], loadShell: () => ({ ok: false }), loadEpvChain: () => ({ ok: false }), hasEfx: () => ({ ok: false }),
  });
  assert.equal(missInfo.ok, false, "missing _EmShellNNNInfo must FAIL by default");
  assert.ok(missInfo.failures.some((f) => f.code === "MISSING_SHELL_INFO"));

  const oobRes = evaluateEpvClosureGraph({
    em: "em001", variant: "03", managers: validMgrs,
    shellEvents: [{ ...baseEv[0], shellIdRaw: 7, shellIdText: "7" }],
    hostEpvcs: [], loadShell: () => ({ ok: false }), loadEpvChain: () => ({ ok: false }), hasEfx: () => ({ ok: false }),
  });
  assert.equal(oobRes.ok, false, "out-of-bounds _ShellID must FAIL by default");
  assert.ok(oobRes.failures.some((f) => f.code === "UNRESOLVED_SHELL_ID"));

  const allowRes = evaluateEpvClosureGraph({
    em: "em001", variant: "03", managers: new Map(), shellEvents: baseEv,
    hostEpvcs: [], loadShell: () => ({ ok: false }), loadEpvChain: () => ({ ok: false }), hasEfx: () => ({ ok: false }),
    allowUnresolvedShells: true,
  });
  assert.equal(allowRes.ok, true, "allowUnresolvedShells=true should downgrade unresolved routing to warning");
  assert.ok(allowRes.warnings.some((w) => w.code === "MISSING_SHELL_MANAGER"));
});

// ---------------------------------------------------------------------------
// 5. hitbox-reconcile.mjs: kinematics vs CLIP & TSV parsing + --selftest
// ---------------------------------------------------------------------------
await test("hitbox-reconcile: TSV parser, kinematic profiler, H1-H4 controls & --selftest", () => {
  const tsv = [
    "c0\tvar\ttbl\trowId\tc4\tactionNo\tstart\tdur\tdmg\treact",
    "x\t03\tbase\t13\tx\t514\t48\t34\t60\t3",
  ].join("\n");
  const parsed = parseGuAttackTsvText(tsv, "synth.tsv");
  assert.equal(parsed.totalRows, 1);
  assert.equal(parsed.byAction.get(514)[0].end, 82);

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
// 6. retarget-x.mjs: rootYawIntegrate coordinate transform & bone-length-preserving 3D FK tailFloorClamp
// ---------------------------------------------------------------------------
await test("retarget-x: rootYawIntegrate (local-step / local-midpoint / world-unrotated)", () => {
  // 2-step forward motion (+1m along local +Z per frame) while turning +90 deg around Y at frame 1
  const q0 = [0, 0, 0, 1];
  const q90 = qnorm([0, Math.sin(Math.PI / 4), 0, Math.cos(Math.PI / 4)]); // +90 deg yaw: +Z -> +X
  const root = [[0, 0, 0], [0, 0, 100], [0, 0, 200]]; // GU centimeters
  const scale = 0.01;

  const wUnrot = integrateRootYaw(root, [q0, q90, q90], scale, "world-unrotated");
  assert.ok(Math.abs(wUnrot[2][2] - 2.0) < 1e-6 && Math.abs(wUnrot[2][0]) < 1e-6);

  const lStep = integrateRootYaw(root, [q0, q90, q90], scale, "local-step");
  // Both step 1 (at q90) and step 2 (at q90) rotate local +Z -> world +X => [2, 0, 0]
  assert.ok(Math.abs(lStep[2][0] - 2.0) < 1e-5 && Math.abs(lStep[2][2]) < 1e-5, `local-step got ${JSON.stringify(lStep[2])}`);

  const lMid = integrateRootYaw(root, [q0, q90, q90], scale, "local-midpoint");
  // Step 1 uses slerp(q0, q90, 0.5) = +45 deg (+0.7071 X, +0.7071 Z); Step 2 uses q90 (+1 X, 0 Z)
  assert.ok(Math.abs(lMid[2][0] - (1 + Math.SQRT1_2)) < 1e-5);
  assert.ok(Math.abs(lMid[2][2] - Math.SQRT1_2) < 1e-5);

  assert.throws(() => integrateRootYaw(root, [q0, q90, q90], scale, "invalid-mode"));
});

await test("retarget-x: bone-length-preserving 3D FK tailFloorClamp lifts dipping tail cleanly", () => {
  // 5-bone horizontal tail chain dipping deeply below ground at mid-frames (f=4..8)
  const hostFrames = 12;
  const nB = 5;
  const segLen = 0.6;
  const idQ = [0, 0, 0, 1];
  const parentWorldQ = Array.from({ length: hostFrames + 1 }, () => idQ);
  const rootWorldP = Array.from({ length: hostFrames + 1 }, () => [0, 0, 0]);
  const cogWorldQ = Array.from({ length: hostFrames + 1 }, () => idQ);

  // Build FK chain pointing along -Z, pitching downward by up to 50 deg (-dip around +X tilts -Z toward -Y)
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
    origQ,
    origP,
    parentWorldQ,
    rootWorldP,
    cogWorldQ,
    hostFrames,
    minBoneY: 0.75,
    tipExtraY: 0.15,
    smoothFrames: 2,
  });

  assert.ok(res.clampedFrames > 0, "expected dipping frames to be clamped");
  assert.ok(res.minBeforeY < 0.0, `expected raw tail to dip below floor, got ${res.minBeforeY}`);
  assert.ok(res.minAfterY >= 0.749, `expected lifted tail >= 0.75m, got ${res.minAfterY}`);

  // Verify exact bone length preservation on every segment and every frame!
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
// 7. Upgraded core RE Engine & MTF modules import cleanly with zero external deps
// ---------------------------------------------------------------------------
await test("upgraded core modules import cleanly (clip-edit, clip-track-add, motsim, gu2mesh, mod)", async () => {
  const mods = [
    "../mtf-gu/mod.mjs",
    "../re-rise/gu2mesh.mjs",
    "../re-rise/clip-edit.mjs",
    "../re-rise/clip-track-add.mjs",
    "../re-rise/newem/motsim.mjs",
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
// 8. Static clean-room repository hygiene guard (zero copyleft headers, zero private/retail paths, zero binary assets, valid doc links)
// ---------------------------------------------------------------------------
await test("repo clean-room guard: zero copyleft headers, zero private/retail paths, zero binary assets & valid doc links", () => {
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

  // Positive control: scanner genuinely traversed all repository source files
  assert.ok(mjsFiles.length >= 60, `positive control failed: expected >=60 .mjs files, got ${mjsFiles.length}`);
  assert.ok(jsonFiles.length >= 1, `positive control failed: expected >=1 .json files, got ${jsonFiles.length}`);

  const retailExtRe = /\.(pak|mesh|tex|motlist|arc|lmt|user|pfb|scn|bnk|pck|mcol|chain|ainvm|efx|exe|dll|so|dylib|bin)(\.\d+)?$/i;
  const copyleftRe = new RegExp(`\\b(?:A?L?${"G"}PL|GNU\\s+General\\s+Public\\s+License)\\b`, "i");
  const badPathRe = new RegExp(
    [
      ["MHRS", "private"].join("-"),
      ["MHGU", "private"].join("-"),
      ["G:", "steam"].join("[/\\\\]"),
      ["G:", "mhgu-romfs"].join("[/\\\\]"),
      ["I:", "suyu"].join("[/\\\\]"),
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
    if (f.rel.endsWith(".mjs") || f.rel.endsWith(".json")) {
      const txt = raw.toString("utf8");
      if (copyleftRe.test(txt)) copyleftHits.push(f.rel);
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
  assert.deepEqual(badPathHits, [], `private/retail path hardcoded in source: ${badPathHits.join(", ")}`);
  assert.deepEqual(bareImportHits, [], `bare Node builtin import (missing node: prefix): ${bareImportHits.join(", ")}`);
  assert.deepEqual(brokenDocLinks, [], `broken relative markdown links: ${brokenDocLinks.join(", ")}`);
});

console.log(`audit-6d-selftest: ${passed}/${passed} assertions PASS`);
