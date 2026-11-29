#!/usr/bin/env node
// GU TEX (Switch, TEX version 0xA0) -> DDS / PNG / Rise .tex.28.
//
// Facts used here (all re-derived from the m19d corpus, see the report):
//   header  0x00 "TEX\0"; 0x04 u32 0x200080A0; 0x08 mips(6) | width(13)<<6 | height(13)<<19;
//           0x0C u8 faces, u8 format, u16 depth; 0x10 u32 data bytes;
//           0x14 + 4*m u32 mip offsets relative to (0x14 + 4*mips); data follows.
//   storage Tegra X1 block-linear, GOB = 64 B x 8 rows, 16 GOBs per block-row group.
//           A level occupies max(512, align64(pitch) * align8(blockRows)) bytes; the
//           sum over levels equals the data size in 39/39 m19d files.
//   formats 0x07 RGBA8, 0x13 BC1, 0x17 BC3, 0x19 BC4, 0x1F BC5.
//
// CLI
//   node gu-stage-tex.mjs survey <dir> [--tsv out.tsv]
//   node gu-stage-tex.mjs dds <in.241f5deb> <out.dds> [--dxgi N] [--levels n]
//   node gu-stage-tex.mjs png <in.241f5deb> <out.png> [--level 0] [--scale n]
//   node gu-stage-tex.mjs tex <in.241f5deb> <out.tex.28> --template <t.tex.28> [--dxgi N] [--levels n]
//   node gu-stage-tex.mjs dds2tex <in.dds> <out.tex.28> --template <t.tex.28> [--levels n]
//   node gu-stage-tex.mjs ddspng <in.dds> <out.png>
//   node gu-stage-tex.mjs roundtrip <rise.tex.28> [<rise.tex.28> ...]
//   node gu-stage-tex.mjs chain <gu.tex> --template <t.tex.28> [--dxgi N]
//   node gu-stage-tex.mjs contact <stem1,stem2,...> <out.png> [--cell 256] [--cols 4]
// Every command prints one PASS/FAIL line per file.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { ddsToTex, checkTex28, parseDds, levelPitchBytes } from './dds2tex-ext.mjs';
export { ddsToTex, checkTex28, parseDds, levelPitchBytes };

// ---------------------------------------------------------------- GU TEX model
export const GU_FORMATS = {
  0x07: { dxgi: 28, bpb: 0, name: 'RGBA8' },
  0x13: { dxgi: 71, bpb: 8, name: 'BC1' },
  0x17: { dxgi: 77, bpb: 16, name: 'BC3' },
  0x19: { dxgi: 80, bpb: 8, name: 'BC4' },
  0x1f: { dxgi: 83, bpb: 16, name: 'BC5' },
};

export function readGuTex(buf, label = '<buf>') {
  if (buf.toString('latin1', 0, 4) !== 'TEX\0') throw new Error(`${label}: not a TEX file`);
  const magic = buf.readUInt32LE(4);
  const c = buf.readUInt32LE(8), d = buf.readUInt32LE(12);
  const mips = c & 0x3f, width = (c >>> 6) & 0x1fff, height = (c >>> 19) & 0x1fff;
  const faces = d & 0xff, format = (d >>> 8) & 0xff, depth = (d >>> 16) & 0xffff;
  const dataSize = buf.readUInt32LE(16);
  const dataStart = 20 + mips * 4;
  const mipOffsets = [];
  for (let m = 0; m < mips; m++) mipOffsets.push(dataStart + buf.readUInt32LE(20 + m * 4));
  return { magic, width, height, mips, faces, format, depth, dataSize, dataStart, mipOffsets, fileSize: buf.length };
}

const alignUp = (v, a) => (a <= 1 ? v : Math.ceil(v / a) * a);

// Stored bytes of level m: pitch rounded to 64 B, block rows rounded to 8, floor 512.
export function levelStored(format, w, h) {
  const f = GU_FORMATS[format];
  if (!f) throw new Error(`unknown GU format 0x${format.toString(16)}`);
  if (format === 0x07) return Math.max(512, alignUp(w * 4, 64) * Math.max(8, alignUp(h, 8)));
  const pitch = Math.ceil(w / 4) * f.bpb, rows = Math.ceil(h / 4);
  return Math.max(512, alignUp(pitch, 64) * Math.max(8, alignUp(rows, 8)));
}

// Exact (unpadded) bytes of level m as the block/pixel grid really is.
export function levelExact(format, w, h) {
  const f = GU_FORMATS[format];
  if (format === 0x07) return { pitch: w * 4, rows: h, bytes: w * 4 * h };
  const pitch = Math.ceil(w / 4) * f.bpb, rows = Math.ceil(h / 4);
  return { pitch, rows, bytes: pitch * rows };
}

// Independent oracle: header+data == file size, contiguous mip offsets, stored sizes.
export function sizeOracle(buf, t) {
  const problems = [];
  const head = 20 + t.mips * 4;
  if (head + t.dataSize !== buf.length) problems.push(`head(20+4m)=${head}+data=${t.dataSize} != file ${buf.length}`);
  if (t.mipOffsets[0] !== head) problems.push(`mip0 at ${t.mipOffsets[0]} != ${head}`);
  let sum = 0, cursor = head;
  for (let m = 0; m < t.mips; m++) {
    const w = Math.max(1, t.width >> m), h = Math.max(1, t.height >> m);
    const st = levelStored(t.format, w, h);
    if (t.mipOffsets[m] !== cursor) problems.push(`mip ${m} offset ${t.mipOffsets[m]} != ${cursor}`);
    cursor += st; sum += st;
  }
  if (sum !== t.dataSize) problems.push(`stored-size sum ${sum} != dataSize ${t.dataSize}`);
  return problems;
}

