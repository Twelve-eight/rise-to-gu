#!/usr/bin/env node
// Rise STAGE mesh builder: from-obj-multi.
// SPDX-License-Identifier: MIT
//
// A COPY of the geometry-replacement idea of MHRS/tools/stage/stage-mesh.mjs
// (that file is not edited). It reuses the shared reader/OBJ parser through an
// import and adds its own writer so that the LOD0 submesh count, the material
// slot table and the name table can differ from the template.
//
// Verb:
//   node stage-mesh-multi.mjs from-obj-multi <template.mesh> <in.obj> <out.mesh>
//        [--scale 1]                  position multiplier (GU cm -> Rise m = 0.01)
//        [--max-verts 65535]          reject a LOD0 group with more vertices;
//                                     0 disables the cap. This is a policy
//                                     default, not the engine limit: vanilla
//                                     stage groups reach 180052 vertices and the
//                                     u16 index limit is per submesh (>65536
//                                     local vertices is always an error)
//        [--keep-groups <regex>]      keep only OBJ material groups whose name matches
//        [--drop-groups <regex>]      drop OBJ material groups whose name matches
//        [--bbox-clip x0,x1,z0,z1]    keep triangles with ALL vertices inside the
//                                     XZ box, metres, AFTER --scale (a centroid
//                                     test would keep the huge sky/sea quads)
//        [--uv-flip]                  write uv v as 1 - v (the shared from-obj
//                                     convention; default writes the OBJ value as is)
//        [--colors auto|white]        auto (default) uses the non-standard
//                                     `vc r g b [a]` lines (GuStageMod --col,
//                                     floats 0..1) as the type-5 colour stream;
//                                     white fills 255 RGBA
//        [--lod-switch <f>]           override the LOD0 switch distance
//        [--dry]                      build and validate, do not write the file
//
// What it produces (all of it re-derivable from the file bytes):
//   - exactly one LOD (the 59 sampled stage meshes all have lodCount 1 [C]);
//   - one LOD0 group (id 0) holding one submesh per OBJ `usemtl` group, in OBJ
//     first-appearance order, zero-face groups dropped; submesh material = its
//     ordinal, indices relative to its own vertexBase, runs padded to even;
//   - slot table = identity 0..N-1 and the name table = the N group names in the
//     same order (u64 pointer array + NUL strings, 16-aligned);
//   - header u32@16 = (N << 16) | flagsLow with the cluster and bone bits
//     cleared, u8@129 = N, u32@132 = N, u64@96 = slot table, u64@120 = name table;
//   - the template's vertex element layout (types + strides), rebuilt streams;
//   - BV (bytes 136..184) recomputed from the written positions;
//   - NO cluster region, NO bone block, NO raw32/raw104 sections: templates that
//     carry a bone block, a raw32 or a raw104 span are rejected (none of the 59
//     sampled stage meshes has them), and a cluster region is DROPPED with its
//     flag bit cleared (its regeneration is unknown; clusterless vanilla stage
//     meshes exist, e.g. m21a00_hondou).

import fs from "node:fs";
import { parse, parseObj } from "file:///G:/omp%20works/MHRS/tools/stage/stage-mesh.mjs";

const MAGIC = 0x4853454d; // "MESH"
const CLUSTER_FLAG = 0x08; // low byte of u32@16: cluster region present
const BONE_FLAGS = 0x03; // low byte of u32@16: bone-bearing
const TAIL0 = 0; // trailing file bytes after the index buffer (vanilla: 0/4/8/12)

class MultiError extends Error {}
function fail(msg) { throw new MultiError(msg); }
function assert(cond, msg) { if (!cond) fail(msg); }
const align16 = (v) => Math.ceil(v / 16) * 16;
const pad2 = (v) => v + (v & 1);

// ---------------------------------------------------------------------------
// copies of the shared tool's leaf helpers (not exported by stage-mesh.mjs)
// ---------------------------------------------------------------------------

