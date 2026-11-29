#!/usr/bin/env node
// Rise STAGE mesh (.mesh.2109148288) reader/writer for Monster Hunter Rise: Sunbreak.
// SPDX-License-Identifier: MIT
//
// Derived from 31 stage meshes of m21 (Arena) and m20 (Infernal Springs): base
// terrain (ground00 / far*), water planes and setmodel props. Format doc:
// stage-mesh-format.md (same directory). Skinned templates (bone block at
// u64@48) are rejected by from-obj but survive a roundtrip.
//
// Commands:
//   node stage-mesh.mjs info <file>...            one summary line per file
//   node stage-mesh.mjs parse <file>              parsed model as JSON
//   node stage-mesh.mjs roundtrip <file>...       write(parse(f)) must equal f
//   node stage-mesh.mjs obj-out <file> <out.obj>  export all LODs as OBJ
//   node stage-mesh.mjs from-obj <template> <in.obj> <out.mesh> [--match-materials]
//
// from-obj contract:
//   - LOD 0's triangles are replaced by the OBJ's; every OBJ `usemtl` group (in
//     first-appearance order) fills the next LOD0 submesh (submeshes flattened
//     in group order). --match-materials maps an OBJ group named X to the first
//     LOD0 submesh whose template material name is X instead. More OBJ groups
//     than submeshes is an error; leftover submeshes become empty (indexCount
//     0) [U: renderer tolerance for empty runs].
//   - The template's vertex element layout (types + strides) is kept. Normals
//     come from OBJ vn (normalized, snorm8) or flat per-face normals with
//     hard-edge splits; tangents are derived (orthogonal to the normal, byte3
//     = 0, bitangent sign +1 - matches the observed stage-mesh bytes); uv from
//     vt (stored 1-v, inverse of obj-out's flip); second uv (type 3) zeros;
//     vertex color (type 5) 255,255,255,255 (neutral for the
//     landscape_*_VertexColorBlend materials) [I].
//   - Higher LODs keep their geometry: their vertex tails are copied behind
//     LOD0's new streams and their index runs shift by the LOD0 delta [B].
//   - The material slot table, names, cluster region, all keep-spans and the
//     header flags are preserved; the LOD0 bounding volume (bytes 136..184) is
//     recomputed from ALL vertices (sphere = AABB centre + max vertex distance
//     [B]; original files use a slightly different sphere, see the format doc).
//
// Roundtrip: write(parse(buf)) === buf; verified on 31/31 m20/m21 meshes.

import fs from "node:fs";

const MAGIC = 0x4853454d; // "MESH"
const VERSION = 0x014160a8;

class MeshError extends Error {}
function fail(msg) { throw new MeshError(msg); }
function assert(cond, msg) { if (!cond) fail(msg); }
function align(v, a) { return Math.ceil(v / a) * a; }
const align16 = v => align(v, 16);

// ---------------------------------------------------------------------------
// parse
// ---------------------------------------------------------------------------

