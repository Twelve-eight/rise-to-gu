#!/usr/bin/env node
// DDS (DX10 header) -> RE Engine texture (.tex.28) for Monster Hunter Rise: Sunbreak (PC).
//
// SPDX-License-Identifier: MIT
// Own code. The layout is the inverse of tools/tex2dds.mjs (facts: docs/formats/mesh-motion.md
// section R3). No game data is embedded.
//
//   node tools/dds2tex.mjs <in.dds> <out.tex.28> --template <orig.tex.28>
//
// Header written (little-endian, 0x28 B), then a 16 B record per mip, then the mip data:
//   0x00 "TEX\0"   0x04 u32 28   0x08 u16 width   0x0A u16 height
//   0x0C u32       copied from the template, byte 0x0F high nibble replaced by the mip count
//   0x10 u32 DXGI code (from the DDS)
//   0x14..0x27     copied from the template (meaning unknown, never read by tex2dds)
//   mip record     {u32 absolute data offset, u32 0, u32 row pitch = ceil(w/4)*blockBytes,
//                   u32 byte count = ceil(w/4)*ceil(h/4)*blockBytes}
// Mips are contiguous; the last ends at EOF. The template is required because the words at
// 0x0C..0x0F (low bits) and 0x14..0x27 are not understood; copying them from the texture being
// replaced keeps whatever the engine expects there.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const BLOCK_BYTES = new Map([[71, 8], [72, 8], [80, 8], [81, 8], [83, 16], [84, 16], [95, 16], [96, 16], [98, 16], [99, 16]]);
const HEADER_BYTES = 0x28, MIP_ENTRY_BYTES = 16, DDS_HEADER_BYTES = 148;

export function parseDds(u8) {
  const v = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (u8.byteLength < DDS_HEADER_BYTES || v.getUint32(0, true) !== 0x20534444) throw new Error("not a DDS file");
  if (v.getUint32(84, true) !== 0x30315844) throw new Error("DDS has no DX10 header (legacy FourCC DDS is not supported)");
  const height = v.getUint32(12, true), width = v.getUint32(16, true);
  const mips = Math.max(1, v.getUint32(28, true)), dxgi = v.getUint32(128, true);
  if (v.getUint32(132, true) !== 3 || v.getUint32(140, true) !== 1) throw new Error("only a single 2D texture is supported");
  const blockBytes = BLOCK_BYTES.get(dxgi);
  if (!blockBytes) throw new Error(`unsupported DXGI format ${dxgi}`);
  const levels = [];
  let at = DDS_HEADER_BYTES;
  for (let i = 0; i < mips; i += 1) {
    const w = Math.max(1, width >>> i), h = Math.max(1, height >>> i);
    const pitch = Math.ceil(w / 4) * blockBytes, bytes = pitch * Math.ceil(h / 4);
    if (at + bytes > u8.byteLength) throw new Error(`DDS mip ${i} runs past the end of the file`);
    levels.push({ pitch, data: u8.subarray(at, at + bytes) });
    at += bytes;
  }
  return { width, height, dxgi, levels };
}

export function ddsToTex(ddsU8, templateU8) {
  if (!templateU8) throw new Error("a template .tex.28 is required");
  const t = new DataView(templateU8.buffer, templateU8.byteOffset, templateU8.byteLength);
  if (t.getUint32(0, true) !== 0x00584554 || t.getUint32(4, true) !== 28) throw new Error("template is not a .tex.28 file");
  const dds = parseDds(ddsU8);
  if (dds.width > 0xffff || dds.height > 0xffff || dds.levels.length > 15) throw new Error("texture too large for the .tex.28 header");
  const tableEnd = HEADER_BYTES + MIP_ENTRY_BYTES * dds.levels.length;
  const total = tableEnd + dds.levels.reduce((s, l) => s + l.data.byteLength, 0);
  const out = new Uint8Array(total), v = new DataView(out.buffer);
  out.set(templateU8.subarray(0, HEADER_BYTES), 0);
  v.setUint16(8, dds.width, true);
  v.setUint16(10, dds.height, true);
  out[15] = (out[15] & 0x0f) | (dds.levels.length << 4);
  v.setUint32(16, dds.dxgi, true);
  let at = tableEnd;
  dds.levels.forEach((l, i) => {
    const r = HEADER_BYTES + i * MIP_ENTRY_BYTES;
    v.setUint32(r, at, true);
    v.setUint32(r + 4, 0, true);
    v.setUint32(r + 8, l.pitch, true);
    v.setUint32(r + 12, l.data.byteLength, true);
    out.set(l.data, at);
    at += l.data.byteLength;
  });
  return out;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), ti = args.indexOf("--template");
  const template = ti >= 0 ? args[ti + 1] : undefined;
  const [inp, out] = args.filter((_, i) => i !== ti && i !== ti + 1);
  if (!inp || !out || !template) {
    console.error("usage: node tools/dds2tex.mjs <in.dds> <out.tex.28> --template <orig.tex.28>");
    process.exit(2);
  }
  try {
    fs.writeFileSync(out, ddsToTex(fs.readFileSync(inp), fs.readFileSync(template)));
    console.log(`wrote ${out}`);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
