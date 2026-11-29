#!/usr/bin/env node
// clip-edit-selftest.mjs — fail-closed regression and mutation-control suite for clip-edit.mjs (P0-3).
//
// Usage:
//   node MHRS/tools/clip-edit-selftest.mjs [--baseline=<path>] [--candidate=<path>] [--json]
//
// Fail-closed 4-state exit code matrix:
//   0 = all positive + regression + round-trip + byte-mutation negative controls pass
//   1 = assertion or invariant failure (including any negative control that fails to reject)
//   2 = unverified / missing input / unreadable file / outer parse error / vacuous run
//   3 = duplicate / identity collision (duplicate control id, duplicate slotId, duplicate blockPtr
//       entry inside a slot's pointer table, or identical baseline/candidate inputs)

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import {
  loadNames,
  readMotlist,
  clipStructs,
  decodeClip,
  readSlot,
  listSlot,
  clearSlotEvents,
  blockSignature,
  resolveClipBlockEnd,
  resolveClipRegion,
} from "./clip-edit.mjs";
import {
  readModel as readClipModel,
  parseClipStrict,
  rebuildRegion,
  planInsert,
  applyPlan,
  verify as verifyTrackAdd,
  fixCopiedTrailingSelfPtr,
} from "./clip-track-add.mjs";
import { parseMotlistModel, writeMotlist, loaderSites, rebaseCopiedSpan } from "./motwrite.mjs";
import { appendSlotFrom } from "./port/slot-donor.mjs";
import { simulate } from "./newem/motsim.mjs";

export const EXIT_OK = 0;
export const EXIT_ASSERT_FAIL = 1;
export const EXIT_UNVERIFIED = 2;
export const EXIT_COLLISION = 3;

class UnverifiedInputError extends Error {
  constructor(message) {
    super(message);
    this.name = "UnverifiedInputError";
    this.exitCode = EXIT_UNVERIFIED;
  }
}

class CollisionError extends Error {
  constructor(message) {
    super(message);
    this.name = "CollisionError";
    this.exitCode = EXIT_COLLISION;
  }
}

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

const DEFAULT_BASELINE_CANDIDATES = [
  "G:/steam/steamapps/common/MonsterHunterRise/natives/stm/enemy/em001/03/mot/em001_03_02.motlist.528",
  "G:/steam/steamapps/common/MonsterHunterRise/natives/stm/enemy/em001/00/mot/em001_03_02.motlist.528",
];
const DEFAULT_CANDIDATE =
  "G:/omp works/MHRS-private/deploy-sets/em001-dreadqueen/receipts/p1-live/out-dual/natives/stm/enemy/em001/00/mot/chain-bank2.motlist.528";

function parseArgs(argv) {
  const out = { baseline: null, candidate: null, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      out.json = true;
    } else if (arg.startsWith("--baseline=")) {
      out.baseline = arg.slice("--baseline=".length);
    } else if (arg === "--baseline") {
      if (i + 1 >= argv.length) throw new UnverifiedInputError("--baseline requires a file path");
      out.baseline = argv[++i];
    } else if (arg.startsWith("--candidate=")) {
      out.candidate = arg.slice("--candidate=".length);
    } else if (arg === "--candidate") {
      if (i + 1 >= argv.length) throw new UnverifiedInputError("--candidate requires a file path");
      out.candidate = argv[++i];
    } else {
      throw new UnverifiedInputError(`unknown CLI option: ${arg}`);
    }
  }
  return out;
}

function resolveBaselinePath(explicitPath) {
  if (explicitPath !== null) {
    if (!fs.existsSync(explicitPath)) {
      throw new UnverifiedInputError(`baseline motlist missing: ${explicitPath}`);
    }
    return explicitPath;
  }
  for (const p of DEFAULT_BASELINE_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  throw new UnverifiedInputError(
    `baseline em001_03_02.motlist.528 not found at any default path (${DEFAULT_BASELINE_CANDIDATES.join(" | ")})`
  );
}

function resolveCandidatePath(explicitPath) {
  const p = explicitPath ?? DEFAULT_CANDIDATE;
  if (!fs.existsSync(p)) {
    throw new UnverifiedInputError(`candidate motlist missing: ${p}`);
  }
  return p;
}

function readVerifiedBuffer(filePath, label) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch (e) {
    throw new UnverifiedInputError(`${label} stat failed (${filePath}): ${e.message}`);
  }
  if (!st.isFile() || st.size < 64) {
    throw new UnverifiedInputError(`${label} is not a valid >=64 B file (${filePath}, size=${st?.size ?? -1})`);
  }
  let buf;
  try {
    buf = fs.readFileSync(filePath);
  } catch (e) {
    throw new UnverifiedInputError(`${label} read failed (${filePath}): ${e.message}`);
  }
  if (buf.readUInt32LE(0) !== 528 || buf.readUInt32LE(4) !== 0x74736c6d) {
    throw new UnverifiedInputError(`${label} is not a motlist.528 header (${filePath})`);
  }
  return buf;
}

