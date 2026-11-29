#!/usr/bin/env node
// RE Engine MCOL full-file model for Monster Hunter Rise: Sunbreak (PC/Steam).
// parseMcol(buf) -> model; writeMcol(model) -> Buffer. Roundtrip is 100% byte-identical
// on vanilla .mcol.13020 files (verified on m21_normal_Base_ground00 & m31a01).
//
// SPDX-License-Identifier: MIT
//
// True binary layout (verified against vanilla m21 & m31 + live MHR runtime 2026-11-22):
//   The 32-byte outer "MCOL" header wraps an embedded "BVHM" blob starting at BVHM_BASE = 32.
//   EVERY offset inside the BVHM header and inner material table is RELATIVE TO BVHM_BASE (32),
//   whereas the outer MCOL header's outerMatOff (@16) and outer material table pointers are
//   FILE-RELATIVE (relative to byte 0).
//
// Outer MCOL header (file offsets 0..31):
//   0      "MCOL" magic (u32 0x4c4f434d)
//   4      u32 = bvhmSize (byte length of embedded BVHM; bvhmEnd = 32 + bvhmSize)
//   8      u32 = outerMatCount
//   12     u32 = 0
//   16     u64 = outerMatOff = align16(bvhmEnd), file-relative offset to outer material table
//   24     u64 = 0
//
// Embedded BVHM (starts at file offset 32 = BVHM_BASE):
//   32  (+0)   "BVHM" tag (u32 0x4d485642)
//   36  (+4)   u32 = refVertCount = maxReferencedVertexIndex + 1
//   40  (+8)   u64 = triCount (exact triangle count T)
//   48  (+16)  u64 = innerMatCount
//   56  (+24)  u64 = 0
//   64  (+32)  u32 = 0
//   68  (+36)  u32 = bvhBytes = 16 + nodeCount * 32 (= vertAbs - 176)
//   72  (+40)  u64 = bvhOffRel = 144 (-> abs 176)
//   80  (+48)  u64 = vertOffRel (-> vertAbs = 32 + vertOffRel = 192 + nodeCount * 32)
//   88  (+56)  u64 = triOffRel  (-> triAbs  = 32 + triOffRel  = vertAbs + vertCount * 16)
//   96  (+64)  u64 = 0
//   104 (+72)  u64 = matOffRel  (-> matAbs  = 32 + matOffRel  = triAbs + T * 64)
//   112 (+80)  u64 = matOffRel
//   120 (+88)  u64 = matOffRel
//   128 (+96)  u64 = matOffRel
//   136 (+104) u64 = 0
//   144 (+112) Root AABB: f32 min[3], u32 word12, f32 max[3], u32 word28
//   176 (+144) u32 nodeCount = 2*T - 1, u32 words[3] (0, 0, 0)
//   192 (+160) nodeCount * 32 B BVH nodes { f32 min[3], u32 a, f32 max[3], u32 b }
//              internal: a = exclusive end index (root a == nodeCount); leaf: a = 0x80000000 | triIndex (0..T-1)
//   vertAbs    vertCount * 16 B vertices { f32 x, y, z, u32 pad=0 } (0-based, NO bias)
//   triAbs     T * 64 B triangle slots:
//              +0..31  meta: [0, matId, 0xffffffff, 0, 0, 0, 0, 0]
//              +32..63 data: [0, 0, v0, v1, v2, neigh12, neigh20, neigh01] (0-based indices)
//   matAbs     Inner material table: innerMatCount * 16 B { u64 ptrA_rel32, u64 ptrB_rel32 } + UTF-16LE strings
//   bvhmEnd..outerMatOff  zero padding to 16-byte alignment
//   outerMatOff..EOF      Outer material table: outerMatCount * 16 B { u64 ptrA_abs, u64 ptrB_abs } + UTF-16LE strings

import fs from "node:fs";

