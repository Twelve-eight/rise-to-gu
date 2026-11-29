#!/usr/bin/env node
// RE Engine RSZ reader for Monster Hunter Rise: Sunbreak (PC/Steam).
//
// Reads the RSZ block of a .user / .scn / .pfb container and renders it as JSON,
// using the public MHRS 16.0.0 type dump (rszmhrise.json) for class names, CRCs
// and field layouts.
//
// dump-json, check and fields are read-only: the input file is read once with
// fs.readFileSync and never written; the only output is stdout (plus stderr
// diagnostics). `set` is the single writer path: it patches fixed-size scalar
// fields in place (no size change, so every offset stays valid), writes a NEW
// file, refuses out == in, and never touches the input. `fields` adds an
// `ord` column (0-based occurrence of the field name) so the classes that
// declare a name twice stay addressable; `set` takes the same "ord" key.
//
// Format: docs/formats/reflection-rsz.md sec. 2.3-2.8, which cites the MIT 010
// template RE_RSZ.bt. This file is own code: only format facts were taken from
// that documentation, no third-party source was copied, and the type dump stays
// in MHRS-private/ (game-derived data, never committed here).
//
// Rules implemented (spec section in brackets):
//   - RSZ header is 48 B: magic/version/objectCount/instanceCount/userdataCount/
//     reserved at +0..+0x14, then i64 instanceOffset/dataOffset/userdataOffset at
//     +0x18/+0x20/+0x28. Every offset is relative to the header start. Scan for
//     the magic byte-wise: blocks start at 0x..0 mod 4 in some samples and at
//     ..2 mod 4 in others. [2.3]
//   - ObjectTable = i32[objectCount] right after the header; each entry is an
//     instance index (the roots). [2.3]
//   - InstanceInfos = 8 B each {typeHash u32, typeCRC u32}; index 0 is the NULL
//     slot and owns no field data. [2.4]
//   - Fields are read in dump order, aligned before every read. [2.5]
//   - Arrays: u32 count after 4-byte alignment, then every element aligned to the
//     field's own align (align 1 stays packed). [2.5]
//   - String/Resource are stored INLINE in the field stream, not as an offset:
//     after the field alignment comes a u32 code-unit count (the terminating NUL is
//     INCLUDED, 0 = empty string with no bytes) followed by count*2 bytes of
//     UTF-16LE. Spec sec. 2.5 describes an 8 B relative offset; that is wrong for
//     MHRS 16.0.0 and the samples prove it - ec017_00.pfb.17 instance 1
//     via.GameObject starts with 09 00 00 00 then 65 00 63 00 30 00 31 00 37 00 5f
//     00 30 00 30 00 00 00, i.e. count 9 then "ec017_00" and its NUL. The value is
//     cut at that NUL; the field still occupies 4 + count*2 bytes. [2.5, corrected]
//   - Object/UserData/RuntimeType: 4 B; Guid/GameObjectRef/Uri: 16 B. [2.5]
//   - Data and the opaque math types are emitted as raw hex of the dump `size`,
//     never skipped. [2.5]
//   - RSZUserDataInfo = 16 B {instanceId u32, typeId u32, path i64}; the path is a
//     header-relative offset to plain NUL-terminated UTF-16LE with NO length prefix
//     (em132_combo_011: entry @1600 = 2d000000 b4aa3918 1804000000000000 -> path
//     offset 0x418 -> 1664 -> "enemy/em132/common/a..."). [2.7, corrected]
//   - An instance whose index appears in the userdata table has NO inline field data:
//     its values live in the referenced userdata blob. It is emitted with
//     `inlineData: false`, empty fields, and consumes no bytes in the stream. That
//     rule comes from the independent walker MHRS-private/rsz-probe/walk3.mjs, with
//     which 11 of the 12 samples end exactly at EOF.
//
// Alignment origin: absolute file position. Evidence: headerStart + dataOffset is
// a multiple of 16 in all 12 samples of MHRS-private/rsz-probe/scan-result.json;
// because the data region itself starts 16-aligned, aligning absolute positions
// and aligning positions relative to dataOffset are the same function, so the
// only rejected reading is "align relative to the header start".
//
// Self-check: after the last instance the cursor must reach the end of the file
// (single-block containers) or leave nothing but zero padding. header.tail.mode
// records which applied (none / padding / unexplained / overrun). cursor_ok=false
// means this reader's layout assumption is wrong for that file, and nothing below
// it can be trusted.
//
// Limits / UNCONFIRMED:
//   - One RSZ block per file, instance data running to the end of the file or
//     leaving only zero padding, is assumed. A container with further sections
//     after the block reports cursor_ok=false instead of guessing (all 12 samples
//     are single-block).
//   - uint64 values above 2^53 are emitted as decimal strings (JSON has no int64).
//   - Struct fields are nested only when `original_type` names a dump class (read
//     inline with the same alignment rule). MHRS 16.0.0 has no Struct /
//     NativeObject / Enum / MBString field at all (dump census), and native
//     layouts are already flattened into Data fields with a real size.
//   - Every Object[] is a 4 B instance-index array; that is proven by the independent
//     walker (11 of 12 samples reach EOF exactly under the rule). The single guard is a
//     validation failure: an element that cannot be an instance index (value >= the
//     containing instance's own index, with 0 meaning null) means the array really holds
//     inline value-type structs, so the parse stops with `inline-struct-array (unverified)`
//     naming class, field, element and offset, and the pseudo code `Object[]<value-type>`
//     stays in UNSUPPORTED. nid716.user.2 NpcMessageData._TalkAction1Array is that case:
//     24 B per element, not the 8 B its dump class implies. Scalar Object fields keep the
//     dangling-index diagnostic only.
//   - An inline string that does not decode (unpaired surrogate, control character,
//     non-NUL byte after the terminating NUL, count beyond 4096) becomes null plus an
//     `invalid-string` diagnostic, never "". The cursor still advances by the
//     declared 4 + count*2 bytes, so one bad string cannot desynchronise the rest of
//     the instance; it can still make every following field wrong, which is why the
//     diagnostic is loud.
//   - The userdata path target (spec sec. 2.7, an i64 header-relative offset) is
//     decoded with the same u32 count + UTF-16LE + NUL trimming; UNCONFIRMED whether
//     that target is byte-identical to the inline form.
//
// JSON shapes for a field value: number (scalars, and 64-bit values beyond 2^53 as
// decimal strings), boolean (Bool), string (String/Resource), number[] (Float2-4,
// Vec2-4, Quaternion, Mat4, Int2-4, Uint2, Color), lower-case hex of the dump size
// (Guid, GameObjectRef, Uri, Data, DateTime and the opaque math types), a 1-based
// instance index or null (Object/UserData), a plain u32 (RuntimeType), and for
// arrays an array of the element shape. `header.cursorOk` repeats the top-level
// flag; `issues` lists everything that decoded suspiciously. Non-finite floats are
// emitted as NaN/Infinity by this module and become null in the CLI JSON, because
// JSON has no such values.
//
// Usage:
//   node tools/rsz.mjs dump-json <file> <dump.json>
//   node tools/rsz.mjs check <dump.json> <file...>
//   node tools/rsz.mjs fields <file> <dump.json>
//   node tools/rsz.mjs set <in> <dump.json> <out> <patches.json>
//
// check prints one line per file:
//   <name> instances=<n> cursor_ok=true|false unsupported=<k>
// instances counts every instance-table entry, including the NULL slot (nid716 would
// report 32 = 31 real + NULL when it parses); a failing file reports the entries
// emitted before the error and stderr names the failing instance index. Details
// (unsupported fields, invalid strings, CRC mismatches) also go to stderr. The exit
// code is 1 when a file fails or hits an unsupported field type.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Constants (spec sec. 2.3-2.7)
// ---------------------------------------------------------------------------

const RSZ_MAGIC = 0x005a5352; // "RSZ\0" as a little-endian u32
const RSZ_HEADER_BYTES = 48;
const INSTANCE_INFO_BYTES = 8;
const USERDATA_INFO_BYTES = 16;
const MAX_ARRAY_COUNT = 1 << 20;
const MAX_STRING_CHARS = 4096;
const VALID_ALIGNS = new Set([1, 2, 4, 8, 16]);

class UsageError extends Error {}

class RszError extends Error {
  constructor(message, context = {}) {
    super(message);
    this.name = "RszError";
    this.context = context;
  }
}

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

function hex8(value) {
  return (value >>> 0).toString(16).padStart(8, "0");
}

function hexAt(u8, start, length) {
  return Buffer.from(u8.buffer, u8.byteOffset + start, length).toString("hex");
}

function alignUp(pos, alignment) {
  const remainder = pos % alignment;
  return remainder === 0 ? pos : pos + (alignment - remainder);
}

function need(pos, length, limit, what) {
  if (!Number.isInteger(pos) || pos < 0 || pos + length > limit) {
    throw new RszError(`${what}: ${length} B read at ${pos} runs past the limit ${limit}`, { pos, length, limit });
  }
}

function readI64(view, pos, what) {
  const value = view.getBigInt64(pos, true);
  if (value < -9007199254740991n || value > 9007199254740991n) {
    throw new RszError(`${what}: 64-bit value ${value} is outside the JSON-safe integer range`, { pos });
  }
  return Number(value);
}

// ---------------------------------------------------------------------------
// Type dump index (typeHash -> class)
// ---------------------------------------------------------------------------

// Dump keys are unpadded lowercase hex, so they are normalized to numbers once
// per dump object and cached: `check` reuses the same dump for every file.
const DUMP_INDEX = new WeakMap();

function dumpIndex(dump) {
  if (!dump || typeof dump !== "object") {
    throw new Error("dump must be the parsed rszmhrise.json object, not a path");
  }
  const cached = DUMP_INDEX.get(dump);
  if (cached) return cached;
  const index = new Map();
  for (const [key, value] of Object.entries(dump)) {
    if (!value || typeof value !== "object" || !Array.isArray(value.fields)) continue;
    const hash = Number.parseInt(key, 16);
    if (!Number.isInteger(hash) || hash < 0 || hash > 0xffffffff) continue;
    index.set(hash, value);
  }
  DUMP_INDEX.set(dump, index);
  return index;
}

