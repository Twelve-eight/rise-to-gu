#!/usr/bin/env node
// Clean-room bidirectional Rise <-> MHGU collision & combat-data converter toolkit.
//
// SPDX-License-Identifier: MIT
//
// Acknowledgements & License Attribution:
//   This clean-room JavaScript/ESM toolkit is independently implemented under the MIT License
//   with zero Capcom retail assets and zero external dependencies.
//   The Rise -> MHGU conversion design — including SBC\xff from-scratch edge convexity flags,
//   `grco` allocHint/work-buffer sizing, climbable wall vertical projection with top step-up bands,
//   walkable branch/rope normal elevation, MCOL v13020 BVHM attribute extraction, and Rise rcol ->
//   GU BDD/HDE/HTS/dttune mapping conventions — was informed by studying Aboliax's public-domain
//   (The Unlicense) project:
//     - Aboliax, "MHGU-Recomp-Training-Area"
//       https://github.com/Aboliax/MHGU-Recomp-Training-Area (License: The Unlicense)
//   Special thanks to Aboliax for releasing those format insights and engineering notes into the
//   public domain for the Monster Hunter modding community.
//
// Usage:
//   node mtf-gu/rise-to-gu.mjs mcol-info <file.mcol.13020> [--json]
//   node mtf-gu/rise-to-gu.mjs mcol2sbc <in.mcol.13020> --out-dir <dir> [--scale 100] [--origin x,y,z] [--cell 300] [--json]
//   node mtf-gu/rise-to-gu.mjs sbc2mcol-lite <in.sbc> <out.mcol.13020> [--scale 0.01] [--json]
//   node mtf-gu/rise-to-gu.mjs bdd-info <file.bodydata> [--json]
//   node mtf-gu/rise-to-gu.mjs hde-info <file.attackdata> [--json]
//   node mtf-gu/rise-to-gu.mjs credits

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  TYPE_SBC,
  parseSbc,
  serializeSbc,
  resolveSbcGroupSlices,
  buildSbcFromGroups,
  buildSbcFromMesh,
  computeSbcEdgeFlags,
} from './ctc-sbc.mjs';
import { readArc, inflateEntry } from './arc.mjs';
import { readHts, writeHts, TYPE_HTS } from './player-combat.mjs';

export const TYPE_BODYDATA = 0x1ac7b52d;
export const TYPE_ATTACKDATA = 0x70bb64ba;
export const TYPE_DTTUNE = 0x48e8ac29;
export { TYPE_SBC, TYPE_HTS };

export const BDD_HEADER_SIZE = 0x10;
export const BDD_RECORD_SIZE = 0x2c;
export const HDE_HEADER_SIZE = 0x10;
export const HDE_RECORD_SIZE = 0x20;
export const DTTUNE_HITZONE_ROW_SIZE = 10;

// Default 32-byte SBC surface attribute templates (zero retail asset tables; neutral generic defaults
// plus documented climb/ledge bit flags observed in MHGU 1.4.0 main 0x2E81CC / 0x2E81F4).
// Callers building stage files for a specific map may override these via options or donor SBC files.
export const DEFAULT_SBC_ATTRS = Object.freeze({
  ground: '0000000000000000000000000000000000000000000000000000000000000000',
  wall: '0000000000000000000000000000000000000000000000000000000000000000',
  // Byte 8 bit 3 (0x08040000 dword2): climbable wall contact bit (main 0x2E81CC)
  climbWall: '010000021e000001080400000000000000000000000000000000000000000000',
  // Byte 10 bit 0 (0x01000100 dword2): ledge step-up / climb-over trigger band (main 0x2E81F4)
  stepUpWall: 'f704000200000000010001000000000000000000000000000000000000000000',
});

export const CREDITS_TEXT = [
  'rise-to-gu.mjs — Clean-room Rise <-> MHGU Collision & Combat Format Mirror (MIT License)',
  '',
  'Acknowledgements:',
  '  - Aboliax (https://github.com/Aboliax/MHGU-Recomp-Training-Area, License: The Unlicense)',
  '    Public-domain research and engineering insights on:',
  '      * MHGU SBC\\xff from-scratch construction (convex/concave edge flags, grco work buffer sizing)',
  '      * Climbable wall vertical projection, top ledge step-up extrusion, and walkable branch normals',
  '      * Rise MCOL v13020 BVHM geometry/attribute extraction and Rise rcol -> GU BDD/HDE/HTS/dttune mapping',
  '  - kagenocookie / RE-Engine-Lib (MIT License) for open RE Engine container format documentation.',
  '  - praydog / REFramework (MIT License) for the RE Engine Lua scripting runtime ecosystem.',
  '  - MHGURecomp community for documenting MHGU 1.4.0 runtime structures and Forge plugin ABI.',
].join('\n');

const MCOL_MAGIC = 'MCOL';
const BVHM_MAGIC = 'BVHM';
const BVHM_OFFSET = 0x20;

function asBuffer(input) {
  return Buffer.isBuffer(input) ? input : Buffer.from(input);
}

function readUtf16LeZ(buf, offset) {
  let end = offset;
  while (end + 1 < buf.length && (buf[end] !== 0 || buf[end + 1] !== 0)) {
    end += 2;
  }
  return buf.toString('utf16le', offset, end);
}

function writeUtf16LeZ(str) {
  return Buffer.concat([Buffer.from(str, 'utf16le'), Buffer.from([0, 0])]);
}

function toSafeUInt(big, label) {
  if (big < 0n || big > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`${label}: u64 ${big} out of safe JS range`);
  }
  return Number(big);
}

// ---------------------------------------------------------------------------
// 1. Rise MCOL v13020 (BVHM) reader & lightweight writer
// ---------------------------------------------------------------------------

/**
 * Parse a Rise `.mcol.13020` (`MCOL` + `BVHM` @ +0x20) collision container into
 * vertices (`[x,y,z][]`), triangles (`[v0,v1,v2][]`), per-triangle attribute indices,
 * and UTF-16LE attribute names.
 */
