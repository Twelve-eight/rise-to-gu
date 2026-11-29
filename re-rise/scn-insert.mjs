#!/usr/bin/env node
// scn-insert.mjs - instance inserter for RE Engine .scn.20 (MH Rise Sunbreak).
//
// RELAXED COPY (S-E, workstream W6, 2026-10-30). It began as a patch of the strict scn-insert and is
// now the ONLY copy in the repo (`find . -name "scn-insert*.mjs"` -> ./tools/scn-insert.mjs); the
// pre-relax original was never committed, so there is no reference copy left to diff against. It
// differs from that strict version in the container
// acceptance rules, the table placement the writer derives from them, and the module
// boundary (see "Container rules relaxed vs the strict version" below).
//
// Reads an SCN container plus its single RSZ block into a model that keeps every
// byte, applies insert / set / array-append operations, renumbers every instance
// reference, and writes the file again from scratch with all tables, string
// pools and offsets recomputed.
//
// Layout facts (sources):
//   - SCN header: counts @0x04..0x14, i64 table offsets @0x18/0x20/0x28/0x30, i64
//     RSZ start @0x38 (MHRS/docs/formats/reflection-rsz.md sec. 2.2;
//     .tmp/reports-rds/kb-stmresident.md sec. A-C). T2 (@0x20) and T3 (@0x28) are
//     8 B entries whose low u32 is an absolute offset into the UTF-16 pool that
//     runs from the end of T4 to the RSZ start; T4 (@0x30) is 16 B
//     {u32 typeHash, u32 0, i64 pathOffset}, count @0x14, parallel to the RSZ
//     userdata table. Regions before T2 (GameObject infos, T1) hold no offsets
//     into the pool (checked: a pool-range u32 there is reported as a warning).
//     A table may be EMPTY, in which case its offset equals the next table's offset
//     (MHRS collapses them: stage scenes and the newscene hub collapse T2==T3, and
//     newscene/questmap/questmap.scn.20 has T2==T3==T4==pool==RSZ).
//   - RSZ block: rules of MHRS/tools/rsz.mjs (header comment lines 21-53). The
//     field walker below is a re-statement of rsz.mjs readFields/readFieldValue
//     that keeps byte spans; parseRsz is imported and every inline instance start
//     and the final cursor of this walker must equal the rsz.mjs result.
//   - Data alignment is absolute (rsz.mjs:55-59), so the data region start is
//     re-aligned to 16 after the block moves and every field is re-padded.
//
// Container rules relaxed vs the strict version (only container rules; the field walker,
// the ops model and the serialiser output for a file both tools accept are unchanged):
//   1. Table order. The original required T2 < T3 < T4 <= pool <= RSZ, which refuses
//      every MHRS stage scene and the newscene hub because an empty table collapses
//      onto its successor. This copy requires the monotonic order T2 <= T3 <= T4 <=
//      pool <= RSZ inside the file, plus 8 B multiples for the T2/T3 spans.
//   2. Userdata table position. The original required userdataOffset == instanceOffset
//      + 8*instanceCount. MHRS pads that table to the next ABSOLUTE 16 B boundary, and
//      the newscene hub puts it on an already aligned instance-table end, so the
//      invariant is: instanceTableEnd <= userdataOffset, the 16 B rows end at or
//      before dataOffset, and every byte in between is zero (the same range rsz.mjs
//      accepts, rsz.mjs:1082-1091). The object/instance table gap is treated the same
//      way (instanceOffset >= 48 + 4*objectCount, zero padding).
//   3. Placement policies come from the input instead of constants (see policiesOf and
//      readScn's `policies`): the RSZ block keeps the input's residue mod 16, the
//      padding before the userdata table follows the alignment the input used, and the
//      gap between the 16 B aligned userdata pool and dataOffset is preserved. A rebuild
//      with no operations therefore reproduces the input byte for byte on every file
//      this tool reads, which is what the regression harness checks.
//   4. Module boundary. The CLI used to run at module scope, so any importer died on
//      process.exit(1); it now sits behind an `invokedDirectly` guard and writeScn /
//      roundtrip / main / ScnError are exported (readScn, buildPlan and applyOps
//      already were).
//
// Usage (cwd G:/omp works):
//   node MHRS/tools/scn-insert.mjs roundtrip <in.scn.20> <dump.json> <out>
//   node MHRS/tools/scn-insert.mjs apply <in.scn.20> <dump.json> <ops.json> <out>
//   node MHRS/tools/scn-insert.mjs inspect <in.scn.20> <dump.json> <index...>
//
// ops.json (indices are OLD instance / userdata indices of the input file):
//   { "insert": [ { "name": "meat", "before": 6737 | "end", "clone": 6579,
//                   "userdata": { "before": 574, "path": "enemy/.../x.user" },
//                   "set": { "<field>": 769 | "text" | { "ref": 6579 | "<name>" } } } ],
//     "arrayAppend": [ { "instance": 6897 | "<name>", "field": "_MeatInfo",
//                        "value": { "ref": "<name>" } } ] }
// Inserted instances listed with the same "before" keep op order. A clone of a
// userdata-owned instance needs "userdata" (new RSZ userdata row + parallel T4
// row); a clone of an inline instance must not have it.

import fs from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";

const RSZ_TOOL = process.env.RSZ_MJS || "G:/omp works/MHRS/tools/rsz.mjs";
const { parseRsz } = await import(pathToFileURL(RSZ_TOOL).href);

const SCN_MAGIC = 0x004e4353;
const RSZ_MAGIC = 0x005a5352;
const VALID_ALIGNS = new Set([1, 2, 4, 8, 16]);
const FIXED_WIDTH = new Map([
  ["Bool", 1], ["S8", 1], ["U8", 1], ["S16", 2], ["U16", 2], ["S32", 4], ["U32", 4], ["F32", 4],
  ["S64", 8], ["U64", 8], ["F64", 8], ["Object", 4], ["UserData", 4], ["RuntimeType", 4],
  ["Guid", 16], ["GameObjectRef", 16], ["Uri", 16],
]);
// Width = dump `size` (rsz.mjs COMPONENT_KIND + OPAQUE_TYPES).
const SIZED_TYPES = new Set([
  "Float2", "Float3", "Float4", "Vec2", "Vec3", "Vec4", "Quaternion", "Mat4", "Int2", "Int3", "Int4",
  "Uint2", "Color", "Data", "DateTime", "AABB", "Capsule", "Cylinder", "Triangle", "OBB", "Sphere",
  "Rect", "Point", "Range", "RangeI", "Size",
]);
// Same layout fixes as rsz.mjs:209-212 (not exported there).
const LAYOUT_FIXES = new Map([
  [0xd5f8501c, { crc: 0xbd0698af, append: [["v1", "Data", 16, 4], ["v2", "Data", 1, 1]] }],
  [0xac0e9996, { crc: 0xa7d6eb3f, append: [["v_a7d6eb3f_0", "Data", 4, 4]] }],
]);
// Alignments a table boundary may sit on, largest first (the derived-policy search order).
const ALIGN_CANDIDATES = [16, 8, 4, 2, 1];
// GameObjectInfo (T1): 32 B rows starting at 0x40, row count at SCN+0x04.
const INFO_OFF = 0x40;
const INFO_ROW = 32;

