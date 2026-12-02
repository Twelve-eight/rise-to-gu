// rcol.mjs — RE Engine .rcol (collider/hit-data container) reader + writer for MH Rise.
//
// Format re-derived from MH Rise bytes (RCOL container spec); RE-Engine-Lib
// (kagenocookie, MIT) RcolFile.cs used as a cross-check reference only.
//
// Container layout (all versions observed 4..57 in MHRS 16.0.0 paks):
//   0x00  header 0x70 B (fields below)
//   0x70  group table  numGroups * 0x50   (count NOT in the header; recovered by chain-walk)
//   ..    shape table    numShapes * 0xA0  (numShapes = header +0x08 = sum of group counts)
//   ..    RSZ block (48 B header + tables + data), zero-padded to 16-B alignment
//   ..    T1/request-set table numRequestSets * 0x30   (numRequestSets = header +0x10)
//   ..    mask-guid lists (per group dedup, offsets in group records)
//   ..    ignore tags numIgnoreTags * 0x10        (numIgnoreTags = header +0x18)
//   ..    auto-generate joints (numAutoGenerateJoints = header +0x1C, wstr each)
//   ..    string pool: NUL-terminated UTF-16LE, 4-B aligned entries
//
// Header (0x70 B):
//   +0x00 u32 magic 'RCOL'   +0x04 u32 version
//   +0x08 u32 numShapes      +0x0C u32 uknCountA (carried through unchanged)
//   +0x10 u32 numRequestSets +0x14 u32 maxRequestSetId
//   +0x18 u32 numIgnoreTags  +0x1C u32 numAutoGenerateJoints
//   +0x20 u32 userDataSize (RSZ parse span)  +0x24 u32 status
//   +0x28 u32 ukn1 +0x2C u32 ukn2
//   +0x30 i64 groupsPtrOffset  +0x38 i64 dataOffset (RSZ start)
//   +0x40 i64 requestSetOffset +0x48 i64 ignoreTagOffset
//   +0x50 i64 agjOffset        +0x58 i64 unknPtr0 +0x60 i64 unknPtr1
//
// Group record 0x50: {guid16, i64 nameOff, u32 nameHash, u32 pad0, u32 numShapes,
//   u32 numMaskGuids, i64 shapesOffset(abs), i32 layer, u32 maskBits, i64 maskGuidsOffset,
//   guid16 layerGuid}
// Shape record 0xA0: {guid16, i64 nameOff, u32 nameHash, i32 userDataIndex, i32 layer,
//   i32 attribute, u32 skipIdBits, u32 ignoreTagBits, i64 jointAOff, i64 jointBOff,
//   u32 hashA, u32 hashB, u32 shapeType, u32 pad0} + 5 x vec4 (20 f32) body
// T1 row 0x30: {u32 id, u32 group, u32 copyOffset, u32 pad0, i64 nameOff, u32 nameHash,
//   u32 ownIdx, i64 emptyOff, u32 emptyHash, u32 pad0b}
// IgnoreTag 0x10: {i64 strOff, u32 hash, u32 pad0}
//
// readRcol(buf)  -> model
// writeRcol(model) -> Buffer      (byte-identical round-trip for unmodified models)
// cloneRecord(model, srcIndex, patch) -> model (appends RSZ instance pair + T1 row)
import fs from "node:fs";

export const RCOL_MAGIC = 0x4c4f4352; // 'RCOL'
export const RSZ_MAGIC = 0x005a5352;  // 'RSZ\0'

const u32 = (b, o) => b.readUInt32LE(o);
const i32 = (b, o) => b.readInt32LE(o);
const u64 = (b, o) => b.readBigUInt64LE(o);
const f32 = (b, o) => b.readFloatLE(o);

function alignUp(v, a) { return a <= 1 ? v : (v + (a - 1)) & ~(a - 1); }

function readStr(buf, off) {
  if (!(off > 0 && off + 1 < buf.length)) return null;
  let s = "";
  for (let i = off; i + 1 < buf.length; i += 2) {
    const c = buf.readUInt16LE(i);
    if (c === 0) return s;
    s += String.fromCharCode(c);
    if (s.length > 4096) return null;
  }
  return null;
}

function murmur3(str, seed = 0) {
  // murmur3_32 over the UTF-8 bytes (RE Engine name-hash convention, cross-checked against
  // in-file hashes for group/shape/T1/tag names).
  const data = Buffer.from(str, "utf8");
  const c1 = 0xcc9e2d51, c2 = 0x1b873593;
  let h = seed >>> 0;
  const nblocks = data.length >>> 2;
  const g = (i) => data.readUInt32LE(i * 4);
  for (let i = 0; i < nblocks; i++) {
    let k = g(i);
    k = Math.imul(k, c1) >>> 0; k = ((k << 15) | (k >>> 17)) >>> 0; k = Math.imul(k, c2) >>> 0;
    h ^= k; h = ((h << 13) | (h >>> 19)) >>> 0; h = (Math.imul(h, 5) + 0xe6546b64) >>> 0;
  }
  const tail = data.subarray(nblocks * 4);
  let k1 = 0;
  if (tail.length >= 3) k1 ^= tail[2] << 16;
  if (tail.length >= 2) k1 ^= tail[1] << 8;
  if (tail.length >= 1) { k1 ^= tail[0]; k1 = Math.imul(k1, c1) >>> 0; k1 = ((k1 << 15) | (k1 >>> 17)) >>> 0; k1 = Math.imul(k1, c2) >>> 0; h ^= k1; }
  h ^= data.length; h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0; h ^= h >>> 16;
  return h >>> 0;
}

