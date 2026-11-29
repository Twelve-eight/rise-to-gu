#!/usr/bin/env node
// RE Engine texture (.tex.28) -> DDS exporter for Monster Hunter Rise: Sunbreak
// (PC/Steam).
//
// SPDX-License-Identifier: MIT
// Licensed under the GNU General Public License v3.0 or later (see LICENSE at the
// repository root). This file is own code: only format facts were taken from
// docs/formats/mesh-motion.md section R3 (".tex.28"), which is the write-up of the
// local probes under MHRS-private/mesh-motion-probe/ (logs/slices/r3-tex.txt, the
// hex-dumped headers, and .tmp/reports-mhrs/r3-tex.md, the 20-record mip-table
// decode). No third-party source was copied and no game data is embedded here.
//
// Input layout (mesh-motion.md R3; every offset is absolute, little-endian):
//   0x00  u32  "TEX\0" = 0x00584554
//   0x04  u32  version 28, the ".28" extension suffix
//   0x08  u16  width
//   0x0A  u16  height
//   0x0C  u32  packed; the high nibble of byte 0x0F is 16 * mip count [I, 3/3]
//   0x10  u32  DXGI format code
//   0x14  u32  0xFFFFFFFF in 3/3 samples; meaning unknown, not used
//   0x18  u32  0 in 3/3 samples; not used
//   0x1C  u32  flags [U], not used
//   0x20  u64  0 in 3/3 samples; not used
//   0x28  ...  mip table, 16 B per record:
//                +0 u32 data offset (absolute), +4 u32 0, +8 u32 row pitch,
//                +12 u32 data byte count
// The table ends where the first mip's data starts, so
//   mipCount = (u32@0x28 - 0x28) / 16       (3/3 samples: 136 -> 6, 152 -> 7).
// Mip i is max(1, width >> i) x max(1, height >> i) [I: the halving is only
// observed on power-of-two chains; R3 probed no non-square or non-POT texture,
// and the per-mip pitch/size checks reject a file that disagrees]; in all
// samples the chain stops at 8x8 instead of running down to 1x1, which is legal
// in DDS.
//
// Output: a DDS file with the DX10 extension header. The DXGI code from 0x10 is
// copied unchanged, the mip count and the top mip byte count become the DDS mip
// count and linear size, and every mip contributes exactly
//   ceil(w/4) * ceil(h/4) * blockBytes
// bytes - the block count the stored row pitch already implies. Bytes a record
// may hold beyond that count are not copied, because a DDS consumer recomputes
// the same block count from width, height and format. The output is always one
// 2D texture (resourceDimension 3, arraySize 1, miscFlag 0): no sample was a
// cube or an array [I: a cube or array source would become one 2D DDS instead of
// being refused].
//
// Blocks (DXGI codes; these ten are accepted, anything else throws). R3's 23-file
// sweep only contains 71, 72, 80, 98 and 99; 81/83/84/95/96 are the other
// UNORM/SNORM/HDR members of the same four families, so their block sizes come
// from the DXGI enum and not from an MHRS sample [I]:
//   71 BC1_UNORM   8 B     72 BC1_UNORM_SRGB   8 B
//   80 BC4_UNORM   8 B     81 BC4_SNORM        8 B
//   83 BC5_UNORM  16 B     84 BC5_SNORM       16 B
//   95 BC6H_UF16  16 B     96 BC6H_SF16       16 B
//   98 BC7_UNORM  16 B     99 BC7_UNORM_SRGB  16 B
//
// Checks, all of which throw and none of which repair anything:
//   - magic, version 28, non-zero width/height, supported DXGI code;
//   - 0x28 + 16*mipCount == u32@0x28, mipCount >= 1, table fully inside the file;
//   - per mip: the data offset equals the end of the previous mip's data (R3
//     says the mips are contiguous and the last ends at the file end, without a
//     count in that sentence; it holds in all 20 records of the 3-file slice - a
//     gap or an overlap means the table was not understood), the row pitch
//     equals ceil(w/4)*blockBytes (20/20 records in the 3-file slice; R3 reports
//     the same identity on 23/23 files),
//     the byte count is >= the block requirement, and the data lies inside the
//     file;
//   - the last mip does not run past EOF.
// Only surfaced, never asserted:
//   - byte 0x0F's high nibble (mip count encoded as 16*mipCount [I]) - a
//     disagreement yields a stderr warning;
//   - the second u32 of a mip record (0 in all 20 dumped records; [U] pad or the
//     high half of a 64-bit offset) - non-zero yields a stderr warning;
//   - trailing bytes after the last mip (0 in 3/3 samples) - reported as a number;
//   - the header words at 0x14, 0x18, 0x1C and 0x20, which the export never reads.
//
// DDS layout written (little-endian; 148 B of header, then the mip data):
//   0   "DDS "                         4   u32 124 (header size)
//   8   u32 flags CAPS|HEIGHT|WIDTH|PIXELFORMAT|LINEARSIZE, plus MIPMAPCOUNT
//       when mipCount > 1
//   12  u32 height                     16  u32 width
//   20  u32 linear size (top mip bytes) 24  u32 depth 0
//   28  u32 mip count                  32  44 B zero (reserved1[11])
//   76  DDS_PIXELFORMAT: size 32, flags DDPF_FOURCC, fourCC "DX10", bit count 0,
//       four masks 0
//   108 u32 caps TEXTURE, plus COMPLEX|MIPMAP when mipCount > 1; 112..124 zero
//   128 DDS_HEADER_DXT10: dxgiFormat = the code from 0x10, resourceDimension 3
//       (TEXTURE2D), miscFlag 0, arraySize 1, miscFlags2 0
//   148 mip data in file order, smallest last, byte-identical to the .tex.28
//
// Usage:
//   node tools/tex2dds.mjs <in.tex.28> <out.dds>
//
// The command writes the DDS and prints a JSON summary to stdout. A malformed
// file or an unsupported format exits 1 with a message; usage errors exit 2.

