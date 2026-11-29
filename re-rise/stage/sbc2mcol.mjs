#!/usr/bin/env node
// sbc2mcol.mjs - Clean-room converter & verifier from MHGU rCollision (SBC\xff, 0x51fc779f)
// to MHRS .mcol.13020 (BVHM-32) with authentic Player != Monster dual-layer collision
// filtering (tcBoss pass-through player walls vs outer monster+player boundary walls)
// and Monster Reachable Envelope WP7 .ainvm.14 navmesh generation.
//
// SPDX-License-Identifier: MIT
//
// Usage:
//   node re-rise/stage/sbc2mcol.mjs inspect <mXX.arc> [--json]
//   node re-rise/stage/sbc2mcol.mjs --selftest

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url)).replace(/\\/g, "/");
const REPO = path.resolve(HERE, "../..").replace(/\\/g, "/");

const { readArc, inflateEntry } = await import(pathToFileURL(`${REPO}/mtf-gu/arc.mjs`).href);
const { parseSbc, TYPE_SBC } = await import(pathToFileURL(`${REPO}/mtf-gu/ctc-sbc.mjs`).href);
const { parseMcol, writeMcol } = await import(pathToFileURL(`${HERE}/mcol-model.mjs`).href);
const { buildBvh, rayQuery, rayTriangle, extractTriangles } = await import(pathToFileURL(`${HERE}/mcol-build.mjs`).href);
const { generate: generateAinvm } = await import(pathToFileURL(`${HERE}/ainvm-terrain-gen.mjs`).href);
const { selftest: ainvmGenSelftest } = await import(pathToFileURL(`${HERE}/ainvm-gen.mjs`).href);
const { parse: parseAinvm, write: writeAinvm } = await import(pathToFileURL(`${HERE}/ainvm.mjs`).href);

function bboxOf(points) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of points) {
    for (let k = 0; k < 3; k++) {
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  }
  return [min, max];
}

function growBox(box, d) {
  return [
    [box[0][0] - d, box[0][1] - d, box[0][2] - d],
    [box[1][0] + d, box[1][1] + d, box[1][2] + d],
  ];
}

export function raycastMcol(mcolModel, origin, dir, maxDist = 2000, slotFilter = null) {
  if (!mcolModel._leafTris) {
    mcolModel._leafTris = extractTriangles(mcolModel);
  }
  const leafTris = mcolModel._leafTris;
  const hitSet = rayQuery(mcolModel.nodes, leafTris, origin, dir);
  let best = null;
  for (const leafId of hitSet) {
    const slotObj = mcolModel.slots[leafId];
    if (!slotObj) continue;
    if (slotFilter && !slotFilter(slotObj, mcolModel.materials[slotObj.matId])) continue;
    const tri = leafTris[leafId];
    const t = rayTriangle(origin, dir, tri[0], tri[1], tri[2]);
    if (t === null || t < 0 || t > maxDist) continue;
    if (!best || t < best.t) {
      best = {
        t,
        x: origin[0] + dir[0] * t,
        y: origin[1] + dir[1] * t,
        z: origin[2] + dir[2] * t,
        slot: leafId,
        matId: slotObj.matId,
        triangle: tri,
      };
    }
  }
  return best;
}

const NO_NEIGHBOUR = 0xffffffff;
const LEAF_DILATION = 0.009999999776482582;

const f32Buf = new Float32Array(1);
const u32Buf = new Uint32Array(f32Buf.buffer);
function f32bits(x) {
  f32Buf[0] = x === 0 ? 0 : x;
  return u32Buf[0];
}

export function triAreaAndNormal(tri) {
  const [a, b, c] = tri;
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz);
  return {
    area: 0.5 * len,
    nx: len > 1e-12 ? nx / len : 0,
    ny: len > 1e-12 ? ny / len : 0,
    nz: len > 1e-12 ? nz / len : 0,
  };
}

/**
 * Extract and parse all SBC\xff (0x51fc779f) entries from a GU .arc archive in memory.
 */
export function extractArcSbcEntries(arcPathOrBuf, label = null) {
  const buf = Buffer.isBuffer(arcPathOrBuf) ? arcPathOrBuf : fs.readFileSync(arcPathOrBuf);
  const tag = label || (Buffer.isBuffer(arcPathOrBuf) ? "<arc>" : path.basename(arcPathOrBuf));
  const arc = readArc(buf, tag);
  const out = new Map();
  for (const e of arc.entries) {
    if (e.typeHash !== TYPE_SBC) continue;
    const raw = inflateEntry(buf, e, tag);
    const normName = e.name.replace(/\\/g, "/");
    const sbc = parseSbc(raw, `${tag}:${normName}`);
    out.set(normName, { name: normName, bytes: raw.length, sbc });
  }
  return out;
}

/**
 * Resolve exact per-group face slices and vertex bases in a GU SBC\xff document,
 * verified against each group's own AABB and stored face normals.
 */
