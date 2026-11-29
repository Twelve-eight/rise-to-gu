#!/usr/bin/env node
// MHGU normal map (Switch TEX, BC5) -> uncompressed RGBA8 DDS laid out as a Rise NRRT source.
//
// SPDX-License-Identifier: MIT
// Own code; no game data. Reads the player's own extracted files.
//
//   node tools/gunm2nrrt.mjs <gu_NM.241f5deb> <out.dds> [--rough 0..255] [--trans 0..255] [--flip-g]
//
// Then compress and pack (same chain as the ALBD, DEVLOG 2026-10-25):
//   texconv -f BC7_UNORM -m 0 -y -o <dir> <out.dds>
//   node tools/dds2tex.mjs <dir>/<out>.dds gu_em001_NRRT.tex.28 --template <vanilla em001_00_NRRT.tex.28>
//
// Output channels follow the vanilla Rise NRRT layout measured on em001_00_NRRT.tex.28
// (2026-10-26, decoded to RGBA8): only the G/A pair lies on the unit disk (95.0 %; R/G 83.6 %),
// R mean 197.7, B mean 25.0. So R = roughness (--rough, default 198), G = normal Y,
// B = translucency (--trans, default 25), A = normal X [I: channel names from the measured
// statistics plus the RE-Engine NRRT naming; X/Y assignment within G/A is not separately proven].
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { readTex, deswizzle } from "../../MHGU/tools/mhgu/tex2dds.mjs";

// BC4 block (8 B) -> 16 values.
function bc4(src, o, out) {
  const a0 = src[o], a1 = src[o + 1], pal = [a0, a1];
  if (a0 > a1) for (let i = 1; i < 7; i += 1) pal.push(Math.round(((7 - i) * a0 + i * a1) / 7));
  else { for (let i = 1; i < 5; i += 1) pal.push(Math.round(((5 - i) * a0 + i * a1) / 5)); pal.push(0, 255); }
  let bits = 0n;
  for (let i = 0; i < 6; i += 1) bits |= BigInt(src[o + 2 + i]) << BigInt(8 * i);
  for (let i = 0; i < 16; i += 1) out[i] = pal[Number((bits >> BigInt(3 * i)) & 7n)];
}

export function decodeGuNormal(buf, label) {
  const t = readTex(buf, label);
  if (t.format !== 0x1f) throw new Error(`${label}: TEX format 0x${t.format.toString(16)} is not BC5 (0x1f)`);
  const bw = Math.ceil(t.width / 4), bh = Math.ceil(t.height / 4), pitch = bw * 16;
  const end = t.mips > 1 ? t.mipOffsets[1] : buf.length;
  const lin = deswizzle(buf.subarray(t.mipOffsets[0], end), pitch, bh);
  const r = new Uint8Array(16), g = new Uint8Array(16);
  const rgba = Buffer.alloc(t.width * t.height * 4);
  for (let by = 0; by < bh; by += 1) for (let bx = 0; bx < bw; bx += 1) {
    const o = by * pitch + bx * 16;
    bc4(lin, o, r); bc4(lin, o + 8, g);
    for (let i = 0; i < 16; i += 1) {
      const x = bx * 4 + (i & 3), y = by * 4 + (i >> 2);
      if (x >= t.width || y >= t.height) continue;
      const p = (y * t.width + x) * 4;
      rgba[p] = r[i]; rgba[p + 1] = g[i];
    }
  }
  return { width: t.width, height: t.height, rgba };
}

export function rgbaDds(width, height, rgba) {
  const h = Buffer.alloc(148);
  h.write("DDS ", 0); h.writeUInt32LE(124, 4); h.writeUInt32LE(0x100f, 8);
  h.writeUInt32LE(height, 12); h.writeUInt32LE(width, 16); h.writeUInt32LE(width * 4, 20); h.writeUInt32LE(1, 28);
  h.writeUInt32LE(32, 76); h.writeUInt32LE(4, 80); h.write("DX10", 84); h.writeUInt32LE(0x1000, 108);
  h.writeUInt32LE(28, 128); h.writeUInt32LE(3, 132); h.writeUInt32LE(1, 140);
  return Buffer.concat([h, rgba]);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // --flat WxH: no GU normal map exists (em017_00 Cephadrome ships BM / BM+A / env_BM only); write a flat normal
  // (X = Y = 128) of that size in the same channel layout. <gu_NM> is then "-".
  const args = process.argv.slice(2), pos = [];
  let rough = 198, alpha = 25, flipG = false, flat = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--rough") rough = Number(args[++i]);
    else if (args[i] === "--trans") alpha = Number(args[++i]);
    else if (args[i] === "--flip-g") flipG = true;
    else if (args[i] === "--flat") flat = /^(\d+)x(\d+)$/.exec(args[++i] ?? "");
    else pos.push(args[i]);
  }
  if (pos.length !== 2 || !(rough >= 0 && rough <= 255) || !(alpha >= 0 && alpha <= 255) || (flat === null && pos[0] === "-")) {
    console.error("usage: gunm2nrrt.mjs <gu_NM | - with --flat WxH> <out.dds> [--rough 0..255] [--trans 0..255] [--flip-g] [--flat WxH]"); process.exit(2);
  }
  try {
    const n = flat ? { width: +flat[1], height: +flat[2], rgba: Buffer.alloc(+flat[1] * +flat[2] * 4, 128) }
      : decodeGuNormal(fs.readFileSync(pos[0]), pos[0]);
    let sr = 0, sg = 0;
    for (let p = 0; p < n.rgba.length; p += 4) {
      if (flipG) n.rgba[p + 1] = 255 - n.rgba[p + 1];
      const nx = n.rgba[p], ny = n.rgba[p + 1];
      n.rgba[p] = rough; n.rgba[p + 1] = ny; n.rgba[p + 2] = alpha; n.rgba[p + 3] = nx; sr += nx; sg += ny;
    }
    const px = n.width * n.height;
    fs.writeFileSync(pos[1], rgbaDds(n.width, n.height, n.rgba));
    console.log(JSON.stringify({ out: pos[1], width: n.width, height: n.height, meanR: +(sr / px).toFixed(2), meanG: +(sg / px).toFixed(2), rough, alpha, flipG }));
  } catch (e) { console.error(e.message); process.exit(1); }
}