// ---------------------------------------------------------------------------
// read
// ---------------------------------------------------------------------------
export function readRcol(buf) {
  if (!buf || buf.length < 0x70) {
    throw new Error(`not an RCOL file (truncated buffer: ${buf ? buf.length : 0}B < 0x70)`);
  }
  if (u32(buf, 0) !== RCOL_MAGIC) {
    throw new Error(`not an RCOL file (magic 0x${u32(buf, 0).toString(16)})`);
  }
  const version = u32(buf, 4); // Note: in MHR .rcol.20, +0x04 is numGroups (not an RCOL format version).
  const header = {
    magic: u32(buf, 0),
    version: u32(buf, 4),
    numShapes: u32(buf, 8),
    uknCountA: u32(buf, 0xc),
    numRequestSets: u32(buf, 0x10),
    maxRequestSetId: u32(buf, 0x14),
    numIgnoreTags: u32(buf, 0x18),
    numAutoGenerateJoints: u32(buf, 0x1c),
    userDataSize: u32(buf, 0x20),
    status: u32(buf, 0x24),
    ukn1: u32(buf, 0x28),
    ukn2: u32(buf, 0x2c),
    groupsPtrOffset: Number(u64(buf, 0x30)),
    dataOffset: Number(u64(buf, 0x38)),
    requestSetOffset: Number(u64(buf, 0x40)),
    ignoreTagOffset: Number(u64(buf, 0x48)),
    agjOffset: Number(u64(buf, 0x50)),
    unknPtr0: u64(buf, 0x58),
    unknPtr1: u64(buf, 0x60),
  };

  // --- group table: chain-walk from groupsPtrOffset (0x70) -------------------
  const groups = [];
  if (header.numShapes > 0) {
    let off = header.groupsPtrOffset;
    let shapesSeen = 0;
    for (;;) {
      if (off + 0x50 > buf.length) break;
      const nameOff = Number(u64(buf, off + 0x10));
      const name = readStr(buf, nameOff);
      if (name === null) break;
      const numShapes = u32(buf, off + 0x20);
      const numMaskGuids = u32(buf, off + 0x24);
      const shapesOffset = Number(u64(buf, off + 0x28));
      const maskGuidsOffset = Number(u64(buf, off + 0x38));
      if (numShapes > header.numShapes || shapesSeen + numShapes > header.numShapes) break;
      groups.push({
        guid: buf.toString("hex", off, off + 16),
        nameOff, name,
        nameHash: u32(buf, off + 0x18),
        pad0: u32(buf, off + 0x1c),
        numShapes, numMaskGuids,
        shapesOffset, layer: i32(buf, off + 0x30), maskBits: u32(buf, off + 0x34),
        maskGuidsOffset,
        layerGuid: buf.toString("hex", off + 0x40, off + 0x50),
      });
      shapesSeen += numShapes;
      if (shapesSeen >= header.numShapes) break;
      off += 0x50;
    }
    if (shapesSeen !== header.numShapes) {
      throw new Error(`group table chain-walk got ${shapesSeen}/${header.numShapes} shapes (corrupt or unsupported layout)`);
    }
  }

  // --- shape table -----------------------------------------------------------
  const shapes = [];
  const shapesStart = groups.length ? groups[0].shapesOffset : header.groupsPtrOffset;
  const groupsEnd = header.groupsPtrOffset + groups.length * 0x50;
  // gap between the group table and the first shape record (extra 0x50 records observed in
  // em002/ems044/player colliders); preserved verbatim by the writer.
  const groupShapeGap = shapesStart > groupsEnd
    ? Buffer.from(buf.subarray(groupsEnd, shapesStart))
    : null;
  const shapesEnd = shapesStart + header.numShapes * 0xa0;
  const tailGap = header.dataOffset > shapesEnd
    ? Buffer.from(buf.subarray(shapesEnd, header.dataOffset))
    : null;
  for (let i = 0; i < header.numShapes; i++) {
    const off = shapesStart + i * 0xa0;
    shapes.push({
      guid: buf.toString("hex", off, off + 16),
      nameOff: Number(u64(buf, off + 0x10)),
      name: readStr(buf, Number(u64(buf, off + 0x10))),
      nameHash: u32(buf, off + 0x18),
      userDataIndex: i32(buf, off + 0x1c),
      layer: i32(buf, off + 0x20),
      attribute: i32(buf, off + 0x24),
      skipIdBits: u32(buf, off + 0x28),
      ignoreTagBits: u32(buf, off + 0x2c),
      jointAOff: Number(u64(buf, off + 0x30)),
      jointA: readStr(buf, Number(u64(buf, off + 0x30))),
      jointBOff: Number(u64(buf, off + 0x38)),
      jointB: readStr(buf, Number(u64(buf, off + 0x38))),
      hashA: u32(buf, off + 0x40),
      hashB: u32(buf, off + 0x44),
      shapeType: u32(buf, off + 0x48),
      pad0: u32(buf, off + 0x4c),
      body: Array.from({ length: 20 }, (_, k) => f32(buf, off + 0x50 + 4 * k)),
    });
  }

  // --- RSZ block --------------------------------------------------------------
  const rszStart = header.dataOffset;
  if (rszStart < 0 || rszStart + header.userDataSize > buf.length) {
    throw new Error(`RCOL RSZ block out of bounds: [${rszStart}, ${rszStart + header.userDataSize}) > ${buf.length}`);
  }
  const rszBytes = Buffer.from(buf.subarray(rszStart, rszStart + header.userDataSize));

  // --- T1 / request sets -------------------------------------------------------
  const t1 = [];
  for (let i = 0; i < header.numRequestSets; i++) {
    const off = header.requestSetOffset + i * 0x30;
    t1.push({
      id: u32(buf, off),
      group: u32(buf, off + 4),
      copyOffset: u32(buf, off + 8),
      pad0: u32(buf, off + 0xc),
      nameOff: Number(u64(buf, off + 0x10)),
      name: readStr(buf, Number(u64(buf, off + 0x10))),
      nameHash: u32(buf, off + 0x18),
      ownIdx: u32(buf, off + 0x1c),
      emptyOff: Number(u64(buf, off + 0x20)),
      emptyHash: u32(buf, off + 0x28),
      pad0b: u32(buf, off + 0x2c),
    });
  }

  // --- mask guid region ---------------------------------------------------------
  // Region between T1 end and the next section (ignore tags when present, else agj/strings).
  // All GUID lists referenced from group records live here; the writer reproduces them
  // byte-for-byte by copying the whole region.
  const t1End = header.requestSetOffset + header.numRequestSets * 0x30;
  const nextOff = header.numIgnoreTags > 0 ? header.ignoreTagOffset
    : header.numAutoGenerateJoints > 0 ? header.agjOffset
      : stringPoolStart(buf, header);
  const maskGuidBytes = Buffer.from(buf.subarray(t1End, Math.max(t1End, nextOff)));

  // --- ignore tags ----------------------------------------------------------------
  const ignoreTags = [];
  for (let i = 0; i < header.numIgnoreTags; i++) {
    const off = header.ignoreTagOffset + i * 0x10;
    ignoreTags.push({
      strOff: Number(u64(buf, off)),
      tag: readStr(buf, Number(u64(buf, off))),
      hash: u32(buf, off + 8),
      pad0: u32(buf, off + 0xc),
    });
  }

  // --- auto-generate joints (0x40 B per entry in MHR .rcol.20: u64 strOff + 56B hash/parent/TRS) ---
  const agj = [];
  if (header.numAutoGenerateJoints > 0 && (header.agjOffset < 0 || header.agjOffset + header.numAutoGenerateJoints * 0x40 > buf.length)) {
    throw new Error(`RCOL agj table out of bounds: [${header.agjOffset}, ${header.agjOffset + header.numAutoGenerateJoints * 0x40}) > ${buf.length}`);
  }
  for (let i = 0; i < header.numAutoGenerateJoints; i++) {
    const off = header.agjOffset + i * 0x40;
    agj.push({
      strOff: Number(u64(buf, off)),
      name: readStr(buf, Number(u64(buf, off))),
      rest: Buffer.from(buf.subarray(off + 8, off + 0x40)),
    });
  }

  // --- string pool ------------------------------------------------------------------------
  const stringStart = header.numAutoGenerateJoints > 0
    ? header.agjOffset + header.numAutoGenerateJoints * 0x40
    : header.agjOffset;
  const strings = Buffer.from(buf.subarray(stringStart));

  return {
    header, groups, shapes, rszBytes, t1, maskGuidBytes, ignoreTags, agj, strings,
    groupShapeGap, tailGap,
    _stringStart: stringStart,
    _oldShapesStart: groups.length ? groups[0].shapesOffset : header.groupsPtrOffset,
    _oldMaskStart: header.requestSetOffset + header.numRequestSets * 0x30,
    _oldStrBase: stringStart,
    _meta: { sourceLength: buf.length },
  };
}