/**
 * Enforce slot-table and CLIP-pointer identity uniqueness on a parsed motlist.
 * Throws CollisionError (exit code 3) if duplicate slotIds or duplicate in-array block pointers exist.
 */
export function assertMotlistIdentitiesUnique(buf, ml, label) {
  const seenSlots = new Set();
  for (const s of ml.slots) {
    if (seenSlots.has(s.slotId)) {
      throw new CollisionError(`${label}: duplicate slotId ${s.slotId} in slot table`);
    }
    seenSlots.add(s.slotId);
    if (s.blockPtr) {
      const seenAddrs = new Set();
      for (let k = 0; k < s.clipCount; k += 1) {
        const blk = Number(buf.readBigUInt64LE(s.blockPtr + k * 8));
        if (seenAddrs.has(blk)) {
          throw new CollisionError(`${label}: slot ${s.slotId} has duplicate block address ${blk} in u64[K]`);
        }
        seenAddrs.add(blk);
      }
    }
  }
}

function appendAndRepairSlot(buf, donorId, newSlotId) {
  const sites = loaderSites(buf);
  if (!sites.ok) throw new Error(`loaderSites failed before append (${sites.error})`);
  const { out, info } = appendSlotFrom(buf, buf, donorId, newSlotId);
  if (info.problems.length) {
    throw new Error(`appendSlotFrom(${donorId} -> ${newSlotId}) problems: ${info.problems.join("; ")}`);
  }
  if (!info.block) {
    throw new Error(`donor ${donorId} produced no CLIP block for slot ${newSlotId}`);
  }
  const reb = rebaseCopiedSpan(out, buf, {
    srcAt: info.block.donorAt,
    srcEnd: info.block.donorEnd,
    dstAt: info.block.at,
    sites,
  });
  if (reb.outside.length) {
    throw new Error(`rebaseCopiedSpan outside refs: ${JSON.stringify(reb.outside)}`);
  }
  const fix = fixCopiedTrailingSelfPtr(out, {
    spanAt: info.block.at,
    spanLen: info.block.donorEnd - info.block.donorAt,
  });
  if (fix.blocks < 1 || fix.outside.length > 0) {
    throw new Error(`fixCopiedTrailingSelfPtr invalid: ${JSON.stringify(fix)}`);
  }
  return { out, appendInfo: info };
}

function simInMemory(buf, tag) {
  const sim = new (class extends Object {})();
  void sim;
  // Use loaderSites (which runs Sim.runMotlist(0n) in-memory without temp files)
  return loaderSites(buf);
}

