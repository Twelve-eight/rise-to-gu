#!/usr/bin/env node
// mcol-build.mjs: build a .mcol.13020 file from a plain triangle list.
//
// SPDX-License-Identifier: MIT
//
// Updated 2026-11-22 with the verified BVHM-at-32 RE Engine MCOL specification:
//   1. Outer 32-byte MCOL header wraps embedded BVHM at byte 32 (all inner offsets relative to 32).
//   2. Exact T triangles -> 2*T - 1 BVH nodes (no fake virtual leaf, no stale leaves, no index bias).
//   3. u32@68 = bvhBytes = 16 + (2*T - 1) * 32; u64@104/@112/@120/@128 = matOffRel;
//      both inner (BVHM-relative) and outer (file-relative) material pointer tables are relocated.
//   4. Per-triangle collision material ID (slot meta word 1) selects solid ground (e.g. m21 mat[16]
//      mStone__tcGround__GND__... without tcPlayer/tcBoss) for walkable faces (ny >= 0.5) and
//      solid wall (e.g. m21 mat[11] mStone__tcWall__WLL__KYW__MapOutdoor__) for steep faces.
//   5. Exact 0-based edge-neighbour pointers across (v1,v2), (v2,v0), (v0,v1) by default.
//
// usage:
//   node mcol-build.mjs extract <file.mcol.13020> <tris.json>
//   node mcol-build.mjs build <tris.json> <out.mcol.13020> [donor.mcol.13020]
//   node mcol-build.mjs selftest <file.mcol.13020> [out.mcol.13020]
//   node mcol-build.mjs grid <out.mcol.13020> <donor.mcol.13020> [n]

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  parseMcol, writeMcol, positions, triangles as modelTriangles, leaves as modelLeaves,
  NO_NEIGHBOUR,
} from "./mcol-model.mjs";

export const LEAF_DILATION = 0.01;

// ---------------------------------------------------------------------------
// geometry helpers
// ---------------------------------------------------------------------------

function bboxOf(points) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let k = 0; k < 3; k += 1) {
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  }
  return [min, max];
}

function growBox(box, d) {
  return [[box[0][0] - d, box[0][1] - d, box[0][2] - d], [box[1][0] + d, box[1][1] + d, box[1][2] + d]];
}

function unionBox(a, b) {
  return [[Math.min(a[0][0], b[0][0]), Math.min(a[0][1], b[0][1]), Math.min(a[0][2], b[0][2])],
          [Math.max(a[1][0], b[1][0]), Math.max(a[1][1], b[1][1]), Math.max(a[1][2], b[1][2])]];
}

const f32bits = (x) => {
  const b = new ArrayBuffer(4);
  new DataView(b).setFloat32(0, x, true);
  return new DataView(b).getUint32(0, true);
};

const triKey = (pts) => pts.map((p) => p.map((x) => x.toFixed(4)).join(",")).sort().join(";");

function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function triNormalY(a, b, c) {
  const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n = cross(e1, e2);
  const len = Math.hypot(n[0], n[1], n[2]);
  return len > 1e-12 ? n[1] / len : 0;
}

// ---------------------------------------------------------------------------
// BVH construction (median split, pre-order emission, exact 2*T - 1 nodes)
// ---------------------------------------------------------------------------