export function parse(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  assert(buf.length >= 192, "file too small");
  assert(dv.getUint32(0, true) === MAGIC, "bad magic");
  const version = dv.getUint32(4, true);
  const fileLength = Number(dv.getBigUint64(8, true));
  assert(fileLength === buf.length, `u64@8 ${fileLength} != file length ${buf.length}`);

  const flags = dv.getUint32(16, true);
  const lodCount = u8[128];
  const materialCount = u8[129];
  const byte130 = u8[130];
  const byte131 = u8[131];
  const lod0SubmeshCount = dv.getUint32(132, true);
  const bvBytes = Buffer.from(buf.subarray(136, 184)); // bounding volume, 48 B

  const bonePtr = Number(dv.getBigUint64(48, true));
  const bboxPtr = Number(dv.getBigUint64(72, true));
  const raw32Ptr = Number(dv.getBigUint64(32, true)); // sm216/_bo meshes: points at the unpointed raw table (shadow block slot)
  const clusterPtr = Number(dv.getBigUint64(88, true));
  const slotsPtr = Number(dv.getBigUint64(96, true));
  const slot104Ptr = Number(dv.getBigUint64(104, true));
  const namesPtr = Number(dv.getBigUint64(120, true));

  // ---- structure region: lod array -> lod records -> group arrays -> groups
  // Blocks are padded to 16; pointer arrays hold exactly `count` entries.
  const lodArrayOff = Number(dv.getBigUint64(184, true));
  assert(lodArrayOff === 192, `lod array at ${lodArrayOff}, expected 192`);
  let pos = align16(192 + lodCount * 8);
  const lods = [];
  for (let l = 0; l < lodCount; l += 1) {
    const rec = Number(dv.getBigUint64(192 + l * 8, true));
    assert(rec === pos, `lod ${l} record at ${rec}, sequential layout expects ${pos}`);
    const groupCount = u8[rec];
    const switchDistance = dv.getFloat32(rec + 4, true);
    const groupArrayOff = Number(dv.getBigUint64(rec + 8, true));
    assert(groupArrayOff === rec + 16, `lod ${l}: group array not contiguous with the lod record`);
    pos = align16(groupArrayOff + groupCount * 8);
    const groups = [];
    for (let g = 0; g < groupCount; g += 1) {
      const gr = Number(dv.getBigUint64(groupArrayOff + g * 8, true));
      assert(gr === pos, `lod ${l} group ${g} at ${gr}, sequential layout expects ${pos}`);
      const id = u8[gr];
      const submeshCount = u8[gr + 1];
      const vertexCount = dv.getUint32(gr + 8, true);
      const alignedIndexCount = dv.getUint32(gr + 12, true);
      const submeshes = [];
      for (let s = 0; s < submeshCount; s += 1) {
        const sm = gr + 16 + s * 24;
        submeshes.push({
          material: dv.getUint32(sm, true),
          indexCount: dv.getUint32(sm + 4, true),
          indexStart: dv.getUint32(sm + 8, true),
          vertexBase: dv.getUint32(sm + 12, true),
          tail0: dv.getUint32(sm + 16, true),
          tail1: dv.getUint32(sm + 20, true),
        });
      }
      pos = gr + 16 + submeshCount * 24;
      groups.push({ id, submeshCount, vertexCount, alignedIndexCount, submeshes });
    }
    lods.push({ groupCount, switchDistance, groups });
  }
  const structureEnd = pos;

  // ---- middle sections (structureEnd .. vbOff) ----------------------------
  // Every section is a contiguous span; bone/cluster/raw104 may sit at the raw
  // structure end, slots/names/bbox and the VB block are 16-aligned.
  const vbOff = Number(dv.getBigUint64(80, true));
  const anchors = [];
  if (raw32Ptr >= structureEnd && raw32Ptr < vbOff) anchors.push({ ptr: "raw32", start: raw32Ptr });
  if (bonePtr >= structureEnd && bonePtr < vbOff) anchors.push({ ptr: "bone", start: bonePtr });
  if (bboxPtr >= structureEnd && bboxPtr < vbOff) anchors.push({ ptr: "bbox", start: bboxPtr });
  if (clusterPtr >= structureEnd && clusterPtr < vbOff) anchors.push({ ptr: "cluster", start: clusterPtr });
  if (slotsPtr >= structureEnd && slotsPtr < vbOff) anchors.push({ ptr: "slots", start: slotsPtr });
  if (slot104Ptr >= structureEnd && slot104Ptr < vbOff) anchors.push({ ptr: "raw104", start: slot104Ptr });
  if (namesPtr >= structureEnd && namesPtr < vbOff) anchors.push({ ptr: "names", start: namesPtr });
  anchors.sort((a, b) => a.start - b.start);
  const sections = [];
  {
    let cur = structureEnd;
    for (const a of anchors) {
      // a gap BEFORE the first section is unpointed data; padding after a
      // semantic section belongs to that section (end = next anchor start)
      if (sections.length === 0 && a.start > cur) sections.push({ kind: "raw", start: cur, end: a.start });
      sections.push({ kind: a.ptr, start: a.start, end: 0 });
      cur = a.start;
    }
    if (sections.length === 0 && vbOff > cur) sections.push({ kind: "raw", start: cur, end: vbOff });
  }
  for (let i = 0; i < sections.length; i += 1) {
    sections[i].end = i + 1 < sections.length ? sections[i + 1].start : vbOff;
  }

  // content of the semantic sections
  let cluster = null;
  const slots = [];
  const names = [];
  for (const s of sections) {
    if (s.kind === "cluster") {
      const byteCount = Number(dv.getBigUint64(s.start, true));
      assert(Number(dv.getBigUint64(s.start + 8, true)) === s.start + 16, "cluster data pointer unexpected");
      assert(s.start + 16 + byteCount <= s.end, "cluster data overruns its span");
      cluster = { byteCount, bytes: Buffer.from(buf.subarray(s.start + 16, s.start + 16 + byteCount)) };
    } else if (s.kind === "slots") {
      assert(s.start + materialCount * 2 <= s.end, "slot table overruns its span");
      for (let i = 0; i < materialCount; i += 1) slots.push(dv.getUint16(s.start + i * 2, true));
    } else if (s.kind === "names") {
      const count = flags >>> 16;
      s.nameRel = [];
      for (let i = 0; i < count; i += 1) {
        const p = Number(dv.getBigUint64(s.start + i * 8, true));
        assert(p >= s.start && p < s.end, `name pointer ${p} outside its span`);
        s.nameRel.push(p - s.start);
        let e = p;
        while (e < buf.length && u8[e] !== 0) e += 1;
        names.push(Buffer.from(u8.subarray(p, e)).toString("latin1"));
      }
    }
  }

  // ---- VB block ------------------------------------------------------------
  const elemTableOff = Number(dv.getBigUint64(vbOff, true));
  const vbStride = elemTableOff - vbOff; // observed 448 + 16 per extra stream; >= 64
  const vertexDataOff = Number(dv.getBigUint64(vbOff + 8, true));
  const indexDataOff = Number(dv.getBigUint64(vbOff + 16, true));
  const vertexBytes = dv.getUint32(vbOff + 32, true);
  const indexBytes = dv.getUint32(vbOff + 36, true);
  const elementCount = dv.getUint16(vbOff + 40, true);
  const secondCount = dv.getUint16(vbOff + 42, true);
  const vbWord44 = dv.getUint32(vbOff + 44, true);
  const vbWord48 = dv.getInt32(vbOff + 48, true);
  const vbNegD = dv.getInt32(vbOff + 52, true);
  // bytes between the element table and D: zero in the common case, but the
  // _bo meshes hold a SECOND element table there (secondCount = 2x entries,
  // offsets pointing behind the first vertex buffer) - replay verbatim.
  const vbExt = Buffer.from(buf.subarray(elemTableOff + elementCount * 8, vertexDataOff));
  assert(vbNegD === -vertexDataOff, "VB+52 != -D");

  const elements = [];
  for (let i = 0; i < elementCount; i += 1) {
    elements.push({
      type: dv.getUint16(elemTableOff + i * 8, true),
      stride: dv.getUint16(elemTableOff + i * 8 + 2, true),
      offset: dv.getUint32(elemTableOff + i * 8 + 4, true),
    });
  }
  assert(elements[0].type === 0 && elements[0].stride === 12 && elements[0].offset === 0,
    "expected a 12-byte type-0 stream at offset 0");
  const vertexCount = elements.length > 1
    ? elements[1].offset / 12
    : Math.floor(vertexBytes / 12);
  assert(Number.isInteger(vertexCount) && vertexCount > 0, "vertex count does not tile the position stream");
  const indexCount = Math.floor(indexBytes / 2);
  const vertexData = Buffer.from(buf.subarray(vertexDataOff, vertexDataOff + vertexBytes));
  const indexData = Buffer.from(buf.subarray(indexDataOff, indexDataOff + indexBytes));
  const tailAfterIndices = Buffer.from(buf.subarray(indexDataOff + indexBytes, fileLength));

  return {
    buf, dv, fileLength, version, flags,
    lodCount, materialCount, byte130, byte131, lod0SubmeshCount,
    bvBytes,
    bonePtr, bboxPtr, cluster, slots, names, slot104Ptr, sections,
    lods, structureEnd,
    vbOff, vbStride, vbWord44, vbWord48, vbNegD, vbExt, elements, secondCount,
    vertexCount, indexCount,
    vertexDataOff, indexDataOff, vertexBytes, indexBytes,
    vertexData, indexData, tailAfterIndices,
  };
}