// Layout fixes for classes whose 16.0.0 dump entry does not match the shipped
// stm data (byte-verified on patch_001 natives/stm/steam/scene/stmresident.scn.20,
// see .tmp/reports-rds/fix-rsz-scn.md). Keyed by typeHash; applied only when the
// file's typeCRC equals `crc`, appending `append` after the dump fields.
//   via.hid.VibrationManagerNSW: dump lists only v0 String; the data carries 16 B + 1 B more.
//   snow.QuestManager (crc a7d6eb3f, dump 6563ee97): one more 4-byte field after
//     RandomMysteryQuestConditionNum.
const LAYOUT_FIXES = new Map([
  [0xd5f8501c, { crc: 0xbd0698af, append: [["v1", "Data", 16, 4], ["v2", "Data", 1, 1]] }],
  [0xac0e9996, { crc: 0xa7d6eb3f, append: [["v_a7d6eb3f_0", "Data", 4, 4]] }],
  // Pre-patch EnemyUserDataParam (base pak, crc 0xc5b54f2d) is 57 u32: v0..v55 + `_tuneExData`. The patch-era type the
  // dump describes (0x81f9bab9, 232 B) inserts the `_subTypeExitThinkData` array count BEFORE `_tuneExData`, so the dump
  // layout over-consumes 4 bytes on an old file and every later instance is read 4 B late: 68/68 base enemy prefabs then
  // die in via.Prefab on a bogus string count (6684790 = "v\0f\0"), while all 79 patch copies parse clean and none of
  // them carries this crc (independent census: G:/tmp/slices/prefab-drift-check/REPORT.md).
  [0x6dbc9d5f, { crc: 0xc5b54f2d, remove: ["_subTypeExitThinkData"] }],
]);
const FIXED_CLASS = new WeakMap();

function classForEntry(cls, entry) {
  const fix = LAYOUT_FIXES.get(entry.typeHash >>> 0);
  if (!cls || !fix || fix.crc !== entry.typeCRC >>> 0) return cls;
  let fixed = FIXED_CLASS.get(cls);
  if (!fixed) {
    const extra = (fix.append ?? []).map(([name, type, size, align]) => ({
      name, type, size, align, array: false, native: true, original_type: "",
    }));
    const base = fix.remove ? cls.fields.filter((x) => !fix.remove.includes(x.name)) : cls.fields;
    fixed = { ...cls, crc: fix.crc.toString(16), fields: [...base, ...extra] };
    FIXED_CLASS.set(cls, fixed);
  }
  return fixed;
}

// The dump stores crc as a hex string in this revision; accept numbers too.
function dumpCrcNumber(cls) {
  if (!cls) return null;
  const raw = cls.crc;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw >>> 0;
  if (typeof raw === "string") {
    const text = raw.trim().toLowerCase().replace(/^0x/, "");
    if (/^[0-9a-f]{1,8}$/.test(text)) return Number.parseInt(text, 16) >>> 0;
    if (/^[0-9]+$/.test(text)) return Number(text) >>> 0;
  }
  return null;
}

// ---------------------------------------------------------------------------
// RSZ block discovery and header (sec. 2.3)
// ---------------------------------------------------------------------------

function readHeaderAt(u8, view, offset) {
  if (offset < 0 || offset + RSZ_HEADER_BYTES > u8.length) return null;
  if (view.getUint32(offset, true) !== RSZ_MAGIC) return null;

  const version = view.getUint32(offset + 4, true);
  const objectCount = view.getInt32(offset + 8, true);
  const instanceCount = view.getInt32(offset + 12, true);
  const userdataCount = view.getInt32(offset + 16, true);
  const reserved = view.getInt32(offset + 20, true);
  const instanceOffset = readI64(view, offset + 24, "instanceOffset");
  const dataOffset = readI64(view, offset + 32, "dataOffset");
  const userdataOffset = readI64(view, offset + 40, "userdataOffset");

  // Plausibility guards: reject "RSZ\0" byte runs that live inside field data.
  if (version === 0 || version > 1000) return null;
  if (objectCount < 0 || objectCount > 1_000_000) return null;
  if (instanceCount < 1 || instanceCount > 1_000_000) return null;
  if (userdataCount < 0 || userdataCount > 1_000_000) return null;
  if (RSZ_HEADER_BYTES + objectCount * 4 > u8.length) return null;
  if (instanceOffset < RSZ_HEADER_BYTES || instanceOffset + instanceCount * INSTANCE_INFO_BYTES > u8.length) return null;
  if (dataOffset < RSZ_HEADER_BYTES || dataOffset > u8.length) return null;
  if (userdataCount > 0) {
    if (userdataOffset < RSZ_HEADER_BYTES || userdataOffset + userdataCount * USERDATA_INFO_BYTES > u8.length) return null;
  }

  return {
    offset,
    version,
    objectCount,
    instanceCount,
    userdataCount,
    reserved,
    instanceOffset,
    dataOffset,
    userdataOffset,
  };
}

function findBlocks(u8, view) {
  const blocks = [];
  for (let offset = 0; offset + RSZ_HEADER_BYTES <= u8.length; offset += 1) {
    if (u8[offset] !== 0x52) continue; // fast reject: 'R'
    let header = null;
    try {
      header = readHeaderAt(u8, view, offset);
    } catch {
      header = null; // a candidate whose 64-bit offsets are out of range is not a block
    }
    if (!header) continue;
    blocks.push(header);
    offset += RSZ_HEADER_BYTES - 1; // field data may contain the magic again
  }
  return blocks;
}

// ---------------------------------------------------------------------------
// Object table and instance table (sec. 2.3-2.4)
// ---------------------------------------------------------------------------

function readObjectTable(u8, view, header) {
  const base = header.offset + RSZ_HEADER_BYTES;
  need(base, header.objectCount * 4, u8.length, "object table");
  const roots = [];
  for (let i = 0; i < header.objectCount; i += 1) {
    const index = view.getInt32(base + i * 4, true);
    if (index < 0 || index >= header.instanceCount) {
      throw new RszError(
        `object table entry ${i} points at instance ${index}, outside 0..${header.instanceCount - 1}`,
        { entry: i, index, offset: base + i * 4 },
      );
    }
    roots.push(index);
  }
  return roots;
}

function readInstanceTable(u8, view, header) {
  const base = header.offset + header.instanceOffset;
  need(base, header.instanceCount * INSTANCE_INFO_BYTES, u8.length, "instance table");
  const entries = [];
  for (let i = 0; i < header.instanceCount; i += 1) {
    const pos = base + i * INSTANCE_INFO_BYTES;
    entries.push({
      index: i,
      typeHash: view.getUint32(pos, true),
      typeCRC: view.getUint32(pos + 4, true),
      offset: pos,
    });
  }
  return entries;
}

// ---------------------------------------------------------------------------
// Field type tables (sec. 2.5-2.6; MHRS 16.0.0 dump vocabulary)
// ---------------------------------------------------------------------------

// Widths that are fixed on disk. String/Resource are deliberately absent: their
// on-disk width is 4 + count*2 (inline count-prefixed UTF-16LE), so they are read by
// their own path instead of a table entry.
const FIXED_WIDTH = new Map([
  ["Bool", 1],
  ["S8", 1],
  ["U8", 1],
  ["S16", 2],
  ["U16", 2],
  ["S32", 4],
  ["U32", 4],
  ["F32", 4],
  ["S64", 8],
  ["U64", 8],
  ["F64", 8],
  ["Object", 4],
  ["UserData", 4],
  ["RuntimeType", 4],
  ["Guid", 16],
  ["GameObjectRef", 16],
  ["Uri", 16],
]);

// Fixed-size scalar type codes that `set` may write and `fields` locates
// (contract: S8/U8/S16/U16/S32/U32/S64/U64/F32/F64/Bool). The other
// FIXED_WIDTH entries are instance references or opaque 16 B blobs and are
// refused by `set`; String/Resource are variable-width and live outside the
// table entirely.
const SCALAR_TYPES = new Set(["Bool", "S8", "U8", "S16", "U16", "S32", "U32", "S64", "U64", "F32", "F64"]);

// Inclusive bounds of the integer scalar codes; floats and Bool are bounded
// inside coercePatchValue instead.
const SCALAR_INT_RANGE = new Map([
  ["S8", [-128n, 127n]],
  ["U8", [0n, 255n]],
  ["S16", [-32768n, 32767n]],
  ["U16", [0n, 65535n]],
  ["S32", [-2147483648n, 2147483647n]],
  ["U32", [0n, 4294967295n]],
  ["S64", [-(1n << 63n), (1n << 63n) - 1n]],
  ["U64", [0n, (1n << 64n) - 1n]],
]);

const FLOAT_SCALAR_TYPES = new Set(["F32", "F64"]);

// Component arrays: the type name fixes the member type, the on-disk width fixes
// the count, SIMD padding included (Vec2 is 16 B, i.e. four f32).
const COMPONENT_KIND = new Map([
  ["Float2", "f32"],
  ["Float3", "f32"],
  ["Float4", "f32"],
  ["Vec2", "f32"],
  ["Vec3", "f32"],
  ["Vec4", "f32"],
  ["Quaternion", "f32"],
  ["Mat4", "f32"],
  ["Int2", "i32"],
  ["Int3", "i32"],
  ["Int4", "i32"],
  ["Uint2", "u32"],
  ["Color", "u8"],
]);

const COMPONENT_BYTES = new Map([
  ["f32", 4],
  ["i32", 4],
  ["u32", 4],
  ["u8", 1],
]);

// Exported verbatim as hex of the dump `size`: the dump names no member types for
// these, so the bytes are neither skipped nor interpreted. UNCONFIRMED: Range /
// RangeI / Size / Point are 8 B each, but the dump does not say whether the two
// halves are f32 or i32, so they stay hex.
const OPAQUE_TYPES = new Set([
  "Data",
  "DateTime",
  "AABB",
  "Capsule",
  "Cylinder",
  "Triangle",
  "OBB",
  "Sphere",
  "Rect",
  "Point",
  "Range",
  "RangeI",
  "Size",
]);

