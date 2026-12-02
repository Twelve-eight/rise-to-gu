#!/usr/bin/env node
// hitbox-reconcile.mjs — Universal Kinematics-Peak vs CLIP HitAttackTrack, ARM32 Call-Graph (H0a/H0b)
// & Truth-Table Reconciliation Audit Tool.
//
// Zero hardcoded paths, zero retail assets, zero external npm dependencies.
//
// Checks per attack slot:
//   H0a (DEAD_GU_MOTION_ZERO_CALLS / INCOMPLETE_ARMS_TSV): ARM32 motion call-graph verification catching
//       0-call unreferenced motions (with positive-control bank completeness & cross-species copy guards).
//   H0b (DERIVED_FOLLOWUP_IN_PHASE00): Tail-call derived-only or dynamic-register follow-up motions exposed
//       as standalone Phase00 openers (checked even when `riseTracks=[]`!).
//   H1 (PHASE00_SPURIOUS_HITBOX): Multi-phase combo where Phase00 is a windup/prep phase followed by
//       an attacking Phase01, yet Phase00 carries active EnemyHitAttackTrack(s).
//   H2 (PREMATURE_WINDUP_HITBOX): Hitbox opens >=15f earlier than reference attack row OR opens
//       while head/Cog is retreating backward / rearing up before strike acceleration.
//   H3 (LINGERING_HITBOX): Hitbox remains active >20f past reference window end OR >20f past
//       kinematic settle frame (after peak strike velocity drops to recovery rest).
//   H4 (ZERO_WINDUP_HITBOX / BLANKET_HITBOX_DURATION): Standalone/entry attack opening <=5f
//       or covering >75% of total frames without continuous-charge kinematics.
//
// Usage:
//   node re-rise/audit/hitbox-reconcile.mjs --selftest
//   node re-rise/audit/hitbox-reconcile.mjs (--manifest <json> | --tree <dir> | --mot <file.motlist.528>)
//        [--em <id>] [--slot <id,...>] [--fsm <file.motfsm2.43>] [--rsz-dump <json>]
//        [--gu-tsv <rows.tsv>] [--gu-arms-tsv <arms.tsv>] [--labels <json>] [--json [out]]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as CE from "../clip-edit.mjs";
import { parseRsz } from "../rsz.mjs";
import * as W from "../bhvt-write.mjs";
import {
  createSharedContext,
  specsFromManifest,
  specsFromTree,
  parseMotlistSkeleton,
  decodeMotSlotCurves,
  parseFsmSlotStances,
  qnorm,
  qmul,
  qrot,
  sampleCurve,
} from "./kinematics-lbs-audit.mjs";

// ============================================================================
// Parse optional ARM32 S7 motion call-graph TSV (fn site kind call slot row_or_motion flags)
// ============================================================================
export function parseGuArmCallGraphText(
  rawTsv,
  { em = "", sourceLabel = "<arms-tsv>", inheritedBaselineBufs = null } = {},
) {
  const rawBuf = Buffer.isBuffer(rawTsv) ? rawTsv : Buffer.from(String(rawTsv || ""), "utf8");
  const lines = rawBuf.toString("utf8").trim().split(/\r?\n/);
  if (lines.length < 2) return null;

  let inheritedFrom = null;
  if (inheritedBaselineBufs) {
    const entries = inheritedBaselineBufs instanceof Map
      ? [...inheritedBaselineBufs.entries()].map(([label, buf]) => ({ label, buf }))
      : Array.isArray(inheritedBaselineBufs) ? inheritedBaselineBufs : [];
    for (const item of entries) {
      const otherBuf = Buffer.isBuffer(item.buf) ? item.buf : Buffer.from(String(item.buf || ""), "utf8");
      if (otherBuf.equals(rawBuf)) {
        inheritedFrom = item.label || "baseline";
        break;
      }
    }
  }
  const isInheritedCrossSpecies = inheritedFrom !== null;

  const byFn = new Map();
  let hasDynamicMotionCalls = false;
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].split("\t");
    if (c.length < 6) continue;
    const [fn, site, kind, call, slot, rom, flags = ""] = c;
    const siteNum = Number.parseInt(site, 16) || i;
    if (!byFn.has(fn)) byFn.set(fn, []);
    byFn.get(fn).push({ siteNum, site, kind, call, slot, rom: rom || "", flags });
  }

  const extractMotionIds = (raw) => {
    const s = String(raw || "").trim();
    if (!s) return { ids: [], isDynamic: false };
    const isDynamic = /reg:|<-/.test(s);
    if (/^\d+$/.test(s)) return { ids: [Number(s)], isDynamic: false };
    const parts = s.split("/");
    const parsed = [];
    for (const part of parts) {
      const m = part.trim().match(/^(\d+)(?:\?[a-z]+)?$/);
      if (m) parsed.push(Number(m[1]));
    }
    const hasHighBank = parsed.some((x) => x >= 256);
    const ids = [...new Set(parsed.filter((x) => x > 0 && (!hasHighBank || x >= 16)))];
    return { ids, isDynamic };
  };

  const byMotion = new Map();
  const bankMotionCounts = new Map();
  const ensureRec = (id) => {
    if (!byMotion.has(id)) {
      const guBank = Math.floor(id / 256);
      byMotion.set(id, {
        actionNo: id,
        guBank,
        guIdx: id % 256,
        callCount: 0,
        entryCallCount: 0,
        followupCallCount: 0,
        tailCallFollowupCount: 0,
        blFollowupCount: 0,
        predecessors: new Set(),
        fns: new Set(),
        isDerivedOnly: false,
        isTailCallDerivedOnly: false,
      });
      bankMotionCounts.set(guBank, (bankMotionCounts.get(guBank) || 0) + 1);
    }
    return byMotion.get(id);
  };

  for (const [fn, rows] of byFn.entries()) {
    rows.sort((a, b) => a.siteNum - b.siteNum);
    const motEvents = [];
    for (const r of rows) {
      if (r.kind !== "motion") continue;
      const { ids, isDynamic } = extractMotionIds(r.rom);
      if (isDynamic) hasDynamicMotionCalls = true;
      motEvents.push({ site: r.site, call: r.call, rom: r.rom, ids, isDynamic });
    }
    for (let i = 0; i < motEvents.length; i++) {
      const ev = motEvents[i];
      const prevIds = i > 0 ? motEvents[i - 1].ids : [];
      for (const m of ev.ids) {
        const rec = ensureRec(m);
        rec.callCount++;
        rec.fns.add(fn);
        if (i === 0) rec.entryCallCount++;
        else {
          rec.followupCallCount++;
          for (const p of prevIds) if (p !== m) rec.predecessors.add(p);
          if (ev.call === "b") rec.tailCallFollowupCount++;
          else rec.blFollowupCount++;
        }
      }
    }
  }

  for (const rec of byMotion.values()) {
    // Unconditional derived follow-up: never appears as function entry (i===0) AND only dispatched
    // via tail-call (`b`) after a predecessor. Parallel `bl` branches (e.g. L/R claws) are NOT derived-only.
    rec.isTailCallDerivedOnly =
      rec.callCount > 0 &&
      rec.entryCallCount === 0 &&
      rec.tailCallFollowupCount > 0 &&
      rec.blFollowupCount === 0;
    rec.isDerivedOnly = rec.isTailCallDerivedOnly;
  }

  const isCompleteForBank = (guBank) =>
    !isInheritedCrossSpecies && byMotion.size >= 25 && (bankMotionCounts.get(guBank) || 0) >= 3;

  return {
    path: sourceLabel,
    em,
    fnCount: byFn.size,
    hasDynamicMotionCalls,
    isInheritedCrossSpecies,
    inheritedFrom,
    bankMotionCounts,
    isCompleteForBank,
    byMotion,
  };
}