export function buildBvh(triangleBoxes) {
  const T = triangleBoxes.length;
  if (T === 0) throw new Error("buildBvh needs at least one triangle");
  const items = triangleBoxes.map((box, id) => ({ id, box }));
  const records = [];
  const centre = (box) => [(box[0][0] + box[1][0]) / 2, (box[0][1] + box[1][1]) / 2, (box[0][2] + box[1][2]) / 2];

  function emit(group) {
    const index = records.length;
    if (group.length === 1) {
      const { box, id } = group[0];
      records.push({ min: box[0].slice(), max: box[1].slice(), a: (0x80000000 | id) >>> 0, b: 0, leaf: true, leafId: id });
      return { end: index + 1, min: box[0].slice(), max: box[1].slice() };
    }
    const [gmin, gmax] = bboxOf(group.flatMap((g) => [g.box[0], g.box[1]]));
    const axis = [0, 1, 2].reduce((best, k) => (gmax[k] - gmin[k] > gmax[best] - gmin[best] ? k : best), 0);
    const sorted = group.slice().sort((p, q) => centre(p.box)[axis] - centre(q.box)[axis]);
    const mid = sorted.length >> 1;
    records.push({ min: gmin.slice(), max: gmax.slice(), a: 0, b: 0, leaf: false, leafId: -1 });
    const left = emit(sorted.slice(0, mid));
    const right = emit(sorted.slice(mid));
    const box = unionBox([left.min, left.max], [right.min, right.max]);
    records[index].min = box[0];
    records[index].max = box[1];
    records[index].a = right.end;
    return { end: right.end, min: box[0], max: box[1] };
  }

  emit(items);
  return { records };
}

// ---------------------------------------------------------------------------
// ray query
// ---------------------------------------------------------------------------

export function rayTriangle(o, d, a, b, c) {
  const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const p = cross(d, e2);
  const det = dot(e1, p);
  if (Math.abs(det) < 1e-14) return null;
  const inv = 1 / det;
  const t = [o[0] - a[0], o[1] - a[1], o[2] - a[2]];
  const u = dot(t, p) * inv;
  if (u < -1e-9 || u > 1 + 1e-9) return null;
  const q = cross(t, e1);
  const v = dot(d, q) * inv;
  if (v < -1e-9 || u + v > 1 + 1e-9) return null;
  const tt = dot(e2, q) * inv;
  return tt >= 0 ? tt : null;
}

function slabHit(min, max, o, d) {
  let t0 = 0;
  let t1 = Infinity;
  for (let k = 0; k < 3; k += 1) {
    const inv = d[k] === 0 ? Infinity : 1 / d[k];
    let ta = (min[k] - o[k]) * inv;
    let tb = (max[k] - o[k]) * inv;
    if (ta > tb) [ta, tb] = [tb, ta];
    t0 = Math.max(t0, ta);
    t1 = Math.min(t1, tb);
    if (t0 > t1) return false;
  }
  return true;
}

export function rayQuery(records, leafTriangles, o, d) {
  const hits = new Set();
  const stack = [[0, records.length]];
  while (stack.length) {
    const [i, end] = stack.pop();
    if (i >= end || i >= records.length) continue;
    const rec = records[i];
    if (rec.leaf) {
      const tri = leafTriangles[rec.leafId];
      if (tri && rayTriangle(o, d, tri[0], tri[1], tri[2]) !== null) hits.add(rec.leafId);
      continue;
    }
    if (!slabHit(rec.min, rec.max, o, d)) continue;
    const mid = records[i + 1].leaf ? i + 2 : records[i + 1].a;
    stack.push([mid, end]);
    stack.push([i + 1, mid]);
  }
  return hits;
}

// ---------------------------------------------------------------------------
// donor collision material selection
// ---------------------------------------------------------------------------