// Pseudo type code recorded in UNSUPPORTED for the one shape this reader refuses without
// a real type code: an Object array whose elements turn out not to be instance indices,
// i.e. an inline value-type struct array. nid716.user.2 NpcMessageData._TalkAction1Array
// is the known case (one element occupies 24 B, not the 8 B its dump class implies), and
// the element width is unverified, so the file is stopped rather than guessed. It never
// equals a dump `type`, so it cannot affect a real type check.
const INLINE_STRUCT_ARRAY = "Object[]<value-type>";

// Type codes of other RE titles (spec sec. 2.6 names the full list) plus the pseudo
// code above. MHRS uses none of the real ones, and this reader has no verified width
// for them, so it stops with an error that names class, field, type and offset.
export const UNSUPPORTED = new Set([
  "Action",
  "NativeObject",
  "Enum",
  "MBString",
  "C8",
  "C16",
  "Sfix",
  "Sfix2",
  "Sfix3",
  "Sfix4",
  "F16",
  "Decimal",
  "Half2",
  "Half4",
  "Mat3",
  "Float3x3",
  "Float3x4",
  "Float4x3",
  "VecU4",
  "TaperedCapsule",
  "Cone",
  "Line",
  "LineSegment",
  "Plane",
  "PlaneXZ",
  "Ray",
  "RayY",
  "Segment",
  "Ellipsoid",
  "Area",
  "Torus",
  "Rect3D",
  "Frustum",
  "KeyFrame",
  "Position",
  INLINE_STRUCT_ARRAY,
]);

const ISSUE_LIMIT = 200;

function note(ctx, issue) {
  if (ctx.issues.length >= ISSUE_LIMIT) {
    ctx.issueOverflow += 1;
    return;
  }
  ctx.issues.push(issue);
}

function fieldLabel(ctx, field) {
  return `${ctx.className}.${field.name || "<unnamed>"} (${field.type})`;
}

function unsupportedField(ctx, field, pos) {
  const extra = field.original_type ? ` original_type=${field.original_type}` : "";
  return new RszError(
    `unsupported field type ${field.type} at offset ${pos}: ${fieldLabel(ctx, field)}${extra}`,
    { kind: "unsupported", type: field.type, field: field.name, className: ctx.className, offset: pos },
  );
}

// Every Object[] that passes the index validation below is a 4 B instance-index array;
// this is proven by the independent walker (11 of 12 samples reach EOF exactly under
// that rule). The refusal is therefore a validation failure, not a name/type test:
// after reading an element the caller checks that the value can be an instance index at
// all. nid716.user.2 is the known counter-example - NpcMessageTalkAction1 elements occupy
// 24 B there, so the "indices" are not indices.
function inlineStructArrayError(ctx, field, pos, element) {
  return new RszError(
    `${fieldLabel(ctx, field)} at offset ${pos}: inline-struct-array (unverified) - array element ${element} is not an ` +
      `instance index (this instance is ${ctx.instanceIndex}, so only 0..${ctx.instanceIndex - 1} can be referenced); ` +
      `the elements are most likely value-type structs stored inline`,
    {
      kind: "inline-struct-array",
      type: field.type,
      unsupportedCode: INLINE_STRUCT_ARRAY,
      field: field.name,
      className: ctx.className,
      offset: pos,
      element,
      instanceIndex: ctx.instanceIndex,
      originalType: field.original_type,
    },
  );
}

function bigToJson(value) {
  return value >= -9007199254740991n && value <= 9007199254740991n ? Number(value) : value.toString();
}

function readScalar(view, pos, type) {
  switch (type) {
    case "Bool":
      return view.getUint8(pos) !== 0;
    case "S8":
      return view.getInt8(pos);
    case "U8":
      return view.getUint8(pos);
    case "S16":
      return view.getInt16(pos, true);
    case "U16":
      return view.getUint16(pos, true);
    case "S32":
      return view.getInt32(pos, true);
    case "U32":
      return view.getUint32(pos, true);
    case "F32":
      return view.getFloat32(pos, true);
    case "F64":
      return view.getFloat64(pos, true);
    case "S64":
      return bigToJson(view.getBigInt64(pos, true));
    case "U64":
      return bigToJson(view.getBigUint64(pos, true));
    default:
      throw new RszError(`internal: ${type} is not a scalar type`, { type });
  }
}

function readComponents(view, pos, kind, count) {
  const step = COMPONENT_BYTES.get(kind);
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const at = pos + i * step;
    if (kind === "f32") out[i] = view.getFloat32(at, true);
    else if (kind === "i32") out[i] = view.getInt32(at, true);
    else if (kind === "u32") out[i] = view.getUint32(at, true);
    else out[i] = view.getUint8(at);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Strings (sec. 2.5 as corrected by the samples): INLINE, u32 count + UTF-16LE
// ---------------------------------------------------------------------------

// Decode `chars` UTF-16LE code units, stop at the terminating NUL and require every
// remaining unit to be NUL too. Unpaired surrogates, replacement characters and other
// control characters mean the bytes are not the string the count promised, so the
// caller reports an invalid value instead of a plausible-looking one.
function decodeUtf16Padded(u8, start, chars) {
  let out = "";
  let stopped = false;
  for (let i = 0; i < chars; i += 1) {
    const at = start + i * 2;
    const unit = u8[at] | (u8[at + 1] << 8);
    if (unit === 0) {
      stopped = true;
      continue;
    }
    if (stopped) return null; // real data after the terminator is not padding
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 1 >= chars) return null;
      const nextAt = at + 2;
      const next = u8[nextAt] | (u8[nextAt + 1] << 8);
      if (next < 0xdc00 || next > 0xdfff) return null;
      out += String.fromCharCode(unit, next);
      i += 1;
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) return null;
    if (unit === 0xfffd) return null;
    if (unit < 0x20 && unit !== 0x09 && unit !== 0x0a && unit !== 0x0d) return null;
    out += String.fromCharCode(unit);
  }
  return out;
}

// One inline String/Resource value: the count INCLUDES the terminating NUL (0 = empty
// string with no bytes), so the value occupies 4 + count*2 bytes and the returned
// position skips all of it even when it does not decode.
function readInlineString(ctx, pos, field) {
  need(pos, 4, ctx.dataEnd, `${fieldLabel(ctx, field)} count`);
  const chars = ctx.view.getUint32(pos, true);
  if (chars > MAX_STRING_CHARS) {
    throw new RszError(`${fieldLabel(ctx, field)} at ${pos}: string count ${chars} exceeds ${MAX_STRING_CHARS}`, {
      kind: "string-count",
      className: ctx.className,
      field: field.name,
      type: field.type,
      offset: pos,
      count: chars,
    });
  }
  const stop = pos + 4 + chars * 2;
  need(pos, stop - pos, ctx.dataEnd, fieldLabel(ctx, field));
  const text = decodeUtf16Padded(ctx.u8, pos + 4, chars);
  if (text === null) {
    note(ctx, {
      kind: "invalid-string",
      className: ctx.className,
      field: field.name,
      type: field.type,
      offset: pos,
      chars,
    });
    return { value: null, pos: stop };
  }
  return { value: text, pos: stop };
}

// Offset-addressed string, used by the userdata table (sec. 2.7): the target is plain
// UTF-16LE terminated by a 0x0000 code unit, with NO length prefix. Verified by Main on
// em132_combo_011: header 616, entry @1600 = `2d000000 b4aa3918 1804000000000000`, path
// offset 0x418 -> 1664 -> "enemy/em132/common/a..." as raw UTF-16LE.
function readNulUtf16At(ctx, at) {
  if (!Number.isInteger(at) || at < 0 || at + 2 > ctx.dataEnd) return null;
  const limit = Math.min(ctx.dataEnd, at + MAX_STRING_CHARS * 2);
  let chars = 0;
  while (at + chars * 2 + 1 < limit) {
    if ((ctx.u8[at + chars * 2] | (ctx.u8[at + chars * 2 + 1] << 8)) === 0) break;
    chars += 1;
  }
  if (chars === 0 || chars >= MAX_STRING_CHARS) return null;
  const stop = at + chars * 2 + 2;
  if (stop > ctx.dataEnd) return null; // no terminator inside the file
  const text = decodeUtf16Padded(ctx.u8, at, chars);
  return text === null ? null : { text, chars, end: stop };
}

// ---------------------------------------------------------------------------
// Field values (sec. 2.5)
// ---------------------------------------------------------------------------

const DUMP_BY_NAME = new WeakMap();

// name -> class, used only by inline Struct fields (an `original_type` naming a class).
// MHRS 16.0.0 has no Struct field, so this map is only built for other titles.
function dumpByName(dump) {
  const cached = DUMP_BY_NAME.get(dump);
  if (cached) return cached;
  const map = new Map();
  for (const value of Object.values(dump)) {
    if (!value || typeof value !== "object" || !Array.isArray(value.fields)) continue;
    if (typeof value.name === "string" && value.name !== "") map.set(value.name, value);
  }
  DUMP_BY_NAME.set(dump, map);
  return map;
}

function readInstanceRef(ctx, pos, field) {
  const index = ctx.view.getUint32(pos, true);
  if (index === 0) return null;
  if (index >= ctx.instanceCount) {
    note(ctx, {
      kind: "dangling-instance-index",
      className: ctx.className,
      field: field.name,
      offset: pos,
      index,
      instanceCount: ctx.instanceCount,
    });
  }
  return index;
}

function dumpSizedWidth(ctx, field, limit) {
  const width = field.size;
  if (!Number.isInteger(width) || width <= 0 || width > limit) {
    throw new RszError(`${fieldLabel(ctx, field)}: dump size ${width} is not a usable width`, {
      kind: "bad-size",
      className: ctx.className,
      field: field.name,
      type: field.type,
      size: field.size,
    });
  }
  return width;
}

