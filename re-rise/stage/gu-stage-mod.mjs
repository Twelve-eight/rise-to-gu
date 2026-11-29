#!/usr/bin/env node
// MHGU stage MOD v212 decoder + exporter (Switch, little endian).
//
// Independent re-implementation (does not import MHGU/tools/mhgu/mod.mjs). Facts, oracles and the
// per-format layout table are documented in G:/tmp/SE/GuStageMod.md; every claim there cites the
// probe script + numbers that established it.
//
// Differences from the shared reader that matter for STAGE files:
//   1. material index = (u32@+4 >> 12) & 0xfff  (the shared reader's `(u16>>12)|(u8@6<<4)` agrees
//      for indices < 32 but the doc's "u8@6 = material" is wrong for stage materials >= 16).
//   2. vertex stride is u8@+10 (24 for the terrain format). The shared reader's FLOAT_POSITION set
//      lacks the terrain formats, so it decodes their f32 positions as quantised u16 -> garbage.
//   3. attribute decoding (normal / uv / colour) is implemented for all 8 stage formats below.
//   4. mesh vertex address = vertexOffset + u32@+16 + vertexNumber * stride (indices are global
//      vertex numbers across the file; 0xFFFF restarts a strip).
//
// CLI:
//   node gu-stage-mod.mjs info  <mod> [--json]
//   node gu-stage-mod.mjs obj   <mod> <out.obj> [--mtl <out.mtl>] [--mrl <file.2749c8a8>] [--scale=0.01] [--lod=255] [--col]
//                               (--mrl attaches the GU texture name of every material; --col adds non-standard `vc` lines)
//   node gu-stage-mod.mjs tris  <mod> <out.json> [--scale=0.01] [--within=<m>] [--centre=<x>,<z>] [--skip=<regex>]
//                               (JSON = {name, unit:'metre', triangles:[[[x,y,z] x3]...]}, the shape mcol-build reads)
//   node gu-stage-mod.mjs survey <arc|dir|mod> ... [--out <tsv>] [--formats <tsv>] [--samples=24]
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

export const MAGIC = 'MOD\0';
export const VERSION = 212;
export const ARC_MAGIC = 'ARC\0';
export const ARC_ENTRY = 80;
export const MOD_TYPE_HASH = 0x58a15856;
const MESH_SIZE = 48, BONE_SIZE = 24, MAT_NAME_SIZE = 128, GROUP_SIZE = 32;

// ---------------------------------------------------------------------------------------------
// Per-format vertex layouts. `off`/`stride` are in bytes; `pos: 'f32x3'` = 3 little-endian f32,
// `pos: 'u16cube'` = 3 u16 quantised inside the header cube (bboxMin + raw*Q, see quantScale()).
// Every entry below was established by oracle in G:/tmp/SE/GuStageMod.md (survey/regress output).
export const FORMATS = {
  '207d603b': { // stage terrain + most props (u32 LE at mesh+20; byte order 3b 60 7d 20)
    stride: 24, pos: ['f32x3', 0], nrm: ['u10_10_10', 12], uv: ['f16x2', 16], col: ['u8x4', 20],
    colScale: 127, confidence: 'verified', note: 'main stage format: pos f32 | normal 10-10-10 | uv 2xf16 | colour RGBA8 (RGB <= 127)',
  },
  '49b4f02d': {
    stride: 28, pos: ['f32x3', 0], nrm: ['s8x4', 12], uv: ['f16x2', 20], col: ['u8x4', 24],
    colScale: 127, unknown: [[16, 4]], confidence: 'verified', note: 'prop format: pos f32 | normal 4xs8 | ?@16 | uv 2xf16 | colour',
  },
  '5e7f2030': {
    stride: 28, pos: ['f32x3', 0], nrm: ['s8x4', 12], uv: ['f16x2', 20], col: null,
    unknown: [[16, 4], [24, 4]], confidence: 'partial', note: 'pos f32 | normal 4xs8 | filler@16 | uv 2xf16 | ?@24 (NOT colour: alpha never 255, bytes reach 254)',
  },
  '9399c037': {
    stride: 32, pos: ['f32x3', 0], nrm: ['s8x4', 12], uv: ['f16x2', 20], col: ['u8x4', 28],
    colScale: 127, unknown: [[16, 4], [24, 4]], confidence: 'partial', note: 'pos f32 | normal 4xs8 | ?@16 | uv 2xf16 | ?@24 | colour',
  },
  'b6681038': {
    stride: 36, pos: ['f32x3', 0], nrm: ['s8x4', 12], uv: ['f16x2', 20], col: ['u8x4', 28],
    colScale: 127, unknown: [[16, 4], [24, 4]], confidence: 'partial', note: 'pos f32 | normal 4xs8 | filler@16 | uv 2xf16 | filler@24 | colour',
  },
  '926fd032': {
    stride: 32, pos: ['f32x3', 0], nrm: ['s8x4', 12], uv: ['f16x2', 20], col: ['u8x4', 28],
    colScale: 127, unknown: [[16, 4], [24, 4]], confidence: 'partial', note: 'sky/backdrop: pos f32 | normal 4xs8 | filler@16 | uv 2xf16 | ?@24 | colour RGBA8 (alpha varies 89%..100%)',
  },
  'a14e0040': {
    stride: 28, pos: ['f32x3', 0], nrm: ['u10_10_10', 12], uv: ['f16x2', 16], col: ['u8x4', 24],
    colScale: 127, unknown: [[20, 4]], confidence: 'partial', note: 'pos f32 | normal 10-10-10 | uv 2xf16 | ?@20 | colour',
  },
  'a7d7d03a': {
    stride: 20, pos: ['f32x3', 0], nrm: ['u10_10_10', 12], uv: null, col: null,
    unknown: [[16, 4]], confidence: 'partial', note: 'side-mod mesh: pos f32 | normal 10-10-10 | filler@16 (no uv)',
  },
};
export const FILLER_U32 = 0x7f494949; // constant slot value seen in several formats (see report)

