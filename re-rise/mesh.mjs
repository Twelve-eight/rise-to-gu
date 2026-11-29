#!/usr/bin/env node
// RE Engine mesh (MESH) reader for Monster Hunter Rise: Sunbreak (PC/Steam).
// SPDX-License-Identifier: MIT
//
// Reads `.mesh.2109148288`: the vertex buffer description, the element (stream)
// table and the LOD / group / submesh table. Format: docs/formats/mesh-motion.md,
// section P5 (`.mesh` vertices and indices) and the section "网格 LOD / 子网格表".
// Bytes were checked against the pre-made dumps
// MHRS-private/mesh-motion-probe/logs/slices/r2-mesh.txt (sm031_002_01, 2144 B,
// full hex) and .../logs/glm-submesh.txt (four samples: f_wst350, m_wst335,
// m_leg602, sm031).
//
// Layout (little-endian; every offset is file-relative):
//
//   0..127        128 B header
//     +0  u32 magic = "MESH"
//     +4  u32 version = 0x014160A8
//     +8  u32 file length
//     +24 u64 LOD header offset = 128
//     +80 u64 vertex buffer (VB) block offset
//     the remaining u64 slots are exposed as `u64Table` but never interpreted:
//     only +24 and +80 are documented as offsets (e.g. +16 is 852099 in a
//     212752 B file, so it is not an offset at all).
//   VB block, 64 B:
//     +0  u64 E element table offset
//     +8  u64 D vertex bytes offset
//     +16 u64 I index bytes offset
//     +32 u32 vertex byte count
//     +36 u32 index byte count
//     +40 u16 element count (equals the table's entry count in 4/4 samples)
//     +42 u16 second count, always 5 in 4/4 samples, meaning unknown
//     +44/+48 u32 0, +52 i32 -D, +56/+60 u32 0 in 4/4 samples (not interpreted).
//   E..D          element table: 8 B entries {u16 type, u16 bytes per vertex,
//                 u32 stream offset}. Streams are NOT interleaved: each one is a
//                 contiguous run over the whole vertex block, in entry order, so
//                 the streams partition [D, I). Type 0 is the position stream,
//                 3 x f32, 12 B per vertex.
//   D..I          vertex bytes, then I.. u16 indices.
//   LOD header at u64@24:
//     +0  u8 LOD count
//     +56 u64 LOD pointer array
//   LOD struct:
//     +0  u8 group count
//     +4  f32 switch distance
//     +8  u64 group pointer array
//   group, 16 B, followed directly by its submesh records:
//     +0  u8 group id
//     +1  u8 submesh count
//     +8  u32 vertex count of the group
//     +12 u32 sum of its submesh index counts, each rounded up to even
//   submesh, 24 B:
//     +0  u32 material index
//     +4  u32 index count
//     +8  u32 index start
//     +12 u32 vertex base
//     +16 8 B zero in 4/4 samples (not interpreted)
//
// Bone block (header u64@48 = BB, read by parseBones; samples: em001_00,
// em002_00, em001_00_tail, em024_00 mod, m_leg602, m_wst335, f_wst350):
//   BB+0  u32 bone count N, BB+4 u32 palette size C, BB+8/+12 u32 0 (7/7)
//   BB+16 u64 hierarchy: N x 16 B {u16 index, i16 parent (-1 = root), three more
//         u16 whose meaning is [U], three u16 0}
//   BB+24 u64 local (parent-relative bind) matrix: N x 64 B
//   BB+32 u64 world (bind) matrix: N x 64 B
//   BB+40 u64 inverse of BB+32 (world -> bone): N x 64 B
//   BB+48     inline C x u16 palette, palette slot -> bone index
//   A 64 B matrix is row-vector affine: 0..2 / 4..6 / 8..10 are the rotation
//   rows, 12..14 the translation, 3/7/11/15 = 0/0/0/1. The 3x3 part is
//   orthonormal (max dev 8.3e-8 over 7 samples), BB+40 is the inverse of BB+32
//   (7/7) and world_i == local_i * world_parent for every non-root bone
//   (116/116 em001_00, 117/117 em002_00). The four tables tile [BB+16, u64@96),
//   the material slot table, in 7/7 samples; parseBones only warns when they do
//   not, because the tiling is a layout observation and not a consumed field.
//   Static meshes have u64@48 == 0 (sm031_002_01) and therefore no bones.
//   The field reading matches gu2mesh.mjs hostInfo (world at BB+32, translation
//   at +48, palette at BB+48, parent i16 at hierarchy +2, bone i -> name table
//   entry materialCount + i); parseBones is the shared reader for that layout.
//
// Bone names come from the name table at u64@120: materialCount = u8@129
// entries first (the u16 material slot table is at u64@96), then N bone names.
// Read exactly materialCount + N u64 offsets: some files follow the table with
// one extra 0 u64 (em001_00, m_leg602, m_wst335, f_wst350) and some start the
// string area right at the table end (em002_00, sm031_002_01, em024_00 mod), so
// scanning for a 0 entry is not a valid count rule.
//
// Checks performed by parseMesh; any mismatch throws instead of returning data:
//   - magic, version and u32@8 == file length; u64@24 == 128;
//   - the VB block is inside the file and the element table does not overlap it;
//   - E + 8*elementCount == D, D + vertex bytes == I, I + index bytes <= EOF and
//     EOF - (I + index bytes) <= 8 (the documented 0/4/8 B tail padding);
//   - index bytes are even (u16 indices);
//   - the element streams are contiguous from offset 0 and tile the vertex block;
//   - every stream extent divides by its stride; all streams hold the same vertex
//     count except the last, which may hold at most 2 extra vertices of padding;
//   - exactly one type-0 element, stride 12; vertexCount = the stream count;
//   - submeshes of all LODs, in LOD/group/submesh order, start where the previous
//     one ended rounded up to even, and their union covers the index buffer
//     (index count is either the last end or the last end rounded up to even -
//     sm031 is the documented 67 -> 68 case);
//   - each group's +12 value equals the sum of its submeshes' counts rounded up;
//   - group vertex counts sum to vertexCount and every submesh vertex base lies
//     inside its group's vertex range.
//
// Not fatal, reported in `warnings` instead (documented as [I] / unconfirmed):
//   - a LOD switch distance that does not increase over the previous LOD. The doc
//     calls it monotonic, but sm031 is 7757.1, 31913.3, 0.05, so this cannot be an
//     assertion;
//   - a non-zero submesh tail (the last 8 B of the 24 B record).
//
// Checks performed by parseBones; any mismatch throws instead of returning data:
//   - magic, version and u32@8 == file length (same header rule as parseMesh);
//   - the bone block is at or after the 128 B header and holds its 48 B header
//     plus the inline palette;
//   - every present table (hierarchy, local, world, inverse world) lies inside
//     the file, does not start before the header and does not overlap another
//     table or the palette;
//   - every palette entry is a bone index (< N);
//   - materialCount + N name offsets are inside the file, do not point into the
//     offset table and end in a NUL inside the file;
//   - the material slot table points at existing name-table entries.
// Not fatal, reported in `warnings`: tables that do not tile, a zero table
// pointer with N > 0 (matrices read as null), a parent index >= its own index,
// duplicate bone names, a non-finite matrix element.
//
// Output: parseBones(buf) -> {
//   present, boneCount, paletteSize, palette: [bone index per slot],
//   materialCount, materialSlots, materialNames, nameCount,
//   bones: [{ index, name, parent, paletteSlot, hierarchy: [8 u16],
//            local, world, inverseWorld: [16 f32] | null }],
//   offsets: { block, hierarchy, local, world, inverseWorld, palette,
//              materialSlots, nameTable },
//   warnings: [string]
// }
// `present` is false for a static mesh (u64@48 == 0): boneCount 0, empty bone
// list, null table offsets. `parent` is -1 for a root. `paletteSlot` is -1 when
// the bone is not in the skin palette. Matrices are row-vector affine (see the
// bone-block section); `hierarchy` is the raw 16 B record, only [0] (index) and
// [1] (parent) are interpreted.
//
// Output: parseMesh(buf) -> {
//   vertexCount, indexCount,
//   elements: [{ type, stride, offset }],
//   lods: [{ index, groupCount, switchDistance, groups: [{ index, id,
//            submeshCount, vertexCount, vertexBase, alignedIndexCount,
//            submeshes: [{ index, material, indexCount, indexStart,
//                          vertexBase }] }] }],
//   header: { u64Table, lodHeader, vertexBufferBlock },
//   vertexBuffer: { elementTable, vertexData, indexData, vertexBytes,
//                   indexBytes, elementCount, secondCount },
//   warnings: [string],
//   readPositions(vertexIndex, count = 1) -> [[x, y, z], ...]
// }
// `vertexBase` of a group is the running sum of the preceding groups' vertex
// counts in LOD order: the group header has no base field, and the doc records
// that the counts sum to the mesh's vertex count and that submesh bases fall
// inside their group's range (4/4 samples). `u64Table` values above 2^53 are
// decimal strings (JSON-safe integers).
//
// CLI: node tools/mesh.mjs <file>
// prints { file, bytes, vertexCount, indexCount, header, vertexBuffer, elements,
// lods, warnings } as JSON; exit code 1 on a malformed file, 2 on a usage error.
//
// CLI: node tools/mesh.mjs bones <file> [--no-matrices] [--inverse]
// prints one TSV row per bone, after a column-name header line:
//   index, name, parent, parentName, paletteSlot, local00..local33,
//   world00..world33 [, inverseWorld00..inverseWorld33 with --inverse]
// `--no-matrices` keeps only the five hierarchy columns. Bone count, palette
// size and material count go to stderr, so stdout stays one row per bone
// (a static mesh prints the header line and no rows). Exit code 1 on a
// malformed file, 2 on a usage error.
//
// Read-only by construction: the input is read once with fs.readFileSync and
// never written; the only output is stdout (plus stderr diagnostics).