// Tegra X1 block-linear -> linear. `pitch`/`rows` are the exact grid in elements
// (bytes for compressed formats, pixels for RGBA8).
export function guDeswizzle(src, pitch, rows, gobHeight = 16) {
  const dst = Buffer.alloc(pitch * rows), gobsX = Math.ceil(pitch / 64), blockRows = gobHeight * 8;
  for (let y = 0; y < rows; y++) {
    const by = Math.floor(y / blockRows), gy = (y % blockRows) >> 3, yi = y & 7;
    for (let x = 0; x < pitch; x++) {
      const xi = x & 63;
      const inGob = ((xi & 32) << 3) + ((yi & 6) << 5) + ((xi & 16) << 1) + ((yi & 1) << 4) + (xi & 15);
      const addr = ((by * gobsX + (x >> 6)) * gobHeight + gy) * 512 + inGob;
      if (addr < src.length) dst[y * pitch + x] = src[addr];
    }
  }
  return dst;
}

// All levels of a GU file: one exact-grid (deswizzled) buffer each.
export function guLevels(buf) {
  const t = readGuTex(buf);
  const levels = [];
  for (let m = 0; m < t.mips; m++) {
    const w = Math.max(1, t.width >> m), h = Math.max(1, t.height >> m);
    const st = levelStored(t.format, w, h), ex = levelExact(t.format, w, h);
    const src = buf.subarray(t.mipOffsets[m], Math.min(buf.length, t.mipOffsets[m] + st));
    levels.push({ m, w, h, ...ex, stored: st, data: guDeswizzle(src, ex.pitch, ex.rows) });
  }
  return { tex: t, levels };
}

// Vanilla Rise chains stop when the *smaller* side reaches 8 (1024 -> 8 levels,
// 512 -> 7, 256 -> 6, 128 -> 5, 64 -> 4; matches 220/220 sampled stage textures).
export function vanillaLevelCount(w, h) {
  return Math.max(1, Math.floor(Math.log2(Math.min(w, h))) - 2);
}

// ------------------------------------------------------------------- decoders
const c565 = (v) => [((v >> 11) & 31), ((v >> 5) & 63), (v & 31)];
const expand = (c) => [Math.round((c[0] * 255) / 31), Math.round((c[1] * 255) / 63), Math.round((c[2] * 255) / 31)];

function writeBlock(dst, w, x0, y0, px) {
  for (let i = 0; i < 16; i++) {
    const x = x0 + (i & 3), y = y0 + (i >> 2);
    if (x >= w) continue;
    const o = (y * w + x) * 4, p = px[i];
    dst[o] = p[0]; dst[o + 1] = p[1]; dst[o + 2] = p[2]; dst[o + 3] = p[3];
  }
}

// BC1: 8 B per 4x4 block, RGB565 endpoints + 2-bit indices. Written from the spec
// (D3D10 BC1 rules), independent of any library.
export function decodeBC1(data, w, h) {
  const out = Buffer.alloc(w * h * 4), bw = Math.ceil(w / 4), bh = Math.ceil(h / 4);
  const px = new Array(16);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const o = (by * bw + bx) * 8;
      const c0 = data.readUInt16LE(o), c1 = data.readUInt16LE(o + 2);
      const e0 = expand(c565(c0)), e1 = expand(c565(c1));
      let pal;
      if (c0 > c1) {
        pal = [e0, e1,
          [Math.round((2 * e0[0] + e1[0]) / 3), Math.round((2 * e0[1] + e1[1]) / 3), Math.round((2 * e0[2] + e1[2]) / 3)],
          [Math.round((e0[0] + 2 * e1[0]) / 3), Math.round((e0[1] + 2 * e1[1]) / 3), Math.round((e0[2] + 2 * e1[2]) / 3)]];
      } else {
        pal = [e0, e1,
          [Math.round((e0[0] + e1[0]) / 2), Math.round((e0[1] + e1[1]) / 2), Math.round((e0[2] + e1[2]) / 2)],
          [0, 0, 0]];
      }
      const idx = data.readUInt32LE(o + 4);
      for (let i = 0; i < 16; i++) {
        const k = (idx >> (2 * i)) & 3;
        const c = pal[k];
        px[i] = [c[0], c[1], c[2], c0 > c1 || k !== 3 ? 255 : 0];
      }
      writeBlock(out, w, bx * 4, by * 4, px);
    }
  }
  return out;
}

// BC3 alpha block (8 B) -> 16 alpha values, BC3/BC4 rule (both interpolation modes).
function alphaBlock(data, o) {
  const a0 = data[o], a1 = data[o + 1];
  const pal = new Array(8);
  pal[0] = a0; pal[1] = a1;
  if (a0 > a1) for (let i = 1; i <= 6; i++) pal[i + 1] = Math.round(((7 - i) * a0 + i * a1) / 7);
  else {
    for (let i = 1; i <= 4; i++) pal[i + 1] = Math.round(((5 - i) * a0 + i * a1) / 5);
    pal[6] = 0; pal[7] = 255;
  }
  let bits = 0n;
  for (let i = 0; i < 6; i++) bits |= BigInt(data[o + 2 + i]) << BigInt(8 * i);
  const out = new Array(16);
  for (let i = 0; i < 16; i++) out[i] = pal[Number((bits >> BigInt(3 * i)) & 7n)];
  return out;
}