import fs from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------------------
// .tex.28 facts (mesh-motion.md R3)
// ---------------------------------------------------------------------------

const TEX_MAGIC = 0x00584554; // "TEX\0" as a little-endian u32
const TEX_VERSION = 28;
const HEADER_BYTES = 0x28; // width/height/format + 8 B table-leftover at 0x20
const MIP_ENTRY_BYTES = 16;
const WIDTH_OFFSET = 8;
const HEIGHT_OFFSET = 10;
const MIP_COUNT_NIBBLE_OFFSET = 15; // high nibble = mip count [I, 3/3]
const FORMAT_OFFSET = 16;
const FIRST_MIP_OFFSET = HEADER_BYTES; // u32@0x28 = data offset of mip 0
const MAX_MIPS = 32; // sanity bound; the longest chain a u16 dimension can have is 16

// DXGI code -> 4x4 block size. Only these ten codes are converted; the MHRS .tex
// samples use 71, 72, 80, 98 and 99 (mesh-motion.md R3).
const BLOCK_FORMATS = new Map([
  [71, { name: "BC1_UNORM", blockBytes: 8 }],
  [72, { name: "BC1_UNORM_SRGB", blockBytes: 8 }],
  [80, { name: "BC4_UNORM", blockBytes: 8 }],
  [81, { name: "BC4_SNORM", blockBytes: 8 }],
  [83, { name: "BC5_UNORM", blockBytes: 16 }],
  [84, { name: "BC5_SNORM", blockBytes: 16 }],
  [95, { name: "BC6H_UF16", blockBytes: 16 }],
  [96, { name: "BC6H_SF16", blockBytes: 16 }],
  [98, { name: "BC7_UNORM", blockBytes: 16 }],
  [99, { name: "BC7_UNORM_SRGB", blockBytes: 16 }],
]);

const SUPPORTED_CODES = [...BLOCK_FORMATS.keys()].join(", ");

// DDS header constants (Microsoft DDS / DDS_HEADER_DXT10).
const DDS_MAGIC = "DDS ";
const DDS_HEADER_BYTES = 124;
const DDS_PIXELFORMAT_BYTES = 32;
const DDS_DX10_HEADER_BYTES = 20;
const DDS_FILE_HEADER_BYTES = 4 + DDS_HEADER_BYTES + DDS_DX10_HEADER_BYTES; // 148

const DDSD_CAPS = 0x00000001;
const DDSD_HEIGHT = 0x00000002;
const DDSD_WIDTH = 0x00000004;
const DDSD_PIXELFORMAT = 0x00001000;
const DDSD_MIPMAPCOUNT = 0x00020000;
const DDSD_LINEARSIZE = 0x00080000;

const DDPF_FOURCC = 0x00000004;