import fs from "node:fs";

// ---------------------------------------------------------------------------
// Constants (P5 + LOD/submesh section)
// ---------------------------------------------------------------------------

const HEADER_BYTES = 128;
const MESH_MAGIC = 0x4853454d; // "MESH" as a little-endian u32
// 0x014160a8 = vanilla Rise; 0x0141d2b8 = same layout, written by the Lagiacrus 2.0 mod meshes
// (.tmp/reports-rds/lagi-mesh.md: every structural check passes with only the version patched).
const MESH_VERSIONS = new Set([0x014160a8, 0x0141d2b8]);
const LOD_HEADER_SLOT = 24; // header u64 index 3
const VERTEX_BUFFER_SLOT = 80; // header u64 index 10
const VERTEX_BUFFER_BYTES = 64; // E == VB + 64 in 4/4 samples
const ELEMENT_BYTES = 8;
const LOD_ARRAY_OFFSET = 56; // inside the LOD header
const LOD_MIN_BYTES = 16; // u8 +0, f32 +4, u64 +8
const GROUP_BYTES = 16;
const SUBMESH_BYTES = 24;
const POSITION_TYPE = 0;
const POSITION_STRIDE = 12; // 3 x f32 per vertex
const INDEX_BYTES = 2; // u16 indices (P5)
const MAX_LAST_STREAM_SLACK = 2; // last stream holds 0..2 extra vertices of padding
const MAX_INDEX_TAIL = 12; // EOF - (I + index bytes): 0/4/8 B in 4/4 samples; vanilla em002_00.mesh has 12 zero bytes (2026-10-26)