export function parseRiseMcol(input, label = '<mcol>') {
  const buf = asBuffer(input);
  if (buf.length < BVHM_OFFSET + 0x50) {
    throw new Error(`${label}: buffer too small (${buf.length} B) for MCOL+BVHM header`);
  }
  const magic = buf.toString('latin1', 0, 4);
  if (magic !== MCOL_MAGIC) {
    throw new Error(`${label}: bad MCOL magic ${JSON.stringify(magic)} (expected "MCOL")`);
  }
  const bvhmMagic = buf.toString('latin1', BVHM_OFFSET, BVHM_OFFSET + 4);
  if (bvhmMagic !== BVHM_MAGIC) {
    throw new Error(`${label}: bad BVHM magic ${JSON.stringify(bvhmMagic)} at 0x20`);
  }

  const triCount = buf.readUInt32LE(BVHM_OFFSET + 0x08);
  const vertRelOff = toSafeUInt(buf.readBigUInt64LE(BVHM_OFFSET + 0x30), `${label}.vertOff`);
  const triRelOff = toSafeUInt(buf.readBigUInt64LE(BVHM_OFFSET + 0x38), `${label}.triOff`);
  const attrRelOff = toSafeUInt(buf.readBigUInt64LE(BVHM_OFFSET + 0x48), `${label}.attrOff`);

  const vertAbs = BVHM_OFFSET + vertRelOff;
  const triAbs = BVHM_OFFSET + triRelOff;
  const attrAbs = BVHM_OFFSET + attrRelOff;

  if (triAbs < vertAbs || (triAbs - vertAbs) % 16 !== 0) {
    throw new Error(`${label}: invalid vertex/triangle table layout (vertAbs=${vertAbs}, triAbs=${triAbs})`);
  }
  const vertCount = (triAbs - vertAbs) / 16;
  const triBytes = triCount * 64;
  if (vertAbs > buf.length || triAbs + triBytes > buf.length) {
    throw new Error(`${label}: geometry tables out of bounds (file=${buf.length} B, triEnd=${triAbs + triBytes} B)`);
  }

  const vertices = new Array(vertCount);
  for (let i = 0; i < vertCount; i++) {
    const o = vertAbs + i * 16;
    vertices[i] = [buf.readFloatLE(o), buf.readFloatLE(o + 4), buf.readFloatLE(o + 8)];
  }

  const triangles = new Array(triCount);
  const attrIndices = new Array(triCount);
  let maxAttrIdx = -1;
  for (let i = 0; i < triCount; i++) {
    const o = triAbs + i * 64;
    const attrIdx = buf.readInt32LE(o + 4); // int32[1]
    const v0 = buf.readInt32LE(o + 40); // int32[10]
    const v1 = buf.readInt32LE(o + 44); // int32[11]
    const v2 = buf.readInt32LE(o + 48); // int32[12]
    if (v0 < 0 || v1 < 0 || v2 < 0 || v0 >= vertCount || v1 >= vertCount || v2 >= vertCount) {
      throw new Error(`${label}: triangle[${i}] vertex index [${v0},${v1},${v2}] out of range (${vertCount})`);
    }
    if (attrIdx < 0) {
      throw new Error(`${label}: triangle[${i}] negative attrIdx ${attrIdx}`);
    }
    if (attrIdx > maxAttrIdx) maxAttrIdx = attrIdx;
    triangles[i] = [v0, v1, v2];
    attrIndices[i] = attrIdx;
  }

  const attrCount = maxAttrIdx + 1;
  if (attrCount > 0 && attrAbs + attrCount * 16 > buf.length) {
    throw new Error(`${label}: attribute pointer table out of bounds (${attrCount} * 16 B at ${attrAbs})`);
  }
  const attrNames = new Array(attrCount);
  for (let i = 0; i < attrCount; i++) {
    const strRel = toSafeUInt(buf.readBigUInt64LE(attrAbs + i * 16), `${label}.attrNames[${i}]`);
    const strAbs = BVHM_OFFSET + strRel;
    if (strAbs >= buf.length) {
      throw new Error(`${label}: attribute string[${i}] offset ${strAbs} out of bounds (${buf.length})`);
    }
    attrNames[i] = readUtf16LeZ(buf, strAbs);
  }

  return {
    magic,
    bvhmMagic,
    fileSize: buf.length,
    vertCount,
    triCount,
    attrCount,
    vertices,
    triangles,
    attrIndices,
    attrNames,
  };
}

/**
 * Build a minimal, parser-valid Rise `MCOL` + `BVHM` container from vertices, triangles,
 * per-triangle attribute indices, and attribute names. Useful for lightweight `SBC -> MCOL`
 * mirroring and deterministic offline roundtrip testing.
 */
