#!/usr/bin/env node
// Universal 3-Dimension Kinematics, 8-Weight Real LBS Skinning, & `.chain.48` Offline Audit Gate for RE Engine Content Mods.
//
// Zero hardcoded paths, zero retail assets, zero external npm dependencies.
// Supports arbitrary targets via CLI:
//   node re-rise/audit/kinematics-lbs-audit.mjs --selftest
//   node re-rise/audit/kinematics-lbs-audit.mjs --mot <file.motlist.528> [--mesh <file.mesh>] [--chain <file.chain.48>] [--slot <id>] [--json [out]]
//   node re-rise/audit/kinematics-lbs-audit.mjs (--manifest <json> | --tree <dir>) [--em <id>] [--vanilla-dir <dir>] [--rsz-dump <json>] [--labels <json>] [--json [out]]
//
// Dimensions audited:
//   Dim 1 (Foot Skate):
//     Computes cumulative horizontal foot sliding distance and max per-frame step during
//     ground contact (FootY < 0.25m) across custom / overridden motlist slots.
//   Dim 2 (Tail/Appendage Real Multi-Bone 8-Weight LBS Floor Clipping + `.chain.48` Gravity):
//     Parses `.mesh` skeleton, invBind matrices, and LOD0 8-weight skinning stream;
//     evaluates real Linear Blend Skinning on 26-direction convex-envelope tail/appendage vertices,
//     flagging minTailLbsY < -0.30m (catching club/mesh clipping even when bone centers stay > 0).
//     Also audits `.chain.48` via `chain48.mjs` (112 B Group stride + explicit settingID @ +0x18).
//   Dim 3 (Shared Slot Root-Displacement & Height Semantic Drift):
//     Compares overridden Bank 0 / Bank 1 / Bank 100 (and overridden <30000 slots) against
//     an optional baseline directory (`--vanilla-dir`) or intrinsic end-10-frame teleport heuristics.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as W from "../bhvt-write.mjs";
import { parseRsz } from "../rsz.mjs";
import { parseMotlistModel, decodeBlock, boneList } from "../motwrite.mjs";
import { engineSlots } from "../playmotion-write.mjs";
import { hostInfo } from "../gu2mesh.mjs";
import { parseChain48, buildSyntheticChain48, patchChain48Gravity } from "./chain48.mjs";

export { parseChain48 };

// ============================================================================
// Quaternion, vector, and 4x4 matrix math (RE Engine row-major)
// ============================================================================
export const qnorm = (q) => {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
};

export const qmul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];

export const qrot = (q, v) => {
  const [x, y, z, w] = q;
  const [vx, vy, vz] = v;
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  return [
    vx + w * tx + (y * tz - z * ty),
    vy + w * ty + (z * tx - x * tz),
    vz + w * tz + (x * ty - y * tx),
  ];
};

export const slerp = (a, b, t) => {
  let d = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
  const bb = d < 0 ? [-b[0], -b[1], -b[2], -b[3]] : b;
  if (d < 0) d = -d;
  if (d > 0.9995) {
    return qnorm([
      a[0] + (bb[0] - a[0]) * t,
      a[1] + (bb[1] - a[1]) * t,
      a[2] + (bb[2] - a[2]) * t,
      a[3] + (bb[3] - a[3]) * t,
    ]);
  }
  const th = Math.acos(Math.min(1, d));
  const s = Math.sin(th);
  const w0 = Math.sin((1 - t) * th) / s;
  const w1 = Math.sin(t * th) / s;
  return [w0 * a[0] + w1 * bb[0], w0 * a[1] + w1 * bb[1], w0 * a[2] + w1 * bb[2], w0 * a[3] + w1 * bb[3]];
};

export const lerp3 = (a, b, t) => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

// Row-vector times 4x4 row-major matrix (RE Engine mesh world/invBind layout: translation at [12,13,14])
export function mulPointMat4(p, m) {
  return [
    p[0] * m[0] + p[1] * m[4] + p[2] * m[8] + m[12],
    p[0] * m[1] + p[1] * m[5] + p[2] * m[9] + m[13],
    p[0] * m[2] + p[1] * m[6] + p[2] * m[10] + m[14],
  ];
}

/**
 * Evaluate real multi-bone (up to 8-weight) Linear Blend Skinning world-space Y for a single vertex.
 * Each influence `{ name, w, pLocal }` carries its precomputed bind-space local coordinate `p * invBind[bi]`.
 */
export function evalLbsVertexY(infls, WQ, WP) {
  let wy = 0;
  let wSum = 0;
  for (let k = 0; k < infls.length; k++) {
    const inf = infls[k];
    const wq = WQ.get(inf.name);
    const wp = WP.get(inf.name);
    if (!wq || !wp) continue;
    const [qx, qy, qz, qw] = wq;
    const [lx, ly, lz] = inf.pLocal;
    const tx = 2 * (qy * lz - qz * ly);
    const ty = 2 * (qz * lx - qx * lz);
    const tz = 2 * (qx * ly - qy * lx);
    const ry = ly + qw * ty + (qz * tx - qx * tz) + wp[1];
    wy += inf.w * ry;
    wSum += inf.w;
  }
  return wSum > 0.01 ? wy / wSum : null;
}

// ============================================================================
// Motlist decoding helpers (shared with hitbox-reconcile.mjs)
// ============================================================================
export function decodeRiseBlock(blk) {
  const fmt = (blk.type >>> 16) & 15;
  const comp = (blk.type >>> 12) & 15;
  let values;
  if (blk.ch === 1 && comp >= 1 && comp <= 3) {
    const idx = comp - 1;
    const out = [];
    const span = blk.coef ? blk.coef.readFloatLE(0) : 0;
    const low = blk.coef ? blk.coef.readFloatLE(4) : 0;
    for (let i = 0; i < blk.keys; i += 1) {
      const v =
        fmt === 2
          ? low + (blk.values.readUInt16LE(2 * i) / 65535) * span
          : fmt === 4
            ? blk.values.readFloatLE(4 * i)
            : null;
      if (v === null) return null;
      const q = [0, 0, 0, 0];
      q[idx] = v;
      q[3] = Math.sqrt(Math.max(0, 1 - v * v));
      out.push(q);
    }
    values = out;
  } else {
    values = decodeBlock(blk);
  }
  if (!values || !values.length) return null;
  const tw = (blk.type >>> 20) & 15;
  const ts = blk.times
    ? Array.from({ length: blk.keys }, (_, i) =>
        tw === 2 ? blk.times.readUInt8(i) : blk.times.readUInt16LE(2 * i),
      )
    : Array.from({ length: blk.keys }, (_, i) => i);
  return { values, ts };
}

export function sampleCurve(c, f, rot) {
  const { values, ts } = c;
  if (values.length === 1 || f <= ts[0]) return values[0].slice(0, rot ? 4 : 3);
  let lo = 0;
  let hi = values.length - 1;
  if (f >= ts[hi]) return values[hi].slice(0, rot ? 4 : 3);
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (ts[mid] <= f) lo = mid;
    else hi = mid;
  }
  const denom = ts[hi] - ts[lo] || 1;
  const t = (f - ts[lo]) / denom;
  return rot ? slerp(values[lo], values[hi], t) : lerp3(values[lo], values[hi], t);
}