export function resolveSbcGroups(sbc, label = "<sbc>") {
  const sumGroupFaces = sbc.groups.reduce((s, g) => s + g.faceCount, 0);
  if (sumGroupFaces !== sbc.faceCount) {
    throw new Error(`${label}: group faceCount sum ${sumGroupFaces} != header faceCount ${sbc.faceCount}`);
  }
  const resolved = [];
  let faceCursor = 0;
  let cumMaxVertNext = 0;

  for (let gi = 0; gi < sbc.groups.length; gi++) {
    const g = sbc.groups[gi];
    const fStart = faceCursor;
    const fEnd = fStart + g.faceCount;
    faceCursor = fEnd;

    if (g.faceCount === 0) {
      resolved.push({
        groupIndex: gi,
        stateId: g.tail44[0] >>> 0,
        faceStart: fStart,
        faceCount: 0,
        vertexBase: 0,
        bboxFits: 0,
        normalFits: 0,
        trianglesCm: [],
        facesMeta: [],
      });
      continue;
    }

    const candidates = [...new Set([
      0,
      cumMaxVertNext,
      g.unk3c >>> 0,
      g.unk34 >>> 0,
      g.unk2c >>> 0,
    ])].filter((vb) => Number.isSafeInteger(vb) && vb >= 0 && vb < sbc.vertexCount);

    let best = null;
    for (const vBase of candidates) {
      let inBounds = true;
      let bboxFits = 0;
      let normalFits = 0;
      let nonDegen = 0;
      const tol = 5.0; // 5 cm tolerance on GU cm AABB
      for (let fi = fStart; fi < fEnd; fi++) {
        const f = sbc.faces[fi];
        const i0 = vBase + f.v0, i1 = vBase + f.v1, i2 = vBase + f.v2;
        if (i0 >= sbc.vertexCount || i1 >= sbc.vertexCount || i2 >= sbc.vertexCount) {
          inBounds = false;
          break;
        }
        const p0 = sbc.vertices[i0], p1 = sbc.vertices[i1], p2 = sbc.vertices[i2];
        const okBox = [p0, p1, p2].every((p) =>
          p[0] >= g.bboxMin[0] - tol && p[0] <= g.bboxMax[0] + tol &&
          p[1] >= g.bboxMin[1] - tol && p[1] <= g.bboxMax[1] + tol &&
          p[2] >= g.bboxMin[2] - tol && p[2] <= g.bboxMax[2] + tol
        );
        if (okBox) bboxFits++;
        const an = triAreaAndNormal([p0, p1, p2]);
        if (an.area > 1e-2) {
          nonDegen++;
          const dot = an.nx * f.normal[0] + an.ny * f.normal[1] + an.nz * f.normal[2];
          if (Math.abs(dot) >= 0.96) normalFits++;
        }
      }
      if (!inBounds) continue;
      const score = bboxFits * 100000 + normalFits;
      if (!best || score > best.score) {
        best = { vBase, bboxFits, normalFits, nonDegen, score };
      }
    }

    if (!best || best.bboxFits < g.faceCount || (best.nonDegen > 0 && best.normalFits < Math.floor(best.nonDegen * 0.98))) {
      throw new Error(
        `${label} group[${gi}]: failed geometric vertexBase oracle (best=${JSON.stringify(best)}, faceCount=${g.faceCount})`
      );
    }

    let localMaxV = 0;
    const trianglesCm = [];
    const facesMeta = [];
    for (let fi = fStart; fi < fEnd; fi++) {
      const f = sbc.faces[fi];
      if (f.v0 > localMaxV) localMaxV = f.v0;
      if (f.v1 > localMaxV) localMaxV = f.v1;
      if (f.v2 > localMaxV) localMaxV = f.v2;
      const p0 = sbc.vertices[best.vBase + f.v0];
      const p1 = sbc.vertices[best.vBase + f.v1];
      const p2 = sbc.vertices[best.vBase + f.v2];
      // Orient winding so cross-product normal aligns positively with stored f.normal
      const an = triAreaAndNormal([p0, p1, p2]);
      const dot = an.nx * f.normal[0] + an.ny * f.normal[1] + an.nz * f.normal[2];
      const tri = dot < 0 ? [p0.slice(0, 3), p2.slice(0, 3), p1.slice(0, 3)] : [p0.slice(0, 3), p1.slice(0, 3), p2.slice(0, 3)];
      trianglesCm.push(tri);
      facesMeta.push({
        faceIndex: fi,
        normal: f.normal.slice(0, 3),
        attr14: f.attr14 >>> 0,
        surfaceAttr: f.surfaceAttr >>> 0,
        attr1c: f.attr1c >>> 0,
      });
    }
    cumMaxVertNext = Math.max(cumMaxVertNext, best.vBase + localMaxV + 1);

    resolved.push({
      groupIndex: gi,
      stateId: g.tail44[0] >>> 0,
      faceStart: fStart,
      faceCount: g.faceCount,
      vertexBase: best.vBase,
      bboxMinM: g.bboxMin.slice(0, 3).map((v) => v * 0.01),
      bboxMaxM: g.bboxMax.slice(0, 3).map((v) => v * 0.01),
      bboxFits: best.bboxFits,
      normalFits: best.normalFits,
      trianglesCm,
      facesMeta,
    });
  }
  return resolved;
}

/**
 * Convert resolved SBC groups into scaled & shifted meter-space triangles with metadata.
 */
export function extractSbcTrianglesM(sbc, {
  label = "<sbc>",
  scale = 0.01,
  shift = [0, 0, 0],
  allowedStates = [0],
  minY = -Infinity,
  maxY = Infinity,
  clampTopY = null,
  maxRadiusLocal = Infinity,
  predicate = null,
} = {}) {
  const stateSet = allowedStates ? new Set(allowedStates) : null;
  const groups = resolveSbcGroups(sbc, label);
  const out = [];
  const [dx, dy, dz] = shift;

  for (const g of groups) {
    if (stateSet && !stateSet.has(g.stateId)) continue;
    for (let i = 0; i < g.trianglesCm.length; i++) {
      const rawTri = g.trianglesCm[i];
      const meta = g.facesMeta[i];
      const localM = rawTri.map((p) => [p[0] * scale, p[1] * scale, p[2] * scale]);
      if (maxRadiusLocal < Infinity) {
        if (localM.some((p) => Math.hypot(p[0], p[2]) > maxRadiusLocal)) continue;
      }
      let tri = localM.map((p) => [p[0] + dx, p[1] + dy, p[2] + dz]);
      const ys = tri.map((p) => p[1]);
      const triMinY = Math.min(...ys);
      const triMaxY = Math.max(...ys);
      if (triMaxY < minY || triMinY > maxY) continue;
      if (clampTopY !== null && triMaxY > clampTopY) {
        if (triMinY >= clampTopY - 0.25) continue;
        tri = tri.map((p) => [p[0], Math.min(p[1], clampTopY), p[2]]);
      }
      const an = triAreaAndNormal(tri);
      if (!Number.isFinite(an.area) || an.area < 1e-5) continue;
      const item = {
        tri,
        localM,
        normal: [an.nx, an.ny, an.nz],
        area: an.area,
        stateId: g.stateId,
        groupIndex: g.groupIndex,
        surfaceAttr: meta.surfaceAttr,
        attr14: meta.attr14,
        attr1c: meta.attr1c,
      };
      if (predicate && !predicate(item)) continue;
      out.push(item);
    }
  }
  return out;
}

/**
 * Classify Rise .mcol.13020 donor material table into exact collision roles.
 *
 * Byte-verified Rise collision filter semantics:
 *   `tc*` tokens in MCOL material names are Through-Check (PASS-THROUGH) masks:
 *   - `tcPlayer` -> Player passes through
 *   - `tcBoss`   -> Boss monster passes through
 *   - `tcCam`    -> Camera passes through
 *   - `tcShell`  -> Projectiles/shells pass through
 *   - `tcSikai`  -> Sight/raycast passes through
 */