// Select solid playable ground & wall material indices from the donor's material list.
// Never pick a material with tcPlayer / tcBoss / tcZako pass-through flags!
export function pickDonorMaterials(materials) {
  if (!materials || !materials.length) return { groundMatId: 0, wallMatId: 0 };
  const isPassThrough = (s) => /__(tcPlayer|tcBoss|tcZako|tcCam)__/.test(s);
  const isSafeOrSpecial = (s) => /__(SafeZone|DenyFallTrap|DenyOtDive|TEN|NTE)__/.test(s);

  const findFirst = (pred) => {
    for (let i = 0; i < materials.length; i += 1) {
      if (pred(materials[i].nameA || "")) return i;
    }
    return -1;
  };

  let groundMatId =
    findFirst((s) => /^mStone__tcGround__GND__/.test(s) && /__tcNaviBoss__/.test(s) && !isPassThrough(s) && !isSafeOrSpecial(s));
  if (groundMatId < 0) {
    groundMatId = findFirst((s) => /__tcGround__GND__/.test(s) && /__tcNaviBoss__/.test(s) && !isPassThrough(s) && !isSafeOrSpecial(s));
  }
  if (groundMatId < 0) {
    groundMatId = findFirst((s) => /__tcGround__/.test(s) && !isPassThrough(s));
  }
  if (groundMatId < 0) groundMatId = 0;

  let wallMatId =
    findFirst((s) => /^mStone__tcWall__WLL__KYW__/.test(s) && !isPassThrough(s) && !isSafeOrSpecial(s));
  if (wallMatId < 0) {
    wallMatId = findFirst((s) => /__tcWall__WLL__/.test(s) && !isPassThrough(s) && !isSafeOrSpecial(s));
  }
  if (wallMatId < 0) wallMatId = groundMatId;

  // Invisible sky-to-ground arena perimeter barrier (blocks player/boss/zako, lets camera/sight/shells pass through)
  const isActorPassThrough = (s) => /__(tcPlayer|tcBoss|tcZako)__/.test(s);
  let barrierMatId =
    findFirst((s) => /^mNone__tcWall__tcCam__tcSikai__tcShell__tcIK__tcSoundCheck__tcEffectCheck__WLL__MapOutdoor__$/.test(s));
  if (barrierMatId < 0) {
    barrierMatId = findFirst((s) => /^mNone__tcWall__/.test(s) && !isActorPassThrough(s) && !isSafeOrSpecial(s));
  }
  if (barrierMatId < 0) barrierMatId = wallMatId;

  // Monster-only SafeZone border wall (players/camera/shells walk freely through; blocks Boss & Zako)
  let emBoarderMatId =
    findFirst((s) => /^mNone__tcWall__/.test(s) && /__tcEmBoarder__/.test(s) && /__SafeZone__/.test(s) && !/__(tcBoss|tcZako)__/.test(s));
  if (emBoarderMatId < 0) {
    emBoarderMatId = findFirst((s) => /^mNone__tcWall__/.test(s) && /__tcEmBoarder__/.test(s) && !/__(tcBoss|tcZako)__/.test(s));
  }
  if (emBoarderMatId < 0) emBoarderMatId = barrierMatId;

  return { groundMatId, wallMatId, barrierMatId, emBoarderMatId };
}

// ---------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------