// Inline nested structure. The dump has no nested layout for MHRS (native layouts
// are already flattened into Data fields), so this only fires for dumps that name
// a class in `original_type`; the nested fields use the same alignment rule.
function readNestedStruct(ctx, pos, field, depth) {
  if (depth >= 8) {
    throw new RszError(`${fieldLabel(ctx, field)}: Struct nesting is deeper than 8 levels`, {
      kind: "struct-depth",
      className: ctx.className,
      field: field.name,
      offset: pos,
    });
  }
  const name = typeof field.original_type === "string" ? field.original_type.trim() : "";
  const nested = name ? dumpByName(ctx.dump).get(name) : null;
  if (!nested || nested.fields.length === 0) {
    throw new RszError(
      `${fieldLabel(ctx, field)} at offset ${pos}: Struct layout unavailable ` +
        `(original_type ${name === "" ? "empty" : JSON.stringify(name)} is not a class with fields in the dump)`,
      { kind: "struct-unresolved", className: ctx.className, field: field.name, offset: pos, originalType: name },
    );
  }
  note(ctx, { kind: "struct-nested", className: ctx.className, field: field.name, target: name, offset: pos });
  const previous = ctx.className;
  ctx.className = `${previous}.${field.name}`;
  try {
    const result = readFields(ctx, pos, nested, depth + 1);
    return { value: result.fields, pos: result.pos };
  } finally {
    ctx.className = previous;
  }
}

function readFieldValue(ctx, pos, field, depth) {
  const type = field.type;
  if (typeof type !== "string" || type === "") {
    throw new RszError(`${ctx.className}.${field.name || "<unnamed>"}: field has no type code`, {
      kind: "missing-type",
      className: ctx.className,
      field: field.name,
      offset: pos,
    });
  }
  if (UNSUPPORTED.has(type)) throw unsupportedField(ctx, field, pos);
  if (type === "String" || type === "Resource") return readInlineString(ctx, pos, field);

  const fixed = FIXED_WIDTH.get(type);
  if (fixed !== undefined) {
    need(pos, fixed, ctx.dataEnd, fieldLabel(ctx, field));
    if (type === "Object" || type === "UserData") {
      return { value: readInstanceRef(ctx, pos, field), pos: pos + fixed };
    }
    if (type === "RuntimeType") {
      return { value: ctx.view.getUint32(pos, true), pos: pos + fixed };
    }
    if (type === "Guid" || type === "GameObjectRef" || type === "Uri") {
      return { value: hexAt(ctx.u8, pos, fixed), pos: pos + fixed };
    }
    return { value: readScalar(ctx.view, pos, type), pos: pos + fixed };
  }

  const kind = COMPONENT_KIND.get(type);
  if (kind) {
    const step = COMPONENT_BYTES.get(kind);
    const width = dumpSizedWidth(ctx, field, 1024);
    if (width % step !== 0) {
      throw new RszError(`${fieldLabel(ctx, field)}: dump size ${width} is not a multiple of ${step}`, {
        kind: "bad-size",
        className: ctx.className,
        field: field.name,
        type,
        size: width,
      });
    }
    need(pos, width, ctx.dataEnd, fieldLabel(ctx, field));
    return { value: readComponents(ctx.view, pos, kind, width / step), pos: pos + width };
  }

  if (type === "Struct") return readNestedStruct(ctx, pos, field, depth);

  if (OPAQUE_TYPES.has(type)) {
    // 64 KiB is a hex-output bound, not a format limit: any wider field would have
    // to be described by a real size table before it is worth printing.
    const width = dumpSizedWidth(ctx, field, 1 << 16);
    need(pos, width, ctx.dataEnd, fieldLabel(ctx, field));
    return { value: hexAt(ctx.u8, pos, width), pos: pos + width };
  }

  throw unsupportedField(ctx, field, pos);
}

// Sequential field stream of one instance. `pos` arrives unaligned (the previous
// instance may have ended on a 1-byte field) and every read aligns itself.
function readFields(ctx, start, cls, depth = 0) {
  const list = Array.isArray(cls.fields) ? cls.fields : [];
  const fields = {};
  let pos = start;
  for (let i = 0; i < list.length; i += 1) {
    const field = list[i];
    const name = typeof field.name === "string" && field.name !== "" ? field.name : `field${i}`;
    const align = field.align;
    if (!VALID_ALIGNS.has(align)) {
      throw new RszError(`${ctx.className}.${name}: field align ${align} is not one of 1,2,4,8,16`, {
        kind: "bad-align",
        className: ctx.className,
        field: name,
        offset: pos,
      });
    }
    if (Object.prototype.hasOwnProperty.call(fields, name)) {
      note(ctx, { kind: "duplicate-field-name", className: ctx.className, field: name });
    }
    // 0-based occurrence count of this name in cls.fields: the disambiguator
    // when a class declares the same name twice (dump has several). Scalar
    // locations carry it as `ord`; the value side goes to fieldOrdinals so
    // fields/set can read every occurrence even though `fields` collapses
    // duplicates onto the last one.
    ctx.scalarOrd = ctx.ordinalCounts.get(name) ?? 0;
    ctx.ordinalCounts.set(name, ctx.scalarOrd + 1);
    if (field.array) {
      pos = alignUp(pos, 4);
      need(pos, 4, ctx.dataEnd, `${ctx.className}.${name} array count`);
      const countPos = pos;
      const count = ctx.view.getUint32(pos, true);
      pos += 4;
      if (count > MAX_ARRAY_COUNT) {
        throw new RszError(`${ctx.className}.${name}: array count ${count} exceeds ${MAX_ARRAY_COUNT}`, {
          kind: "array-count",
          className: ctx.className,
          field: name,
          offset: countPos,
          count,
        });
      }
      const items = new Array(count);
      for (let k = 0; k < count; k += 1) {
        pos = alignUp(pos, align);
        const elementPos = pos;
        const read = readFieldValue(ctx, pos, field, depth);
        // Object elements must be instance indices. A value that cannot be one means the
        // array is really a value-type struct array written inline; refuse instead of
        // walking into fields whose width is unknown.
        if (field.type === "Object" && read.value !== null && read.value >= ctx.instanceIndex) {
          throw inlineStructArrayError(ctx, field, elementPos, read.value);
        }
        if (ctx.scalarLocs !== null && SCALAR_TYPES.has(field.type)) {
          ctx.scalarLocs.push({
            instance: ctx.instanceIndex,
            className: ctx.className,
            field: name,
            type: field.type,
            index: k,
            ord: ctx.scalarOrd,
            fieldIndex: i,
            offset: elementPos,
          });
        }
        items[k] = read.value;
        pos = read.pos;
      }
      fields[name] = items;
      if (ctx.fieldOrdinals !== null) ctx.fieldOrdinals.set(`${name}#${ctx.scalarOrd}`, items);
    } else {
      pos = alignUp(pos, align);
      const fieldPos = pos;
      const read = readFieldValue(ctx, pos, field, depth);
      if (ctx.scalarLocs !== null && SCALAR_TYPES.has(field.type)) {
        ctx.scalarLocs.push({
          instance: ctx.instanceIndex,
          className: ctx.className,
          field: name,
          type: field.type,
          index: null,
          ord: ctx.scalarOrd,
          fieldIndex: i,
          offset: fieldPos,
        });
      }
      fields[name] = read.value;
      if (ctx.fieldOrdinals !== null) ctx.fieldOrdinals.set(`${name}#${ctx.scalarOrd}`, read.value);
      pos = read.pos;
    }
  }
  return { fields, pos };
}

// On-disk width of one value of `field` at `pos` (same rules as readFieldValue).
function fieldValueWidth(u8, pos, field, label) {
  const type = field.type;
  if (type === "String" || type === "Resource") {
    return 4 + 2 * new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(pos, true);
  }
  const fixed = FIXED_WIDTH.get(type);
  if (fixed !== undefined) return fixed;
  if (COMPONENT_KIND.has(type) || OPAQUE_TYPES.has(type)) {
    if (!Number.isInteger(field.size) || field.size <= 0) throw new Error(`${label}: dump size ${field.size} is not usable`);
    return field.size;
  }
  throw new Error(`${label}: type ${type} cannot be relocated`);
}

/**
 * Class layout the reader uses for one instance-table entry (dump class plus the
 * layout fixes above), or null when the type hash is not in the dump.
 */
export function classLayout(dump, typeHash, typeCRC) {
  const cls = dumpIndex(dump).get(typeHash >>> 0) ?? null;
  return classForEntry(cls, { typeHash: typeHash >>> 0, typeCRC: typeCRC >>> 0 });
}

/**
 * Copy one instance's field stream from `src` (starting at its unaligned instance start
 * `srcStart`) to `dst` at stream position `dstStart`, re-aligning every field for its new
 * position exactly as readFields would read it. Positions are relative to the RSZ block
 * start of each buffer. `onField({ field, index, srcPos, dstPos })` is called once per
 * value (index = element number for arrays, null otherwise) after its bytes are copied,
 * so callers can rewrite scalars or instance references in the copy.
 * Returns { srcEnd, dstEnd }. `dst` must be large enough (dstStart + srcEnd - srcStart + 16 * fields).
 */
export function relocateInstance(src, srcStart, cls, dst, dstStart, onField = null) {
  const list = Array.isArray(cls.fields) ? cls.fields : [];
  const sv = new DataView(src.buffer, src.byteOffset, src.byteLength);
  let s = srcStart;
  let d = dstStart;
  for (let i = 0; i < list.length; i += 1) {
    const field = list[i];
    const label = `${cls.name}.${field.name || `field${i}`}`;
    if (field.type === "Struct") throw new Error(`${label}: Struct fields cannot be relocated`);
    if (UNSUPPORTED.has(field.type)) throw new Error(`${label}: unsupported type ${field.type}`);
    if (!VALID_ALIGNS.has(field.align)) throw new Error(`${label}: field align ${field.align}`);
    if (field.array) {
      s = alignUp(s, 4);
      d = alignUp(d, 4);
      const count = sv.getUint32(s, true);
      dst.set(src.subarray(s, s + 4), d);
      s += 4;
      d += 4;
      for (let k = 0; k < count; k += 1) {
        s = alignUp(s, field.align);
        d = alignUp(d, field.align);
        const w = fieldValueWidth(src, s, field, label);
        dst.set(src.subarray(s, s + w), d);
        if (onField) onField({ field, index: k, srcPos: s, dstPos: d });
        s += w;
        d += w;
      }
    } else {
      s = alignUp(s, field.align);
      d = alignUp(d, field.align);
      const w = fieldValueWidth(src, s, field, label);
      dst.set(src.subarray(s, s + w), d);
      if (onField) onField({ field, index: null, srcPos: s, dstPos: d });
      s += w;
      d += w;
    }
  }
  return { srcEnd: s, dstEnd: d };
}