function stringPoolStart(buf, header) {
  // strings start at agjOffset + numAutoGenerateJoints*0x40 when agj > 0, else at agjOffset;
  // but when there are no ignore tags and no agj, the mask region runs to the string start
  // which equals agjOffset... agjOffset always points at the agj/string section.
  return header.numAutoGenerateJoints > 0
    ? header.agjOffset + header.numAutoGenerateJoints * 0x40
    : header.agjOffset;
}

// ---------------------------------------------------------------------------
// write
// ---------------------------------------------------------------------------
export function writeRcol(model) {
  const { header, groups, shapes, rszBytes, t1, maskGuidBytes, ignoreTags, agj } = model;

  // string pool: original bytes verbatim; new strings appended, 4-B aligned entries.
  const origPool = Buffer.from(model.strings);
  const poolChunks = [origPool];
  let poolLen = origPool.length;
  const appended = new Map(); // string -> abs offset
  const findStringOffset = (pool, want) => {
    const full = Buffer.concat([want, Buffer.alloc(2)]);
    outer:
    for (let o = 0; o + full.length <= pool.length; o += 2) {
      for (let k = 0; k < full.length; k++) {
        if (pool[o + k] !== full[k]) continue outer;
      }
      const padded = alignUp(want.length + 2, 4);
      for (let k = want.length + 2; k < padded; k++) {
        if (o + k <= pool.length && pool[o + k] !== 0) continue outer;
      }
      return o;
    }
    return null;
  };
  // strBase computed below; pointer resolution deferred until layout is known.
  const pending = []; // {buf, off, str} to patch with absolute offsets
  const putStrPtr = (buf, off, recorded, str) => {
    pending.push({ buf, off, str: str ?? '', recorded });
  };

  // layout; shapes sit at groups[0].shapesOffset (there can be a gap after the group table)
  const groupsOff = 0x70;
  const shapesOff = groups.length ? model.groups[0].shapesOffset : groupsOff + groups.length * 0x50;
  const shapesEnd = shapesOff + shapes.length * 0xa0;
  const rszOff = model.tailGap ? shapesEnd + model.tailGap.length : shapesEnd;
  const rszPadded = alignUp(rszBytes.length, 16) - rszBytes.length;
  const t1Off = rszOff + rszBytes.length + rszPadded;
  const maskOff = t1Off + t1.length * 0x30;
  const tagsOff = maskOff + maskGuidBytes.length;
  const agjOff = tagsOff + ignoreTags.length * 0x10;
  const strBase = agjOff + agj.length * 0x40;

  // group records (shapesOffset/maskGuidsOffset rebased to the new section positions)
  const groupBufs = groups.map((g) => {
    const b = Buffer.alloc(0x50);
    Buffer.from(g.guid, 'hex').copy(b, 0);
    putStrPtr(b, 0x10, g.nameOff, g.name);
    b.writeUInt32LE(g.nameHash, 0x18);
    b.writeUInt32LE(g.pad0 ?? 0, 0x1c);
    b.writeUInt32LE(g.numShapes, 0x20);
    b.writeUInt32LE(g.numMaskGuids, 0x24);
    b.writeBigInt64LE(BigInt(shapesOff + (g.shapesOffset - model._oldShapesStart)), 0x28);
    b.writeInt32LE(g.layer, 0x30);
    b.writeUInt32LE(g.maskBits, 0x34);
    b.writeBigInt64LE(BigInt(maskOff + (g.maskGuidsOffset - model._oldMaskStart)), 0x38);
    Buffer.from(g.layerGuid, 'hex').copy(b, 0x40);
    return b;
  });
  // shapes
  const shapeBufs = shapes.map((s) => {
    const b = Buffer.alloc(0xa0);
    Buffer.from(s.guid, 'hex').copy(b, 0);
    putStrPtr(b, 0x10, s.nameOff, s.name);
    b.writeUInt32LE(s.nameHash, 0x18);
    b.writeInt32LE(s.userDataIndex, 0x1c);
    b.writeInt32LE(s.layer, 0x20);
    b.writeInt32LE(s.attribute, 0x24);
    b.writeUInt32LE(s.skipIdBits, 0x28);
    b.writeUInt32LE(s.ignoreTagBits, 0x2c);
    putStrPtr(b, 0x30, s.jointAOff, s.jointA);
    putStrPtr(b, 0x38, s.jointBOff, s.jointB);
    b.writeUInt32LE(s.hashA, 0x40);
    b.writeUInt32LE(s.hashB, 0x44);
    b.writeUInt32LE(s.shapeType, 0x48);
    b.writeUInt32LE(s.pad0 ?? 0, 0x4c);
    s.body.forEach((f, k) => b.writeFloatLE(f, 0x50 + 4 * k));
    return b;
  });
  // T1
  const t1Bufs = t1.map((r) => {
    const b = Buffer.alloc(0x30);
    b.writeUInt32LE(r.id, 0);
    b.writeUInt32LE(r.group, 4);
    b.writeUInt32LE(r.copyOffset, 8);
    b.writeUInt32LE(r.pad0 ?? 0, 0xc);
    putStrPtr(b, 0x10, r.nameOff, r.name);
    b.writeUInt32LE(r.nameHash, 0x18);
    b.writeUInt32LE(r.ownIdx, 0x1c);
    putStrPtr(b, 0x20, r.emptyOff, '');
    b.writeUInt32LE(r.emptyHash, 0x28);
    b.writeUInt32LE(r.pad0b ?? 0, 0x2c);
    return b;
  });
  // ignore tags
  const tagBufs = ignoreTags.map((t) => {
    const b = Buffer.alloc(0x10);
    putStrPtr(b, 0, t.strOff, t.tag);
    b.writeUInt32LE(t.hash, 8);
    b.writeUInt32LE(t.pad0 ?? 0, 0xc);
    return b;
  });
  // auto-generate joints (0x40 B per entry in MHR .rcol.20)
  const agjBufs = agj.map((j) => {
    const b = Buffer.alloc(0x40);
    putStrPtr(b, 0, j.strOff, j.name);
    if (j.rest && j.rest.length === 0x38) j.rest.copy(b, 8);
    return b;
  });

  // resolve pending pointers: search the original pool; append if absent
  const addStringAppended = (s) => {
    if (appended.has(s)) return appended.get(s);
    const found = findStringOffset(origPool, Buffer.from(s, 'utf16le'));
    if (found !== null) return strBase + found;
    const want = Buffer.from(s, 'utf16le');
    const enc = Buffer.alloc(alignUp(want.length + 2, 4));
    want.copy(enc, 0);
    const off = poolLen;
    poolChunks.push(enc);
    poolLen += enc.length;
    const abs = strBase + off;
    appended.set(s, abs);
    return abs;
  };
  const strDelta = strBase - model._oldStrBase;
  for (const p of pending) {
    if (p.recorded === 0) {
      p.buf.writeBigInt64LE(0n, p.off);
    } else if (p.recorded !== undefined && p.recorded !== null && p.recorded > 0) {
      p.buf.writeBigInt64LE(BigInt(p.recorded + strDelta), p.off);
    } else {
      p.buf.writeBigInt64LE(BigInt(addStringAppended(p.str)), p.off);
    }
  }

  const pool = Buffer.concat(poolChunks);
  const totalLen = strBase + pool.length;

  const hbuf = Buffer.alloc(0x70);
  hbuf.writeUInt32LE(RCOL_MAGIC, 0);
  hbuf.writeUInt32LE(header.version, 4);
  hbuf.writeUInt32LE(shapes.length, 8);
  hbuf.writeUInt32LE(header.uknCountA, 0xc);
  hbuf.writeUInt32LE(t1.length, 0x10);
  hbuf.writeUInt32LE(t1.length ? Math.max(...t1.map((r) => r.id)) : header.maxRequestSetId, 0x14);
  hbuf.writeUInt32LE(ignoreTags.length, 0x18);
  hbuf.writeUInt32LE(agj.length, 0x1c);
  hbuf.writeUInt32LE(rszBytes.length, 0x20);
  hbuf.writeUInt32LE(header.status, 0x24);
  hbuf.writeUInt32LE(header.ukn1, 0x28);
  hbuf.writeUInt32LE(header.ukn2, 0x2c);
  hbuf.writeBigInt64LE(BigInt(groupsOff), 0x30);
  hbuf.writeBigInt64LE(BigInt(rszOff), 0x38);
  hbuf.writeBigInt64LE(BigInt(t1Off), 0x40);
  hbuf.writeBigInt64LE(BigInt(tagsOff), 0x48);
  hbuf.writeBigInt64LE(BigInt(agjOff), 0x50);
  // unknPtr0/1 point at agjOffset in the samples; keep when no structural change
  hbuf.writeBigInt64LE(header.unknPtr0, 0x58);
  hbuf.writeBigInt64LE(header.unknPtr1, 0x60);

  const body = Buffer.concat([
    hbuf,
    ...groupBufs,
    model.groupShapeGap ?? Buffer.alloc(0),
    ...shapeBufs,
    model.tailGap ?? Buffer.alloc(0),
    rszBytes,
    Buffer.alloc(rszPadded),
    ...t1Bufs,
    maskGuidBytes,
    ...tagBufs,
    ...agjBufs,
    pool,
  ]);
  if (body.length !== totalLen) throw new Error(`writer length mismatch ${body.length} != ${totalLen}`);
  return body;
}