export function parseMotlistSkeleton(buf) {
  const ml = parseMotlistModel(buf);
  const firstMot = ml.payloads.find((x) => x.kind === "mot" && x.first);
  if (!firstMot) return null;
  const skl = boneList(firstMot);
  const listBones = skl.bones;
  const byRec = new Map(listBones.map((b) => [b.rec, b]));
  const parentName = new Map(
    listBones.map((b) => [b.name, b.parent ? byRec.get(b.parent)?.name ?? null : null]),
  );
  const listByName = new Map(listBones.map((b) => [b.name, b]));
  const listByHash = new Map(listBones.map((b) => [b.hash, b]));
  const order = [];
  const seen = new Set();
  const visit = (n) => {
    if (seen.has(n)) return;
    const p = parentName.get(n);
    if (p) visit(p);
    seen.add(n);
    order.push(n);
  };
  listBones.forEach((b) => visit(b.name));

  const slotToEntry = new Map();
  for (let i = 0; i < ml.entries.length; i++) {
    const sid = buf.readUInt32LE(ml.tailAt + i * 72 + 8);
    if (!slotToEntry.has(sid)) slotToEntry.set(sid, i);
  }
  return { buf, ml, listBones, parentName, listByName, listByHash, order, slotToEntry };
}

export function decodeMotSlotCurves(bankData, slotId) {
  const ei = bankData.slotToEntry.get(slotId);
  if (ei === undefined) return null;
  const m = bankData.ml.payloads[bankData.ml.entries[ei]];
  if (!m || m.kind !== "mot") return null;
  const rowByName = new Map();
  for (const row of m.rows) {
    const b = bankData.listByHash.get(row.hash);
    if (!b) continue;
    const cb = row.blocks.find((x) => x.ch === 0);
    const cr = row.blocks.find((x) => x.ch === 1);
    rowByName.set(b.name, {
      c0: cb ? decodeRiseBlock(cb) : null,
      c1: cr ? decodeRiseBlock(cr) : null,
    });
  }
  return { mot: m, frames: Math.max(1, Math.round(m.frames) + 1), rowByName };
}

// ============================================================================
// Optional loose-directory baseline reader (no encryption keys or fixed install path)
// ============================================================================
export class LooseBaselineReader {
  constructor(rootDir = null) {
    this.rootDir = rootDir || null;
    this.bufCache = new Map();
  }

  readFile(relPath) {
    if (!this.rootDir) return null;
    const norm = String(relPath).replace(/\\/g, "/").replace(/^\/+/, "");
    const key = norm.toLowerCase();
    if (this.bufCache.has(key)) return this.bufCache.get(key);
    const full = path.join(this.rootDir, norm);
    if (fs.existsSync(full)) {
      const buf = fs.readFileSync(full);
      this.bufCache.set(key, buf);
      return buf;
    }
    this.bufCache.set(key, null);
    return null;
  }

  close() {}
}

// ============================================================================
// FSM phase & stance extractor (works when RSZ type dump + `.motfsm2.43` are provided)
// ============================================================================
export function parseFsmSlotStances(fsmPath, dump) {
  const slotMeta = new Map();
  const statePhases = new Map();
  if (!fsmPath || !dump || !fs.existsSync(fsmPath)) return { slotMeta, statePhases };

  const fsmBuf = fs.readFileSync(fsmPath);
  const fsm = W.parseFsm(fsmBuf);
  W.nodeNames(fsm);
  const { byKey, pathOf } = W.fsmTree(fsm.nodes);
  const ai = W.actionIndex(fsm, dump);
  const seg0 = parseRsz(fsm.segments[0], dump);
  const seg6 = parseRsz(fsm.segments[6], dump);
  const nkey = (id, ex) => `${id >>> 0}:${ex >>> 0}`;

  const resolveSiblingEdge = (id, ex, scope) => {
    const exact = byKey.get(nkey(id, ex));
    if (exact && (!scope || scope.includes(exact))) return exact;
    if (scope) {
      const hits = scope.filter((x) => x && (x.id >>> 0) === (id >>> 0));
      if (hits.length === 1) return hits[0];
    }
    return exact ?? null;
  };

  function extractNodePlayMotion(node) {
    let explicitStance = null;
    const playPairs = [];
    for (let j = 0; j < (node.actions?.length ?? 0); j += 1) {
      const ref = ai.get(nkey(node.actions[j], node.actionsEx[j]));
      if (!ref) continue;
      const parsedSeg = ref.seg === 0 ? seg0 : seg6;
      const inst = parsedSeg.instances[ref.root];
      if (!inst) continue;
      if (
        inst.className === "snow.enemy.fsm.action.EnemyStanceSet" &&
        inst.fields?.v0_Enabled !== false &&
        typeof inst.fields?.stance_param === "number"
      ) {
        explicitStance = inst.fields.stance_param;
      }
      if (
        inst.className === "snow.enemy.fsm.action.EnemyPlayMotion" ||
        /PlayMotion$/.test(inst.className ?? "")
      ) {
        try {
          const info = engineSlots(parsedSeg, dump, ref.root);
          if (info.family === "chain") {
            const reals = info.chain.filter((s) => s.real);
            const src = reals.length ? reals : info.chain;
            for (const s of src) playPairs.push({ bank: s.bank, motion: s.mot });
          } else if (info.inline?.has) {
            playPairs.push({ bank: info.inline.bank, motion: info.inline.mot });
          }
        } catch {}
      }
    }
    const uniq = [];
    const seen = new Set();
    for (const p of playPairs) {
      const k = `${p.bank}:${p.motion}`;
      if (seen.has(k)) continue;
      seen.add(k);
      uniq.push(p);
    }
    return { explicitStance, pairs: uniq };
  }

  for (const node of fsm.nodes) {
    const sp = pathOf(node);
    const kids = (node.children || [])
      .map((cid, i) => byKey.get(nkey(cid, node.childrenEx[i])))
      .filter(Boolean);
    const hasPhaseKids = kids.some((k) => /^Phase\d+/i.test(k.name));

    if (hasPhaseKids) {
      const ordered = [];
      const seen = new Set();
      const q = [];
      for (let i = 0; i < (node.startStates?.length ?? 0); i++) {
        const st = resolveSiblingEdge(node.startStates[i], node.startStatesEx[i], kids);
        if (st) q.push(st);
      }
      while (q.length > 0) {
        const cur = q.shift();
        if (seen.has(cur)) continue;
        seen.add(cur);
        if (cur.name !== "Init" && cur.name !== "End") ordered.push(cur);
        if (cur.name === "End") continue;
        for (let i = 0; i < (cur.states?.length ?? 0); i++) {
          const nxt = resolveSiblingEdge(cur.states[i], cur.statesEx[i], kids);
          if (nxt && !seen.has(nxt)) q.push(nxt);
        }
      }
      const extra = kids
        .filter((k) => /^Phase\d+$/i.test(k.name) && !seen.has(k))
        .sort((a, b) => Number(a.name.match(/\d+/)[0]) - Number(b.name.match(/\d+/)[0]));
      for (const ep of extra) ordered.push(ep);

      let curStance = 0;
      const initNode = kids.find((k) => k.name === "Init");
      if (initNode) {
        const ini = extractNodePlayMotion(initNode);
        if (ini.explicitStance !== null) curStance = ini.explicitStance;
      }
      if (/(?:^|\/)(?:Fly|Air)/i.test(sp) && curStance === 0) {
        const ini = initNode ? extractNodePlayMotion(initNode) : null;
        if (!ini || ini.explicitStance === null) curStance = 1;
      }

      const phases = [];
      for (const pn of ordered) {
        const info = extractNodePlayMotion(pn);
        if (info.explicitStance !== null) curStance = info.explicitStance;
        const isBank50Turn = info.pairs.length > 0 && info.pairs.every((p) => p.bank === 50);
        phases.push({
          name: pn.name,
          stance: curStance,
          explicitStance: info.explicitStance,
          pairs: info.pairs,
          isBank50Turn,
        });
      }
      statePhases.set(sp, { statePath: sp, phases });

      const nonTurnPhases = phases.filter((p) => !p.isBank50Turn);
      for (let pi = 0; pi < nonTurnPhases.length; pi++) {
        const ph = nonTurnPhases[pi];
        const nextPh = nonTurnPhases[pi + 1] ?? null;
        for (const pair of ph.pairs) {
          const k = `${pair.bank}:${pair.motion}`;
          if (!slotMeta.has(k)) slotMeta.set(k, { stances: new Set(), states: new Set(), phaseRefs: [] });
          const m = slotMeta.get(k);
          m.stances.add(ph.stance);
          m.states.add(`${sp}/${ph.name}`);
          m.phaseRefs.push({
            statePath: sp,
            phaseName: ph.name,
            nonTurnIndex: pi,
            totalNonTurnPhases: nonTurnPhases.length,
            stance: ph.stance,
            nextPairs: nextPh ? nextPh.pairs : [],
          });
        }
      }
    } else if (!/^Phase\d+/i.test(node.name)) {
      const info = extractNodePlayMotion(node);
      if (info.pairs.length) {
        const st = info.explicitStance ?? (/(?:^|\/)(?:Fly|Air)/i.test(sp) ? 1 : 0);
        for (const pair of info.pairs) {
          const k = `${pair.bank}:${pair.motion}`;
          if (!slotMeta.has(k)) slotMeta.set(k, { stances: new Set(), states: new Set(), phaseRefs: [] });
          const m = slotMeta.get(k);
          m.stances.add(st);
          m.states.add(sp);
        }
      }
    }
  }
  return { slotMeta, statePhases };
}