const VALUE_WRITERS = {
  Bool: (b, o, v) => { b[o] = v ? 1 : 0; return 1; },
  S8: (b, o, v) => { b.writeInt8(v, o); return 1; },
  U8: (b, o, v) => { b.writeUInt8(v, o); return 1; },
  S16: (b, o, v) => { b.writeInt16LE(v, o); return 2; },
  U16: (b, o, v) => { b.writeUInt16LE(v, o); return 2; },
  S32: (b, o, v) => { b.writeInt32LE(v | 0, o); return 4; },
  U32: (b, o, v) => { b.writeUInt32LE(v >>> 0, o); return 4; },
  Object: (b, o, v) => { b.writeUInt32LE(v >>> 0, o); return 4; },
  UserData: (b, o, v) => { b.writeUInt32LE(v >>> 0, o); return 4; },
  F32: (b, o, v) => { b.writeFloatLE(v, o); return 4; },
  F64: (b, o, v) => { b.writeDoubleLE(v, o); return 8; },
  S64: (b, o, v) => { b.writeBigInt64LE(BigInt(v), o); return 8; },
  U64: (b, o, v) => { b.writeBigUInt64LE(BigInt(v), o); return 8; },
};

function writeValue(dst, pos, field, value, label) {
  const type = field.type;
  if (type === "String" || type === "Resource") {
    const s = String(value ?? "");
    const n = s.length ? s.length + 1 : 0;
    dst.writeUInt32LE(n, pos);
    for (let i = 0; i < s.length; i++) dst.writeUInt16LE(s.charCodeAt(i), pos + 4 + 2 * i);
    if (n) dst.writeUInt16LE(0, pos + 4 + 2 * s.length);
    return 4 + 2 * n;
  }
  const w = VALUE_WRITERS[type];
  if (w) return w(dst, pos, value);
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    const width = FIXED_WIDTH.get(type) ?? field.size;
    if (value.length !== width) throw new Error(`${label}: override is ${value.length} B, field is ${width} B`);
    dst.set(value, pos);
    return width;
  }
  throw new Error(`${label}: cannot write a ${type} override (pass a Buffer of the field width)`);
}

/**
 * Like relocateInstance, but with edits. `edit` is { remap(oldRef) -> newRef, override(field) -> undefined |
 * { value } | { elements: [...] } }. remap is applied to every Object / UserData value copied from the source
 * (scalars and array elements); override values are written as given (Object/UserData overrides must already be
 * final indices). `{ elements }` replaces a whole array (count + values). Returns { srcEnd, dstEnd }.
 */
export function rewriteInstance(src, srcStart, cls, dst, dstStart, edit = {}) {
  const list = Array.isArray(cls.fields) ? cls.fields : [];
  const sv = new DataView(src.buffer, src.byteOffset, src.byteLength);
  const remap = edit.remap ?? ((v) => v);
  const isRef = (f) => f.type === "Object" || f.type === "UserData";
  let s = srcStart;
  let d = dstStart;
  for (let i = 0; i < list.length; i += 1) {
    const field = list[i];
    const label = `${cls.name}.${field.name || `field${i}`}`;
    if (field.type === "Struct") throw new Error(`${label}: Struct fields cannot be rewritten`);
    if (UNSUPPORTED.has(field.type)) throw new Error(`${label}: unsupported type ${field.type}`);
    if (!VALID_ALIGNS.has(field.align)) throw new Error(`${label}: field align ${field.align}`);
    const ov = edit.override ? edit.override(field) : undefined;
    if (field.array) {
      s = alignUp(s, 4);
      d = alignUp(d, 4);
      const count = sv.getUint32(s, true);
      s += 4;
      const srcVals = [];
      for (let k = 0; k < count; k += 1) {
        s = alignUp(s, field.align);
        const w = fieldValueWidth(src, s, field, label);
        srcVals.push({ pos: s, w });
        s += w;
      }
      if (ov && ov.elements) {
        dst.writeUInt32LE(ov.elements.length, d);
        d += 4;
        for (const v of ov.elements) {
          d = alignUp(d, field.align);
          d += writeValue(dst, d, field, v, label);
        }
      } else {
        dst.writeUInt32LE(count, d);
        d += 4;
        for (const { pos, w } of srcVals) {
          d = alignUp(d, field.align);
          dst.set(src.subarray(pos, pos + w), d);
          if (isRef(field)) dst.writeUInt32LE(remap(dst.readUInt32LE(d)) >>> 0, d);
          d += w;
        }
      }
    } else {
      s = alignUp(s, field.align);
      d = alignUp(d, field.align);
      const w = fieldValueWidth(src, s, field, label);
      if (ov && "value" in ov) {
        d += writeValue(dst, d, field, ov.value, label);
      } else {
        dst.set(src.subarray(s, s + w), d);
        if (isRef(field)) dst.writeUInt32LE(remap(dst.readUInt32LE(d)) >>> 0, d);
        d += w;
      }
      s += w;
    }
  }
  return { srcEnd: s, dstEnd: d };
}

// ---------------------------------------------------------------------------
// Embedded userdata table (sec. 2.7)
// ---------------------------------------------------------------------------

function readUserdataTable(ctx, header) {
  const count = header.userdataCount;
  if (count === 0) return { entries: [], tableStart: null, tableOffset: null };

  const instanceTableEnd = header.instanceOffset + header.instanceCount * INSTANCE_INFO_BYTES;
  let tableOffset = header.userdataOffset;
  // The table sits right behind the instance table and must end before the field
  // data; when the header value does not satisfy that, the arithmetic position is
  // used and the difference is reported.
  const fits = tableOffset >= instanceTableEnd && tableOffset + count * USERDATA_INFO_BYTES <= header.dataOffset;
  if (!fits) {
    note(ctx, { kind: "userdata-offset-fallback", given: header.userdataOffset, used: instanceTableEnd });
    tableOffset = instanceTableEnd;
  }
  const base = header.offset + tableOffset;
  need(base, count * USERDATA_INFO_BYTES, ctx.dataEnd, "userdata table");

  const entries = [];
  for (let i = 0; i < count; i += 1) {
    const pos = base + i * USERDATA_INFO_BYTES;
    const instanceId = ctx.view.getUint32(pos, true);
    const typeId = ctx.view.getUint32(pos + 4, true);
    const pathOffset = readI64(ctx.view, pos + 8, `userdata entry ${i} path`);
    if (instanceId >= header.instanceCount) {
      note(ctx, {
        kind: "dangling-instance-index",
        className: "userdata",
        field: `[${i}].instanceId`,
        offset: pos,
        index: instanceId,
        instanceCount: header.instanceCount,
      });
    }
    const cls = ctx.index.get(typeId) ?? null;
    let path = null;
    // sec. 2.7: the path offset is relative to the RSZ header start.
    const hit = readNulUtf16At(ctx, ctx.headerStart + pathOffset);
    if (hit) {
      path = hit.text;
    } else {
      note(ctx, {
        kind: "invalid-string",
        className: "userdata",
        field: `[${i}].path`,
        type: "UserData",
        offset: pos + 8,
        stringOffset: pathOffset,
      });
    }
    entries.push({
      instanceId,
      typeId,
      className: cls ? cls.name : null,
      path,
      offset: pos,
    });
  }
  return { entries, tableStart: base, tableOffset };
}

// ---------------------------------------------------------------------------
// Cursor self-check
// ---------------------------------------------------------------------------