export const formatKey = mesh => (mesh.format >>> 0).toString(16).padStart(8, '0');
export const layoutFor = mesh => FORMATS[formatKey(mesh)] ?? null;

// ---------------------------------------------------------------------------------------------
// .arc container (romfs) - minimal reader, only what a stage survey needs.
export function parseArc(buf, label = '<arc>') {
  if (buf.toString('latin1', 0, 4) !== ARC_MAGIC) throw new Error(`${label}: not an ARC container`);
  const version = buf.readUInt16LE(4), count = buf.readUInt16LE(6);
  if (version !== 0x11) throw new Error(`${label}: arc version 0x${version.toString(16)} (expected 0x0011)`);
  const entries = [];
  for (let i = 0; i < count; i++) {
    const base = 0x0c + i * ARC_ENTRY;
    const raw = buf.toString('latin1', base, base + 64);
    const nul = raw.indexOf('\0');
    entries.push({
      index: i, name: nul < 0 ? raw : raw.slice(0, nul),
      typeHash: buf.readUInt32LE(base + 64), csize: buf.readUInt32LE(base + 68),
      size: buf.readUInt32LE(base + 72) & 0x1fffffff, offset: buf.readUInt32LE(base + 76),
    });
  }
  return { version, count, entries };
}
export function inflateArcEntry(buf, entry, label = '<arc>') {
  if (!entry.csize) return Buffer.alloc(0);
  const end = entry.offset + entry.csize;
  if (end > buf.length) throw new Error(`${label}: ${entry.name}: payload 0x${entry.offset.toString(16)}+${entry.csize} past EOF ${buf.length}`);
  const out = zlib.inflateSync(buf.subarray(entry.offset, end));
  if (out.length !== entry.size) throw new Error(`${label}: ${entry.name}: inflated ${out.length} B, header says ${entry.size} B`);
  return out;
}

// ---------------------------------------------------------------------------------------------
export function readMod(buf, label = '<buffer>') {
  if (buf.toString('latin1', 0, 4) !== MAGIC) throw new Error(`${label}: not a MOD file`);
  const version = buf[4];
  if (version !== VERSION) throw new Error(`${label}: MOD version ${version}, expected ${VERSION}`);
  const u8 = o => buf[o], u16 = o => buf.readUInt16LE(o), u32 = o => buf.readUInt32LE(o), f32 = o => buf.readFloatLE(o);
  const h = {
    version, boneCount: u16(6), meshCount: u8(8) | (u8(9) << 8), materialCount: u16(10),
    vertexCount: u32(12), faceCount: u32(20), vertexBufferSize: u32(24), groupCount: u32(32),
    boneOffset: u32(36), groupOffset: u32(40), materialOffset: u32(44), meshOffset: u32(48),
    vertexOffset: u32(52), faceOffset: u32(56), eofOffset: u32(60),
    bboxMin: [f32(80), f32(84), f32(88)], bboxMax: [f32(96), f32(100), f32(104)],
    u32_112: u32(112), u32_116: u32(116),
  };
  // Quantised positions (formats without f32 positions) live in a cube anchored at bboxMin whose
  // edge is the largest bbox extent (MHGU/docs/reference/formats/mod.md).
  h.quantScale = (Math.max(...h.bboxMax) - Math.min(...h.bboxMin)) / 32767;
  const materials = [];
  for (let i = 0; i < h.materialCount; i++) {
    const o = h.materialOffset + i * MAT_NAME_SIZE;
    materials.push(buf.toString('latin1', o, o + MAT_NAME_SIZE).replace(/\0.*$/s, ''));
  }
  const groups = [];
  for (let i = 0; i < h.groupCount; i++) {
    const o = h.groupOffset + i * GROUP_SIZE;
    groups.push({ id: u32(o), bbox: [f32(o + 16), f32(o + 20), f32(o + 24), f32(o + 28)] });
  }
  const bones = [];
  for (let i = 0; i < h.boneCount; i++) {
    const o = h.boneOffset + i * BONE_SIZE;
    bones.push({ id: u8(o), parent: u8(o + 1), mirror: u8(o + 2), length: f32(o + 8), offset: [f32(o + 12), f32(o + 16), f32(o + 20)] });
  }
  const meshes = [];
  for (let i = 0; i < h.meshCount; i++) {
    const o = h.meshOffset + i * MESH_SIZE;
    meshes.push({
      index: i, vertexCount: u16(o + 2),
      material: (u32(o + 4) >>> 12) & 0xfff, group: u32(o + 4) & 0xfff,
      lod: u8(o + 7), stride: u8(o + 10), attrCount: u8(o + 11),
      vertexStart: u32(o + 12), vertexBase: u32(o + 16), format: u32(o + 20),
      indexStart: u32(o + 24), indexCount: u32(o + 28),
      boneRemapCount: u8(o + 37), minIndex: u16(o + 40), maxIndex: u16(o + 42),
      id: u16(o + 38), flag0: u16(o + 0), flag8: u16(o + 8),
    });
  }
  return { header: h, materials, groups, bones, meshes };
}