export const MCOL_MAGIC = 0x4c4f434d; // "MCOL"
export const BVHM_MAGIC = 0x4d485642; // "BVHM"
export const BVHM_BASE = 32;
export const NODE_AREA_OFFSET = 192;
export const NODE_BYTES = 32;
export const SLOT_BYTES = 64;
export const VERTEX_BYTES = 16;
export const LEAF_FLAG_BIT = 0x80000000;
export const NO_NEIGHBOUR = 0xffffffff;
export const INDEX_BIAS = 0;

export class McolError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "McolError";
    this.details = details;
  }
}

function need(pos, length, limit, what) {
  if (pos < 0 || pos + length > limit) {
    throw new McolError(`${what}: ${length} B read at ${pos} runs past the ${limit}-byte buffer`, { pos, length, limit });
  }
}

function hex32(value) {
  return (value >>> 0).toString(16).padStart(8, "0");
}

function readVec3(view, pos, what) {
  const out = [view.getFloat32(pos, true), view.getFloat32(pos + 4, true), view.getFloat32(pos + 8, true)];
  for (let k = 0; k < 3; k += 1) {
    if (!Number.isFinite(out[k])) {
      throw new McolError(`${what}: component ${k} at ${pos + k * 4} is not finite (${out[k]})`, { pos: pos + k * 4 });
    }
  }
  return out;
}

function checkAabb(min, max, what, offset) {
  for (let k = 0; k < 3; k += 1) {
    if (min[k] > max[k]) {
      throw new McolError(`${what}: min[${k}] ${min[k]} > max[${k}] ${max[k]}`, { offset, axis: k });
    }
  }
}

function u64At(view, pos, what) {
  const value = view.getBigUint64(pos, true);
  if (value > 9007199254740991n) {
    throw new McolError(`${what}: u64 at ${pos} is ${value}, outside the safe range`, { pos });
  }
  return Number(value);
}

function readUtf16Z(u8, off) {
  let s = "";
  for (let i = off; i + 1 < u8.length; i += 2) {
    const ch = u8[i] | (u8[i + 1] << 8);
    if (ch === 0) break;
    s += String.fromCharCode(ch);
  }
  return s;
}

// ---------------------------------------------------------------------------
// parse
// ---------------------------------------------------------------------------