// All instances are inline, so the only acceptable tail is padding: anything else
// means a field width was mis-read and the cursor drifted.
function zeroBytes(u8, start, end) {
  for (let i = start; i < end; i += 1) {
    if (u8[i] !== 0) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

// How many fields of the classes this file uses have a type code the reader refuses.
// Counted per distinct class, so the `unsupported=<k>` column says what is in the file
// while the parse itself still stops at the first such field. The inline-struct-array
// refusal is a value validation, not a type-code property, so it never appears here.
function countUnsupportedFields(table, index) {
  let count = 0;
  const seen = new Set();
  for (const entry of table) {
    if (seen.has(entry.typeHash)) continue;
    seen.add(entry.typeHash);
    const cls = index.get(entry.typeHash);
    if (!cls) continue;
    for (const field of cls.fields) {
      if (UNSUPPORTED.has(field.type)) count += 1;
    }
  }
  return count;
}

// options.scalarLocs === true records {instance, className, field, type, index,
// offset} for every fixed-size scalar and scalar-array element so `fields` and
// `set` can locate bytes; parsed output is identical either way.
export function parseRsz(u8, dump, options = {}) {
  if (!(u8 instanceof Uint8Array)) {
    throw new Error("parseRsz expects the file bytes as a Uint8Array or Buffer");
  }
  if (u8.length < RSZ_HEADER_BYTES) {
    throw new RszError(`file is ${u8.length} B, shorter than an RSZ header`, { length: u8.length });
  }
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const blocks = findBlocks(u8, view);
  if (blocks.length === 0) {
    throw new RszError('no RSZ block found (no plausible "RSZ\\0" header)');
  }
  const header = blocks[0];
  const index = dumpIndex(dump);
  const roots = readObjectTable(u8, view, header);
  const table = readInstanceTable(u8, view, header);
  const unsupported = countUnsupportedFields(table, index);

  const ctx = {
    u8,
    view,
    dump,
    index,
    headerStart: header.offset,
    dataEnd: u8.length,
    instanceCount: header.instanceCount,
    instanceIndex: 0,
    className: "",
    issues: [],
    issueOverflow: 0,
    scalarLocs: options.scalarLocs === true ? [] : null,
    ordinalCounts: new Map(),
    fieldOrdinals: options.scalarLocs === true ? new Map() : null,
    scalarOrd: 0,
  };
  if (blocks.length > 1) {
    note(ctx, { kind: "extra-blocks", offsets: blocks.slice(1).map((block) => block.offset) });
  }

  const userdata = readUserdataTable(ctx, header);
  // An instance listed in the userdata table keeps its field data in the userdata blob
  // (a separate .user file), so it contributes no bytes to the inline stream. Verified
  // by the independent walker in MHRS-private/rsz-probe/walk3.mjs: with this rule 11 of
  // the 12 samples end exactly at EOF.
  const userdataOwned = new Set();
  for (const entry of userdata.entries) userdataOwned.add(entry.instanceId);
  const instances = [];
  let cursor = header.offset + header.dataOffset;

  let currentInstance = -1;
  let currentStart = -1;
  let lastParsed = null;
  try {
    for (let i = 0; i < table.length; i += 1) {
      currentInstance = i;
      const entry = table[i];
      if (i === 0) {
        if (entry.typeHash !== 0) {
          note(ctx, { kind: "non-null-placeholder", typeHash: entry.typeHash, offset: entry.offset });
        }
        instances.push({
          index: 0,
          typeHash: entry.typeHash,
          crc: hex8(entry.typeCRC),
          className: "NULL",
          crcOk: null,
          inlineData: false,
          fields: {},
        });
        continue;
      }
      const cls = classForEntry(index.get(entry.typeHash) ?? null, entry);
      if (!cls) {
        throw new RszError(`instance ${i}: typeHash ${hex8(entry.typeHash)} is not a class in the dump`, {
          kind: "unknown-class",
          index: i,
          typeHash: entry.typeHash,
          offset: entry.offset,
        });
      }
      const expected = dumpCrcNumber(cls);
      const crcOk = expected === null ? null : expected === (entry.typeCRC >>> 0);
      const className = cls.name || null;
      ctx.className = cls.name || `<class ${hex8(entry.typeHash)}>`;
      if (crcOk === false) {
        note(ctx, {
          kind: "crc-mismatch",
          className: ctx.className,
          index: i,
          fileCrc: hex8(entry.typeCRC),
          dumpCrc: hex8(expected),
        });
      }
      if (userdataOwned.has(i)) {
        instances.push({
          index: i,
          typeHash: entry.typeHash,
          crc: hex8(entry.typeCRC),
          className,
          crcOk,
          inlineData: false,
          fields: {},
        });
        continue;
      }
      const instanceStart = cursor;
      currentStart = instanceStart;
      ctx.instanceIndex = i;
      ctx.ordinalCounts = new Map();
      ctx.fieldOrdinals = ctx.scalarLocs !== null ? new Map() : null;
      const parsed = readFields(ctx, cursor, cls);
      cursor = parsed.pos;
      lastParsed = { index: i, start: instanceStart, end: cursor };
      const record = {
        index: i,
        typeHash: entry.typeHash,
        crc: hex8(entry.typeCRC),
        className,
        crcOk,
        inlineData: true,
        offset: instanceStart,
        fields: parsed.fields,
      };
      // Non-enumerable so dump-json output stays byte-identical to the
      // read-only reader; only present when scalarLocs were requested.
      if (ctx.scalarLocs !== null) {
        Object.defineProperty(record, "fieldOrdinals", { value: ctx.fieldOrdinals, enumerable: false });
      }
      instances.push(record);
    }
  } catch (err) {
    if (err && typeof err === "object") {
      if (!("parsedInstances" in err)) err.parsedInstances = instances.length;
      if (!("instanceIndex" in err)) err.instanceIndex = currentInstance;
      if (!("instanceStart" in err)) err.instanceStart = currentStart;
      if (!("lastParsed" in err)) err.lastParsed = lastParsed;
      if (err.context && typeof err.context === "object" && !("unsupportedFields" in err.context)) {
        err.context.unsupportedFields = unsupported;
      }
    }
    throw err;
  }

  const dataEnd = u8.length;
  const tail = { start: cursor, end: dataEnd, bytes: Math.max(0, dataEnd - cursor), mode: "none" };
  let cursorOk = false;
  if (cursor === dataEnd) {
    cursorOk = true;
  } else if (cursor > dataEnd) {
    tail.mode = "overrun";
  } else if (zeroBytes(u8, cursor, dataEnd)) {
    tail.mode = "padding";
    cursorOk = true;
  } else {
    tail.mode = "unexplained";
  }

  const result = {
    header: {
      blockOffset: header.offset,
      version: header.version,
      objectCount: header.objectCount,
      instanceCount: header.instanceCount,
      userdataCount: header.userdataCount,
      reserved: header.reserved,
      instanceOffset: header.instanceOffset,
      dataOffset: header.dataOffset,
      userdataOffset: header.userdataOffset,
      userdataTableOffset: userdata.tableOffset,
      objectTableEnd: header.offset + RSZ_HEADER_BYTES + header.objectCount * 4,
      instanceTableEnd: header.offset + header.instanceOffset + header.instanceCount * INSTANCE_INFO_BYTES,
      objectRoots: roots,
      dataStart: header.offset + header.dataOffset,
      dataEnd,
      cursor,
      cursorOk,
      tail,
      extraBlocks: blocks.length - 1,
    },
    instances,
    userdata: userdata.entries,
    cursorOk,
    unsupported,
    issues: ctx.issues,
    issueOverflow: ctx.issueOverflow,
  };
  // Present only when the caller asked for locations, so dump-json/check output
  // stays byte-identical to the read-only reader.
  if (ctx.scalarLocs !== null) result.scalarLocs = ctx.scalarLocs;
  return result;
}

// ---------------------------------------------------------------------------
// Scalar field locations and in-place patching (fields / set subcommands)
// ---------------------------------------------------------------------------

// fields and set failures are user-facing errors (exit 1): a bad patch is a
// problem of the patch file, not of the RSZ parser.
class PatchError extends Error {}

// instance -> Map(field -> [{index, offset, type}]) built from scalarLocs. Only
// inline instances contribute; the NULL slot and userdata-owned instances stay
// absent, so lookups against them fail cleanly.
function buildScalarMap(result) {
  const map = new Map();
  if (!Array.isArray(result.scalarLocs)) return map;
  for (const loc of result.scalarLocs) {
    let byField = map.get(loc.instance);
    if (!byField) {
      byField = new Map();
      map.set(loc.instance, byField);
    }
    let list = byField.get(loc.field);
    if (!list) {
      list = [];
      byField.set(loc.field, list);
    }
    list.push(loc);
  }
  return map;
}

// Dump descriptor of `fieldName` on `inst`'s class, used to distinguish
// "no such field" from "field exists but is not a writable scalar".
function dumpFieldDescriptor(dump, inst, fieldName) {
  const cls = dumpIndex(dump).get(inst.typeHash >>> 0);
  if (!cls || !Array.isArray(cls.fields)) return null;
  for (const field of cls.fields) {
    if (field && field.name === fieldName) return field;
  }
  return null;
}

// Coerce a patches.json value for `type`: integer scalars take a finite integer
// (number inside the exact range, decimal string for int64, or boolean), F32/F64
// take a finite number (a numeric string is accepted for symmetry), Bool takes
// true/false/1/0. Returns BigInt for integer types, number for floats, 0|1 for
// Bool. Out-of-range and unrepresentable values throw PatchError.
function coercePatchValue(type, raw, label) {
  if (type === "Bool") {
    if (raw === true || raw === 1) return 1;
    if (raw === false || raw === 0) return 0;
    throw new PatchError(`${label}: Bool value must be true, false, 1 or 0, got ${JSON.stringify(raw)}`);
  }
  if (FLOAT_SCALAR_TYPES.has(type)) {
    const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
    if (!Number.isFinite(value)) {
      throw new PatchError(`${label}: ${type} value must be a finite number, got ${JSON.stringify(raw)}`);
    }
    if (type === "F32" && !Number.isFinite(Math.fround(value))) {
      throw new PatchError(`${label}: value ${value} overflows F32`);
    }
    return value;
  }
  if (typeof raw === "number") {
    if (!Number.isInteger(raw)) {
      throw new PatchError(`${label}: ${type} value must be an integer, got ${JSON.stringify(raw)}`);
    }
    if (raw < -9007199254740991 || raw > 9007199254740991) {
      throw new PatchError(
        `${label}: ${type} value ${raw} is outside the exact-number range; pass it as a decimal string`,
      );
    }
    return BigInt(raw);
  }
  if (typeof raw === "boolean") {
    throw new PatchError(`${label}: ${type} value must be an integer, not a boolean (${JSON.stringify(raw)})`);
  }
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!/^-?\d+$/.test(text)) {
      throw new PatchError(`${label}: ${type} value must be an integer, got ${JSON.stringify(raw)}`);
    }
    return BigInt(text);
  }
  throw new PatchError(`${label}: ${type} value must be a number, got ${JSON.stringify(raw)}`);
}

// Inclusive range check for integer scalars; floats and Bool were bounded during
// coercion.
function checkScalarRange(type, coerced, label) {
  const range = SCALAR_INT_RANGE.get(type);
  if (range === undefined) return;
  const [min, max] = range;
  if (coerced < min || coerced > max) {
    throw new PatchError(`${label}: value ${coerced} is outside the ${type} range [${min}..${max}]`);
  }
}

// Writes one scalar at absolute file offset `pos`. The byte width is
// FIXED_WIDTH.get(type), so a patch can never grow or shift the stream.
function writeScalar(view, pos, type, coerced) {
  switch (type) {
    case "Bool":
      view.setUint8(pos, coerced);
      return;
    case "S8":
      view.setInt8(pos, Number(coerced));
      return;
    case "U8":
      view.setUint8(pos, Number(coerced));
      return;
    case "S16":
      view.setInt16(pos, Number(coerced), true);
      return;
    case "U16":
      view.setUint16(pos, Number(coerced), true);
      return;
    case "S32":
      view.setInt32(pos, Number(coerced), true);
      return;
    case "U32":
      view.setUint32(pos, Number(coerced), true);
      return;
    case "F32":
      view.setFloat32(pos, coerced, true);
      return;
    case "F64":
      view.setFloat64(pos, coerced, true);
      return;
    case "S64":
      view.setBigInt64(pos, coerced, true);
      return;
    case "U64":
      view.setBigUint64(pos, coerced, true);
      return;
    default:
      throw new RszError(`internal: ${type} is not a writable scalar type`, { type });
  }
}