export function meshTriangles(buf, mod, mesh) {
  const tris = [];
  let strip = [];
  const flush = () => {
    for (let k = 0; k + 2 < strip.length; k++) {
      const [a, b, c] = k & 1 ? [strip[k + 1], strip[k], strip[k + 2]] : [strip[k], strip[k + 1], strip[k + 2]];
      if (a !== b && b !== c && a !== c) tris.push([a, b, c]);
    }
    strip = [];
  };
  const base = mod.header.faceOffset + mesh.indexStart * 2;
  for (let k = 0; k < mesh.indexCount; k++) {
    const v = buf.readUInt16LE(base + k * 2);
    if (v === 0xffff) flush(); else strip.push(v);
  }
  flush();
  return tris;
}

const SN10 = v => v / 511.5 - 1; // 10-bit signed normal component
const HALF = h => { const s = (h >> 15) & 1, e = (h >> 10) & 0x1f, m = h & 0x3ff; if (e === 0) return (s ? -1 : 1) * m * Math.pow(2, -24); if (e === 31) return NaN; return (s ? -1 : 1) * (1 + m / 1024) * Math.pow(2, e - 15); };
export const f16 = HALF;

// Decoded vertex. Attributes absent from the layout are null. Colour is scaled to 0..1.
export function decodeVertex(buf, mod, mesh, v) {
  const lay = layoutFor(mesh);
  const off = mod.header.vertexOffset + mesh.vertexBase + v * mesh.stride;
  let pos;
  if (lay && lay.pos[0] === 'f32x3') pos = [buf.readFloatLE(off), buf.readFloatLE(off + 4), buf.readFloatLE(off + 8)];
  else if (lay && lay.pos[0] === 'u16cube') { const q = mod.header.quantScale, b = mod.header.bboxMin; pos = [0, 1, 2].map(k => b[k] + buf.readUInt16LE(off + lay.pos[1] + 2 * k) * q); }
  else pos = [buf.readFloatLE(off), buf.readFloatLE(off + 4), buf.readFloatLE(off + 8)]; // default assumption
  const out = { pos, nrm: null, uv: null, col: null };
  if (!lay) return out;
  if (lay.nrm) {
    const o = off + lay.nrm[1];
    if (lay.nrm[0] === 'u10_10_10') { const w = buf.readUInt32LE(o); out.nrm = [w & 1023, (w >>> 10) & 1023, (w >>> 20) & 1023].map(SN10); }
    else if (lay.nrm[0] === 's8x4') { const n = [buf.readInt8(o), buf.readInt8(o + 1), buf.readInt8(o + 2)]; out.nrm = n.map(t => t / 127); out.tangentSign = buf.readInt8(o + 3); }
  }
  if (lay.uv) { const o = off + lay.uv[1]; out.uv = [HALF(buf.readUInt16LE(o)), HALF(buf.readUInt16LE(o + 2))]; }
  if (lay.col) { const o = off + lay.col[1]; const s = lay.colScale || 255; out.col = [buf[o] / s, buf[o + 1] / s, buf[o + 2] / s, buf[o + 3] / 255]; out.colRaw = [buf[o], buf[o + 1], buf[o + 2], buf[o + 3]]; }
  return out;
}

// ---------------------------------------------------------------------------------------------
// MRL v34 (materials). Needed only to attach texture names to OBJ materials.
// Layout (MHGU/docs/reference/formats/mrl.md): header 28 B, texture table 76 B/entry
// (path char[64] at +12, no extension), material description 60 B/entry
// (name hash at +4, block size +8, resource count = u32@+24 & 0xfff, block offset +52).
// Material name hash = ~crc32(ASCII) kept at full width (verified 4/4 on m19a00d).
export const mrlNameHash = name => (~zlib.crc32(name)) >>> 0;

export function parseMrl(buf, label = '<mrl>') {
  if (buf.toString('latin1', 0, 4) !== 'MRL\0') throw new Error(`${label}: not an MRL file`);
  const u32 = o => buf.readUInt32LE(o);
  const texCount = u32(12), texOff = u32(20), matCount = u32(8), matOff = u32(24);
  const textures = [];
  for (let i = 0; i < texCount; i++) {
    const o = texOff + i * 76;
    textures.push({ type: u32(o), path: buf.toString('latin1', o + 12, o + 76).replace(/\0.*$/s, '') });
  }
  const materials = [];
  for (let i = 0; i < matCount; i++) {
    const o = matOff + i * 60;
    const nameHash = u32(o + 4), resCount = u32(o + 24) & 0xfff, blockOff = u32(o + 52), blockSize = u32(o + 8);
    const slots = [];
    for (let k = 0; k < resCount; k++) {
      const e = blockOff + k * 12, kind = buf[e] & 0xf;
      if (kind !== 3) continue;
      const idx = u32(e + 4);
      slots.push({ slotHash: u32(e + 8), path: idx ? textures[idx - 1]?.path ?? null : null });
    }
    materials.push({ nameHash, slotHash0x: slots, blockOff, blockSize });
  }
  return { textures, materials, byHash: new Map(materials.map(m => [m.nameHash, m])) };
}
export const BASE_MAP_SLOT = 0xcd06f371; // the single type-3 slot every stage material binds (m19a00d: 21/21)