// ---------------------------------------------------------------------------
// Embedded RSZ block surgery (v16) + record cloning
// ---------------------------------------------------------------------------
// The RSZ block here has NO userdata table (userdataCount=0 in every rcol observed) and the
// instance stream layout is: 48 B header, i32[objectCount] roots, 8 B {typeHash,typeCRC} per
// instance, data stream. Field bytes follow the rszmhrise.json dump layout (same rules as
// MHRS/tools/rsz.mjs: align to the field's own alignment on the ABSOLUTE stream position,
// strings inline as u32 count (incl NUL) + count*2 B UTF-16LE, arrays as u32 count + elements).

export class RszWalker {
  constructor(rszBytes, dump) {
    this.buf = rszBytes;
    if (rszBytes.length < 48 || rszBytes.readUInt32LE(0) !== RSZ_MAGIC) {
      throw new Error("RSZ block magic mismatch");
    }
    const h = this.header = {
      version: rszBytes.readUInt32LE(4),
      objectCount: rszBytes.readInt32LE(8),
      instanceCount: rszBytes.readInt32LE(12),
      userdataCount: Number(rszBytes.readBigUInt64LE(16)),
      instanceOffset: Number(rszBytes.readBigUInt64LE(24)),
      dataOffset: Number(rszBytes.readBigUInt64LE(32)),
      userdataOffset: Number(rszBytes.readBigUInt64LE(40)),
    };
    this.roots = [];
    for (let i = 0; i < h.objectCount; i++) this.roots.push(rszBytes.readInt32LE(48 + 4 * i));
    this.infos = [];
    for (let i = 0; i < h.instanceCount; i++) {
      const o = h.instanceOffset + i * 8;
      this.infos.push({ typeHash: rszBytes.readUInt32LE(o), typeCRC: rszBytes.readUInt32LE(o + 4) });
    }
    this.dump = dump;
    this.byHash = new Map();
    for (const k of Object.keys(dump)) {
      const c = dump[k];
      if (c && c.name) this.byHash.set(c.crc ?? k, c);
    }
    this.classByHash = new Map();
    for (const k of Object.keys(dump)) {
      const c = dump[k];
      if (c && c.name) this.classByHash.set(c.name, c);
    }
  }