// Bone block (header u64@48), see the bone-block section of the header comment.
const BONE_BLOCK_SLOT = 48; // header u64 index 6; 0 for a static mesh
const MATERIAL_COUNT_OFFSET = 129; // u8 material count (== .mdf2 u16@6)
const MATERIAL_SLOT_TABLE_SLOT = 96; // header u64: u16 per material slot -> name table
const NAME_TABLE_SLOT = 120; // header u64: u64 name offsets, then the strings
const BONE_HIERARCHY_SLOT = 16; // inside the bone block
const BONE_LOCAL_SLOT = 24;
const BONE_WORLD_SLOT = 32;
const BONE_INVERSE_WORLD_SLOT = 40;
const BONE_PALETTE_OFFSET = 48; // inline u16 palette, palette size entries
const BONE_BLOCK_HEAD_BYTES = 48;
const BONE_HIERARCHY_BYTES = 16; // {u16 index, i16 parent, 6 x u16 [U]}
const BONE_MATRIX_BYTES = 64; // 16 x f32, row-vector affine
const BONE_HIERARCHY_WORDS = BONE_HIERARCHY_BYTES / 2;

class MeshError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = "MeshError";
    this.details = details;
  }
}

class UsageError extends Error {}

// ---------------------------------------------------------------------------
// Small readers
// ---------------------------------------------------------------------------

function hex8(value) {
  return (value >>> 0).toString(16).padStart(8, "0");
}

function need(pos, length, limit, what) {
  if (!Number.isInteger(pos) || pos < 0 || pos + length > limit) {
    throw new MeshError(`${what}: ${length} B read at ${pos} runs past the limit ${limit}`, {
      what,
      pos,
      length,
      limit,
    });
  }
}

function readU64(view, pos, limit, what) {
  need(pos, 8, limit, what);
  const value = view.getBigUint64(pos, true);
  if (value > 9007199254740991n) {
    throw new MeshError(`${what}: 64-bit value ${value} is outside the JSON-safe integer range`, {
      what,
      pos,
    });
  }
  return Number(value);
}

// JSON has no int64: keep small values as numbers, everything else as decimal.
function u64Value(value) {
  return value <= 9007199254740991n ? Number(value) : value.toString();
}

// Index counts are padded to an even count so the next run starts 4-byte
// aligned: an odd-count submesh is followed by one skipped u16 index.
function pad2(value) {
  return value + (value & 1);
}