// ---------------------------------------------------------------------------------------------
// Oracles. Each is independent of the decode it judges:
//   posInside  - decoded position inside the header bbox (a decode error escapes it)
//   nrmUnit    - |decoded normal| == 1 (encoding self-check; quantisation allows 1%)
//   nrmDot     - |dot(decoded normal, geometric face normal)| computed from positions only
//   uvCv       - coefficient of variation of (max uv edge / max 3d edge) inside one mesh; a
//                correct uv decode gives near-constant texel density (low cv)
//   colAlpha   - fraction of vertices whose colour byte 3 is 0xff
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm3 = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

export function positionOracle(buf, mod, mesh, { strideStride = 1, baseMode = 'vertexBase' } = {}) {
  const h = mod.header;
  const diag = Math.hypot(h.bboxMax[0] - h.bboxMin[0], h.bboxMax[1] - h.bboxMin[1], h.bboxMax[2] - h.bboxMin[2]) || 1;
  const eps = diag * 1e-5;
  const base = baseMode === 'vertexBase' ? mesh.vertexBase : mesh.vertexStart * mesh.stride;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  let n = 0, inside = 0, nonFinite = 0;
  for (let v = mesh.minIndex; v <= mesh.maxIndex; v += strideStride) {
    const off = h.vertexOffset + base + v * mesh.stride;
    if (off + 12 > buf.length) { nonFinite++; continue; }
    const p = [buf.readFloatLE(off), buf.readFloatLE(off + 4), buf.readFloatLE(off + 8)];
    if (!p.every(Number.isFinite)) { nonFinite++; continue; }
    n++;
    for (let k = 0; k < 3; k++) { if (p[k] < lo[k]) lo[k] = p[k]; if (p[k] > hi[k]) hi[k] = p[k]; }
    if (p.every((x, k) => x >= h.bboxMin[k] - eps && x <= h.bboxMax[k] + eps)) inside++;
  }
  return { n, inside: n ? inside / n : 0, nonFinite, lo, hi };
}

export function attributeOracle(buf, mod, mesh, maxTris = 1200) {
  const tris = meshTriangles(buf, mod, mesh);
  const step = Math.max(1, Math.floor(tris.length / maxTris));
  const smp = tris.filter((_, k) => k % step === 0);
  const P = v => { const o = mod.header.vertexOffset + mesh.vertexBase + v * mesh.stride; return [buf.readFloatLE(o), buf.readFloatLE(o + 4), buf.readFloatLE(o + 8)]; };
  let nrmLen = [], nrmDot = [], uvRatio = [], colA = 0, colN = 0, colMax = [0, 0, 0];
  for (const [a, b, c] of smp) {
    const pa = P(a), pb = P(b), pc = P(c);
    const fa = norm3(cross(sub(pb, pa), sub(pc, pa)));
    for (const v of [a, b, c]) {
      const d = decodeVertex(buf, mod, mesh, v);
      if (d.nrm && d.nrm.every(Number.isFinite)) { nrmLen.push(Math.hypot(d.nrm[0], d.nrm[1], d.nrm[2])); nrmDot.push(Math.abs(dot(norm3(d.nrm), fa))); }
      if (d.colRaw) { colN++; if (d.colRaw[3] === 255) colA++; for (let k = 0; k < 3; k++) colMax[k] = Math.max(colMax[k], d.colRaw[k]); }
    }
    if (mesh.stride >= 4) {
      const uvs = [a, b, c].map(v => { const o = mod.header.vertexOffset + mesh.vertexBase + v * mesh.stride; const lay = layoutFor(mesh); return lay && lay.uv ? [HALF(buf.readUInt16LE(o + lay.uv[1])), HALF(buf.readUInt16LE(o + lay.uv[1] + 2))] : null; });
      if (uvs.every(u => u && u.every(Number.isFinite))) {
        const d2 = (u, v) => Math.hypot(u[0] - v[0], u[1] - v[1]);
        const d3 = (u, v) => Math.hypot(u[0] - v[0], u[1] - v[1], u[2] - v[2]);
        const duv = Math.max(d2(uvs[0], uvs[1]), d2(uvs[1], uvs[2]), d2(uvs[2], uvs[0]));
        const dp = Math.max(d3(pa, pb), d3(pb, pc), d3(pc, pa));
        if (dp > 1e-9) uvRatio.push(duv / dp);
      }
    }
  }
  const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN;
  let uvCv = NaN;
  if (uvRatio.length > 20) { const m = mean(uvRatio); uvCv = Math.sqrt(mean(uvRatio.map(x => (x - m) ** 2))) / (m || 1); }
  return {
    tris: tris.length, sampled: smp.length,
    nrmUnit: nrmLen.length ? nrmLen.filter(l => Math.abs(l - 1) < 0.02).length / nrmLen.length : NaN,
    nrmMeanLen: mean(nrmLen), nrmDot: mean(nrmDot),
    uvCv, uvRatioMean: mean(uvRatio),
    colAlpha: colN ? colA / colN : NaN, colMax,
  };
}