const f32buf = new Float32Array(1);
const i32buf = new Int32Array(f32buf.buffer);
function f16bits(v) {
  f32buf[0] = v;
  const x = i32buf[0];
  const sign = (x >>> 16) & 0x8000;
  let mant = x & 0x7fffff;
  const exp = (x >>> 23) & 0xff;
  if (exp === 255) return sign | 0x7c00 | (mant ? 1 : 0);
  const e = exp - 127 + 15;
  if (e >= 31) return sign | 0x7c00;
  if (e <= 0) {
    if (e < -10) return sign;
    mant = (mant | 0x800000) >>> (1 - e);
    return sign | ((mant + 0x1000) >>> 13);
  }
  return sign | (e << 10) | ((mant + 0x1000) >>> 13);
}
function snorm8(v) {
  return Math.round(Math.max(-1, Math.min(1, v)) * 127) & 0xff;
}
function normalize(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
function tangentFor(n) {
  const ax = Math.abs(n[0]), ay = Math.abs(n[1]), az = Math.abs(n[2]);
  const ref = ax < ay ? (ax < az ? [1, 0, 0] : [0, 0, 1]) : (ay < az ? [0, 1, 0] : [0, 0, 1]);
  return normalize([
    n[1] * ref[2] - n[2] * ref[1],
    n[2] * ref[0] - n[0] * ref[2],
    n[0] * ref[1] - n[1] * ref[0],
  ]);
}

// ---------------------------------------------------------------------------
// template contract
// ---------------------------------------------------------------------------

const ELEMENT_SPEC = new Map([
  [0, { stride: 12, what: "position f32x3" }],
  [1, { stride: 8, what: "normal+tangent snorm8x8" }],
  [2, { stride: 4, what: "uv f16x2" }],
  [3, { stride: 4, what: "uv2 f16x2 (zeros)" }],
  [5, { stride: 4, what: "colour u8x4" }],
]);

// Reads the parts of the template that from-obj-multi needs and enforces the
// contract: static, single-LOD, no raw32/raw104 spans, known element layout.
export function templateInfo(templateBuf) {
  const m = parse(templateBuf);
  if (m.bonePtr) fail("template has a bone block (skinned); from-obj-multi takes static stage meshes only");
  if (m.sections.some((s) => s.kind === "bone" || s.kind === "bbox")) {
    fail("template has a bone/bbox section; unsupported");
  }
  if (m.sections.some((s) => s.kind === "raw32" || s.kind === "raw104")) {
    fail("template has a raw32/raw104 section (semantics unknown); pick a template without it");
  }
  if (m.lodCount !== 1) {
    fail(`template has ${m.lodCount} LODs; from-obj-multi writes one LOD (all 59 sampled stage meshes have 1)`);
  }
  for (const e of m.elements) {
    const spec = ELEMENT_SPEC.get(e.type);
    if (!spec) fail(`template element type ${e.type} (stride ${e.stride}) is not supported`);
    if (e.stride !== spec.stride) fail(`template element type ${e.type} stride ${e.stride} != ${spec.stride} (${spec.what})`);
  }
  if (m.elements[0].type !== 0) fail("template element 0 is not the position stream");
  // the position stream must be first so vertexCount = offset(1)/12 in the shared reader
  const lod0 = m.lods[0];
  return {
    version: m.version,
    flagsLow: m.flags & 0xff,
    byte130: m.byte130,
    byte131: m.byte131,
    elements: m.elements.map((e) => ({ type: e.type, stride: e.stride })),
    vbStride: m.vbStride,
    secondCount: m.secondCount,
    vbWord44: m.vbWord44,
    vbWord48: m.vbWord48,
    switchDistance: lod0.switchDistance,
    hadCluster: Boolean(m.cluster),
    clusterBytes: m.cluster ? m.cluster.byteCount : 0,
    templateVertexCount: m.vertexCount,
    templateMaterials: m.names.slice(),
    templateSubmeshes: lod0.groups.reduce((a, g) => a + g.submeshCount, 0),
  };
}

// ---------------------------------------------------------------------------
// OBJ -> per-material triangle selection
// ---------------------------------------------------------------------------

function compileRegex(src, flag) {
  try {
    return new RegExp(src);
  } catch (e) {
    fail(`--${flag}: not a valid regular expression (${e.message})`);
  }
}

function parseBox(text) {
  const parts = String(text).split(",").map((s) => Number(s.trim()));
  assert(parts.length === 4 && parts.every((v) => Number.isFinite(v)),
    `--bbox-clip expects x0,x1,z0,z1, got "${text}"`);
  const [x0, x1, z0, z1] = parts;
  assert(x0 < x1 && z0 < z1, `--bbox-clip needs x0 < x1 and z0 < z1, got ${text}`);
  return { x0, x1, z0, z1 };
}

// Returns [{name, faces: [[corner,corner,corner], ...]}] in OBJ first-appearance
// order with the filters applied and zero-face groups dropped.
export function selectObjGroups(obj, opts = {}) {
  const scale = opts.scale ?? 1;
  const keep = opts.keepGroups ? compileRegex(opts.keepGroups, "keep-groups") : null;
  const drop = opts.dropGroups ? compileRegex(opts.dropGroups, "drop-groups") : null;
  const box = opts.bboxClip ? parseBox(opts.bboxClip) : null;
  const pos = obj.positions;
  const out = [];
  const dropped = [];
  for (const g of obj.groups) {
    if (g.faces.length === 0) { dropped.push({ name: g.material, reason: "no faces in the OBJ" }); continue; }
    if (keep && !keep.test(g.material)) { dropped.push({ name: g.material, reason: "not kept by --keep-groups" }); continue; }
    if (drop && drop.test(g.material)) { dropped.push({ name: g.material, reason: "dropped by --drop-groups" }); continue; }
    let faces = g.faces;
    if (box) {
      // a triangle is kept only when ALL three of its vertices are inside the
      // box: a centroid test keeps the huge sky/sea quads, whose centroid sits
      // over the playable core while their corners are kilometres away
      faces = faces.filter((tri) => tri.every((c) => {
        const p = pos[c[0]];
        const x = p[0] * scale, z = p[2] * scale;
        return x >= box.x0 && x <= box.x1 && z >= box.z0 && z <= box.z1;
      }));
      if (faces.length === 0) { dropped.push({ name: g.material, reason: "no triangle left inside --bbox-clip" }); continue; }
    }
    out.push({ name: g.material, faces });
  }
  return { groups: out, dropped };
}

// Non-standard `vc r g b [a]` lines, as written by
// GuStageMod/gu-stage-mod.mjs obj --col: one line per preceding `v`, floats in
// 0..1 (the GU colour byte / 127). Returns u8 RGBA per OBJ position index, or
// null when the file has none.
function parseVertexColours(text, positionCount) {
  const out = new Uint8Array(positionCount * 4);
  let have = 0;
  let lastV = -1;
  const toU8 = (x) => {
    const v = Number(x);
    return Math.max(0, Math.min(255, Math.round((Number.isFinite(v) ? v : 1) * 255)));
  };
  for (const raw of text.split(/\r?\n/)) {
    const t = raw.trim();
    if (!t) continue;
    const p = t.split(/\s+/);
    if (p[0] === "v") { lastV += 1; out[lastV * 4] = 255; out[lastV * 4 + 1] = 255; out[lastV * 4 + 2] = 255; out[lastV * 4 + 3] = 255; }
    else if (p[0] === "vc" && lastV >= 0 && lastV < positionCount) {
      out[lastV * 4] = toU8(p[1]);
      out[lastV * 4 + 1] = toU8(p[2]);
      out[lastV * 4 + 2] = toU8(p[3]);
      out[lastV * 4 + 3] = p[4] === undefined ? 255 : toU8(p[4]);
      have += 1;
    }
  }
  return have > 0 ? out : null;
}

// Area-weighted smooth normals per OBJ position index (used when the OBJ has no
// `vn` at all).
function smoothNormals(obj, scale) {
  const acc = new Float64Array(obj.positions.length * 3);
  for (const g of obj.groups) {
    for (const tri of g.faces) {
      const a = obj.positions[tri[0][0]], b = obj.positions[tri[1][0]], c = obj.positions[tri[2][0]];
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      for (const corner of tri) {
        const i = corner[0] * 3;
        acc[i] += nx; acc[i + 1] += ny; acc[i + 2] += nz;
      }
    }
  }
  return (vi) => {
    const n = normalize([acc[vi * 3], acc[vi * 3 + 1], acc[vi * 3 + 2]]);
    return Number.isFinite(n[0]) ? n : [0, 1, 0];
  };
}

// ---------------------------------------------------------------------------
// build (no file I/O): OBJ + template model -> a complete file model
// ---------------------------------------------------------------------------

export function buildFromObj(templateBuf, objText, opts = {}) {
  const info = templateInfo(templateBuf);
  const obj = parseObj(objText);
  if (obj.faceCount === 0) fail("OBJ has no faces");
  const scale = opts.scale ?? 1;
  assert(Number.isFinite(scale) && scale > 0, `--scale must be a positive number, got ${opts.scale}`);
  if (opts.lodSwitch !== undefined) {
    assert(Number.isFinite(opts.lodSwitch), `--lod-switch expects a number, got ${opts.lodSwitch}`);
  }
  if (opts.maxVerts !== undefined) {
    assert(Number.isFinite(opts.maxVerts), `--max-verts expects a number, got ${opts.maxVerts}`);
  }

  const sel = selectObjGroups(obj, opts);
  const groups = sel.groups;
  if (groups.length === 0) fail("no OBJ material group left after filtering (nothing to write)");
  if (groups.length > 255) fail(`${groups.length} material groups exceed the u8 material count at file byte 129`);
  const names = groups.map((g) => g.name);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup !== undefined) fail(`duplicate material group name "${dup}" (the name table must be unique per submesh)`);

  const hasN = obj.normals.length > 0;
  const hasT = obj.uvs.length > 0;
  const uvFlip = Boolean(opts.uvFlip);
  const colourMode = opts.colors ?? "auto";
  if (colourMode !== "auto" && colourMode !== "white") fail(`--colors expects auto or white, got "${colourMode}"`);
  const vcColours = colourMode === "auto" ? parseVertexColours(objText, obj.positions.length) : null;
  const smooth = hasN ? null : smoothNormals(obj, scale);

  // per-group local vertex list: one tuple per distinct (position, uv, normal)
  // OBJ index triple, exactly the identity a renderer would use
  const sub = [];
  const positionsOut = []; // scaled positions in the vertex order that gets written
  for (const g of groups) {
    const map = new Map();
    const local = []; // { pos, uv, normal } in local index order
    const idx = [];
    for (const tri of g.faces) {
      for (const corner of tri) {
        const [vi, ti, ni] = corner;
        assert(vi >= 0 && vi < obj.positions.length, `OBJ face refers to vertex ${vi + 1}, outside ${obj.positions.length}`);
        if (hasN) assert(ni >= 0 && ni < obj.normals.length, `OBJ face refers to normal ${ni + 1}, outside ${obj.normals.length}`);
        if (hasT) assert(ti >= 0 && ti < obj.uvs.length, `OBJ face refers to uv ${ti + 1}, outside ${obj.uvs.length}`);
        const key = `${vi}/${hasT ? ti : "x"}/${hasN ? ni : "x"}`;
        let li = map.get(key);
        if (li === undefined) {
          li = local.length;
          map.set(key, li);
          const p = obj.positions[vi];
          const pos = [p[0] * scale, p[1] * scale, p[2] * scale];
          const uv = hasT ? [obj.uvs[ti][0], uvFlip ? 1 - obj.uvs[ti][1] : obj.uvs[ti][1]] : null;
          const normal = hasN ? normalize(obj.normals[ni]) : smooth(vi);
          local.push({ pos, uv, normal, vi, ti, ni });
        }
        idx.push(li);
      }
    }
    if (local.length > 65536) {
      fail(`material group "${g.name}" needs ${local.length} local vertices; u16 indices hold at most 65536 - split the group`);
    }
    sub.push({ name: g.name, local, idx, faceCount: g.faces.length });
  }

  const vertexCount = sub.reduce((a, s) => a + s.local.length, 0);
  // --max-verts is a policy cap on the single LOD0 group this tool writes (0 or
  // less disables it). It is NOT the engine limit: vanilla m42a03_01 has a group
  // with 180052 vertices, and the u16 constraint is per SUBMESH (its largest
  // submesh span is exactly 65535), enforced unconditionally above.
  const maxVerts = opts.maxVerts ?? 65535;
  if (maxVerts > 0 && vertexCount > maxVerts) {
    fail(`LOD0 group needs ${vertexCount} vertices > --max-verts ${maxVerts}; this cap is a policy ` +
      "default (vanilla stage groups reach 180052 vertices, the u16 limit is per submesh) - " +
      "pass a larger --max-verts or --max-verts 0, or use --bbox-clip/--drop-groups");
  }

  // ---- streams in the template's element order ------------------------------
  const elements = info.elements.map((e) => ({ ...e }));
  const streams = new Map();
  const buffer = (type) => new Uint8Array(elements.find((e) => e.type === type).stride * vertexCount);
  {
    const s = buffer(0);
    const f = new Float32Array(s.buffer, s.byteOffset, vertexCount * 3);
    let o = 0;
    for (const g of sub) for (const v of g.local) { f[o++] = v.pos[0]; f[o++] = v.pos[1]; f[o++] = v.pos[2]; }
    streams.set(0, s);
  }
  if (elements.some((e) => e.type === 1)) {
    const s = buffer(1);
    let o = 0;
    for (const g of sub) {
      for (const v of g.local) {
        const n = v.normal || [0, 1, 0];
        s[o] = snorm8(n[0]); s[o + 1] = snorm8(n[1]); s[o + 2] = snorm8(n[2]); s[o + 3] = 0;
        const t = tangentFor(n);
        s[o + 4] = snorm8(t[0]); s[o + 5] = snorm8(t[1]); s[o + 6] = snorm8(t[2]); s[o + 7] = 1;
        o += 8;
      }
    }
    streams.set(1, s);
  }
  if (elements.some((e) => e.type === 2)) {
    const s = buffer(2);
    const u16 = new Uint16Array(s.buffer, s.byteOffset, vertexCount * 2);
    let o = 0;
    for (const g of sub) for (const v of g.local) {
      const uv = v.uv || [0, 0];
      u16[o++] = f16bits(uv[0]);
      u16[o++] = f16bits(uv[1]);
    }
    streams.set(2, s);
  }
  for (const t of [3, 4]) if (elements.some((e) => e.type === t)) streams.set(t, buffer(t)); // zeros
  if (elements.some((e) => e.type === 5)) {
    const s = buffer(5);
    s.fill(255); // white RGBA [I]: neutral for the landscape_*_VertexColorBlend materials
    if (vcColours) {
      let o = 0;
      for (const g of sub) for (const v of g.local) {
        s[o] = vcColours[v.vi * 4];
        s[o + 1] = vcColours[v.vi * 4 + 1];
        s[o + 2] = vcColours[v.vi * 4 + 2];
        s[o + 3] = vcColours[v.vi * 4 + 3];
        o += 4;
      }
    }
    streams.set(5, s);
  }
  for (const e of elements) assert(streams.has(e.type), `stream type ${e.type} not built`);

  // ---- indices: runs padded to even, one submesh per group ------------------
  const submeshes = [];
  const indexChunks = [];
  let cursor = 0, vbase = 0;
  for (const g of sub) {
    const count = g.idx.length;
    const padded = pad2(count);
    const chunk = new Uint16Array(padded);
    chunk.set(g.idx, 0);
    // the pad slot repeats index 0 (never read: the run length is indexCount)
    indexChunks.push(chunk);
    submeshes.push({ material: submeshes.length, indexCount: count, indexStart: cursor, vertexBase: vbase });
    cursor += padded;
    vbase += g.local.length;
  }
  const indexBuffer = new Uint16Array(cursor);
  {
    let o = 0;
    for (const c of indexChunks) { indexBuffer.set(c, o); o += c.length; }
  }
  assert(vbase === vertexCount, "internal: vertex bases do not sum to the vertex count");

  // ---- bounding volume from the written positions ---------------------------
  const bv = boundingVolume(streams.get(0), vertexCount);

  return {
    version: info.version,
    flagsLow: info.flagsLow & ~(CLUSTER_FLAG | BONE_FLAGS), // cluster dropped, no bone block written
    byte130: info.byte130,
    byte131: info.byte131,
    elements,
    vbStride: info.vbStride,
    secondCount: info.secondCount,
    word44: info.vbWord44,
    word48: info.vbWord48,
    switchDistance: opts.lodSwitch ?? info.switchDistance,
    names,
    slots: names.map((_, i) => i),
    vertexCount,
    streams,
    indexBuffer,
    groups: [{
      id: 0,
      vertexCount,
      alignedIndexCount: indexBuffer.length,
      submeshes,
    }],
    bv,
    stats: {
      scale,
      groups: names,
      dropped: sel.dropped,
      vertexCount,
      indexSlots: indexBuffer.length,
      triangles: sub.reduce((a, s) => a + s.faceCount, 0),
      uvFlip,
      colours: vcColours ? "vc lines" : "white",
      smoothNormals: !hasN,
      template: {
        vertexCount: info.templateVertexCount,
        submeshes: info.templateSubmeshes,
        materials: info.templateMaterials.length,
        hadCluster: info.hadCluster,
        clusterBytes: info.clusterBytes,
      },
      bv,
    },
  };
}