export class ScnError extends Error {}
const fail = (msg) => { throw new ScnError(msg); };
const hex = (v) => "0x" + (v >>> 0).toString(16);
const alignUp = (pos, a) => Math.ceil(pos / a) * a;

function u64(view, pos) {
  const v = view.getBigUint64(pos, true);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) fail(`i64 at ${hex(pos)} out of range`);
  return Number(v);
}

function readUtf16z(u8, at, limit) {
  if (at < 0 || at >= limit) fail(`bad string offset ${hex(at)}`);
  let p = at;
  while (p + 1 < limit && (u8[p] !== 0 || u8[p + 1] !== 0)) p += 2;
  if (p + 1 >= limit) fail(`unterminated UTF-16 string at ${hex(at)}`);
  return { text: Buffer.from(u8.subarray(at, p)).toString("utf16le"), end: p + 2 };
}

function utf16z(text) {
  return Buffer.concat([Buffer.from(text, "utf16le"), Buffer.alloc(2)]);
}

function requireZero(u8, from, to, what) {
  for (let p = from; p < to; p += 1) if (u8[p] !== 0) fail(`non-zero padding at ${hex(p)} (${what})`);
}

// Largest a in ALIGN_CANDIDATES with alignUp(fromAbs, a) === toAbs, else null: the
// alignment a table boundary was placed on by the writer that produced the input.
function alignmentOf(fromAbs, toAbs) {
  for (const a of ALIGN_CANDIDATES) if (alignUp(fromAbs, a) === toAbs) return a;
  return null;
}