export function buildMcol({
  triangles,
  barrierTriangles = [],
  emBoarderTriangles = [],
  groundFloorBand = null,
  donor = null,
  neighbours = "exact",
  dilation = LEAF_DILATION,
  groundMatId = null,
  wallMatId = null,
  barrierMatId = null,
  emBoarderMatId = null,
  name = "built",
}) {
  if (!triangles || !triangles.length) throw new Error("buildMcol needs at least one triangle");
  const baseCount = triangles.length;
  const barList = barrierTriangles && barrierTriangles.length ? barrierTriangles : [];
  const embList = emBoarderTriangles && emBoarderTriangles.length ? emBoarderTriangles : [];
  const barrierEnd = baseCount + barList.length;
  const allTris = (barList.length || embList.length) ? [...triangles, ...barList, ...embList] : triangles;
  const T = allTris.length;

  // --- deduplicated 0-based vertex pool ----------------------------------
  const keyOf = (p) => `${f32bits(p[0])},${f32bits(p[1])},${f32bits(p[2])}`;
  const seen = new Map();
  const mesh = [];
  const triVerts = allTris.map((tri) => tri.map((p) => {
    const k = keyOf(p);
    if (!seen.has(k)) {
      seen.set(k, mesh.length);
      mesh.push([Math.fround(p[0]), Math.fround(p[1]), Math.fround(p[2])]);
    }
    return seen.get(k);
  }));
  const refVertCount = mesh.length; // maxV + 1
  const vertices = mesh.map((p) => ({ x: p[0], y: p[1], z: p[2], pad: 0 }));
  // Keep triAbs 32-byte aligned (matching vanilla m21 & m31)
  if (vertices.length % 2 === 1) vertices.push({ x: 0, y: 0, z: 0, pad: 0 });

  // --- BVH (exact 2*T - 1 records) ---------------------------------------
  const triBoxes = allTris.map((t) => growBox(bboxOf(t), dilation));
  const { records } = buildBvh(triBoxes);
  const nodeCount = 2 * T - 1;
  if (records.length !== nodeCount) {
    throw new Error(`internal error: emitted ${records.length} records, expected ${nodeCount}`);
  }

  // --- donor material tables & header ------------------------------------
  let headerWords = { word12: 0, word24: 0, word56: 0, word64: 0, word72: 144, word96: 0, word136: 0,
    p112Delta: 0, p120Delta: 0, p128Delta: 0 };
  let rootWords = { word12: 0, word28: 0, words: [0, 0, 0] };
  let materials = [];
  let innerMatStrings = Buffer.alloc(0);
  let outerMaterials = [];
  let outerMatStrings = Buffer.alloc(0);
  if (donor) {
    const buf = typeof donor === "string" ? fs.readFileSync(donor) : donor;
    const dm = parseMcol(buf);
    headerWords = { ...headerWords, ...dm.headerWords };
    rootWords = { word12: dm.root.word12, word28: dm.root.word28, words: dm.root.words.slice() };
    materials = dm.materials.map((m) => ({ ...m }));
    innerMatStrings = Buffer.from(dm.innerMatStrings);
    outerMaterials = dm.outerMaterials.map((m) => ({ ...m }));
    outerMatStrings = Buffer.from(dm.outerMatStrings);
  }

  const picked = pickDonorMaterials(materials);
  const gMat = groundMatId ?? picked.groundMatId;
  const wMat = wallMatId ?? picked.wallMatId;
  const bMat = barrierMatId ?? picked.barrierMatId;
  const eMat = emBoarderMatId ?? picked.emBoarderMatId;

  // --- edge-neighbour connectivity (0-based tri index across (v1,v2),(v2,v0),(v0,v1)) ---
  let neigh = triVerts.map(() => [NO_NEIGHBOUR, NO_NEIGHBOUR, NO_NEIGHBOUR]);
  if (neighbours === "exact" || neighbours === "slotMinus1") {
    const byEdge = new Map();
    triVerts.forEach((t, i) => {
      for (const [u, v] of [[t[0], t[1]], [t[1], t[2]], [t[2], t[0]]]) {
        const k = u < v ? `${u},${v}` : `${v},${u}`;
        if (!byEdge.has(k)) byEdge.set(k, []);
        byEdge.get(k).push(i);
      }
    });
    const across = (i, u, v) => {
      const k = u < v ? `${u},${v}` : `${v},${u}`;
      const l = (byEdge.get(k) || []).filter((x) => x !== i);
      return l.length === 1 ? l[0] : NO_NEIGHBOUR;
    };
    neigh = triVerts.map((t, i) => [across(i, t[1], t[2]), across(i, t[2], t[0]), across(i, t[0], t[1])]);
  }

  // --- triangle slots (T * 64 B) -----------------------------------------
  const slots = triVerts.map((t, i) => {
    let matId;
    if (i >= barrierEnd) {
      matId = eMat;
    } else if (i >= baseCount) {
      matId = bMat;
    } else {
      const a = mesh[t[0]], b = mesh[t[1]], c = mesh[t[2]];
      const ny = triNormalY(a, b, c);
      let isGround = ny >= 0.5;
      if (!isGround && groundFloorBand && ny > 0) {
        const mnY = Math.min(a[1], b[1], c[1]);
        const mxY = Math.max(a[1], b[1], c[1]);
        if (mnY >= groundFloorBand[0] && mxY <= groundFloorBand[1]) isGround = true;
      }
      matId = isGround ? gMat : wMat;
    }
    return {
      matId,
      meta: [0, matId, NO_NEIGHBOUR, 0, 0, 0, 0, 0],
      words: [0, 0, t[0], t[1], t[2], neigh[i][0], neigh[i][1], neigh[i][2]],
    };
  });

  const model = {
    headerWords,
    n: T,
    refCountField: refVertCount,
    root: {
      min: records[0].min.slice(),
      max: records[0].max.slice(),
      word12: rootWords.word12,
      word28: rootWords.word28,
      nodeCount,
      words: rootWords.words,
    },
    nodes: records,
    vertices,
    slots,
    materials,
    innerMatStrings,
    outerMaterials,
    outerMatStrings,
  };
  model.name = name;
  return model;
}

