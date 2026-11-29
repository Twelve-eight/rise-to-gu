#!/usr/bin/env node
// DDS (DX10 header) -> RE Engine texture (.tex.28) writer — extended copy of
// MHRS/tools/dds2tex.mjs (the shared tool is NOT edited).
//
// Additions over the shared tool:
//   * BC3_UNORM / BC3_UNORM_SRGB (DXGI 77 / 78, 16 B per 4x4 block);
//   * uncompressed R8G8B8A8_UNORM / _SRGB (DXGI 28 / 29, 4 B per pixel:
//     row pitch = width*4, level bytes = pitch*height);
//   * BC1/BC4/BC5/BC6H/BC7 as before (71/72, 80/81, 83/84, 95/96, 98/99);
//   * an optional --levels cap and a --check that re-parses the written file.
//
// Header written (little-endian, 0x28 B), then a 16 B record per mip, then the mip data:
//   0x00 "TEX\0"   0x04 u32 28   0x08 u16 width   0x0A u16 height
//   0x0C u32       copied from the template, byte 0x0F high nibble replaced by the mip count
//   0x10 u32       DXGI code (from the DDS)
//   0x14..0x27     copied from the template (0x1C bytes 0..1 = flags/role code; see report)
//   mip record     {u32 absolute data offset, u32 0, u32 row pitch, u32 byte count}
// Mips are contiguous and end at EOF. The template is required: the low bits of
// 0x0C and the words at 0x14..0x27 are not understood, and byte 0x1D carries a
// texture role code (3 = ALP/MSK, 5 = ALBD, 6 = NRMR/NRRT, 7 = cubemap, 8 = LUT),
// so the template must be a texture of the same role.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

// DXGI code -> bytes per 4x4 block; 4 = one 4-byte pixel (uncompressed).
export const BLOCK_BYTES = new Map([
  [71, 8], [72, 8],   // BC1_UNORM / BC1_UNORM_SRGB
  [77, 16], [78, 16], // BC3_UNORM / BC3_UNORM_SRGB
  [80, 8], [81, 8],   // BC4_UNORM / BC4_SNORM
  [83, 16], [84, 16], // BC5_UNORM / BC5_SNORM
  [95, 16], [96, 16], // BC6H_UF16 / BC6H_SF16
  [98, 16], [99, 16], // BC7_UNORM / BC7_UNORM_SRGB
  [28, 4], [29, 4],   // R8G8B8A8_UNORM / _UNORM_SRGB
  [87, 4], [88, 4],   // B8G8R8A8_UNORM / _UNORM_SRGB
]);
export const HEADER_BYTES = 0x28, MIP_ENTRY_BYTES = 16, DDS_HEADER_BYTES = 148;

export function isUncompressed(dxgi) {
  return dxgi === 28 || dxgi === 29 || dxgi === 87 || dxgi === 88;
}

// Row pitch and level byte count of one mip level of a DX10 format.
export function levelPitchBytes(dxgi, w, h) {
  const bpb = BLOCK_BYTES.get(dxgi);
  if (bpb === undefined) throw new Error(`unsupported DXGI format ${dxgi}`);
  if (isUncompressed(dxgi)) return { pitch: w * 4, bytes: w * 4 * h };
  const pitch = Math.ceil(w / 4) * bpb;
  return { pitch, bytes: pitch * Math.ceil(h / 4) };
}

export function parseDds(u8) {
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.byteLength < DDS_HEADER_BYTES || v.getUint32(0, true) !== 0x20534444) throw new Error('not a DDS file');
  if (v.getUint32(84, true) !== 0x30315844) throw new Error('DDS has no DX10 header (legacy FourCC DDS is not supported)');
  const height = v.getUint32(12, true), width = v.getUint32(16, true);
  const mips = Math.max(1, v.getUint32(28, true)), dxgi = v.getUint32(128, true);
  if (v.getUint32(132, true) !== 3 || v.getUint32(140, true) !== 1) throw new Error('only a single 2D texture is supported');
  if (!BLOCK_BYTES.has(dxgi)) throw new Error(`unsupported DXGI format ${dxgi}`);
  const levels = [];
  let at = DDS_HEADER_BYTES;
  for (let i = 0; i < mips; i += 1) {
    const w = Math.max(1, width >>> i), h = Math.max(1, height >>> i);
    const { pitch, bytes } = levelPitchBytes(dxgi, w, h);
    if (at + bytes > u8.byteLength) throw new Error(`DDS mip ${i} runs past the end of the file`);
    levels.push({ w, h, pitch, data: u8.subarray(at, at + bytes) });
    at += bytes;
  }
  return { width, height, dxgi, levels, trailing: u8.byteLength - at };
}