export function buildSyntheticRiseMcol({ vertices, triangles, attrIndices, attrNames }) {
  if (!Array.isArray(vertices) || !Array.isArray(triangles) || triangles.length === 0) {
    throw new Error('buildSyntheticRiseMcol: non-empty vertices and triangles are required');
  }
  const names = (attrNames && attrNames.length > 0) ? attrNames : ['tcGround'];
  const attrs = attrIndices ?? triangles.map(() => 0);
  if (attrs.length !== triangles.length) {
    throw new Error('buildSyntheticRiseMcol: attrIndices length mismatch');
  }

  const vertRelOff = 0x60;
  const vertBytes = vertices.length * 16;
  const triRelOff = vertRelOff + vertBytes;
  const triBytes = triangles.length * 64;
  const attrRelOff = triRelOff + triBytes;
  const attrTableBytes = names.length * 16;

  const strBufs = names.map(writeUtf16LeZ);
  const strRelOffs = [];
  let curRel = attrRelOff + attrTableBytes;
  for (const sb of strBufs) {
    strRelOffs.push(curRel);
    curRel += sb.length;
  }

  const totalSize = BVHM_OFFSET + curRel;
  const out = Buffer.alloc(totalSize, 0);
  out.write(MCOL_MAGIC, 0, 'latin1');
  out.writeUInt32LE(1, 4);
  out.write(BVHM_MAGIC, BVHM_OFFSET, 'latin1');
  out.writeUInt32LE(triangles.length >>> 0, BVHM_OFFSET + 0x08);
  out.writeBigUInt64LE(BigInt(vertRelOff), BVHM_OFFSET + 0x30);
  out.writeBigUInt64LE(BigInt(triRelOff), BVHM_OFFSET + 0x38);
  out.writeBigUInt64LE(BigInt(attrRelOff), BVHM_OFFSET + 0x48);

  const vertAbs = BVHM_OFFSET + vertRelOff;
  for (let i = 0; i < vertices.length; i++) {
    const o = vertAbs + i * 16;
    out.writeFloatLE(vertices[i][0], o);
    out.writeFloatLE(vertices[i][1], o + 4);
    out.writeFloatLE(vertices[i][2], o + 8);
    out.writeFloatLE(0, o + 12);
  }

  const triAbs = BVHM_OFFSET + triRelOff;
  for (let i = 0; i < triangles.length; i++) {
    const o = triAbs + i * 64;
    out.writeInt32LE(attrs[i] | 0, o + 4);
    out.writeInt32LE(triangles[i][0] | 0, o + 40);
    out.writeInt32LE(triangles[i][1] | 0, o + 44);
    out.writeInt32LE(triangles[i][2] | 0, o + 48);
    out.writeInt32LE(-1, o + 52);
    out.writeInt32LE(-1, o + 56);
    out.writeInt32LE(-1, o + 60);
  }

  const attrAbs = BVHM_OFFSET + attrRelOff;
  for (let i = 0; i < names.length; i++) {
    out.writeBigUInt64LE(BigInt(strRelOffs[i]), attrAbs + i * 16);
    strBufs[i].copy(out, BVHM_OFFSET + strRelOffs[i]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. Rise MCOL -> MHGU SBC\xff stage collision pipeline (mirror of sbc2mcol.mjs)
// ---------------------------------------------------------------------------

/**
 * Default Rise MCOL attribute classifier (acknowledging Aboliax's Training-Area findings):
 *  - `tcGround` (excluding `tcWaterSurface`) -> ground (`role: 'ground'`), `mBranch*` tagged as walkable branch
 *  - `tcWall` (excluding `mBranch*` sloped side walls that push hunters off branches) -> wall (`role: 'wall'`),
 *    with `mIvy`/`tcTsuta`/`mRope`/`__TUT__` tagged as climbable walls.
 */
export function classifyRiseMcolAttr(name) {
  const s = String(name ?? '');
  if (s.includes('tcGround') && !s.includes('tcWaterSurface')) {
    return {
      role: 'ground',
      walkableBranch: s.startsWith('mBranch'),
      climbKind: 0,
    };
  }
  if (s.includes('tcWall') && !s.startsWith('mBranch')) {
    let climbKind = 0;
    if (s.startsWith('mIvy') || s.includes('tcTsuta')) climbKind = 1;
    else if (s.startsWith('mRope') || s.includes('__TUT__')) climbKind = 2;
    return {
      role: 'wall',
      walkableBranch: false,
      climbKind,
    };
  }
  return null;
}

function weldMesh(vertices, triangles, tags, weldEps = 0.1) {
  const keyToNew = new Map();
  const weldedVerts = [];
  const remap = new Int32Array(vertices.length);
  const invEps = weldEps > 0 ? 1.0 / weldEps : 0;

  for (let i = 0; i < vertices.length; i++) {
    const v = vertices[i];
    const k = invEps > 0
      ? `${Math.round(v[0] * invEps)},${Math.round(v[1] * invEps)},${Math.round(v[2] * invEps)}`
      : `${i}`;
    let idx = keyToNew.get(k);
    if (idx === undefined) {
      idx = weldedVerts.length;
      keyToNew.set(k, idx);
      weldedVerts.push([v[0], v[1], v[2]]);
    }
    remap[i] = idx;
  }

  const keptTris = [];
  const keptTags = [];
  for (let i = 0; i < triangles.length; i++) {
    const a = remap[triangles[i][0]];
    const b = remap[triangles[i][1]];
    const c = remap[triangles[i][2]];
    if (a === b || b === c || a === c) continue;
    keptTris.push([a, b, c]);
    keptTags.push(tags[i]);
  }

  // Compact to referenced vertices only.
  const usedRemap = new Int32Array(weldedVerts.length).fill(-1);
  const outVerts = [];
  const outTris = new Array(keptTris.length);
  for (let i = 0; i < keptTris.length; i++) {
    const t = keptTris[i];
    const nt = [0, 0, 0];
    for (let k = 0; k < 3; k++) {
      let ni = usedRemap[t[k]];
      if (ni === -1) {
        ni = outVerts.length;
        usedRemap[t[k]] = ni;
        outVerts.push(weldedVerts[t[k]]);
      }
      nt[k] = ni;
    }
    outTris[i] = nt;
  }
  return { vertices: outVerts, triangles: outTris, tags: keptTags };
}

function triNormal(verts, tri) {
  const a = verts[tri[0]];
  const b = verts[tri[1]];
  const c = verts[tri[2]];
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz) + 1e-12;
  return [nx / len, ny / len, nz / len];
}

/**
 * Project sloped climbable triangles onto the vertical plane through each triangle's highest vertex
 * (with private vertex copies so top edges remain anchored), and optionally extrude a top step-up
 * ledge band (`bandHeight` GU, default 200) so MHGU hunters trigger climb-over at the wall top.
 */
function prepareClimbWalls(vertices, triangles, climbKinds, {
  projectVertical = true,
  extrudeTopBand = true,
  bandHeight = 200.0,
} = {}) {
  const outVerts = vertices.map(v => [v[0], v[1], v[2]]);
  const outTris = triangles.map(t => [t[0], t[1], t[2]]);
  const attrIds = climbKinds.map(k => (k > 0 ? 1 : 0)); // 0=plain wall, 1=climbable, 2=top step-up band
  const levelMask = climbKinds.map(k => k > 0);

  const climbIndices = [];
  for (let i = 0; i < climbKinds.length; i++) {
    if (climbKinds[i] > 0) climbIndices.push(i);
  }
  if (climbIndices.length === 0) {
    return { vertices: outVerts, triangles: outTris, attrIds, levelMask, extrudedStepTris: 0 };
  }

  // Track edge usage among climbable triangles to identify outer top boundary edges.
  const edgeUse = new Map();
  for (const t of climbIndices) {
    const f = triangles[t];
    for (let e = 0; e < 3; e++) {
      const a = f[e];
      const b = f[(e + 1) % 3];
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      let list = edgeUse.get(key);
      if (!list) { list = []; edgeUse.set(key, list); }
      list.push([t, e]);
    }
  }

  // Project each climbable triangle onto the vertical plane through its highest vertex.
  if (projectVertical) {
    for (const t of climbIndices) {
      const f = outTris[t];
      const n = triNormal(outVerts, f);
      const nhLen = Math.hypot(n[0], n[2]);
      if (nhLen < 1e-6) continue;
      const nhx = n[0] / nhLen;
      const nhz = n[2] / nhLen;
      let topIdx = f[0];
      if (outVerts[f[1]][1] > outVerts[topIdx][1]) topIdx = f[1];
      if (outVerts[f[2]][1] > outVerts[topIdx][1]) topIdx = f[2];
      const top = outVerts[topIdx];
      const newTri = [0, 0, 0];
      for (let k = 0; k < 3; k++) {
        const p = outVerts[f[k]];
        const dot = (p[0] - top[0]) * nhx + (p[2] - top[2]) * nhz;
        const idx = outVerts.length;
        outVerts.push([p[0] - nhx * dot, p[1], p[2] - nhz * dot]);
        newTri[k] = idx;
      }
      outTris[t] = newTri;
    }
  }

  // Extrude top boundary edges upward by `bandHeight` GU as step-up trigger quads (2 tris each).
  let extrudedStepTris = 0;
  if (extrudeTopBand && bandHeight > 0) {
    for (const list of edgeUse.values()) {
      if (list.length !== 1) continue;
      const [t, e] = list[0];
      const fOrig = triangles[t];
      const fProj = outTris[t];
      const va = outVerts[fProj[e]];
      const vb = outVerts[fProj[(e + 1) % 3]];
      const vc = outVerts[fProj[(e + 2) % 3]];
      // Only extrude top-ish boundary edges (both edge endpoints higher than the third vertex).
      const edgeMinY = Math.min(va[1], vb[1]);
      if (edgeMinY <= vc[1] + 1.0) continue;
      const dx = vb[0] - va[0], dz = vb[2] - va[2];
      if (Math.hypot(dx, dz) < 1e-3) continue;

      const nOrig = triNormal(outVerts, fProj);
      const iA = outVerts.length; outVerts.push([va[0], va[1], va[2]]);
      const iB = outVerts.length; outVerts.push([vb[0], vb[1], vb[2]]);
      const iAT = outVerts.length; outVerts.push([va[0], va[1] + bandHeight, va[2]]);
      const iBT = outVerts.length; outVerts.push([vb[0], vb[1] + bandHeight, vb[2]]);

      let quad = [[iA, iB, iBT], [iA, iBT, iAT]];
      const nq = triNormal(outVerts, quad[0]);
      if (nq[0] * nOrig[0] + nq[2] * nOrig[2] < 0) {
        quad = [[iA, iBT, iB], [iA, iAT, iBT]];
      }
      for (const qt of quad) {
        outTris.push(qt);
        attrIds.push(2);
        levelMask.push(true);
        extrudedStepTris++;
      }
      void fOrig;
    }
  }

  return { vertices: outVerts, triangles: outTris, attrIds, levelMask, extrudedStepTris };
}

const GU_META_TAG_RE = /__guG(\d+)_S(\d+)_A(\d+)__/;

function parseGuMetaTag(name) {
  const m = GU_META_TAG_RE.exec(String(name ?? ''));
  if (!m) return null;
  return { groupIndex: Number(m[1]), stateId: Number(m[2]), attrIndex: Number(m[3]) };
}

function buildRoleSbcFromTagged({
  transformedVerts,
  tris,
  tags,
  isWall,
  options,
  defaultAttrHex,
  climbAttrHex,
  stepAttrHex,
}) {
  const weldEps = options.weldEps ?? 0.1;
  const cellSize = options.cellSize ?? 300.0;
  const minBranchNy = options.minBranchNy ?? 0.9;
  const mergeQuads = options.mergeQuads ?? false;
  const coplanarFlag = options.coplanarFlag ?? 1;
  const concaveThreshold = options.concaveThreshold ?? 5.0;
  const subBoxPad = options.subBoxPad ?? [1, 1, 1];
  const hasMetaTags = tags.some(t => t.meta !== null);

  if (hasMetaTags) {
    // Reconstruct exact multi-group SBC topology + per-face attrIndex + stateId from GU semantic tags.
    const byGroup = new Map();
    let maxAttr = 0;
    for (let i = 0; i < tris.length; i++) {
      const meta = tags[i].meta ?? { groupIndex: 0, stateId: 0, attrIndex: 0 };
      if (meta.attrIndex > maxAttr) maxAttr = meta.attrIndex;
      let bucket = byGroup.get(meta.groupIndex);
      if (!bucket) {
        bucket = { groupIndex: meta.groupIndex, stateId: meta.stateId, tris: [], attrIds: [] };
        byGroup.set(meta.groupIndex, bucket);
      }
      bucket.tris.push(tris[i]);
      bucket.attrIds.push(meta.attrIndex);
    }
    const sortedGroups = [...byGroup.values()].sort((a, b) => a.groupIndex - b.groupIndex);
    const sbcGroups = [];
    for (const grp of sortedGroups) {
      const welded = weldMesh(transformedVerts, grp.tris, grp.attrIds, weldEps);
      if (welded.triangles.length === 0) continue;
      sbcGroups.push({
        vertices: welded.vertices,
        faces: welded.triangles,
        attrIndices: welded.tags,
        stateId: grp.stateId,
      });
    }
    if (sbcGroups.length === 0) return null;
    const overrideAttrs = options.surfaceAttrsOverride;
    const attrCount = Math.max(maxAttr + 1, overrideAttrs?.length ?? 0);
    const surfaceAttrs = Array.from({ length: attrCount }, (_, i) => overrideAttrs?.[i] ?? defaultAttrHex);
    const built = buildSbcFromGroups({
      groups: sbcGroups,
      surfaceAttrs,
      cellSize,
      mergeQuads,
      coplanarFlag,
      concaveThreshold,
      subBoxPad,
    });
    const verified = parseSbc(built.buffer, isWall ? 'wall.sbc' : 'ground.sbc');
    return { ...built, verified, branchTriCount: 0, climbTriCount: 0, extrudedStepTris: 0, restoredMultiGroup: true };
  }

  if (!isWall) {
    const branchFlags = tags.map(t => Boolean(t.walkableBranch));
    const welded = weldMesh(transformedVerts, tris, branchFlags, weldEps);
    if (welded.triangles.length === 0) return null;
    const built = buildSbcFromMesh({
      vertices: welded.vertices,
      faces: welded.triangles,
      attrIndices: welded.triangles.map(() => 0),
      surfaceAttrs: [defaultAttrHex],
      cellSize,
      steepenMask: welded.tags,
      minNy: minBranchNy,
      mergeQuads,
      coplanarFlag,
      concaveThreshold,
      subBoxPad,
    });
    const verified = parseSbc(built.buffer, 'ground.sbc');
    return { ...built, verified, branchTriCount: welded.tags.filter(Boolean).length };
  }

  const climbKinds = tags.map(t => t.climbKind | 0);
  const welded = weldMesh(transformedVerts, tris, climbKinds, weldEps);
  if (welded.triangles.length === 0) return null;
  const prepared = prepareClimbWalls(welded.vertices, welded.triangles, welded.tags, {
    projectVertical: options.projectClimbWalls ?? true,
    extrudeTopBand: options.extrudeStepBand ?? true,
    bandHeight: options.bandHeight ?? 200.0,
  });
  const hasClimb = prepared.attrIds.some(a => a === 1);
  const hasStep = prepared.attrIds.some(a => a === 2);
  const surfaceAttrs = [defaultAttrHex];
  if (hasClimb || hasStep) surfaceAttrs.push(climbAttrHex);
  if (hasStep) surfaceAttrs.push(stepAttrHex);
  const built = buildSbcFromMesh({
    vertices: prepared.vertices,
    faces: prepared.triangles,
    attrIndices: prepared.attrIds,
    surfaceAttrs,
    cellSize,
    levelMask: prepared.levelMask,
    mergeQuads,
    coplanarFlag,
    concaveThreshold,
    subBoxPad,
  });
  const verified = parseSbc(built.buffer, 'wall.sbc');
  return {
    ...built,
    verified,
    climbTriCount: welded.tags.filter(k => k > 0).length,
    extrudedStepTris: prepared.extrudedStepTris,
  };
}

/**
 * Convert one or more parsed Rise `.mcol.13020` meshes into MHGU `SBC\xff` ground (`g00`) and
 * wall (`w00`) collision containers, with optional coordinate transform, vertex welding,
 * climb-wall vertical projection + ledge step-up extrusion, walkable branch normal steepening,
 * and lossless multi-group / `stateId` / `attrIndex` restoration when GU semantic tags are present.
 */
export function convertRiseMcolToSbc(mcolInput, options = {}) {
  const mcol = Buffer.isBuffer(mcolInput) || mcolInput instanceof Uint8Array
    ? parseRiseMcol(mcolInput)
    : mcolInput;

  const scale = options.scale ?? 100.0;
  const origin = options.origin ?? [0, 0, 0];
  const classify = options.classify ?? classifyRiseMcolAttr;
  const groundAttrHex = options.groundAttrHex ?? DEFAULT_SBC_ATTRS.ground;
  const wallAttrHex = options.wallAttrHex ?? DEFAULT_SBC_ATTRS.wall;
  const climbAttrHex = options.climbAttrHex ?? DEFAULT_SBC_ATTRS.climbWall;
  const stepAttrHex = options.stepAttrHex ?? DEFAULT_SBC_ATTRS.stepUpWall;

  const transformedVerts = mcol.vertices.map(v => [
    (v[0] - origin[0]) * scale,
    (v[1] - origin[1]) * scale,
    (v[2] - origin[2]) * scale,
  ]);

  const groundTris = [];
  const groundTags = [];
  const wallTris = [];
  const wallTags = [];
  let ignoredTris = 0;

  for (let i = 0; i < mcol.triangles.length; i++) {
    const attrName = mcol.attrNames[mcol.attrIndices[i]] ?? '';
    const info = classify(attrName, mcol.attrIndices[i]);
    if (!info) {
      ignoredTris++;
      continue;
    }
    const meta = parseGuMetaTag(attrName);
    if (info.role === 'ground') {
      groundTris.push(mcol.triangles[i]);
      groundTags.push({ walkableBranch: Boolean(info.walkableBranch), meta });
    } else if (info.role === 'wall') {
      wallTris.push(mcol.triangles[i]);
      wallTags.push({ climbKind: info.climbKind | 0, meta });
    } else {
      ignoredTris++;
    }
  }

  const ground = groundTris.length > 0
    ? buildRoleSbcFromTagged({
      transformedVerts, tris: groundTris, tags: groundTags, isWall: false, options,
      defaultAttrHex: groundAttrHex, climbAttrHex, stepAttrHex,
    })
    : null;

  const wall = wallTris.length > 0
    ? buildRoleSbcFromTagged({
      transformedVerts, tris: wallTris, tags: wallTags, isWall: true, options,
      defaultAttrHex: wallAttrHex, climbAttrHex, stepAttrHex,
    })
    : null;

  return {
    sourceTriCount: mcol.triangles.length,
    ignoredTris,
    ground,
    wall,
  };
}

/**
 * Extract plain mesh geometry (`vertices`, `triangles`, `attrIndices`, `attrNames`) from a single-
 * or multi-group MHGU `SBC\xff` buffer using `resolveSbcGroupSlices` so it can be roundtripped
 * through Rise `MCOL` with full multi-group & surface-attribute correspondence.
 */
export function extractSbcMesh(sbcInput, {
  scale = 0.01,
  defaultAttrName = 'tcGround',
  preserveMetaTags = false,
} = {}) {
  const doc = Buffer.isBuffer(sbcInput) || sbcInput instanceof Uint8Array
    ? parseSbc(sbcInput, 'input.sbc')
    : sbcInput;

  const slices = resolveSbcGroupSlices(doc, 'input.sbc');
  const vertices = doc.vertices.map(v => [v[0] * scale, v[1] * scale, v[2] * scale]);
  const triangles = [];
  const attrIndices = [];
  const nameToIdx = new Map();
  const attrNames = [];
  const internAttr = name => {
    let idx = nameToIdx.get(name);
    if (idx === undefined) {
      idx = attrNames.length;
      nameToIdx.set(name, idx);
      attrNames.push(name);
    }
    return idx;
  };

  for (const g of slices) {
    for (let fi = g.faceStart; fi < g.faceStart + g.faceCount; fi++) {
      const f = doc.faces[fi];
      const i0 = g.vertexBase + f.v0;
      const i1 = g.vertexBase + f.v1;
      const i2 = g.vertexBase + f.v2;
      // Align triangle winding with stored f.normal so roundtrip preserves face orientation.
      const p0 = doc.vertices[i0], p1 = doc.vertices[i1], p2 = doc.vertices[i2];
      const ux = p1[0] - p0[0], uy = p1[1] - p0[1], uz = p1[2] - p0[2];
      const vx = p2[0] - p0[0], vy = p2[1] - p0[1], vz = p2[2] - p0[2];
      const dot = (uy * vz - uz * vy) * f.normal[0] + (uz * vx - ux * vz) * f.normal[1] + (ux * vy - uy * vx) * f.normal[2];
      triangles.push(dot < 0 ? [i0, i2, i1] : [i0, i1, i2]);

      const attrName = preserveMetaTags
        ? `mStone__${defaultAttrName}__guG${g.groupIndex}_S${g.stateId}_A${f.pad12}__`
        : (f.pad12 === 0 ? defaultAttrName : `${defaultAttrName}_attr${f.pad12}`);
      attrIndices.push(internAttr(attrName));
    }
  }

  return {
    vertices,
    triangles,
    attrIndices,
    attrNames,
    surfaceAttrs: doc.links.slice(),
    sbcSummary: {
      groupCount: doc.groupCount,
      faceCount: doc.faceCount,
      vertexCount: doc.vertexCount,
      linkCount: doc.linkCount,
      adjCount: doc.adjCount,
    },
  };
}

/**
 * Run a full `GU (SBC) -> RS (MCOL) -> GU (SBC)` symmetry benchmark on an MHGU `SBC\xff` buffer
 * and measure field-by-field invariance (groups, faces, vertices, links, bbox error, face normals,
 * edge flags `0/1/2/4`, quad primitives, and `allocHint`).
 */
export function benchmarkGuRiseGuRoundtrip(sbcInput, {
  label = '<sbc>',
  isWall = false,
  mergeQuads = true,
  weldEps = 0.0,
  preserveLinks = true,
} = {}) {
  const origBuf = asBuffer(sbcInput);
  const orig = parseSbc(origBuf, label);
  const origSlices = resolveSbcGroupSlices(orig, label);
  const roleAttr = isWall ? 'tcWall' : 'tcGround';

  const g0Grid = orig.groupGrids[0];
  const spanX = orig.groups[0].bboxMax[0] - orig.groups[0].bboxMin[0];
  const cellSize = g0Grid && g0Grid.gridX > 0 ? Math.max(50, spanX / g0Grid.gridX) : 300.0;

  // Step 1: GU SBC -> Rise MCOL (meter-space + standard Rise attribute tags)
  const mesh = extractSbcMesh(orig, { scale: 0.01, defaultAttrName: roleAttr, preserveMetaTags: true });
  const mcolBuf = buildSyntheticRiseMcol(mesh);

  // Step 2: Rise MCOL -> GU SBC (cm-space + multi-group & quad primitive reconstruction)
  const conv = convertRiseMcolToSbc(mcolBuf, {
    scale: 100.0,
    cellSize,
    weldEps,
    mergeQuads,
    surfaceAttrsOverride: preserveLinks ? orig.links : null,
  });
  const rebuilt = isWall ? conv.wall : conv.ground;
  if (!rebuilt) throw new Error(`${label}: roundtrip produced null SBC`);
  const rt = rebuilt.verified;
  const rtSlices = resolveSbcGroupSlices(rt, `${label}:rt`);

  // Step 3: Compare geometry, normals, attrIndex, edge_flags, bbox, primitives, and allocHint
  let maxBboxErrCm = 0;
  for (let k = 0; k < 3; k++) {
    maxBboxErrCm = Math.max(
      maxBboxErrCm,
      Math.abs(orig.bboxMin[k] - rt.bboxMin[k]),
      Math.abs(orig.bboxMax[k] - rt.bboxMax[k]),
    );
  }

  let normalExact = 0;
  let attrIdxExact = 0;
  let edgeFlagExact = 0;
  let totalEdges = 0;
  let maxVertErrCm = 0;
  let comparedFaces = 0;

  const minGroups = Math.min(origSlices.length, rtSlices.length);
  for (let gi = 0; gi < minGroups; gi++) {
    const os = origSlices[gi], rs = rtSlices[gi];
    const n = Math.min(os.faceCount, rs.faceCount);
    for (let i = 0; i < n; i++) {
      const of = orig.faces[os.faceStart + i];
      const rf = rt.faces[rs.faceStart + i];
      comparedFaces++;
      if (of.pad12 === rf.pad12) attrIdxExact++;
      const ndot = of.normal[0] * rf.normal[0] + of.normal[1] * rf.normal[1] + of.normal[2] * rf.normal[2];
      if (ndot >= 0.9999) normalExact++;

      const oVs = [orig.vertices[os.vertexBase + of.v0], orig.vertices[os.vertexBase + of.v1], orig.vertices[os.vertexBase + of.v2]];
      const rVs = [rt.vertices[rs.vertexBase + rf.v0], rt.vertices[rs.vertexBase + rf.v1], rt.vertices[rs.vertexBase + rf.v2]];
      for (let k = 0; k < 3; k++) {
        let bestD = Infinity;
        for (let q = 0; q < 3; q++) {
          const d = Math.hypot(oVs[k][0] - rVs[q][0], oVs[k][1] - rVs[q][1], oVs[k][2] - rVs[q][2]);
          if (d < bestD) bestD = d;
        }
        if (bestD > maxVertErrCm) maxVertErrCm = bestD;
      }

      const oEf = [of.surfaceAttr & 0xff, (of.surfaceAttr >>> 8) & 0xff, (of.surfaceAttr >>> 16) & 0xff];
      const rEf = [rf.surfaceAttr & 0xff, (rf.surfaceAttr >>> 8) & 0xff, (rf.surfaceAttr >>> 16) & 0xff];
      for (let k = 0; k < 3; k++) {
        totalEdges++;
        if (oEf[k] === rEf[k]) edgeFlagExact++;
      }
    }
  }

  const origQuads = orig.adjacencies.filter(a => a.edges[0] >= 0).length;
  const rtQuads = rt.adjacencies.filter(a => a.edges[0] >= 0).length;
  const origStates = origSlices.map(s => s.stateId);
  const rtStates = rtSlices.map(s => s.stateId);
  const statesExact = origStates.length === rtStates.length && origStates.every((v, i) => v === rtStates[i]);
  const linksExact = orig.links.length === rt.links.length && orig.links.every((h, i) => h === rt.links[i]);

  return {
    label,
    mcolBytes: mcolBuf.length,
    origBytes: origBuf.length,
    rtBytes: rebuilt.buffer.length,
    groups: { orig: orig.groupCount, rt: rt.groupCount, exact: orig.groupCount === rt.groupCount },
    statesExact,
    faces: { orig: orig.faceCount, rt: rt.faceCount, exact: orig.faceCount === rt.faceCount },
    vertices: { orig: orig.vertexCount, rt: rt.vertexCount },
    links: { orig: orig.linkCount, rt: rt.linkCount, exact: linksExact },
    primitives: { orig: orig.adjCount, rt: rt.adjCount, origQuads, rtQuads },
    grid0: {
      orig: `${orig.groupGrids[0]?.gridX ?? 0}x${orig.groupGrids[0]?.gridZ ?? 0}`,
      rt: `${rt.groupGrids[0]?.gridX ?? 0}x${rt.groupGrids[0]?.gridZ ?? 0}`,
    },
    allocHint: { orig: orig.allocHint, rt: rt.allocHint },
    maxVertErrCm: Number(maxVertErrCm.toFixed(5)),
    maxBboxErrCm: Number(maxBboxErrCm.toFixed(3)),
    normalMatchPct: Number((100 * normalExact / Math.max(1, comparedFaces)).toFixed(2)),
    attrIdxMatchPct: Number((100 * attrIdxExact / Math.max(1, comparedFaces)).toFixed(2)),
    edgeFlagMatchPct: Number((100 * edgeFlagExact / Math.max(1, totalEdges)).toFixed(2)),
    roundtripByteExactParse: serializeSbc(rt).equals(rebuilt.buffer),
  };
}

// ---------------------------------------------------------------------------
// 3. MHGU Combat Data Mirror: BDD (bodydata), HDE (attackdata), HTS, dttune
// ---------------------------------------------------------------------------

/**
 * Parse MHGU `bodydata` (`0x1AC7B52D`) hurtbox table (16 B header + N * 44 B records + 44 B sentinel).
 */
export function parseBodydata(input, label = '<bodydata>') {
  const buf = asBuffer(input);
  if (buf.length < BDD_HEADER_SIZE) {
    throw new Error(`${label}: buffer too small (${buf.length} B) for bodydata header`);
  }
  const magic = buf.toString('latin1', 0, 4);
  const version = buf.readUInt32LE(4);
  const count = buf.readUInt32LE(8);
  const unk0c = buf.readUInt32LE(12);
  const minSize = BDD_HEADER_SIZE + count * BDD_RECORD_SIZE;
  if (buf.length < minSize) {
    throw new Error(`${label}: bodydata truncated (${buf.length} B < ${minSize} B for ${count} records)`);
  }
  const records = [];
  for (let i = 0; i < count; i++) {
    const o = BDD_HEADER_SIZE + i * BDD_RECORD_SIZE;
    records.push({
      jointA: buf.readInt16LE(o + 0x00),
      jointB: buf.readInt16LE(o + 0x02),
      shapeType: buf[o + 0x04], // 0 = sphere, 1 = capsule
      unk05: buf[o + 0x05],
      part: buf[o + 0x06],
      unk07: buf[o + 0x07],
      meatRow: buf[o + 0x08],
      unk09: buf[o + 0x09],
      flags0a: buf[o + 0x0a],
      flags0b: buf[o + 0x0b],
      unk0c: buf.readFloatLE(o + 0x0c),
      radius: buf.readFloatLE(o + 0x10),
      p0: [buf.readFloatLE(o + 0x14), buf.readFloatLE(o + 0x18), buf.readFloatLE(o + 0x1c)],
      p1: [buf.readFloatLE(o + 0x20), buf.readFloatLE(o + 0x24), buf.readFloatLE(o + 0x28)],
    });
  }
  const hasSentinel = buf.length >= minSize + BDD_RECORD_SIZE;
  const trailingHex = buf.length > minSize + (hasSentinel ? BDD_RECORD_SIZE : 0)
    ? buf.subarray(minSize + (hasSentinel ? BDD_RECORD_SIZE : 0)).toString('hex')
    : '';
  return { magic, version, count, unk0c, records, hasSentinel, trailingHex };
}

/**
 * Serialize a structured MHGU `bodydata` (`0x1AC7B52D`) document back into binary form.
 */
export function writeBodydata(doc) {
  const records = doc.records ?? [];
  const hasSentinel = doc.hasSentinel ?? true;
  const tail = doc.trailingHex ? Buffer.from(doc.trailingHex, 'hex') : Buffer.alloc(0);
  const total = BDD_HEADER_SIZE + (records.length + (hasSentinel ? 1 : 0)) * BDD_RECORD_SIZE + tail.length;
  const out = Buffer.alloc(total, 0);
  out.write(doc.magic ?? 'BDD\0', 0, 'latin1');
  out.writeUInt32LE((doc.version ?? 0) >>> 0, 4);
  out.writeUInt32LE(records.length >>> 0, 8);
  out.writeUInt32LE((doc.unk0c ?? 0) >>> 0, 12);

  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const o = BDD_HEADER_SIZE + i * BDD_RECORD_SIZE;
    out.writeInt16LE(r.jointA ?? 0, o + 0x00);
    out.writeInt16LE(r.jointB ?? -1, o + 0x02);
    out[o + 0x04] = (r.shapeType ?? 0) & 0xff;
    out[o + 0x05] = (r.unk05 ?? 0) & 0xff;
    out[o + 0x06] = (r.part ?? 0) & 0xff;
    out[o + 0x07] = (r.unk07 ?? 0) & 0xff;
    out[o + 0x08] = (r.meatRow ?? 0) & 0xff;
    out[o + 0x09] = (r.unk09 ?? 0) & 0xff;
    out[o + 0x0a] = (r.flags0a ?? 4) & 0xff;
    out[o + 0x0b] = (r.flags0b ?? 2) & 0xff;
    out.writeFloatLE(r.unk0c ?? 0, o + 0x0c);
    out.writeFloatLE(r.radius ?? 0, o + 0x10);
    const p0 = r.p0 ?? [0, 0, 0];
    const p1 = r.p1 ?? p0;
    out.writeFloatLE(p0[0], o + 0x14);
    out.writeFloatLE(p0[1], o + 0x18);
    out.writeFloatLE(p0[2], o + 0x1c);
    out.writeFloatLE(p1[0], o + 0x20);
    out.writeFloatLE(p1[1], o + 0x24);
    out.writeFloatLE(p1[2], o + 0x28);
  }
  if (hasSentinel) {
    const so = BDD_HEADER_SIZE + records.length * BDD_RECORD_SIZE;
    out.writeInt16LE(-1, so);
    out.writeInt16LE(-1, so + 2);
  }
  if (tail.length > 0) tail.copy(out, total - tail.length);
  return out;
}

/**
 * Convert Rise `EmHitDamageShapeData` hurtbox descriptors (world-space meters) into MHGU
 * `bodydata` records (`SCALE = 100.0`, optional `yOffset`).
 */
export function convertRiseHurtShapesToBodydata(shapes, {
  scale = 100.0,
  yOffset = 0.0,
  partMap = {},
  defaultPart = 1,
} = {}) {
  return shapes.map(s => {
    const isCapsule = s.type === 'capsule' || s.shapeType === 1;
    const p0 = [s.p0[0] * scale, s.p0[1] * scale + yOffset, s.p0[2] * scale];
    const srcP1 = isCapsule ? (s.p1 ?? s.p0) : s.p0;
    const p1 = [srcP1[0] * scale, srcP1[1] * scale + yOffset, srcP1[2] * scale];
    const meat = s.meatRow ?? s.meat ?? 0;
    return {
      jointA: s.jointA ?? 0,
      jointB: s.jointB ?? -1,
      shapeType: isCapsule ? 1 : 0,
      unk05: 0,
      part: Object.prototype.hasOwnProperty.call(partMap, meat) ? partMap[meat] : (s.part ?? defaultPart),
      unk07: 0,
      meatRow: meat,
      unk09: 0,
      flags0a: s.flags0a ?? 4,
      flags0b: s.flags0b ?? 2,
      unk0c: 0,
      radius: s.radius * scale,
      p0,
      p1,
    };
  });
}

/**
 * Parse MHGU `HDE` enemy `attackdata` (`0x70BB64BA`, 16 B header + N * 32 B records).
 */
export function parseAttackdata(input, label = '<attackdata>') {
  const buf = asBuffer(input);
  if (buf.length < HDE_HEADER_SIZE) {
    throw new Error(`${label}: buffer too small (${buf.length} B) for HDE header`);
  }
  const magic = buf.toString('latin1', 0, 4);
  const version = buf.readUInt32LE(4);
  const count = buf.readUInt16LE(8);
  const flags0a = buf.readUInt16LE(10);
  const unk0c = buf.readUInt32LE(12);
  const expected = HDE_HEADER_SIZE + count * HDE_RECORD_SIZE;
  if (buf.length < expected) {
    throw new Error(`${label}: HDE truncated (${buf.length} B < ${expected} B for ${count} records)`);
  }
  const records = [];
  for (let i = 0; i < count; i++) {
    const o = HDE_HEADER_SIZE + i * HDE_RECORD_SIZE;
    records.push({
      index: i,
      frameStart: buf.readUInt16LE(o + 0x00),
      frameEnd: buf.readUInt16LE(o + 0x02),
      damage: buf.readUInt16LE(o + 0x04),
      reaction: buf.readUInt16LE(o + 0x06),
      elementBits: buf[o + 0x0c],
      htsGroup: buf[o + 0x19],
      rawHex: buf.subarray(o, o + HDE_RECORD_SIZE).toString('hex'),
    });
  }
  const trailingHex = buf.length > expected ? buf.subarray(expected).toString('hex') : '';
  return { magic, version, count, flags0a, unk0c, records, trailingHex };
}

/**
 * Serialize MHGU `HDE` enemy `attackdata` back into binary form, applying structured fields
 * (`frameStart`, `frameEnd`, `damage`, `reaction`, `elementBits`, `htsGroup`) over `rawHex`.
 */
export function writeAttackdata(doc) {
  const records = doc.records ?? [];
  const tail = doc.trailingHex ? Buffer.from(doc.trailingHex, 'hex') : Buffer.alloc(0);
  const out = Buffer.alloc(HDE_HEADER_SIZE + records.length * HDE_RECORD_SIZE + tail.length, 0);
  out.write(doc.magic ?? 'HDE\0', 0, 'latin1');
  out.writeUInt32LE((doc.version ?? 0) >>> 0, 4);
  out.writeUInt16LE(records.length & 0xffff, 8);
  out.writeUInt16LE((doc.flags0a ?? 0) & 0xffff, 10);
  out.writeUInt32LE((doc.unk0c ?? 0) >>> 0, 12);

  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const o = HDE_HEADER_SIZE + i * HDE_RECORD_SIZE;
    if (r.rawHex) Buffer.from(r.rawHex, 'hex').copy(out, o, 0, HDE_RECORD_SIZE);
    if (r.frameStart !== undefined) out.writeUInt16LE(r.frameStart & 0xffff, o + 0x00);
    if (r.frameEnd !== undefined) out.writeUInt16LE(r.frameEnd & 0xffff, o + 0x02);
    if (r.damage !== undefined) out.writeUInt16LE(r.damage & 0xffff, o + 0x04);
    if (r.reaction !== undefined) out.writeUInt16LE(r.reaction & 0xffff, o + 0x06);
    if (r.elementBits !== undefined) out[o + 0x0c] = r.elementBits & 0xff;
    if (r.htsGroup !== undefined) out[o + 0x19] = r.htsGroup & 0xff;
  }
  if (tail.length > 0) tail.copy(out, HDE_HEADER_SIZE + records.length * HDE_RECORD_SIZE);
  return out;
}