export function runSelftest(opts = {}) {
  const baselinePath = resolveBaselinePath(opts.baseline ?? null);
  const candidatePath = resolveCandidatePath(opts.candidate ?? null);
  if (path.resolve(baselinePath) === path.resolve(candidatePath)) {
    throw new CollisionError(`baseline and candidate paths collide: ${baselinePath}`);
  }

  const baseBuf = readVerifiedBuffer(baselinePath, "baseline");
  const candBuf = readVerifiedBuffer(candidatePath, "candidate");
  const baseSha = sha256(baseBuf);
  const candSha = sha256(candBuf);
  if (baseSha === candSha) {
    throw new CollisionError(`baseline and candidate SHA-256 collide: ${baseSha}`);
  }

  const names = loadNames();
  const seenCheckIds = new Set();
  const checks = [];
  const record = (id, ok, detail) => {
    if (seenCheckIds.has(id)) {
      throw new CollisionError(`duplicate selftest check id "${id}"`);
    }
    seenCheckIds.add(id);
    checks.push({ id, ok: Boolean(ok), detail: String(detail ?? "") });
    return Boolean(ok);
  };

  // Parse outer models — if baseline/candidate fail basic readMotlist, classify cleanly
  let mlBase, mlCand;
  try {
    mlBase = readMotlist(baseBuf);
    mlCand = readMotlist(candBuf);
  } catch (e) {
    throw new UnverifiedInputError(`initial readMotlist failed: ${e.message}`);
  }
  assertMotlistIdentitiesUnique(baseBuf, mlBase, "baseline");
  assertMotlistIdentitiesUnique(candBuf, mlCand, "candidate");

  // =========================================================================
  // (a) Positive control on baseline em001_03_02.motlist.528
  // =========================================================================
  const baseS210 = mlBase.slots.find((s) => s.slotId === 210);
  if (!baseS210) throw new UnverifiedInputError("baseline em001_03_02.motlist.528 is missing slot 210");
  const baseR210 = readSlot(baseBuf, names, 210);
  const baseSize210 = baseS210.extent - baseS210.blockPtr;
  record(
    "a1.baseline.slot210.clips_and_extent",
    baseR210.clips.length === 3 &&
      baseR210.dropped === 0 &&
      baseS210.clipCount === 3 &&
      baseSize210 === 8088 &&
      clipStructs(baseBuf, baseS210.blockPtr, baseS210.extent).length === 3,
    `slot 210 blockPtr=${baseS210.blockPtr} extent=${baseS210.extent} size=${baseSize210}B clips=${baseR210.clips.length} dropped=${baseR210.dropped}`
  );

  // Verify ALL slots in baseline preserve exact vanilla contiguous behavior and match independent clip-track-add reader
  const cmBase = readClipModel(baseBuf);
  const basePtrs = [...new Set(mlBase.slots.map((s) => s.blockPtr).filter(Boolean))].sort((a, b) => a - b);
  const legacyExtents = new Map();
  basePtrs.forEach((p, k) => legacyExtents.set(p, k + 1 < basePtrs.length ? basePtrs[k + 1] : baseBuf.length));
  let allBaselineExact = true;
  let baselineDetail = "";
  for (const s of mlBase.slots) {
    if (!s.blockPtr) continue;
    const wantLegacy = legacyExtents.get(s.blockPtr);
    const rs = readSlot(baseBuf, names, s.slotId);
    const reg = cmBase.regions.get(s.blockPtr);
    const lastB = reg.blocks[reg.blocks.length - 1];
    const strictLast = parseClipStrict(baseBuf, lastB, reg.end);
    const strictEnd = lastB + strictLast.trailing.contentEndRel;
    if (
      s.extent !== wantLegacy ||
      s.extent !== strictEnd ||
      rs.clips.length !== s.clipCount ||
      rs.dropped !== 0
    ) {
      allBaselineExact = false;
      baselineDetail = `slot ${s.slotId}: extent=${s.extent} legacy=${wantLegacy} strict=${strictEnd} clips=${rs.clips.length}/${s.clipCount}`;
      break;
    }
  }
  record(
    "a2.baseline.all_slots_exact_and_cross_checked",
    allBaselineExact && mlBase.count === 49,
    baselineDetail || `all ${mlBase.count} slots match legacy contiguous extents and parseClipStrict contentEnd`
  );

  const baseSig210 = blockSignature(baseBuf, baseS210.blockPtr, baseR210.clips);

  // =========================================================================
  // (b) Regression control on chain-bank2.motlist.528
  // =========================================================================
  const candS210 = mlCand.slots.find((s) => s.slotId === 210);
  if (!candS210) throw new UnverifiedInputError("candidate chain-bank2.motlist.528 is missing slot 210");

  // Non-vacuity proof: confirm the candidate file physically contains the 38 trailing orphan CLIP structs after slot 210
  const rawOrphansAfter210 = clipStructs(candBuf, candS210.extent, candBuf.length);
  const rawSwallowedBeforeFix = clipStructs(candBuf, candS210.blockPtr, candBuf.length);
  record(
    "b0.candidate.non_vacuous_orphan_tail_present",
    rawOrphansAfter210.length === 38 &&
      rawSwallowedBeforeFix.length === 41 &&
      candBuf.length - candS210.extent === 145160,
    `candidate raw orphan tail [${candS210.extent}..${candBuf.length}) = ${candBuf.length - candS210.extent}B (${rawOrphansAfter210.length} orphan CLIPs; unbounded scan = ${rawSwallowedBeforeFix.length})`
  );

  const candR210 = readSlot(candBuf, names, 210);
  const candList210 = listSlot(candBuf, 210, { json: true });
  const candSize210 = candS210.extent - candS210.blockPtr;
  const candSig210 = blockSignature(candBuf, candS210.blockPtr, candR210.clips);
  record(
    "b1.candidate.slot210_bounded_to_3_clips",
    candR210.clips.length === 3 &&
      candList210.clips.length === 3 &&
      candR210.dropped === 0 &&
      candSize210 === 8088 &&
      candSig210 === baseSig210 &&
      clipStructs(candBuf, candS210.blockPtr, candS210.extent).length === 3,
    `slot 210 blockPtr=${candS210.blockPtr} extent=${candS210.extent} size=${candSize210}B clips=${candR210.clips.length} (NOT 41), sig==baseline: ${candSig210 === baseSig210}`
  );

  const unit237Ids = [214, 215, 216, 217, 218, 219];
  const allDetachedIds = [214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 30000, 30001, 30002, 30003, 30004, 30005, 30006];
  let unit237Ok = true;
  let unit237Detail = "";
  for (const sid of allDetachedIds) {
    const s = mlCand.slots.find((x) => x.slotId === sid);
    if (!s) {
      unit237Ok = false;
      unit237Detail = `missing detached slot ${sid}`;
      break;
    }
    let refusedNoBlock = false;
    try {
      readSlot(candBuf, names, sid);
    } catch (e) {
      refusedNoBlock = /no clip block/.test(e.message);
    }
    if (s.blockPtr !== 0 || s.extent !== null || s.clipCount !== 0 || s.clipAddrs.length !== 0 || !refusedNoBlock) {
      unit237Ok = false;
      unit237Detail = `slot ${sid}: blockPtr=${s.blockPtr} extent=${s.extent} clipCount=${s.clipCount} refused=${refusedNoBlock}`;
      break;
    }
  }
  record(
    "b2.candidate.slots_214_219_and_peers_zero_clips",
    unit237Ok,
    unit237Detail || `slots ${unit237Ids.join(",")} (and all ${allDetachedIds.length} detached slots) have 0 CLIPs, blockPtr=0, extent=null`
  );

  // =========================================================================
  // (c) Round-trip test of clearSlotEvents on appended slot(s)
  // =========================================================================
  // (c1) Single appended slot 214 from donor 171 on baseline
  {
    const { out: appendedBuf } = appendAndRepairSlot(baseBuf, 171, 214);
    const appendedShaBefore = sha256(appendedBuf);
    const mlApp = readMotlist(appendedBuf);
    const s214Before = mlApp.slots.find((s) => s.slotId === 214);
    const preClips214 = readSlot(appendedBuf, names, 214).clips.length;

    const clean = clearSlotEvents(appendedBuf, 214);
    const inputUnmutated = sha256(appendedBuf) === appendedShaBefore;
    const mlClean = readMotlist(clean.out);
    const s210Clean = mlClean.slots.find((s) => s.slotId === 210);
    const s214Clean = mlClean.slots.find((s) => s.slotId === 214);
    const r210Clean = readSlot(clean.out, names, 210);
    const orphansAfterClean = clipStructs(clean.out, s210Clean.extent, clean.out.length);

    // Verify motwrite round-trip and clip-track-add zero-slack region rebuild on slot 210
    const mmClean = parseMotlistModel(clean.out);
    const rewritten = writeMotlist(mmClean);
    const mlRewritten = readMotlist(rewritten);
    const s210Rew = mlRewritten.slots.find((s) => s.slotId === 210);
    const orphansAfterRewrite = clipStructs(rewritten, s210Rew.extent, rewritten.length);

    const cmClean = readClipModel(clean.out);
    const reg210Clean = cmClean.regions.get(s210Clean.blockPtr);
    const strict210Blocks = reg210Clean.blocks.map((b, idx) =>
      parseClipStrict(clean.out, b, idx + 1 < reg210Clean.blocks.length ? reg210Clean.blocks[idx + 1] : reg210Clean.end)
    );
    const strict210NoOrphanSlack = strict210Blocks.length === 3 && strict210Blocks[2].slack === 0;
    // Prove clip-track-add insert+verify works cleanly on clean.out (no trailing orphan bytes at EOF)
    const addPlan = planInsert(clean.out, cmClean, {
      slotId: 142,
      clipIndex: 0,
      className: "snow.enemy.EnemyHitAttackTrack",
      donorSlot: 210,
      donorClip: 0,
      window: { start: 0, len: 5 },
      allowEmptyRecord: true,
    });
    addPlan.target.__buf = clean.out;
    const addApplied = applyPlan(clean.out, cmClean, addPlan);
    addPlan.declaredDelta = addApplied.declared;
    const addVerified = verifyTrackAdd(clean.out, addApplied.out, cmClean, addPlan, addApplied, { noMotsim: true });
    const loaderOk = simInMemory(clean.out, "c1-clean").ok && simInMemory(rewritten, "c1-rewritten").ok && simInMemory(addApplied.out, "c1-track-add").ok;

    record(
      "c1.roundtrip.single_appended_slot_clearSlotEvents",
      preClips214 === 2 &&
        s214Before.clipCount === 2 &&
        inputUnmutated &&
        s214Clean.blockPtr === 0 &&
        s214Clean.clipCount === 0 &&
        s214Clean.extent === null &&
        s210Clean.extent === clean.out.length &&
        s210Clean.extent - s210Clean.blockPtr === 8088 &&
        r210Clean.clips.length === 3 &&
        orphansAfterClean.length === 0 &&
        orphansAfterRewrite.length === 0 &&
        clean.info.tail.trimmedTailBytes === 7640 &&
        reg210Clean.end - reg210Clean.start === 8088 &&
        strict210NoOrphanSlack &&
        addVerified.ok &&
        mmClean.loader === "ok" &&
        loaderOk,
      `214 pre=${preClips214} clips -> post=0 clips, trimmed=${clean.info.tail.trimmedTailBytes}B, orphans=0 (after writeMotlist=${orphansAfterRewrite.length}), s210=8088B/3 clips (slack=0), clip-track-add verify=${addVerified.ok}, loaderOk=${loaderOk}`
    );
  }

  // (c2) Multi-slot sequential forward clear (214 then 215, mirroring prepare.mjs batch order; 2*72=144B preserves mod-16 alignment)
  {
    const step1 = appendAndRepairSlot(baseBuf, 171, 214).out;
    const step2 = appendAndRepairSlot(step1, 171, 215).out;
    const mid = clearSlotEvents(step2, 214);
    const mlMid = readMotlist(mid.out);
    const s210Mid = mlMid.slots.find((s) => s.slotId === 210);
    const s215Mid = mlMid.slots.find((s) => s.slotId === 215);
    // Intermediate state: 214's region between s210.extent and s215.blockPtr was zeroed in place (0 orphan CLIPs) while 215 stays valid
    const midOrphansBetween = clipStructs(mid.out, s210Mid.extent, s215Mid.blockPtr);
    const mid215Clips = readSlot(mid.out, names, 215).clips.length;

    const fin = clearSlotEvents(mid.out, 215);
    const mlFin = readMotlist(fin.out);
    const s210Fin = mlFin.slots.find((s) => s.slotId === 210);
    const orphansFin = clipStructs(fin.out, s210Fin.extent, fin.out.length);
    const cmFin = readClipModel(fin.out);
    const reg210Fin = cmFin.regions.get(s210Fin.blockPtr);
    const reb210Fin = rebuildRegion(fin.out, reg210Fin, null, reg210Fin.start);
    const reb210Identical =
      fin.out.compare(reb210Fin.bytes, 0, reb210Fin.bytes.length, reg210Fin.start, reg210Fin.start + reb210Fin.bytes.length) === 0;
    const loaderFinOk = simInMemory(fin.out, "c2-fin").ok;

    record(
      "c2.roundtrip.batch_forward_clearSlotEvents_214_215",
      midOrphansBetween.length === 0 &&
        mid215Clips === 2 &&
        s210Mid.extent - s210Mid.blockPtr === 8088 &&
        s210Fin.extent === fin.out.length &&
        s210Fin.extent - s210Fin.blockPtr === 8088 &&
        orphansFin.length === 0 &&
        fin.info.tail.trimmedTailBytes === 15280 &&
        reb210Identical &&
        loaderFinOk,
      `mid: gapOrphans=${midOrphansBetween.length}, s215=${mid215Clips} clips; fin: trimmed=${fin.info.tail.trimmedTailBytes}B, s210=${s210Fin.extent - s210Fin.blockPtr}B == EOF, orphans=${orphansFin.length}, rebuildIdentical=${reb210Identical}, loaderOk=${loaderFinOk}`
    );
  }

  // (c3) Regression control for P0-3-F1: non-EOF interior zeroed hole (clear 214 while keeping 215)
  // must NOT bloat preceding slot 210's region in clip-track-add.mjs or port/slot-donor.mjs, and
  // clip-track-add planInsert + applyPlan + verify on slot 210 (clip 0 and clip 2) must succeed.
  {
    const step1 = appendAndRepairSlot(baseBuf, 171, 214).out;
    const step2 = appendAndRepairSlot(step1, 171, 215).out;
    const mid = clearSlotEvents(step2, 214);
    const mlMid = readMotlist(mid.out);
    const s210Mid = mlMid.slots.find((s) => s.slotId === 210);
    const s215Mid = mlMid.slots.find((s) => s.slotId === 215);
    const holeBytes = s215Mid.blockPtr - s210Mid.extent;
    const holeAllZero = mid.out.subarray(s210Mid.extent, s215Mid.blockPtr).every((x) => x === 0);

    const cmMid = readClipModel(mid.out);
    const reg210Mid = cmMid.regions.get(s210Mid.blockPtr);
    const strictMidBlocks = reg210Mid.blocks.map((b, idx) =>
      parseClipStrict(mid.out, b, idx + 1 < reg210Mid.blocks.length ? reg210Mid.blocks[idx + 1] : reg210Mid.end)
    );
    const noSwallowedSlack =
      reg210Mid.end === s210Mid.extent &&
      reg210Mid.end - reg210Mid.start === 8088 &&
      strictMidBlocks.length === 3 &&
      strictMidBlocks[2].slack === 0;

    // Run clip-track-add planInsert + applyPlan + verify on slot 210 clipIndex 0 AND clipIndex 2
    const plan0 = planInsert(mid.out, cmMid, {
      slotId: 210,
      clipIndex: 0,
      className: "snow.enemy.EnemyHitAttackTrack",
      donorSlot: 210,
      donorClip: 0,
      window: { start: 0, len: 5 },
      allowEmptyRecord: true,
    });
    plan0.target.__buf = mid.out;
    const app0 = applyPlan(mid.out, cmMid, plan0);
    plan0.declaredDelta = app0.declared;
    const ver0 = verifyTrackAdd(mid.out, app0.out, cmMid, plan0, app0, { noMotsim: true });

    const plan2 = planInsert(mid.out, cmMid, {
      slotId: 210,
      clipIndex: 2,
      className: "snow.enemy.EnemyHitAttackTrack",
      donorSlot: 210,
      donorClip: 0,
      window: { start: 0, len: 5 },
      allowEmptyRecord: true,
    });
    plan2.target.__buf = mid.out;
    const app2 = applyPlan(mid.out, cmMid, plan2);
    plan2.declaredDelta = app2.declared;
    const ver2 = verifyTrackAdd(mid.out, app2.out, cmMid, plan2, app2, { noMotsim: true });

    // Run slot-donor appendSlotFrom using slot 210 (right before the 7,648 B hole) as donor
    const donorCopy = appendSlotFrom(mid.out, mid.out, 210, 216);
    const donorBoundedOk =
      donorCopy.info.problems.length === 0 &&
      donorCopy.info.block &&
      donorCopy.info.block.len === 8088;

    const loaderOk = simInMemory(app0.out, "c3-app0").ok && simInMemory(app2.out, "c3-app2").ok;

    record(
      "c3.roundtrip.interior_hole_cross_tool_compat",
      mid.info.tail.trimmedTailBytes === 0 &&
        holeBytes === 7648 &&
        holeAllZero &&
        noSwallowedSlack &&
        ver0.ok &&
        ver2.ok &&
        app2.regionLen < 10000 &&
        donorBoundedOk &&
        loaderOk,
      `interiorHole=${holeBytes}B (allZero=${holeAllZero}), reg210=${reg210Mid.end - reg210Mid.start}B (blk2.slack=${strictMidBlocks[2].slack}), addClip0=${ver0.ok} (len=${app0.regionLen}B), addClip2=${ver2.ok} (len=${app2.regionLen}B), slotDonor210Len=${donorCopy.info.block?.len}B, loaderOk=${loaderOk}`
    );
  }

  // =========================================================================
  // (d) Real byte-mutation negative controls (assert mutant_sha256 !== baseline_sha256)
  // =========================================================================
  const runNegativeMutation = (id, description, mutateFn, verifyFn) => {
    const mutant = Buffer.from(baseBuf);
    mutateFn(mutant);
    const mutantSha = sha256(mutant);
    let diffBytes = 0;
    for (let i = 0; i < Math.min(baseBuf.length, mutant.length); i += 1) {
      if (baseBuf[i] !== mutant[i]) diffBytes += 1;
    }
    diffBytes += Math.abs(mutant.length - baseBuf.length);
    if (mutantSha === baseSha || diffBytes === 0) {
      return record(id, false, `VACUOUS MUTATION: mutant_sha256 === baseline_sha256 (${mutantSha})`);
    }
    let caught = false;
    let errMsg = "";
    let caughtErr = null;
    try {
      verifyFn(mutant);
    } catch (e) {
      caught = true;
      caughtErr = e;
      errMsg = String(e?.message ?? e);
    }
    const extraOk = caught && (!verifyFn.expectErrorCheck || verifyFn.expectErrorCheck(caughtErr));
    return record(
      id,
      extraOk,
      caught
        ? `mutant_sha=${mutantSha.slice(0, 16)} (!= base ${baseSha.slice(0, 16)}, ${diffBytes}B changed) rejected: ${errMsg.slice(0, 120)}`
        : `UNCAUGHT CORRUPTION (${description}): mutant_sha=${mutantSha.slice(0, 16)} (${diffBytes}B changed) was accepted!`
    );
  };

  // (d1) Corrupt slot 210's first u64 block pointer in its pointer table (+16 B shift -> breaks sub == blk+64)
  runNegativeMutation(
    "d1.neg.corrupt_clip_array_block_ptr",
    "slot 210 u64@(blockPtr+0) shifted by +16",
    (m) => {
      const orig = m.readBigUInt64LE(baseS210.blockPtr);
      m.writeBigUInt64LE(orig + 16n, baseS210.blockPtr);
    },
    (m) => {
      readSlot(m, names, 210);
    }
  );

  // (d2) Corrupt slot 210 clip[0] ptrs[10] (trailing table pointer) to point 64 B past slot 210's extent
  runNegativeMutation(
    "d2.neg.corrupt_clip_ptr10_past_extent",
    "slot 210 clip[0] ptrs[10] moved past blkLimit",
    (m) => {
      const sub0 = baseS210.clipAddrs[0];
      m.writeBigUInt64LE(BigInt(baseS210.extent + 64), sub0 + 24 + 10 * 8);
    },
    (m) => {
      readMotlist(m);
    }
  );

  // (d3) Corrupt slot 210 block[0] recordsAt (+0x10) AND first 0xFFFFFFFF record tag
  runNegativeMutation(
    "d3.neg.corrupt_block_records_extent",
    "slot 210 block[0]+0x10 and 0xFFFFFFFF record tag corrupted",
    (m) => {
      const blk0 = Number(baseBuf.readBigUInt64LE(baseS210.blockPtr));
      const info0 = resolveClipBlockEnd(baseBuf, blk0, Number(baseBuf.readBigUInt64LE(baseS210.blockPtr + 8)));
      m.writeBigUInt64LE(BigInt(blk0 + 64), blk0 + 16);
      m.writeUInt32LE(0x00000000, info0.recordsAt);
    },
    (m) => {
      readMotlist(m);
    }
  );

  // (d4) Corrupt slot 210 declared K count at rec+0x17 from 3 -> 4 (reads past 3-entry pointer table into block header)
  runNegativeMutation(
    "d4.neg.corrupt_slot_rec_K_count_overflow",
    "slot 210 rec+0x17 bumped 3 -> 4",
    (m) => {
      m[baseS210.rec + 0x17] = 4;
    },
    (m) => {
      readMotlist(m);
    }
  );

  // (d5) Corrupt slot 210 rec+0x17 to 0 while keeping non-zero blockPtr (contradicts rec+0x00 == 0 iff rec+0x17 == 0)
  runNegativeMutation(
    "d5.neg.corrupt_slot_rec_K_zero_with_blockPtr",
    "slot 210 rec+0x17 zeroed while blockPtr != 0",
    (m) => {
      m[baseS210.rec + 0x17] = 0;
    },
    (m) => {
      readMotlist(m);
    }
  );

  // (d6) Duplicate slotId byte-mutation -> verifies collision detector emits CollisionError (EXIT_COLLISION = 3)
  const checkCollision = (m) => {
    const ml = readMotlist(m);
    assertMotlistIdentitiesUnique(m, ml, "mutant-d6");
  };
  checkCollision.expectErrorCheck = (err) => err instanceof CollisionError && err.exitCode === EXIT_COLLISION;
  runNegativeMutation(
    "d6.neg.duplicate_slot_id_collision_code3",
    "slot 210 id overwritten with 176 (duplicate slotId -> exit 3)",
    (m) => {
      m.writeUInt32LE(176, baseS210.rec + 8);
    },
    checkCollision
  );

  // (d7) Synthetic shared tail CLIP block refusal (P0-3-N2): slot 214 has its own private mot payload
  // (from appendAndRepairSlot) while its rec+0x00 is mutated to share slot 171's tail CLIP block.
  // clearSlotEvents MUST refuse both slots instead of erasing a shared tail block.
  {
    const { out: privAppended } = appendAndRepairSlot(baseBuf, 171, 214);
    const privSha = sha256(privAppended);
    const mlPriv = readMotlist(privAppended);
    const s171 = mlPriv.slots.find((s) => s.slotId === 171);
    const s214 = mlPriv.slots.find((s) => s.slotId === 214);
    const sharedMutant = Buffer.from(privAppended);
    sharedMutant.writeBigUInt64LE(BigInt(s171.blockPtr), s214.rec);
    const sharedSha = sha256(sharedMutant);
    let refused214 = false, refused171 = false, msg214 = "";
    try {
      clearSlotEvents(sharedMutant, 214);
    } catch (e) {
      msg214 = String(e?.message ?? e);
      refused214 = /private tail CLIP array/.test(msg214);
    }
    try {
      clearSlotEvents(sharedMutant, 171);
    } catch (e) {
      refused171 = /private tail CLIP array/.test(String(e?.message ?? e));
    }
    record(
      "d7.neg.shared_tail_clip_block_refused",
      sharedSha !== privSha && refused214 && refused171,
      `mutant_sha=${sharedSha.slice(0, 16)} (!= ${privSha.slice(0, 16)}) rejected on both sharing slots (214 & 171): ${msg214}`
    );
  }

  // (d8) Synthetic shared mot payload refusal (P0-3-N2 companion): slot 210's payload entry in the
  // motlist pointer table is shared by another slot -> clearSlotEvents MUST refuse with /shares a payload/.
  {
    const s176 = mlBase.slots.find((s) => s.slotId === 176);
    const checkSharedPayload = (m) => {
      clearSlotEvents(m, 210);
    };
    checkSharedPayload.expectErrorCheck = (err) => /shares a payload/.test(String(err?.message ?? err));
    runNegativeMutation(
      "d8.neg.shared_mot_payload_refused",
      "slot 176 payload pointer pointed at slot 210's mot payload",
      (m) => {
        const pay210 = m.readBigUInt64LE(mlBase.tableOffset + baseS210.index * 8);
        m.writeBigUInt64LE(pay210, mlBase.tableOffset + s176.index * 8);
      },
      checkSharedPayload
    );
  }

  if (checks.length === 0) {
    throw new UnverifiedInputError("vacuous selftest: 0 checks executed");
  }

  // double-check resolveClipRegion & simulate export reachability on baseline
  const reg210 = resolveClipRegion(
    baseBuf,
    baseS210.blockPtr,
    baseS210.clipCount,
    baseBuf.length,
    mlBase.tailOffset + mlBase.count * 72
  );
  const simBase = simulate(baselinePath, {});
  record(
    "a3.baseline.motsim_and_region_export",
    reg210.extent === baseS210.extent &&
      reg210.clipAddrs.length === 3 &&
      simBase.uniqDouble.length === 0 &&
      simBase.uniqOther.length === 0 &&
      !simBase.fatal,
    `resolveClipRegion extent=${reg210.extent}, motsim problems=${simBase.uniqDouble.length + simBase.uniqOther.length}`
  );

  const failed = checks.filter((c) => !c.ok);
  return {
    ok: failed.length === 0,
    exitCode: failed.length === 0 ? EXIT_OK : EXIT_ASSERT_FAIL,
    inputs: {
      baseline: { path: baselinePath, bytes: baseBuf.length, sha256: baseSha },
      candidate: { path: candidatePath, bytes: candBuf.length, sha256: candSha },
    },
    checks,
    failedCount: failed.length,
  };
}