export function loadGuArmCallGraph(tsvPath, opts = {}) {
  if (!tsvPath || !fs.existsSync(tsvPath)) return null;
  return parseGuArmCallGraphText(fs.readFileSync(tsvPath), {
    sourceLabel: tsvPath,
    ...opts,
  });
}

// ============================================================================
// Resolve AI-reachable FSM Attack states (act_tbl_user_data -> ActNoSwitchState)
// ============================================================================
export function computeAiReachableFsmStates(spec, dump) {
  if (!dump || !spec?.fsmPath || !fs.existsSync(spec.fsmPath)) return null;
  const baseDir = path.resolve(path.dirname(spec.fsmPath), "..");
  const actRoot = path.join(baseDir, "act_tbl_user_data");
  const routineDir = path.join(actRoot, "routine");
  if (!fs.existsSync(routineDir)) return null;

  const seen = new Set();
  const aiActNos = new Set();
  const emReCombo = new RegExp(`${spec.em}_combo_\\d+\\.user`, "gi");
  const emReAct = new RegExp(`${spec.em}_act_\\d+\\.user`, "gi");

  const walkUsr = (absPath) => {
    if (!absPath || seen.has(absPath) || !fs.existsSync(absPath)) return;
    seen.add(absPath);
    const raw = fs.readFileSync(absPath);
    const s16 = raw.toString("utf16le");
    for (const cm of new Set(s16.match(emReCombo) || [])) {
      walkUsr(path.join(actRoot, "combo", `${cm.toLowerCase()}.2`));
    }
    for (const am of new Set(s16.match(emReAct) || [])) {
      walkUsr(path.join(actRoot, "action", `${am.toLowerCase()}.2`));
    }
    let ar;
    try { ar = parseRsz(raw, dump); } catch { return; }
    for (const ins of ar.instances || []) {
      if (ins?.className?.includes("ActionTableData") && typeof ins.fields?._Category === "number" && typeof ins.fields?._TableNo === "number") {
        const pad = String(ins.fields._TableNo).padStart(3, "0");
        const sub = ins.fields._Category === 0 ? "action" : ins.fields._Category === 1 ? "combo" : null;
        const stem = ins.fields._Category === 0 ? "act" : "combo";
        if (sub) walkUsr(path.join(actRoot, sub, `${spec.em}_${stem}_${pad}.user.2`));
      }
      if (ins?.className?.includes("ActionSetAttack") && typeof ins.fields?._ActionNo === "number") {
        aiActNos.add(ins.fields._ActionNo);
      }
    }
  };

  const walkDir = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walkDir(p);
      else if (e.name.endsWith(".user.2")) walkUsr(p);
    }
  };
  walkDir(routineDir);
  if (aiActNos.size === 0) return null;

  const fsm = W.parseFsm(fs.readFileSync(spec.fsmPath));
  W.nodeNames(fsm);
  const { byKey, parentOf, pathOf } = W.fsmTree(fsm.nodes);
  const swNode = fsm.nodes.find((n) => pathOf(n) === "Attack/ActNoSwitchState");
  if (!swNode || !Array.isArray(swNode.stateConditions) || !Array.isArray(swNode.states)) return null;

  const seg3 = parseRsz(fsm.segments[3], dump);
  const seg8 = parseRsz(fsm.segments[8], dump);
  const swParent = parentOf.get(swNode);
  const swSibs = swParent
    ? swParent.children.map((cid, i) => byKey.get(`${cid >>> 0}:${swParent.childrenEx[i] >>> 0}`)).filter(Boolean)
    : [];
  const reachable = new Set();
  for (let i = 0; i < swNode.states.length; i++) {
    const cid = swNode.stateConditions[i] >>> 0;
    if (cid === 0xffffffff) continue;
    const s = (cid & 0x40000000) !== 0 ? seg8 : seg3;
    const ri = s.header.objectRoots[cid & 0x3fffffff];
    const inst = ri != null ? s.instances[ri] : null;
    if (typeof inst?.fields?._ActionNo === "number" && aiActNos.has(inst.fields._ActionNo)) {
      const dstId = swNode.states[i] >>> 0;
      const dstEx = (swNode.statesEx?.[i] ?? 0) >>> 0;
      const dstNode = byKey.get(`${dstId}:${dstEx}`) || swSibs.find((x) => (x.id >>> 0) === dstId);
      if (dstNode) reachable.add(pathOf(dstNode));
    }
  }
  return reachable.size > 0 ? reachable : null;
}

// ============================================================================
// Parse optional reference attack-window TSV (columns: ... actionNo@5, start@6, dur@7, dmg@8, react@9)
// ============================================================================
export function parseGuAttackTsvText(text, sourceLabel = "<tsv>") {
  const lines = String(text || "").trim().split(/\r?\n/);
  if (lines.length < 2) return null;
  const byAction = new Map();
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].split("\t");
    if (c.length < 10) continue;
    const actionNo = Number(c[5]);
    const start = Number(c[6]);
    const dur = Number(c[7]);
    const dmg = Number(c[8]);
    const react = Number(c[9]);
    if (!Number.isFinite(actionNo) || !Number.isFinite(start)) continue;
    const row = {
      variant: c[1],
      table: c[2],
      rowId: Number(c[3]),
      actionNo,
      guBank: Math.floor(actionNo / 256),
      guIdx: actionNo % 256,
      start,
      dur,
      end: start + dur,
      dmg,
      react,
      shapes: c[28] || "",
      confidence: c[18] || "",
    };
    if (!byAction.has(actionNo)) byAction.set(actionNo, []);
    byAction.get(actionNo).push(row);
  }
  return { path: sourceLabel, byAction, totalRows: lines.length - 1 };
}

export function loadGuAttackTsv(tsvPath) {
  if (!tsvPath || !fs.existsSync(tsvPath)) return null;
  return parseGuAttackTsvText(fs.readFileSync(tsvPath, "utf8"), tsvPath);
}