export function buildMcolBuffer(opts) {
  return writeMcol(buildMcol(opts));
}

// ---------------------------------------------------------------------------
// extraction
// ---------------------------------------------------------------------------

export function extractTriangles(model) {
  const pos = positions(model);
  return modelTriangles(model).map((t) => t.map((i) => pos[i]));
}

export function extractTrisJson(file) {
  const model = parseMcol(fs.readFileSync(file));
  const tris = extractTriangles(model);
  return { name: file.split(/[\\/]/).pop(), triangles: tris };
}

// ---------------------------------------------------------------------------
// checks
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function leafTriangles(model) {
  const pos = positions(model);
  const out = new Array(model.n).fill(null);
  for (const leaf of modelLeaves(model)) {
    if (leaf.triangle) out[leaf.id] = leaf.triangle.map((i) => pos[i]);
  }
  return out;
}

function bruteHits(triPts, o, d) {
  const hits = new Set();
  triPts.forEach((t, i) => { if (rayTriangle(o, d, t[0], t[1], t[2]) !== null) hits.add(i); });
  return hits;
}

export function makeRays(model, count, seed = 12345) {
  const rng = mulberry32(seed);
  const { min, max } = model.root;
  const c = [0, 1, 2].map((k) => (min[k] + max[k]) / 2);
  const r = Math.max(...[0, 1, 2].map((k) => max[k] - min[k])) / 2;
  const rays = [];
  for (let i = 0; i < count; i += 1) {
    const th = rng() * Math.PI * 2;
    const ph = Math.acos(2 * rng() - 1);
    const dist = r * (2.2 + rng() * 1.5);
    const o = [c[0] + dist * Math.sin(ph) * Math.cos(th), c[1] + dist * Math.cos(ph), c[2] + dist * Math.sin(ph) * Math.sin(th)];
    const target = [c[0] + (rng() - 0.5) * 2 * r, c[1] + (rng() - 0.5) * 2 * r, c[2] + (rng() - 0.5) * 2 * r];
    const d = [target[0] - o[0], target[1] - o[1], target[2] - o[2]];
    const len = Math.hypot(d[0], d[1], d[2]);
    rays.push([o, [d[0] / len, d[1] / len, d[2] / len]]);
  }
  return rays;
}

export function containmentCheck(model) {
  const pos = positions(model);
  const fails = [];
  let total = 0;
  for (const leaf of modelLeaves(model)) {
    total += 1;
    if (!leaf.triangle) { fails.push({ id: leaf.id, why: "no slot (stale leaf)" }); continue; }
    const pts = leaf.triangle.map((i) => pos[i]);
    const [mn, mx] = bboxOf(pts);
    const ex = [0, 1, 2].map((k) => Math.max(leaf.min[k] - mn[k], mx[k] - leaf.max[k], 0));
    if (Math.max(...ex) > 0) fails.push({ id: leaf.id, why: "outside", excess: ex });
  }
  return { total, fails };
}