// ============================================================================
// Dim 2a: Mesh LBS Envelope Builder (real multi-bone invBind + 8-weight skin)
// ============================================================================
const DIR26 = [];
for (const dx of [-1, 0, 1]) {
  for (const dy of [-1, 0, 1]) {
    for (const dz of [-1, 0, 1]) {
      if (dx === 0 && dy === 0 && dz === 0) continue;
      const l = Math.hypot(dx, dy, dz);
      DIR26.push([dx / l, dy / l, dz / l]);
    }
  }
}

export function buildMeshLbsModel(meshPathOrBuf) {
  const buf = Buffer.isBuffer(meshPathOrBuf) ? meshPathOrBuf : fs.readFileSync(meshPathOrBuf);
  const H = hostInfo(buf);
  const u64 = (o) => Number(buf.readBigUInt64LE(o));
  const BB = u64(48);
  const boneCount = buf.readUInt32LE(BB);
  const invBindOff = u64(BB + 40);

  const invBind = new Array(boneCount);
  for (let i = 0; i < boneCount; i++) {
    const m = new Float32Array(16);
    const base = invBindOff + 64 * i;
    for (let k = 0; k < 16; k++) m[k] = buf.readFloatLE(base + 4 * k);
    invBind[i] = m;
  }

  const tailBoneIndices = new Set();
  const appBoneIndices = new Set();
  for (let i = 0; i < H.boneNames.length; i++) {
    const n = H.boneNames[i];
    if (/tail/i.test(n) && !/_TR$/i.test(n)) tailBoneIndices.add(i);
    else if (/wing|claw|fin|mane|hair|arm_0[23]|hand|neck_0[234]|head/i.test(n)) appBoneIndices.add(i);
  }
  if (tailBoneIndices.size === 0) {
    for (let i = 0; i < H.boneNames.length; i++) {
      if (/tail/i.test(H.boneNames[i])) tailBoneIndices.add(i);
    }
  }

  const boneBest = new Map();
  const tailLocalMinY = new Map();
  const tailMaxRad = new Map();

  for (const g of H.groups) {
    const pos = H.positions(g);
    for (let i = 0; i < g.vertexCount; i++) {
      const p = pos[i];
      const sk = H.skinAt(g.vertexBase + i);
      if (!sk.length) continue;

      let domBone = -1;
      let domW = -1;
      let tailW = 0;
      let appW = 0;
      const infls = [];
      for (const [ps, w] of sk) {
        const bi = H.palette[ps];
        if (bi === undefined) continue;
        infls.push({ bi, name: H.boneNames[bi], w, pLocal: mulPointMat4(p, invBind[bi]) });
        if (w > domW) { domW = w; domBone = bi; }
        if (tailBoneIndices.has(bi)) tailW += w;
        if (appBoneIndices.has(bi)) appW += w;
      }
      if (!infls.length) continue;

      const isTail = tailW >= 0.25;
      const isApp = !isTail && appW >= 0.25;
      if (!isTail && !isApp) continue;

      if (isTail) {
        for (const inf of infls) {
          if (inf.w < 0.25 || !tailBoneIndices.has(inf.bi)) continue;
          const bt = H.boneT(inf.bi);
          const dy = p[1] - bt[1];
          const rad = Math.hypot(p[0] - bt[0], p[1] - bt[1], p[2] - bt[2]);
          if (dy < (tailLocalMinY.get(inf.name) ?? Infinity)) tailLocalMinY.set(inf.name, dy);
          if (rad > (tailMaxRad.get(inf.name) ?? 0)) tailMaxRad.set(inf.name, rad);
        }
      }

      const keyBone = isTail
        ? (tailBoneIndices.has(domBone) ? domBone : infls.find((x) => tailBoneIndices.has(x.bi)).bi)
        : domBone;
      const bt = H.boneT(keyBone);
      const rel = [p[0] - bt[0], p[1] - bt[1], p[2] - bt[2]];
      let rec = boneBest.get(keyBone);
      if (!rec) {
        rec = {
          isTail,
          boneName: H.boneNames[keyBone],
          dirs: DIR26.map(() => ({ dot: -Infinity, vert: null })),
        };
        boneBest.set(keyBone, rec);
      }
      const vertObj = { pos: p, domName: H.boneNames[keyBone], isTail, infls };
      for (let d = 0; d < DIR26.length; d++) {
        const dd = rel[0] * DIR26[d][0] + rel[1] * DIR26[d][1] + rel[2] * DIR26[d][2];
        if (dd > rec.dirs[d].dot) {
          rec.dirs[d].dot = dd;
          rec.dirs[d].vert = vertObj;
        }
      }
    }
  }

  const tailVerts = [];
  const appVerts = [];
  for (const rec of boneBest.values()) {
    const seen = new Set();
    for (const slot of rec.dirs) {
      if (!slot.vert || seen.has(slot.vert)) continue;
      seen.add(slot.vert);
      if (rec.isTail) tailVerts.push(slot.vert);
      else appVerts.push(slot.vert);
    }
  }

  const tailBoneNames = [...tailBoneIndices].map((i) => H.boneNames[i]);
  return {
    H,
    tailBoneNames,
    tailVerts,
    appVerts,
    tailLocalMinY: Object.fromEntries([...tailLocalMinY.entries()].map(([k, v]) => [k, +v.toFixed(3)])),
    tailMaxRad: Object.fromEntries([...tailMaxRad.entries()].map(([k, v]) => [k, +v.toFixed(3)])),
  };
}