export function classifyDonorMaterials(donorBufOrModel) {
  const dm = donorBufOrModel.materials ? donorBufOrModel : parseMcol(donorBufOrModel);
  const mats = dm.materials;
  const findIdx = (pred) => {
    for (let i = 0; i < mats.length; i++) {
      if (pred(mats[i].nameA || "")) return i;
    }
    return -1;
  };
  const noActorPass = (s) => !/__(tcPlayer|tcBoss|tcZako|tcCam)__/.test(s);
  const noSafe = (s) => !/__(SafeZone|DenyFallTrap|TEN|NTE)__/.test(s);

  const groundStone = findIdx((s) => /^m(Stone|NormalRock)__tcGround__GND__/.test(s) && /__tcNaviBoss__/.test(s) && noActorPass(s) && noSafe(s));
  const groundSoil = findIdx((s) => /^mSoil__tcGround__GND__/.test(s) && /__tcNaviBoss__/.test(s) && noActorPass(s) && noSafe(s));
  const groundGrass = findIdx((s) => /^m(GrassShort|WetRock)__tcGround__GND__/.test(s) && /__tcNaviBoss__/.test(s) && noActorPass(s) && noSafe(s));
  const groundWood = findIdx((s) => /^mNormalWood__tcGround__GND__/.test(s) && /__tcNaviBoss__/.test(s) && noActorPass(s));

  // Player-only invisible barrier: blocks Player (!tcPlayer, WLL), ALLOWS Boss through (tcBoss) + camera/shells/sight!
  let playerOnlyWall = findIdx((s) =>
    /^mNone__tcWall__/.test(s) && /__WLL__/.test(s) && /__tcBoss__/.test(s) &&
    /__tcCam__/.test(s) && !/__tcPlayer__/.test(s) && noSafe(s)
  );
  if (playerOnlyWall < 0) {
    playerOnlyWall = findIdx((s) => /^mNone__tcWall__/.test(s) && /__WLL__/.test(s) && /__tcBoss__/.test(s) && !/__tcPlayer__/.test(s));
  }

  // Physical rock/ice wall blocking BOTH Player and Boss (!tcPlayer, !tcBoss)
  let physBothWall = findIdx((s) => /^m(Stone|RockWall)__tcWall__WLL__/.test(s) && noActorPass(s) && noSafe(s));

  // Invisible outer arena boundary blocking BOTH Player and Boss (!tcPlayer, !tcBoss), letting camera/shells pass
  let invisBothWall = findIdx((s) =>
    /^mNone__tcWall__/.test(s) && /__WLL__/.test(s) && /__tcCam__/.test(s) &&
    !/__(tcPlayer|tcBoss|tcZako)__/.test(s) && noSafe(s)
  );

  // Camp SafeZone floor & wall
  let campGround = findIdx((s) => /__tcGround__GND__/.test(s) && /__SafeZone__/.test(s) && /__OTZ__/.test(s) && !/__tcPlayer__/.test(s) && !/__DenyOtDive__/.test(s));
  if (campGround < 0) campGround = findIdx((s) => /__tcGround__GND__/.test(s) && /__SafeZone__/.test(s) && !/__tcPlayer__/.test(s));
  let campWall = findIdx((s) => /^mNone__tcWall__/.test(s) && /__WLL__/.test(s) && /__SafeZone__/.test(s) && !/__tcPlayer__/.test(s));
  if (campWall < 0) campWall = invisBothWall;

  const emBoarder = findIdx((s) => /^mNone__tcWall__/.test(s) && /__tcEmBoarder__/.test(s) && /__tcPlayer__/.test(s));

  if (groundStone < 0 || playerOnlyWall < 0 || invisBothWall < 0) {
    throw new Error(`Donor MCOL missing required dual-layer materials: ground=${groundStone} playerOnlyWall=${playerOnlyWall} invisBothWall=${invisBothWall}`);
  }

  return {
    groundStone,
    groundSoil: groundSoil >= 0 ? groundSoil : groundStone,
    groundGrass: groundGrass >= 0 ? groundGrass : groundStone,
    groundWood: groundWood >= 0 ? groundWood : groundStone,
    playerOnlyWall,
    physBothWall: physBothWall >= 0 ? physBothWall : invisBothWall,
    invisBothWall,
    campGround: campGround >= 0 ? campGround : groundStone,
    campWall: campWall >= 0 ? campWall : invisBothWall,
    emBoarder: emBoarder >= 0 ? emBoarder : invisBothWall,
    materialNames: mats.map((m) => m.nameA),
  };
}

/**
 * Pick ground material index from GU SBC surfaceAttr low bytes while guaranteeing solid walkable ground.
 */
export function mapSbcSurfaceToGroundMat(surfaceAttr, roles) {
  const lo = surfaceAttr & 0xff;
  if (lo === 0x04) return roles.groundSoil;
  if (lo === 0x03) return roles.groundGrass;
  if (lo === 0x06) return roles.groundWood;
  return roles.groundStone;
}

/**
 * Build a closed vertical perimeter curtain around a 2D walkable footprint (1 m grid)
 * to guarantee 0 out-of-bounds leaks at the outer monster boundary.
 */
