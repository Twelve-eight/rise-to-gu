#!/usr/bin/env node
// hitbox-reconcile.mjs — Universal Kinematics-Peak vs CLIP HitAttackTrack & Truth-Table Reconciliation Audit Tool.
//
// Zero hardcoded paths, zero retail assets, zero external npm dependencies.
//
// Checks per attack slot:
//   H1 (PHASE00_SPURIOUS_HITBOX): Multi-phase combo where Phase00 is a windup/prep phase followed by
//      an attacking Phase01, yet Phase00 carries active EnemyHitAttackTrack(s).
//   H2 (PREMATURE_WINDUP_HITBOX): Hitbox opens >=15f earlier than reference attack row OR opens
//      while head/Cog is retreating backward / rearing up before strike acceleration.
//   H3 (LINGERING_HITBOX): Hitbox remains active >20f past reference window end OR >20f past
//      kinematic settle frame (after peak strike velocity drops to recovery rest).
//   H4 (ZERO_WINDUP_HITBOX / BLANKET_HITBOX_DURATION): Standalone/entry attack opening <=5f
//      or covering >75% of total frames without continuous-charge kinematics.
//
// Usage:
//   node re-rise/audit/hitbox-reconcile.mjs --selftest
//   node re-rise/audit/hitbox-reconcile.mjs (--manifest <json> | --tree <dir> | --mot <file.motlist.528>)
//        [--em <id>] [--slot <id,...>] [--fsm <file.motfsm2.43>] [--rsz-dump <json>] [--gu-tsv <rows.tsv>] [--labels <json>] [--json [out]]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as CE from "../clip-edit.mjs";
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
 * Pure per-slot reconciliation engine (H1 Phase00 spurious, H2 premature windup, H3 lingering, H4 zero-windup/blanket).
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
  } catch {
    return { ok: false, tracks: [] };
  }
  const c0 = slotInfo.clips?.[0];
  if (!c0) return { ok: true, clipFrames: motFrames, tracks: [] };
  const clipFrames = c0.frames || motFrames;
  const active = [];
  for (const tr of c0.tracks || []) {
    if (!/EnemyHitAttackTrack$/.test(tr.cls || "")) continue;
    const w = tr.window;
    if (!w) continue;
    const start = w.start;
    const end = w.end;
    if (start >= clipFrames - 0.5 || end <= start + 0.01) continue;
    let hitDataId = null;
    for (const k of tr.keys || []) {
      for (const p of k.params || []) {
        if (p.name === "_hitDataId" || p.name === "HitDataId") hitDataId = p.value ?? p.samples?.[0]?.value ?? null;
      }
    }
    active.push({ trackIndex: tr.index, start: +start.toFixed(1), end: +end.toFixed(1), dur: +(end - start).toFixed(1), hitDataId });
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

export function auditEntityHitboxes(spec, ctx = {}, { overrideHits = null, guTsv = null } = {}) {
  const { dump = null, labels = { entities: {} }, names = CE.loadNames("") } = ctx;
  const entLabels = spec.emtype ? labels.entities?.[String(spec.emtype)]?.slots ?? {} : {};
  const guMap = buildGuSlotMapping(entLabels);
  const { slotMeta } = parseFsmSlotStances(spec.fsmPath, dump);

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
      const isCustom = spec.onlySlots?.length || slotId >= 30000 || lbl?.src === "GU-new" || guMap.has(slotKey);
      if (!isCustom) continue;

      const hitInfo = getSlotHits(bank, slotId);
      if (!hitInfo.ok || hitInfo.tracks.length === 0) continue;

      customAttackSlotsChecked++;
      const guRef = guMap.get(slotKey) || null;
      const role = lbl?.role || guRef?.name || (slotMeta.get(slotKey) ? [...slotMeta.get(slotKey).states][0] : "");
      const kin = profileAttackKinematics(skl, slotId);
      const frames = kin ? kin.frames : hitInfo.clipFrames;
      const fsmInfo = slotMeta.get(slotKey) || null;

      const guActionNo = guRef ? guRef.guBank * 256 + guRef.guIdx : null;
      const tsvRows = guTsv && guActionNo !== null ? (guTsv.byAction.get(guActionNo) || []).filter((r) => r.dmg > 0 && r.dur > 0) : [];

      let isPhase00BeforeAttack = false;
      let phase00Context = "";
      if (fsmInfo && fsmInfo.phaseRefs.length > 0) {
        for (const pr of fsmInfo.phaseRefs) {
          if (pr.nonTurnIndex === 0 && pr.totalNonTurnPhases >= 2 && pr.nextPairs.length > 0) {
            const nextHasHits = pr.nextPairs.some((np) => {
              const nh = getSlotHits(np.bank, np.motion);
              return nh.ok && nh.tracks.length > 0;
            });
            if (nextHasHits) {
              const maxRiseDur = Math.max(...hitInfo.tracks.map((t) => t.dur));
              const durFrac = frames > 0 ? maxRiseDur / frames : 0;
              const isPrepName = /somersault|prep|start|charge|lead|windup|takeoff/i.test(`${pr.statePath} ${role}`);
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

      const isFollowupPhase = Boolean(fsmInfo && fsmInfo.phaseRefs.length > 0 && fsmInfo.phaseRefs.every((pr) => pr.nonTurnIndex > 0));
      const rec = reconcileSlotHitboxes({ frames, riseTracks: hitInfo.tracks, guWindows: tsvRows, kin, isPhase00BeforeAttack, phase00Context, isFollowupPhase });
      if (rec.issues.length > 0) {
        findings.push({
          slot: slotKey, bank, slotId, role, frames,
          riseHits: hitInfo.tracks.map((t) => `t${t.trackIndex}[${t.start}..${t.end}]`),
          kinSummary: kin ? { peakV: kin.peakSpeed, peakF: kin.peakFrame, settleF: kin.activeEndFrame, rootXZ: kin.totalRootXZ } : null,
          severity: rec.severity,
          issues: rec.issues,
        });
      }
    }
  }

  return {
    entity: { id: spec.id, em: spec.em, v: spec.v },
    customAttackSlotsChecked,
    findings,
    counts: {
      total: findings.length,
      blockers: findings.filter((x) => x.severity === "Blocker").length,
      majors: findings.filter((x) => x.severity === "Major").length,
      minors: findings.filter((x) => x.severity === "Minor").length,
    },
  };
}

// ============================================================================
// Zero-retail-asset clean-room selftest (H1/H2/H3/H4 positive + calibrated negative)
// ============================================================================
export function runSelfTest() {
  const frames = 120;
  // Build synthetic strike trajectory:
  //   f0..f29: rear-up / backward windup (head moves -Z and +Y)
  //   f30..f55: rapid forward lunge strike (peak speed ~0.35 m/f around f42, settles by f56)
  //   f56..f119: stationary recovery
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

  // POS-H1: Phase00 spurious hitbox
  const rH1 = reconcileSlotHitboxes({
    frames: 100,
    riseTracks: [{ trackIndex: 1, start: 20, end: 85 }],
    isPhase00BeforeAttack: true,
    phase00Context: "Combo/Phase00",
  });
  if (!rH1.issues.some((i) => i.rule === "PHASE00_SPURIOUS_HITBOX")) throw new Error("POS-H1 failed");

  // POS-H2 & POS-H3 (kinematic-only without truth table): early start during windup retreat + lingers past settle
  const rKinBad = reconcileSlotHitboxes({
    frames,
    riseTracks: [{ trackIndex: 1, start: 4, end: 95 }],
    kin,
  });
  const rulesBad = new Set(rKinBad.issues.map((i) => i.rule));
  if (!rulesBad.has("PREMATURE_WINDUP_HITBOX") || !rulesBad.has("LINGERING_HITBOX") || !rulesBad.has("ZERO_WINDUP_HITBOX")) {
    throw new Error(`POS-H2/H3/H4 failed: got [${[...rulesBad].join(",")}]`);
  }

  // POS-H2/H3 (truth-table mode): opens 28f early & lingers 25f past reference row [48..80]
  const rTsvBad = reconcileSlotHitboxes({
    frames: 150,
    riseTracks: [{ trackIndex: 1, start: 20, end: 105 }],
    guWindows: [{ rowId: 13, start: 48, dur: 32, end: 80 }],
  });
  if (!rTsvBad.issues.some((i) => i.rule === "PREMATURE_WINDUP_HITBOX" && i.severity === "Blocker") ||
      !rTsvBad.issues.some((i) => i.rule === "LINGERING_HITBOX")) {
    throw new Error(`POS-TSV failed: ${JSON.stringify(rTsvBad.issues)}`);
  }

  // NEG: calibrated window [32..58] matching both strike kinematics and reference row [32..56] -> 0 issues
  const rClean = reconcileSlotHitboxes({
    frames,
    riseTracks: [{ trackIndex: 1, start: 32, end: 58 }],
    guWindows: [{ rowId: 1, start: 32, dur: 24, end: 56 }],
    kin,
  });
  if (rClean.issues.length !== 0) {
    throw new Error(`NEG clean window failed: ${JSON.stringify(rClean.issues)}`);
  }

  console.log("SELFTEST PASS: hitbox-reconcile.mjs (4/4 synthetic controls: H1 Phase00, H2/H3/H4 kinematic, H2/H3 truth-table, NEG clean)");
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
        console.error("Usage: node hitbox-reconcile.mjs --selftest | (--manifest <json> | --tree <dir> | --mot <motlist>) [--slot <id,...>] [--fsm <motfsm2>] [--rsz-dump <json>] [--gu-tsv <rows.tsv>] [--json [out]]");
        process.exitCode = 2;
      }
      if (specs.length > 0) {
        const results = specs.map((sp) => auditEntityHitboxes(sp, ctx, { guTsv }));
        const jsonOut = getArg("--json");
        if (jsonOut) {
          fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
          fs.writeFileSync(jsonOut, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2), "utf8");
        } else if (args.includes("--json")) {
          console.log(JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
        } else {
          for (const r of results) {
            console.log(`${r.entity.id} | checked=${r.customAttackSlotsChecked} findings=${r.counts.total} (B:${r.counts.blockers} M:${r.counts.majors} m:${r.counts.minors})`);
            for (const f of r.findings) console.log(`  [${f.severity}] ${f.slot} (${f.role}) -> ${f.issues.map((i) => `${i.rule}: ${i.detail}`).join(" ; ")}`);
          }
        }
      }
    } finally {
      ctx.pak.close();
    }
  }
}