function boundingVolume(positionStream, vertexCount) {
  const f = new Float32Array(positionStream.buffer, positionStream.byteOffset, vertexCount * 3);
  const mn = [Infinity, Infinity, Infinity];
  const mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < vertexCount; i += 1) {
    for (let k = 0; k < 3; k += 1) {
      const v = f[i * 3 + k];
      if (!Number.isFinite(v)) fail(`vertex ${i}: non-finite position (${v})`);
      if (v < mn[k]) mn[k] = v;
      if (v > mx[k]) mx[k] = v;
    }
  }
  const c = [(mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2];
  let r = 0;
  for (let i = 0; i < vertexCount; i += 1) {
    const d = Math.hypot(f[i * 3] - c[0], f[i * 3 + 1] - c[1], f[i * 3 + 2] - c[2]);
    if (d > r) r = d;
  }
  return { centre: c, radius: r, min: mn, max: mx };
}

// ---------------------------------------------------------------------------
// writer (own layout, independent of the template's section offsets)
// ---------------------------------------------------------------------------

export function writeMulti(model) {
  const nameCount = model.names.length;
  const materialCount = model.slots.length;
  assert(nameCount === materialCount, "one name per material slot");
  assert(nameCount <= 255, "u8 material count");
  assert(model.groups.length === 1, "writeMulti writes exactly one LOD0 group");

  // names blob: u64 pointers, then NUL-terminated strings, then pad
  const stringBytes = model.names.reduce((a, n) => a + Buffer.byteLength(n, "latin1") + 1, 0);
  const namesSize = align16(nameCount * 8 + stringBytes);

  // ---- structure offsets ----
  const lodArrayOff = 192;
  let pos = align16(lodArrayOff + 8); // one u64 LOD pointer
  const lodRecOff = pos;
  const groupArrayOff = lodRecOff + 16;
  pos = align16(groupArrayOff + model.groups.length * 8);
  const groupRecOffs = [];
  for (const g of model.groups) {
    groupRecOffs.push(pos);
    pos += 16 + g.submeshes.length * 24;
  }
  const structureEnd = pos;

  const slotsOff = align16(structureEnd);
  const slotsSize = materialCount * 2;
  const namesOff = align16(slotsOff + slotsSize);
  const vbOff = align16(namesOff + namesSize);
  const elemTableOff = vbOff + Math.max(64, model.vbStride);
  const vertexDataOff = elemTableOff + model.elements.length * 8;
  const vertexBytes = model.elements.reduce((a, e) => a + e.stride * model.vertexCount, 0);
  const indexDataOff = vertexDataOff + vertexBytes;
  const indexBytes = model.indexBuffer.length * 2;
  const fileLength = indexDataOff + indexBytes + TAIL0;

  // ---- consistency ----
  const sumGroupVerts = model.groups.reduce((a, g) => a + g.vertexCount, 0);
  assert(sumGroupVerts === model.vertexCount, `group vertex counts sum to ${sumGroupVerts}, expected ${model.vertexCount}`);
  for (const g of model.groups) {
    const padded = g.submeshes.reduce((a, s) => a + pad2(s.indexCount), 0);
    assert(padded === g.alignedIndexCount, `group ${g.id}: alignedIndexCount ${g.alignedIndexCount} != padded sum ${padded}`);
  }
  const paddedTotal = model.groups.reduce((a, g) => a + g.alignedIndexCount, 0);
  assert(paddedTotal === model.indexBuffer.length, `index buffer ${model.indexBuffer.length} != padded submesh total ${paddedTotal}`);

  const out = Buffer.alloc(fileLength);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // ---- header (192 B) ----
  dv.setUint32(0, MAGIC, true);
  dv.setUint32(4, model.version, true);
  dv.setBigUint64(8, BigInt(fileLength), true);
  dv.setUint32(16, ((nameCount & 0xffff) << 16) | (model.flagsLow & 0xffff), true);
  dv.setUint32(20, 0, true);
  dv.setBigUint64(24, 128n, true);
  dv.setBigUint64(32, 0n, true); // raw32
  dv.setBigUint64(40, 0n, true);
  dv.setBigUint64(48, 0n, true); // bone block
  dv.setBigUint64(56, 0n, true);
  dv.setBigUint64(64, 0n, true);
  dv.setBigUint64(72, 0n, true); // bone bbox table
  dv.setBigUint64(80, BigInt(vbOff), true);
  dv.setBigUint64(88, 0n, true); // cluster region: dropped
  dv.setBigUint64(96, BigInt(slotsOff), true);
  dv.setBigUint64(104, 0n, true); // raw104
  dv.setBigUint64(112, 0n, true);
  dv.setBigUint64(120, BigInt(namesOff), true);
  out[128] = 1; // LOD count
  out[129] = materialCount;
  out[130] = model.byte130;
  out[131] = model.byte131;
  dv.setUint32(132, model.groups[0].submeshes.length, true); // LOD0 submesh count
  // bounding volume: centre, radius, min + 1.0, max + 1.0
  const { centre, radius, min, max } = model.bv;
  dv.setFloat32(136, centre[0], true);
  dv.setFloat32(140, centre[1], true);
  dv.setFloat32(144, centre[2], true);
  dv.setFloat32(148, radius, true);
  for (let k = 0; k < 3; k += 1) {
    dv.setFloat32(152 + k * 4, min[k], true);
    dv.setFloat32(168 + k * 4, max[k], true);
  }
  dv.setFloat32(164, 1, true);
  dv.setFloat32(180, 1, true);
  dv.setBigUint64(184, 192n, true);

  // ---- structure ----
  dv.setBigUint64(lodArrayOff, BigInt(lodRecOff), true);
  out[lodRecOff] = model.groups.length;
  dv.setFloat32(lodRecOff + 4, model.switchDistance, true);
  dv.setBigUint64(lodRecOff + 8, BigInt(groupArrayOff), true);
  model.groups.forEach((g, gi) => {
    dv.setBigUint64(groupArrayOff + gi * 8, BigInt(groupRecOffs[gi]), true);
    const gr = groupRecOffs[gi];
    out[gr] = g.id;
    out[gr + 1] = g.submeshes.length;
    dv.setUint32(gr + 8, g.vertexCount, true);
    dv.setUint32(gr + 12, g.alignedIndexCount, true);
    g.submeshes.forEach((s, si) => {
      const sm = gr + 16 + si * 24;
      dv.setUint32(sm, s.material, true);
      dv.setUint32(sm + 4, s.indexCount, true);
      dv.setUint32(sm + 8, s.indexStart, true);
      dv.setUint32(sm + 12, s.vertexBase, true);
      dv.setUint32(sm + 16, 0, true);
      dv.setUint32(sm + 20, 0, true);
    });
  });

  // ---- slot table + name table ----
  model.slots.forEach((v, i) => dv.setUint16(slotsOff + i * 2, v, true));
  {
    let strOff = namesOff + nameCount * 8;
    model.names.forEach((n, i) => {
      const bytes = Buffer.from(n, "latin1");
      assert(!bytes.includes(0), `material name "${n}" contains a NUL byte`);
      assert([...n].every((ch) => ch.charCodeAt(0) <= 0xff), `material name "${n}" is not latin1`);
      dv.setBigUint64(namesOff + i * 8, BigInt(strOff), true);
      out.set(bytes, strOff);
      out[strOff + bytes.length] = 0;
      strOff += bytes.length + 1;
    });
    assert(strOff <= namesOff + namesSize, "name strings overrun the name section");
  }

  // ---- VB block ----
  dv.setBigUint64(vbOff, BigInt(elemTableOff), true);
  dv.setBigUint64(vbOff + 8, BigInt(vertexDataOff), true);
  dv.setBigUint64(vbOff + 16, BigInt(indexDataOff), true);
  dv.setUint32(vbOff + 32, vertexBytes, true);
  dv.setUint32(vbOff + 36, indexBytes, true);
  dv.setUint32(vbOff + 40, ((model.secondCount & 0xffff) << 16) | (model.elements.length & 0xffff), true);
  dv.setUint32(vbOff + 44, model.word44, true);
  dv.setInt32(vbOff + 48, model.word48, true);
  dv.setInt32(vbOff + 52, -vertexDataOff, true);

  // ---- element table + streams + indices ----
  let off = 0;
  model.elements.forEach((e, i) => {
    dv.setUint16(elemTableOff + i * 8, e.type, true);
    dv.setUint16(elemTableOff + i * 8 + 2, e.stride, true);
    dv.setUint32(elemTableOff + i * 8 + 4, off, true);
    off += e.stride * model.vertexCount;
  });
  assert(off === vertexBytes, "element table offsets do not tile the vertex bytes");
  let vo = vertexDataOff;
  for (const e of model.elements) {
    const stream = model.streams.get(e.type);
    assert(stream && stream.length === e.stride * model.vertexCount,
      `stream type ${e.type}: ${stream ? stream.length : "missing"} B, expected ${e.stride * model.vertexCount}`);
    out.set(stream, vo);
    vo += stream.length;
  }
  out.set(new Uint8Array(model.indexBuffer.buffer, model.indexBuffer.byteOffset, model.indexBuffer.byteLength), indexDataOff);
  assert(Number(dv.getBigUint64(8, true)) === fileLength, "file length mismatch");
  return out;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `usage:
  stage-mesh-multi.mjs from-obj-multi <template.mesh> <in.obj> <out.mesh>
      [--scale 1] [--max-verts 65535] [--keep-groups <regex>] [--drop-groups <regex>]
      [--bbox-clip x0,x1,z0,z1] [--uv-flip] [--colors auto|white] [--lod-switch <f>] [--dry]
  stage-mesh-multi.mjs info <template.mesh>`;

function parseArgs(argv) {
  const opts = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const eq = a.indexOf("=");
    const key = a.startsWith("--") && eq > 0 ? a.slice(2, eq) : a.startsWith("--") ? a.slice(2) : null;
    const inline = a.startsWith("--") && eq > 0 ? a.slice(eq + 1) : null;
    const next = () => {
      if (inline !== null) return inline;
      const v = argv[i + 1];
      if (v === undefined) fail(`--${key} needs a value`);
      i += 1;
      return v;
    };
    if (key === "scale") opts.scale = Number(next());
    else if (key === "max-verts") opts.maxVerts = Number(next());
    else if (key === "keep-groups") opts.keepGroups = next();
    else if (key === "drop-groups") opts.dropGroups = next();
    else if (key === "bbox-clip") opts.bboxClip = next();
    else if (key === "uv-flip") opts.uvFlip = true;
    else if (key === "colors") opts.colors = next();
    else if (key === "lod-switch") opts.lodSwitch = Number(next());
    else if (key === "dry") opts.dry = true;
    else if (a.startsWith("--")) fail(`unknown option ${a}`);
    else rest.push(a);
  }
  return { opts, rest };
}