export function parseMcol(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const size = u8.byteLength;
  need(0, 192, size, "header");

  const magic = view.getUint32(0, true);
  if (magic !== MCOL_MAGIC) {
    throw new McolError(`magic at 0 is ${hex32(magic)}, expected ${hex32(MCOL_MAGIC)} ("MCOL")`, { pos: 0 });
  }
  const tag = view.getUint32(32, true);
  if (tag !== BVHM_MAGIC) {
    throw new McolError(`tag at 32 is ${hex32(tag)}, expected ${hex32(BVHM_MAGIC)} ("BVHM")`, { pos: 32 });
  }

  const bvhmSize = view.getUint32(4, true);
  const outerMatCount = view.getUint32(8, true);
  const outerMatOff = u64At(view, 16, "outerMatOff");
  const bvhmEnd = BVHM_BASE + bvhmSize;

  const refCountField = view.getUint32(36, true);
  const n = u64At(view, 40, "triangle count");
  if (n < 1) {
    throw new McolError(`triangle count u64@40 is ${n}; a mesh needs at least 1 triangle`, { n });
  }
  const innerMatCount = u64At(view, 48, "innerMatCount");
  const bvhBytes = view.getUint32(68, true);
  const bvhOffRel = u64At(view, 72, "bvhOffRel");
  const vertOffRel = u64At(view, 80, "vertOffRel");
  const triOffRel = u64At(view, 88, "triOffRel");
  const matOffRel = u64At(view, 104, "matOffRel");

  const bvhAbs = BVHM_BASE + bvhOffRel;
  const vertAbs = BVHM_BASE + vertOffRel;
  const triAbs = BVHM_BASE + triOffRel;
  const matAbs = BVHM_BASE + matOffRel;

  const nodeCount = 2 * n - 1;
  const expectVertAbs = NODE_AREA_OFFSET + nodeCount * NODE_BYTES;
  if (vertAbs !== expectVertAbs) {
    throw new McolError(`vertAbs (32 + u64@80) = ${vertAbs}, expected 192 + 32*(2n-1) = ${expectVertAbs} for n = ${n}`, {
      vertAbs,
      expectVertAbs,
    });
  }
  if (bvhBytes !== vertAbs - bvhAbs) {
    throw new McolError(`bvhBytes u32@68 = ${bvhBytes}, expected vertAbs - bvhAbs = ${vertAbs - bvhAbs}`, {
      bvhBytes,
      expected: vertAbs - bvhAbs,
    });
  }
  if (triAbs < vertAbs || (triAbs - vertAbs) % VERTEX_BYTES !== 0) {
    throw new McolError(`triAbs ${triAbs} is not vertAbs (${vertAbs}) + 16*V`, { triAbs, vertAbs });
  }
  const vertexCount = (triAbs - vertAbs) / VERTEX_BYTES;
  const expectMatAbs = triAbs + n * SLOT_BYTES;
  if (matAbs !== expectMatAbs) {
    throw new McolError(`matAbs (32 + u64@104) = ${matAbs}, expected triAbs + 64*n = ${expectMatAbs}`, {
      matAbs,
      expectMatAbs,
    });
  }
  if (bvhmEnd < matAbs || outerMatOff < bvhmEnd || size < outerMatOff) {
    throw new McolError(`section bounds not monotonic: matAbs=${matAbs} bvhmEnd=${bvhmEnd} outerMatOff=${outerMatOff} size=${size}`, {
      matAbs,
      bvhmEnd,
      outerMatOff,
      size,
    });
  }

  const rootMin = readVec3(view, 144, "root min");
  const rootMax = readVec3(view, 160, "root max");
  checkAabb(rootMin, rootMax, "root AABB", 144);
  const root = {
    min: rootMin,
    max: rootMax,
    word12: view.getUint32(156, true),
    word28: view.getUint32(172, true),
    nodeCount: view.getUint32(176, true),
    words: [view.getUint32(180, true), view.getUint32(184, true), view.getUint32(188, true)],
  };
  if (root.nodeCount !== nodeCount) {
    throw new McolError(`root node count u32@176 is ${root.nodeCount}, expected 2n-1 = ${nodeCount}`, {
      nodeCount: root.nodeCount,
      n,
    });
  }

  need(NODE_AREA_OFFSET, nodeCount * NODE_BYTES, size, "BVH nodes");
  const nodes = new Array(nodeCount);
  let leafRefCount = 0;
  for (let i = 0; i < nodeCount; i += 1) {
    const off = NODE_AREA_OFFSET + i * NODE_BYTES;
    const min = readVec3(view, off, `node ${i} min`);
    const a = view.getUint32(off + 12, true);
    const max = readVec3(view, off + 16, `node ${i} max`);
    const b = view.getUint32(off + 28, true);
    checkAabb(min, max, `node ${i}`, off);
    const leaf = (a >>> 31) === 1;
    if (leaf) leafRefCount += 1;
    nodes[i] = { min, max, a, b, leaf, leafId: leaf ? a & 0x7fffffff : -1 };
  }
  if (leafRefCount !== n) {
    throw new McolError(`${leafRefCount} node records carry the leaf flag, expected n = ${n}`, {
      leafRefCount,
      n,
    });
  }

  need(vertAbs, vertexCount * VERTEX_BYTES, size, "vertex region");
  const vertices = new Array(vertexCount);
  for (let i = 0; i < vertexCount; i += 1) {
    const off = vertAbs + i * VERTEX_BYTES;
    vertices[i] = {
      x: view.getFloat32(off, true),
      y: view.getFloat32(off + 4, true),
      z: view.getFloat32(off + 8, true),
      pad: view.getUint32(off + 12, true),
    };
  }

  need(triAbs, n * SLOT_BYTES, size, "triangle slot region");
  const slots = new Array(n);
  for (let j = 0; j < n; j += 1) {
    const off = triAbs + j * SLOT_BYTES;
    const metaBytes = u8.slice(off, off + 32);
    const dataBytes = u8.slice(off + 32, off + 64);
    const mdv = new DataView(metaBytes.buffer, metaBytes.byteOffset, 32);
    const ddv = new DataView(dataBytes.buffer, dataBytes.byteOffset, 32);
    const meta = [
      mdv.getUint32(0, true), mdv.getUint32(4, true), mdv.getUint32(8, true), mdv.getUint32(12, true),
      mdv.getUint32(16, true), mdv.getUint32(20, true), mdv.getUint32(24, true), mdv.getUint32(28, true),
    ];
    const words = [
      ddv.getUint32(0, true), ddv.getUint32(4, true), ddv.getUint32(8, true), ddv.getUint32(12, true),
      ddv.getUint32(16, true), ddv.getUint32(20, true), ddv.getUint32(24, true), ddv.getUint32(28, true),
    ];
    slots[j] = {
      matId: meta[1],
      meta,
      words,
      raw: { meta: metaBytes, data: dataBytes },
    };
  }

  // Inner material table (matAbs..bvhmEnd)
  const innerPtrBytes = innerMatCount * 16;
  need(matAbs, innerPtrBytes, bvhmEnd, "inner material pointer table");
  const materials = [];
  for (let i = 0; i < innerMatCount; i += 1) {
    const pA = u64At(view, matAbs + i * 16, `innerMat[${i}].pA`);
    const pB = u64At(view, matAbs + i * 16 + 8, `innerMat[${i}].pB`);
    const absA = BVHM_BASE + pA;
    const absB = BVHM_BASE + pB;
    materials.push({
      relA: absA - matAbs,
      relB: absB - matAbs,
      nameA: absA >= matAbs && absA < bvhmEnd ? readUtf16Z(u8, absA) : "",
      nameB: absB >= matAbs && absB < bvhmEnd ? readUtf16Z(u8, absB) : "",
    });
  }
  const innerMatStrings = u8.slice(matAbs + innerPtrBytes, bvhmEnd);
  const alignPad = u8.slice(bvhmEnd, outerMatOff);

  // Outer material table (outerMatOff..size)
  const outerPtrBytes = outerMatCount * 16;
  need(outerMatOff, outerPtrBytes, size, "outer material pointer table");
  const outerMaterials = [];
  for (let i = 0; i < outerMatCount; i += 1) {
    const oA = u64At(view, outerMatOff + i * 16, `outerMat[${i}].oA`);
    const oB = u64At(view, outerMatOff + i * 16 + 8, `outerMat[${i}].oB`);
    outerMaterials.push({
      relA: oA - outerMatOff,
      relB: oB - outerMatOff,
    });
  }
  const outerMatStrings = u8.slice(outerMatOff + outerPtrBytes, size);

  const headerWords = {
    word12: view.getUint32(12, true),
    word24: u64At(view, 24, "word24"),
    word56: u64At(view, 56, "word56"),
    word64: view.getUint32(64, true),
    word72: bvhOffRel,
    word96: u64At(view, 96, "word96"),
    word136: u64At(view, 136, "word136"),
    p112Delta: u64At(view, 112, "word112") - matOffRel,
    p120Delta: u64At(view, 120, "word120") - matOffRel,
    p128Delta: u64At(view, 128, "word128") - matOffRel,
  };

  return {
    size,
    headerWords,
    n,
    refCountField,
    root,
    nodes,
    vertices,
    slots,
    materials,
    innerMatStrings,
    alignPad,
    outerMaterials,
    outerMatStrings,
  };
}