/**
 * Patch a single group inside an MHGU `HTS\0` (`0x5653C1B0`) hitsize buffer using `player-combat.mjs`.
 */
export function patchHtsGroup(htsBuf, groupIndex, items) {
  const doc = readHts(htsBuf, 'input.hts');
  if (!Number.isInteger(groupIndex) || groupIndex < 0 || groupIndex >= doc.groups.length) {
    throw new RangeError(`patchHtsGroup: groupIndex ${groupIndex} out of range (0..${doc.groups.length - 1})`);
  }
  doc.groups[groupIndex].items = items.map(it => ({
    boneA: it.boneA ?? 0,
    boneB: it.boneB ?? 0xffff,
    shapeType: it.shapeType ?? 0,
    subFlags: it.subFlags ?? 0,
    condFlags: it.condFlags ?? 0,
    radius: it.radius ?? 50.0,
    p0: it.p0 ?? [0, 0, 0],
    pad0: it.pad0 ?? 0,
    p1: it.p1 ?? [0, 0, 0],
    pad1: it.pad1 ?? 0,
  }));
  return writeHts(doc);
}

/**
 * Encode MHGU `dttune` 10-byte hitzone rows:
 * `[cut, impact, shot, fire, water, thunder, ice, dragon, stun, exhaust]`.
 */