// ============================================================================
// Pure Kinematics Profiler (usable with both real motlists and synthetic trajectories)
// ============================================================================
export function profileFromPositions({ frames, rootPos, cogPos, headPos = null, tailPos = null, armLPos = null, armRPos = null, rootYaw = null }) {
  const speedTotal = new Float32Array(frames);
  const speedRoot = new Float32Array(frames);
  const dist3 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  const distXZ = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]);
  const yawArr = rootYaw || new Array(frames).fill(0);

  for (let f = 1; f < frames; f++) {
    const vr = distXZ(rootPos[f], rootPos[f - 1]);
    const vc = dist3(cogPos[f], cogPos[f - 1]);
    const vh = headPos ? dist3(headPos[f], headPos[f - 1]) : 0;
    const vt = tailPos ? dist3(tailPos[f], tailPos[f - 1]) : 0;
    const vl = Math.max(armLPos ? dist3(armLPos[f], armLPos[f - 1]) : 0, armRPos ? dist3(armRPos[f], armRPos[f - 1]) : 0);
    speedRoot[f] = vr;
    speedTotal[f] = Math.max(vr, vc, vh * 0.85, vt * 0.6, vl * 0.85);
  }

  const smooth = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let s = 0, cnt = 0;
    for (let k = Math.max(1, f - 2); k <= Math.min(frames - 1, f + 2); k++) {
      s += speedTotal[k];
      cnt++;
    }
    smooth[f] = cnt ? s / cnt : 0;
  }

  let peakSpeed = 0, peakFrame = 0;
  for (let f = 1; f < frames; f++) {
    if (smooth[f] > peakSpeed) { peakSpeed = smooth[f]; peakFrame = f; }
  }

  const settleThresh = Math.max(0.075, 0.22 * peakSpeed);
  let activeEndFrame = peakFrame;
  for (let f = frames - 1; f >= peakFrame; f--) {
    if (smooth[f] >= settleThresh) { activeEndFrame = f; break; }
  }

  let rootPeak = 0, rootPeakFrame = 0;
  for (let f = 1; f < frames; f++) {
    if (speedRoot[f] > rootPeak) { rootPeak = speedRoot[f]; rootPeakFrame = f; }
  }
  let rootSettleFrame = frames - 1;
  if (rootPeak > 0.12) {
    rootSettleFrame = rootPeakFrame;
    for (let f = frames - 1; f >= rootPeakFrame; f--) {
      if (speedRoot[f] >= Math.max(0.04, 0.18 * rootPeak)) { rootSettleFrame = f; break; }
    }
  }

  function checkRetreatAt(hitStart, hitEnd) {
    const f0 = Math.max(0, Math.min(frames - 1, Math.round(hitStart)));
    const f1 = Math.max(f0, Math.min(frames - 1, Math.round(Math.min(hitEnd, hitStart + 16))));
    const cogDZ = cogPos[f1][2] - cogPos[f0][2];
    const headDZ = headPos ? headPos[f1][2] - headPos[f0][2] : cogDZ;
    const headDY = headPos ? headPos[f1][1] - headPos[f0][1] : 0;
    const speedAtStart = smooth[f0];
    let maxEarlySpeed = 0;
    for (let f = f0; f <= f1; f++) if (smooth[f] > maxEarlySpeed) maxEarlySpeed = smooth[f];
    let laterPeak = 0, laterPeakF = f0;
    const fEnd = Math.min(frames - 1, Math.round(hitEnd));
    for (let f = f1; f <= fEnd; f++) {
      if (smooth[f] > laterPeak) { laterPeak = smooth[f]; laterPeakF = f; }
    }
    let yawSpan = 0;
    for (let f = f0 + 1; f <= f1; f++) {
      let dy = Math.abs(yawArr[f] - yawArr[f - 1]);
      if (dy > Math.PI) dy = 2 * Math.PI - dy;
      yawSpan += dy;
    }
    const yawDeg = (yawSpan * 180) / Math.PI;
    const isRetreating = yawDeg < 40 && cogDZ <= 0.25 && ((headDZ < -0.25 && headDY > 0.12) || (cogDZ < -0.25 && headDZ < -0.20));
    const isDeadEarly = laterPeak > 0.18 && maxEarlySpeed < 0.25 * laterPeak && (laterPeakF - f0) >= 24;
    return {
      cogDZ: +cogDZ.toFixed(3),
      headDZ: +headDZ.toFixed(3),
      headDY: +headDY.toFixed(3),
      yawDeg: +yawDeg.toFixed(1),
      speedAtStart: +speedAtStart.toFixed(3),
      laterPeak: +laterPeak.toFixed(3),
      laterPeakF,
      isRetreating,
      isDeadEarly,
    };
  }

  const totalRootXZ = distXZ(rootPos[frames - 1], rootPos[0]);
  let maxYawDelta = 0;
  for (let f = 1; f < frames; f++) {
    let dy = Math.abs(yawArr[f] - yawArr[0]);
    if (dy > Math.PI) dy = 2 * Math.PI - dy;
    if (dy > maxYawDelta) maxYawDelta = dy;
  }

  return {
    frames,
    peakSpeed: +peakSpeed.toFixed(3),
    peakFrame,
    activeEndFrame,
    rootPeak: +rootPeak.toFixed(3),
    rootSettleFrame,
    totalRootXZ: +totalRootXZ.toFixed(3),
    maxYawDeg: +((maxYawDelta * 180) / Math.PI).toFixed(1),
    checkRetreatAt,
  };
}

export function profileAttackKinematics(bankData, slotId) {
  const decoded = decodeMotSlotCurves(bankData, slotId);
  if (!decoded) return null;
  const { frames, rowByName } = decoded;
  const { order, listByName, parentName } = bankData;

  const headName = ["Head_00", "Head_01", "Neck_03", "Neck_02"].find((n) => listByName.has(n)) ?? null;
  const tailNames = order.filter((n) => /tail/i.test(n) && !/_TR$/i.test(n));
  const tailTip = tailNames.length ? tailNames[tailNames.length - 1] : null;
  const armL = ["L_Hand_00", "L_Arm_03", "L_Arm_02", "L_Wing_03"].find((n) => listByName.has(n)) ?? null;
  const armR = ["R_Hand_00", "R_Arm_03", "R_Arm_02", "R_Wing_03"].find((n) => listByName.has(n)) ?? null;

  const rootPos = [], cogPos = [], headPos = headName ? [] : null, tailPos = tailTip ? [] : null;
  const armLPos = armL ? [] : null, armRPos = armR ? [] : null;
  const rootYaw = [];

  for (let f = 0; f < frames; f++) {
    const WQ = new Map();
    const WP = new Map();
    for (let oi = 0; oi < order.length; oi++) {
      const n = order[oi];
      const b = listByName.get(n);
      let lq = b.q;
      let lt = b.t;
      const rw = rowByName.get(n);
      if (rw) {
        if (rw.c1) lq = qnorm(sampleCurve(rw.c1, f, true));
        if (rw.c0) lt = sampleCurve(rw.c0, f, false);
      }
      const p = parentName.get(n);
      const pq = p ? WQ.get(p) : [0, 0, 0, 1];
      const pp = p ? WP.get(p) : [0, 0, 0];
      WQ.set(n, qnorm(qmul(pq, lq)));
      const rp = qrot(pq, lt);
      WP.set(n, [rp[0] + pp[0], rp[1] + pp[1], rp[2] + pp[2]]);
    }
    rootPos.push(WP.get("Root") ?? [0, 0, 0]);
    cogPos.push(WP.get("Cog") ?? WP.get("Root") ?? [0, 0, 0]);
    if (headPos) headPos.push(WP.get(headName) ?? [0, 0, 0]);
    if (tailPos) tailPos.push(WP.get(tailTip) ?? [0, 0, 0]);
    if (armLPos) armLPos.push(WP.get(armL) ?? [0, 0, 0]);
    if (armRPos) armRPos.push(WP.get(armR) ?? [0, 0, 0]);
    const cogQ = WQ.get("Cog") ?? WQ.get("Root") ?? [0, 0, 0, 1];
    const fwd = qrot(cogQ, [0, 0, 1]);
    rootYaw.push(Math.atan2(fwd[0], fwd[2]));
  }

  return profileFromPositions({ frames, rootPos, cogPos, headPos, tailPos, armLPos, armRPos, rootYaw });
}

/**
 * Pure per-slot reconciliation engine (H0a dead 0-call, H0b derived follow-up in Phase00,
 * H1 Phase00 spurious, H2 premature windup, H3 lingering, H4 zero-windup/blanket).
 */