// ---------------------------------------------------------------------------
// GameObjectInfo (T1) table: 32 B rows from 0x40, row count at SCN+0x04, followed by the
// FolderInfo table (count at +0x0c, offset at u64 +0x18, 8 B rows {i32 objectId, i32 parentId}).
// Row layout from G:/tmp/kb-OpusFixRszScn/gen-objects.mjs, which measured it on
// stmresident.scn.20 and proved it by full object-table coverage:
//   guid[16], i32 objectId, i32 parentId, u16 componentCount, u16 ukn, i32 prefabId
// objectId/parentId index the RSZ OBJECT TABLE, and the componentCount objects that follow
// objectId in that table are this GameObject's components (Transform, render.Mesh, ...). A
// GameObject instance itself carries no component references (via.GameObject is v0/v1 String +
// three Data fields only), so this table is the only place the scene graph exists.
//
// The row count is taken from the header but cross-checked against three independent arithmetic
// identities and against the RSZ side (every row's object must be a via.GameObject, its
// components must fit, no object may be listed twice). A table that does not validate degrades to
// info = null, i.e. the head region stays opaque and the file behaves exactly as before.
// ---------------------------------------------------------------------------
function parseInfoTable(u8, view, t2Off, roots, parsed) {
  const infoCount = view.getUint32(0x04, true);
  const folderCount = view.getUint32(0x0c, true);
  const folderInfoOff = u64(view, 0x18);
  const candidates = [];
  const add = (n, why) => {
    if (!Number.isInteger(n) || n < 0) return;
    if (INFO_OFF + n * INFO_ROW > t2Off) return;
    if (!candidates.some((c) => c.n === n)) candidates.push({ n, why });
  };
  add(infoCount, "header+0x04");
  if (folderInfoOff >= INFO_OFF && (folderInfoOff - INFO_OFF) % INFO_ROW === 0) add((folderInfoOff - INFO_OFF) / INFO_ROW, "folderInfo offset");
  const rest = t2Off - INFO_OFF - folderCount * 8;
  if (rest >= 0 && rest % INFO_ROW === 0) add(rest / INFO_ROW, "t2 minus folder rows");

  const buildRows = (n) => {
    const rows = [];
    for (let k = 0; k < n; k += 1) {
      const p = INFO_OFF + k * INFO_ROW;
      rows.push({
        guid: Buffer.from(u8.subarray(p, p + 16)),
        objectId: view.getInt32(p + 16, true),
        parentId: view.getInt32(p + 20, true),
        componentCount: view.getUint16(p + 24, true),
        ukn: view.getUint16(p + 26, true),
        prefabId: view.getInt32(p + 28, true),
      });
    }
    return rows;
  };
  const validate = (rows) => {
    const seen = new Set();
    for (const row of rows) {
      if (row.objectId < 0 || row.objectId >= roots.length) return { ok: false, why: `objectId ${row.objectId} outside the object table (${roots.length})` };
      if (row.componentCount > roots.length - row.objectId - 1) return { ok: false, why: `componentCount ${row.componentCount} overruns the object table` };
      const go = parsed.instances[roots[row.objectId]];
      if (!go || go.className !== "via.GameObject") return { ok: false, why: `object ${row.objectId} is ${go ? go.className : "missing"}` };
      if (seen.has(row.objectId)) return { ok: false, why: `object ${row.objectId} listed twice` };
      seen.add(row.objectId);
      for (let c = 1; c <= row.componentCount; c += 1) seen.add(row.objectId + c);
    }
    if (folderCount > 0) {
      if (!(folderInfoOff >= INFO_OFF && folderInfoOff + folderCount * 8 <= t2Off)) return { ok: false, why: "folder rows outside the head region" };
      for (let k = 0; k < folderCount; k += 1) {
        const id = view.getInt32(folderInfoOff + 8 * k, true);
        if (id < 0 || id >= roots.length) return { ok: false, why: `folder objectId ${id} outside the object table` };
        seen.add(id);
      }
    }
    return { ok: true, coverage: seen.size };
  };

  let best = null;
  for (const candidate of candidates) {
    const rows = buildRows(candidate.n);
    const verdict = validate(rows);
    if (!verdict.ok) continue;
    const full = verdict.coverage === roots.length;
    const info = {
      rows,
      infoCount,
      folderInfoOff,
      folderCount,
      folderShift: folderInfoOff >= INFO_OFF + rows.length * INFO_ROW && folderInfoOff <= t2Off,
      coverage: verdict.coverage,
      full,
      countSource: candidate.why,
    };
    if (full) return info;
    // Several truncations of the real table can validate: keep the one that covers the most of the
    // object table, so a short prefix can never win over the full table.
    if (!best || info.coverage > best.coverage) best = info;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Dump classes
// ---------------------------------------------------------------------------

function classIndex(dump) {
  const index = new Map();
  for (const [key, value] of Object.entries(dump)) {
    if (value && Array.isArray(value.fields)) index.set(Number.parseInt(key, 16) >>> 0, value);
  }
  return index;
}

function classFor(index, hash, crc) {
  const cls = index.get(hash >>> 0);
  if (!cls) fail(`typeHash ${hex(hash)} not in dump`);
  const fix = LAYOUT_FIXES.get(hash >>> 0);
  if (!fix || fix.crc !== crc >>> 0) return cls;
  const extra = fix.append.map(([name, type, size, align]) => ({ name, type, size, align, array: false }));
  return { ...cls, fields: [...cls.fields, ...extra] };
}

// ---------------------------------------------------------------------------
// Field walker: value = { raw: Buffer } | { ref: token }; field entry =
// { desc, value } or { desc, elems: [value] }. Refs are tokens: a number is an
// OLD instance index, a string is the name of an inserted instance.
// ---------------------------------------------------------------------------

function skipPad(u8, pos, a, what) {
  const to = alignUp(pos, a);
  for (let p = pos; p < to; p += 1) if (u8[p] !== 0) fail(`non-zero padding at ${hex(p)} (${what})`);
  return to;
}

function readValue(u8, view, pos, desc, label) {
  const t = desc.type;
  if (t === "String" || t === "Resource") {
    const chars = view.getUint32(pos, true);
    if (chars > 4096) fail(`${label}: string count ${chars} at ${hex(pos)}`);
    const end = pos + 4 + chars * 2;
    return { value: { raw: Buffer.from(u8.subarray(pos, end)) }, end };
  }
  if (t === "Object" || t === "UserData") return { value: { ref: view.getUint32(pos, true) }, end: pos + 4 };
  let width = FIXED_WIDTH.get(t);
  if (width === undefined && SIZED_TYPES.has(t)) width = desc.size;
  if (!Number.isInteger(width) || width <= 0) fail(`${label}: unsupported type ${t} at ${hex(pos)}`);
  return { value: { raw: Buffer.from(u8.subarray(pos, pos + width)) }, end: pos + width };
}

function walkInstance(u8, view, start, cls, index) {
  const fields = [];
  let pos = start;
  for (const desc of cls.fields) {
    const label = `#${index} ${cls.name}.${desc.name}`;
    if (!VALID_ALIGNS.has(desc.align)) fail(`${label}: align ${desc.align}`);
    if (desc.array) {
      pos = skipPad(u8, pos, 4, label);
      const count = view.getUint32(pos, true);
      if (count > 1 << 20) fail(`${label}: array count ${count}`);
      pos += 4;
      const elems = [];
      for (let k = 0; k < count; k += 1) {
        pos = skipPad(u8, pos, desc.align, label);
        const r = readValue(u8, view, pos, desc, label);
        elems.push(r.value);
        pos = r.end;
      }
      fields.push({ desc, elems });
    } else {
      pos = skipPad(u8, pos, desc.align, label);
      const r = readValue(u8, view, pos, desc, label);
      fields.push({ desc, value: r.value });
      pos = r.end;
    }
  }
  return { fields, end: pos };
}

// ---------------------------------------------------------------------------
// Model: parse
// ---------------------------------------------------------------------------

export function readScn(buf, dump) {
  const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (view.getUint32(0, true) !== SCN_MAGIC) fail("not an SCN file");
  const t2Off = u64(view, 0x20), t3Off = u64(view, 0x28), t4Off = u64(view, 0x30), rszAt = u64(view, 0x38);
  const t4Count = view.getUint32(0x14, true);
  const t4End = t4Off + t4Count * 16;
  // Monotonic, not strict: an empty table collapses onto its successor (MHRS stage scenes
  // and the newscene hub both do it), so the invariant is order + bounds + entry widths.
  if (!(t2Off >= 0x40 && t2Off <= t3Off && t3Off <= t4Off && t4End <= rszAt && rszAt <= u8.length)) {
    fail(`SCN tables not ordered 0x40<=T2<=T3<=T4<=pool<=RSZ (T2 ${hex(t2Off)} T3 ${hex(t3Off)} T4 ${hex(t4Off)}+${hex(t4Count * 16)} RSZ ${hex(rszAt)} file ${hex(u8.length)})`);
  }
  if ((t3Off - t2Off) % 8 !== 0 || (t4Off - t3Off) % 8 !== 0) fail("SCN T2/T3 span is not a multiple of 8");
  const scnPoolStart = t4End;
  const inScnPool = (o) => o >= scnPoolStart && o < rszAt;
  const pathTable = (from, to, label) => {
    const out = [];
    for (let p = from; p < to; p += 8) {
      const v = u64(view, p);
      if (v !== 0 && !inScnPool(v)) fail(`${label} entry at ${hex(p)} -> ${hex(v)} outside pool`);
      out.push(v);
    }
    return out;
  };
  const t2 = pathTable(t2Off, t3Off, "T2");
  const t3 = pathTable(t3Off, t4Off, "T3");
  const t4 = [];
  for (let i = 0; i < t4Count; i += 1) {
    const p = t4Off + i * 16;
    const off = u64(view, p + 8);
    if (!inScnPool(off)) fail(`T4[${i}] path offset ${hex(off)} outside pool`);
    t4.push({ hash: view.getUint32(p, true), pad: view.getUint32(p + 4, true), off });
  }
  // Regions before T2 must not carry pool offsets (else they would need relocating).
  const warnings = [];
  for (let p = 0x40; p + 4 <= t2Off; p += 4) {
    const v = view.getUint32(p, true);
    if (inScnPool(v) && view.getUint32(p + 4, true) === 0) warnings.push(`pre-T2 u64 at ${hex(p)} looks like pool offset ${hex(v)}`);
  }

  // RSZ block
  const R = rszAt;
  if (view.getUint32(R, true) !== RSZ_MAGIC) fail(`no RSZ magic at ${hex(R)}`);
  const version = view.getUint32(R + 4, true);
  const objectCount = view.getInt32(R + 8, true);
  const instanceCount = view.getInt32(R + 12, true);
  const userdataCount = view.getInt32(R + 16, true);
  const reserved = view.getInt32(R + 20, true);
  const instanceOffset = u64(view, R + 24), dataOffset = u64(view, R + 32), userdataOffset = u64(view, R + 40);
  if (userdataCount !== t4Count) fail(`RSZ userdataCount ${userdataCount} != T4 count ${t4Count}`);
  const objectTableEnd = 48 + objectCount * 4;
  const instanceEnd = instanceOffset + instanceCount * 8;
  const udTableEnd = userdataOffset + userdataCount * 16;
  if (instanceOffset < objectTableEnd) fail(`instance table at ${hex(instanceOffset)} overlaps the object table (ends ${hex(objectTableEnd)})`);
  // Both pointer tables only have to be inside their slot with zero padding: MHRS pads the
  // userdata table to the next absolute 16 B boundary, and a file whose instance-table end is
  // already aligned places it flush (this is the range rsz.mjs accepts, rsz.mjs:1082-1091).
  if (userdataOffset < instanceEnd) fail(`userdata table at ${hex(userdataOffset)} overlaps the instance table (ends ${hex(instanceEnd)})`);
  if (udTableEnd > dataOffset) fail(`userdata table [${hex(userdataOffset)},${hex(udTableEnd)}) runs past dataOffset ${hex(dataOffset)}`);
  if (R + dataOffset > u8.length) fail(`dataOffset ${hex(dataOffset)} runs past the end of the file`);
  requireZero(u8, R + objectTableEnd, R + instanceOffset, "object/instance table padding");
  requireZero(u8, R + instanceEnd, R + userdataOffset, "instance/userdata table padding");
  const roots = [];
  for (let i = 0; i < objectCount; i += 1) roots.push(view.getInt32(R + 48 + i * 4, true));
  const infos = [];
  for (let i = 0; i < instanceCount; i += 1) {
    const p = R + instanceOffset + i * 8;
    infos.push({ hash: view.getUint32(p, true), crc: view.getUint32(p + 4, true) });
  }
  const udPoolStart = userdataOffset + userdataCount * 16;
  const ud = [];
  let udPoolEndAbs = R + udPoolStart;
  for (let i = 0; i < userdataCount; i += 1) {
    const p = R + userdataOffset + i * 16;
    const off = u64(view, p + 8);
    if (off < udPoolStart || off >= dataOffset) fail(`ud[${i}] path offset ${hex(off)} outside ud pool`);
    ud.push({ instance: view.getUint32(p, true), hash: view.getUint32(p + 4, true), off });
    if (t4[i].hash !== ud[i].hash) fail(`T4[${i}] hash ${hex(t4[i].hash)} != ud[${i}] hash ${hex(ud[i].hash)}`);
    const a = readUtf16z(u8, R + off, R + dataOffset), b = readUtf16z(u8, t4[i].off, rszAt).text;
    if (a.text !== b) fail(`T4[${i}] path "${b}" != ud[${i}] path "${a.text}"`);
    if (a.end > udPoolEndAbs) udPoolEndAbs = a.end;
  }
  const udOwned = new Set(ud.map((e) => e.instance));

  // Instance data, cross-checked against rsz.mjs parseRsz.
  const index = classIndex(dump);
  // Whole file, not a slice: rsz.mjs aligns absolute positions (rsz.mjs:55-59).
  const parsed = parseRsz(u8, dump);
  if (parsed.header.blockOffset !== R) fail(`rsz.mjs found RSZ at ${hex(parsed.header.blockOffset)}, SCN says ${hex(R)}`);
  if (!parsed.cursorOk) fail("rsz.mjs parseRsz reports cursor_ok=false on input");
  const data = new Array(instanceCount).fill(null);
  let cursor = R + dataOffset;
  for (let i = 1; i < instanceCount; i += 1) {
    if (udOwned.has(i)) continue;
    const cls = classFor(index, infos[i].hash, infos[i].crc);
    const rec = parsed.instances[i];
    const w = walkInstance(u8, view, cursor, cls, i);
    if (rec.offset !== cursor) fail(`instance ${i} start ${hex(cursor)} != rsz.mjs ${hex(rec.offset)}`);
    data[i] = w.fields;
    cursor = w.end;
  }
  if (cursor !== parsed.header.cursor) fail(`walker end ${hex(cursor)} != rsz.mjs cursor ${hex(parsed.header.cursor)}`);

  // GameObjectInfo table (T1). The original tool keeps this inside the opaque `head`; cloning a
  // GameObject with its components needs it, so it is modelled when it validates.
  const info = parseInfoTable(u8, view, t2Off, roots, parsed);
  if (!info) {
    const declared = view.getUint32(0x04, true);
    if (declared !== 0) warnings.push(`GameObjectInfo table (${declared} row(s) declared at +0x04) did not validate; it stays opaque and cannot be extended`);
  } else if (!info.full) {
    warnings.push(`GameObjectInfo table: ${info.coverage} of ${roots.length} object-table entries covered (${info.rows.length} row(s) from ${info.countSource})`);
  }

  // Placement policies, derived from the input so a rebuild with no operations reproduces
  // this file byte for byte (see the header, difference 3).
  const policies = {
    rszResidue: rszAt % 16,
    instancePad: instanceOffset - objectTableEnd,
    udAlign: alignmentOf(R + instanceEnd, R + userdataOffset),
    udPadRaw: userdataOffset - instanceEnd,
    dataPad: R + dataOffset - alignUp(udPoolEndAbs, 16),
  };

  return {
    head: Buffer.from(u8.subarray(0, t2Off)),
    t2, t3, t4,
    scnPool: Buffer.from(u8.subarray(scnPoolStart, rszAt)),
    scnPoolStart,
    rsz: { version, reserved, roots, infos, ud, data },
    udPool: Buffer.from(u8.subarray(R + udPoolStart, R + dataOffset)),
    udPoolStart,
    tail: Buffer.from(u8.subarray(cursor)),
    parsed,
    warnings,
    policies,
    info,
    layout: {
      t2Off, t3Off, t4Off, rszAt,
      instanceOffset, userdataOffset, dataOffset,
      instanceEnd: R + instanceEnd, udTableEnd: R + udTableEnd, objectTableEnd,
      dataEnd: cursor,
    },
  };
}

// ---------------------------------------------------------------------------
// String pools: keep the original bytes up to the last string end, append new
// strings there. The tail padding is regenerated by the caller: the SCN pool up
// to the aligned RSZ start, the userdata pool up to the 16 B aligned data region.
// ---------------------------------------------------------------------------

function poolLayout(pool, poolStartAbs, offsetsAbs, endAbs) {
  let last = poolStartAbs;
  for (const off of offsetsAbs) {
    if (off === 0) continue;
    const end = readUtf16z(pool, off - poolStartAbs, pool.length).end + poolStartAbs;
    if (end > last) last = end;
  }
  for (let p = last; p < endAbs; p += 1) if (pool[p - poolStartAbs] !== 0) fail(`non-zero pool padding at ${hex(p)}`);
  return { content: pool.subarray(0, last - poolStartAbs) };
}

// ---------------------------------------------------------------------------
// Serialisation
// ---------------------------------------------------------------------------

class Out {
  constructor() { this.parts = []; this.len = 0; }
  put(b) { this.parts.push(b); this.len += b.length; }
  pad(to) { if (to > this.len) this.put(Buffer.alloc(to - this.len)); }
  u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); this.put(b); }
  i32(v) { const b = Buffer.alloc(4); b.writeInt32LE(v); this.put(b); }
  u64(v) { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); this.put(b); }
  done() { return Buffer.concat(this.parts, this.len); }
}