function treeConventions(model) {
  const records = model.nodes;
  const n = model.n;
  const problems = [];
  const covered = new Set();
  const walk = (i) => {
    if (i >= records.length) { problems.push(`index ${i} out of bounds ${records.length}`); return; }
    covered.add(i);
    const r = records[i];
    if (r.leaf) return;
    const mid = records[i + 1].leaf ? i + 2 : records[i + 1].a;
    walk(i + 1);
    walk(mid);
  };
  walk(0);
  if (covered.size !== 2 * n - 1) problems.push(`covered ${covered.size} of ${2 * n - 1} nodes`);
  if (!records[records.length - 1].leaf) problems.push("last record is not a leaf");
  const leafRecs = records.filter((r) => r.leaf);
  if (leafRecs.length !== n) problems.push(`leaf count ${leafRecs.length} != ${n}`);
  const ids = leafRecs.map((r) => r.leafId);
  if (new Set(ids).size !== ids.length) problems.push("duplicate leaf ids");
  if (Math.max(...ids) !== n - 1 || Math.min(...ids) !== 0) problems.push(`leaf id range [${Math.min(...ids)}, ${Math.max(...ids)}] != [0, ${n - 1}]`);
  if (n > 1 && records[0].a !== records.length) problems.push(`root a = ${records[0].a}, expected ${records.length}`);
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i];
    if (!r.leaf && r.a <= i + 1) { problems.push(`internal ${i} has a = ${r.a} <= i+1`); break; }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// selftest
// ---------------------------------------------------------------------------

export function selftest(file, outPath = null, { rays = 1000 } = {}) {
  const buf = fs.readFileSync(file);
  const orig = parseMcol(buf);
  const tris = extractTriangles(orig);
  const built = buildMcol({ triangles: tris, donor: buf, name: "rebuilt" });
  const outBuf = writeMcol(built);
  const target = outPath ?? path.join(os.tmpdir(), `rebuilt-${file.split(/[\\/]/).pop()}`);
  fs.mkdirSync(target.replace(/[\\/][^\\/]+$/, ""), { recursive: true });
  fs.writeFileSync(target, outBuf);
  const back = parseMcol(outBuf);
  const backTris = extractTriangles(back);

  const report = { file, out: target, bytes: outBuf.length, n: orig.n, triangles: tris.length, pool: back.vertices.length };

  const setA = new Set(tris.map(triKey));
  const setB = new Set(backTris.map(triKey));
  report.triangleSetsEqual = setA.size === setB.size && [...setA].every((k) => setB.has(k));
  report.triangleKeys = { orig: setA.size, rebuilt: setB.size };

  const oracle = containmentCheck(back);
  report.oracle = { pass: oracle.total - oracle.fails.length, total: oracle.total, fails: oracle.fails.slice(0, 5) };
  report.treeProblems = treeConventions(back);

  const rayList = makeRays(back, rays);
  const leafBack = leafTriangles(back);
  const leafOrig = leafTriangles(orig);
  const origTriPts = extractTriangles(orig);
  let bvhVsBrute = 0, differ = 0;
  for (const [o, d] of rayList) {
    const a = rayQuery(back.nodes, leafBack, o, d);
    const brute = bruteHits(backTris, o, d);
    if (a.size !== brute.size || [...a].some((x) => !brute.has(x))) bvhVsBrute++;
    const b = rayQuery(orig.nodes, leafOrig, o, d);
    const keysA = new Set([...a].map((i) => triKey(backTris[i])));
    const keysB = new Set([...b].map((i) => triKey(origTriPts[i])));
    if (keysA.size !== keysB.size || [...keysA].some((k) => !keysB.has(k))) differ++;
  }
  report.rays = { count: rayList.length, rebuiltBvhVsBruteMismatch: bvhVsBrute, origVsRebuiltDiffer: differ };
  report.pass = report.triangleSetsEqual && oracle.fails.length === 0 && report.treeProblems.length === 0 &&
    bvhVsBrute === 0 && differ === 0;
  return report;
}