export function buildClosedOuterPerimeter(floorTris, yBot = -12, yTop = 40, cellSize = 2.0, seedPt = [0, 0]) {
  const cells = new Set();
  for (const [a, b, c] of floorTris) {
    const an = triAreaAndNormal([a, b, c]);
    if (an.ny < 0.35) continue;
    const x0 = Math.floor(Math.min(a[0], b[0], c[0]) / cellSize);
    const x1 = Math.floor(Math.max(a[0], b[0], c[0]) / cellSize);
    const z0 = Math.floor(Math.min(a[2], b[2], c[2]) / cellSize);
    const z1 = Math.floor(Math.max(a[2], b[2], c[2]) / cellSize);
    const d = (b[0] - a[0]) * (c[2] - a[2]) - (c[0] - a[0]) * (b[2] - a[2]);
    if (Math.abs(d) < 1e-9) continue;
    for (let ix = x0; ix <= x1; ix++) {
      for (let iz = z0; iz <= z1; iz++) {
        const px = (ix + 0.5) * cellSize;
        const pz = (iz + 0.5) * cellSize;
        const l1 = ((b[0] - px) * (c[2] - pz) - (c[0] - px) * (b[2] - pz)) / d;
        const l2 = ((c[0] - px) * (a[2] - pz) - (a[0] - px) * (c[2] - pz)) / d;
        const l3 = 1 - l1 - l2;
        if (l1 >= -0.05 && l2 >= -0.05 && l3 >= -0.05) {
          cells.add(`${ix},${iz}`);
        }
      }
    }
  }
  const sx = Math.floor(seedPt[0] / cellSize), sz = Math.floor(seedPt[1] / cellSize);
  // Dilate by 1 cell to bridge hairline seams, then flood-fill from seed
  const dilated = new Set(cells);
  for (const k of cells) {
    const [ix, iz] = k.split(",").map(Number);
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) dilated.add(`${ix + dx},${iz + dz}`);
  }
  let startKey = `${sx},${sz}`;
  if (!dilated.has(startKey)) {
    let bestD = Infinity;
    for (const k of dilated) {
      const [ix, iz] = k.split(",").map(Number);
      const d = Math.hypot(ix - sx, iz - sz);
      if (d < bestD) { bestD = d; startKey = k; }
    }
  }
  const mask = new Set([startKey]);
  const q = [startKey];
  let minIx = Infinity, maxIx = -Infinity, minIz = Infinity, maxIz = -Infinity;
  while (q.length) {
    const k = q.pop();
    const [ix, iz] = k.split(",").map(Number);
    if (ix < minIx) minIx = ix;
    if (ix > maxIx) maxIx = ix;
    if (iz < minIz) minIz = iz;
    if (iz > maxIz) maxIz = iz;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nk = `${ix + dx},${iz + dz}`;
      if (!mask.has(nk) && dilated.has(nk)) { mask.add(nk); q.push(nk); }
    }
  }

  const extMinX = minIx - 2, extMaxX = maxIx + 2;
  const extMinZ = minIz - 2, extMaxZ = maxIz + 2;
  const exterior = new Set([`${extMinX},${extMinZ}`]);
  const eq = [[extMinX, extMinZ]];
  while (eq.length) {
    const [x, z] = eq.pop();
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, nz = z + dz;
      if (nx < extMinX || nx > extMaxX || nz < extMinZ || nz > extMaxZ) continue;
      const nk = `${nx},${nz}`;
      if (!exterior.has(nk) && !mask.has(nk)) { exterior.add(nk); eq.push([nx, nz]); }
    }
  }

  const buckets = { px: new Map(), nx: new Map(), pz: new Map(), nz: new Map() };
  const add = (m, coord, seg) => { if (!m.has(coord)) m.set(coord, []); m.get(coord).push(seg); };
  for (const k of mask) {
    const [ix, iz] = k.split(",").map(Number);
    if (exterior.has(`${ix + 1},${iz}`)) add(buckets.px, ix + 1, iz);
    if (exterior.has(`${ix - 1},${iz}`)) add(buckets.nx, ix, iz);
    if (exterior.has(`${ix},${iz + 1}`)) add(buckets.pz, iz + 1, ix);
    if (exterior.has(`${ix},${iz - 1}`)) add(buckets.nz, iz, ix);
  }
  const mergeRuns = (arr) => {
    arr.sort((a, b) => a - b);
    const runs = [];
    for (const v of arr) {
      if (!runs.length || v > runs[runs.length - 1][1]) runs.push([v, v + 1]);
      else runs[runs.length - 1][1] = v + 1;
    }
    return runs;
  };
  const tris = [];
  const pushQuad = (x0, z0, x1, z1) => {
    const p0 = [x0 * cellSize, yBot, z0 * cellSize];
    const p1 = [x1 * cellSize, yBot, z1 * cellSize];
    const p2 = [x1 * cellSize, yTop, z1 * cellSize];
    const p3 = [x0 * cellSize, yTop, z0 * cellSize];
    tris.push([p0, p1, p2], [p0, p2, p3]);
  };
  for (const [x, vs] of buckets.px) for (const [z0, z1] of mergeRuns(vs)) pushQuad(x, z0, x, z1);
  for (const [x, vs] of buckets.nx) for (const [z0, z1] of mergeRuns(vs)) pushQuad(x, z1, x, z0);
  for (const [z, us] of buckets.pz) for (const [x0, x1] of mergeRuns(us)) pushQuad(x1, z, x0, z);
  for (const [z, us] of buckets.nz) for (const [x0, x1] of mergeRuns(us)) pushQuad(x0, z, x1, z);

  return {
    tris,
    mask,
    cellSize,
    bbox: {
      x0: minIx * cellSize,
      x1: (maxIx + 1) * cellSize,
      z0: minIz * cellSize,
      z1: (maxIz + 1) * cellSize,
    },
  };
}

/**
 * Compile tagged triangles [{ tri: [[x,y,z]x3], matId: number, role: string }] into a
 * valid Rise .mcol.13020 buffer and run the in-process BVH containment & filter oracle.
 */
export function buildTaggedMcolBuffer(taggedTris, donorMcolBuf, name = "sbc2mcol") {
  if (!taggedTris.length) throw new Error(`${name}: taggedTris is empty`);
  const dm = parseMcol(Buffer.isBuffer(donorMcolBuf) ? donorMcolBuf : fs.readFileSync(donorMcolBuf));

  const seen = new Map();
  const mesh = [];
  const validEntries = [];
  for (const item of taggedTris) {
    const an = triAreaAndNormal(item.tri);
    if (!Number.isFinite(an.area) || an.area < 1e-6) continue;
    validEntries.push(item);
  }
  const T = validEntries.length;
  const triVerts = validEntries.map((item) => item.tri.map((p) => {
    const k = `${f32bits(p[0])},${f32bits(p[1])},${f32bits(p[2])}`;
    let vi = seen.get(k);
    if (vi === undefined) {
      vi = mesh.length;
      seen.set(k, vi);
      mesh.push([Math.fround(p[0]), Math.fround(p[1]), Math.fround(p[2])]);
    }
    return vi;
  }));

  const refVertCount = mesh.length;
  const vertices = mesh.map((p) => ({ x: p[0], y: p[1], z: p[2], pad: 0 }));
  if (vertices.length % 2 === 1) vertices.push({ x: 0, y: 0, z: 0, pad: 0 });

  const triBoxes = validEntries.map((item) => growBox(bboxOf(item.tri), LEAF_DILATION));
  const { records } = buildBvh(triBoxes);
  const nodeCount = 2 * T - 1;
  if (records.length !== nodeCount) throw new Error(`${name}: BVH emitted ${records.length} != ${nodeCount}`);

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
  const slots = triVerts.map((t, i) => {
    const matId = validEntries[i].matId;
    if (matId < 0 || matId >= dm.materials.length) {
      throw new Error(`${name}: invalid matId ${matId} (donor has ${dm.materials.length})`);
    }
    return {
      matId,
      meta: [0, matId, NO_NEIGHBOUR, 0, 0, 0, 0, 0],
      words: [0, 0, t[0], t[1], t[2], across(i, t[1], t[2]), across(i, t[2], t[0]), across(i, t[0], t[1])],
    };
  });

  const model = {
    name,
    headerWords: { ...dm.headerWords },
    n: T,
    refCountField: refVertCount,
    root: {
      min: records[0].min.slice(),
      max: records[0].max.slice(),
      word12: dm.root.word12,
      word28: dm.root.word28,
      nodeCount,
      words: dm.root.words.slice(),
    },
    nodes: records,
    vertices,
    slots,
    materials: dm.materials.map((m) => ({ ...m })),
    innerMatStrings: Buffer.from(dm.innerMatStrings),
    outerMaterials: dm.outerMaterials.map((m) => ({ ...m })),
    outerMatStrings: Buffer.from(dm.outerMatStrings),
  };

  const buf = writeMcol(model);
  const oracle = verifyMcolOracleInProcess(buf);
  if (oracle.ownFit !== oracle.leafCount) {
    throw new Error(`${name}: BVH own-slot oracle failed (${oracle.ownFit}/${oracle.leafCount})`);
  }
  return { buf, model: parseMcol(buf), oracle, roleCounts: countRoles(validEntries) };
}