function putValue(out, value, resolve) {
  if (value.raw) out.put(value.raw);
  else out.u32(resolve(value.ref));
}

function putFields(out, fields, resolve) {
  for (const f of fields) {
    if (f.elems) {
      out.pad(alignUp(out.len, 4));
      out.u32(f.elems.length);
      for (const e of f.elems) { out.pad(alignUp(out.len, f.desc.align)); putValue(out, e, resolve); }
    } else {
      out.pad(alignUp(out.len, f.desc.align));
      putValue(out, f.value, resolve);
    }
  }
}

// A model that did not come from readScn carries no policies: fall back to the rule the
// original tool used (block 16 B aligned through the instance-info table, userdata table
// flush behind the instance table, no extra gap before the data region).
function policiesOf(m) {
  if (m.policies) return m.policies;
  const scnTables = 48 + m.rsz.roots.length * 4;
  const residue = (((-scnTables) % 16) + 16) % 16;
  return { rszResidue: residue, instancePad: 0, udAlign: null, udPadRaw: 0, dataPad: 0 };
}

// The head region is [SCN header 0x40][GameObjectInfo rows 32 B][FolderInfo and anything else] up to
// T2. Rows are re-serialised only when the table changed; otherwise the original bytes are copied,
// so a plain rebuild stays byte identical. Table offsets inside the header move with the row count.
function buildHead(m, infoRows, delta1, t4Count, rszAt) {
  const L = m.layout;
  const adding = infoRows.some((r) => r.name !== undefined);
  let head;
  if (!m.info || (!adding && delta1 === 0)) {
    head = Buffer.from(m.head);
  } else {
    const parts = [Buffer.from(m.head.subarray(0, INFO_OFF))];
    for (const r of infoRows) {
      const row = r.old !== undefined ? m.info.rows[r.old] : r.row;
      const b = Buffer.alloc(INFO_ROW);
      row.guid.copy(b, 0);
      b.writeInt32LE(row.objectId, 16);
      b.writeInt32LE(row.parentId, 20);
      b.writeUInt16LE(row.componentCount, 24);
      b.writeUInt16LE(row.ukn, 26);
      b.writeInt32LE(row.prefabId, 28);
      parts.push(b);
    }
    parts.push(Buffer.from(m.head.subarray(INFO_OFF + m.info.rows.length * INFO_ROW)));
    head = Buffer.concat(parts);
    head.writeUInt32LE(infoRows.length, 0x04);
    if (m.info.folderShift) head.writeBigUInt64LE(BigInt(m.info.folderInfoOff + delta1), 0x18);
    if (delta1 !== 0) {
      if (head.length !== L.t2Off + delta1) fail("internal: head growth does not match the table shift");
      head.writeBigUInt64LE(BigInt(L.t2Off + delta1), 0x20);
      head.writeBigUInt64LE(BigInt(L.t3Off + delta1), 0x28);
      head.writeBigUInt64LE(BigInt(L.t4Off + delta1), 0x30);
    }
  }
  head.writeUInt32LE(t4Count, 0x14);
  head.writeBigUInt64LE(BigInt(rszAt), 0x38);
  return head;
}