// Slots that never vary inside a mesh are fillers, not attributes.
export function slotConstancy(buf, mod, mesh) {
  const out = [];
  for (let o = 0; o + 4 <= mesh.stride; o += 4) {
    const set = new Set();
    for (let v = mesh.minIndex; v <= mesh.maxIndex && set.size < 4; v++) set.add(buf.readUInt32LE(mod.header.vertexOffset + mesh.vertexBase + v * mesh.stride + o));
    out.push({ off: o, constant: set.size === 1, value: set.size === 1 ? [...set][0] : null });
  }
  return out;
}

export function fileStats(buf, label = '<mod>', { samples = 3, maxTris = 1200 } = {}) {
  const mod = readMod(buf, label);
  const h = mod.header;
  const posAll = { n: 0, inside: 0, nonFinite: 0 };
  const altAll = { n: 0, inside: 0, nonFinite: 0 };
  const byFormat = new Map();
  const unknownFormats = new Set();
  const meshes = [];
  for (const m of mod.meshes) {
    const key = `${formatKey(m)}/${m.stride}`;
    const lay = layoutFor(m);
    if (!lay) unknownFormats.add(key);
    const po = positionOracle(buf, mod, m);
    const al = positionOracle(buf, mod, m, { baseMode: 'vertexStart' });
    posAll.n += po.n; posAll.inside += Math.round(po.inside * po.n); posAll.nonFinite += po.nonFinite;
    altAll.n += al.n; altAll.inside += Math.round(al.inside * al.n); altAll.nonFinite += al.nonFinite;
    const rec = { mesh: m, key, lay, po, al, attr: null, slots: null };
    let agg = byFormat.get(key);
    if (!agg) { agg = { key, format: formatKey(m), stride: m.stride, meshes: 0, vertices: 0, files: new Set(), samples: [], constSlots: new Map() }; byFormat.set(key, agg); }
    agg.meshes++; agg.vertices += m.vertexCount; if (agg.files.size < 4) agg.files.add(label);
    if (agg.samples.length < samples && m.vertexCount >= 60) {
      rec.attr = attributeOracle(buf, mod, m, maxTris);
      rec.slots = slotConstancy(buf, mod, m);
      for (const s of rec.slots) { const c = agg.constSlots.get(s.off) || { n: 0, constant: 0, values: new Set() }; c.n++; if (s.constant) { c.constant++; c.values.add(s.value); } agg.constSlots.set(s.off, c); }
      agg.samples.push({ mesh: m.index, vc: m.vertexCount, ...rec.attr });
    }
    meshes.push({ index: m.index, material: m.material, materialName: mod.materials[m.material] ?? null, vertexCount: m.vertexCount, indexCount: m.indexCount, format: formatKey(m), stride: m.stride, lod: m.lod, group: m.group, minIndex: m.minIndex, maxIndex: m.maxIndex, insideFrac: po.inside });
  }
  return {
    label, header: h, materials: mod.materials, mod, meshes, byFormat, unknownFormats: [...unknownFormats],
    posInside: posAll.n ? posAll.inside / posAll.n : NaN, posAltInside: altAll.n ? altAll.inside / altAll.n : NaN,
    nonFinite: posAll.nonFinite,
  };
}

// ---------------------------------------------------------------------------------------------
export function objLines(buf, mod, { scale = 0.01, lodMask = 255, mtlName = 'stage.mtl', vertexColour = false } = {}) {
  const lines = [`# MHGU stage MOD export: ${mod.meshes.length} meshes, scale ${scale} (GU cm -> metre = 0.01)`];
  const used = new Set();
  if (mtlName) lines.push(`mtllib ${mtlName}`);
  let vo = 1, vto = 1, vno = 1;
  for (const m of mod.meshes) {
    if (!(m.lod & lodMask)) continue;
    const mat = mod.materials[m.material] ?? `mat${m.material}`;
    used.add(m.material);
    const tris = meshTriangles(buf, mod, m);
    if (!tris.length) continue;
    lines.push(`o ${m.index}_${formatKey(m)}_mat${m.material}_g${m.group}`);
    lines.push(`usemtl ${mat}`);
    const remap = new Map();
    const usedVerts = new Set();
    for (const t of tris) for (const v of t) usedVerts.add(v);
    for (let v = m.minIndex; v <= m.maxIndex; v++) {
      if (!usedVerts.has(v)) continue;
      const d = decodeVertex(buf, mod, m, v);
      lines.push(`v ${(d.pos[0] * scale).toFixed(4)} ${(d.pos[1] * scale).toFixed(4)} ${(d.pos[2] * scale).toFixed(4)}`);
      if (vertexColour && d.col) lines.push(`vc ${d.col[0].toFixed(4)} ${d.col[1].toFixed(4)} ${d.col[2].toFixed(4)}`);
      if (d.uv && d.uv.every(Number.isFinite)) lines.push(`vt ${d.uv[0].toFixed(6)} ${d.uv[1].toFixed(6)}`);
      if (d.nrm && d.nrm.every(Number.isFinite)) { const n = norm3(d.nrm); lines.push(`vn ${n[0].toFixed(5)} ${n[1].toFixed(5)} ${n[2].toFixed(5)}`); }
      remap.set(v, { v: vo++, vt: d.uv && d.uv.every(Number.isFinite) ? vto++ : null, vn: d.nrm && d.nrm.every(Number.isFinite) ? vno++ : null });
    }
    for (const t of tris) {
      const r = t.map(v => remap.get(v));
      if (r.some(x => !x)) continue;
      lines.push('f ' + r.map(x => `${x.v}/${x.vt ?? ''}/${x.vn ?? ''}`).join(' '));
    }
  }
  return { lines, materialsUsed: used };
}