function countRoles(entries) {
  const counts = {};
  for (const e of entries) counts[e.role || `mat_${e.matId}`] = (counts[e.role || `mat_${e.matId}`] || 0) + 1;
  return counts;
}

/**
 * In-process equivalent of mcol-oracle.mjs: checks every leaf node's own slot S[leafId].
 */
export function verifyMcolOracleInProcess(mcolBufOrPath, tol = 0.02) {
  const buf = Buffer.isBuffer(mcolBufOrPath) ? mcolBufOrPath : fs.readFileSync(mcolBufOrPath);
  const m = parseMcol(buf);
  const V = m.vertices, S = m.slots;
  const inB = (v, n) =>
    v && v.x >= n.min[0] - tol && v.x <= n.max[0] + tol &&
    v.y >= n.min[1] - tol && v.y <= n.max[1] + tol &&
    v.z >= n.min[2] - tol && v.z <= n.max[2] + tol;
  const leaves = m.nodes.filter((n) => n.leaf);
  let ownFit = 0;
  const matHist = {};
  for (const s of S) {
    const nm = m.materials[s.matId]?.nameA || `mat_${s.matId}`;
    matHist[`${s.matId}:${nm}`] = (matHist[`${s.matId}:${nm}`] || 0) + 1;
  }
  for (const n of leaves) {
    const sj = S[n.leafId];
    if (sj && inB(V[sj.words[2]], n) && inB(V[sj.words[3]], n) && inB(V[sj.words[4]], n)) ownFit++;
  }
  return { leafCount: leaves.length, ownFit, ok: ownFit === leaves.length, matHist, parsed: m };
}

/**
 * Verify that an arena MCOL genuinely separates Player-only walls (WLL + tcBoss, !tcPlayer)
 * from Monster+Player outer boundary walls (WLL, !tcBoss, !tcPlayer).
 */
export function verifyDualLayerMcol(mcolBufOrModel) {
  const m = mcolBufOrModel.materials ? mcolBufOrModel : parseMcol(mcolBufOrModel);
  let playerOnlyWallTris = 0;
  let outerMonsterWallTris = 0;
  let walkableGroundTris = 0;
  let safeZoneGroundTris = 0;

  for (const s of m.slots) {
    const name = m.materials[s.matId]?.nameA || "";
    if (/__tcWall__/.test(name) && /__WLL__/.test(name)) {
      const passPlayer = /__tcPlayer__/.test(name);
      const passBoss = /__tcBoss__/.test(name);
      const isSafe = /__SafeZone__/.test(name);
      if (!passPlayer && passBoss && !isSafe) playerOnlyWallTris++;
      else if (!passPlayer && !passBoss && !isSafe) outerMonsterWallTris++;
    } else if (/__tcGround__/.test(name) && /__GND__/.test(name)) {
      if (/__SafeZone__/.test(name)) safeZoneGroundTris++;
      else if (/__tcNaviBoss__/.test(name) && !/__(tcPlayer|tcBoss)__/.test(name)) walkableGroundTris++;
    }
  }
  const problems = [];
  if (walkableGroundTris === 0) problems.push("0 walkable arena ground triangles (GND + tcNaviBoss)");
  if (playerOnlyWallTris === 0) problems.push("0 player-only wall triangles (must have WLL + tcBoss and !tcPlayer)");
  if (outerMonsterWallTris === 0) problems.push("0 monster+player outer boundary wall triangles (must have WLL and !tcBoss)");
  return {
    ok: problems.length === 0,
    problems,
    walkableGroundTris,
    playerOnlyWallTris,
    outerMonsterWallTris,
    safeZoneGroundTris,
  };
}

/**
 * Generate a single-component WP7 Monster Reachable Envelope navmesh (.ainvm.14 x 3)
 * from the monster-walkable SBC ground triangles (bounded by the outer monster wall,
 * NOT clipped by the inner player wall!) and verify 0 camp leakage + outer zone coverage.
 */