// plan: { order: [{ old } | { name, info, fields|null }], udRows: [{ old } | { name, hash, path }],
//         roots: [token], infoRows: [{ old } | { name, row }] }
export function writeScn(m, plan) {
  const newIndex = new Map(); // token -> new index
  plan.order.forEach((e, k) => newIndex.set(e.old !== undefined ? e.old : e.name, k));
  const resolve = (tok) => {
    if (tok === 0) return 0;
    const v = newIndex.get(tok);
    if (v === undefined) fail(`reference to unknown instance ${tok}`);
    return v;
  };
  const L = m.layout;
  const P = policiesOf(m);

  // SCN pool: T2/T3/T4 offsets are absolute; growth of T4 (delta4) or of the GameObjectInfo table
  // (delta1, 32 B per row inside the head region the original tool kept opaque) shifts the pool.
  const t4Rows = plan.udRows.map((r) => (r.old !== undefined ? { ...m.t4[r.old] } : { hash: r.hash, pad: 0, path: r.path }));
  const delta4 = (t4Rows.length - m.t4.length) * 16;
  const infoRows = m.info ? (plan.infoRows || m.info.rows.map((_, i) => ({ old: i }))) : [];
  const delta1 = m.info ? (infoRows.length - m.info.rows.length) * INFO_ROW : 0;
  const shift = delta1 + delta4;
  const scnOld = poolLayout(m.scnPool, m.scnPoolStart, [...m.t2, ...m.t3, ...m.t4.map((t) => t.off)], L.rszAt);
  const scnExtra = [];
  let scnCursor = m.scnPoolStart + shift + scnOld.content.length;
  for (const row of t4Rows) {
    if (row.path === undefined) { row.off += shift; continue; }
    const s = utf16z(row.path);
    row.off = scnCursor; scnCursor += s.length; scnExtra.push(s);
  }
  // RSZ block start: the smallest offset at or after the pool end that keeps the input's own
  // residue mod 16. A vanilla .pfb keeps the block at 4 mod 16 so the instance-info table lands
  // on a 16 B boundary; the newscene hub puts the block itself on one. Deriving the residue
  // from the input reproduces the input position exactly when the pool did not grow, and keeps
  // every absolute alignment the input had when it did.
  const rszAt = scnCursor + (((P.rszResidue - (scnCursor % 16)) + 16) % 16);
  if (rszAt % 16 !== P.rszResidue) fail("internal: RSZ block residue");

  const out = new Out();
  out.put(buildHead(m, infoRows, delta1, t4Rows.length, rszAt));
  for (const v of m.t2) out.u64(v === 0 ? 0 : v + shift);
  for (const v of m.t3) out.u64(v === 0 ? 0 : v + shift);
  for (const row of t4Rows) { out.u32(row.hash); out.u32(row.pad); out.u64(row.off); }
  out.put(scnOld.content);
  for (const s of scnExtra) out.put(s);
  out.pad(rszAt);
  if (out.len !== rszAt) fail("internal: SCN pool size");

  // RSZ tables.
  const R = rszAt;
  const z = m.rsz;
  const instanceCount = plan.order.length;
  const userdataCount = plan.udRows.length;
  const rootTokens = plan.roots || z.roots;
  const instanceOffset = 48 + rootTokens.length * 4 + P.instancePad;
  const instanceEnd = instanceOffset + instanceCount * 8;
  // The userdata table goes to the alignment the input used (16 B for the padded stage-scene
  // tables, 8 B or flush for the ones that sit behind an already aligned instance table).
  const userdataOffsetAbs = P.udAlign === null
    ? R + instanceEnd + P.udPadRaw
    : alignUp(R + instanceEnd, P.udAlign);
  const userdataOffset = userdataOffsetAbs - R;
  const udPoolStart = userdataOffset + userdataCount * 16;
  const udShift = udPoolStart - m.udPoolStart;
  const udOld = poolLayout(m.udPool, m.udPoolStart, z.ud.map((u) => u.off), L.dataOffset);
  const udRows = [];
  const udExtra = [];
  let udCursor = udPoolStart + udOld.content.length;
  for (const r of plan.udRows) {
    if (r.old !== undefined) {
      const u = z.ud[r.old];
      udRows.push({ instance: resolve(u.instance), hash: u.hash, off: u.off + udShift });
    } else {
      const s = utf16z(r.path);
      udRows.push({ instance: resolve(r.name), hash: r.hash, off: udCursor });
      udCursor += s.length; udExtra.push(s);
    }
  }
  // Data start: absolute 16 alignment (rsz.mjs:55-59), plus the input's own extra gap so an
  // unmodified rebuild stays byte identical.
  const dataOffset = alignUp(R + udCursor, 16) + P.dataPad - R;
  if (dataOffset < udCursor) fail("internal: data region would overlap the userdata pool");

  const hdr = Buffer.alloc(48);
  hdr.writeUInt32LE(RSZ_MAGIC, 0); hdr.writeUInt32LE(z.version, 4);
  hdr.writeInt32LE(rootTokens.length, 8); hdr.writeInt32LE(instanceCount, 12);
  hdr.writeInt32LE(userdataCount, 16); hdr.writeInt32LE(z.reserved, 20);
  hdr.writeBigUInt64LE(BigInt(instanceOffset), 24);
  hdr.writeBigUInt64LE(BigInt(dataOffset), 32);
  hdr.writeBigUInt64LE(BigInt(userdataOffset), 40);
  out.put(hdr);
  for (const r of rootTokens) out.i32(resolve(r));
  // Honour the input's own gaps: the instance table starts at instanceOffset (which may be
  // padded past the object table) and the userdata table at userdataOffset (which stage scenes
  // pad to a 16 B boundary).
  out.pad(R + instanceOffset);
  if (out.len !== R + instanceOffset) fail("internal: instance table position");
  for (const e of plan.order) {
    const info = e.old !== undefined ? z.infos[e.old] : e.info;
    out.u32(info.hash); out.u32(info.crc);
  }
  out.pad(R + userdataOffset);
  if (out.len !== R + userdataOffset) fail("internal: userdata table position");
  for (const u of udRows) { out.u32(u.instance); out.u32(u.hash); out.u64(u.off); }
  out.put(udOld.content);
  for (const s of udExtra) out.put(s);
  out.pad(R + dataOffset);
  for (const e of plan.order) {
    const fields = e.old !== undefined ? z.data[e.old] : e.fields;
    if (fields) putFields(out, fields, resolve);
  }
  out.put(m.tail);
  return { buf: out.done(), newIndex };
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

function cloneFields(fields) {
  return fields.map((f) => (f.elems
    ? { desc: f.desc, elems: f.elems.map((e) => ({ ...e })) }
    : { desc: f.desc, value: { ...f.value } }));
}

function encodeScalar(desc, v) {
  const t = desc.type;
  if (t === "String" || t === "Resource") {
    if (typeof v !== "string") fail(`${desc.name}: String needs text`);
    const s = v === "" ? Buffer.alloc(0) : utf16z(v);
    const b = Buffer.alloc(4); b.writeUInt32LE(s.length / 2);
    return Buffer.concat([b, s]);
  }
  const w = FIXED_WIDTH.get(t);
  if (w === undefined) fail(`${desc.name}: cannot set type ${t}`);
  const b = Buffer.alloc(w);
  switch (t) {
    case "Bool": case "U8": b.writeUInt8(Number(v)); break;
    case "S8": b.writeInt8(v); break;
    case "U16": b.writeUInt16LE(v); break;
    case "S16": b.writeInt16LE(v); break;
    case "U32": b.writeUInt32LE(v); break;
    case "S32": b.writeInt32LE(v); break;
    case "F32": b.writeFloatLE(v); break;
    case "F64": b.writeDoubleLE(v); break;
    case "U64": b.writeBigUInt64LE(BigInt(v)); break;
    case "S64": b.writeBigInt64LE(BigInt(v)); break;
    default: fail(`${desc.name}: cannot set type ${t}`);
  }
  return b;
}

function findField(fields, name) {
  const hits = fields.filter((f) => f.desc.name === name);
  if (hits.length !== 1) fail(`field ${name}: ${hits.length} matches`);
  return hits[0];
}

function refValue(v, label) {
  if (!v || typeof v !== "object" || !("ref" in v)) fail(`${label}: needs {"ref": <old index>|"<insert name>"}`);
  return { ref: v.ref };
}

function setField(fields, name, v) {
  const f = findField(fields, name);
  if (f.elems) fail(`field ${name} is an array; use arrayAppend`);
  const isRef = f.desc.type === "Object" || f.desc.type === "UserData";
  f.value = isRef ? refValue(v, name) : { raw: encodeScalar(f.desc, v) };
}

export function buildPlan(m, ops) {
  const z = m.rsz;
  const n = z.infos.length;
  const udOwned = new Set(z.ud.map((u) => u.instance));
  const before = new Map(); // old index | "end" -> [entry]
  const udBefore = new Map();
  const named = new Map();
  const data = z.data.slice();
  for (const op of ops.insert || []) {
    if (typeof op.name !== "string" || named.has(op.name)) fail("insert needs a unique string name");
    const src = op.clone;
    if (!Number.isInteger(src) || src < 1 || src >= n) fail(`${op.name}: bad clone ${src}`);
    const isUd = udOwned.has(src);
    if (isUd !== Boolean(op.userdata)) fail(`${op.name}: clone ${src} is ${isUd ? "" : "not "}userdata-owned`);
    const entry = { name: op.name, info: { ...z.infos[src] }, fields: isUd ? null : cloneFields(z.data[src]) };
    for (const [k, v] of Object.entries(op.set || {})) {
      if (!entry.fields) fail(`${op.name}: userdata instance has no inline fields`);
      setField(entry.fields, k, v);
    }
    const at = op.before;
    if (at !== "end" && (!Number.isInteger(at) || at < 1 || at >= n)) fail(`${op.name}: bad before ${at}`);
    if (!before.has(at)) before.set(at, []);
    before.get(at).push(entry);
    named.set(op.name, entry);
    if (op.userdata) {
      const ub = op.userdata.before;
      if (ub !== "end" && (!Number.isInteger(ub) || ub < 0 || ub >= z.ud.length)) fail(`${op.name}: bad userdata.before`);
      if (typeof op.userdata.path !== "string" || !op.userdata.path) fail(`${op.name}: userdata.path`);
      if (!udBefore.has(ub)) udBefore.set(ub, []);
      udBefore.get(ub).push({ name: op.name, hash: z.infos[src].hash, path: op.userdata.path });
    }
  }
  for (const op of ops.arrayAppend || []) {
    let fields;
    if (typeof op.instance === "string") {
      const e = named.get(op.instance);
      if (!e || !e.fields) fail(`arrayAppend: ${op.instance} unknown or not inline`);
      fields = e.fields;
    } else {
      if (!data[op.instance]) fail(`arrayAppend: instance ${op.instance} has no inline data`);
      if (data[op.instance] === z.data[op.instance]) data[op.instance] = cloneFields(z.data[op.instance]);
      fields = data[op.instance];
    }
    const f = findField(fields, op.field);
    if (!f.elems) fail(`arrayAppend: ${op.field} is not an array`);
    const isRef = f.desc.type === "Object" || f.desc.type === "UserData";
    f.elems.push(isRef ? refValue(op.value, op.field) : { raw: encodeScalar(f.desc, op.value) });
  }
  const order = [{ old: 0 }];
  for (let i = 1; i < n; i += 1) {
    for (const e of before.get(i) || []) order.push(e);
    order.push({ old: i });
  }
  for (const e of before.get("end") || []) order.push(e);
  const udRows = [];
  for (let i = 0; i < z.ud.length; i += 1) {
    for (const r of udBefore.get(i) || []) udRows.push(r);
    udRows.push({ old: i });
  }
  for (const r of udBefore.get("end") || []) udRows.push(r);

  // Object table + GameObjectInfo rows: a cloned GameObject only exists for the engine when both are
  // extended together, because via.GameObject carries no component references (v0/v1 String + three
  // Data fields). Roots are APPENDED, so every existing object-table index stays valid.
  const roots = z.roots.slice();
  const added = [];
  for (const op of ops.addRoots || []) {
    const tok = op.instance;
    if (typeof tok === "string") {
      if (!named.has(tok)) fail(`addRoots: unknown insert name ${JSON.stringify(tok)}`);
    } else if (!Number.isInteger(tok) || tok < 1 || tok >= n) fail(`addRoots: bad instance ${tok}`);
    if (added.includes(tok) || z.roots.includes(tok)) fail(`addRoots: ${tok} is already in the object table`);
    added.push(tok);
    roots.push(tok);
  }
  const infoRows = [];
  if (ops.insertInfo && ops.insertInfo.length) {
    if (!m.info) fail("insertInfo: this file's GameObjectInfo table is not modelled (see warnings)");
    const infoBefore = new Map();
    for (const op of ops.insertInfo) {
      const src = op.clone;
      if (!Number.isInteger(src) || src < 0 || src >= m.info.rows.length) fail(`insertInfo: bad clone row ${src}`);
      const srcRow = m.info.rows[src];
      const objectId = roots.indexOf(op.instance);
      if (objectId < 0) fail(`insertInfo: ${op.instance} is not in the object table; add it with addRoots`);
      const componentCount = op.componentCount === undefined ? srcRow.componentCount : op.componentCount;
      if (!Number.isInteger(componentCount) || componentCount < 0 || objectId + componentCount >= roots.length) {
        fail(`insertInfo: componentCount ${componentCount} needs that many object-table entries after object ${objectId}`);
      }
      const guid = Buffer.from(srcRow.guid);
      // A fresh clone must not reuse the source GUID: whether the engine requires uniqueness is
      // unverified, and a duplicate is the worse failure mode [I].
      if ((op.guid || "new") !== "copy") guid.writeUInt32LE((guid.readUInt32LE(12) + 1) >>> 0, 12);
      const row = {
        guid,
        objectId,
        parentId: op.parentId === undefined ? srcRow.parentId : op.parentId,
        componentCount,
        ukn: srcRow.ukn,
        prefabId: op.prefabId === undefined ? srcRow.prefabId : op.prefabId,
      };
      const at = op.before === undefined ? "end" : op.before;
      if (at !== "end" && (!Number.isInteger(at) || at < 0 || at > m.info.rows.length)) fail(`insertInfo: bad before ${at}`);
      if (!infoBefore.has(at)) infoBefore.set(at, []);
      infoBefore.get(at).push({ name: op.instance, row });
    }
    for (let i = 0; i < m.info.rows.length; i += 1) {
      for (const r of infoBefore.get(i) || []) infoRows.push(r);
      infoRows.push({ old: i });
    }
    for (const r of infoBefore.get("end") || []) infoRows.push(r);
  } else if (m.info) {
    for (let i = 0; i < m.info.rows.length; i += 1) infoRows.push({ old: i });
  }

  return { order, udRows, data, roots, infoRows };
}

export function applyOps(m, ops) {
  const plan = buildPlan(m, ops);
  return writeScn({ ...m, rsz: { ...m.rsz, data: plan.data } }, plan);
}

// Read + rebuild without operations: the round-trip identity check.
export function roundtrip(buf, dump) {
  const m = readScn(buf, dump);
  const { buf: out, newIndex } = applyOps(m, {});
  const same = out.equals(buf);
  return { model: m, buf: out, newIndex, identical: same, firstDiff: same ? -1 : firstDiff(out, buf) };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function loadDump(p) { return JSON.parse(fs.readFileSync(p, "utf8")); }

function firstDiff(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1) if (a[i] !== b[i]) return i;
  return -1;
}

function cmdRoundtrip([inp, dumpPath, outp]) {
  if (!outp || outp === inp) fail("usage: roundtrip <in> <dump.json> <out> (out != in)");
  const dump = loadDump(dumpPath);
  const src = fs.readFileSync(inp);
  const m = readScn(src, dump);
  for (const w of m.warnings) console.log(`warning: ${w}`);
  const { buf } = applyOps(m, {});
  fs.writeFileSync(outp, buf);
  const same = buf.equals(src);
  console.log(`roundtrip: in=${src.length} out=${buf.length} identical=${same}${same ? "" : ` firstDiff=${hex(firstDiff(buf, src))}`}`);
  if (!same) process.exitCode = 1;
}

function cmdApply([inp, dumpPath, opsPath, outp]) {
  if (!outp || outp === inp) fail("usage: apply <in> <dump.json> <ops.json> <out> (out != in)");
  const dump = loadDump(dumpPath);
  const src = fs.readFileSync(inp);
  const ops = JSON.parse(fs.readFileSync(opsPath, "utf8"));
  const m = readScn(src, dump);
  const { buf, newIndex } = applyOps(m, ops);
  fs.writeFileSync(outp, buf);
  console.log(`apply: in=${src.length} out=${buf.length}`);

  // Re-read the output with both readers (readScn re-runs every SCN/RSZ consistency check).
  readScn(buf, dump);
  const r = parseRsz(new Uint8Array(buf), dump);
  const nonCrc = r.issues.filter((x) => x.kind !== "crc-mismatch");
  const inCrc = m.parsed.issues.filter((x) => x.kind === "crc-mismatch").length;
  console.log(`check(out): instances=${r.header.instanceCount} userdata=${r.header.userdataCount} objects=${r.header.objectCount} cursor_ok=${r.cursorOk} unsupported=${r.unsupported} issues(non-crc)=${nonCrc.length} crc-mismatch=${r.issues.length - nonCrc.length} (input ${inCrc})`);
  for (const x of nonCrc.slice(0, 20)) console.log(`  issue ${JSON.stringify(x)}`);

  const index = classIndex(dump);
  const mapRef = (x) => (x === null ? null : newIndex.get(x));
  // An OLD parsed record expressed with every reference mapped to its new index.
  const renumbered = (rec, inst) => {
    if (!rec.inlineData) return {};
    const cls = classFor(index, m.rsz.infos[inst].hash, m.rsz.infos[inst].crc);
    const out = {};
    for (const d of cls.fields) {
      const v = rec.fields[d.name];
      out[d.name] = d.type === "Object" || d.type === "UserData" ? (Array.isArray(v) ? v.map(mapRef) : mapRef(v)) : v;
    }
    return out;
  };
  const fieldDiff = (want, got) => Object.keys(want).filter((k) => JSON.stringify(want[k]) !== JSON.stringify(got[k]));
  const appended = new Map();
  for (const op of ops.arrayAppend || []) {
    if (typeof op.instance === "number") appended.set(op.instance, [...(appended.get(op.instance) || []), op]);
  }
  let bad = 0, checked = 0;
  for (let i = 1; i < m.rsz.infos.length; i += 1) {
    const a0 = m.parsed.instances[i], b0 = r.instances[newIndex.get(i)];
    const want = renumbered(a0, i);
    for (const op of appended.get(i) || []) {
      const v = op.value && typeof op.value === "object" ? newIndex.get(op.value.ref) : op.value;
      want[op.field] = [...want[op.field], v];
    }
    const d = a0.className !== b0.className || b0.crc !== a0.crc ? ["<class>"] : fieldDiff(want, b0.fields);
    if (d.length) { if (bad < 10) console.log(`  MISMATCH old ${i} -> new ${newIndex.get(i)} ${a0.className}: ${d.join(",")}`); bad += 1; }
    checked += 1;
  }
  console.log(`old instances equal after renumber (+appends): ${checked - bad}/${checked}`);
  for (const op of appended.values()) for (const x of op) {
    const ni = newIndex.get(x.instance);
    const arr = r.instances[ni].fields[x.field];
    console.log(`arrayAppend old ${x.instance} -> new ${ni}.${x.field}: count=${arr.length} last=${JSON.stringify(arr[arr.length - 1])}`);
  }
  for (const op of ops.insert || []) {
    const ni = newIndex.get(op.name);
    const a0 = m.parsed.instances[op.clone], b0 = r.instances[ni];
    const want = renumbered(a0, op.clone);
    const changed = b0.className === a0.className && b0.crc === a0.crc ? fieldDiff(want, b0.fields) : ["<class>"];
    const expected = Object.keys(op.set || {}).sort().join(",");
    const ok = changed.sort().join(",") === expected;
    const ud = r.userdata.find((u) => u.instanceId === ni);
    const shown = changed.map((k) => `${k}: ${JSON.stringify(want[k])} -> ${JSON.stringify(b0.fields[k])}`).join("; ");
    console.log(`clone ${op.name}: new ${ni} ${b0.className} from old ${op.clone}; changed [${shown}] ${ok ? "OK" : "FAIL"}${ud ? ` ud path=${ud.path}` : ""}`);
    if (!ok) bad += 1;
  }
  if (!r.cursorOk || r.unsupported || nonCrc.length || bad) process.exitCode = 1;
}

function cmdInspect([inp, dumpPath, ...idx]) {
  const dump = loadDump(dumpPath);
  const m = readScn(fs.readFileSync(inp), dump);
  console.log(JSON.stringify({ layout: m.layout, policies: m.policies, t4: m.t4.length, ud: m.rsz.ud.length, instances: m.rsz.infos.length, warnings: m.warnings.length }));
  for (const s of idx) {
    const i = Number(s);
    const rec = m.parsed.instances[i];
    const udi = m.rsz.ud.findIndex((u) => u.instance === i);
    console.log(`${i}\t${rec.className}\t${udi >= 0 ? `ud[${udi}] ${m.parsed.userdata[udi].path}` : "-"}\t${JSON.stringify(rec.fields)}`);
  }
}

export function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  if (cmd === "roundtrip") return cmdRoundtrip(rest);
  if (cmd === "apply") return cmdApply(rest);
  if (cmd === "inspect") return cmdInspect(rest);
  return fail("usage: roundtrip|apply|inspect (see header)");
}

const invokedDirectly = (() => {
  const argument = process.argv[1];
  if (!argument) return false;
  if (import.meta.url === pathToFileURL(argument).href) return true;
  try {
    return fs.realpathSync(argument) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  try {
    main();
  } catch (err) {
    console.error(`error: ${err instanceof ScnError ? err.message : err.stack || err}`);
    process.exit(1);
  }
}