// True when a parsed JSON scalar equals the coerced patch value. 64-bit integers
// arrive as numbers or decimal strings and are compared through BigInt; an F32
// reads back as its widened double, i.e. Math.fround of the written value.
function scalarValueEquals(parsed, type, coerced) {
  if (type === "Bool") return parsed === (coerced === 1);
  if (FLOAT_SCALAR_TYPES.has(type)) {
    if (typeof parsed !== "number") return false;
    const expected = type === "F32" ? Math.fround(coerced) : coerced;
    return Object.is(parsed, expected);
  }
  let big;
  if (typeof parsed === "number" && Number.isInteger(parsed)) big = BigInt(parsed);
  else if (typeof parsed === "string" && /^-?\d+$/.test(parsed)) big = BigInt(parsed);
  else return false;
  return big === coerced;
}

// Scalar JSON shapes are number | boolean | decimal string; String() covers all.
function formatScalarValue(value) {
  return String(value);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usageText() {
  return [
    "Usage:",
    "  node tools/rsz.mjs dump-json <file> <dump.json>",
    "  node tools/rsz.mjs check <dump.json> <file...>",
    "  node tools/rsz.mjs fields <file> <dump.json>",
    "  node tools/rsz.mjs set <in.user.2> <dump.json> <out.user.2> <patches.json>",
    "",
    "dump-json prints the parsed RSZ block as JSON (header, instances, userdata).",
    "check prints one line per file:",
    "  <name> instances=<n> cursor_ok=true|false unsupported=<k>",
    "with the per-file diagnostics on stderr; exit code 1 means at least one file",
    "failed or hit an unsupported field type.",
    "fields prints instance<TAB>class<TAB>field<TAB>type<TAB>index<TAB>ord<TAB>offset<TAB>value",
    "for every fixed-size scalar (index is null for non-array fields).",
    "set applies patches.json ([{instance, field, index, value}]) to fixed-size",
    "scalar fields in place, writes <out.user.2>, then re-parses it to verify",
    "the patched values and that no other byte changed.",
  ].join("\n");
}

function loadDumpFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new Error(`cannot read dump ${file}: ${err.message}`);
  }
  let dump;
  try {
    dump = JSON.parse(text);
  } catch (err) {
    throw new Error(`dump ${file} is not valid JSON: ${err.message}`);
  }
  if (!dump || typeof dump !== "object") throw new Error(`dump ${file} is not a JSON object`);
  return dump;
}

function formatIssue(issue) {
  switch (issue.kind) {
    case "invalid-string":
      return issue.chars === undefined
        ? `invalid string: ${issue.className}.${issue.field} (${issue.type}) at field ${issue.offset}, string offset ${issue.stringOffset} does not decode`
        : `invalid string: ${issue.className}.${issue.field} (${issue.type}) at field ${issue.offset}, ${issue.chars} code unit(s) do not decode as UTF-16LE`;
    case "inline-struct-array":
      return `inline-struct-array (unverified): ${issue.className}.${issue.field} (${issue.type}) at field ${issue.offset} has element ${issue.element}, which cannot be an instance index of instance ${issue.instanceIndex}`;
    case "dangling-instance-index":
      return `${issue.className}.${issue.field} points at instance ${issue.index} of ${issue.instanceCount}`;
    case "duplicate-field-name":
      return `${issue.className}: duplicate field name ${issue.field} (later value wins)`;
    case "struct-nested":
      return `${issue.className}.${issue.field}: nested Struct ${issue.target} read inline`;
    case "userdata-offset-fallback":
      return `userdataOffset ${issue.given} does not fit the table; used ${issue.used}`;
    case "extra-blocks":
      return `further RSZ blocks found at ${issue.offsets.join(", ")}; only the first was parsed`;
    case "non-null-placeholder":
      return `instance 0 has typeHash ${hex8(issue.typeHash)}, expected 0`;
    case "crc-mismatch":
      return `${issue.className} (instance ${issue.index}): typeCRC ${issue.fileCrc} != dump crc ${issue.dumpCrc}`;
    default:
      return JSON.stringify(issue);
  }
}

function cmdDumpJson(args) {
  if (args.length !== 2) throw new UsageError(`dump-json takes <file> <dump.json>, got ${args.length} argument(s)`);
  const [file, dumpFile] = args;
  const dump = loadDumpFile(dumpFile);
  const result = parseRsz(fs.readFileSync(file), dump);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
}

function cmdCheck(args) {
  const [dumpFile, ...files] = args;
  if (!dumpFile || files.length === 0) throw new UsageError("check takes <dump.json> <file...>");
  const dump = loadDumpFile(dumpFile);
  let failed = 0;
  for (const file of files) {
    const name = path.basename(file);
    let result = null;
    let error = null;
    try {
      result = parseRsz(fs.readFileSync(file), dump);
    } catch (err) {
      error = err;
    }
    if (result) {
      console.log(`${name} instances=${result.instances.length} cursor_ok=${result.cursorOk} unsupported=${result.unsupported}`);
      if (!result.cursorOk) {
        failed += 1;
        const tail = result.header.tail;
        console.error(`${name}: cursor ${result.header.cursor} != data end ${result.header.dataEnd} (tail ${tail.mode}, ${tail.bytes} B)`);
      }
      for (const issue of result.issues) console.error(`${name}: ${formatIssue(issue)}`);
      if (result.issueOverflow > 0) console.error(`${name}: ${result.issueOverflow} further issue(s) not listed`);
      continue;
    }
    failed += 1;
    const info = error && error.context && typeof error.context === "object" ? error.context : {};
    const unsupported = typeof info.unsupportedFields === "number" ? info.unsupportedFields : info.kind === "unsupported" ? 1 : 0;
    const parsed = error && typeof error.parsedInstances === "number" ? error.parsedInstances : 0;
    console.log(`${name} instances=${parsed} cursor_ok=false unsupported=${unsupported}`);
    const where = error && typeof error.instanceIndex === "number" && error.instanceIndex >= 0 ? `instance ${error.instanceIndex}` : "instance unknown";
    const start = error && typeof error.instanceStart === "number" && error.instanceStart >= 0 ? ` @${error.instanceStart}` : "";
    console.error(`${name} (${where}${start}): ${error instanceof Error ? error.message : String(error)}`);
    if (error && error.lastParsed) {
      const last = error.lastParsed;
      console.error(`${name}: last parsed instance ${last.index} covered [${last.start}..${last.end})`);
    }
  }
  if (failed > 0) console.error(`check: ${failed} of ${files.length} file(s) failed`);
  return failed > 0 ? 1 : 0;
}