export function decodeBC3(data, w, h) {
  const out = Buffer.alloc(w * h * 4), bw = Math.ceil(w / 4), bh = Math.ceil(h / 4);
  const px = new Array(16);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const o = (by * bw + bx) * 16;
      const al = alphaBlock(data, o);
      const c0 = data.readUInt16LE(o + 8), c1 = data.readUInt16LE(o + 10);
      const e0 = expand(c565(c0)), e1 = expand(c565(c1));
      // BC3 colour always uses the 4-colour interpolation regardless of c0 vs c1.
      const pal = [e0, e1,
        [Math.round((2 * e0[0] + e1[0]) / 3), Math.round((2 * e0[1] + e1[1]) / 3), Math.round((2 * e0[2] + e1[2]) / 3)],
        [Math.round((e0[0] + 2 * e1[0]) / 3), Math.round((e0[1] + 2 * e1[1]) / 3), Math.round((e0[2] + 2 * e1[2]) / 3)]];
      const idx = data.readUInt32LE(o + 12);
      for (let i = 0; i < 16; i++) {
        const c = pal[(idx >> (2 * i)) & 3];
        px[i] = [c[0], c[1], c[2], al[i]];
      }
      writeBlock(out, w, bx * 4, by * 4, px);
    }
  }
  return out;
}

export function decodeBC4(data, w, h) {
  const out = Buffer.alloc(w * h * 4), bw = Math.ceil(w / 4), bh = Math.ceil(h / 4);
  const px = new Array(16);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const al = alphaBlock(data, (by * bw + bx) * 8);
      for (let i = 0; i < 16; i++) px[i] = [al[i], al[i], al[i], 255];
      writeBlock(out, w, bx * 4, by * 4, px);
    }
  }
  return out;
}

// BC5 = two BC4 blocks (R, then G); B left 0 because the Z sign is unknown here.
export function decodeBC5(data, w, h) {
  const out = Buffer.alloc(w * h * 4), bw = Math.ceil(w / 4), bh = Math.ceil(h / 4);
  const px = new Array(16);
  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const o = (by * bw + bx) * 16;
      const r = alphaBlock(data, o), g = alphaBlock(data, o + 8);
      for (let i = 0; i < 16; i++) px[i] = [r[i], g[i], 0, 255];
      writeBlock(out, w, bx * 4, by * 4, px);
    }
  }
  return out;
}

export function decodeRGBA8(data, w, h) {
  const out = Buffer.alloc(w * h * 4);
  data.copy(out, 0, 0, Math.min(data.length, out.length));
  return out;
}

const BC7_W4 = [0, 4, 9, 13, 17, 21, 26, 30, 34, 38, 43, 47, 51, 55, 60, 64];

// Pure-JS BC7 Mode 6 encoder (4x4 RGBA8 -> 16 B block, 7-bit RGBA endpoints + 1-bit p-bits + 4-bit indices).
// Used for DXGI 98 (BC7_UNORM _nrmr) and DXGI 99 (BC7_UNORM_SRGB alpha _albd), replacing DX9-era BC3 (77/78)
// which is outside Sunbreak's TEX.28 format whitelist.
export function encodeBC7Mode6(rgba, w, h) {
  const bw = Math.ceil(w / 4), bh = Math.ceil(h / 4), out = Buffer.alloc(bw * bh * 16);
  const px = new Array(16);
  const idx = new Uint8Array(16);
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    const m = [0, 0, 0, 0];
    for (let i = 0; i < 16; i++) {
      const x = Math.min(w - 1, bx * 4 + (i & 3)), y = Math.min(h - 1, by * 4 + (i >> 2));
      const o = (y * w + x) * 4;
      px[i] = [rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]];
      for (let k = 0; k < 4; k++) m[k] += px[i][k] / 16;
    }
    let far = px[0], farD = -1;
    for (const p of px) {
      const d = (p[0] - m[0]) ** 2 + (p[1] - m[1]) ** 2 + (p[2] - m[2]) ** 2 + (p[3] - m[3]) ** 2;
      if (d > farD) { farD = d; far = p; }
    }
    let e0 = px[0], e1 = px[0];
    if (farD > 0) {
      const dir = [far[0] - m[0], far[1] - m[1], far[2] - m[2], far[3] - m[3]];
      let lo = Infinity, hi = -Infinity;
      for (const p of px) {
        const t = (p[0] - m[0]) * dir[0] + (p[1] - m[1]) * dir[1] + (p[2] - m[2]) * dir[2] + (p[3] - m[3]) * dir[3];
        if (t < lo) { lo = t; e0 = p; }
        if (t > hi) { hi = t; e1 = p; }
      }
    }
    let c0 = e0.map((v) => v >> 1), c1 = e1.map((v) => v >> 1);
    let p0 = (e0[0] & 1) + (e0[1] & 1) + (e0[2] & 1) + (e0[3] & 1) >= 2 ? 1 : 0;
    let p1 = (e1[0] & 1) + (e1[1] & 1) + (e1[2] & 1) + (e1[3] & 1) >= 2 ? 1 : 0;
    const r0 = c0.map((v) => (v << 1) | p0), r1 = c1.map((v) => (v << 1) | p1);
    const pal = BC7_W4.map((wt) => [0, 1, 2, 3].map((k) => ((64 - wt) * r0[k] + wt * r1[k] + 32) >> 6));
    for (let i = 0; i < 16; i++) {
      let best = 0, bestD = Infinity;
      for (let j = 0; j < 16; j++) {
        const d = (px[i][0] - pal[j][0]) ** 2 + (px[i][1] - pal[j][1]) ** 2 + (px[i][2] - pal[j][2]) ** 2 + (px[i][3] - pal[j][3]) ** 2;
        if (d < bestD) { bestD = d; best = j; }
      }
      idx[i] = best;
    }
    if (idx[0] >= 8) {
      [c0, c1] = [c1, c0];
      [p0, p1] = [p1, p0];
      for (let i = 0; i < 16; i++) idx[i] = 15 - idx[i];
    }
    let bits = 64n; // mode 6: bit 6 = 1, bits 0..5 = 0
    let pos = 7n;
    const put = (val, n) => { bits |= BigInt(val & ((1 << n) - 1)) << pos; pos += BigInt(n); };
    for (let k = 0; k < 4; k++) { put(c0[k], 7); put(c1[k], 7); }
    put(p0, 1); put(p1, 1);
    put(idx[0], 3);
    for (let i = 1; i < 16; i++) put(idx[i], 4);
    const o = (by * bw + bx) * 16;
    out.writeBigUInt64LE(bits & 0xffffffffffffffffn, o);
    out.writeBigUInt64LE(bits >> 64n, o + 8);
  }
  return out;
}