// Mesh string tables are ASCII; decode byte by byte so a Buffer and a plain
// Uint8Array behave the same (Buffer#toString(encoding, start, end) only works
// on Buffer).
function latin1String(u8, start, end) {
  let out = "";
  for (let i = start; i < end; i += 1) out += String.fromCharCode(u8[i]);
  return out;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

export function parseMesh(buf) {
  if (!(buf instanceof Uint8Array)) {
    throw new MeshError("parseMesh expects the file bytes as a Uint8Array or Buffer");
  }

  const u8 = buf;
  const length = u8.length;
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

  // --- header ---------------------------------------------------------------
  need(0, HEADER_BYTES, length, "header");
  const magic = view.getUint32(0, true);
  if (magic !== MESH_MAGIC) {
    throw new MeshError(`bad mesh magic 0x${hex8(magic)} at offset 0, expected "MESH" (P1)`, { magic });
  }
  const version = view.getUint32(4, true);
  if (!MESH_VERSIONS.has(version)) {
    const expected = [...MESH_VERSIONS].map(v => `0x${hex8(v)}`).join(" or ");
    throw new MeshError(`unsupported mesh version 0x${hex8(version)}, expected ${expected} (P1)`, {
      version,
      expected: [...MESH_VERSIONS],
    });
  }
  const declaredLength = view.getUint32(8, true);
  if (declaredLength !== length) {
    throw new MeshError(`header u32@8 is ${declaredLength}, but the file is ${length} B (P1: u32@8 is the file length)`, {
      declaredLength,
      length,
    });
  }

  const u64Table = new Array(HEADER_BYTES / 8);
  for (let i = 0; i < u64Table.length; i += 1) {
    u64Table[i] = u64Value(view.getBigUint64(i * 8, true));
  }

  const lodHeader = readU64(view, LOD_HEADER_SLOT, length, "header u64@24 (LOD header)");
  if (lodHeader !== HEADER_BYTES) {
    throw new MeshError(`header u64@24 is ${lodHeader}, expected ${HEADER_BYTES} (the LOD header follows the 128 B header table)`, {
      lodHeader,
      expected: HEADER_BYTES,
    });
  }

  // --- vertex buffer block --------------------------------------------------
  const vertexBuffer = readU64(view, VERTEX_BUFFER_SLOT, length, "header u64@80 (vertex buffer block)");
  need(vertexBuffer, VERTEX_BUFFER_BYTES, length, "vertex buffer block");
  const elementTable = readU64(view, vertexBuffer, length, "vertex buffer +0 (element table)");
  const vertexData = readU64(view, vertexBuffer + 8, length, "vertex buffer +8 (vertex bytes)");
  const indexData = readU64(view, vertexBuffer + 16, length, "vertex buffer +16 (index bytes)");
  const vertexBytes = view.getUint32(vertexBuffer + 32, true);
  const indexBytes = view.getUint32(vertexBuffer + 36, true);
  const elementCount = view.getUint16(vertexBuffer + 40, true);
  const secondCount = view.getUint16(vertexBuffer + 42, true);

  if (elementTable < vertexBuffer + VERTEX_BUFFER_BYTES) {
    throw new MeshError(
      `element table at ${elementTable} overlaps the ${VERTEX_BUFFER_BYTES} B vertex buffer block at ${vertexBuffer} (E == VB + 64 in 4/4 samples)`,
      { elementTable, vertexBuffer, expectedMinimum: vertexBuffer + VERTEX_BUFFER_BYTES },
    );
  }
  if (elementCount === 0) {
    throw new MeshError("element count 0: the vertex layout needs at least the type-0 position stream (P5)", { elementCount });
  }
  if (vertexData !== elementTable + ELEMENT_BYTES * elementCount) {
    throw new MeshError(
      `element table [${elementTable}, +8*${elementCount}) must end where the vertex bytes start: ` +
        `${elementTable} + ${ELEMENT_BYTES * elementCount} != ${vertexData} (u16@VB+40 = element count, P5)`,
      { elementTable, elementCount, vertexData },
    );
  }
  if (vertexData + vertexBytes !== indexData) {
    throw new MeshError(
      `vertex bytes at ${vertexData} + ${vertexBytes} B end at ${vertexData + vertexBytes}, but the index bytes start at ${indexData} (D + vertex bytes == I in 4/4 samples)`,
      { vertexData, vertexBytes, indexData },
    );
  }
  if (indexData + indexBytes > length) {
    throw new MeshError(`index bytes [${indexData}, ${indexData + indexBytes}) run past the ${length} B file`, {
      indexData,
      indexBytes,
      length,
    });
  }
  const indexTail = length - (indexData + indexBytes);
  if (indexTail > MAX_INDEX_TAIL) {
    throw new MeshError(
      `index bytes end at ${indexData + indexBytes}, leaving ${indexTail} B before EOF; only 0/4/8 B of alignment padding are documented (P5)`,
      { indexEnd: indexData + indexBytes, indexTail, length },
    );
  }
  if (indexBytes % INDEX_BYTES !== 0) {
    throw new MeshError(`index byte count ${indexBytes} is not a multiple of ${INDEX_BYTES} (u16 indices, P5)`, { indexBytes });
  }
  const indexCount = indexBytes / INDEX_BYTES;

  // --- element table --------------------------------------------------------
  const elements = new Array(elementCount);
  for (let i = 0; i < elementCount; i += 1) {
    const base = elementTable + ELEMENT_BYTES * i;
    elements[i] = {
      type: view.getUint16(base, true),
      stride: view.getUint16(base + 2, true),
      offset: view.getUint32(base + 4, true),
    };
  }

  // --- stream contiguity and vertex count -----------------------------------
  // Each stream is one contiguous run; the runs are ordered by their offset and
  // together cover the whole vertex block.
  const unitCounts = new Array(elementCount);
  let streamCursor = 0;
  for (let i = 0; i < elementCount; i += 1) {
    const element = elements[i];
    if (element.stride === 0) {
      throw new MeshError(`element ${i} (type ${element.type}) has stride 0`, { element: i, type: element.type });
    }
    if (element.offset !== streamCursor) {
      throw new MeshError(
        `element ${i} (type ${element.type}) starts its stream at ${element.offset}, expected ${streamCursor}: ` +
          "the element streams tile the vertex block in table order (P5)",
        { element: i, type: element.type, offset: element.offset, expected: streamCursor },
      );
    }
    const extent = (i + 1 < elementCount ? elements[i + 1].offset : vertexBytes) - element.offset;
    if (extent <= 0) {
      throw new MeshError(`element ${i} (type ${element.type}) has an empty stream at ${element.offset}`, {
        element: i,
        type: element.type,
        offset: element.offset,
      });
    }
    if (extent % element.stride !== 0) {
      throw new MeshError(
        `element ${i} (type ${element.type}) stream of ${extent} B does not divide into ${element.stride} B vertices`,
        { element: i, type: element.type, extent, stride: element.stride },
      );
    }
    unitCounts[i] = extent / element.stride;
    streamCursor = element.offset + extent;
  }
  if (streamCursor !== vertexBytes) {
    throw new MeshError(`element streams end at ${streamCursor}, but the vertex bytes end at ${vertexBytes}`, {
      streamEnd: streamCursor,
      vertexBytes,
    });
  }

  let lastStreamSurplus = null;
  const vertexCount = Math.min(...unitCounts);
  for (let i = 0; i < elementCount; i += 1) {
    const count = unitCounts[i];
    const isLast = i === elementCount - 1;
    if (!isLast && count !== vertexCount) {
      throw new MeshError(
        `element ${i} (type ${elements[i].type}) holds ${count} vertices, but the smallest stream count is ${vertexCount}; ` +
          "only the last stream may carry trailing padding (P5)",
        { element: i, count, vertexCount },
      );
    }
    if (isLast && count < vertexCount) {
      throw new MeshError(
        `last element (type ${elements[i].type}) holds ${count} vertices, fewer than the ${vertexCount} of the other streams (P5)`,
        { element: i, count, vertexCount },
      );
    }
    if (isLast && count > vertexCount + MAX_LAST_STREAM_SLACK) {
      // Vanilla em059_00.mesh: type-5 stream holds 20772 vs 19908 (2026-10-26
      // KbRiseMeshAll); the extra units are unread, so report instead of rejecting.
      lastStreamSurplus = { element: i, type: elements[i].type, count, vertexCount };
    }
  }
  if (vertexCount === 0) {
    throw new MeshError("the position stream holds no vertices", { vertexCount });
  }

  const positionElements = elements.filter((element) => element.type === POSITION_TYPE);
  if (positionElements.length !== 1) {
    throw new MeshError(
      `found ${positionElements.length} type-0 (position) elements, expected exactly 1 (P5)`,
      { count: positionElements.length },
    );
  }
  const position = positionElements[0];
  if (position.stride !== POSITION_STRIDE) {
    throw new MeshError(`position element stride is ${position.stride}, expected ${POSITION_STRIDE} (3 x f32, P5)`, {
      stride: position.stride,
      expected: POSITION_STRIDE,
    });
  }

  // --- LOD / group / submesh table ------------------------------------------
  const warnings = [];
  if (lastStreamSurplus) {
    const s = lastStreamSurplus;
    warnings.push(
      `last element (type ${s.type}) holds ${s.count} vertices, ${s.count - s.vertexCount} more than the other streams; ` +
        `only 0..${MAX_LAST_STREAM_SLACK} were documented as padding (P5), extra units are not read`,
    );
  }
  const lodCount = view.getUint8(lodHeader);
  if (lodCount === 0) {
    throw new MeshError(`LOD header at ${lodHeader} declares 0 LODs, but the mesh has ${vertexCount} vertices`, {
      lodHeader,
      lodCount,
    });
  }
  const lodArray = readU64(view, lodHeader + LOD_ARRAY_OFFSET, length, "LOD header +56 (LOD pointer array)");
  if (lodArray + 8 * lodCount > length) {
    throw new MeshError(`the ${lodCount} LOD pointers at ${lodArray} run past the ${length} B file`, {
      lodArray,
      lodCount,
      length,
    });
  }

  const lods = new Array(lodCount);
  let groupVertexCursor = 0; // base of the next group: counts are consecutive in LOD order
  let indexCursor = 0; // next expected index start (already rounded up to even)
  let lastIndexEnd = 0;
  let previousDistance = null;

  for (let i = 0; i < lodCount; i += 1) {
    const lodOffset = readU64(view, lodArray + 8 * i, length, `LOD pointer ${i}`);
    need(lodOffset, LOD_MIN_BYTES, length, `LOD ${i}`);
    const groupCount = view.getUint8(lodOffset);
    const switchDistance = view.getFloat32(lodOffset + 4, true);
    if (previousDistance !== null && !(switchDistance > previousDistance)) {
      warnings.push(
        `LOD ${i}: switch distance ${switchDistance} does not increase over LOD ${i - 1} (${previousDistance}); ` +
          "the monotonic reading is [I] in mesh-motion.md and fails on sm031, so this is not fatal",
      );
    }
    previousDistance = switchDistance;
    const groupArray = readU64(view, lodOffset + 8, length, `LOD ${i} group pointer array`);
    if (groupArray + 8 * groupCount > length) {
      throw new MeshError(`LOD ${i}: ${groupCount} group pointers at ${groupArray} run past the ${length} B file`, {
        lod: i,
        groupArray,
        groupCount,
        length,
      });
    }

    const groups = new Array(groupCount);
    for (let j = 0; j < groupCount; j += 1) {
      const groupOffset = readU64(view, groupArray + 8 * j, length, `LOD ${i} group pointer ${j}`);
      need(groupOffset, GROUP_BYTES, length, `LOD ${i} group ${j} header`);
      const id = view.getUint8(groupOffset);
      const submeshCount = view.getUint8(groupOffset + 1);
      const groupVertexCount = view.getUint32(groupOffset + 8, true);
      const alignedIndexCount = view.getUint32(groupOffset + 12, true);
      const groupVertexBase = groupVertexCursor;
      need(groupOffset + GROUP_BYTES, SUBMESH_BYTES * submeshCount, length, `LOD ${i} group ${j} submesh records`);
      if (groupVertexCursor + groupVertexCount > vertexCount) {
        throw new MeshError(
          `group vertex ranges exceed the vertex buffer: LOD ${i} group ${j} ends at vertex ${groupVertexCursor + groupVertexCount}, ` +
            `but the position stream holds ${vertexCount}`,
          { lod: i, group: j, groupVertexBase, groupVertexCount, vertexCount },
        );
      }

      const submeshes = new Array(submeshCount);
      let alignedSum = 0;
      for (let k = 0; k < submeshCount; k += 1) {
        const base = groupOffset + GROUP_BYTES + SUBMESH_BYTES * k;
        const material = view.getUint32(base, true);
        const submeshIndexCount = view.getUint32(base + 4, true);
        const indexStart = view.getUint32(base + 8, true);
        const vertexBase = view.getUint32(base + 12, true);
        if (indexStart !== indexCursor) {
          throw new MeshError(
            `LOD ${i} group ${j} submesh ${k} starts its indices at ${indexStart}, expected ${indexCursor}: ` +
              "submeshes are contiguous, each count rounded up to even (LOD/submesh section)",
            { lod: i, group: j, submesh: k, indexStart, expected: indexCursor },
          );
        }
        const insideGroup =
          groupVertexCount > 0
            ? vertexBase >= groupVertexBase && vertexBase < groupVertexBase + groupVertexCount
            : vertexBase === groupVertexBase;
        if (!insideGroup) {
          throw new MeshError(
            `LOD ${i} group ${j} submesh ${k} vertex base ${vertexBase} is outside the group's vertex range ` +
              `[${groupVertexBase}, ${groupVertexBase + groupVertexCount})`,
            { lod: i, group: j, submesh: k, vertexBase, groupVertexBase, groupVertexCount },
          );
        }
        const tailA = view.getUint32(base + 16, true);
        const tailB = view.getUint32(base + 20, true);
        if (tailA !== 0 || tailB !== 0) {
          warnings.push(
            `LOD ${i} group ${j} submesh ${k}: trailing 8 B are 0x${hex8(tailA)} 0x${hex8(tailB)}, not zero as in 4/4 samples ` +
              "(layout [U], record stays 24 B)",
          );
        }
        submeshes[k] = { index: k, material, indexCount: submeshIndexCount, indexStart, vertexBase };
        const padded = pad2(submeshIndexCount);
        alignedSum += padded;
        indexCursor = indexStart + padded;
        lastIndexEnd = indexStart + submeshIndexCount;
      }
      if (alignedSum !== alignedIndexCount) {
        throw new MeshError(
          `LOD ${i} group ${j} declares ${alignedIndexCount} index slots, but its submesh counts rounded up to even sum to ${alignedSum} ` +
            "(LOD/submesh section, 18/18 LODs)",
          { lod: i, group: j, alignedIndexCount, alignedSum },
        );
      }
      groupVertexCursor += groupVertexCount;
      groups[j] = {
        index: j,
        id,
        submeshCount,
        vertexCount: groupVertexCount,
        vertexBase: groupVertexBase,
        alignedIndexCount,
        submeshes,
      };
    }

    lods[i] = { index: i, groupCount, switchDistance, groups };
  }

  if (groupVertexCursor !== vertexCount) {
    throw new MeshError(
      `group vertex counts sum to ${groupVertexCursor}, but the position stream holds ${vertexCount} vertices ` +
        "(equal in 4/4 samples)",
      { groupVertexSum: groupVertexCursor, vertexCount },
    );
  }
  if (indexCount !== lastIndexEnd && indexCount !== pad2(lastIndexEnd)) {
    throw new MeshError(
      `submesh indices cover [0, ${lastIndexEnd}) (rounded up to even: ${pad2(lastIndexEnd)}), ` +
        `but the index buffer holds ${indexCount} u16 indices: submeshes must cover the whole buffer ` +
        "(sm031 is the documented 67 -> 68 case)",
      { submeshEnd: lastIndexEnd, paddedSubmeshEnd: pad2(lastIndexEnd), indexCount },
    );
  }

  // --- convenience reader ---------------------------------------------------
  // Vertex indices are those used by the LOD groups above (0 .. vertexCount-1).
  function readPositions(vertexIndex, count = 1) {
    if (!Number.isInteger(vertexIndex) || !Number.isInteger(count) || count < 1) {
      throw new MeshError(
        `readPositions expects an integer vertex index and a positive count, got ${String(vertexIndex)}, ${String(count)}`,
        { vertexIndex, count },
      );
    }
    if (vertexIndex < 0 || vertexIndex + count > vertexCount) {
      throw new MeshError(
        `readPositions(${vertexIndex}, ${count}) is outside the ${vertexCount} vertices of the position stream`,
        { vertexIndex, count, vertexCount },
      );
    }
    const first = vertexData + position.offset + vertexIndex * POSITION_STRIDE;
    const out = new Array(count);
    for (let k = 0; k < count; k += 1) {
      const pos = first + k * POSITION_STRIDE;
      out[k] = [view.getFloat32(pos, true), view.getFloat32(pos + 4, true), view.getFloat32(pos + 8, true)];
    }
    return out;
  }

  return {
    vertexCount,
    indexCount,
    elements,
    lods,
    header: { u64Table, lodHeader, vertexBufferBlock: vertexBuffer },
    vertexBuffer: {
      elementTable,
      vertexData,
      indexData,
      vertexBytes,
      indexBytes,
      elementCount,
      secondCount,
    },
    warnings,
    readPositions,
  };
}

// ---------------------------------------------------------------------------
// Bone block (header u64@48)
// ---------------------------------------------------------------------------

// Reads the bone block, the palette and the material/bone names of a mesh. Works
// on the raw file bytes (no parseMesh needed), so callers that only want the
// rig - gu2mesh.mjs hostInfo and lmt2mot.mjs read the same fields by hand - can
// share one implementation. Static meshes (u64@48 == 0) return present: false.
export function parseBones(buf) {
  if (!(buf instanceof Uint8Array)) {
    throw new MeshError("parseBones expects the file bytes as a Uint8Array or Buffer");
  }

  const u8 = buf;
  const length = u8.length;
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

  // --- header ---------------------------------------------------------------
  need(0, HEADER_BYTES, length, "header");
  const magic = view.getUint32(0, true);
  if (magic !== MESH_MAGIC) {
    throw new MeshError(`bad mesh magic 0x${hex8(magic)} at offset 0, expected "MESH" (P1)`, { magic });
  }
  const version = view.getUint32(4, true);
  if (!MESH_VERSIONS.has(version)) {
    const expected = [...MESH_VERSIONS].map((v) => `0x${hex8(v)}`).join(" or ");
    throw new MeshError(`unsupported mesh version 0x${hex8(version)}, expected ${expected} (P1)`, {
      version,
      expected: [...MESH_VERSIONS],
    });
  }
  const declaredLength = view.getUint32(8, true);
  if (declaredLength !== length) {
    throw new MeshError(`header u32@8 is ${declaredLength}, but the file is ${length} B (P1: u32@8 is the file length)`, {
      declaredLength,
      length,
    });
  }

  const warnings = [];
  const materialCount = view.getUint8(MATERIAL_COUNT_OFFSET);
  const materialSlotTable = readU64(view, MATERIAL_SLOT_TABLE_SLOT, length, "header u64@96 (material slot table)");
  const nameTable = readU64(view, NAME_TABLE_SLOT, length, "header u64@120 (name table)");
  const block = readU64(view, BONE_BLOCK_SLOT, length, "header u64@48 (bone block)");

  // --- names (materials first, then bones) ----------------------------------
  const boneCount = block === 0 ? 0 : view.getUint32(block, true);
  const paletteSize = block === 0 ? 0 : view.getUint32(block + 4, true);
  const nameCount = materialCount + boneCount;
  const tableEnd = nameTable + 8 * nameCount;
  need(nameTable, 8 * nameCount, length, `name table (${materialCount} material + ${boneCount} bone offsets)`);
  const names = new Array(nameCount);
  for (let i = 0; i < nameCount; i += 1) {
    const pos = readU64(view, nameTable + 8 * i, length, `name offset ${i}`);
    if (pos < tableEnd || pos >= length) {
      throw new MeshError(
        `name ${i} string offset ${pos} is outside the string area [${tableEnd}, ${length}) ` +
          `(the ${materialCount} material + ${boneCount} bone offsets come first)`,
        { index: i, pos, tableEnd, length },
      );
    }
    const end = u8.indexOf(0, pos);
    if (end < 0) {
      throw new MeshError(`name ${i} at ${pos} has no NUL before EOF`, { index: i, pos });
    }
    names[i] = latin1String(u8, pos, end);
  }

  need(materialSlotTable, 2 * materialCount, length, "material slot table");
  const materialSlots = new Array(materialCount);
  for (let slot = 0; slot < materialCount; slot += 1) {
    const nameIndex = view.getUint16(materialSlotTable + 2 * slot, true);
    if (nameIndex >= nameCount) {
      throw new MeshError(`material slot ${slot} points at name ${nameIndex}, but the name table holds ${nameCount}`, {
        slot,
        nameIndex,
        nameCount,
      });
    }
    materialSlots[slot] = nameIndex;
  }
  const materialNames = materialSlots.map((nameIndex) => names[nameIndex]);

  const offsets = {
    block,
    hierarchy: null,
    local: null,
    world: null,
    inverseWorld: null,
    palette: null,
    materialSlots: materialSlotTable,
    nameTable,
  };
  if (block === 0) {
    // Static mesh: no bone block (sm031_002_01), so no bones and no matrices.
    return {
      present: false,
      boneCount: 0,
      paletteSize: 0,
      palette: [],
      bones: [],
      materialCount,
      materialSlots,
      materialNames,
      nameCount,
      offsets,
      warnings,
    };
  }

  // --- block header and the four tables -------------------------------------
  if (block < HEADER_BYTES) {
    throw new MeshError(`bone block at ${block} overlaps the ${HEADER_BYTES} B header`, { block });
  }
  need(block, BONE_BLOCK_HEAD_BYTES, length, "bone block header");
  const paletteStart = block + BONE_PALETTE_OFFSET;
  need(paletteStart, 2 * paletteSize, length, "bone block palette");

  const tables = [
    { key: "hierarchy", slot: BONE_HIERARCHY_SLOT, bytes: BONE_HIERARCHY_BYTES * boneCount },
    { key: "local", slot: BONE_LOCAL_SLOT, bytes: BONE_MATRIX_BYTES * boneCount },
    { key: "world", slot: BONE_WORLD_SLOT, bytes: BONE_MATRIX_BYTES * boneCount },
    { key: "inverseWorld", slot: BONE_INVERSE_WORLD_SLOT, bytes: BONE_MATRIX_BYTES * boneCount },
  ];
  const regions = [
    { what: "mesh header", start: 0, end: HEADER_BYTES },
    { what: "bone palette", start: paletteStart, end: paletteStart + 2 * paletteSize },
  ];
  for (const table of tables) {
    table.offset = readU64(view, block + table.slot, length, `bone block +${table.slot} (${table.key} table)`);
    table.present = table.offset !== 0;
    if (!table.present) {
      if (boneCount > 0) {
        warnings.push(`bone ${table.key} table pointer is 0 with ${boneCount} bones: matrices read as null`);
      }
      continue;
    }
    if (boneCount === 0) continue;
    if (table.offset < HEADER_BYTES) {
      throw new MeshError(`bone ${table.key} table at ${table.offset} overlaps the ${HEADER_BYTES} B header`, {
        table: table.key,
        offset: table.offset,
      });
    }
    need(table.offset, table.bytes, length, `bone ${table.key} table`);
    regions.push({ what: `bone ${table.key} table`, start: table.offset, end: table.offset + table.bytes });
  }

  regions.sort((a, b) => a.start - b.start);
  for (let i = 1; i < regions.length; i += 1) {
    const previous = regions[i - 1];
    const current = regions[i];
    if (current.start < previous.end) {
      throw new MeshError(
        `${current.what} [${current.start}, ${current.end}) overlaps ${previous.what} [${previous.start}, ${previous.end})`,
        { current, previous },
      );
    }
  }

  if (boneCount > 0 && tables.every((table) => table.present)) {
    let cursor = tables[0].offset;
    let tiled = true;
    for (const table of tables) {
      if (table.offset !== cursor) tiled = false;
      cursor = table.offset + table.bytes;
    }
    if (!tiled) {
      warnings.push(
        `bone tables at ${tables.map((t) => `${t.key}=${t.offset}`).join(", ")} do not tile in hierarchy/local/world/inverseWorld order ` +
          "(they do in 7/7 samples); the layout is not consumed, so this is not fatal",
      );
    }
  }

  // --- palette --------------------------------------------------------------
  const palette = new Array(paletteSize);
  const paletteSlotOf = new Array(boneCount).fill(-1);
  for (let slot = 0; slot < paletteSize; slot += 1) {
    const bone = view.getUint16(paletteStart + 2 * slot, true);
    if (bone >= boneCount) {
      throw new MeshError(
        `palette slot ${slot} is bone ${bone}, but the block declares ${boneCount} bones ` +
          "(vertex skin indices index palette slots, mesh-motion.md)",
        { slot, bone, boneCount },
      );
    }
    if (paletteSlotOf[bone] >= 0) {
      warnings.push(`bone ${bone} fills palette slots ${paletteSlotOf[bone]} and ${slot}`);
    } else {
      paletteSlotOf[bone] = slot;
    }
    palette[slot] = bone;
  }

  // --- bones ----------------------------------------------------------------
  const nonFinite = new Map();
  const readMatrix = (table, index) => {
    if (!table.present) return null;
    const base = table.offset + BONE_MATRIX_BYTES * index;
    const out = new Array(BONE_MATRIX_BYTES / 4);
    let bad = 0;
    for (let k = 0; k < out.length; k += 1) {
      out[k] = view.getFloat32(base + 4 * k, true);
      if (!Number.isFinite(out[k])) bad += 1;
    }
    if (bad > 0) nonFinite.set(table.key, (nonFinite.get(table.key) ?? 0) + bad);
    return out;
  };

  const bones = new Array(boneCount);
  const nameOwners = new Map();
  for (let i = 0; i < boneCount; i += 1) {
    let hierarchy = null;
    let parent = -1;
    if (tables[0].present) {
      const base = tables[0].offset + BONE_HIERARCHY_BYTES * i;
      hierarchy = new Array(BONE_HIERARCHY_WORDS);
      for (let k = 0; k < BONE_HIERARCHY_WORDS; k += 1) hierarchy[k] = view.getUint16(base + 2 * k, true);
      if (hierarchy[0] !== i) {
        warnings.push(`bone ${i}: hierarchy record index field is ${hierarchy[0]}, not ${i} (records are in bone order)`);
      }
      parent = view.getInt16(base + 2, true);
      if (parent < -1 || parent >= boneCount) {
        throw new MeshError(`bone ${i} parent ${parent} is outside -1..${boneCount - 1}`, { bone: i, parent, boneCount });
      }
      if (parent >= i) {
        warnings.push(`bone ${i} parent ${parent} does not come before it, so the hierarchy is not topological`);
      }
    }
    const name = names[materialCount + i];
    if (nameOwners.has(name)) {
      warnings.push(`bone name ${JSON.stringify(name)} is used by bones ${nameOwners.get(name)} and ${i}`);
    } else {
      nameOwners.set(name, i);
    }
    bones[i] = {
      index: i,
      name,
      parent,
      paletteSlot: paletteSlotOf[i],
      hierarchy,
      local: readMatrix(tables[1], i),
      world: readMatrix(tables[2], i),
      inverseWorld: readMatrix(tables[3], i),
    };
  }
  for (const [key, count] of nonFinite) {
    warnings.push(`bone ${key} table holds ${count} non-finite matrix elements`);
  }

  offsets.hierarchy = tables[0].present ? tables[0].offset : null;
  offsets.local = tables[1].present ? tables[1].offset : null;
  offsets.world = tables[2].present ? tables[2].offset : null;
  offsets.inverseWorld = tables[3].present ? tables[3].offset : null;
  offsets.palette = paletteStart;

  return {
    present: true,
    boneCount,
    paletteSize,
    palette,
    bones,
    materialCount,
    materialSlots,
    materialNames,
    nameCount,
    offsets,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usageText() {
  return [
    "Usage:",
    "  node tools/mesh.mjs <file>",
    "  node tools/mesh.mjs bones <file> [--no-matrices] [--inverse]",
    "",
    "Reads an RE Engine mesh (.mesh.2109148288) and prints",
    "{ file, bytes, vertexCount, indexCount, header, vertexBuffer, elements, lods,",
    "warnings } as JSON. Every LOD lists its groups, and every group its 24 B",
    "submesh records { material, indexCount, indexStart, vertexBase }.",
    "A malformed file (bad magic/version/length, offsets that disagree with the",
    "documented layout, streams that do not tile the vertex block, index runs that",
    "do not cover the index buffer) exits 1.",
    "",
    "bones <file> prints the bone block (header u64@48) as TSV: a column-name",
    "header line, then one row per bone with",
    "  index, name, parent, parentName, paletteSlot, local00..local33,",
    "  world00..world33 [, inverseWorld00..inverseWorld33 with --inverse]",
    "Matrices are row-vector affine (12..14 = translation). --no-matrices keeps",
    "only the five hierarchy columns. Bone count, palette size and material count",
    "go to stderr; a static mesh (u64@48 == 0) prints the header line and no rows.",
  ].join("\n");
}

function run(argv) {
  if (argv.length === 0) throw new UsageError("missing <file>");
  if (argv[0] === "bones") {
    runBones(argv.slice(1));
    return;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usageText());
    return;
  }
  if (argv.length !== 1) {
    throw new UsageError(`expected exactly one <file>, got ${argv.length} argument(s)`);
  }

  const file = argv[0];
  const u8 = new Uint8Array(fs.readFileSync(file));
  const parsed = parseMesh(u8);
  const summary = {
    file,
    bytes: u8.length,
    vertexCount: parsed.vertexCount,
    indexCount: parsed.indexCount,
    header: { lodHeader: parsed.header.lodHeader, vertexBufferBlock: parsed.header.vertexBufferBlock },
    vertexBuffer: parsed.vertexBuffer,
    elements: parsed.elements,
    lods: parsed.lods,
    warnings: parsed.warnings,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

// TSV cell for a float: 7 significant digits keeps the f32 value readable
// without exponent noise, and integers print without a trailing .0.
function tsvNumber(value) {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toPrecision(7)));
}

function matrixColumns(prefix) {
  const columns = new Array(4);
  for (let row = 0; row < 4; row += 1) {
    for (let column = 0; column < 4; column += 1) {
      columns[row * 4 + column] = `${prefix}${row}${column}`;
    }
  }
  return columns;
}

// `bones <file>`: one TSV row per bone, header line first.
function runBones(args) {
  const options = new Set();
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usageText());
    return;
  }
  const files = [];
  for (const argument of args) {
    if (argument === "--no-matrices" || argument === "--inverse") {
      options.add(argument);
    } else if (argument.startsWith("-")) {
      throw new UsageError(`bones: unknown option ${argument}`);
    } else {
      files.push(argument);
    }
  }
  if (files.length !== 1) {
    throw new UsageError(`bones takes exactly one <file>, got ${files.length} argument(s)`);
  }
  if (options.has("--inverse") && options.has("--no-matrices")) {
    throw new UsageError("bones: --inverse has no effect with --no-matrices, pick one");
  }

  const file = files[0];
  const u8 = new Uint8Array(fs.readFileSync(file));
  const parsed = parseBones(u8);

  const matrices = !options.has("--no-matrices");
  const header = ["index", "name", "parent", "parentName", "paletteSlot"];
  if (matrices) header.push(...matrixColumns("local"), ...matrixColumns("world"));
  if (matrices && options.has("--inverse")) header.push(...matrixColumns("inverseWorld"));

  const lines = [header.join("\t")];
  for (const bone of parsed.bones) {
    const cells = [
      String(bone.index),
      bone.name,
      String(bone.parent),
      bone.parent < 0 ? "-" : parsed.bones[bone.parent].name,
      bone.paletteSlot < 0 ? "-" : String(bone.paletteSlot),
    ];
    if (matrices) {
      for (const key of ["local", "world"]) {
        const matrix = bone[key];
        cells.push(...(matrix === null ? new Array(16).fill("-") : matrix.map(tsvNumber)));
      }
      if (options.has("--inverse")) {
        const matrix = bone.inverseWorld;
        cells.push(...(matrix === null ? new Array(16).fill("-") : matrix.map(tsvNumber)));
      }
    }
    lines.push(cells.join("\t"));
  }
  process.stdout.write(`${lines.join("\n")}\n`);

  const detail = [
    `bones=${parsed.boneCount}`,
    `palette=${parsed.paletteSize}`,
    `materials=${parsed.materialCount}`,
    `nameTable=${parsed.offsets.nameTable}`,
  ];
  if (parsed.present) {
    detail.push(
      `block=${parsed.offsets.block}`,
      `hierarchy=${parsed.offsets.hierarchy}`,
      `world=${parsed.offsets.world}`,
    );
  } else {
    detail.push("no bone block (u64@48 = 0)");
  }
  console.error(`${file}: ${detail.join(" ")}`);
  for (const warning of parsed.warnings) console.error(`warning: ${warning}`);
}

const invokedDirectly = (() => {
  const argument = process.argv[1];
  if (!argument) return false;
  try {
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