  classFor(typeHash) {
    // rsz.mjs convention: dump keys are HEX strings of the type hash (dumpIndex parseInt(key,16))
    const byHex = this.dump[typeHash.toString(16)];
    if (byHex) return byHex;
    if (this._hexIndex === undefined) {
      this._hexIndex = new Map();
      for (const [k, v] of Object.entries(this.dump)) {
        const n = Number.parseInt(k, 16);
        if (Number.isInteger(n)) this._hexIndex.set(n >>> 0, v);
      }
    }
    return this._hexIndex.get(typeHash >>> 0) ?? null;
  }

  // Walk every instance's data span in stream order. Returns Map instanceIndex -> {start,end}
  // (positions relative to the RSZ block start). Wrapper/UserData instances (no dump fields)
  // occupy zero bytes and share the next instance's start.
  walkSpans() {
    const spans = new Map();
    let cursor = this.header.dataOffset;
    for (let i = 0; i < this.header.instanceCount; i++) {
      const info = this.infos[i];
      const cls = i === 0 ? null : this.classFor(info.typeHash);
      spans.set(i, { start: cursor, end: cursor });
      if (i === 0 || !cls) continue; // NULL slot: no bytes
      if (!cls.fields || cls.fields.length === 0) continue; // 0-field class: no bytes
      for (const field of cls.fields) {
        if (field.array) {
          cursor = alignUp(cursor, 4);
          const count = this.buf.readUInt32LE(cursor);
          cursor += 4;
          for (let k = 0; k < count; k++) {
            cursor = alignUp(cursor, field.align);
            cursor += this.widthOf(field, cursor);
          }
        } else {
          cursor = alignUp(cursor, field.align);
          if (field.type === "String") {
            const count = this.buf.readUInt32LE(cursor);
            cursor += 4 + count * 2;
          } else {
            cursor += this.widthOf(field, cursor);
          }
        }
      }
      spans.get(i).end = cursor;
    }
    this._spans = spans;
    return spans;
  }