export function reconcileSlotHitboxes({
  frames,
  riseTracks = [],
  guWindows = [],
  kin = null,
  isPhase00BeforeAttack = false,
  phase00Context = "",
  isFollowupPhase = false,
  note = null,
  guRef = null,
  guArmGraph = null,
  dynamicRegMeta = null,
  isExposedInPhase00 = false,
  phase00States = [],
  checkArmCallGraph = true,
}) {
  const uniqRiseTracks = [];
  const seenRW = new Set();
  for (const t of riseTracks) {
    const start = Number(t.start);
    const end = Number(t.end);
    const dur = t.dur !== undefined ? Number(t.dur) : +(end - start).toFixed(1);
    const wk = `${start}:${end}`;
    if (seenRW.has(wk)) continue;
    seenRW.add(wk);
    uniqRiseTracks.push({ trackIndex: t.trackIndex ?? 0, start, end, dur, hitDataId: t.hitDataId ?? null });
  }
  uniqRiseTracks.sort((a, b) => a.start - b.start);

  const uniqGuWins = [];
  const seenW = new Set();
  for (const r of guWindows) {
    const end = r.end ?? r.start + r.dur;
    const dur = r.dur ?? end - r.start;
    const wk = `${r.start}:${end}`;
    if (seenW.has(wk)) continue;
    seenW.add(wk);
    uniqGuWins.push({ rowId: r.rowId ?? 0, start: r.start, end, dur });
  }
  uniqGuWins.sort((a, b) => a.start - b.start);

  const issues = [];
  const guActionNo = guRef ? guRef.guBank * 256 + guRef.guIdx : null;
  const armInfo = guArmGraph && guActionNo !== null ? (guArmGraph.byMotion.get(guActionNo) || null) : null;

  // H0a: ARM32 0-call dead GU motion (checked even when riseTracks=[])
  if (checkArmCallGraph && guArmGraph && guRef && guActionNo !== null && guRef.guBank !== 3) {
    if ((!armInfo || armInfo.callCount === 0) && !dynamicRegMeta) {
      if (guArmGraph.isCompleteForBank(guRef.guBank)) {
        issues.push({
          rule: "DEAD_GU_MOTION_ZERO_CALLS",
          severity: "Blocker",
          detail: `GU ${guRef.guBank}:${guRef.guIdx} (actionNo=${guActionNo}) has 0 ARM32 motion calls in ${path.basename(guArmGraph.path)} (dead/unreferenced motion)`,
        });
      } else {
        issues.push({
          rule: "INCOMPLETE_ARMS_TSV",
          severity: "Minor",
          detail: `GU ${guRef.guBank}:${guRef.guIdx} (actionNo=${guActionNo}) absent from partial/inherited ${path.basename(guArmGraph.path)} (total=${guArmGraph.byMotion.size}, bank${guRef.guBank}=${guArmGraph.bankMotionCounts.get(guRef.guBank) || 0}, inherited=${guArmGraph.isInheritedCrossSpecies})`,
        });
      }
    }
  }

  // H0b: Derived/follow-up-only motion exposed in Phase00 (checked even when riseTracks=[])
  if (isExposedInPhase00) {
    const p0StatesStr = phase00States.length ? [...new Set(phase00States)].join(",") : "Phase00";
    const hasActiveHits = uniqRiseTracks.length > 0;
    const minHitStartPre = hasActiveHits ? Math.min(...uniqRiseTracks.map((t) => t.start)) : Infinity;
    const guAllowsEarlyOpener = uniqGuWins.some((w) => w.start <= 8);
    const hitTag = hasActiveHits ? `hit@f${minHitStartPre}` : "tracks=[]";
    const ownArmDerived = Boolean(armInfo && armInfo.isDerivedOnly && guArmGraph && !guArmGraph.isInheritedCrossSpecies);
    if (ownArmDerived || dynamicRegMeta?.derivedOnly) {
      const predStr = armInfo ? ([...armInfo.predecessors].map((p) => `${Math.floor(p / 256)}:${p % 256}`).join(",") || "none") : "dynamic-reg";
      const detailSrc = dynamicRegMeta?.derivedOnly
        ? `documented dynamic-reg derived-only follow-up (${dynamicRegMeta.note || "derivedOnly"})`
        : `ARM32 tail-call derived-only follow-up (0 entry calls, ${armInfo.tailCallFollowupCount} tail-call(s) after [${predStr}])`;
      issues.push({
        rule: "DERIVED_FOLLOWUP_IN_PHASE00",
        severity: "Blocker",
        detail: `GU ${guRef ? `${guRef.guBank}:${guRef.guIdx} (mot ${guActionNo})` : "unmapped"} is ${detailSrc}, yet exposed in Phase00 [${p0StatesStr}] with ${hitTag}`,
      });
    } else if (
      guArmGraph &&
      !guArmGraph.isInheritedCrossSpecies &&
      hasActiveHits &&
      minHitStartPre <= 6 &&
      !guAllowsEarlyOpener &&
      Boolean(guRef && guArmGraph.isCompleteForBank(guRef.guBank)) &&
      (!armInfo || armInfo.entryCallCount === 0)
    ) {
      issues.push({
        rule: "DERIVED_FOLLOWUP_IN_PHASE00",
        severity: "Blocker",
        detail: `GU ${guRef ? `${guRef.guBank}:${guRef.guIdx} (mot ${guActionNo})` : "unmapped"} has 0 standalone ARM32 entry calls and instant <=6f hit (f${minHitStartPre}) while exposed in Phase00 [${p0StatesStr}]`,
      });
    }
  }

  // H1: Multi-phase Phase00 spurious hitbox
  if (isPhase00BeforeAttack && uniqRiseTracks.length > 0) {
    issues.push({
      rule: "PHASE00_SPURIOUS_HITBOX",
      severity: "Major",
      detail: `Multi-phase Phase00 (${phase00Context || "prep->attack"}) carries active hit tracks [${uniqRiseTracks.map((t) => `t${t.trackIndex}[${t.start}..${t.end}]`).join(", ")}]`,
    });
  }

  for (const tr of uniqRiseTracks) {
    let matchedGu = null;
    if (uniqGuWins.length > 0 && !isPhase00BeforeAttack) {
      if (uniqGuWins.length === 1) {
        matchedGu = uniqGuWins[0];
      } else {
        const mid = (tr.start + tr.end) / 2;
        let bestDist = Infinity;
        for (const gw of uniqGuWins) {
          const d = Math.abs(mid - (gw.start + gw.end) / 2);
          if (d < bestDist) { bestDist = d; matchedGu = gw; }
        }
      }
    }

    let h2Hit = false;
    if (matchedGu && matchedGu.start - tr.start >= 15) {
      const earlyF = +(matchedGu.start - tr.start).toFixed(1);
      h2Hit = true;
      issues.push({
        rule: "PREMATURE_WINDUP_HITBOX",
        severity: earlyF >= 20 ? "Blocker" : "Major",
        track: `t${tr.trackIndex}[${tr.start}..${tr.end}]`,
        detail: `Opens ${earlyF}f earlier than reference row ${matchedGu.rowId} [${matchedGu.start}..${matchedGu.end}]${note ? ` (${note})` : ""}`,
      });
    }

    const guConfirmedStart = Boolean(matchedGu && tr.start >= matchedGu.start - 5);
    if (!h2Hit && !guConfirmedStart && !isPhase00BeforeAttack && kin) {
      const ret = kin.checkRetreatAt(tr.start, tr.end);
      if (ret.isRetreating) {
        issues.push({
          rule: "PREMATURE_WINDUP_HITBOX",
          severity: "Major",
          track: `t${tr.trackIndex}[${tr.start}..${tr.end}]`,
          detail: `Opens during backward retreat / rear-up windup (headDZ=${ret.headDZ}m, headDY=${ret.headDY}m, cogDZ=${ret.cogDZ}m)`,
        });
      } else if (ret.isDeadEarly && tr.start < 35) {
        issues.push({
          rule: "PREMATURE_WINDUP_HITBOX",
          severity: "Minor",
          track: `t${tr.trackIndex}[${tr.start}..${tr.end}]`,
          detail: `Opens ${Math.round(ret.laterPeakF - tr.start)}f before strike acceleration peak (v@${tr.start}=${ret.speedAtStart}m/f vs peak=${ret.laterPeak}m/f@f${ret.laterPeakF})`,
        });
      }
    }

    let h3Hit = false;
    if (matchedGu && matchedGu.dur < 180 && tr.end - matchedGu.end > 20) {
      const lingerF = +(tr.end - matchedGu.end).toFixed(1);
      h3Hit = true;
      issues.push({
        rule: "LINGERING_HITBOX",
        severity: lingerF >= 30 ? "Blocker" : "Major",
        track: `t${tr.trackIndex}[${tr.start}..${tr.end}]`,
        detail: `Lingers ${lingerF}f past reference row ${matchedGu.rowId} end f${matchedGu.end} (hit end f${tr.end}/${frames}f)`,
      });
    }

    if (!h3Hit && !isPhase00BeforeAttack && kin && kin.peakSpeed > 0.12) {
      const settleF = kin.rootPeak > 0.12 ? Math.max(kin.activeEndFrame, kin.rootSettleFrame) : kin.activeEndFrame;
      const lingerF = +(tr.end - settleF).toFixed(1);
      if (lingerF > 20 && settleF > 10 && tr.end <= frames + 2) {
        issues.push({
          rule: "LINGERING_HITBOX",
          severity: lingerF >= 35 ? "Blocker" : "Major",
          track: `t${tr.trackIndex}[${tr.start}..${tr.end}]`,
          detail: `Lingers ${lingerF}f past kinematic settle f${settleF} (peak v=${kin.peakSpeed}m/f@f${kin.peakFrame}, hit end f${tr.end}/${frames}f)`,
        });
      }
    }

    const durRatio = frames > 0 ? tr.dur / frames : 0;
    if (!isPhase00BeforeAttack && !isFollowupPhase && tr.start <= 5 && frames >= 50) {
      if (!(matchedGu && matchedGu.start <= 8)) {
        issues.push({
          rule: "ZERO_WINDUP_HITBOX",
          severity: "Major",
          track: `t${tr.trackIndex}[${tr.start}..${tr.end}]`,
          detail: `Standalone/entry attack opens at f${tr.start} (<=5f windup on ${frames}f motion)`,
        });
      }
    }
    if (!isPhase00BeforeAttack && durRatio > 0.75 && frames >= 60 && kin && kin.totalRootXZ < 6.0) {
      if (!(matchedGu && matchedGu.dur / frames > 0.70)) {
        issues.push({
          rule: "BLANKET_HITBOX_DURATION",
          severity: "Minor",
          track: `t${tr.trackIndex}[${tr.start}..${tr.end}]`,
          detail: `Hitbox spans ${tr.dur}/${frames}f (${Math.round(durRatio * 100)}%) on low-travel move (rootXZ=${kin.totalRootXZ}m)`,
        });
      }
    }
  }

  const sevRank = { Blocker: 0, Major: 1, Minor: 2 };
  issues.sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);
  return { issues, severity: issues.length ? issues[0].severity : null };
}