// ---------------------------------------------------------------------------
// write
// ---------------------------------------------------------------------------

export function writeMcol(model) {
  const {
    headerWords = {},
    n,
    refCountField,
    root,
    nodes,
    vertices,
    slots,
    materials = [],
    innerMatStrings = Buffer.alloc(0),
    outerMaterials = materials,
    outerMatStrings = innerMatStrings,
  } = model;

  if (slots.length !== n) {
    throw new McolError(`model is inconsistent: n = ${n}, slots = ${slots.length}`, { n, slots: slots.length });
  }
  const nodeCount = 2 * n - 1;
  if (nodes.length !== nodeCount) {
    throw new McolError(`model has ${nodes.length} node records, expected 2n-1 = ${nodeCount}`, {
      got: nodes.length,
      want: nodeCount,
    });
  }

  const bvhOffRel = headerWords.word72 ?? 144;
  const bvhAbs = BVHM_BASE + bvhOffRel; // 176
  const vertAbs = NODE_AREA_OFFSET + nodeCount * NODE_BYTES;
  const bvhBytes = vertAbs - bvhAbs;
  const triAbs = vertAbs + vertices.length * VERTEX_BYTES;
  const matAbs = triAbs + n * SLOT_BYTES;

  const innerMatCount = materials.length;
  const outerMatCount = outerMaterials.length;
  const innerTableLen = innerMatCount * 16 + innerMatStrings.length;
  const bvhmEnd = matAbs + innerTableLen;
  const bvhmSize = bvhmEnd - BVHM_BASE;
  const outerMatOff = (bvhmEnd + 15) & ~15;
  const outerTableLen = outerMatCount * 16 + outerMatStrings.length;
  const size = outerMatOff + outerTableLen;

  const vertOffRel = vertAbs - BVHM_BASE;
  const triOffRel = triAbs - BVHM_BASE;
  const matOffRel = matAbs - BVHM_BASE;

  const out = Buffer.alloc(size);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // Outer 32-byte MCOL header
  view.setUint32(0, MCOL_MAGIC, true);
  view.setUint32(4, bvhmSize, true);
  view.setUint32(8, outerMatCount, true);
  view.setUint32(12, headerWords.word12 ?? 0, true);
  view.setBigUint64(16, BigInt(outerMatOff), true);
  view.setBigUint64(24, BigInt(headerWords.word24 ?? 0), true);

  // Embedded BVHM header (relative to BVHM_BASE = 32)
  view.setUint32(32, BVHM_MAGIC, true);
  view.setUint32(36, refCountField, true);
  view.setBigUint64(40, BigInt(n), true);
  view.setBigUint64(48, BigInt(innerMatCount), true);
  view.setBigUint64(56, BigInt(headerWords.word56 ?? 0), true);
  view.setUint32(64, headerWords.word64 ?? 0, true);
  view.setUint32(68, bvhBytes, true);
  view.setBigUint64(72, BigInt(bvhOffRel), true);
  view.setBigUint64(80, BigInt(vertOffRel), true);
  view.setBigUint64(88, BigInt(triOffRel), true);
  view.setBigUint64(96, BigInt(headerWords.word96 ?? 0), true);
  view.setBigUint64(104, BigInt(matOffRel), true);
  view.setBigUint64(112, BigInt(matOffRel + (headerWords.p112Delta ?? 0)), true);
  view.setBigUint64(120, BigInt(matOffRel + (headerWords.p120Delta ?? 0)), true);
  view.setBigUint64(128, BigInt(matOffRel + (headerWords.p128Delta ?? 0)), true);
  view.setBigUint64(136, BigInt(headerWords.word136 ?? 0), true);

  // Root AABB + nodeCount
  for (let k = 0; k < 3; k += 1) {
    view.setFloat32(144 + k * 4, root.min[k], true);
    view.setFloat32(160 + k * 4, root.max[k], true);
  }
  view.setUint32(156, root.word12 ?? 0, true);
  view.setUint32(172, root.word28 ?? 0, true);
  view.setUint32(176, nodeCount, true);
  view.setUint32(180, root.words?.[0] ?? 0, true);
  view.setUint32(184, root.words?.[1] ?? 0, true);
  view.setUint32(188, root.words?.[2] ?? 0, true);

  // BVH nodes (2*n - 1)
  nodes.forEach((node, i) => {
    const off = NODE_AREA_OFFSET + i * NODE_BYTES;
    for (let k = 0; k < 3; k += 1) {
      view.setFloat32(off + k * 4, node.min[k], true);
      view.setFloat32(off + 16 + k * 4, node.max[k], true);
    }
    view.setUint32(off + 12, node.a >>> 0, true);
    view.setUint32(off + 28, node.b ?? 0, true);
  });

  // Vertex pool
  vertices.forEach((v, i) => {
    const off = vertAbs + i * VERTEX_BYTES;
    view.setFloat32(off, v.x, true);
    view.setFloat32(off + 4, v.y, true);
    view.setFloat32(off + 8, v.z, true);
    view.setUint32(off + 12, (v.pad ?? 0) >>> 0, true);
  });

  // Triangle slots (n * 64 B: 32 B meta + 32 B indices/neighbours)
  slots.forEach((slot, j) => {
    const off = triAbs + j * SLOT_BYTES;
    if (slot.raw && slot.raw.meta?.length === 32 && slot.raw.data?.length === 32) {
      Buffer.from(slot.raw.meta).copy(out, off);
      Buffer.from(slot.raw.data).copy(out, off + 32);
      return;
    }
    const meta = slot.meta ?? [0, slot.matId ?? 0, NO_NEIGHBOUR, 0, 0, 0, 0, 0];
    const w = slot.words;
    if (!w || w.length !== 8) {
      throw new McolError(`slot ${j} has neither raw bytes nor 8 data words`, { slot: j });
    }
    for (let k = 0; k < 8; k += 1) {
      view.setUint32(off + k * 4, meta[k] >>> 0, true);
      view.setUint32(off + 32 + k * 4, w[k] >>> 0, true);
    }
  });

  // Inner material table (pointers relative to BVHM_BASE = 32)
  for (let i = 0; i < innerMatCount; i += 1) {
    view.setBigUint64(matAbs + i * 16, BigInt(matOffRel + materials[i].relA), true);
    view.setBigUint64(matAbs + i * 16 + 8, BigInt(matOffRel + materials[i].relB), true);
  }
  Buffer.from(innerMatStrings).copy(out, matAbs + innerMatCount * 16);

  // Outer material table (pointers file-relative to byte 0)
  for (let i = 0; i < outerMatCount; i += 1) {
    view.setBigUint64(outerMatOff + i * 16, BigInt(outerMatOff + outerMaterials[i].relA), true);
    view.setBigUint64(outerMatOff + i * 16 + 8, BigInt(outerMatOff + outerMaterials[i].relB), true);
  }
  Buffer.from(outerMatStrings).copy(out, outerMatOff + outerMatCount * 16);

  return out;
}