// ---------------------------------------------------------------------------
// accessors
// ---------------------------------------------------------------------------

export function readPositions(m, start = 0, count = m.vertexCount) {
  const out = [];
  const base = m.vertexDataOff + m.elements[0].offset;
  for (let i = 0; i < count; i += 1) {
    out.push([
      m.dv.getFloat32(base + (start + i) * 12, true),
      m.dv.getFloat32(base + (start + i) * 12 + 4, true),
      m.dv.getFloat32(base + (start + i) * 12 + 8, true),
    ]);
  }
  return out;
}

// group vertex base = running sum of the preceding groups' vertex counts in
// LOD order (the group header has no base field)
export function groupVertexBase(m, lodIndex, groupIndex) {
  let base = 0;
  for (let l = 0; l < lodIndex; l += 1) {
    for (const g of m.lods[l].groups) base += g.vertexCount;
  }
  for (let g = 0; g < groupIndex; g += 1) base += m.lods[lodIndex].groups[g].vertexCount;
  return base;
}

function f16ToF32(h) {
  const s = (h & 0x8000) >> 15, e = (h & 0x7c00) >> 10, f = h & 0x03ff;
  if (e === 0) return (s ? -1 : 1) * 2 ** -14 * (f / 1024);
  if (e === 31) return f ? NaN : (s ? -Infinity : Infinity);
  return (s ? -1 : 1) * 2 ** (e - 15) * (1 + f / 1024);
}

const f32buf = new Float32Array(1);
const i32buf = new Int32Array(f32buf.buffer);
function f16bits(v) {
  f32buf[0] = v;
  const x = i32buf[0];
  const sign = (x >>> 16) & 0x8000;
  let mant = x & 0x7fffff;
  const exp = (x >>> 23) & 0xff;
  if (exp === 255) return sign | 0x7c00 | (mant ? 1 : 0);
  let e = exp - 127 + 15;
  if (e >= 31) return sign | 0x7c00;
  if (e <= 0) {
    if (e < -10) return sign;
    mant = (mant | 0x800000) >>> (1 - e);
    return sign | ((mant + 0x1000) >>> 13);
  }
  return sign | (e << 10) | ((mant + 0x1000) >>> 13);
}
function snorm8(v) {
  const x = Math.round(Math.max(-1, Math.min(1, v)) * 127);
  return x & 0xff;
}
function normalize(v) {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}
function triNormal(a, b, c) {
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
  return normalize([uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx]);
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
// OBJ
// ---------------------------------------------------------------------------

export function parseObj(text) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const groups = []; // { material, faces: [[corner,corner,corner]] } first-appearance order
  let current = null;
  let faceCount = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith("g ") || line.startsWith("s ")) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === "v") {
      positions.push([+parts[1], +parts[2], +parts[3]]);
    } else if (parts[0] === "vn") {
      normals.push([+parts[1], +parts[2], +parts[3]]);
    } else if (parts[0] === "vt") {
      uvs.push([+parts[1], +parts[2]]);
    } else if (parts[0] === "usemtl") {
      const name = parts.slice(1).join(" ");
      if (!current || current.material !== name) {
        current = groups.find(g => g.material === name);
        if (!current) { current = { material: name, faces: [] }; groups.push(current); }
      }
    } else if (parts[0] === "f") {
      if (!current) { current = { material: "", faces: [] }; groups.push(current); }
      const corners = parts.slice(1).map(p => {
        const seg = p.split("/");
        const v = parseInt(seg[0], 10);
        const t = seg[1] ? parseInt(seg[1], 10) : 0;
        const n = seg[2] ? parseInt(seg[2], 10) : 0;
        return [
          v < 0 ? positions.length + v : v - 1,
          t < 0 ? uvs.length + t : t - 1,
          n < 0 ? normals.length + n : n - 1,
        ];
      });
      for (let i = 1; i + 1 < corners.length; i += 1) {
        current.faces.push([corners[0], corners[i], corners[i + 1]]);
        faceCount += 1;
      }
    }
  }
  return { positions, normals, uvs, groups, faceCount };
}