  widthOf(field, pos) {
    // component types: fixed on-disk width, SIMD padding included (rsz.mjs COMPONENT_KIND)
    const comp = { Vec2: 16, Vec3: 16, Vec4: 16, Quaternion: 16, Float2: 8, Float3: 12, Float4: 16, Int2: 8, Int3: 12, Int4: 16, Uint2: 8, Color: 4, Mat4: 64 }[field.type];
    if (comp !== undefined) return comp;
    switch (field.type) {
      case "Bool": case "U8": case "S8": return 1;
      case "U16": case "S16": return 2;
      case "U32": case "S32": case "F32": return 4;
      case "U64": case "S64": case "F64": return 8;
      case "Data": return field.size ?? 4;
      case "Guid": case "GameObjectRef": case "Uri": return 16;
      case "Object": case "UserData": case "RuntimeType": return 4;
      default: throw new Error(`unsupported field type ${field.type} (${field.name})`);
    }
  }

  // Instances of a given class name (e.g. snow.hit.userdata.EmHitAttackRSData)
  instancesOf(className) {
    const cls = this.classByHash.get(className);
    if (!cls) throw new Error(`class ${className} not in dump`);
    // info rows carry the TYPE HASH = parseInt(dumpKey, 16) (rsz.mjs dumpIndex convention);
    // cls.crc is a different value (the per-field CRC seed), not the type hash.
    let typeHash = null;
    for (const [k, v] of Object.entries(this.dump)) {
      if (v === cls) { typeHash = Number.parseInt(k, 16); break; }
    }
    if (typeHash === null) throw new Error(`no dump key for ${className}`);
    const out = [];
    for (let i = 0; i < this.header.instanceCount; i++) {
      if (this.infos[i].typeHash === (typeHash >>> 0)) out.push(i);
    }
    return out;
  }
}