// ---------------------------------------------------------------------------
// Geometry accessors (0-based, zero index bias)
// ---------------------------------------------------------------------------

export function positions(model) {
  return model.vertices.map((v) => [v.x, v.y, v.z]);
}

export function resolveIndex(model, word) {
  const i = (word >>> 0) + INDEX_BIAS;
  return i < model.vertices.length ? i : -1;
}

export function triangleOfSlot(model, slot) {
  if (slot < 0 || slot >= model.n) return null;
  const w = model.slots[slot].words;
  const ids = [resolveIndex(model, w[2]), resolveIndex(model, w[3]), resolveIndex(model, w[4])];
  if (ids.some((i) => i < 0)) return null;
  return ids;
}

export function triangles(model) {
  const out = new Array(model.n);
  for (let j = 0; j < model.n; j += 1) {
    const t = triangleOfSlot(model, j);
    if (!t) {
      throw new McolError(`slot ${j} has out-of-range vertex words ${JSON.stringify(model.slots[j].words.slice(2, 5))}`, { slot: j });
    }
    out[j] = t;
  }
  return out;
}

export function leaves(model) {
  const pos = positions(model);
  return model.nodes.filter((nd) => nd.leaf).map((nd) => {
    const triangle = nd.leafId < model.n ? triangleOfSlot(model, nd.leafId) : null;
    return {
      id: nd.leafId,
      slot: nd.leafId,
      min: nd.min,
      max: nd.max,
      triangle,
      points: triangle ? triangle.map((i) => pos[i]) : null,
    };
  });
}