export function objOut(m) {
  const lines = [];
  lines.push("# stage-mesh.mjs obj-out (Rise stage mesh, LOD 0 only)");
  lines.push("# units: engine (centimetres), y up; uv v = 1 - engine v (flip for OBJ viewers)");
  lines.push("# vertices cover the whole file (v lines = vertexCount) so indices stay absolute");
  const pos = readPositions(m);
  for (const p of pos) lines.push(`v ${p[0]} ${p[1]} ${p[2]}`);
  const nrmElem = m.elements.find(e => e.type === 1);
  const uvElem = m.elements.find(e => e.type === 2);
  if (nrmElem) {
    const base = m.vertexDataOff + nrmElem.offset;
    for (let i = 0; i < m.vertexCount; i += 1) {
      const o = base + i * 8;
      const x = (m.buf[o] << 24 >> 24) / 127;
      const y = (m.buf[o + 1] << 24 >> 24) / 127;
      const z = (m.buf[o + 2] << 24 >> 24) / 127;
      lines.push(`vn ${x.toFixed(6)} ${y.toFixed(6)} ${z.toFixed(6)}`);
    }
  }
  if (uvElem) {
    const base = m.vertexDataOff + uvElem.offset;
    for (let i = 0; i < m.vertexCount; i += 1) {
      const u = f16ToF32(m.dv.getUint16(base + i * 4, true));
      const v = f16ToF32(m.dv.getUint16(base + i * 4 + 2, true));
      lines.push(`vt ${u.toFixed(6)} ${(1 - v).toFixed(6)}`);
    }
  }
  let si = 0;
  const lod = m.lods[0];
  for (let gi = 0; gi < lod.groups.length; gi += 1) {
    const g = lod.groups[gi];
    for (const s of g.submeshes) {
      const nameIdx = m.slots.length ? m.slots[s.material] : s.material;
      const matName = m.names[nameIdx] !== undefined ? m.names[nameIdx] : `m${s.material}`;
      lines.push(`usemtl ${matName}`);
      lines.push(`g lod0_group${g.id}_sub${si}`);
      // indices are relative to the submesh's vertex base (the engine convention)
      for (let i = 0; i < s.indexCount; i += 3) {
        const a = m.dv.getUint16(m.indexDataOff + (s.indexStart + i) * 2, true) + s.vertexBase + 1;
        const b = m.dv.getUint16(m.indexDataOff + (s.indexStart + i + 1) * 2, true) + s.vertexBase + 1;
        const c = m.dv.getUint16(m.indexDataOff + (s.indexStart + i + 2) * 2, true) + s.vertexBase + 1;
        if (nrmElem && uvElem) lines.push(`f ${a}/${a}/${a} ${b}/${b}/${b} ${c}/${c}/${c}`);
        else if (nrmElem) lines.push(`f ${a}//${a} ${b}//${b} ${c}//${c}`);
        else if (uvElem) lines.push(`f ${a}/${a} ${b}/${b} ${c}/${c}`);
        else lines.push(`f ${a} ${b} ${c}`);
      }
      si += 1;
    }
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// write
// ---------------------------------------------------------------------------

// Rebuilds the file from a parsed model. `m._geom` (set by from-obj) replaces
// the geometry; without it the template's streams and indices are replayed.
export function write(m) {
  const geom = m._geom || null;
  const elements = geom ? geom.elements : m.elements;
  const vertexCount = geom ? geom.vertexCount : m.vertexCount;

  // ---- structure region ----
  let pos = align16(192 + m.lodCount * 8);
  const lodRecOffs = [];
  const groupArrOffs = [];
  const groupRecOffs = [];
  for (let l = 0; l < m.lodCount; l += 1) {
    lodRecOffs.push(pos);
    groupArrOffs.push(pos + 16);
    pos = align16(pos + 16 + m.lods[l].groupCount * 8);
    for (const g of m.lods[l].groups) {
      groupRecOffs.push(pos);
      pos += 16 + g.submeshCount * 24;
    }
  }
  const structureEnd = pos;

  // ---- middle sections: same order/sizes as parsed; offsets re-derived ----
  // bone/cluster/raw104 keep their original offset relative to structureEnd
  // (they may be unaligned); slots/names/bbox are 16-aligned.
  let cursor = structureEnd;
  const outSections = [];
  const alignStart = k => (k === "bone" || k === "cluster" || k === "raw104" || k === "bbox" || k === "raw" || k === "raw32") ? cursor : align16(cursor);
  for (const s of m.sections) {
    const start = alignStart(s.kind);
    let size;
    if (s.kind === "cluster") size = 16 + m.cluster.byteCount;
    else if (s.kind === "slots") size = s.end - s.start;
    else if (s.kind === "names") size = s.end - s.start;
    else size = s.end - s.start; // raw/bone/bbox/raw104: original byte length
    outSections.push({ ...s, start, end: start + size });
    cursor = start + size;
  }
  const vbOff = align16(cursor);
  const elemTableOff = vbOff + m.vbStride; // stride preserved (64 + 16*k words)

  // ---- geometry sizes ----
  const streamSum = elements.reduce((a, e) => a + e.stride * vertexCount, 0);
  const vertexBytes = geom
    ? geom.streams.get(elements[elements.length - 1].type).length +
      elements.slice(0, -1).reduce((a, e) => a + e.stride * vertexCount, 0)
    : m.vertexBytes; // replay keeps the original pad/overrun
  const indexBytes = (geom ? geom.indexBuffer.length : m.indexCount) * 2;
  const tailAfter = geom ? geom.tailAfterIndices : m.tailAfterIndices;
  const vertexDataOff = elemTableOff + elements.length * 8 + m.vbExt.length;
  const indexDataOff = vertexDataOff + vertexBytes;
  const fileLength = indexDataOff + indexBytes + tailAfter.length;

  const out = Buffer.alloc(fileLength);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // ---- header ----
  dv.setUint32(0, MAGIC, true);
  dv.setUint32(4, m.version, true);
  dv.setBigUint64(8, BigInt(fileLength), true);
  dv.setUint32(16, m.flags, true);
  dv.setBigUint64(24, 128n, true);
  const secByKind = k => outSections.find(s => s.kind === k);
  const bone = secByKind("bone"), bbox = secByKind("bbox"), raw32 = secByKind("raw32");
  dv.setBigUint64(32, BigInt(raw32 ? raw32.start : 0), true);
  dv.setBigUint64(40, 0n, true);
  dv.setBigUint64(48, BigInt(bone ? bone.start : 0), true);
  dv.setBigUint64(72, BigInt(bbox ? bbox.start : 0), true);
  dv.setBigUint64(80, BigInt(vbOff), true);
  dv.setBigUint64(88, BigInt(secByKind("cluster")?.start ?? 0), true);
  dv.setBigUint64(96, BigInt(secByKind("slots")?.start ?? 0), true);
  dv.setBigUint64(104, BigInt(secByKind("raw104")?.start ?? 0), true);
  dv.setBigUint64(112, 0n, true);
  dv.setBigUint64(120, BigInt(secByKind("names")?.start ?? 0), true);
  out[128] = m.lodCount;
  out[129] = m.materialCount;
  out[130] = m.byte130;
  out[131] = m.byte131;
  dv.setUint32(132, m._lod0SubmeshCount ?? m.lod0SubmeshCount, true);
  out.set(m.bvBytes, 136); // from-obj's writeWithBV patches this afterwards
  dv.setBigUint64(184, 192n, true);

  // ---- structure ----
  for (let l = 0; l < m.lodCount; l += 1) dv.setBigUint64(192 + l * 8, BigInt(lodRecOffs[l]), true);
  let gi = 0;
  for (let l = 0; l < m.lodCount; l += 1) {
    const lod = m.lods[l];
    const ro = lodRecOffs[l];
    out[ro] = lod.groupCount;
    dv.setFloat32(ro + 4, lod.switchDistance, true);
    dv.setBigUint64(ro + 8, BigInt(groupArrOffs[l]), true);
    for (let g = 0; g < lod.groupCount; g += 1) {
      dv.setBigUint64(groupArrOffs[l] + g * 8, BigInt(groupRecOffs[gi + g]), true);
    }
    for (let g = 0; g < lod.groupCount; g += 1) {
      const grp = lod.groups[g];
      const gr = groupRecOffs[gi + g];
      out[gr] = grp.id;
      out[gr + 1] = grp.submeshCount;
      dv.setUint32(gr + 8, grp.vertexCount, true);
      dv.setUint32(gr + 12, grp.alignedIndexCount, true);
      grp.submeshes.forEach((s, si) => {
        const sm = gr + 16 + si * 24;
        dv.setUint32(sm, s.material, true);
        dv.setUint32(sm + 4, s.indexCount, true);
        dv.setUint32(sm + 8, s.indexStart, true);
        dv.setUint32(sm + 12, s.vertexBase, true);
        if (s.tail0 || s.tail1) fail("non-zero submesh tail is not produced by this writer");
      });
    }
    gi += lod.groupCount;
  }

  // ---- middle sections ----
  for (const s of outSections) {
    if (s.kind === "cluster") {
      dv.setBigUint64(s.start, BigInt(m.cluster.byteCount), true);
      dv.setBigUint64(s.start + 8, BigInt(s.start + 16), true);
      out.set(m.cluster.bytes, s.start + 16);
    } else if (s.kind === "slots") {
      m.slots.forEach((v, i) => dv.setUint16(s.start + i * 2, v, true));
    } else if (s.kind === "names") {
      // strings are copied from the original span bytes (keeps interior
      // padding); the pointer slots are re-anchored to the new section start
      const count = m.flags >>> 16;
      const old = m.sections.find(x => x.kind === "names");
      out.set(m.buf.subarray(old.start + count * 8, old.end), s.start + count * 8);
      (old.nameRel || []).forEach((rel, i) => dv.setBigUint64(s.start + i * 8, BigInt(s.start + rel), true));
    } else {
      out.set(m.buf.subarray(s.start, s.end), s.start); // raw/bone/bbox/raw104
    }
  }

  // ---- VB block ----
  dv.setBigUint64(vbOff, BigInt(elemTableOff), true);
  dv.setBigUint64(vbOff + 8, BigInt(vertexDataOff), true);
  dv.setBigUint64(vbOff + 16, BigInt(indexDataOff), true);
  dv.setUint32(vbOff + 32, vertexBytes, true);
  dv.setUint32(vbOff + 36, indexBytes, true);
  // u32@40 = (secondCount << 16) | elementCount (40004 = 4|4<<16 etc.)
  const secondOut = geom
    ? Math.round((m.secondCount / Math.max(1, m.elements.length)) * elements.length)
    : m.secondCount;
  dv.setUint32(vbOff + 40, ((secondOut & 0xffff) << 16) | (elements.length & 0xffff), true);
  dv.setUint32(vbOff + 44, m.vbWord44, true);
  dv.setInt32(vbOff + 48, m.vbWord48, true);
  dv.setInt32(vbOff + 52, -vertexDataOff, true);
  // bytes between the element table and D: replay verbatim (zeros or the _bo
  // meshes' second element table)
  out.set(m.vbExt, elemTableOff + elements.length * 8);

  // ---- element table + streams + indices ----
  let off = 0;
  elements.forEach((e, i) => {
    dv.setUint16(elemTableOff + i * 8, e.type, true);
    dv.setUint16(elemTableOff + i * 8 + 2, e.stride, true);
    dv.setUint32(elemTableOff + i * 8 + 4, off, true);
    off += e.stride * vertexCount;
  });
  if (geom) {
    let vo = vertexDataOff;
    for (const e of elements) {
      const stream = geom.streams.get(e.type);
      assert(stream && stream.length >= e.stride * vertexCount,
        `stream type ${e.type}: ${stream ? stream.length : "missing"} bytes, expected >= ${e.stride * vertexCount}`);
      out.set(stream, vo);
      vo += stream.length; // the last stream may legitimately overrun stride*vertexCount
    }
    out.set(new Uint8Array(geom.indexBuffer.buffer, geom.indexBuffer.byteOffset, geom.indexBuffer.byteLength), indexDataOff);
  } else {
    out.set(m.vertexData, vertexDataOff); // includes the original tail pad
    out.set(m.indexData, indexDataOff);
  }
  out.set(tailAfter, indexDataOff + indexBytes);

  assert(Number(dv.getBigUint64(8, true)) === fileLength, "writer: file length mismatch");
  return out;
}

// write() + recompute of the LOD0 bounding volume from the output's vertices
export function writeWithBV(m) {
  const buf = write(m);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const vbOff = Number(dv.getBigUint64(80, true));
  const elemTableOff = Number(dv.getBigUint64(vbOff, true));
  const vertexDataOff = Number(dv.getBigUint64(vbOff + 8, true));
  // first stream (type 0, stride 12) holds exactly vertexCount positions;
  // the byte-division fallback would overcount when the last stream's tail
  // bytes follow, so prefer the geom stream
  const vertexCount = m._geom
    ? Math.floor(m._geom.streams.get(0).length / 12)
    : m.vertexCount;
  const mn = [Infinity, Infinity, Infinity];
  const mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < vertexCount; i += 1) {
    for (let k = 0; k < 3; k += 1) {
      const v = dv.getFloat32(vertexDataOff + i * 12 + k * 4, true);
      if (v < mn[k]) mn[k] = v;
      if (v > mx[k]) mx[k] = v;
    }
  }
  const c = [(mn[0] + mx[0]) / 2, (mn[1] + mx[1]) / 2, (mn[2] + mx[2]) / 2];
  let r = 0;
  for (let i = 0; i < vertexCount; i += 1) {
    const d = Math.hypot(
      dv.getFloat32(vertexDataOff + i * 12, true) - c[0],
      dv.getFloat32(vertexDataOff + i * 12 + 4, true) - c[1],
      dv.getFloat32(vertexDataOff + i * 12 + 8, true) - c[2]);
    if (d > r) r = d;
  }
  dv.setFloat32(136, c[0], true); dv.setFloat32(140, c[1], true); dv.setFloat32(144, c[2], true);
  dv.setFloat32(148, r, true);
  for (let k = 0; k < 3; k += 1) { dv.setFloat32(152 + k * 4, mn[k], true); dv.setFloat32(168 + k * 4, mx[k], true); }
  dv.setFloat32(164, 1, true); dv.setFloat32(180, 1, true);
  return buf;
}

// ---------------------------------------------------------------------------
// from-obj
// ---------------------------------------------------------------------------

export function fromObj(templateBuf, objText, opts = {}) {
  const m = parse(templateBuf);
  if (m.bonePtr) fail("template has a bone block (skinned); from-obj supports static stage meshes only");
  const obj = parseObj(objText);
  if (obj.faceCount === 0) fail("OBJ has no faces");

  // flatten LOD0 submeshes
  const flat = [];
  m.lods[0].groups.forEach((g, gi) => g.submeshes.forEach((s, si) => flat.push({ g, s, global: flat.length })));

  // map OBJ groups -> submeshes
  const subFaces = new Array(flat.length).fill(null);
  if (opts.matchMaterials) {
    for (const g of obj.groups) {
      const idx = flat.findIndex(f => m.names[m.slots.length ? m.slots[f.s.material] : f.s.material] === g.material);
      if (idx < 0) fail(`OBJ material "${g.material}" matches no template material (have: ${flat.map(f => m.names[m.slots.length ? m.slots[f.s.material] : f.s.material]).join(", ")})`);
      if (subFaces[idx]) fail(`two OBJ groups map to submesh ${idx} ("${m.names[flat[idx].s.material]}")`);
      subFaces[idx] = g.faces;
    }
  } else {
    if (obj.groups.length > flat.length) {
      fail(`OBJ has ${obj.groups.length} material groups but the template LOD0 has ${flat.length} submeshes`);
    }
    obj.groups.forEach((g, i) => { subFaces[i] = g.faces; });
  }

  // ---- vertex interning ----------------------------------------------------
  const hasN = obj.normals.length > 0;
  const hasT = obj.uvs.length > 0;
  const vertices = []; // { pos, normal, uv }
  const tupleIndex = new Map();
  function intern(pos, normal, uv) {
    const key = `${pos[0]},${pos[1]},${pos[2]}|${normal ? normal.map(x => x.toFixed(5)).join(",") : ""}|${uv ? uv.join(",") : ""}`;
    let id = tupleIndex.get(key);
    if (id === undefined) {
      id = vertices.length;
      tupleIndex.set(key, id);
      vertices.push({ pos, normal, uv });
    }
    return id;
  }
  const remapped = subFaces.map(faces => {
    if (!faces) return null;
    return faces.map(tri => {
      const n = hasN ? null : triNormal(obj.positions[tri[0][0]], obj.positions[tri[1][0]], obj.positions[tri[2][0]]);
      return tri.map(corner => {
        const [vi, ti, ni] = corner;
        const normal = hasN ? normalize(obj.normals[ni]) : n;
        const uv = hasT ? obj.uvs[ti] : null;
        return intern(obj.positions[vi], normal, uv);
      });
    });
  });

  // ---- per-submesh vertex lists and index runs -----------------------------
  const localLists = remapped.map(faces => {
    if (!faces) return [];
    const list = [];
    const seen = new Map();
    for (const tri of faces) for (const id of tri) {
      if (!seen.has(id)) { seen.set(id, list.length); list.push(id); }
    }
    return list;
  });
  const indexRuns = remapped.map((faces, si) => {
    if (!faces) return [];
    return faces.flatMap(tri => tri.map(id => localLists[si].indexOf(id)));
  });
  for (const [si, run] of indexRuns.entries()) {
    const mx = Math.max(...run, 0);
    if (mx >= 65536) fail(`submesh ${si} needs ${mx + 1} local vertices; u16 indices overflow`);
  }
  const paddedRuns = indexRuns.map(r => (r.length & 1) ? [...r, 0] : r);
  const lod0NewIndices = paddedRuns.reduce((a, r) => a + r.length, 0);
  const lod0IndexBuffer = new Uint16Array(lod0NewIndices);
  {
    let o = 0;
    for (const r of paddedRuns) { lod0IndexBuffer.set(r, o); o += r.length; }
  }
  const vertexBases = [];
  let vb = 0;
  for (const list of localLists) { vertexBases.push(vb); vb += list.length; }
  const lod0NewVerts = vb;
  const lod0OldVerts = m.lods[0].groups.reduce((a, g) => a + g.vertexCount, 0);
  const lod0OldIndices = m.lods[0].groups.reduce((a, g) => a + g.alignedIndexCount, 0);

  // ---- streams: new LOD0 head + copied higher-LOD tail ----------------------
  const higherVerts = m.vertexCount - lod0OldVerts;
  const newVertexCount = lod0NewVerts + higherVerts;
  const elements = m.elements.map(e => ({ ...e }));
  const streams = new Map();
  const head = type => {
    const e = elements.find(x => x.type === type);
    return e ? new Uint8Array(lod0NewVerts * e.stride) : null;
  };
  {
    const s = head(0);
    const view = new Float32Array(s.buffer);
    let o = 0;
    for (const list of localLists) {
      for (const id of list) {
        const p = vertices[id].pos;
        view[o++] = p[0]; view[o++] = p[1]; view[o++] = p[2];
      }
    }
    streams.set(0, s);
  }
  if (elements.some(e => e.type === 1)) {
    const s = head(1);
    let o = 0;
    for (const list of localLists) {
      for (const id of list) {
        const v = vertices[id];
        const n = v.normal || [0, 0, 1];
        s[o] = snorm8(n[0]); s[o + 1] = snorm8(n[1]); s[o + 2] = snorm8(n[2]); s[o + 3] = 0;
        const t = tangentFor(n);
        s[o + 4] = snorm8(t[0]); s[o + 5] = snorm8(t[1]); s[o + 6] = snorm8(t[2]); s[o + 7] = 1;
        o += 8;
      }
    }
    streams.set(1, s);
  }
  if (elements.some(e => e.type === 2)) {
    const s = head(2);
    const view = new Uint16Array(s.buffer);
    let o = 0;
    for (const list of localLists) {
      for (const id of list) {
        const uv = vertices[id].uv || [0, 0];
        view[o++] = f16bits(uv[0]);
        view[o++] = f16bits(1 - uv[1]); // invert obj-out's flip
      }
    }
    streams.set(2, s);
  }
  for (const t of [3, 5]) {
    if (elements.some(e => e.type === t)) {
      const s = head(t);
      if (t === 5) s.fill(255);
      streams.set(t, s);
    }
  }
  // extra bytes beyond the last stream's stride*vertexCount (sm216/sm206 _bo
  // meshes hold up to thousands of extra bytes in the last stream; roundtrip
  // must replay them) - append the original D..I remainder after the merged
  // last stream.
  const lastElem = elements[elements.length - 1];
  const origStreamEnd = lastElem.offset + m.vertexCount * lastElem.stride;
  const origExtra = Math.max(0, m.vertexBytes - origStreamEnd);
  for (const e of elements) {
    const headBytes = streams.get(e.type);
    const isLast = e === lastElem;
    const extra = isLast ? origExtra : 0;
    const merged = new Uint8Array(newVertexCount * e.stride + extra);
    merged.set(headBytes.subarray(0, lod0NewVerts * e.stride), 0);
    const oldStart = e.offset + lod0OldVerts * e.stride;
    const tailBytes = higherVerts * e.stride;
    merged.set(m.vertexData.subarray(oldStart, oldStart + tailBytes), lod0NewVerts * e.stride);
    if (extra) merged.set(m.vertexData.subarray(origStreamEnd), newVertexCount * e.stride);
    streams.set(e.type, merged);
  }
  const newIndexBuffer = new Uint16Array(lod0NewIndices + (m.indexCount - lod0OldIndices));
  newIndexBuffer.set(lod0IndexBuffer, 0);
  {
    const tail = m.indexData.subarray(lod0OldIndices * 2);
    newIndexBuffer.set(tail.subarray(0, Math.min(tail.length, newIndexBuffer.length - lod0NewIndices)), lod0NewIndices);
  }

  // ---- new LOD structure -----------------------------------------------------
  let idxCursor = 0;
  const newFlat = flat.map((f, i) => {
    const rec = {
      material: f.s.material,
      indexCount: indexRuns[i].length,
      indexStart: idxCursor,
      // an empty submesh (indexCount 0) must still point inside the group's vertex range (mesh.mjs rejects base == vertexCount)
      vertexBase: localLists[i].length === 0 ? Math.max(0, Math.min(vertexBases[i], lod0NewVerts - 1)) : vertexBases[i],
      tail0: 0, tail1: 0,
    };
    idxCursor += indexRuns[i].length + (indexRuns[i].length & 1);
    return { ...f, rec };
  });
  const newLod0Groups = m.lods[0].groups.map(g => {
    const mine = newFlat.filter(f => f.g === g);
    return {
      id: g.id,
      submeshCount: g.submeshCount,
      vertexCount: mine.reduce((a, f) => a + localLists[f.global].length, 0),
      alignedIndexCount: mine.reduce((a, f) => a + f.rec.indexCount + (f.rec.indexCount & 1), 0),
      submeshes: mine.map(f => f.rec),
    };
  });
  const vertShift = lod0NewVerts - lod0OldVerts;
  const idxShift = lod0NewIndices - lod0OldIndices;
  const newLods = [{ groupCount: m.lods[0].groupCount, switchDistance: m.lods[0].switchDistance, groups: newLod0Groups }];
  for (let l = 1; l < m.lods.length; l += 1) {
    const lod = m.lods[l];
    newLods.push({
      groupCount: lod.groupCount,
      switchDistance: lod.switchDistance,
      groups: lod.groups.map(g => ({
        ...g,
        submeshes: g.submeshes.map(s => ({ ...s, indexStart: s.indexStart + idxShift, vertexBase: s.vertexBase + vertShift })),
      })),
    });
  }

  const outModel = {
    ...m,
    lods: newLods,
    _lod0SubmeshCount: flat.length,
    _recomputeBV: true,
    _geom: { elements, vertexCount: newVertexCount, streams, indexBuffer: newIndexBuffer, tailAfterIndices: m.tailAfterIndices },
  };
  return writeWithBV(outModel);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function main(argv) {
  const cmd = argv[0];
  try {
    if (cmd === "info") {
      for (const f of argv.slice(1)) {
        const buf = fs.readFileSync(f);
        const m = parse(buf);
        const parts = m.lods.map((l, i) =>
          `lod${i}:g=${l.groupCount},sd=${l.switchDistance.toFixed(1)},v=${l.groups.reduce((a, g) => a + g.vertexCount, 0)},i=${l.groups.reduce((a, g) => a + g.alignedIndexCount, 0)}`);
        console.log(`${f}: ${buf.length}B v=${m.vertexCount} idx=${m.indexCount} mats=${m.materialCount} ` +
          `[${m.names.join("|")}] ${parts.join(" ")} cluster=${m.cluster ? m.cluster.byteCount : 0}B elem=${m.elements.map(e => `${e.type}x${e.stride}`).join(",")}`);
      }
      return 0;
    }
    if (cmd === "parse") {
      const buf = fs.readFileSync(argv[1]);
      const m = parse(buf);
      const seen = new WeakSet();
      console.log(JSON.stringify(m, (k, v) => {
        if (v instanceof Uint8Array || Buffer.isBuffer(v)) return `<${v.length} bytes>`;
        if (typeof v === "object" && v !== null) {
          if (seen.has(v)) return "[circular]";
          seen.add(v);
        }
        return v;
      }, 1));
      return 0;
    }
    if (cmd === "roundtrip") {
      let bad = 0;
      const files = argv.slice(1);
      for (const f of files) {
        const buf = fs.readFileSync(f);
        let out;
        try { out = write(parse(buf)); } catch (e) { console.log(`ERROR ${f}: ${e.message}`); bad += 1; continue; }
        if (!out.equals(buf)) {
          let d = -1;
          for (let i = 0; i < Math.min(out.length, buf.length); i += 1) if (out[i] !== buf[i]) { d = i; break; }
          console.log(`FAIL ${f} len ${out.length} vs ${buf.length} first diff @${d}`);
          bad += 1;
        }
      }
      console.log(bad === 0 ? `roundtrip OK (${files.length} files)` : `roundtrip FAILURES: ${bad}/${files.length}`);
      return bad === 0 ? 0 : 1;
    }
    if (cmd === "obj-out") {
      const buf = fs.readFileSync(argv[1]);
      fs.writeFileSync(argv[2], objOut(parse(buf)));
      return 0;
    }
    if (cmd === "from-obj") {
      const opts = {};
      const rest = [];
      for (const a of argv.slice(1)) {
        if (a === "--match-materials") opts.matchMaterials = true;
        else rest.push(a);
      }
      const template = fs.readFileSync(rest[0]);
      const obj = fs.readFileSync(rest[1], "utf8");
      const out = fromObj(template, obj, opts);
      fs.writeFileSync(rest[2], out);
      console.log(`wrote ${rest[2]} (${out.length} B)`);
      return 0;
    }
    console.error("usage: stage-mesh.mjs info|parse|roundtrip|obj-out|from-obj ...");
    return 2;
  } catch (e) {
    console.error(e instanceof MeshError ? `error: ${e.message}` : e);
    return 1;
  }
}

if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("stage-mesh.mjs")) {
  process.exitCode = main(process.argv.slice(2));
}