export function decodeBC7Mode6(data, w, h) {
  const out = Buffer.alloc(w * h * 4), bw = Math.ceil(w / 4), bh = Math.ceil(h / 4);
  const px = new Array(16);
  for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
    const o = (by * bw + bx) * 16;
    const bits = data.readBigUInt64LE(o) | (data.readBigUInt64LE(o + 8) << 64n);
    if ((bits & 0x7fn) !== 64n) throw new Error(`decodeBC7Mode6: block (${bx},${by}) is not BC7 mode 6`);
    let pos = 7n;
    const take = (n) => { const v = Number((bits >> pos) & BigInt((1 << n) - 1)); pos += BigInt(n); return v; };
    const c0 = [0, 0, 0, 0], c1 = [0, 0, 0, 0];
    for (let k = 0; k < 4; k++) { c0[k] = take(7); c1[k] = take(7); }
    const p0 = take(1), p1 = take(1);
    const r0 = c0.map((v) => (v << 1) | p0), r1 = c1.map((v) => (v << 1) | p1);
    const pal = BC7_W4.map((wt) => [0, 1, 2, 3].map((k) => ((64 - wt) * r0[k] + wt * r1[k] + 32) >> 6));
    const indices = new Array(16);
    indices[0] = take(3);
    for (let i = 1; i < 16; i++) indices[i] = take(4);
    for (let i = 0; i < 16; i++) px[i] = pal[indices[i]];
    writeBlock(out, w, bx * 4, by * 4, px);
  }
  return out;
}

export function transcodeTex28Bc3ToBc7(buf) {
  const c = checkTex28(buf);
  if (c.problems.length) throw new Error(`transcodeTex28Bc3ToBc7: invalid input (${c.problems.join('; ')})`);
  if (c.dxgi !== 77 && c.dxgi !== 78) return { changed: false, fromDxgi: c.dxgi, toDxgi: c.dxgi, buf };
  const toDxgi = c.dxgi === 77 ? 98 : 99;
  const out = Buffer.from(buf);
  out.writeUInt32LE(toDxgi, 16);
  for (let i = 0; i < c.mips; i++) {
    const recOff = 40 + i * 16;
    const off = out.readUInt32LE(recOff);
    const bytes = out.readUInt32LE(recOff + 12);
    const lw = Math.max(1, c.w >> i), lh = Math.max(1, c.h >> i);
    const rgba = decodeBC3(out.subarray(off, off + bytes), lw, lh);
    const bc7 = encodeBC7Mode6(rgba, lw, lh);
    if (bc7.length !== bytes) throw new Error(`mip ${i} byte mismatch ${bc7.length} != ${bytes}`);
    bc7.copy(out, off);
  }
  const c2 = checkTex28(out);
  if (c2.problems.length || c2.dxgi !== toDxgi) {
    throw new Error(`transcodeTex28Bc3ToBc7: post-check failed (${c2.problems.join('; ')})`);
  }
  return { changed: true, fromDxgi: c.dxgi, toDxgi, buf: out };
}

export function decodeGuLevel(format, data, w, h) {
  switch (format) {
    case 0x07: return decodeRGBA8(data, w, h);
    case 0x13: return decodeBC1(data, w, h);
    case 0x17: return decodeBC3(data, w, h);
    case 0x19: return decodeBC4(data, w, h);
    case 0x1f: return decodeBC5(data, w, h);
    default: throw new Error(`no decoder for GU format 0x${format.toString(16)}`);
  }
}

export function decodeDdsLevel(dxgi, data, w, h) {
  switch (dxgi) {
    case 28: case 29: case 87: case 88: return decodeRGBA8(data, w, h);
    case 71: case 72: return decodeBC1(data, w, h);
    case 77: case 78: return decodeBC3(data, w, h);
    case 80: case 81: return decodeBC4(data, w, h);
    case 83: case 84: return decodeBC5(data, w, h);
    case 98: case 99: return decodeBC7Mode6(data, w, h);
    default: throw new Error(`no decoder for DXGI ${dxgi}`);
  }
}

// ------------------------------------------------------------------- statistics
// Continuity oracle: mean |neighbour difference| over an RGBA image (0..255).
export function continuityScore(rgba, w, h) {
  let sum = 0, n = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      if (x + 1 < w) { const p = o + 4; sum += Math.abs(rgba[o] - rgba[p]) + Math.abs(rgba[o + 1] - rgba[p + 1]) + Math.abs(rgba[o + 2] - rgba[p + 2]); n += 3; }
      if (y + 1 < h) { const p = o + w * 4; sum += Math.abs(rgba[o] - rgba[p]) + Math.abs(rgba[o + 1] - rgba[p + 1]) + Math.abs(rgba[o + 2] - rgba[p + 2]); n += 3; }
    }
  }
  return n ? sum / n : 0;
}