export function missingLeafIds(model) {
  const present = new Set(model.nodes.filter((nd) => nd.leaf).map((nd) => nd.leafId));
  const out = [];
  for (let k = 0; k < model.n; k += 1) if (!present.has(k)) out.push(k);
  return out;
}

export function neighbourWords(model, slot) {
  const w = model.slots[slot].words;
  return { edge12: w[5] >>> 0, edge20: w[6] >>> 0, edge01: w[7] >>> 0 };
}

export function toObj(model, { name = "mcol", mtl = null } = {}) {
  const pos = positions(model);
  const tris = triangles(model);
  const lines = [`# ${name}: ${pos.length} positions, ${tris.length} triangles (MCOL)`];
  if (mtl) lines.push(`mtllib ${mtl}`);
  if (mtl) lines.push(`usemtl ${name}`);
  for (const p of pos) lines.push(`v ${fmt(p[0])} ${fmt(p[1])} ${fmt(p[2])}`);
  for (const t of tris) lines.push(`f ${t[0] + 1} ${t[1] + 1} ${t[2] + 1}`);
  return lines.join("\n") + "\n";
}

function fmt(x) {
  return Number.isInteger(x) ? String(x) : x.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function run(argv) {
  const [cmd, file, out] = argv;
  if (!cmd || !file) {
    console.error("usage: node mcol-model.mjs parse|roundtrip|obj|info <file.mcol.N> [out]");
    process.exitCode = 2;
    return;
  }
  const buf = fs.readFileSync(file);
  const model = parseMcol(buf);
  if (cmd === "parse" || cmd === "info") {
    const tris = triangles(model);
    const ls = leaves(model);
    console.log(JSON.stringify({
      file,
      size: model.size,
      n: model.n,
      positions: positions(model).length,
      pool: model.vertices.length,
      triangles: tris.length,
      leaves: ls.length,
      staleLeaves: ls.filter((l) => l.triangle === null).map((l) => l.id),
      missingLeafIds: missingLeafIds(model),
      refCountField: model.refCountField,
      materials: model.materials.length,
      rootMin: model.root.min,
      rootMax: model.root.max,
    }));
    return;
  }
  if (cmd === "roundtrip") {
    const written = writeMcol(model);
    const same = Buffer.compare(buf, written) === 0;
    if (out) fs.writeFileSync(out, written);
    console.log(JSON.stringify({ file, out: out ?? null, byteIdentical: same, size: written.length }));
    if (!same) process.exitCode = 1;
    return;
  }
  if (cmd === "obj") {
    const text = toObj(model, { name: file.split(/[\\/]/).pop() });
    if (out) fs.writeFileSync(out, text);
    else process.stdout.write(text);
    console.log(JSON.stringify({ obj: out ?? null, bytes: text.length }));
    return;
  }
  console.error(`unknown command ${cmd}`);
  process.exitCode = 2;
}

if (process.argv[1] && process.argv[1].endsWith("mcol-model.mjs")) {
  run(process.argv.slice(2));
}