function pickFootBones(listByName) {
  const pairs = [
    ["L_Foot_00", "R_Foot_00"],
    ["L_Foot_01", "R_Foot_01"],
    ["L_Leg_03", "R_Leg_03"],
    ["L_Leg_03_end", "R_Leg_03_end"],
    ["L_Leg_02", "R_Leg_02"],
  ];
  for (const [l, r] of pairs) {
    if (listByName.has(l) && listByName.has(r)) return [l, r];
  }
  return [];
}

/**
 * Pure frame-sequence kinematics + LBS evaluator (works on both decoded `.motlist` curves and synthetic FK poses).
 */
export function evaluatePoseSequence({ frames, order, getPoseAt, footBones = [], tailBoneNames = [], lbsModel = null, computeLbs = true }) {
  const footLName = footBones[0] ?? null;
  const footRName = footBones[1] ?? null;
  let rootStart = [0, 0, 0], rootEnd = [0, 0, 0];
  let cogStart = [0, 0, 0], cogEnd = [0, 0, 0];
  let minFootY = Infinity, startFootY = 0, endFootY = 0;
  let minCogY = Infinity, maxCogY = -Infinity;

  let prevL = null, prevR = null;
  let cumSkateL = 0, cumSkateR = 0;
  let maxStepL = 0, maxStepR = 0;
  let maxStepFrameL = -1, maxStepFrameR = -1;
  let contactFramesL = 0, contactFramesR = 0;

  let minTailBoneY = Infinity, minTailBoneFrame = -1, minTailBoneName = null;
  let minTailLbsY = Infinity, minTailLbsFrame = -1, minTailLbsBone = null;
  let minAppLbsY = Infinity, minAppLbsFrame = -1, minAppLbsBone = null;

  const rootHistory = [];
  const cogHistory = [];

  for (let f = 0; f < frames; f++) {
    const { WQ, WP } = getPoseAt(f);
    const rP = WP.get("Root") ?? [0, 0, 0];
    const cP = WP.get("Cog") ?? rP;
    const fl = footLName ? WP.get(footLName) : null;
    const fr = footRName ? WP.get(footRName) : null;

    rootHistory.push(rP);
    cogHistory.push(cP);

    if (f === 0) { rootStart = rP; cogStart = cP; }
    if (f === frames - 1) { rootEnd = rP; cogEnd = cP; }
    if (cP[1] < minCogY) minCogY = cP[1];
    if (cP[1] > maxCogY) maxCogY = cP[1];

    const fy = fl && fr ? Math.min(fl[1], fr[1]) : fl ? fl[1] : fr ? fr[1] : cP[1];
    if (f === 0) startFootY = fy;
    if (f === frames - 1) endFootY = fy;
    if (fy < minFootY) minFootY = fy;

    if (fl) {
      if (fl[1] < 0.25) {
        contactFramesL++;
        if (prevL && prevL[1] < 0.25) {
          const step = Math.hypot(fl[0] - prevL[0], fl[2] - prevL[2]);
          cumSkateL += step;
          if (step > maxStepL) { maxStepL = step; maxStepFrameL = f; }
        }
      }
      prevL = fl;
    }
    if (fr) {
      if (fr[1] < 0.25) {
        contactFramesR++;
        if (prevR && prevR[1] < 0.25) {
          const step = Math.hypot(fr[0] - prevR[0], fr[2] - prevR[2]);
          cumSkateR += step;
          if (step > maxStepR) { maxStepR = step; maxStepFrameR = f; }
        }
      }
      prevR = fr;
    }

    for (let ti = 0; ti < tailBoneNames.length; ti++) {
      const tn = tailBoneNames[ti];
      const tp = WP.get(tn);
      if (tp && tp[1] < minTailBoneY) {
        minTailBoneY = tp[1];
        minTailBoneFrame = f;
        minTailBoneName = tn;
      }
    }

    if (computeLbs && lbsModel) {
      for (let vi = 0; vi < (lbsModel.tailVerts?.length ?? 0); vi++) {
        const v = lbsModel.tailVerts[vi];
        const wy = evalLbsVertexY(v.infls, WQ, WP);
        if (wy !== null && wy < minTailLbsY) {
          minTailLbsY = wy;
          minTailLbsFrame = f;
          minTailLbsBone = v.domName;
        }
      }
      for (let vi = 0; vi < (lbsModel.appVerts?.length ?? 0); vi++) {
        const v = lbsModel.appVerts[vi];
        const wy = evalLbsVertexY(v.infls, WQ, WP);
        if (wy !== null && wy < minAppLbsY) {
          minAppLbsY = wy;
          minAppLbsFrame = f;
          minAppLbsBone = v.domName;
        }
      }
    }
  }

  const idx10 = Math.max(0, frames - 11);
  const r10 = rootHistory[idx10] ?? rootStart;
  const c10 = cogHistory[idx10] ?? cogStart;
  const end10dXZ = Math.hypot(rootEnd[0] - r10[0], rootEnd[2] - r10[2]);
  const end10dCogY = cogEnd[1] - c10[1];

  const dX = rootEnd[0] - rootStart[0];
  const dY = rootEnd[1] - rootStart[1];
  const dZ = rootEnd[2] - rootStart[2];
  const dXZ = Math.hypot(dX, dZ);
  const cogDX = cogEnd[0] - cogStart[0];
  const cogDY = cogEnd[1] - cogStart[1];
  const cogDZ = cogEnd[2] - cogStart[2];
  const cogDXZ = Math.hypot(cogDX, cogDZ);

  return {
    frames,
    footBones,
    rootDisp: { dX: +dX.toFixed(3), dY: +dY.toFixed(3), dZ: +dZ.toFixed(3), dXZ: +dXZ.toFixed(3) },
    cogDisp: { dX: +cogDX.toFixed(3), dY: +cogDY.toFixed(3), dZ: +cogDZ.toFixed(3), dXZ: +cogDXZ.toFixed(3) },
    cogY: { start: +cogStart[1].toFixed(3), end: +cogEnd[1].toFixed(3), min: +minCogY.toFixed(3), max: +maxCogY.toFixed(3) },
    footY: { start: +startFootY.toFixed(3), end: +endFootY.toFixed(3), min: +minFootY.toFixed(3) },
    end10: { dXZ: +end10dXZ.toFixed(3), dCogY: +end10dCogY.toFixed(3) },
    skate: {
      cumL: +cumSkateL.toFixed(3),
      cumR: +cumSkateR.toFixed(3),
      maxCum: +Math.max(cumSkateL, cumSkateR).toFixed(3),
      maxStepL: +maxStepL.toFixed(3),
      maxStepR: +maxStepR.toFixed(3),
      maxStep: +Math.max(maxStepL, maxStepR).toFixed(3),
      maxStepFrame: maxStepL >= maxStepR ? maxStepFrameL : maxStepFrameR,
      contactL: contactFramesL,
      contactR: contactFramesR,
    },
    tail: {
      minBoneY: minTailBoneY < Infinity ? +minTailBoneY.toFixed(3) : null,
      minBoneFrame: minTailBoneFrame,
      minBoneName: minTailBoneName,
      minLbsY: minTailLbsY < Infinity ? +minTailLbsY.toFixed(3) : null,
      minLbsFrame: minTailLbsFrame,
      minLbsBone: minTailLbsBone,
    },
    appendage: {
      minLbsY: minAppLbsY < Infinity ? +minAppLbsY.toFixed(3) : null,
      minLbsFrame: minAppLbsFrame,
      minLbsBone: minAppLbsBone,
    },
  };
}