function main(argv) {
  const cmd = argv[0];
  try {
    if (cmd === "info") {
      const info = templateInfo(fs.readFileSync(argv[1]));
      console.log(JSON.stringify({ ...info, templateMaterials: info.templateMaterials.length }, null, 1));
      return 0;
    }
    if (cmd === "from-obj-multi") {
      const { opts, rest } = parseArgs(argv.slice(1));
      if (rest.length !== 3) { console.error(USAGE); return 2; }
      const [templatePath, objPath, outPath] = rest;
      const model = buildFromObj(fs.readFileSync(templatePath), fs.readFileSync(objPath, "utf8"), opts);
      const out = writeMulti(model);
      if (!opts.dry) fs.writeFileSync(outPath, out);
      const s = model.stats;
      console.error(
        `from-obj-multi: ${s.groups.length} submeshes, ${s.vertexCount} v, ${s.indexSlots} index slots ` +
        `(${s.triangles} triangles), scale ${s.scale}, uv ${s.uvFlip ? "flipped" : "as-is"}, ` +
        `colour ${s.colours}, normals ${s.smoothNormals ? "smooth" : "from vn"}` +
        (s.dropped.length ? `, dropped ${s.dropped.length} group(s)` : ""));
      console.log(`${opts.dry ? "validated (not written)" : "wrote " + outPath}: ${out.length} B, ` +
        `materials ${model.names.length}, bbox x[${s.bv.min[0].toFixed(2)},${s.bv.max[0].toFixed(2)}] ` +
        `y[${s.bv.min[1].toFixed(2)},${s.bv.max[1].toFixed(2)}] z[${s.bv.min[2].toFixed(2)},${s.bv.max[2].toFixed(2)}]`);
      return 0;
    }
    console.error(USAGE);
    return 2;
  } catch (e) {
    if (e instanceof MultiError) { console.error(`error: ${e.message}`); return 1; }
    console.error(e);
    return 1;
  }
}

if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("stage-mesh-multi.mjs")) {
  process.exitCode = main(process.argv.slice(2));
}