// ---------------------------------------------------------------------------
// synthetic grid
// ---------------------------------------------------------------------------

export function gridTriangles(n = 20, size = 200) {
  const step = size / n;
  const at = (i, j) => [-size / 2 + i * step, 0, -size / 2 + j * step];
  const tris = [];
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < n; j += 1) {
      const a = at(i, j), b = at(i + 1, j), c = at(i + 1, j + 1), d = at(i, j + 1);
      tris.push([a, b, c], [a, c, d]);
    }
  }
  return tris;
}

export function gridTest(outPath, donorFile, n = 20) {
  const tris = gridTriangles(n);
  const donor = donorFile ? fs.readFileSync(donorFile) : null;
  const buf = buildMcolBuffer({ triangles: tris, donor, name: "grid" });
  fs.writeFileSync(outPath, buf);
  const back = parseMcol(buf);
  const oracle = containmentCheck(back);
  const setA = new Set(tris.map(triKey));
  const backTris = extractTriangles(back);
  const setB = new Set(backTris.map(triKey));
  const rays = makeRays(back, 1000, 999);
  const leafBack = leafTriangles(back);
  let mismatch = 0;
  for (const [o, d] of rays) {
    const a = rayQuery(back.nodes, leafBack, o, d);
    const brute = bruteHits(backTris, o, d);
    if (a.size !== brute.size || [...a].some((x) => !brute.has(x))) mismatch++;
  }
  const report = {
    out: outPath, bytes: buf.length, triangles: tris.length, pool: back.vertices.length, n: back.n,
    oracle: { pass: oracle.total - oracle.fails.length, total: oracle.total, fails: oracle.fails.slice(0, 5) },
    triangleSetsEqual: setA.size === setB.size && [...setA].every((k) => setB.has(k)),
    treeProblems: treeConventions(back), rayCount: rays.length, rayMismatch: mismatch,
    rootBox: { min: back.root.min, max: back.root.max },
  };
  report.pass = report.triangleSetsEqual && oracle.fails.length === 0 && report.treeProblems.length === 0 && mismatch === 0;
  return report;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (process.argv[1] && process.argv[1].endsWith("mcol-build.mjs")) {
  const [cmd, a, b, c] = process.argv.slice(2);
  if (cmd === "extract") {
    const json = extractTrisJson(a);
    fs.writeFileSync(b, JSON.stringify(json));
    console.log(JSON.stringify({ out: b, triangles: json.triangles.length }));
  } else if (cmd === "build") {
    const json = JSON.parse(fs.readFileSync(a, "utf8"));
    const tris = json.triangles ?? (() => {
      const out = [];
      for (let k = 0; k < json.vertices.length; k += 3) out.push([json.vertices[k], json.vertices[k + 1], json.vertices[k + 2]]);
      return out;
    })();
    const barrierTriangles = json.barrierTriangles ?? [];
    const emBoarderTriangles = json.emBoarderTriangles ?? [];
    const groundFloorBand = json.groundFloorBand ?? null;
    const model = buildMcol({ triangles: tris, barrierTriangles, emBoarderTriangles, groundFloorBand, donor: c ?? null });
    fs.writeFileSync(b, writeMcol(model));
    const matHist = {};
    for (const s of model.slots) matHist[s.matId] = (matHist[s.matId] || 0) + 1;
    console.log(JSON.stringify({ out: b, triangles: tris.length + barrierTriangles.length + emBoarderTriangles.length, barrierTriangles: barrierTriangles.length, emBoarderTriangles: emBoarderTriangles.length, mats: matHist }));
  } else if (cmd === "selftest") {
    console.log(JSON.stringify(selftest(a, b ?? null), null, 1));
  } else if (cmd === "grid") {
    console.log(JSON.stringify(gridTest(a, b ?? null, c ? Number(c) : 20), null, 1));
  } else {
    console.error("usage: node mcol-build.mjs extract|build|selftest|grid ...");
    process.exitCode = 2;
  }
}