export function evaluateSlotKinematicsAndLbs(bankData, slotId, lbsModel, { computeLbs = true, yShift = 0 } = {}) {
  const decoded = decodeMotSlotCurves(bankData, slotId);
  if (!decoded) return null;
  const { frames, rowByName } = decoded;
  const { order, listByName, parentName } = bankData;

  const footBones = pickFootBones(listByName);
  const tailBoneNames = lbsModel
    ? lbsModel.tailBoneNames.filter((n) => listByName.has(n))
    : order.filter((n) => /tail/i.test(n) && !/_TR$/i.test(n));

  return evaluatePoseSequence({
    frames,
    order,
    footBones,
    tailBoneNames,
    lbsModel,
    computeLbs,
    getPoseAt: (f) => {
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
        const wq = qnorm(qmul(pq, lq));
        const rp = qrot(pq, lt);
        const wp = [rp[0] + pp[0], rp[1] + pp[1] + (p ? 0 : yShift), rp[2] + pp[2]];
        WQ.set(n, wq);
        WP.set(n, wp);
      }
      return { WQ, WP };
    },
  });
}

function slotPayloadFingerprint(bankData, slotId) {
  const ei = bankData.slotToEntry.get(slotId);
  if (ei === undefined) return null;
  const m = bankData.ml.payloads[bankData.ml.entries[ei]];
  if (!m || m.kind !== "mot") return null;
  return `${Math.round(m.frames)}:${m.rows.length}:${m.size}:${m.postStart}`;
}