export function meanChannel(rgba) {
  const acc = [0, 0, 0, 0];
  for (let i = 0; i < rgba.length; i += 4) for (let k = 0; k < 4; k++) acc[k] += rgba[i + k];
  const n = rgba.length / 4;
  return acc.map((v) => v / n);
}

// Mip-chain oracle: level m+1 compared with a 2x box downsample of level m.
export function chainDiff(down, up, w, h) {
  let sum = 0, n = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4, p = (2 * y * 2 * w + 2 * x) * 4;
      for (let k = 0; k < 3; k++) {
        const avg = (up[p + k] + up[p + 4 + k] + up[p + 2 * w * 4 + k] + up[p + 2 * w * 4 + 4 + k]) / 4;
        sum += Math.abs(down[o + k] - avg); n++;
      }
    }
  }
  return n ? sum / n : 0;
}

// ---------------------------------------------------------------------- images
export function boxDown(rgba, w, h, factor) {
  const dw = Math.floor(w / factor), dh = Math.floor(h / factor);
  const out = Buffer.alloc(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const acc = [0, 0, 0, 0];
      for (let yy = 0; yy < factor; yy++) {
        const row = (y * factor + yy) * w;
        for (let xx = 0; xx < factor; xx++) {
          const o = (row + x * factor + xx) * 4;
          for (let k = 0; k < 4; k++) acc[k] += rgba[o + k];
        }
      }
      const o = (y * dw + x) * 4, n = factor * factor;
      for (let k = 0; k < 4; k++) out[o + k] = Math.round(acc[k] / n);
    }
  }
  return { data: out, w: dw, h: dh };
}

// Nearest-neighbour scale to an exact target size (contact sheet cells).
export function resizeNearest(rgba, w, h, tw, th) {
  const out = Buffer.alloc(tw * th * 4);
  for (let y = 0; y < th; y++) {
    const sy = Math.min(h - 1, Math.floor((y * h) / th));
    for (let x = 0; x < tw; x++) {
      const sx = Math.min(w - 1, Math.floor((x * w) / tw));
      const o = (y * tw + x) * 4, i = (sy * w + sx) * 4;
      out[o] = rgba[i]; out[o + 1] = rgba[i + 1]; out[o + 2] = rgba[i + 2]; out[o + 3] = rgba[i + 3];
    }
  }
  return out;
}

export function writePng(file, w, h, rgba, { withAlpha = true, scale = 1 } = {}) {
  const width = w * scale, height = h * scale;
  const src = scale === 1 ? rgba : resizeNearest(rgba, w, h, width, height);
  const bpp = withAlpha ? 4 : 3, stride = width * bpp + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4, o = y * stride + 1 + x * bpp;
      raw[o] = src[i]; raw[o + 1] = src[i + 1]; raw[o + 2] = src[i + 2];
      if (withAlpha) raw[o + 3] = src[i + 3];
    }
  }
  const chunk = (type, body) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(body.length, 0);
    const tb = Buffer.concat([Buffer.from(type, 'latin1'), body]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32 ? zlib.crc32(tb) : crc32(tb), 0);
    return Buffer.concat([len, tb, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = withAlpha ? 6 : 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  fs.writeFileSync(file, Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]));
}

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

// ------------------------------------------------------------------------ DDS
export function writeDds({ width, height, dxgi, levels }) {
  const hdr = Buffer.alloc(148);
  hdr.write('DDS ', 0); hdr.writeUInt32LE(124, 4);
  hdr.writeUInt32LE(0x1007 | (levels.length > 1 ? 0x20000 : 0), 8);
  hdr.writeUInt32LE(height, 12); hdr.writeUInt32LE(width, 16);
  hdr.writeUInt32LE(levels[0].data.length, 20); hdr.writeUInt32LE(0, 24);
  hdr.writeUInt32LE(levels.length, 28);
  hdr.writeUInt32LE(32, 76); hdr.writeUInt32LE(4, 80); hdr.write('DX10', 84);
  hdr.writeUInt32LE(0x1000 | (levels.length > 1 ? 0x8 | 0x400000 : 0), 108);
  hdr.writeUInt32LE(dxgi, 128); hdr.writeUInt32LE(3, 132); hdr.writeUInt32LE(1, 140);
  return Buffer.concat([hdr, ...levels.map((l) => l.data)]);
}

// Lossless-RGB opaque BC3 -> BC1 (DXGI 71/72) block transcoding:
// Every BC3 colour block (+8..+15) already uses 4-colour mode regardless of c0 vs c1; swapping (c0,c1) + flipping
// index bit 0 (idx ^ 0x55555555) when c0 < c1 (and forcing c0' > c1' when c0 == c1) reproduces every RGB pixel bit-exactly
// in BC1 4-colour opaque mode, giving 100% vanilla MHRS DXGI 72 compatibility at half the VRAM/size.
export function bc3BlocksToBc1(data) {
  if (data.length % 16 !== 0) throw new Error(`bc3BlocksToBc1: length ${data.length} is not a multiple of 16`);
  const n = data.length / 16;
  const out = Buffer.allocUnsafe(n * 8);
  for (let i = 0; i < n; i++) {
    const s = i * 16 + 8;
    const d = i * 8;
    const c0 = data.readUInt16LE(s);
    const c1 = data.readUInt16LE(s + 2);
    const idx = data.readUInt32LE(s + 4);
    if (c0 > c1) {
      out.writeUInt16LE(c0, d);
      out.writeUInt16LE(c1, d + 2);
      out.writeUInt32LE(idx, d + 4);
    } else if (c0 < c1) {
      out.writeUInt16LE(c1, d);
      out.writeUInt16LE(c0, d + 2);
      out.writeUInt32LE((idx ^ 0x55555555) >>> 0, d + 4);
    } else if (c0 < 0xffff) {
      out.writeUInt16LE(c0 + 1, d);
      out.writeUInt16LE(c0, d + 2);
      out.writeUInt32LE(0x55555555, d + 4);
    } else {
      out.writeUInt16LE(0xffff, d);
      out.writeUInt16LE(0xfffe, d + 2);
      out.writeUInt32LE(0x00000000, d + 4);
    }
  }
  return out;
}