export function encodeDttuneHitzoneRows(rows) {
  const out = Buffer.alloc(rows.length * DTTUNE_HITZONE_ROW_SIZE);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const vals = Array.isArray(r)
      ? r
      : [r.cut, r.impact, r.shot, r.fire, r.water, r.thunder, r.ice, r.dragon, r.stun, r.exhaust ?? 100];
    if (vals.length !== DTTUNE_HITZONE_ROW_SIZE) {
      throw new Error(`encodeDttuneHitzoneRows: row[${i}] must have 10 entries, got ${vals.length}`);
    }
    for (let k = 0; k < DTTUNE_HITZONE_ROW_SIZE; k++) {
      const v = vals[k];
      if (!Number.isInteger(v) || v < 0 || v > 255) {
        throw new RangeError(`encodeDttuneHitzoneRows: row[${i}][${k}] = ${v} out of u8 range`);
      }
      out[i * DTTUNE_HITZONE_ROW_SIZE + k] = v;
    }
  }
  return out;
}

export { computeSbcEdgeFlags, buildSbcFromGroups, buildSbcFromMesh, resolveSbcGroupSlices, parseSbc, serializeSbc };

// ---------------------------------------------------------------------------
// 4. CLI entry point
// ---------------------------------------------------------------------------

function usage() {
  return [
    'Usage:',
    '  node mtf-gu/rise-to-gu.mjs mcol-info <file.mcol.13020> [--json]',
    '  node mtf-gu/rise-to-gu.mjs mcol2sbc <in.mcol.13020> --out-dir <dir> [--scale 100] [--origin x,y,z] [--cell 300] [--merge-quads] [--json]',
    '  node mtf-gu/rise-to-gu.mjs sbc2mcol-lite <in.sbc> <out.mcol.13020> [--scale 0.01] [--preserve-tags] [--json]',
    '  node mtf-gu/rise-to-gu.mjs roundtrip-bench <file.sbc|map.arc> [--no-quads] [--json]',
    '  node mtf-gu/rise-to-gu.mjs bdd-info <file.bodydata> [--json]',
    '  node mtf-gu/rise-to-gu.mjs hde-info <file.attackdata> [--json]',
    '  node mtf-gu/rise-to-gu.mjs credits',
    '',
    'Acknowledgements: Informed by Aboliax\'s public-domain (The Unlicense) MHGU-Recomp-Training-Area.',
  ].join('\n');
}