export function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    const code = e?.exitCode ?? EXIT_UNVERIFIED;
    console.error(`ERROR [exit ${code}]: ${e.message}`);
    return code;
  }
  try {
    const res = runSelftest(args);
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`clip-edit-selftest: baseline=${res.inputs.baseline.path} (${res.inputs.baseline.bytes} B, sha256=${res.inputs.baseline.sha256})`);
      console.log(`clip-edit-selftest: candidate=${res.inputs.candidate.path} (${res.inputs.candidate.bytes} B, sha256=${res.inputs.candidate.sha256})`);
      for (const c of res.checks) {
        console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.id}  -- ${c.detail}`);
      }
      console.log(`\n${res.ok ? "ALL PASS" : `FAILED (${res.failedCount})`}: ${res.checks.length - res.failedCount}/${res.checks.length} checks passed -> exit ${res.exitCode}`);
    }
    return res.exitCode;
  } catch (e) {
    const code =
      e instanceof CollisionError
        ? EXIT_COLLISION
        : e instanceof UnverifiedInputError
          ? EXIT_UNVERIFIED
          : EXIT_ASSERT_FAIL;
    if (args?.json) {
      console.log(JSON.stringify({ ok: false, exitCode: code, error: String(e?.message ?? e) }, null, 2));
    } else {
      console.error(`ERROR [exit ${code}]: ${e?.message ?? e}`);
    }
    return code;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = main();
}