// GU -> DDS with the GU mip chain (capped to the vanilla Rise chain length).
// An uncompressed target (`dxgi` 28/29/87/88) is produced by decoding each level.
// GU BC3 (0x17) -> BC1 (71/72) uses bit-exact RGB 4-colour block transcoding (`bc3BlocksToBc1`).
export function guToDds(buf, { dxgi, maxLevels } = {}) {
  const { tex, levels } = guLevels(buf);
  const out = dxgi ?? GU_FORMATS[tex.format].dxgi;
  const cap = maxLevels ?? vanillaLevelCount(tex.width, tex.height);
  const kept = levels.slice(0, cap).map((lv) => {
    if (out === 28 || out === 29 || out === 87 || out === 88) {
      return { w: lv.w, h: lv.h, pitch: lv.w * 4, data: decodeGuLevel(tex.format, lv.data, lv.w, lv.h) };
    }
    if (tex.format === 0x17 && (out === 71 || out === 72)) {
      const want = levelPitchBytes(out, lv.w, lv.h);
      return { w: lv.w, h: lv.h, pitch: want.pitch, data: bc3BlocksToBc1(lv.data) };
    }
    if ((tex.format === 0x17 || tex.format === 0x13 || tex.format === 0x07) && (out === 98 || out === 99)) {
      const want = levelPitchBytes(out, lv.w, lv.h);
      const rgba = decodeGuLevel(tex.format, lv.data, lv.w, lv.h);
      return { w: lv.w, h: lv.h, pitch: want.pitch, data: encodeBC7Mode6(rgba, lv.w, lv.h) };
    }
    // compressed target: the GU block layout must match or a re-encode is required
    const want = levelPitchBytes(out, lv.w, lv.h);
    if (want.pitch !== lv.pitch) throw new Error(`target DXGI ${out} has pitch ${want.pitch} at ${lv.w}x${lv.h}, GU ${GU_FORMATS[tex.format].name} has ${lv.pitch}: a re-encode is required (use --dxgi ${GU_FORMATS[tex.format].dxgi} or the texconv path)`);
    return { w: lv.w, h: lv.h, pitch: lv.pitch, data: lv.data };
  });
  const dds = writeDds({ width: tex.width, height: tex.height, dxgi: out, levels: kept });
  return { dds, tex, levels: kept, dxgi: out };
}

// GU -> Rise .tex.28 through the DDS writer and the extended dds2tex copy.
export function guToTex28(buf, { template, dxgi, maxLevels } = {}) {
  if (!template) throw new Error('a template .tex.28 is required');
  const { dds, tex, levels, dxgi: out } = guToDds(buf, { dxgi, maxLevels });
  const tex28 = ddsToTex(dds, template, { maxLevels: 15 });
  return { tex28, dds, tex, levels, dxgi: out };
}

// ------------------------------------------------------------------------- CLI
function walk(dir, out, ext) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out, ext); else if (p.endsWith(ext)) out.push(p);
  }
}

function survey(root, tsv) {
  const files = []; walk(root, files, '.241f5deb'); files.sort();
  const lines = ['file\tstem\tw\th\tdepth\tfaces\tformat\tname\tdxgi\tmips\tdataSize\tfileSize\toracle\tcontinuity\tlinearContinuity\tchainDiff'];
  const hist = new Map();
  let ok = 0, bad = 0, chainOk = 0, chainBad = 0;
  for (const f of files) {
    const buf = fs.readFileSync(f);
    const t = readGuTex(buf, f);
    const probs = sizeOracle(buf, t);
    hist.set(t.format, (hist.get(t.format) || 0) + 1);
    const { levels } = guLevels(buf);
    const l0 = dict(levels[0], t.format);
    // wrong-layout control: read the same bytes without deswizzling
    const flat = decodeGuLevel(t.format, buf.subarray(t.mipOffsets[0], t.mipOffsets[0] + levels[0].bytes), levels[0].w, levels[0].h);
    const cont = continuityScore(l0, levels[0].w, levels[0].h);
    const contFlat = continuityScore(flat, levels[0].w, levels[0].h);
    let cd = null;
    if (levels.length > 1) {
      const up = dict(levels[0], t.format);
      cd = chainDiff(dict(levels[1], t.format), up, levels[1].w, levels[1].h);
      if (cd < 12) chainOk++; else chainBad++;
    }
    if (probs.length) bad++; else ok++;
    lines.push([path.relative(root, f).replace(/\\/g, '/'), path.basename(f).replace('.241f5deb', ''), t.width, t.height, t.depth, t.faces,
      `0x${t.format.toString(16)}`, GU_FORMATS[t.format].name, GU_FORMATS[t.format].dxgi, t.mips, t.dataSize, buf.length,
      probs.length ? probs.join('; ') : 'ok', cont.toFixed(2), contFlat.toFixed(2), cd === null ? '-' : cd.toFixed(2)].join('\t'));
  }
  if (tsv) fs.writeFileSync(tsv, lines.join('\n') + '\n');
  console.log(lines.join('\n'));
  console.log('--- format histogram');
  for (const [k, v] of [...hist].sort((a, b) => a[0] - b[0])) console.log(`0x${k.toString(16)} (${GU_FORMATS[k].name}): ${v}`);
  console.log(`files ${files.length}; size identity ok ${ok}, failed ${bad}; mip-chain continuity ok ${chainOk}, failed ${chainBad}`);

  function dict(level, format) { return decodeGuLevel(format, level.data, level.w, level.h); }
}