export function specsFromManifest(manifestPath, filterEm = null) {
  const ds = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const baseDir = path.dirname(path.resolve(manifestPath));
  const map = new Map();
  for (const f of ds.files || []) {
    const m = String(f.dst || "").match(/^natives\/stm\/enemy\/(em\d+)\/(\d+)\/(.*)$/i);
    if (!m) continue;
    const em = m[1].toLowerCase();
    const v = m[2];
    const id = `${em}_${v}`;
    if (filterEm && id !== filterEm.toLowerCase()) continue;
    if (!map.has(id)) {
      map.set(id, { id, em, v, emtype: null, name: id, group: "Custom", motlists: new Map(), meshPath: null, chainPath: null, fsmPath: null });
    }
    const spec = map.get(id);
    const srcPath = path.isAbsolute(f.src) ? f.src : path.resolve(baseDir, f.src);
    const rel = m[3];
    const motM = rel.match(/^mot\/(?:em\d+_\d+)_(\d+)\.motlist\.528$/i);
    if (motM) spec.motlists.set(Number(motM[1]), srcPath);
    else if (/^mod\/em\d+_\d+\.mesh\.2109148288$/i.test(rel)) spec.meshPath = srcPath;
    else if (/^mod\/em\d+_\d+\.chain\.48$/i.test(rel)) spec.chainPath = srcPath;
    else if (/^motion_fsm\/em\d+_\d+\.motfsm2\.43$/i.test(rel)) spec.fsmPath = srcPath;
  }
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function specsFromTree(treeDir, filterEm = null) {
  const map = new Map();
  const enemyRoot = path.join(treeDir, "natives/stm/enemy");
  if (!fs.existsSync(enemyRoot)) return [];
  for (const emDir of fs.readdirSync(enemyRoot)) {
    if (!/^em\d+$/i.test(emDir)) continue;
    const emPath = path.join(enemyRoot, emDir);
    if (!fs.statSync(emPath).isDirectory()) continue;
    for (const vDir of fs.readdirSync(emPath)) {
      if (!/^\d+$/.test(vDir)) continue;
      const id = `${emDir.toLowerCase()}_${vDir}`;
      if (filterEm && id !== filterEm.toLowerCase()) continue;
      const base = path.join(emPath, vDir);
      const spec = { id, em: emDir.toLowerCase(), v: vDir, emtype: null, name: id, group: "Custom", motlists: new Map(), meshPath: null, chainPath: null, fsmPath: null };
      const motDir = path.join(base, "mot");
      if (fs.existsSync(motDir)) {
        for (const fn of fs.readdirSync(motDir)) {
          const motM = fn.match(/^em\d+_\d+_(\d+)\.motlist\.528$/i);
          if (motM) spec.motlists.set(Number(motM[1]), path.join(motDir, fn));
        }
      }
      const meshCand = path.join(base, `mod/${id}.mesh.2109148288`);
      if (fs.existsSync(meshCand)) spec.meshPath = meshCand;
      const chainCand = path.join(base, `mod/${id}.chain.48`);
      if (fs.existsSync(chainCand)) spec.chainPath = chainCand;
      const fsmCand = path.join(base, `motion_fsm/${id}.motfsm2.43`);
      if (fs.existsSync(fsmCand)) spec.fsmPath = fsmCand;
      if (spec.motlists.size > 0 || spec.meshPath || spec.chainPath) map.set(id, spec);
    }
  }
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function createSharedContext({ rszDumpPath = null, vanillaDir = null, labelsPath = null, pakReader = null } = {}) {
  const dump = rszDumpPath && fs.existsSync(rszDumpPath) ? JSON.parse(fs.readFileSync(rszDumpPath, "utf8")) : null;
  const pak = pakReader || new LooseBaselineReader(vanillaDir);
  const labels = labelsPath && fs.existsSync(labelsPath) ? JSON.parse(fs.readFileSync(labelsPath, "utf8")) : { entities: {} };
  return { dump, pak, labels };
}

export function auditEntityKinematicsLbs(spec, ctx = {}) {
  const { dump = null, pak = new LooseBaselineReader(null), labels = { entities: {} } } = ctx;
  const entLabels = spec.emtype ? labels.entities?.[String(spec.emtype)]?.slots ?? {} : {};
  const lbsModel = spec.meshPath && fs.existsSync(spec.meshPath) ? buildMeshLbsModel(spec.meshPath) : null;
  const chainAudit = parseChain48(
    spec.chainPath,
    lbsModel ? lbsModel.H.boneNames : [],
    lbsModel ? lbsModel.H.parent : null,
  );
  const { slotMeta } = parseFsmSlotStances(spec.fsmPath, dump);

  const dim1FootSkate = [];
  const dim2TailLbs = [];
  const dim3SemanticDrift = [];

  const banksScanned = [...spec.motlists.keys()].sort((a, b) => a - b);
  let totalSlotsEvaluated = 0;
  let customOrOverrideCount = 0;

  const vanillaCache = new Map();
  const getVanillaBank = (bank) => {
    if (vanillaCache.has(bank)) return vanillaCache.get(bank);
    const bStr = String(bank).padStart(2, "0");
    const rel = `natives/stm/enemy/${spec.em}/00/mot/${spec.em}_00_${bStr}.motlist.528`;
    const buf = pak ? pak.readFile(rel) : null;
    const parsed = buf ? parseMotlistSkeleton(buf) : null;
    vanillaCache.set(bank, parsed);
    return parsed;
  };

  for (const bank of banksScanned) {
    const motPath = spec.motlists.get(bank);
    if (!motPath || !fs.existsSync(motPath)) continue;
    const modBuf = fs.readFileSync(motPath);
    const modBank = parseMotlistSkeleton(modBuf);
    if (!modBank) continue;
    const vanBank = getVanillaBank(bank);

    const allSlots = spec.onlySlots?.length
      ? spec.onlySlots.filter((s) => modBank.slotToEntry.has(s))
      : [...modBank.slotToEntry.keys()].sort((a, b) => a - b);

    for (const slotId of allSlots) {
      const slotKey = `${bank}:${slotId}`;
      const lbl = entLabels[slotKey] || null;
      const fsmInfo = slotMeta.get(slotKey) || null;

      const modFp = slotPayloadFingerprint(modBank, slotId);
      const vanFp = vanBank ? slotPayloadFingerprint(vanBank, slotId) : null;
      let origin = "vanilla";
      if (vanFp === null) origin = "custom";
      else if (modFp !== vanFp) origin = "override";
      else if (lbl?.src === "GU-new" || slotId >= 30000) origin = "custom";

      if (origin === "vanilla" && vanBank && [0, 1, 2, 5, 9, 100].includes(bank)) {
        const eiM = modBank.slotToEntry.get(slotId);
        const eiV = vanBank.slotToEntry.get(slotId);
        const mM = modBank.ml.payloads[modBank.ml.entries[eiM]];
        const mV = vanBank.ml.payloads[vanBank.ml.entries[eiV]];
        if (mM && mV && mM.kind === "mot" && mV.kind === "mot") {
          const bM = modBank.buf.subarray(mM.at + 128, Math.min(mM.at + mM.postStart, mM.at + 512));
          const bV = vanBank.buf.subarray(mV.at + 128, Math.min(mV.at + mV.postStart, mV.at + 512));
          if (!bM.equals(bV)) origin = "override";
        }
      }

      if (origin === "vanilla" && !spec.onlySlots?.length) continue;

      customOrOverrideCount++;
      totalSlotsEvaluated++;

      const m = evaluateSlotKinematicsAndLbs(modBank, slotId, lbsModel, { computeLbs: true });
      if (!m) continue;

      let isGround = true;
      let stanceSource = "inferred";
      if (fsmInfo && fsmInfo.stances.size > 0) {
        isGround = fsmInfo.stances.has(0);
        stanceSource = `fsm(${[...fsmInfo.stances].sort().join(",")})`;
      } else if (bank === 1 && m.footY.start > 0.85) {
        isGround = false;
      } else if (m.footY.start > 1.2 && m.footY.min > 0.8) {
        isGround = false;
      }

      let vanM = null;
      if (origin === "override" && vanBank && vanBank.slotToEntry.has(slotId)) {
        vanM = evaluateSlotKinematicsAndLbs(vanBank, slotId, lbsModel, { computeLbs: false });
      }

      const role = lbl?.role || (fsmInfo ? [...fsmInfo.states][0] : null) || "";

      if (isGround && (m.skate.maxCum > 1.5 || m.skate.maxStep > 0.20)) {
        const vanCum = vanM ? vanM.skate.maxCum : null;
        const vanStep = vanM ? vanM.skate.maxStep : null;
        const worseThanVanilla = vanM === null || m.skate.maxCum > vanCum + 0.35 || m.skate.maxStep > vanStep + 0.08;
        if (worseThanVanilla) {
          let severity = "Major";
          if (m.skate.maxCum > 3.0 || m.skate.maxStep > 0.45 || (m.skate.maxCum > 1.5 && m.rootDisp.dXZ < 1.2 && bank === 0)) {
            severity = "Blocker";
          }
          dim1FootSkate.push({
            slot: slotKey, bank, slotId, origin, role, stance: stanceSource, frames: m.frames,
            cumL: m.skate.cumL, cumR: m.skate.cumR, maxCum: m.skate.maxCum,
            maxStep: m.skate.maxStep, maxStepFrame: m.skate.maxStepFrame,
            contactL: m.skate.contactL, contactR: m.skate.contactR,
            rootXZ: m.rootDisp.dXZ, vanillaMaxCum: vanCum, severity,
          });
        }
      }

      if (isGround && m.tail.minLbsY !== null && m.tail.minLbsY < -0.30) {
        let severity = m.tail.minLbsY < -1.0 ? "Blocker" : "Major";
        const hiddenByBoneCenter = m.tail.minBoneY !== null && m.tail.minBoneY >= 0 && m.tail.minLbsY < -0.30;
        dim2TailLbs.push({
          slot: slotKey, bank, slotId, origin, role, stance: stanceSource, frames: m.frames,
          minTailBoneY: m.tail.minBoneY, minTailBoneName: m.tail.minBoneName,
          minTailLbsY: m.tail.minLbsY, minTailLbsFrame: m.tail.minLbsFrame,
          minTailLbsBone: m.tail.minLbsBone, hiddenByBoneCenter, severity,
        });
      } else if (isGround && (!lbsModel || lbsModel.tailVerts.length === 0) && m.appendage.minLbsY !== null && m.appendage.minLbsY < -0.45) {
        dim2TailLbs.push({
          slot: slotKey, bank, slotId, origin, role, stance: stanceSource, frames: m.frames,
          minTailBoneY: null, minTailBoneName: null,
          minTailLbsY: m.appendage.minLbsY, minTailLbsFrame: m.appendage.minLbsFrame,
          minTailLbsBone: `${m.appendage.minLbsBone}(app)`, hiddenByBoneCenter: false,
          severity: m.appendage.minLbsY < -1.0 ? "Blocker" : "Major",
        });
      }

      const isSharedBank = [0, 1, 100].includes(bank) || (slotId < 30000 && [2, 9].includes(bank));
      if (isSharedBank && (origin === "override" || bank === 100)) {
        const reasons = [];
        let severity = "Minor";
        if (vanM) {
          const modDX = m.rootDisp.dX, modDY = m.rootDisp.dY, modDZ = m.rootDisp.dZ, modXZ = m.rootDisp.dXZ;
          const vanDX = vanM.rootDisp.dX, vanDY = vanM.rootDisp.dY, vanDZ = vanM.rootDisp.dZ, vanXZ = vanM.rootDisp.dXZ;
          const dotXZ = modDX * vanDX + modDZ * vanDZ;
          const diffXZ = Math.hypot(modDX - vanDX, modDZ - vanDZ);
          const endCogDiff = m.cogY.end - vanM.cogY.end;
          const dyDiff = modDY - vanDY;
          const footFloorClip = m.footY.min < -0.5 && vanM.footY.min > -0.25;

          if (vanXZ > 2.0 && modXZ > 0.5 && dotXZ < 0 && diffXZ > 2.0) {
            reasons.push(`DIR_REVERSAL(vanXZ=${vanXZ}m dZ=${vanDZ} -> modXZ=${modXZ}m dZ=${modDZ})`);
            severity = "Blocker";
          } else if (vanXZ > 4.0 && modXZ < 0.35 * vanXZ && (vanXZ - modXZ) > 3.0) {
            reasons.push(`MOMENTUM_TRUNCATED(vanXZ=${vanXZ}m -> modXZ=${modXZ}m)`);
            severity = vanXZ > 6.0 ? "Blocker" : "Major";
          } else if (vanXZ < 0.8 && modXZ > 3.0) {
            reasons.push(`SPURIOUS_SLIDE(vanXZ=${vanXZ}m -> modXZ=${modXZ}m)`);
            severity = "Major";
          }
          if (Math.abs(endCogDiff) > 1.0 || Math.abs(dyDiff) > 1.0) {
            reasons.push(`END_HEIGHT_JUMP(vanEndCogY=${vanM.cogY.end}m -> modEndCogY=${m.cogY.end}m, dRootY: ${vanDY}->${modDY})`);
            if (Math.abs(endCogDiff) > 1.4 || Math.abs(dyDiff) > 1.4 || Math.abs(m.end10.dCogY) > 0.9) severity = "Blocker";
            else if (severity !== "Blocker") severity = "Major";
          }
          if (footFloorClip) {
            reasons.push(`FLOOR_PENETRATION(minFootY=${m.footY.min}m endFootY=${m.footY.end}m, vanMinFootY=${vanM.footY.min}m)`);
            severity = "Blocker";
          }
          if (m.end10.dXZ > 2.0 && m.end10.dXZ > vanM.end10.dXZ + 1.5 && Math.abs(m.end10.dCogY) > 0.9) {
            reasons.push(`END10_TELEPORT(end10dXZ=${m.end10.dXZ}m end10dCogY=${m.end10.dCogY}m vs van dXZ=${vanM.end10.dXZ}m dCogY=${vanM.end10.dCogY}m)`);
            severity = "Blocker";
          }
        } else if (bank === 100) {
          if (m.end10.dXZ > 2.2 && Math.abs(m.end10.dCogY) > 1.0) {
            reasons.push(`END10_TELEPORT(end10dXZ=${m.end10.dXZ}m end10dCogY=${m.end10.dCogY}m endCogY=${m.cogY.end}m)`);
            severity = "Blocker";
          }
          if (m.footY.min < -0.9 && (Math.abs(m.end10.dCogY) > 0.8 || m.footY.end < -1.0)) {
            reasons.push(`SEVERE_FOOT_PENETRATION(minFootY=${m.footY.min}m endFootY=${m.footY.end}m end10dCogY=${m.end10.dCogY}m)`);
            severity = "Blocker";
          }
        }
        if (reasons.length > 0) {
          dim3SemanticDrift.push({
            slot: slotKey, bank, slotId, role, frames: m.frames, vanFrames: vanM?.frames ?? null,
            modRootDisp: m.rootDisp, vanRootDisp: vanM?.rootDisp ?? null,
            modEndCogY: m.cogY.end, vanEndCogY: vanM?.cogY.end ?? null,
            modMinFootY: m.footY.min, vanMinFootY: vanM?.footY.min ?? null,
            end10: m.end10, reasons, severity,
          });
        }
      }
    }
  }

  const sevRank = { Blocker: 0, Major: 1, Minor: 2 };
  dim1FootSkate.sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || b.maxCum - a.maxCum);
  dim2TailLbs.sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || a.minTailLbsY - b.minTailLbsY);
  dim3SemanticDrift.sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || b.slot.localeCompare(a.slot));

  return {
    entity: { id: spec.id, em: spec.em, v: spec.v, emtype: spec.emtype, name: spec.name, group: spec.group },
    banksScanned,
    totalSlotsEvaluated,
    customOrOverrideCount,
    meshStats: lbsModel
      ? {
          boneCount: lbsModel.H.boneNames.length,
          tailBones: lbsModel.tailBoneNames.length,
          tailEnvelopeVerts: lbsModel.tailVerts.length,
          tailLocalMinY: lbsModel.tailLocalMinY,
        }
      : null,
    chainAudit,
    dim1FootSkate,
    dim2TailLbs,
    dim3SemanticDrift,
    counts: {
      dim1: dim1FootSkate.length,
      dim1Blockers: dim1FootSkate.filter((x) => x.severity === "Blocker").length,
      dim2: dim2TailLbs.length,
      dim2Blockers: dim2TailLbs.filter((x) => x.severity === "Blocker").length,
      dim2ChainRisks: chainAudit.tailGravityRisks.length,
      dim3: dim3SemanticDrift.length,
      dim3Blockers: dim3SemanticDrift.filter((x) => x.severity === "Blocker").length,
    },
  };
}