// Decode a record instance's fields (scalars + v0 string + v1 data) using its dump layout.
export function readRecordFields(walker, instIndex) {
  const cls = walker.classFor(walker.infos[instIndex].typeHash);
  if (!cls) throw new Error(`no dump class for instance ${instIndex}`);
  if (!walker._spans) walker.walkSpans();
  const { start } = walker._spans.get(instIndex);
  const buf = walker.buf;
  let p = start;
  const fields = {};
  for (const field of cls.fields) {
    if (field.array) {
      p = alignUp(p, 4);
      const count = buf.readUInt32LE(p);
      p += 4;
      const vals = [];
      for (let k = 0; k < count; k++) {
        p = alignUp(p, field.align);
        vals.push(readScalar(buf, p, field));
        p += walker.widthOf(field, p);
      }
      fields[field.name] = vals;
    } else {
      p = alignUp(p, field.align);
      if (field.type === "String") {
        const count = buf.readUInt32LE(p);
        fields[field.name] = buf.toString("utf16le", p + 4, p + 4 + Math.max(0, count - 1) * 2);
        p += 4 + count * 2;
      } else if (field.type === "Data") {
        fields[field.name] = buf.toString("hex", p, p + 4);
        p += walker.widthOf(field, p);
      } else {
        fields[field.name] = readScalar(buf, p, field);
        p += walker.widthOf(field, p);
      }
    }
  }
  return fields;
}

function readScalar(buf, pos, field) {
  switch (field.type) {
    case "Bool": return buf.readUInt8(pos);
    case "U8": return buf.readUInt8(pos);
    case "S8": return buf.readInt8(pos);
    case "U16": return buf.readUInt16LE(pos);
    case "S16": return buf.readInt16LE(pos);
    case "U32": return buf.readUInt32LE(pos);
    case "S32": return buf.readInt32LE(pos);
    case "F32": return buf.readFloatLE(pos);
    case "U64": return buf.readBigUInt64LE(pos);
    case "S64": return buf.readBigInt64LE(pos);
    case "F64": return buf.readDoubleLE(pos);
    default: throw new Error(`unsupported scalar ${field.type}`);
  }
}