const DDSCAPS_COMPLEX = 0x00000008;
const DDSCAPS_TEXTURE = 0x00001000;
const DDSCAPS_MIPMAP = 0x00400000;

const D3D10_RESOURCE_DIMENSION_TEXTURE2D = 3;

class TexError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "TexError";
    this.details = details;
  }
}

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

function hex8(value) {
  return (value >>> 0).toString(16).padStart(8, "0");
}

function need(pos, length, limit, what) {
  if (!Number.isInteger(pos) || pos < 0 || pos + length > limit) {
    throw new TexError(`${what}: ${length} B read at ${pos} runs past the limit ${limit}`, {
      what,
      pos,
      length,
      limit,
    });
  }
}

function blocksX(width) {
  return (width + 3) >>> 2;
}

function blocksY(height) {
  return (height + 3) >>> 2;
}

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

// Returns the decoded header and mip table. The pixel bytes are not touched, so
// the result is cheap for a 350 KB texture; `parseTex` is exported for tooling
// that only wants the metadata.
export function parseTex(u8) {
  if (!(u8 instanceof Uint8Array)) {
    throw new TexError("parseTex expects the file bytes as a Uint8Array or Buffer");
  }
  const limit = u8.byteLength;
  need(0, HEADER_BYTES, limit, "header");
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

  const magic = view.getUint32(0, true);
  if (magic !== TEX_MAGIC) {
    throw new TexError(`magic: expected "TEX\\0" (0x${hex8(TEX_MAGIC)}), got 0x${hex8(magic)}`, { magic });
  }
  const version = view.getUint32(4, true);
  if (version !== TEX_VERSION) {
    throw new TexError(`version: expected ${TEX_VERSION} (.tex.28), got ${version}`, { version });
  }

  const width = view.getUint16(WIDTH_OFFSET, true);
  const height = view.getUint16(HEIGHT_OFFSET, true);
  if (width === 0 || height === 0) {
    throw new TexError(`dimensions: width ${width} x height ${height} is not a texture`, { width, height });
  }

  const formatCode = view.getUint32(FORMAT_OFFSET, true);
  const format = BLOCK_FORMATS.get(formatCode);
  if (!format) {
    throw new TexError(
      `DXGI format: ${formatCode} is not a supported block format (supported: ${SUPPORTED_CODES})`,
      { formatCode, supported: [...BLOCK_FORMATS.keys()] },
    );
  }

  const dataOffset = view.getUint32(FIRST_MIP_OFFSET, true);
  if (dataOffset <= HEADER_BYTES || (dataOffset - HEADER_BYTES) % MIP_ENTRY_BYTES !== 0) {
    throw new TexError(
      `mip table: u32@0x28 = ${dataOffset} (0x${hex8(dataOffset)}) does not end an integral number of 16 B records after 0x28`,
      { dataOffset, tableOffset: HEADER_BYTES },
    );
  }
  const mipCount = (dataOffset - HEADER_BYTES) / MIP_ENTRY_BYTES;
  if (mipCount < 1 || mipCount > MAX_MIPS) {
    throw new TexError(`mip table: computed mip count ${mipCount} is outside 1..${MAX_MIPS}`, { mipCount });
  }
  need(HEADER_BYTES, mipCount * MIP_ENTRY_BYTES, limit, "mip table");

  const warnings = [];
  const mips = [];
  let mipWidth = width;
  let mipHeight = height;
  let expectedOffset = dataOffset;

  for (let index = 0; index < mipCount; index += 1) {
    const record = HEADER_BYTES + index * MIP_ENTRY_BYTES;
    const offset = view.getUint32(record, true);
    const reserved = view.getUint32(record + 4, true);
    const pitch = view.getUint32(record + 8, true);
    const size = view.getUint32(record + 12, true);

    const expectedPitch = blocksX(mipWidth) * format.blockBytes;
    const dataBytes = blocksY(mipHeight) * expectedPitch;

    if (offset !== expectedOffset) {
      throw new TexError(
        `mip ${index}: data offset ${offset} (0x${hex8(offset)}) does not start at the end of the previous mip (${expectedOffset}); the recorded mips are contiguous in all probe samples`,
        { index, offset, expectedOffset },
      );
    }
    if (pitch !== expectedPitch) {
      throw new TexError(
        `mip ${index}: row pitch ${pitch} (0x${hex8(pitch)}) but ${mipWidth}x${mipHeight} ${format.name} needs ceil(${mipWidth}/4)*${format.blockBytes} = ${expectedPitch}`,
        { index, pitch, expectedPitch, width: mipWidth, height: mipHeight, format: format.name },
      );
    }
    if (size < dataBytes) {
      throw new TexError(
        `mip ${index}: ${size} stored data bytes are fewer than the ${dataBytes} the ${mipWidth}x${mipHeight} ${format.name} blocks need`,
        { index, size, dataBytes },
      );
    }
    need(offset, dataBytes, limit, `mip ${index} data`);
    if (reserved !== 0) {
      warnings.push(`mip ${index}: reserved word is 0x${hex8(reserved)}, not 0; it is ignored (meaning undocumented)`);
    }

    mips.push({
      index,
      width: mipWidth,
      height: mipHeight,
      offset,
      pitch,
      size,
      dataBytes,
      reserved,
    });

    expectedOffset = offset + size;
    mipWidth = Math.max(1, mipWidth >> 1);
    mipHeight = Math.max(1, mipHeight >> 1);
  }

  const dataEnd = mips[mipCount - 1].offset + mips[mipCount - 1].size;
  if (dataEnd > limit) {
    throw new TexError(
      `mip data: the mip chain ends at ${dataEnd} but the file is ${limit} B (file truncated)`,
      { dataEnd, limit },
    );
  }

  // Cross-check against the packed mip count at byte 0x0F. It is an [I] reading
  // (3/3 samples: 0x60 for 6 mips, 0x70 for 7), so a mismatch warns instead of
  // throwing: the table-end identity above is the authoritative source.
  const nibble = u8[MIP_COUNT_NIBBLE_OFFSET] >>> 4;
  if (nibble !== 0 && nibble !== mipCount) {
    warnings.push(
      `byte 0x0F high nibble is ${nibble} but the mip table holds ${mipCount} records; using the table`,
    );
  }

  return {
    magic,
    version,
    width,
    height,
    format: { code: formatCode, ...format },
    mipCount,
    tableOffset: HEADER_BYTES,
    tableBytes: mipCount * MIP_ENTRY_BYTES,
    dataOffset,
    dataEnd,
    trailingBytes: limit - dataEnd,
    mips,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// DDS writer
// ---------------------------------------------------------------------------

function writeDdsHeader(out, parsed) {
  const topMip = parsed.mips[0];
  const hasMips = parsed.mipCount > 1;

  out.write(DDS_MAGIC, 0, 4, "latin1");
  out.writeUInt32LE(DDS_HEADER_BYTES, 4);

  let flags = DDSD_CAPS | DDSD_HEIGHT | DDSD_WIDTH | DDSD_PIXELFORMAT | DDSD_LINEARSIZE;
  if (hasMips) flags |= DDSD_MIPMAPCOUNT;
  out.writeUInt32LE(flags >>> 0, 8);

  out.writeUInt32LE(parsed.height, 12);
  out.writeUInt32LE(parsed.width, 16);
  out.writeUInt32LE(topMip.dataBytes, 20); // DDSD_LINEARSIZE
  out.writeUInt32LE(0, 24); // depth
  out.writeUInt32LE(parsed.mipCount, 28);
  // reserved1[11] at 32..75 stays zero from Buffer.alloc.

  out.writeUInt32LE(DDS_PIXELFORMAT_BYTES, 76);
  out.writeUInt32LE(DDPF_FOURCC, 80);
  out.write("DX10", 84, 4, "latin1");
  out.writeUInt32LE(0, 88); // RGBBitCount
  out.writeUInt32LE(0, 92); // RBitMask
  out.writeUInt32LE(0, 96); // GBitMask
  out.writeUInt32LE(0, 100); // BBitMask
  out.writeUInt32LE(0, 104); // ABitMask

  let caps = DDSCAPS_TEXTURE;
  if (hasMips) caps |= DDSCAPS_COMPLEX | DDSCAPS_MIPMAP;
  out.writeUInt32LE(caps >>> 0, 108);
  out.writeUInt32LE(0, 112); // caps2
  out.writeUInt32LE(0, 116); // caps3
  out.writeUInt32LE(0, 120); // caps4
  out.writeUInt32LE(0, 124); // reserved2

  out.writeUInt32LE(parsed.format.code, 128); // dxgiFormat, copied unchanged
  out.writeUInt32LE(D3D10_RESOURCE_DIMENSION_TEXTURE2D, 132);
  out.writeUInt32LE(0, 136); // miscFlag
  out.writeUInt32LE(1, 140); // arraySize
  out.writeUInt32LE(0, 144); // miscFlags2
}

// Converts one .tex.28 file image into a DDS file image. Throws TexError when the
// source does not match the documented layout; never repairs anything.
export function texToDds(u8) {
  return ddsFromParsed(u8, parseTex(u8));
}

// The conversion proper: `parsed` must come from parseTex(u8), whose checks are
// what make the offsets and sizes below safe to use.
function ddsFromParsed(u8, parsed) {
  let dataBytes = 0;
  for (const mip of parsed.mips) dataBytes += mip.dataBytes;

  const out = Buffer.alloc(DDS_FILE_HEADER_BYTES + dataBytes);
  writeDdsHeader(out, parsed);

  let cursor = DDS_FILE_HEADER_BYTES;
  for (const mip of parsed.mips) {
    out.set(u8.subarray(mip.offset, mip.offset + mip.dataBytes), cursor);
    cursor += mip.dataBytes;
  }
  if (cursor !== out.length) {
    throw new TexError(`internal: wrote ${cursor} B into a ${out.length} B buffer`, { cursor, length: out.length });
  }
  return out;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usageText() {
  return [
    "Usage:",
    "  node tools/tex2dds.mjs <in.tex.28> <out.dds>",
    "",
    "Converts one MHRS texture to a DDS with a DX10 header. The DXGI format code,",
    "the mip count and the top mip byte count come from the .tex.28 header and mip",
    "table (docs/formats/mesh-motion.md R3); every mip contributes exactly",
    "ceil(w/4)*ceil(h/4)*blockBytes bytes, copied in table order.",
    "Supported DXGI codes: BC1 71/72, BC4 80/81, BC5 83/84, BC6H 95/96, BC7 98/99.",
    "The command prints a JSON summary. A malformed file or any other format exits",
    "1; usage errors exit 2.",
  ].join("\n");
}

function run(argv) {
  if (argv.length === 0) throw new UsageError("missing <in.tex.28> <out.dds>");
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usageText());
    return 0;
  }
  const options = argv.filter((argument) => argument.startsWith("-"));
  if (options.length > 0) throw new UsageError(`unknown option ${options[0]}`);
  if (argv.length !== 2) {
    throw new UsageError(`takes exactly <in.tex.28> <out.dds>, got ${argv.length} argument(s)`);
  }

  const [input, output] = argv;
  let bytes;
  try {
    bytes = fs.readFileSync(input);
  } catch (err) {
    throw new TexError(`cannot read ${input} (${err.code || err.message})`);
  }

  const parsed = parseTex(bytes);
  for (const warning of parsed.warnings) console.error(`warning: ${warning}`);

  const dds = ddsFromParsed(bytes, parsed);
  const outFile = path.resolve(output);
  try {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
  } catch (err) {
    throw new TexError(`cannot create the directory of ${outFile} (${err.code || err.message})`);
  }
  try {
    fs.writeFileSync(outFile, dds);
  } catch (err) {
    throw new TexError(`cannot write ${outFile} (${err.code || err.message})`);
  }

  const summary = {
    file: input,
    output: outFile,
    bytes: bytes.byteLength,
    width: parsed.width,
    height: parsed.height,
    dxgiFormat: parsed.format.code,
    dxgiName: parsed.format.name,
    blockBytes: parsed.format.blockBytes,
    mipCount: parsed.mipCount,
    mips: parsed.mips.map((mip) => ({
      index: mip.index,
      width: mip.width,
      height: mip.height,
      offset: mip.offset,
      dataBytes: mip.dataBytes,
    })),
    topMipBytes: parsed.mips[0].dataBytes,
    trailingBytes: parsed.trailingBytes,
    ddsBytes: dds.length,
    warnings: parsed.warnings,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  return 0;
}

const invokedDirectly = (() => {
  const argument = process.argv[1];
  if (!argument) return false;
  try {
    // fs.realpathSync accepts a file: URL, so the guard needs no extra import.
    return fs.realpathSync(argument) === fs.realpathSync(new URL(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  try {
    run(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`error: ${err.message}`);
      console.error(usageText());
      process.exit(2);
    }
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