// ============================================================================
// Zero-retail-asset clean-room selftest (positive & negative synthetic controls)
// ============================================================================
export function runSelfTest() {
  const checks = [];
  const check = (cond, label, detail) => {
    checks.push({ ok: Boolean(cond), label, detail });
    if (!cond) throw new Error(`SELFTEST FAIL [${label}]: ${detail}`);
  };

  // 1. 8-weight multi-bone LBS hidden tail-club floor clipping (bone center > 0, skinned club vertex < -0.30m)
  const infls8 = Array.from({ length: 8 }, (_, i) => ({
    name: `Tail_0${i}`,
    w: 1 / 8,
    pLocal: [0, -0.85, 0],
  }));
  const synthLbsModel = {
    tailVerts: [{ domName: "Tail_06", isTail: true, infls: infls8 }],
    appVerts: [],
  };
  const skateAndClip = evaluatePoseSequence({
    frames: 30,
    order: ["Root", "Cog", "L_Foot_00", "R_Foot_00", ...Array.from({ length: 8 }, (_, i) => `Tail_0${i}`)],
    footBones: ["L_Foot_00", "R_Foot_00"],
    tailBoneNames: Array.from({ length: 8 }, (_, i) => `Tail_0${i}`),
    lbsModel: synthLbsModel,
    computeLbs: true,
    getPoseAt: (f) => {
      const WQ = new Map();
      const WP = new Map();
      const idQ = [0, 0, 0, 1];
      WQ.set("Root", idQ); WP.set("Root", [0, 0, 0]);
      WQ.set("Cog", idQ);  WP.set("Cog", [0, 1.5, 0]);
      // Foot slides 0.12m/frame on floor (y=0.05 < 0.25) -> 29 * 0.12 = 3.48m cumSkate
      WQ.set("L_Foot_00", idQ); WP.set("L_Foot_00", [0, 0.05, f * 0.12]);
      WQ.set("R_Foot_00", idQ); WP.set("R_Foot_00", [0.4, 0.05, 0]);
      for (let i = 0; i < 8; i++) {
        WQ.set(`Tail_0${i}`, idQ);
        // Bone centers stay safely above ground (+0.25m), while 8-weight skinned club hangs -0.85m -> y = -0.60m!
        WP.set(`Tail_0${i}`, [0, 0.25, -1 - i * 0.3]);
      }
      return { WQ, WP };
    },
  });
  check(skateAndClip.skate.maxCum > 3.0, "POS-D1 Synthetic Foot Skate", `cumL=${skateAndClip.skate.cumL}m`);
  check(
    skateAndClip.tail.minBoneY > 0 && skateAndClip.tail.minLbsY < -0.55,
    "POS-D2 8-Weight LBS Hidden Floor Clip",
    `boneY=${skateAndClip.tail.minBoneY}m (>0), lbsY=${skateAndClip.tail.minLbsY}m (< -0.30)`,
  );

  // 2. Negative control: planted feet + lifted tail (+1.2m) -> 0 skate & lbsY > +0.3m
  const cleanPose = evaluatePoseSequence({
    frames: 30,
    order: ["Root", "Cog", "L_Foot_00", "R_Foot_00", ...Array.from({ length: 8 }, (_, i) => `Tail_0${i}`)],
    footBones: ["L_Foot_00", "R_Foot_00"],
    tailBoneNames: Array.from({ length: 8 }, (_, i) => `Tail_0${i}`),
    lbsModel: synthLbsModel,
    computeLbs: true,
    getPoseAt: () => {
      const WQ = new Map();
      const WP = new Map();
      const idQ = [0, 0, 0, 1];
      WQ.set("Root", idQ); WP.set("Root", [0, 0, 0]);
      WQ.set("Cog", idQ);  WP.set("Cog", [0, 1.5, 0]);
      WQ.set("L_Foot_00", idQ); WP.set("L_Foot_00", [0, 0.05, 0]);
      WQ.set("R_Foot_00", idQ); WP.set("R_Foot_00", [0.4, 0.05, 0]);
      for (let i = 0; i < 8; i++) {
        WQ.set(`Tail_0${i}`, idQ);
        WP.set(`Tail_0${i}`, [0, 1.25, -1 - i * 0.3]);
      }
      return { WQ, WP };
    },
  });
  check(cleanPose.skate.maxCum === 0 && cleanPose.tail.minLbsY > 0.35, "NEG-D1/D2 Clean Planted & Lifted Pose", `cum=${cleanPose.skate.maxCum}m lbsY=${cleanPose.tail.minLbsY}m`);

  // 3. Synthetic `.chain.48` skipped settingID check
  const chBuf = buildSyntheticChain48({
    modelColCount: 0,
    settings: [{ id: 0, gy: -1 }, { id: 1, gy: -1 }, { id: 2, gy: -1 }, { id: 4, gy: -2 }, { id: 5, gy: -9.8 }, { id: 6, gy: -9.8 }],
    groups: [{ settingId: 5, nodeCount: 4, termBone: "Tail_06" }, { settingId: 6, nodeCount: 3, termBone: "L_Wing_01" }],
  });
  const chBefore = parseChain48(chBuf, ["Tail_06", "L_Wing_01"]);
  const chPatched = patchChain48Gravity(chBuf, { tailOnly: true, gy: 0, meshBoneNames: ["Tail_06", "L_Wing_01"] });
  check(chBefore.tailGravityRisks.length === 1 && chPatched.after.tailGravityRisks.length === 0, "POS/NEG-CHAIN48 Tail Gravity Patch", `risks ${chBefore.tailGravityRisks.length} -> ${chPatched.after.tailGravityRisks.length}`);

  console.log(`SELFTEST PASS: kinematics-lbs-audit.mjs (${checks.length}/${checks.length} synthetic controls)`);
  return true;
}