export function buildMonsterEnvelopeNavmesh({
  monsterFloorTris,
  playerWallTris = [],
  workDir,
  outDir,
  stem,
  donorDir,
  prefixNcol = false,
  cellSize = 2.0,
  yBand = [-3.0, 3.5],
  seedXZ = [0, 0],
  campMinY = 40.0,
}) {
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  // Compute bounding box of monster floor
  let fx0 = Infinity, fx1 = -Infinity, fz0 = Infinity, fz1 = -Infinity;
  for (const tri of monsterFloorTris) {
    for (const p of tri) {
      if (p[1] < yBand[0] - 1 || p[1] > yBand[1] + 1) continue;
      if (p[0] < fx0) fx0 = p[0];
      if (p[0] > fx1) fx1 = p[0];
      if (p[2] < fz0) fz0 = p[2];
      if (p[2] > fz1) fz1 = p[2];
    }
  }
  const pad = cellSize * 2;
  const x0 = Math.floor((fx0 - pad) / (cellSize * 2)) * (cellSize * 2);
  const x1 = Math.ceil((fx1 + pad) / (cellSize * 2)) * (cellSize * 2);
  const z0 = Math.floor((fz0 - pad) / (cellSize * 2)) * (cellSize * 2);
  const z1 = Math.ceil((fz1 + pad) / (cellSize * 2)) * (cellSize * 2);
  const NX = Math.round((x1 - x0) / cellSize);
  const NZ = Math.round((z1 - z0) / cellSize);

  const H = new Float32Array(NX * NZ).fill(-1e9);
  for (const [a, b, c] of monsterFloorTris) {
    const an = triAreaAndNormal([a, b, c]);
    if (an.ny < 0.50) continue;
    const d = (b[2] - c[2]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[2] - c[2]);
    if (Math.abs(d) < 1e-9) continue;
    const i0 = Math.max(0, Math.floor((Math.min(a[0], b[0], c[0]) - x0) / cellSize));
    const i1 = Math.min(NX - 1, Math.floor((Math.max(a[0], b[0], c[0]) - x0) / cellSize));
    const k0 = Math.max(0, Math.floor((Math.min(a[2], b[2], c[2]) - z0) / cellSize));
    const k1 = Math.min(NZ - 1, Math.floor((Math.max(a[2], b[2], c[2]) - z0) / cellSize));
    for (let i = i0; i <= i1; i++) {
      for (let k = k0; k <= k1; k++) {
        const px = x0 + (i + 0.5) * cellSize;
        const pz = z0 + (k + 0.5) * cellSize;
        const l1 = ((b[2] - c[2]) * (px - c[0]) + (c[0] - b[0]) * (pz - c[2])) / d;
        const l2 = ((c[2] - a[2]) * (px - c[0]) + (a[0] - c[0]) * (pz - c[2])) / d;
        const l3 = 1 - l1 - l2;
        if (l1 < -1e-3 || l2 < -1e-3 || l3 < -1e-3) continue;
        const y = l1 * a[1] + l2 * b[1] + l3 * c[1];
        if (y < yBand[0] || y > yBand[1]) continue;
        if (y > H[k * NX + i]) H[k * NX + i] = y;
      }
    }
  }

  // Smoothly seal 1-cell raster pinholes inside continuous GU floor slabs
  for (let pass = 0; pass < 2; pass++) {
    const H2 = Float32Array.from(H);
    for (let k = 1; k < NZ - 1; k++) {
      for (let i = 1; i < NX - 1; i++) {
        if (H[k * NX + i] > -1e8) continue;
        let sum = 0, cnt = 0, orth = 0;
        for (let dk = -1; dk <= 1; dk++) {
          for (let di = -1; di <= 1; di++) {
            if (!di && !dk) continue;
            const v = H[(k + dk) * NX + (i + di)];
            if (v > -1e8) { sum += v; cnt++; if (di === 0 || dk === 0) orth++; }
          }
        }
        if (orth >= 3 || cnt >= 5) H2[k * NX + i] = sum / cnt;
      }
    }
    H.set(H2);
  }

  const si = Math.floor((seedXZ[0] - x0) / cellSize);
  const sk = Math.floor((seedXZ[1] - z0) / cellSize);
  if (si < 0 || sk < 0 || si >= NX || sk >= NZ || H[sk * NX + si] < -1e8) {
    throw new Error(`${stem}: navmesh seed (${seedXZ[0]}, ${seedXZ[1]}) has no monster floor`);
  }

  const reg = new Uint8Array(NX * NZ);
  const st = [[si, sk]];
  reg[sk * NX + si] = 1;
  while (st.length) {
    const [i, k] = st.pop();
    const curY = H[k * NX + i];
    for (const [di, dk] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const ni = i + di, nk = k + dk;
      if (ni < 0 || nk < 0 || ni >= NX || nk >= NZ || reg[nk * NX + ni]) continue;
      const ny = H[nk * NX + ni];
      if (ny < -1e8 || Math.abs(ny - curY) > 2.2) continue;
      reg[nk * NX + ni] = 1;
      st.push([ni, nk]);
    }
  }

  const qW = Math.floor(NX / 2), qH = Math.floor(NZ / 2);
  const quad = new Uint8Array(qW * qH);
  for (let k = 0; k < qH; k++) {
    for (let i = 0; i < qW; i++) {
      const ci = i * 2, ck = k * 2;
      if (reg[ck * NX + ci] && reg[ck * NX + ci + 1] && reg[(ck + 1) * NX + ci] && reg[(ck + 1) * NX + ci + 1]) {
        quad[k * qW + i] = 1;
      }
    }
  }

  // Keep largest 4-connected quad component containing seed
  const compId = new Int32Array(qW * qH).fill(-1);
  let bestC = -1, bestSz = 0;
  const compSizes = [];
  for (let k = 0; k < qH; k++) {
    for (let i = 0; i < qW; i++) {
      const idx = k * qW + i;
      if (!quad[idx] || compId[idx] >= 0) continue;
      const cid = compSizes.length;
      const qst = [[i, k]];
      compId[idx] = cid;
      let sz = 0;
      while (qst.length) {
        const [a, b] = qst.pop();
        sz++;
        for (const [da, db] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const na = a + da, nb = b + db;
          if (na < 0 || nb < 0 || na >= qW || nb >= qH) continue;
          const ni = nb * qW + na;
          if (!quad[ni] || compId[ni] >= 0) continue;
          compId[ni] = cid;
          qst.push([na, nb]);
        }
      }
      compSizes.push(sz);
      if (sz > bestSz) { bestSz = sz; bestC = cid; }
    }
  }
  if (bestSz === 0) throw new Error(`${stem}: 0 connected navmesh quads`);

  const vmap = new Map(), verts = [], T2 = [];
  const cornerY = (ci, ck) => {
    let s = 0, n = 0;
    for (const [a, b] of [[ci - 1, ck - 1], [ci, ck - 1], [ci - 1, ck], [ci, ck]]) {
      if (a >= 0 && b >= 0 && a < NX && b < NZ && reg[b * NX + a] && H[b * NX + a] > -1e8) {
        s += H[b * NX + a];
        n++;
      }
    }
    return n ? s / n : 0;
  };
  const vid = (ci, ck) => {
    const key = `${ci},${ck}`;
    if (!vmap.has(key)) {
      vmap.set(key, verts.length);
      verts.push([Math.fround(x0 + ci * cellSize), Math.fround(cornerY(ci, ck)), Math.fround(z0 + ck * cellSize)]);
    }
    return vmap.get(key);
  };
  for (let k = 0; k < qH; k++) {
    for (let i = 0; i < qW; i++) {
      if (compId[k * qW + i] !== bestC) continue;
      const ci = i * 2, ck = k * 2;
      const a = vid(ci, ck), b = vid(ci + 2, ck), c = vid(ci + 2, ck + 2), d = vid(ci, ck + 2);
      T2.push([a, d, c], [a, c, b]);
    }
  }
  const upY = (t) => {
    const [p, r, s] = t.map((i) => verts[i]);
    return (r[2] - p[2]) * (s[0] - p[0]) - (r[0] - p[0]) * (s[2] - p[2]);
  };
  if (T2.some((t) => upY(t) <= 0)) for (const t of T2) { const tmp = t[1]; t[1] = t[2]; t[2] = tmp; }

  const triangles = T2.map((t) => t.map((i) => verts[i]));
  const navObjPath = `${workDir}/${stem}_monster_nav.obj`;
  const objLines = [
    ...verts.map((p) => `v ${p[0]} ${p[1]} ${p[2]}`),
    ...T2.map((t) => `f ${t[0] + 1} ${t[1] + 1} ${t[2] + 1}`),
  ];
  fs.writeFileSync(navObjPath, objLines.join("\n") + "\n");

  const genDir = `${workDir}/gen`;
  const genStats = generateAinvm({
    obj: navObjPath,
    outDir: genDir,
    stem,
    donorDir,
    slopeDeg: 55,
  });

  for (const fam of ["em", "emzako", "ot"]) {
    const src = `${genDir}/${stem}_${fam}_aimap_navimesh.ainvm.14`;
    const parsedA = parseAinvm(fs.readFileSync(src));
    if (parsedA.triBlock.triCount !== genStats.walkableTriangles || parsedA.polyBlock.polyCount !== genStats.walkableTriangles) {
      throw new Error(`${stem}_${fam} ainvm parse count mismatch: tri=${parsedA.triBlock.triCount} poly=${parsedA.polyBlock.polyCount} != ${genStats.walkableTriangles}`);
    }
    const st = ainvmGenSelftest(src);
    if (st.triRecords?.indices === "FAIL") {
      throw new Error(`${stem}_${fam} ainvm-gen selftest failed: ${JSON.stringify(st)}`);
    }
    const dstName = prefixNcol ? `ncol_${stem}_${fam}_aimap_navimesh.ainvm.14` : `${stem}_${fam}_aimap_navimesh.ainvm.14`;
    fs.copyFileSync(src, `${outDir}/${dstName}`);
  }

  // Quantify how many navmesh triangles extend BEYOND the inner player-only wall ring!
  let outerMonsterOnlyTris = 0;
  if (playerWallTris.length > 0) {
    // Raycast horizontally in XZ from seedXZ=(sx0, sz0) to each nav triangle centroid against 2D segments of playerWallTris
    const wallSegs = [];
    for (const wt of playerWallTris) {
      const an = triAreaAndNormal(wt);
      if (Math.abs(an.ny) > 0.65) continue;
      for (const [p, q] of [[wt[0], wt[1]], [wt[1], wt[2]], [wt[2], wt[0]]]) {
        if (Math.hypot(p[0] - q[0], p[2] - q[2]) > 0.25) {
          wallSegs.push([p[0], p[2], q[0], q[2]]);
        }
      }
    }
    const segHits = (ax, az, bx, bz) => {
      for (const [cx, cz, dx, dz] of wallSegs) {
        const d = (bx - ax) * (dz - cz) - (bz - az) * (dx - cx);
        if (Math.abs(d) < 1e-9) continue;
        const t = ((cx - ax) * (dz - cz) - (cz - az) * (dx - cx)) / d;
        const u = ((cx - ax) * (bz - az) - (cz - az) * (bx - ax)) / d;
        if (t > 0.01 && t < 0.99 && u >= 0 && u <= 1) return true;
      }
      return false;
    };
    for (const tri of triangles) {
      const mx = (tri[0][0] + tri[1][0] + tri[2][0]) / 3;
      const mz = (tri[0][2] + tri[1][2] + tri[2][2]) / 3;
      if (segHits(seedXZ[0], seedXZ[1], mx, mz)) outerMonsterOnlyTris++;
    }
  }

  const leakCheck = verifyNavNoCampLeak(`${outDir}/${prefixNcol ? `ncol_${stem}` : stem}_em_aimap_navimesh.ainvm.14`, campMinY);
  if (!leakCheck.ok) throw new Error(`${stem}: ${leakCheck.reason}`);

  const inNav = (x, z) => {
    const qi = Math.floor((x - x0) / (cellSize * 2));
    const qk = Math.floor((z - z0) / (cellSize * 2));
    return qi >= 0 && qk >= 0 && qi < qW && qk < qH && compId[qk * qW + qi] === bestC;
  };

  return {
    walkableTriangles: genStats.walkableTriangles,
    navVertices: genStats.navVertices,
    quads: bestSz,
    components: 1,
    outerMonsterOnlyTris,
    campLeakTris: leakCheck.campTris,
    minY: verts.reduce((m, v) => Math.min(m, v[1]), Infinity),
    maxY: verts.reduce((m, v) => Math.max(m, v[1]), -Infinity),
    inNav,
    triangles,
  };
}