// ---------------------------------------------------------------------------
// cloneRecord — append a copy of record instance srcIndex as a new RSZ instance pair
// (UserData wrapper + record), plus a T1 row, plus the new name string.
//
// model: readRcol() output (mutated in place and returned).
// opts: {
//   recordClass: "snow.hit.userdata.EmHitAttackRSData" | "...EmShellHitAttackRSData",
//   srcRecordInstance: RSZ instance index of the record to copy,
//   newName: record name (v0) — also used for the T1 row,
//   fields: { fieldName: value, ... } — scalar overrides,
//   t1: { id, group, copyOffset } — the new T1 row content,
//   dump: rszmhrise.json parsed object (for class layouts),
// }
// Returns { newRecordInstance, newT1Index }.
export function cloneRecord(model, opts) {
  const { dump } = opts;
  const walker = new RszWalker(model.rszBytes, dump);
  const spans = walker.walkSpans();
  const srcIndex = opts.srcRecordInstance;
  const srcSpan = spans.get(srcIndex);
  const srcCls = walker.classFor(walker.infos[srcIndex].typeHash);
  if (!srcCls) throw new Error(`no dump class for source record instance ${srcIndex}`);

  // rebuild the source instance bytes with v0 (inline string) replaced by newName and
  // scalar overrides applied. The v0 length can differ, so everything after v0 shifts;
  // re-emit the whole instance from its field list.
  const srcFields = readRecordFields(walker, srcIndex);
  const overrides = opts.fields ?? {};
  const newFields = { ...srcFields, ...overrides, v0: opts.newName };
  const wrapperIndex = srcIndex - 1; // source's UserData wrapper (v1 = wrapper index)
  const srcV1 = srcFields.v1;
  // The new wrapper instance will be appended after ALL existing instances:
  const newWrapperIndex = walker.header.instanceCount;
  const newRecordIndex = walker.header.instanceCount + 1;

  // emit new instance data (clean writer mirroring walkSpans alignment)
  const newData = (() => {
    const parts = [];
    let p = 0;
    const emit = (b) => { parts.push(b); p += b.length; };
    const padTo = (a) => { const want = a > 1 ? (p + (a - 1)) & ~(a - 1) : p; if (want > p) { parts.push(Buffer.alloc(want - p)); p = want; } };
    for (const field of srcCls.fields) {
      const v = newFields[field.name];
      if (field.array) {
        padTo(4);
        const vals = Array.isArray(v) ? v : srcFields[field.name];
        const c = Buffer.alloc(4); c.writeUInt32LE(vals.length, 0); emit(c);
        for (const val of vals) {
          padTo(field.align);
          emit(field.type === 'String' ? encString(val) : field.type === 'Data' ? Buffer.from(String(val ?? '00000000'), 'hex') : encScalar(field, val));
        }
      } else {
        padTo(field.align);
        if (field.type === 'String') { emit(encString(v)); }
        else if (field.type === 'Data') {
          const val = field.name === 'v1' ? newWrapperIndex : (typeof v === 'string' ? Buffer.from(v, 'hex').readUInt32LE(0) : v);
          emit(encScalar({ ...field, type: 'U32' }, val));
        } else {
          emit(encScalar(field, v));
        }
      }
    }
    return Buffer.concat(parts);
  })();

  // append to the RSZ block: wrapper (0 bytes, instance row only) + record (data bytes)
  const h = walker.header;
  const newInfos = walker.infos.concat([
    walker.infos[wrapperIndex] ? { typeHash: walker.infos[wrapperIndex].typeHash, typeCRC: walker.infos[wrapperIndex].typeCRC } : null,
    { typeHash: walker.infos[srcIndex].typeHash, typeCRC: walker.infos[srcIndex].typeCRC },
  ].filter(Boolean));
  const newRoots = walker.roots.concat([newRecordIndex]);
  const instanceCount = newInfos.length;
  const objectCount = newRoots.length;
  const instanceOffset = alignUp(48 + objectCount * 4, 8);
  const dataOffset = alignUp(instanceOffset + instanceCount * 8, 16);
  const newRsz = Buffer.concat([
    (() => { const b = Buffer.alloc(48); b.writeUInt32LE(RSZ_MAGIC, 0); b.writeUInt32LE(h.version, 4); b.writeInt32LE(objectCount, 8); b.writeInt32LE(instanceCount, 12); b.writeBigUInt64LE(BigInt(h.userdataCount), 16); b.writeBigUInt64LE(BigInt(instanceOffset), 24); b.writeBigUInt64LE(BigInt(dataOffset), 32); b.writeBigUInt64LE(BigInt(h.userdataOffset), 40); return b; })(),
    (() => { const b = Buffer.alloc(objectCount * 4); newRoots.forEach((r, i) => b.writeInt32LE(r, i * 4)); return b; })(),
    Buffer.alloc(instanceOffset - 48 - objectCount * 4), // pad between root table and instance table
    (() => { const b = Buffer.alloc(instanceCount * 8); newInfos.forEach((n, i) => { b.writeUInt32LE(n.typeHash, i * 8); b.writeUInt32LE(n.typeCRC, i * 8 + 4); }); return b; })(),
    Buffer.alloc(dataOffset - instanceOffset - instanceCount * 8),
    model.rszBytes.subarray(h.dataOffset),    // align the appended instance to 4 B within the data stream (field alignment is absolute)
    Buffer.alloc((4 - ((model.rszBytes.length - h.dataOffset) % 4)) % 4),
    newData,
  ]);
  model.rszBytes = newRsz;

  // T1 row
  const t1 = model.t1;
  const emptyOff = t1.length ? t1[t1.length - 1].emptyOff : 0;
  const emptyHash = t1.length ? t1[t1.length - 1].emptyHash : 0x81f16f39;
  t1.push({
    id: opts.t1.id,
    group: opts.t1.group,
    copyOffset: opts.t1.copyOffset ?? 0,
    pad0: 0,
    nameOff: null, // resolved by writeRcol (new string)
    name: opts.newName,
    nameHash: murmur3(opts.newName),
    ownIdx: t1.length,
    emptyOff, emptyHash,
    pad0b: 0,
  });
  model.header.numRequestSets = t1.length;
  if (opts.t1.id > model.header.maxRequestSetId) model.header.maxRequestSetId = opts.t1.id;

  return { newRecordInstance: newRecordIndex, newWrapperInstance: newWrapperIndex, newT1Index: t1.length - 1 };
}

function encString(text) {
  const t = String(text ?? '');
  const b = Buffer.alloc(4 + (t.length + 1) * 2);
  b.writeUInt32LE(t.length + 1, 0);
  b.write(t, 4, 'utf16le');
  return b;
}

function encScalar(field, value) {
  const b = Buffer.alloc({ Bool: 1, U8: 1, S8: 1, U16: 2, S16: 2, U32: 4, S32: 4, F32: 4, U64: 8, S64: 8, F64: 8 }[field.type] ?? 4);
  switch (field.type) {
    case "Bool": case "U8": b.writeUInt8(value, 0); break;
    case "S8": b.writeInt8(value, 0); break;
    case "U16": b.writeUInt16LE(value, 0); break;
    case "S16": b.writeInt16LE(value, 0); break;
    case "U32": b.writeUInt32LE(value >>> 0, 0); break;
    case "S32": b.writeInt32LE(value, 0); break;
    case "F32": b.writeFloatLE(value, 0); break;
    case "U64": b.writeBigUInt64LE(BigInt(value), 0); break;
    case "S64": b.writeBigInt64LE(BigInt(value), 0); break;
    case "F64": b.writeDoubleLE(value, 0); break;
    default: throw new Error(`unsupported scalar ${field.type}`);
  }
  return b;
}

// serialize a model's RSZ block (used by cloneRecord callers via writeRcol)