function readHitTracks(buf, names, slotId, motFrames) {
  let slotInfo;
  try {
    slotInfo = CE.readSlot(buf, names, slotId);
  } catch (e) {
    const msg = e?.message || String(e);
    if (/has no clip block/i.test(msg)) {
      return { ok: true, clipFrames: motFrames, tracks: [] };
    }
    return { ok: false, error: msg, clipFrames: motFrames, tracks: [] };
  }
  const clips = slotInfo.clips || [];
  if (!clips.length) return { ok: true, clipFrames: motFrames, tracks: [] };
  let clipFrames = clips[0].frames || motFrames;
  const active = [];
  for (const cl of clips) {
    const clFrames = cl.frames > 0 ? cl.frames : motFrames;
    if (clFrames > clipFrames) clipFrames = clFrames;
    for (const tr of cl.tracks || []) {
      if (!/EnemyHitAttackTrack$/.test(tr.cls || "")) continue;
      const w = tr.window;
      if (!w) continue;
      const start = w.start;
      const end = w.end;
      if (start >= clFrames - 0.5 || end <= start + 0.01) continue;
      let hitDataId = null;
      for (const k of tr.keys || []) {
        const keyField = k.key?.field;
        if (keyField === "_hitDataId" || keyField === "HitDataId") {
          hitDataId = k.params?.[0]?.param?.value ?? k.params?.[0]?.value ?? hitDataId;
        }
        for (const p of k.params || []) {
          if (p.name === "_hitDataId" || p.name === "HitDataId") hitDataId = p.value ?? p.samples?.[0]?.value ?? null;
        }
      }
      active.push({ trackIndex: tr.index, start: +start.toFixed(1), end: +end.toFixed(1), dur: +(end - start).toFixed(1), hitDataId });
    }
  }
  return { ok: true, clipFrames: +clipFrames.toFixed(1), tracks: active };
}