export function mtlLines(mod, materialsUsed, mrl = null) {
  const lines = ['# MHGU stage materials. Texture names come from the sibling .2749c8a8 (MRL v34) entry with the',
    '# same ~crc32(ASCII) name hash; base-map slot hash 0x' + BASE_MAP_SLOT.toString(16) + '. Paths keep the GU'];
  const dirs = [];
  for (const i of [...materialsUsed].sort((a, b) => a - b)) {
    const name = mod.materials[i] ?? `mat${i}`;
    let tex = null;
    if (mrl) { const m = mrl.byHash.get(mrlNameHash(name)); const slot = m?.slotHash0x.find(s => s.slotHash === BASE_MAP_SLOT) ?? m?.slotHash0x[0]; tex = slot?.path ?? null; }
    if (tex) dirs.push(tex);
    lines.push(`newmtl ${name}`, 'Kd 0.800 0.800 0.800', 'Ka 0.000 0.000 0.000', 'Ks 0.000 0.000 0.000', 'd 1.0', 'illum 1');
    if (tex) lines.push(`# gu-texture ${tex}`, `map_Kd ${tex.replace(/\\/g, '/')}.dds`);
    lines.push('');
  }
  return { lines, textures: dirs };
}

export function trisJson(buf, mod, label, { scale = 0.01, within = 0, centre = null, skip = null, name = null } = {}) {
  const h = mod.header;
  const cx = centre ? centre[0] / scale : (h.bboxMin[0] + h.bboxMax[0]) / 2;
  const cz = centre ? centre[1] / scale : (h.bboxMin[2] + h.bboxMax[2]) / 2;
  const re = skip ? new RegExp(skip, 'i') : null;
  const triangles = [];
  const usedMeshes = [];
  for (const m of mod.meshes) {
    const mat = mod.materials[m.material] ?? `mat${m.material}`;
    if (re && re.test(mat)) continue;
    const tris = meshTriangles(buf, mod, m);
    if (!tris.length) continue;
    const P = new Map();
    const get = v => { if (!P.has(v)) { const p = decodeVertex(buf, mod, m, v).pos; P.set(v, p); } return P.get(v); };
    let kept = 0;
    for (const t of tris) {
      const pts = t.map(get);
      if (within > 0) {
        const ok = pts.every(p => Math.hypot((p[0] - cx) * scale, (p[2] - cz) * scale) <= within);
        if (!ok) continue;
      }
      triangles.push(pts.map(p => [+(p[0] * scale).toFixed(4), +(p[1] * scale).toFixed(4), +(p[2] * scale).toFixed(4)]));
      kept++;
    }
    usedMeshes.push({ mesh: m.index, material: mat, format: formatKey(m), stride: m.stride, tris: kept, trisTotal: tris.length });
  }
  return { name: name ?? label, unit: 'metre', scale, triangles, meshes: usedMeshes };
}

// ---------------------------------------------------------------------------------------------
// survey: walk arcs (or dirs), inflate every MOD entry, aggregate per file and per format.
export function* walkArcs(p) {
  const st = fs.statSync(p);
  if (st.isDirectory()) { for (const e of fs.readdirSync(p, { withFileTypes: true })) yield* walkArcs(path.join(p, e.name)); return; }
  if (/\.(arc|rec|[0-9a-f]{8})$/i.test(p)) yield p;
}