function printEntitySummary(r) {
  const c = r.counts;
  console.log(
    `[${r.entity.group}] ${r.entity.id} | banks=[${r.banksScanned.join(",")}] eval=${r.totalSlotsEvaluated} | ` +
    `D1-Skate=${c.dim1}(B:${c.dim1Blockers}) D2-TailLBS=${c.dim2}(B:${c.dim2Blockers}) Chain=${c.dim2ChainRisks} D3-Drift=${c.dim3}(B:${c.dim3Blockers})`,
  );
  for (const cr of r.chainAudit.tailGravityRisks) console.log(`    [Chain ${cr.severity}] ${cr.detail}`);
  for (const x of r.dim1FootSkate.slice(0, 6)) console.log(`    [D1 ${x.severity}] ${x.slot} cumL=${x.cumL}m cumR=${x.cumR}m maxStep=${x.maxStep}m/f`);
  for (const x of r.dim2TailLbs.slice(0, 6)) console.log(`    [D2 ${x.severity}] ${x.slot} boneY=${x.minTailBoneY}m lbsY=${x.minTailLbsY}m@f${x.minTailLbsFrame}`);
  for (const x of r.dim3SemanticDrift.slice(0, 6)) console.log(`    [D3 ${x.severity}] ${x.slot} ${x.reasons.join("; ")}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : null;
  };
  const hasFlag = (flag) => args.includes(flag);

  if (hasFlag("--selftest")) {
    runSelfTest();
  } else {
    const ctx = createSharedContext({
      rszDumpPath: getArg("--rsz-dump") || process.env.RSZ_DUMP || null,
      vanillaDir: getArg("--vanilla-dir"),
      labelsPath: getArg("--labels"),
    });
    try {
      let specs = [];
      const filterEm = getArg("--em");
      if (getArg("--manifest")) {
        specs = specsFromManifest(getArg("--manifest"), filterEm);
      } else if (getArg("--tree")) {
        specs = specsFromTree(getArg("--tree"), filterEm);
      } else if (getArg("--mot") || getArg("--chain") || getArg("--mesh")) {
        const motlists = new Map();
        const motPath = getArg("--mot");
        if (motPath) motlists.set(Number(getArg("--bank") ?? 0), motPath);
        const onlySlots = getArg("--slot") ? getArg("--slot").split(",").map(Number) : null;
        specs = [{
          id: filterEm || "custom",
          em: filterEm || "custom",
          v: "00",
          emtype: null,
          name: filterEm || "custom",
          group: "CLI",
          motlists,
          onlySlots,
          meshPath: getArg("--mesh"),
          chainPath: getArg("--chain"),
          fsmPath: getArg("--fsm"),
        }];
      } else {
        console.error(
          "Usage: node kinematics-lbs-audit.mjs --selftest |\n" +
          "  (--manifest <json> | --tree <dir> | --mot <motlist> [--mesh <mesh>] [--chain <chain.48>]) [--slot <id,...>] [--em <id>] [--vanilla-dir <dir>] [--rsz-dump <json>] [--json [out]]",
        );
        process.exitCode = 2;
      }

      if (specs.length > 0) {
        const results = specs.map((sp) => auditEntityKinematicsLbs(sp, ctx));
        if (!hasFlag("--json") || getArg("--json")) results.forEach(printEntitySummary);
        const jsonOut = getArg("--json");
        if (jsonOut) {
          fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
          fs.writeFileSync(jsonOut, JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2), "utf8");
          console.log(`JSON written to ${jsonOut}`);
        } else if (hasFlag("--json")) {
          console.log(JSON.stringify({ generatedAt: new Date().toISOString(), results }, null, 2));
        }
      }
    } finally {
      ctx.pak.close();
    }
  }
}