function buildGuSlotMapping(entLabels) {
  const map = new Map();
  for (const [slotKey, v] of Object.entries(entLabels || {})) {
    if (!v || !v.gu) continue;
    const s = String(v.gu).trim();
    let m = s.match(/^(\d+):(\d+)$/);
    if (m) { map.set(slotKey, { guBank: Number(m[1]), guIdx: Number(m[2]), name: v.role || "" }); continue; }
    m = s.match(/lmt\s+(?:\d+_)?(\d+)\s+#(\d+)/i);
    if (m) map.set(slotKey, { guBank: Number(m[1]), guIdx: Number(m[2]), name: v.role || "" });
  }
  return map;
}

export function auditEntityHitboxes(
  spec,
  ctx = {},
  {
    overrideHits = null,
    overrideGuMap = null,
    overrideReachableStates = null,
    guTsv = null,
    guArmGraph = null,
    dynamicRegWhitelist = new Map(),
  } = {},
) {
  const { dump = null, labels = { entities: {} }, names = CE.loadNames("") } = ctx;
  let activeLabels = labels;
  if (spec.labelsPath && fs.existsSync(spec.labelsPath)) {
    try { activeLabels = JSON.parse(fs.readFileSync(spec.labelsPath, "utf8")); } catch { activeLabels = labels; }
  }
  const globalSlots = spec.emtype ? (labels.entities?.[String(spec.emtype)]?.slots ?? {}) : {};
  const specSlots = spec.emtype && activeLabels !== labels ? (activeLabels.entities?.[String(spec.emtype)]?.slots ?? {}) : {};
  const entLabels = { ...globalSlots, ...specSlots };
  const guMap = buildGuSlotMapping(entLabels);
  const { slotMeta } = parseFsmSlotStances(spec.fsmPath, dump);
  const reachableStates = overrideReachableStates !== null ? overrideReachableStates : computeAiReachableFsmStates(spec, dump);

  const bankBufs = new Map();
  const bankSkls = new Map();
  const slotHitCache = new Map();
  const targetBanks = [...spec.motlists.keys()].sort((a, b) => a - b);

  for (const bank of targetBanks) {
    const p = spec.motlists.get(bank);
    if (!p || !fs.existsSync(p)) continue;
    const buf = fs.readFileSync(p);
    bankBufs.set(bank, buf);
    const skl = parseMotlistSkeleton(buf);
    if (skl) bankSkls.set(bank, skl);
  }

  const getSlotHits = (bank, slotId) => {
    const k = `${bank}:${slotId}`;
    if (overrideHits && overrideHits.has(k)) return overrideHits.get(k);
    if (slotHitCache.has(k)) return slotHitCache.get(k);
    const buf = bankBufs.get(bank);
    const skl = bankSkls.get(bank);
    if (!buf || !skl || !skl.slotToEntry.has(slotId)) {
      const empty = { ok: false, clipFrames: 0, tracks: [] };
      slotHitCache.set(k, empty);
      return empty;
    }
    const ei = skl.slotToEntry.get(slotId);
    const mot = skl.ml.payloads[skl.ml.entries[ei]];
    const res = readHitTracks(buf, names, slotId, mot?.frames ?? 0);
    slotHitCache.set(k, res);
    return res;
  };

  const findings = [];
  let customAttackSlotsChecked = 0;

  for (const bank of targetBanks) {
    const skl = bankSkls.get(bank);
    if (!skl) continue;
    const allSlots = spec.onlySlots?.length
      ? spec.onlySlots.filter((s) => skl.slotToEntry.has(s))
      : [...skl.slotToEntry.keys()].sort((a, b) => a - b);

    for (const slotId of allSlots) {
      const slotKey = `${bank}:${slotId}`;
      const lbl = entLabels[slotKey] || null;
      const hasOverrideGu = Boolean(overrideGuMap && overrideGuMap.has(slotKey));
      const fsmInfo = slotMeta.get(slotKey) || null;
      const isFsmGuSlot = Boolean(fsmInfo && [...fsmInfo.states].some((s) => /(?:^|\/)Gu/i.test(s)));
      const isCustom = spec.onlySlots?.length || slotId >= 30000 || lbl?.src === "GU-new" || hasOverrideGu || guMap.has(slotKey) || isFsmGuSlot;
      if (!isCustom) continue;

      const hitInfo = getSlotHits(bank, slotId);
      const guRef = (overrideGuMap && overrideGuMap.get(slotKey)) || guMap.get(slotKey) || null;
      const guActionNo = guRef ? guRef.guBank * 256 + guRef.guIdx : null;
      const activePhaseRefs = fsmInfo && fsmInfo.phaseRefs.length > 0
        ? (reachableStates && reachableStates.size > 0
            ? fsmInfo.phaseRefs.filter((pr) => reachableStates.has(pr.statePath))
            : fsmInfo.phaseRefs)
        : [];
      const isAiUnreachable = Boolean(!hasOverrideGu && reachableStates && reachableStates.size > 0 && activePhaseRefs.length === 0);
      if (isAiUnreachable) continue;

      const extraIssues = [];
      if (hitInfo.error) {
        extraIssues.push({
          rule: "CLIP_READ_ERROR",
          severity: "Blocker",
          detail: `CE.readSlot(${slotKey}) failed: ${hitInfo.error}`,
        });
      }

      const hasActiveHits = hitInfo.ok && hitInfo.tracks.length > 0;
      const role = lbl?.role || guRef?.name || (fsmInfo ? [...fsmInfo.states][0] : "");
      const kin = hasActiveHits ? profileAttackKinematics(skl, slotId) : null;
      const frames = kin ? kin.frames : hitInfo.clipFrames;
      const tsvRows = guTsv && guActionNo !== null ? (guTsv.byAction.get(guActionNo) || []).filter((r) => r.dmg > 0 && r.dur > 0) : [];

      const p0Refs = activePhaseRefs.filter((pr) => pr.nonTurnIndex === 0);
      const isExposedInPhase00 = p0Refs.length > 0 && (slotId >= 30000 || hasOverrideGu);
      const phase00States = p0Refs.map((p) => p.statePath);
      const dynMeta = guActionNo !== null ? (dynamicRegWhitelist.get(`${spec.em}:${guActionNo}`) || null) : null;

      let isPhase00BeforeAttack = false;
      let phase00Context = "";
      if (activePhaseRefs.length > 0 && hasActiveHits) {
        for (const pr of activePhaseRefs) {
          if (pr.nonTurnIndex === 0 && pr.totalNonTurnPhases >= 2 && pr.nextPairs.length > 0) {
            const nextHasHits = pr.nextPairs.some((np) => {
              const nh = getSlotHits(np.bank, np.motion);
              return nh.ok && nh.tracks.length > 0;
            });
            if (nextHasHits) {
              const maxRiseDur = Math.max(...hitInfo.tracks.map((t) => t.dur));
              const durFrac = frames > 0 ? maxRiseDur / frames : 0;
              const isPrepName = /somersault|unit7_9|prep|start|charge|lead|windup|takeoff/i.test(`${pr.statePath} ${role}`);
              const guHasNoOwnHit = guTsv && guActionNo !== null && (guTsv.byAction.get(guActionNo)?.length ?? 0) === 0;
              const lowMotionPrep = kin && kin.totalRootXZ < 2.5 && kin.peakSpeed < 0.35;
              if (guHasNoOwnHit || (isPrepName && durFrac >= 0.55) || (lowMotionPrep && durFrac >= 0.55)) {
                isPhase00BeforeAttack = true;
                phase00Context = `${pr.statePath}/${pr.phaseName}`;
                break;
              }
            }
          }
        }
      }

      const isFollowupPhase = Boolean(activePhaseRefs.length > 0 && activePhaseRefs.every((pr) => pr.nonTurnIndex > 0));
      const rec = reconcileSlotHitboxes({
        frames,
        riseTracks: hasActiveHits ? hitInfo.tracks : [],
        guWindows: tsvRows,
        kin,
        isPhase00BeforeAttack,
        phase00Context,
        isFollowupPhase,
        guRef,
        guArmGraph,
        dynamicRegMeta: dynMeta,
        isExposedInPhase00,
        phase00States,
        checkArmCallGraph: slotId >= 30000 || hasOverrideGu,
      });

      const allIssues = [...extraIssues, ...rec.issues];
      if (!hasActiveHits && allIssues.length === 0) continue;
      customAttackSlotsChecked++;

      if (allIssues.length > 0) {
        const sevRank = { Blocker: 0, Major: 1, Minor: 2 };
        allIssues.sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);
        findings.push({
          slot: slotKey, bank, slotId, role, frames,
          guRef: guRef ? `${guRef.guBank}:${guRef.guIdx}` : null,
          riseHits: hitInfo.tracks.map((t) => `t${t.trackIndex}[${t.start}..${t.end}]`),
          kinSummary: kin ? { peakV: kin.peakSpeed, peakF: kin.peakFrame, settleF: kin.activeEndFrame, rootXZ: kin.totalRootXZ } : null,
          severity: allIssues[0].severity,
          issues: allIssues,
        });
      }
    }
  }

  return {
    entity: { id: spec.id, em: spec.em, v: spec.v },
    guData: {
      hasTsv: Boolean(guTsv),
      tsvRows: guTsv?.totalRows ?? 0,
      hasArmsTsv: Boolean(guArmGraph),
      armsTsvPath: guArmGraph?.path ?? null,
      armsMotionsIndexed: guArmGraph?.byMotion.size ?? 0,
    },
    customAttackSlotsChecked,
    findings,
    counts: {
      total: findings.length,
      blockers: findings.filter((x) => x.severity === "Blocker").length,
      majors: findings.filter((x) => x.severity === "Major").length,
      minors: findings.filter((x) => x.severity === "Minor").length,
      deadZeroCalls: findings.filter((x) => x.issues.some((i) => i.rule === "DEAD_GU_MOTION_ZERO_CALLS")).length,
      derivedPhase00: findings.filter((x) => x.issues.some((i) => i.rule === "DERIVED_FOLLOWUP_IN_PHASE00")).length,
      phase00: findings.filter((x) => x.issues.some((i) => i.rule === "PHASE00_SPURIOUS_HITBOX")).length,
      premature: findings.filter((x) => x.issues.some((i) => i.rule === "PREMATURE_WINDUP_HITBOX")).length,
      lingering: findings.filter((x) => x.issues.some((i) => i.rule === "LINGERING_HITBOX")).length,
    },
  };
}