export function ddsToTex(ddsU8, templateU8, { maxLevels = 15 } = {}) {
  if (!templateU8) throw new Error('a template .tex.28 is required');
  const t = new DataView(templateU8.buffer, templateU8.byteOffset, templateU8.byteLength);
  if (t.getUint32(0, true) !== 0x00584554 || t.getUint32(4, true) !== 28) throw new Error('template is not a .tex.28 file');
  const dds = parseDds(ddsU8);
  const levels = dds.levels.slice(0, maxLevels);
  if (dds.width > 0xffff || dds.height > 0xffff || levels.length > 15) throw new Error('texture too large for the .tex.28 header');
  const tableEnd = HEADER_BYTES + MIP_ENTRY_BYTES * levels.length;
  const total = tableEnd + levels.reduce((s, l) => s + l.data.byteLength, 0);
  const out = new Uint8Array(total), v = new DataView(out.buffer);
  out.set(templateU8.subarray(0, HEADER_BYTES), 0);
  v.setUint16(8, dds.width, true);
  v.setUint16(10, dds.height, true);
  out[15] = (out[15] & 0x0f) | (levels.length << 4);
  v.setUint32(16, dds.dxgi, true);
  let at = tableEnd;
  levels.forEach((l, i) => {
    const r = HEADER_BYTES + i * MIP_ENTRY_BYTES;
    v.setUint32(r, at, true);
    v.setUint32(r + 4, 0, true);
    v.setUint32(r + 8, l.pitch, true);
    v.setUint32(r + 12, l.data.byteLength, true);
    out.set(l.data, at);
    at += l.data.byteLength;
  });
  return Buffer.from(out);
}

// Independent structural read-back of a .tex.28 (does not reuse ddsToTex's layout).
export function checkTex28(u8) {
  const b = Buffer.from(u8.buffer ?? u8, u8.byteOffset ?? 0, u8.byteLength);
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.toString('latin1', 0, 4) !== 'TEX\0') throw new Error('bad magic');
  if (v.getUint32(4, true) !== 28) throw new Error('bad version');
  const w = v.getUint16(8, true), h = v.getUint16(10, true), dxgi = v.getUint32(16, true);
  const faces = b[14], mipPerFace = b[15] >> 4;
  const first = v.getUint32(40, true);
  if (first < 40 || (first - 40) % 16) throw new Error(`bad first mip offset ${first}`);
  const mips = (first - 40) / 16;
  const problems = [], unsupported = [];
  if (mipPerFace !== mips) problems.push(`mip nibble ${mipPerFace} != table count ${mips}`);
  if (faces !== 1) unsupported.push(`${faces} faces (cubemap: table = mips*faces records)`);
  let at = first;
  for (let i = 0; i < mips; i++) {
    const o = 40 + i * 16;
    const off = v.getUint32(o, true), pitch = v.getUint32(o + 8, true), bytes = v.getUint32(o + 12, true);
    const lw = Math.max(1, w >> (i % Math.max(1, mipPerFace))), lh = Math.max(1, h >> (i % Math.max(1, mipPerFace)));
    const want = levelPitchBytes(dxgi, lw, lh);
    if (off !== at) problems.push(`mip ${i} offset ${off} != ${at}`);
    if (pitch !== want.pitch) problems.push(`mip ${i} pitch ${pitch} != ${want.pitch}`);
    if (bytes !== want.bytes) problems.push(`mip ${i} bytes ${bytes} != ${want.bytes}`);
    at += bytes;
  }
  if (at !== b.length) unsupported.push(`${b.length - at} bytes past the last mip record (volume texture slices?)`);
  return { w, h, dxgi, mips, faces, mipPerFace, role: b[0x1d], flags: b[0x1c], first, problems, unsupported };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), ti = args.indexOf('--template');
  const template = ti >= 0 ? args[ti + 1] : undefined;
  const li = args.indexOf('--levels');
  const maxLevels = li >= 0 ? Number(args[li + 1]) : 15;
  const skip = new Set();
  if (ti >= 0) { skip.add(ti); skip.add(ti + 1); }
  if (li >= 0) { skip.add(li); skip.add(li + 1); }
  const [inp, out] = args.filter((_, i) => !skip.has(i));
  if (!inp || !out || !template) {
    console.error('usage: node dds2tex-ext.mjs <in.dds> <out.tex.28> --template <orig.tex.28> [--levels n]');
    process.exit(2);
  }
  try {
    const tex = ddsToTex(fs.readFileSync(inp), fs.readFileSync(template), { maxLevels });
    fs.writeFileSync(out, tex);
    const c = checkTex28(tex);
    console.log(`wrote ${out} ${c.w}x${c.h} dxgi=${c.dxgi} mips=${c.mips} role=${c.role} ${c.problems.length ? 'PROBLEMS ' + c.problems.join('; ') : 'check ok'}`);
  } catch (e) { console.error(e.message); process.exit(1); }
}