// Prints one TSV row per fixed-size scalar (scalar-array elements included):
// instance<TAB>className<TAB>field<TAB>type<TAB>index<TAB>ord<TAB>offset<TAB>value,
// with index "null" for non-array fields, ord the 0-based occurrence count of
// that field name in the class (0 unless the class declares it twice), and
// offset an absolute file byte position.
function cmdFields(args) {
  if (args.length !== 2) throw new UsageError(`fields takes <file> <dump.json>, got ${args.length} argument(s)`);
  const [file, dumpFile] = args;
  const dump = loadDumpFile(dumpFile);
  const result = parseRsz(fs.readFileSync(file), dump, { scalarLocs: true });
  const lines = [];
  for (const loc of result.scalarLocs ?? []) {
    const inst = result.instances[loc.instance];
    // Read by ordinal: `fields` collapses duplicate names onto the last, but
    // fieldOrdinals keeps every occurrence. Falls back to the plain lookup for
    // parses produced without ordinal maps.
    const ords = inst && inst.fieldOrdinals instanceof Map ? inst.fieldOrdinals : null;
    const byOrd = ords !== null ? ords.get(`${loc.field}#${loc.ord}`) : undefined;
    const raw = byOrd !== undefined ? byOrd : inst && inst.fields ? inst.fields[loc.field] : undefined;
    const value = loc.index === null ? raw : Array.isArray(raw) ? raw[loc.index] : undefined;
    lines.push(
      [
        loc.instance,
        loc.className,
        loc.field,
        loc.type,
        loc.index === null ? "null" : loc.index,
        loc.ord,
        loc.offset,
        formatScalarValue(value),
      ].join("\t"),
    );
  }
  if (lines.length > 0) process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

// Applies patches.json ([{instance, field, index, value}]) to fixed-size scalar
// fields in place: resolves and validates every patch first (unknown instance or
// field, non-scalar type, out-of-range value all refuse before a byte is
// touched), writes <out.user.2>, then re-reads and re-parses the output to verify
// every patched value and to prove the byte diff covers only patched field
// bytes.
function cmdSet(args) {
  if (args.length !== 4) {
    throw new UsageError(`set takes <in.user.2> <dump.json> <out.user.2> <patches.json>, got ${args.length} argument(s)`);
  }
  const [inFile, dumpFile, outFile, patchesFile] = args;
  if (path.resolve(inFile) === path.resolve(outFile)) {
    throw new PatchError(`set refuses to overwrite its input: <in.user.2> and <out.user.2> resolve to the same path`);
  }
  const dump = loadDumpFile(dumpFile);
  const input = fs.readFileSync(inFile);
  const result = parseRsz(input, dump, { scalarLocs: true });
  const scalarMap = buildScalarMap(result);

  let patches;
  try {
    patches = JSON.parse(fs.readFileSync(patchesFile, "utf8"));
  } catch (err) {
    throw new UsageError(`cannot read patches ${patchesFile}: ${err.message}`);
  }
  if (!Array.isArray(patches)) {
    throw new UsageError(`patches ${patchesFile} must be a JSON array of {instance, field, index, value} objects`);
  }

  // Resolve and validate the whole list before mutating a byte: the command
  // either applies every patch or writes nothing.
  const jobs = [];
  for (let i = 0; i < patches.length; i += 1) {
    const patch = patches[i];
    const label = `patch ${i}`;
    if (patch === null || typeof patch !== "object" || Array.isArray(patch)) {
      throw new PatchError(`${label}: entry must be an object {instance, field, index, value}`);
    }
    if (!Number.isInteger(patch.instance) || patch.instance < 0) {
      throw new PatchError(`${label}: instance must be a non-negative integer, got ${JSON.stringify(patch.instance)}`);
    }
    if (typeof patch.field !== "string" || patch.field === "") {
      throw new PatchError(`${label}: field must be a non-empty string, got ${JSON.stringify(patch.field)}`);
    }
    const instance = patch.instance;
    const fieldName = patch.field;
    if (instance >= result.instances.length) {
      throw new PatchError(`${label}: instance ${instance} does not exist (the file has ${result.instances.length})`);
    }
    const inst = result.instances[instance];
    if (inst.inlineData !== true) {
      throw new PatchError(`${label}: instance ${instance} (${inst.className}) has no inline field data to patch`);
    }
    const locs = scalarMap.get(instance)?.get(fieldName) ?? [];
    if (locs.length === 0) {
      const descriptor = dumpFieldDescriptor(dump, inst, fieldName);
      if (descriptor === null) {
        throw new PatchError(
          `${label}: instance ${instance} (${inst.className}) has no field named ${JSON.stringify(fieldName)}`,
        );
      }
      if (descriptor.array && SCALAR_TYPES.has(descriptor.type)) {
        throw new PatchError(
          `${label}: ${inst.className}.${fieldName} is an empty ${descriptor.type}[] array; there is no element to patch`,
        );
      }
      throw new PatchError(
        `${label}: ${inst.className}.${fieldName} is not a fixed-size scalar ` +
          `(type ${descriptor.type}${descriptor.array ? "[]" : ""}); set writes only S8/U8/S16/U16/S32/U32/S64/U64/F32/F64/Bool`,
      );
    }
    // `ord` disambiguates a field name the class declares more than once.
    const ord = patch.ord === undefined ? 0 : patch.ord;
    if (!Number.isInteger(ord) || ord < 0) {
      throw new PatchError(`${label}: ord must be a non-negative integer, got ${JSON.stringify(patch.ord)}`);
    }
    const ords = [...new Set(locs.map((entry) => entry.ord ?? 0))];
    if (ord >= ords.length) {
      throw new PatchError(
        `${label}: ${inst.className}.${fieldName} ord ${ord} does not exist (the name occurs ${ords.length} time(s); valid ord(s): ${ords.join(", ")})`,
      );
    }
    const olocs = locs.filter((entry) => (entry.ord ?? 0) === ord);
    if (ords.length > 1 && patch.ord === undefined) {
      throw new PatchError(
        `${label}: ${inst.className}.${fieldName} is declared ${ords.length} times; pass "ord" (valid: ${ords.join(", ")})`,
      );
    }
    const isArray = olocs[0].index !== null;
    const index = patch.index === undefined ? null : patch.index;
    let loc;
    if (index === null) {
      if (isArray) {
        throw new PatchError(
          `${label}: ${inst.className}.${fieldName} is an array with ${olocs.length} element(s); pass "index"`,
        );
      }
      if (olocs.length !== 1) {
        throw new PatchError(
          `${label}: ${inst.className}.${fieldName} ord ${ord} maps to ${olocs.length} scalar locations; refusing to guess`,
        );
      }
      loc = olocs[0];
    } else {
      if (!Number.isInteger(index) || index < 0) {
        throw new PatchError(`${label}: index must be a non-negative integer or null, got ${JSON.stringify(index)}`);
      }
      if (!isArray) {
        throw new PatchError(`${label}: ${inst.className}.${fieldName} is not an array; pass "index": null`);
      }
      loc = olocs.find((entry) => entry.index === index) ?? null;
      if (loc === null) {
        throw new PatchError(
          `${label}: ${inst.className}.${fieldName}[${index}] does not exist (the array has ${olocs.length} element(s))`,
        );
      }
    }
    const where = `${label} ${inst.className}.${fieldName}`;
    const coerced = coercePatchValue(loc.type, patch.value, where);
    checkScalarRange(loc.type, coerced, where);
    const instOrds = inst.fieldOrdinals instanceof Map ? inst.fieldOrdinals : null;
    const rawByOrd = instOrds !== null ? instOrds.get(`${fieldName}#${ord}`) : undefined;
    const raw = rawByOrd !== undefined ? rawByOrd : inst.fields[fieldName];
    const oldValue = loc.index === null ? raw : Array.isArray(raw) ? raw[loc.index] : undefined;
    jobs.push({
      instance,
      fieldName,
      ord,
      index: loc.index,
      type: loc.type,
      offset: loc.offset,
      className: inst.className,
      oldValue,
      coerced,
      rawValue: patch.value,
    });
  }

  // Reject two patches aimed at the same scalar: one would silently win.
  const seen = new Set();
  for (const job of jobs) {
    const key = `${job.instance}|${job.fieldName}|${job.index}|${job.ord}`;
    if (seen.has(key)) {
      throw new PatchError(
        `patches contain a duplicate target: instance ${job.instance} ${job.className}.${job.fieldName}` +
          `${job.index === null ? "" : `[${job.index}]`} ord ${job.ord}`,
      );
    }
    seen.add(key);
  }

  const output = Buffer.from(input);
  const outView = new DataView(output.buffer, output.byteOffset, output.byteLength);
  for (const job of jobs) {
    writeScalar(outView, job.offset, job.type, job.coerced);
  }
  // Write to a same-directory temp file, verify it, and rename onto <out.user.2>
  // only when verification passes; a crash or a failed check leaves nothing
  // (the temp is deleted) instead of a half-trusted output.
  const tmpFile = `${outFile}.tmp${process.pid}`;
  fs.writeFileSync(tmpFile, output);
  const cleanup = () => {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
  };
  let written;
  let verify;
  let verifyMap;
  let verifiedDiffCount = 0;
  try {
    written = fs.readFileSync(tmpFile);
    verify = parseRsz(written, dump, { scalarLocs: true });
    verifyMap = buildScalarMap(verify);
    if (written.length !== input.length) {
      throw new PatchError(`output length ${written.length} != input length ${input.length}`);
    }
    const allowed = new Set();
    for (const job of jobs) {
      const width = FIXED_WIDTH.get(job.type);
      for (let b = job.offset; b < job.offset + width; b += 1) allowed.add(b);
    }
    let firstIllegal = -1;
    for (let b = 0; b < written.length; b += 1) {
      if (written[b] !== input[b]) {
        verifiedDiffCount += 1;
        if (!allowed.has(b) && firstIllegal === -1) firstIllegal = b;
      }
    }
    if (firstIllegal !== -1) {
      throw new PatchError(`byte ${firstIllegal} outside the patched fields changed`);
    }
  } catch (err) {
    cleanup();
    throw err;
  }

  const lines = [
    `set ${path.basename(inFile)} -> ${path.basename(outFile)}: ${jobs.length} patch(es), ${verifiedDiffCount} byte(s) changed`,
  ];
  for (const job of jobs) {
    const locs2 = (verifyMap.get(job.instance)?.get(job.fieldName) ?? []).filter((entry) => (entry.ord ?? 0) === job.ord);
    const loc2 = locs2.find((entry) => entry.index === job.index) ?? null;
    const inst2 = verify.instances[job.instance];
    const ords2 = inst2 && inst2.fieldOrdinals instanceof Map ? inst2.fieldOrdinals : null;
    const byOrd2 = ords2 !== null ? ords2.get(`${job.fieldName}#${job.ord}`) : undefined;
    const raw2 = byOrd2 !== undefined ? byOrd2 : inst2 && inst2.fields ? inst2.fields[job.fieldName] : undefined;
    const newValue = job.index === null ? raw2 : Array.isArray(raw2) ? raw2[job.index] : undefined;
    if (loc2 === null || loc2.offset !== job.offset || loc2.type !== job.type) {
      cleanup();
      throw new PatchError(
        `re-parse moved ${job.className}.${job.fieldName} (offset ${loc2 === null ? "missing" : loc2.offset} != ${job.offset})`,
      );
    }
    if (!scalarValueEquals(newValue, job.type, job.coerced)) {
      cleanup();
      throw new PatchError(
        `${job.className}.${job.fieldName}@${job.offset} reads back ${formatScalarValue(newValue)}, expected ${formatScalarValue(job.rawValue)}`,
      );
    }
    const where = job.index === null ? job.fieldName : `${job.fieldName}[${job.index}]`;
    const ordTxt = job.ord === 0 ? "" : ` ord ${job.ord}`;
    lines.push(
      `  instance ${job.instance} ${job.className}.${where}${ordTxt} (${job.type} @${job.offset}): ${formatScalarValue(job.oldValue)} -> ${formatScalarValue(newValue)}`,
    );
  }
  // All checks passed: publish the verified temp onto <out.user.2>.
  fs.renameSync(tmpFile, outFile);
  lines.push("  verified: re-parse reads back every patched value; no byte outside the patched fields changed");
  process.stdout.write(`${lines.join("\n")}\n`);
  return 0;
}

function run(argv) {
  if (argv.length === 0) throw new UsageError("missing command");
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usageText());
    return;
  }
  const [command, ...args] = argv;
  let code = 0;
  switch (command) {
    case "dump-json":
      code = cmdDumpJson(args);
      break;
    case "check":
      code = cmdCheck(args);
      break;
    case "fields":
      code = cmdFields(args);
      break;
    case "set":
      code = cmdSet(args);
      break;
    default:
      throw new UsageError(`unknown command ${command}`);
  }
  process.exitCode = code;
}

const invokedDirectly = (() => {
  const argument = process.argv[1];
  if (!argument) return false;
  try {
    return fs.realpathSync(argument) === fs.realpathSync(fileURLToPath(import.meta.url));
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