export function survey(paths, { samples = 3, maxTris = 1200, log = () => { } } = {}) {
  const files = [];
  const formats = new Map();
  const unknowns = new Map();
  let arcs = 0, mods = 0, bad = 0, totalInside = 0, totalVerts = 0, totalNonFinite = 0;

  const record = (arcPath, entryName, raw, expect = true) => {
    if (raw.toString('latin1', 0, 4) !== MAGIC) {
      if (expect) { bad++; log(`ENTRY ${arcPath}:${entryName}: not MOD`); }
      return false;
    }
    mods++;
    const label = `${path.basename(arcPath)}:${entryName}`;
    let st;
    try { st = fileStats(raw, label, { samples: 1, maxTris }); } catch (err) { bad++; log(`MOD ${label}: ${err.message}`); return false; }
    totalVerts += st.header.vertexCount;
    totalInside += st.posInside * st.header.vertexCount;
    totalNonFinite += st.nonFinite;
    files.push({
      arc: arcPath, entry: entryName, bytes: raw.length,
      meshes: st.header.meshCount, materials: st.header.materialCount, vertices: st.header.vertexCount, faces: st.header.faceCount,
      bbox: [...st.header.bboxMin, ...st.header.bboxMax],
      formats: [...st.byFormat.keys()], posInside: st.posInside, posAltInside: st.posAltInside, nonFinite: st.nonFinite,
      unknownFormats: st.unknownFormats, materialNames: st.materials, meshList: st.meshes,
    });
    for (const [key, agg] of st.byFormat) {
      let a = formats.get(key);
      if (!a) { a = { key, format: agg.format, stride: agg.stride, meshes: 0, vertices: 0, files: 0, samples: [], constSlots: new Map(), unknown: FORMATS[agg.format]?.confidence !== 'verified' }; formats.set(key, a); }
      a.meshes += agg.meshes; a.vertices += agg.vertices; a.files++;
      if (a.samples.length < samples) for (const s of agg.samples) { if (a.samples.length < samples) a.samples.push(s); }
      for (const [off, c] of agg.constSlots) {
        const t = a.constSlots.get(off) || { n: 0, constant: 0, values: new Map() };
        t.n += c.n; t.constant += c.constant;
        for (const val of c.values) t.values.set(val, (t.values.get(val) || 0) + 1);
        a.constSlots.set(off, t);
      }
    }
    if (st.unknownFormats.length) for (const k of st.unknownFormats) unknowns.set(k, (unknowns.get(k) || 0) + 1);
    return true;
  };

  for (const p of paths) {
    if (fs.statSync(p).isFile() && !/\.(arc|rec)$/i.test(p)) { record(p, path.basename(p), fs.readFileSync(p), /58a15856$/i.test(p)); continue; }
    for (const arcPath of walkArcs(p)) {
      let buf; try { buf = fs.readFileSync(arcPath); } catch (e) { bad++; log(`READ ${arcPath}: ${e.message}`); continue; }
      if (buf.toString('latin1', 0, 4) !== ARC_MAGIC) { record(arcPath, path.basename(arcPath), buf, /58a15856$/i.test(arcPath)); continue; }
      arcs++;
      let arc; try { arc = parseArc(buf, arcPath); } catch (e) { bad++; log(`ARC ${arcPath}: ${e.message}`); continue; }
      for (const e of arc.entries) {
        if (e.typeHash !== MOD_TYPE_HASH) continue;
        let raw;
        try { raw = inflateArcEntry(buf, e, arcPath); } catch (err) { bad++; log(`ENTRY ${arcPath}:${e.name}: ${err.message}`); continue; }
        record(arcPath, e.name, raw);
      }
    }
  }
  return { files, formats, unknowns, arcs, mods, bad, totalVerts, totalInside, totalNonFinite };
}

export function surveyTsv(res) {
  const head = ['arc', 'entry', 'bytes', 'meshes', 'materials', 'vertices', 'faces', 'bboxMin', 'bboxMax', 'formats', 'posInside(f32)', 'posInside(vertexStart)', 'nonFinite', 'unknownFormats'];
  const rows = [head.join('\t')];
  for (const f of res.files) {
    rows.push([f.arc, f.entry, f.bytes, f.meshes, f.materials, f.vertices, f.faces,
      f.bbox.slice(0, 3).map(x => x.toFixed(2)).join(','), f.bbox.slice(3).map(x => x.toFixed(2)).join(','),
      f.formats.join(','), f.posInside.toFixed(5), f.posAltInside.toFixed(5), f.nonFinite, f.unknownFormats.join(',') || '-'].join('\t'));
  }
  return rows.join('\n') + '\n';
}

export function formatsTsv(res) {
  const head = ['format', 'stride', 'meshes', 'vertices', 'files', 'samples', 'nrmUnitMin', 'nrmUnitMean', 'nrmLenMed', 'nrmDotMin', 'nrmDotMean', 'uvCvMed', 'uvCvMin', 'colAlphaMean', 'colAlphaMin', 'colMaxRGB', 'constSlots', 'layout', 'confidence'];
  const rows = [head.join('\t')];
  for (const a of [...res.formats.values()].sort((x, y) => y.vertices - x.vertices)) {
    const s = a.samples.filter(x => x);
    const pick = k => s.map(x => x[k]).filter(Number.isFinite);
    const mean = k => { const v = pick(k); return v.length ? v.reduce((p, q) => p + q, 0) / v.length : NaN; };
    const min = k => { const v = pick(k); return v.length ? Math.min(...v) : NaN; };
    const med = k => { const v = pick(k).sort((p, q) => p - q); return v.length ? v[Math.floor(v.length / 2)] : NaN; };
    const lay = FORMATS[a.format];
    const cs = [...a.constSlots.entries()].sort((p, q) => p[0] - q[0]).map(([off, c]) => {
      const top = [...c.values.entries()].sort((p, q) => q[1] - p[1])[0];
      return `${off}:${(100 * c.constant / c.n).toFixed(0)}%${top ? '=0x' + (top[0] >>> 0).toString(16).padStart(8, '0') : ''}`;
    }).join(',');
    const layout = lay ? [['pos', lay.pos], ['nrm', lay.nrm], ['uv', lay.uv], ['col', lay.col]].map(([k, v]) => `${k}:${v ? v[0] + '@' + v[1] : '-'}`).join(' ') + (lay.unknown ? ' unknown@' + lay.unknown.map(u => u[0]).join('/') : '') : 'UNKNOWN';
    const maxRGB = s.length ? s.map(x => x.colMax).sort((p, q) => Math.max(...q) - Math.max(...p))[0].join(',') : '';
    rows.push([a.format, a.stride, a.meshes, a.vertices, a.files, s.length,
      (min('nrmUnit') * 100).toFixed(2), (mean('nrmUnit') * 100).toFixed(2), med('nrmMeanLen').toFixed(4),
      min('nrmDot').toFixed(4), mean('nrmDot').toFixed(4), med('uvCv').toFixed(4), min('uvCv').toFixed(4),
      (mean('colAlpha') * 100).toFixed(1), (min('colAlpha') * 100).toFixed(1), maxRGB, cs, layout, lay?.confidence ?? 'unknown'].join('\t'));
  }
  return rows.join('\n') + '\n';
}