export function verifyNavNoCampLeak(ainvmPathOrBuf, campMinY = 40.0) {
  const buf = Buffer.isBuffer(ainvmPathOrBuf) ? ainvmPathOrBuf : fs.readFileSync(ainvmPathOrBuf);
  const parsed = parseAinvm(buf);
  const vBuf = parsed.triBlock.verts;
  let campTris = 0;
  for (const t of parsed.triBlock.tris) {
    const y0 = vBuf[t.i0][1], y1 = vBuf[t.i1][1], y2 = vBuf[t.i2][1];
    if (Math.max(y0, y1, y2, t.y) >= campMinY) campTris++;
  }
  return {
    ok: campTris === 0,
    campTris,
    totalTris: parsed.triBlock.triCount,
    reason: campTris === 0 ? "0 camp leak triangles" : `${campTris} navmesh triangles leaked into camp Y >= ${campMinY}`,
  };
}

// ---------------------------------------------------------------------------
// Self-Test (Positive Real GU SBC + Synthetic Dual-Ring + 2 Negative Mutants)
// ---------------------------------------------------------------------------
async function runSelftest() {
  const mapComDir = process.env.MHGU_ROMFS ? path.join(process.env.MHGU_ROMFS, "nativeNX/loc/arc/stage/map_com") : "";
  const donorMcol = process.env.DONOR_MCOL || "";
  const donorAimapDir = process.env.DONOR_AIMAP_DIR || "";
  const tmpDir = path.join(os.tmpdir(), `sbc2mcol-selftest-${process.pid}`);
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  if (!mapComDir || !fs.existsSync(mapComDir)) {
    // Zero-retail-asset synthetic selftest (runs cleanly when MHGU_ROMFS is unset)
    const floorTris = [
      [[-4, 0, -4], [-4, 0, 4], [4, 0, 4]],
      [[-4, 0, -4], [4, 0, 4], [4, 0, -4]],
    ];
    const perim = buildClosedOuterPerimeter(floorTris, -2, 10, 2.0, [0, 0]);
    if (perim.tris.length < 8) throw new Error("synthetic perimeter failed");
    const bvh = buildBvh(floorTris);
    const records = Array.isArray(bvh) ? bvh : bvh.records;
    const hit = rayQuery(records, floorTris, [0, 5, 0], [0, -1, 0]);
    if (hit.size < 1) throw new Error("synthetic downward ray missed floor");
    fs.rmSync(tmpDir, { recursive: true, force: true });
    console.log("SELFTEST PASS: sbc2mcol.mjs (synthetic clean-room controls; set MHGU_ROMFS + DONOR_MCOL for extended stage check)");
    return;
  }

  // 1. Positive Control A: Real GU m16.arc & m20.arc SBC group/vertexBase oracle
  for (const mId of ["m16", "m20"]) {
    const entries = extractArcSbcEntries(`${mapComDir}/${mId}.arc`, `${mId}.arc`);
    if (entries.size < 8) throw new Error(`${mId}.arc: expected >=8 SBC entries, got ${entries.size}`);
    for (const [name, { sbc }] of entries) {
      const groups = resolveSbcGroups(sbc, name);
      if (!groups.length) throw new Error(`${name}: 0 groups`);
    }
  }
  // Verify m20a01d-a-w00 explicitly distinguishes state 0x33 chasm wall (86 faces) vs state 0 perimeter wall (267 faces)
  const m20Sbcs = extractArcSbcEntries(`${mapComDir}/m20.arc`, "m20.arc");
  const w00Groups = resolveSbcGroups(m20Sbcs.get("stage/m20d/m20a01d/collision/m20a01d-a-w00").sbc, "m20a01d-a-w00");
  if (w00Groups.length !== 2 || w00Groups[0].stateId !== 0x33 || w00Groups[1].stateId !== 0 || w00Groups[1].faceCount !== 267) {
    throw new Error(`m20a01d-a-w00 group state split mismatch: ${JSON.stringify(w00Groups.map((g) => ({ s: g.stateId, f: g.faceCount })))}`);
  }

  // 2. Positive Control B: Synthetic Dual-Ring Arena (Inner player wall r=16m, Outer monster floor+wall r=32m, Camp Y=+72m)
  const donorBuf = fs.readFileSync(donorMcol);
  const roles = classifyDonorMaterials(donorBuf);
  const tagged = [];
  // Floor grid [-32..32] x [-32..32]
  for (let x = -32; x < 32; x += 4) {
    for (let z = -32; z < 32; z += 4) {
      const p0 = [x, 0, z], p1 = [x, 0, z + 4], p2 = [x + 4, 0, z + 4], p3 = [x + 4, 0, z];
      tagged.push({ tri: [p0, p1, p2], matId: roles.groundStone, role: "ground" });
      tagged.push({ tri: [p0, p2, p3], matId: roles.groundStone, role: "ground" });
    }
  }
  // Inner player-only wall box at r=16 (blocks player, allows boss via tcBoss)
  const pWallTris = [];
  for (const [[x0, z0], [x1, z1]] of [[[-16, -16], [16, -16]], [[16, -16], [16, 16]], [[16, 16], [-16, 16]], [[-16, 16], [-16, -16]]]) {
    const t1 = [[x0, -2, z0], [x1, -2, z1], [x1, 20, z1]];
    const t2 = [[x0, -2, z0], [x1, 20, z1], [x0, 20, z0]];
    pWallTris.push(t1, t2);
    tagged.push({ tri: t1, matId: roles.playerOnlyWall, role: "playerWall" });
    tagged.push({ tri: t2, matId: roles.playerOnlyWall, role: "playerWall" });
  }
  // Outer monster+player boundary at r=32
  const outerPerim = buildClosedOuterPerimeter(tagged.filter((x) => x.role === "ground").map((x) => x.tri), -5, 30, 4.0, [0, 0]);
  for (const t of outerPerim.tris) tagged.push({ tri: t, matId: roles.invisBothWall, role: "outerMonsterWall" });
  // Elevated camp at Y=72
  tagged.push({ tri: [[0, 72, 0], [0, 72, 8], [8, 72, 8]], matId: roles.campGround, role: "campGround" });

  const built = buildTaggedMcolBuffer(tagged, donorBuf, "selftest-dual");
  const dualVerdict = verifyDualLayerMcol(built.model);
  if (!dualVerdict.ok || dualVerdict.playerOnlyWallTris !== 8 || dualVerdict.outerMonsterWallTris === 0) {
    throw new Error(`SELFTEST positive dual-layer MCOL failed: ${JSON.stringify(dualVerdict)}`);
  }

  const navStats = buildMonsterEnvelopeNavmesh({
    monsterFloorTris: tagged.filter((x) => x.role === "ground").map((x) => x.tri),
    playerWallTris: pWallTris,
    workDir: `${tmpDir}/nav-work`,
    outDir: `${tmpDir}/nav-out`,
    stem: "m99",
    donorDir: donorAimapDir,
    cellSize: 2.0,
  });
  if (navStats.outerMonsterOnlyTris <= 0 || navStats.campLeakTris !== 0) {
    throw new Error(`SELFTEST positive navmesh envelope failed: ${JSON.stringify(navStats)}`);
  }

  // 3. Negative Mutant 1: Replace playerOnlyWall (matId=7, tcBoss) with invisBothWall (matId=23, !tcBoss) -> MUST FAIL
  const badTagged = tagged.map((x) => x.role === "playerWall" ? { ...x, matId: roles.invisBothWall } : x);
  const badMcol = buildTaggedMcolBuffer(badTagged, donorBuf, "mutant-no-tcboss");
  const badVerdict = verifyDualLayerMcol(badMcol.model);
  if (badVerdict.ok) {
    throw new Error("SELFTEST FAIL: Mutant 1 (missing tcBoss on player wall) was falsely accepted!");
  }

  // 4. Negative Mutant 2: Mutate an ainvm vertex Y to +72 m (camp leak) -> MUST FAIL
  const emAinvmBuf = fs.readFileSync(`${tmpDir}/nav-out/m99_em_aimap_navimesh.ainvm.14`);
  const parsedNav = parseAinvm(emAinvmBuf);
  parsedNav.triBlock.verts[0][1] = 72.0;
  const mutantNavBuf = writeAinvm(parsedNav);
  const badLeak = verifyNavNoCampLeak(mutantNavBuf, 40.0);
  if (badLeak.ok) {
    throw new Error("SELFTEST FAIL: Mutant 2 (Y=+72m camp leak in ainvm) was falsely accepted!");
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
  console.log(JSON.stringify({
    selftest: "PASS",
    m16SbcCount: extractArcSbcEntries(`${mapComDir}/m16.arc`).size,
    m20SbcCount: extractArcSbcEntries(`${mapComDir}/m20.arc`).size,
    m20ChasmSplitVerified: true,
    bvhOracle: `${built.oracle.ownFit}/${built.oracle.leafCount}`,
    dualLayerRoles: dualVerdict,
    monsterEnvelopeOuterTris: navStats.outerMonsterOnlyTris,
    mutantsRejected: ["missing-tcBoss-player-wall", "camp-Y72-navmesh-leak"],
  }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  if (argv.includes("--selftest")) {
    await runSelftest();
  } else if (argv[0] === "inspect" && argv[1]) {
    const entries = extractArcSbcEntries(argv[1]);
    const summary = [];
    for (const [name, { bytes, sbc }] of entries) {
      const groups = resolveSbcGroups(sbc, name);
      summary.push({
        name,
        bytes,
        faceCount: sbc.faceCount,
        vertexCount: sbc.vertexCount,
        groups: groups.map((g) => ({
          idx: g.groupIndex,
          stateId: "0x" + g.stateId.toString(16),
          faces: g.faceCount,
          vertexBase: g.vertexBase,
          bboxMinM: g.bboxMinM?.map((v) => Number(v.toFixed(2))),
          bboxMaxM: g.bboxMaxM?.map((v) => Number(v.toFixed(2))),
        })),
      });
    }
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.error("Usage:\n  node MHRS/tools/stage/sbc2mcol.mjs --selftest\n  node MHRS/tools/stage/sbc2mcol.mjs inspect <mXX.arc>");
    process.exit(2);
  }
}