function getOpt(args, flag, fallback = null) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return fallback;
  return args[idx + 1];
}

function main(argv) {
  const cmd = argv[0];
  const asJson = argv.includes('--json');
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(usage());
    return 0;
  }
  if (cmd === 'credits') {
    console.log(CREDITS_TEXT);
    return 0;
  }
  if (cmd === 'mcol-info') {
    const file = argv[1];
    if (!file) throw new Error('mcol-info requires <file.mcol.13020>');
    const doc = parseRiseMcol(fs.readFileSync(file), file);
    const counts = new Map();
    for (const a of doc.attrIndices) {
      const name = doc.attrNames[a] ?? `#${a}`;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const summary = {
      file,
      fileSize: doc.fileSize,
      vertCount: doc.vertCount,
      triCount: doc.triCount,
      attrCount: doc.attrCount,
      attributes: [...counts.entries()].map(([name, tris]) => ({ name, tris, classified: classifyRiseMcolAttr(name) })),
    };
    console.log(asJson ? JSON.stringify(summary, null, 2) : `MCOL ${file}: ${doc.vertCount} verts, ${doc.triCount} tris, ${doc.attrCount} attrs`);
    return 0;
  }
  if (cmd === 'mcol2sbc') {
    const file = argv[1];
    const outDir = getOpt(argv, '--out-dir');
    if (!file || !outDir) throw new Error('mcol2sbc requires <in.mcol.13020> --out-dir <dir>');
    const scale = Number(getOpt(argv, '--scale', '100'));
    const cellSize = Number(getOpt(argv, '--cell', '300'));
    const originStr = getOpt(argv, '--origin', '0,0,0');
    const origin = originStr.split(',').map(Number);
    const mergeQuads = argv.includes('--merge-quads');
    if (origin.length !== 3 || origin.some(Number.isNaN)) throw new Error(`Invalid --origin: ${originStr}`);
    const res = convertRiseMcolToSbc(fs.readFileSync(file), { scale, origin, cellSize, mergeQuads });
    fs.mkdirSync(outDir, { recursive: true });
    const stem = path.basename(file).replace(/\.mcol\.\d+$/i, '');
    const written = {};
    if (res.ground) {
      const p = path.join(outDir, `${stem}-g00.sbc`);
      fs.writeFileSync(p, res.ground.buffer);
      written.ground = { path: p, bytes: res.ground.buffer.length, groups: res.ground.verified.groupCount, faces: res.ground.verified.faceCount, verts: res.ground.verified.vertexCount, quadsMerged: res.ground.stats.quadsMerged, grid: `${res.ground.stats.nx}x${res.ground.stats.nz}` };
    }
    if (res.wall) {
      const p = path.join(outDir, `${stem}-w00.sbc`);
      fs.writeFileSync(p, res.wall.buffer);
      written.wall = { path: p, bytes: res.wall.buffer.length, groups: res.wall.verified.groupCount, faces: res.wall.verified.faceCount, verts: res.wall.verified.vertexCount, quadsMerged: res.wall.stats.quadsMerged, grid: `${res.wall.stats.nx}x${res.wall.stats.nz}`, extrudedStepTris: res.wall.extrudedStepTris };
    }
    const report = { source: file, sourceTriCount: res.sourceTriCount, ignoredTris: res.ignoredTris, written };
    console.log(asJson ? JSON.stringify(report, null, 2) : `mcol2sbc OK: ${JSON.stringify(written)}`);
    return 0;
  }
  if (cmd === 'sbc2mcol-lite') {
    const inFile = argv[1];
    const outFile = argv[2];
    if (!inFile || !outFile) throw new Error('sbc2mcol-lite requires <in.sbc> <out.mcol.13020>');
    const scale = Number(getOpt(argv, '--scale', '0.01'));
    const preserveMetaTags = argv.includes('--preserve-tags');
    const defaultAttrName = /w00/i.test(inFile) ? 'tcWall' : 'tcGround';
    const mesh = extractSbcMesh(fs.readFileSync(inFile), { scale, defaultAttrName, preserveMetaTags });
    const mcolBuf = buildSyntheticRiseMcol(mesh);
    fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
    fs.writeFileSync(outFile, mcolBuf);
    const rep = { source: inFile, outFile, bytes: mcolBuf.length, groups: mesh.sbcSummary.groupCount, verts: mesh.vertices.length, tris: mesh.triangles.length };
    console.log(asJson ? JSON.stringify(rep, null, 2) : `sbc2mcol-lite OK: ${outFile} (${mcolBuf.length} B, ${mesh.triangles.length} tris)`);
    return 0;
  }
  if (cmd === 'roundtrip-bench') {
    const file = argv[1];
    if (!file) throw new Error('roundtrip-bench requires <file.sbc|map.arc>');
    const mergeQuads = !argv.includes('--no-quads');
    const raw = fs.readFileSync(file);
    const reports = [];
    if (raw.toString('latin1', 0, 4) === 'ARC\0') {
      const arc = readArc(raw, file);
      for (const e of arc.entries) {
        if (e.typeHash !== TYPE_SBC) continue;
        const norm = e.name.replace(/\\/g, '/');
        if (!/(g00|w00)$/.test(norm)) continue;
        const sbcRaw = inflateEntry(raw, e, norm);
        reports.push(benchmarkGuRiseGuRoundtrip(sbcRaw, { label: norm, isWall: norm.endsWith('w00'), mergeQuads }));
      }
    } else {
      reports.push(benchmarkGuRiseGuRoundtrip(raw, { label: file, isWall: /w00/i.test(file), mergeQuads }));
    }
    if (asJson) {
      console.log(JSON.stringify(reports, null, 2));
    } else {
      for (const r of reports) {
        console.log(
          `${r.label}: groups=${r.groups.orig}->${r.groups.rt}(${r.statesExact ? 'stateOK' : 'stateDiff'}) ` +
          `faces=${r.faces.orig}->${r.faces.rt} links=${r.links.orig}->${r.links.rt} ` +
          `prims=${r.primitives.orig}(q=${r.primitives.origQuads})->${r.primitives.rt}(q=${r.primitives.rtQuads}) ` +
          `vertErr=${r.maxVertErrCm}cm norm=${r.normalMatchPct}% attr=${r.attrIdxMatchPct}% edgeFlags=${r.edgeFlagMatchPct}% ` +
          `grid=${r.grid0.orig}->${r.grid0.rt}`
        );
      }
    }
    return 0;
  }
  if (cmd === 'bdd-info') {
    const file = argv[1];
    if (!file) throw new Error('bdd-info requires <file.bodydata>');
    const doc = parseBodydata(fs.readFileSync(file), file);
    console.log(asJson ? JSON.stringify(doc, null, 2) : `BDD ${file}: ${doc.count} records (sentinel=${doc.hasSentinel})`);
    return 0;
  }
  if (cmd === 'hde-info') {
    const file = argv[1];
    if (!file) throw new Error('hde-info requires <file.attackdata>');
    const doc = parseAttackdata(fs.readFileSync(file), file);
    console.log(asJson ? JSON.stringify(doc, null, 2) : `HDE ${file}: ${doc.count} records`);
    return 0;
  }
  throw new Error(`Unknown command: ${cmd}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exitCode = 1;
  }
}