// ---------------------------------------------------------------------------------------------
function usage(msg) {
  if (msg) console.error(msg);
  console.error('usage:\n  info <mod> [--json]\n  obj <mod> <out.obj> [--mtl <out.mtl>] [--scale=0.01] [--lod=255]\n' +
    '  tris <mod> <out.json> [--scale=0.01] [--within=<m>] [--skip=<regex>]\n  survey <arc|dir> ... [--out <tsv>] [--formats <tsv>] [--samples=3]');
  process.exit(2);
}
const arg = (rest, name, dflt) => {
  const eq = rest.find(a => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = rest.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < rest.length && !rest[i + 1].startsWith('--')) return rest[i + 1];
  return dflt;
};

function main(argv) {
  const [cmd, a, b, ...rest] = argv;
  if (!cmd) usage();
  if (cmd === 'info') {
    if (!a) usage('info needs a file');
    const buf = fs.readFileSync(a), st = fileStats(buf, path.basename(a));
    if (rest.includes('--json')) { console.log(JSON.stringify({ header: st.header, materials: st.materials, meshes: st.meshes, formats: [...st.byFormat.keys()], posInside: st.posInside }, null, 1)); return; }
    const h = st.header;
    console.log(`${a}`);
    console.log(`  meshes ${h.meshCount} materials ${h.materialCount} vertices ${h.vertexCount} faces ${h.faceCount} groups ${h.groupCount} bones ${h.boneCount}`);
    console.log(`  bbox ${h.bboxMin.map(x => x.toFixed(2))} .. ${h.bboxMax.map(x => x.toFixed(2))}`);
    console.log(`  formats ${[...st.byFormat.entries()].map(([k, v]) => `${k}(${v.meshes}m/${v.vertices}v)`).join(' ')}`);
    console.log(`  f32 position oracle: ${(st.posInside * 100).toFixed(4)}% of ${h.vertexCount} vertices inside the header bbox (vertexStart-base: ${(st.posAltInside * 100).toFixed(4)}%)`);
    return;
  }
  if (cmd === 'obj') {
    if (!a || !b) usage('obj needs <in> <out.obj>');
    const buf = fs.readFileSync(a), mod = readMod(buf, a);
    const scale = Number(arg(rest, 'scale', '0.01')), lod = Number(arg(rest, 'lod', '255'));
    const mtl = arg(rest, 'mtl', b.replace(/\.obj$/i, '') + '.mtl');
    const mrlPath = arg(rest, 'mrl', null);
    const mrl = mrlPath ? parseMrl(fs.readFileSync(mrlPath), mrlPath) : null;
    const { lines, materialsUsed } = objLines(buf, mod, { scale, lodMask: lod, mtlName: path.basename(mtl), vertexColour: rest.includes('--col') });
    const mtlOut = mtlLines(mod, materialsUsed, mrl);
    fs.writeFileSync(b, lines.join('\n') + '\n');
    fs.writeFileSync(mtl, mtlOut.lines.join('\n') + '\n');
    console.log(JSON.stringify({ obj: b, mtl, scale, materials: materialsUsed.size, textures: mtlOut.textures.length, lines: lines.length }));
    return;
  }
  if (cmd === 'tris') {
    if (!a || !b) usage('tris needs <in> <out.json>');
    const buf = fs.readFileSync(a), mod = readMod(buf, a);
    const centreArg = arg(rest, 'centre', null);
    const centre = centreArg ? centreArg.split(',').map(Number) : null;
    const json = trisJson(buf, mod, path.basename(a), {
      scale: Number(arg(rest, 'scale', '0.01')), within: Number(arg(rest, 'within', '0')), centre,
      skip: arg(rest, 'skip', null),
    });
    fs.writeFileSync(b, JSON.stringify(json));
    console.log(JSON.stringify({ out: b, triangles: json.triangles.length, meshes: json.meshes.length, unit: json.unit }));
    return;
  }
  if (cmd === 'survey') {
    const VALUE_OPTS = new Set(['--out', '--formats', '--samples']);
    const paths = [], rest2 = [];
    for (let i = 1; i < argv.length; i++) {
      const a2 = argv[i];
      if (a2.startsWith('--')) {
        rest2.push(a2);
        if (VALUE_OPTS.has(a2) && i + 1 < argv.length) rest2.push(argv[++i]);
      } else paths.push(a2);
    }
    if (!paths.length) usage('survey needs at least one path');
    const res = survey(paths, { samples: Number(arg(rest2, 'samples', '3')), maxTris: 1200, log: m => console.error(m) });
    const out = arg(rest2, 'out', null), fmt = arg(rest2, 'formats', null);
    if (out) fs.writeFileSync(out, surveyTsv(res));
    if (fmt) fs.writeFileSync(fmt, formatsTsv(res));
    console.log(JSON.stringify({
      arcs: res.arcs, mods: res.mods, errors: res.bad, formats: [...res.formats.keys()], unknownFormats: [...res.unknowns.entries()],
      vertices: res.totalVerts, posInside: res.totalVerts ? res.totalInside / res.totalVerts : NaN, nonFinite: res.totalNonFinite,
      out, formatsOut: fmt,
    }, null, 1));
    return;
  }
  usage(`unknown command ${JSON.stringify(cmd)}`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(e.stack || e.message); process.exit(1); }
}