// ============================================================================
// Zero-retail-asset clean-room selftest (H0a/H0b/H1/H2/H3/H4 positive + negative)
// ============================================================================
export function runSelfTest() {
  const frames = 120;
  const rootPos = [], cogPos = [], headPos = [];
  for (let f = 0; f < frames; f++) {
    let rz = 0, cz = 0, hz = 0, hy = 1.6;
    if (f < 30) {
      const t = f / 29;
      cz = -0.35 * t;
      hz = -0.50 * t;
      hy = 1.6 + 0.40 * t;
    } else if (f <= 55) {
      const t = (f - 30) / 25;
      rz = 4.0 * t;
      cz = -0.35 + 4.35 * t;
      hz = -0.50 + 4.80 * t;
      hy = 2.0 - 0.50 * t;
    } else {
      rz = 4.0; cz = 4.0; hz = 4.3; hy = 1.5;
    }
    rootPos.push([0, 0, rz]);
    cogPos.push([0, 1.5, cz]);
    headPos.push([0, hy, hz]);
  }
  const kin = profileFromPositions({ frames, rootPos, cogPos, headPos });

  // 1. POS-H1: Phase00 spurious hitbox
  const rH1 = reconcileSlotHitboxes({
    frames: 100,
    riseTracks: [{ trackIndex: 1, start: 20, end: 85 }],
    isPhase00BeforeAttack: true,
    phase00Context: "Combo/Phase00",
  });
  if (!rH1.issues.some((i) => i.rule === "PHASE00_SPURIOUS_HITBOX")) throw new Error("POS-H1 failed");

  // 2. POS-H2/H3/H4 (kinematic-only without truth table)
  const rKinBad = reconcileSlotHitboxes({
    frames,
    riseTracks: [{ trackIndex: 1, start: 4, end: 95 }],
    kin,
  });
  const rulesBad = new Set(rKinBad.issues.map((i) => i.rule));
  if (!rulesBad.has("PREMATURE_WINDUP_HITBOX") || !rulesBad.has("LINGERING_HITBOX") || !rulesBad.has("ZERO_WINDUP_HITBOX")) {
    throw new Error(`POS-H2/H3/H4 failed: got [${[...rulesBad].join(",")}]`);
  }

  // 3. POS-H2/H3 (truth-table mode)
  const rTsvBad = reconcileSlotHitboxes({
    frames: 150,
    riseTracks: [{ trackIndex: 1, start: 20, end: 105 }],
    guWindows: [{ rowId: 13, start: 48, dur: 32, end: 80 }],
  });
  if (!rTsvBad.issues.some((i) => i.rule === "PREMATURE_WINDUP_HITBOX" && i.severity === "Blocker") ||
      !rTsvBad.issues.some((i) => i.rule === "LINGERING_HITBOX")) {
    throw new Error(`POS-TSV failed: ${JSON.stringify(rTsvBad.issues)}`);
  }

  // 4. NEG clean window -> 0 issues
  const rClean = reconcileSlotHitboxes({
    frames,
    riseTracks: [{ trackIndex: 1, start: 32, end: 58 }],
    guWindows: [{ rowId: 1, start: 32, dur: 24, end: 56 }],
    kin,
  });
  if (rClean.issues.length !== 0) {
    throw new Error(`NEG clean window failed: ${JSON.stringify(rClean.issues)}`);
  }

  // 5. H0a & H0b ARM32 call-graph synthetic controls (complete bank, partial bank, cross-species copy, tail-call vs parallel bl)
  const tsvRows = ["fn\tsite\tkind\tcall\tslot\trow_or_motion\tflags"];
  // Populate >=25 distinct motions including >=3 in bank 4 so isCompleteForBank(4) === true
  for (let i = 1; i <= 24; i++) {
    tsvRows.push(`0x10${i.toString(16)}\t0x10${i.toString(16)}0\tmotion\tbl\t\t${i}\t`);
  }
  tsvRows.push("0x2000\t0x2004\tmotion\tbl\t\t1033\t"); // bank 4 entry
  tsvRows.push("0x2000\t0x2010\tmotion\tb\t\t1035\t");  // bank 4 tail-call derived-only follow-up!
  tsvRows.push("0x2100\t0x2104\tmotion\tbl\t\t1040\t"); // bank 4 entry
  tsvRows.push("0x2200\t0x2204\tmotion\tbl\t\t583\t");  // bank 2 left claw entry
  tsvRows.push("0x2200\t0x2210\tmotion\tbl\t\t584\t");  // bank 2 parallel right claw (bl, NOT tail-call derived-only!)
  const completeTsv = tsvRows.join("\n");
  const completeGraph = parseGuArmCallGraphText(completeTsv, { em: "em001", sourceLabel: "synth-em001-arms.tsv" });
  if (!completeGraph.isCompleteForBank(4)) throw new Error("POS-ARM32 complete bank 4 failed");
  if (!completeGraph.byMotion.get(1035)?.isDerivedOnly) throw new Error("POS-ARM32 tail-call 1035 should be isDerivedOnly");
  if (completeGraph.byMotion.get(584)?.isDerivedOnly) throw new Error("NEG-ARM32 parallel bl 584 must NOT be isDerivedOnly");

  // H0a dead 0-call motion on complete bank -> Blocker DEAD_GU_MOTION_ZERO_CALLS (even with tracks=[])
  const rDead = reconcileSlotHitboxes({
    frames: 80,
    riseTracks: [],
    guRef: { guBank: 4, guIdx: 48 }, // 1072 -> 0 calls
    guArmGraph: completeGraph,
  });
  if (!rDead.issues.some((i) => i.rule === "DEAD_GU_MOTION_ZERO_CALLS" && i.severity === "Blocker")) {
    throw new Error(`POS-H0a dead 0-call failed: ${JSON.stringify(rDead.issues)}`);
  }

  // H0a partial table -> downgrades to Minor INCOMPLETE_ARMS_TSV
  const partialGraph = parseGuArmCallGraphText(
    "fn\tsite\tkind\tcall\tslot\trow_or_motion\tflags\n0x1000\t0x1004\tmotion\tbl\t\t1\t\n",
    { em: "em020", sourceLabel: "synth-partial.tsv" },
  );
  const rPartial = reconcileSlotHitboxes({
    frames: 80,
    riseTracks: [],
    guRef: { guBank: 9, guIdx: 20 },
    guArmGraph: partialGraph,
  });
  if (!rPartial.issues.some((i) => i.rule === "INCOMPLETE_ARMS_TSV" && i.severity === "Minor")) {
    throw new Error(`POS-H0a partial bank guard failed: ${JSON.stringify(rPartial.issues)}`);
  }

  // H0a cross-species identical table -> isInheritedCrossSpecies=true -> gated from false Blocker
  const inhGraph = parseGuArmCallGraphText(completeTsv, {
    em: "em002",
    sourceLabel: "synth-em002-copy.tsv",
    inheritedBaselineBufs: [{ label: "em001_00/em001-arms.tsv", buf: completeTsv }],
  });
  if (!inhGraph.isInheritedCrossSpecies || inhGraph.isCompleteForBank(4)) {
    throw new Error("NEG-H0a inherited cross-species copy guard failed");
  }

  // H0b tail-call derived-only exposed in Phase00 with tracks=[] -> Blocker DERIVED_FOLLOWUP_IN_PHASE00
  const rDerZero = reconcileSlotHitboxes({
    frames: 60,
    riseTracks: [],
    guRef: { guBank: 4, guIdx: 11 }, // 1035
    guArmGraph: completeGraph,
    isExposedInPhase00: true,
    phase00States: ["Attack/GuSynth_Swoop"],
  });
  if (!rDerZero.issues.some((i) => i.rule === "DERIVED_FOLLOWUP_IN_PHASE00" && i.severity === "Blocker")) {
    throw new Error(`POS-H0b tail-call derived tracks=[] failed: ${JSON.stringify(rDerZero.issues)}`);
  }

  // H0b dynamic-reg derived-only exposed in Phase00 with hit@f7 -> Blocker DERIVED_FOLLOWUP_IN_PHASE00
  const rDerDyn = reconcileSlotHitboxes({
    frames: 60,
    riseTracks: [{ trackIndex: 1, start: 7, end: 20 }],
    guRef: { guBank: 2, guIdx: 2 },
    guArmGraph: completeGraph,
    dynamicRegMeta: { derivedOnly: true, note: "dynamic-reg dash follow-up" },
    isExposedInPhase00: true,
    phase00States: ["Attack/GuSynth_DashBite"],
  });
  if (!rDerDyn.issues.some((i) => i.rule === "DERIVED_FOLLOWUP_IN_PHASE00" && i.severity === "Blocker")) {
    throw new Error(`POS-H0b dynamic-reg derived failed: ${JSON.stringify(rDerDyn.issues)}`);
  }

  // NEG-H0b partial/inherited TSVs must NOT emit false Blocker DERIVED_FOLLOWUP_IN_PHASE00 on early hits
  const rPartEarly = reconcileSlotHitboxes({
    frames: 60,
    riseTracks: [{ trackIndex: 1, start: 4, end: 20 }],
    guRef: { guBank: 2, guIdx: 55 },
    guArmGraph: partialGraph,
    isExposedInPhase00: true,
    phase00States: ["Attack/GuSynth_PartialEarly"],
  });
  if (rPartEarly.issues.some((i) => i.rule === "DERIVED_FOLLOWUP_IN_PHASE00")) {
    throw new Error(`NEG-H0b partial TSV false Blocker: ${JSON.stringify(rPartEarly.issues)}`);
  }
  // Partial TSV where target motion IS present with a non-entry parallel bl (entryCallCount=0, isDerivedOnly=false)
  const partialWithBlGraph = parseGuArmCallGraphText(
    "fn\tsite\tkind\tcall\tslot\trow_or_motion\tflags\n0x5000\t0x5004\tmotion\tbl\t\t1030\t\n0x5000\t0x5010\tmotion\tbl\t\t1031\t\n",
    { em: "em001" },
  );
  const rPartBlEarly = reconcileSlotHitboxes({
    frames: 60,
    riseTracks: [{ trackIndex: 1, start: 4, end: 20 }],
    guRef: { guBank: 4, guIdx: 7 }, // 1031
    guArmGraph: partialWithBlGraph,
    isExposedInPhase00: true,
    phase00States: ["Attack/GuSynth_PartialBlEarly"],
  });
  if (rPartBlEarly.issues.some((i) => i.rule === "DERIVED_FOLLOWUP_IN_PHASE00")) {
    throw new Error(`NEG-H0b partial TSV (present parallel bl) false Blocker: ${JSON.stringify(rPartBlEarly.issues)}`);
  }
  const rInhEarly = reconcileSlotHitboxes({
    frames: 60,
    riseTracks: [{ trackIndex: 1, start: 4, end: 20 }],
    guRef: { guBank: 4, guIdx: 11 },
    guArmGraph: inhGraph,
    isExposedInPhase00: true,
    phase00States: ["Attack/GuSynth_InheritedEarly"],
  });
  if (rInhEarly.issues.some((i) => i.rule === "DERIVED_FOLLOWUP_IN_PHASE00")) {
    throw new Error(`NEG-H0b inherited TSV false Blocker: ${JSON.stringify(rInhEarly.issues)}`);
  }

  console.log("SELFTEST PASS: hitbox-reconcile.mjs (11/11 synthetic controls: H0a dead/partial/inherited, H0b tail-call/dynamic-reg/parallel-bl/partial-inh guards, H1 Phase00, H2/H3/H4 kinematic & truth-table, NEG clean)");
  return true;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : null;
  };
  if (args.includes("--selftest")) {
    runSelfTest();
  } else {
    const rszDumpPath = getArg("--rsz-dump") || process.env.RSZ_DUMP || null;
    const ctx = createSharedContext({ rszDumpPath, labelsPath: getArg("--labels") });
    ctx.names = CE.loadNames(rszDumpPath || "");
    const guTsv = loadGuAttackTsv(getArg("--gu-tsv"));
    const guArmGraph = loadGuArmCallGraph(getArg("--gu-arms-tsv"), { em: getArg("--em") || "" });
    try {
      let specs = [];
      const filterEm = getArg("--em");
      if (getArg("--manifest")) specs = specsFromManifest(getArg("--manifest"), filterEm);
      else if (getArg("--tree")) specs = specsFromTree(getArg("--tree"), filterEm);
      else if (getArg("--mot")) {
        const motlists = new Map([[Number(getArg("--bank") ?? 2), getArg("--mot")]]);
        const onlySlots = getArg("--slot") ? getArg("--slot").split(",").map(Number) : null;
        specs = [{ id: filterEm || "custom", em: filterEm || "custom", v: "00", emtype: null, motlists, onlySlots, fsmPath: getArg("--fsm") }];
      } else {
        console.error("Usage: node hitbox-reconcile.mjs --selftest | (--manifest <json> | --tree <dir> | --mot <motlist>) [--slot <id,...>] [--fsm <motfsm2>] [--rsz-dump <json>] [--gu-tsv <rows.tsv>] [--gu-arms-tsv <arms.tsv>] [--json [out]]");
        process.exitCode = 2;
      }
      if (specs.length > 0) {
        const results = specs.map((sp) => auditEntityHitboxes(sp, ctx, { guTsv, guArmGraph }));
        const jsonOut = getArg("--json");
        if (jsonOut) {
          fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
          fs.writeFileSync(jsonOut, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2), "utf8");
        } else if (args.includes("--json")) {
          console.log(JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
        } else {
          for (const r of results) {
            console.log(`${r.entity.id} | checked=${r.customAttackSlotsChecked} findings=${r.counts.total} (B:${r.counts.blockers} M:${r.counts.majors} m:${r.counts.minors} | Dead0:${r.counts.deadZeroCalls} DerP0:${r.counts.derivedPhase00})`);
            for (const f of r.findings) console.log(`  [${f.severity}] ${f.slot} (${f.role}) -> ${f.issues.map((i) => `${i.rule}: ${i.detail}`).join(" ; ")}`);
          }
        }
      }
    } finally {
      ctx.pak.close();
    }
  }
}