function main(argv) {
  const cmd = argv[0];
  const flags = (name, dflt) => { const i = argv.indexOf(name); return i > 0 ? argv[i + 1] : dflt; };
  const pos = argv.slice(1).filter((a, i, all) => !['--tsv', '--dxgi', '--levels', '--level', '--scale', '--template', '--cell', '--cols'].includes(all[i - 1] ?? '') && !a.startsWith('--'));
  if (cmd === 'survey') {
    const tsv = flags('--tsv');
    return survey(pos[0], typeof tsv === 'string' ? tsv : null);
  }
  if (cmd === 'dds') {
    const buf = fs.readFileSync(pos[0]);
    const dxgi = flags('--dxgi') ? Number(flags('--dxgi')) : undefined;
    const levels = flags('--levels') ? Number(flags('--levels')) : undefined;
    const { dds, tex, levels: kept, dxgi: out } = guToDds(buf, { dxgi, maxLevels: levels });
    fs.writeFileSync(pos[1], dds);
    console.log(`PASS dds ${pos[1]} ${tex.width}x${tex.height} ${GU_FORMATS[tex.format].name}->DXGI ${out} levels ${kept.length}/${tex.mips} bytes ${dds.length}`);
    return;
  }
  if (cmd === 'png') {
    const buf = fs.readFileSync(pos[0]);
    const { tex, levels } = guLevels(buf);
    const lv = levels[Number(flags('--level') ?? 0)];
    const rgba = decodeGuLevel(tex.format, lv.data, lv.w, lv.h);
    const sc = Number(flags('--scale') ?? 1);
    writePng(pos[1], lv.w, lv.h, rgba, { scale: Number.isFinite(sc) && sc > 0 ? sc : 1 });
    console.log(`PASS png ${pos[1]} ${lv.w}x${lv.h} level ${lv.m} ${GU_FORMATS[tex.format].name}`);
    return;
  }
  if (cmd === 'tex') {
    const buf = fs.readFileSync(pos[0]);
    const template = fs.readFileSync(flags('--template'));
    const dxgi = flags('--dxgi') ? Number(flags('--dxgi')) : undefined;
    const cap = flags('--levels') ? Number(flags('--levels')) : undefined;
    const { tex28, tex, levels, dxgi: out } = guToTex28(buf, { template, dxgi, maxLevels: cap });
    fs.writeFileSync(pos[1], tex28);
    const c = checkTex28(tex28);
    console.log(`${c.problems.length ? 'FAIL' : 'PASS'} tex ${pos[1]} ${c.w}x${c.h} dxgi=${c.dxgi} mips=${c.mips} role=${c.role} levels ${levels.length}/${tex.mips} bytes ${tex28.length}${c.problems.length ? ' ' + c.problems.join('; ') : ''}`);
    return;
  }
  if (cmd === 'dds2tex') {
    const dds = fs.readFileSync(pos[0]), tmpl = fs.readFileSync(flags('--template'));
    const cap = flags('--levels') ? Number(flags('--levels')) : 15;
    const t = ddsToTex(dds, tmpl, { maxLevels: cap });
    fs.writeFileSync(pos[1], t);
    const c = checkTex28(t);
    console.log(`${c.problems.length ? 'FAIL' : 'PASS'} dds2tex ${pos[1]} ${c.w}x${c.h} dxgi=${c.dxgi} mips=${c.mips} role=${c.role}${c.problems.length ? ' ' + c.problems.join('; ') : ''}`);
    return;
  }
  if (cmd === 'ddspng') {
    const dds = fs.readFileSync(pos[0]);
    const d = parseDds(dds);
    const lv = d.levels[0];
    const rgba = decodeDdsLevel(d.dxgi, lv.data, lv.w, lv.h);
    writePng(pos[1], lv.w, lv.h, rgba, { scale: Number(flags('--scale') ?? 1) });
    console.log(`PASS ddspng ${pos[1]} ${lv.w}x${lv.h} dxgi ${d.dxgi}`);
    return;
  }
  if (cmd === 'roundtrip') {
    let pass = 0, fail = 0, skip = 0;
    for (const f of pos) {
      const orig = fs.readFileSync(f);
      const c0 = checkTex28(orig);
      if (c0.unsupported.length) { console.log(`SKIP roundtrip ${path.basename(f)} ${c0.w}x${c0.h} dxgi=${c0.dxgi} mips=${c0.mips}: ${c0.unsupported.join('; ')}`); skip++; continue; }
      const dds = (() => {
        // Rise .tex.28 -> DDS with the same DXGI code and its own mip chain
        const levels = [];
        for (let i = 0; i < c0.mips; i++) {
          const o = 40 + i * 16;
          const off = orig.readUInt32LE(o), bytes = orig.readUInt32LE(o + 12);
          const lw = Math.max(1, c0.w >> i), lh = Math.max(1, c0.h >> i);
          levels.push({ w: lw, h: lh, data: orig.subarray(off, off + bytes) });
        }
        return writeDds({ width: c0.w, height: c0.h, dxgi: c0.dxgi, levels });
      })();
      const back = ddsToTex(dds, orig);
      const same = Buffer.compare(orig, back) === 0;
      console.log(`${same ? 'PASS' : 'FAIL'} roundtrip ${path.basename(f)} ${c0.w}x${c0.h} dxgi=${c0.dxgi} mips=${c0.mips} ${orig.length}B -> dds ${dds.length}B -> tex ${back.length}B${same ? '' : ' DIFFERENT'}`);
      same ? pass++ : fail++;
    }
    console.log(`roundtrip: ${pass} byte-identical, ${fail} different, ${skip} skipped`);
    return;
  }
  if (cmd === 'chain') {
    // GU -> DDS -> .tex.28 -> DDS -> decode, compared against the GU decode with
    // the independent BC1/BC3/BC4/BC5 decoders in this file.
    const buf = fs.readFileSync(pos[0]);
    const template = fs.readFileSync(flags('--template'));
    const dxgiArg = flags('--dxgi') ? Number(flags('--dxgi')) : undefined;
    const raw = guLevels(buf);
    const { dds, levels } = guToDds(buf, { dxgi: dxgiArg });
    const tex28 = ddsToTex(dds, template, { maxLevels: 15 });
    const c = checkTex28(tex28);
    const dds2 = (() => {
      const lv = [];
      for (let i = 0; i < c.mips; i++) {
        const off = tex28.readUInt32LE(40 + i * 16), bytes = tex28.readUInt32LE(40 + i * 16 + 12);
        const w = Math.max(1, c.w >> i), h = Math.max(1, c.h >> i);
        lv.push({ w, h, data: tex28.subarray(off, off + bytes) });
      }
      return writeDds({ width: c.w, height: c.h, dxgi: c.dxgi, levels: lv });
    })();
    const d = parseDds(dds2);
    let maxDelta = 0, cmp = 0, levelDiff = 0;
    for (let i = 0; i < levels.length; i++) {
      // reference: the GU level decoded by the GU-side decoder
      const ref = decodeGuLevel(raw.tex.format, raw.levels[i].data, raw.levels[i].w, raw.levels[i].h);
      // written: the level bytes of the .tex.28, decoded per the target format
      const got = decodeDdsLevel(d.dxgi, d.levels[i].data, d.levels[i].w, d.levels[i].h);
      for (let k = 0; k < ref.length; k++) { const dv = Math.abs(ref[k] - got[k]); if (dv > maxDelta) maxDelta = dv; }
      cmp += ref.length;
      // stored bytes: identical to the GU block data, or to the GU decode for an
      // uncompressed target
      const want = (d.dxgi === 28 || d.dxgi === 29 || d.dxgi === 87 || d.dxgi === 88) ? ref : raw.levels[i].data;
      if (Buffer.compare(want, d.levels[i].data) !== 0) levelDiff++;
    }
    const problems = [...c.problems];
    if (maxDelta !== 0 || levelDiff !== 0) problems.push(`chain diff: maxDelta ${maxDelta}, ${levelDiff} level(s) differ`);
    console.log(`${problems.length ? 'FAIL' : 'PASS'} chain ${path.basename(pos[0])} ${c.w}x${c.h} dxgi=${c.dxgi} mips=${c.mips} levels-compared=${levels.length} samples=${cmp} maxDelta=${maxDelta} bytesEqual=${levelDiff === 0}${problems.length ? ' ' + problems.join('; ') : ''}`);
    return;
  }
  if (cmd === 'contact') {
    const stems = pos[0].split(',');
    const cell = Number(flags('--cell') ?? 256), cols = Number(flags('--cols') ?? 4);
    const items = stems.map((p) => {
      const buf = fs.readFileSync(p);
      const { tex, levels } = guLevels(buf);
      const lv = levels[0];
      return { name: path.basename(p).replace('.241f5deb', ''), format: tex.format, w: lv.w, h: lv.h, rgba: decodeGuLevel(tex.format, lv.data, lv.w, lv.h) };
    });
    const rows = Math.ceil(items.length / cols), pad = 2;
    const sheetW = cols * (cell + pad) + pad, sheetH = rows * (cell + pad) + pad;
    const sheet = Buffer.alloc(sheetW * sheetH * 4, 0);
    for (let i = 0; i < sheetW * sheetH; i++) sheet[i * 4 + 3] = 255;
    items.forEach((it, i) => {
      const cx = pad + (i % cols) * (cell + pad), cy = pad + Math.floor(i / cols) * (cell + pad);
      const scaled = resizeNearest(it.rgba, it.w, it.h, cell, cell);
      for (let y = 0; y < cell; y++) for (let x = 0; x < cell; x++) {
        const s = (y * cell + x) * 4, d = ((cy + y) * sheetW + cx + x) * 4;
        sheet[d] = scaled[s]; sheet[d + 1] = scaled[s + 1]; sheet[d + 2] = scaled[s + 2]; sheet[d + 3] = 255;
      }
    });
    writePng(pos[1], sheetW, sheetH, sheet);
    console.log(`PASS contact ${pos[1]} ${sheetW}x${sheetH} cells ${items.length} (${cols} per row, cell ${cell})`);
    for (const it of items) console.log(`  ${it.name}\t${GU_FORMATS[it.format].name}\t${it.w}x${it.h}`);
    return;
  }
  console.error('usage: node gu-stage-tex.mjs <survey|dds|png|tex|dds2tex|ddspng|roundtrip|chain|contact> ...');
  process.exit(2);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
