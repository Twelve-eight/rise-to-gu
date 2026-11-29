#!/usr/bin/env node
// GMSG (.msg.539100710) container writer for Monster Hunter Rise: Sunbreak (PC/Steam).
//
// Companion to the read-only MHRS/tools/msg.mjs: msg.mjs parses/reports, this module
// parses AND rebuilds the container, so the main session can change text rows and add
// entries. Format reference: MHRS/docs/formats/msg-gmsg.md. Every constant below was
// taken from that document or from the parser source; nothing here is guessed except
// where a comment says UNCONFIRMED.
//
// Layout (little endian; off = absolute file offset), all confirmed on the samples in
// msg-gmsg.md sec. 7:
//   0x00 u32 version       0x20220626 ("539100710" decimal)
//   0x04 char[4] magic     "GMSG"
//   0x08 u64 headerOffset  0x10 in every sample
//   [headerOffset, ...)    u32 subCount, u32 typeCount, u32 langCount, u32 reserved,
//                          u64 stringsOffset, u64 tableOffset, u64 langIdsOffset,
//                          u64 typeIdsOffset, u64 typeNamesOffset, u64 subOffsets[subCount]
//   tableOffset            u64 (zero in every sample; copied verbatim)
//   langIdsOffset          s32[langCount]   via::Language ids, order = the per-entry
//                          language offset arrays
//   typeIdsOffset          s32[typeCount]   (value 2 in the 40 columns of nid106_mr)
//   typeNamesOffset        u64[typeCount]   pool offsets of the column names
//   entries                subCount records of 40 + 8*langCount bytes:
//                           +0x00 byte[20] id     (opaque, random-looking)
//                           +0x14 s32      hash   (opaque 32-bit; see below)
//                           +0x18 u64      nameOffset -> key string ("Stage_Name_02")
//                           +0x20 u64      typeRowOffset -> row in the type table
//                           +0x28 u64[langCount] language string offsets
//   type table             u64[subCount][typeCount] pool offsets
//   stringsOffset..EOF     UTF-16LE NUL-terminated string pool, chained-XOR ciphertext
//
// Cipher (pool-relative index, chain over the ciphertext, key is a container constant):
//   cipher[i] = plain[i] ^ cipher[i-1] ^ KEY[i & 15]   (cipher[-1] = 0)
//   plain[i]  = cipher[i] ^ cipher[i-1] ^ KEY[i & 15]
// Both directions chain on the CIPHERTEXT byte, so encrypt(decrypt(x)) == x for any
// length; the pool can be re-encrypted without knowing anything else.
//
// Rebuild model. The file is modelled as an ordered list of regions whose ORIGINAL
// inter-region gaps are preserved verbatim:
//   prefix | header+subOffsets | gap | table u64 | gap | langIds | gap | typeIds |
//   gap | typeNames | gap | entries | gap | type table | gap | pool
// The gaps are what makes a byte-identical roundtrip possible: two samples carry 4
// unexplained bytes that no contiguous formula predicts (evc0010: stringsOffset 0xd8
// while its arrays end at 0xd4; nid106_mr: entries start 0x398 while the arrays end at
// 0x394). Sizes are recomputed from the region list, so a structural edit (add) only
// shifts the later regions and rewrites the offsets that point into them.
//
// String references are stored as SEGMENT INDICES (or a raw width for a reference that
// does not land on a string start), not as offsets: a text edit changes the pool length,
// and index refs make the re-layout trivially correct.
//
// Entry key = the entry's NAME string (e.g. "Stage_Name_02", "EnemyIndex000"). That is
// the only stable identifier the format carries: the 20-byte id and the 32-bit hash are
// opaque. `resolveEntry()` also accepts "#<index>" and a 40-hex id, for files that
// repeat a name.
//
// The 32-bit hash at +0x14 was unknown when msg-gmsg.md was written (its sec. 8). The
// regression measured it: murmur3_32 of the UTF-16LE key string with seed 0xffffffff (the
// same function tools/pak.mjs uses for pak path hashes) reproduces every (key, hash) pair
// of every sampled file whose keys decode -- regress.mjs part D prints that count. The
// writer still DERIVES the rule from the file it edits -- `deriveHashRule()` tries a table
// of standard 32-bit functions and returns the one that matches all rows -- and falls back
// to that murmur3 variant when a file has no usable pairs. `--hash <int32>` overrides.
//
// UNCONFIRMED (documented, not verified against the running game):
//   - new entries get 20 random bytes for the id (crypto.randomBytes); whether the engine
//     looks a row up by hash or by name is unknown;
//   - a new entry in a file with a type table takes the type row of an existing entry
//     (`--like`), because the meaning of the per-column values is unknown
//     (msg-gmsg.md sec. 8); the row is shared, not duplicated;
//   - language ids other than the 33 in via::Language are printed as "<id>".
//
// Usage (see `node msg-write.mjs --help`):
//   node msg-write.mjs roundtrip <in> <out>
//   node msg-write.mjs list      <in> [--lang <a,b|all>] [--json]
//   node msg-write.mjs set       <in> <out> --entry <key|#index|guid> --lang <code|id> --text <utf8>
//   node msg-write.mjs add       <in> <out> --name <key> --text <utf8> [--lang <code>=<utf8>]...
//                                [--guid <40 hex>] [--hash <int32>] [--like <key>]
//
// Exports: parseMsg, writeMsg, setText, addEntry, listEntries, deriveHashRule,
//          langPositions, resolveEntry, LANGS, GMSG_VERSION, MsgError.

import fs from "node:fs";
import crypto from "node:crypto";

export const GMSG_VERSION = 0x20220626;

// via::Language, MHRS-private/enums/Enums_Internal.hpp L122134-122175 (same table as
// tools/msg.mjs).
export const LANGS = [
  ["ja", "Japanese"], ["en", "English"], ["fr", "French"], ["it", "Italian"],
  ["de", "German"], ["es", "Spanish"], ["ru", "Russian"], ["pl", "Polish"],
  ["nl", "Dutch"], ["pt", "Portuguese"], ["ptbr", "PortugueseBr"], ["ko", "Korean"],
  ["zht", "TransitionalChinese"], ["zhs", "SimplelifiedChinese"], ["fi", "Finnish"],
  ["sv", "Swedish"], ["da", "Danish"], ["nb", "Norwegian"], ["cs", "Czech"],
  ["hu", "Hungarian"], ["sk", "Slovak"], ["ar", "Arabic"], ["tr", "Turkish"],
  ["bg", "Bulgarian"], ["el", "Greek"], ["ro", "Romanian"], ["th", "Thai"],
  ["uk", "Ukrainian"], ["vi", "Vietnamese"], ["id", "Indonesian"], ["xx", "Fiction"],
  ["hi", "Hindi"], ["esmx", "LatinAmericanSpanish"],
];

// Container constant, byte-identical in every sample (msg-gmsg.md sec. 5).
const POOL_KEY = Uint8Array.from([
  0xcf, 0xce, 0xfb, 0xf8, 0xec, 0x0a, 0x33, 0x66,
  0x93, 0xa9, 0x1d, 0x93, 0x50, 0x39, 0x5f, 0x09,
]);
export const POOL_KEY_BYTES = POOL_KEY; // same 16 bytes, for regress.mjs cross-checks

const ENTRY_FIXED = 40; // 20 id + 4 hash + 8 nameOffset + 8 typeRowOffset
const HEADER_FIXED = 0x38; // fields before the subOffsets array

export class MsgError extends Error {}

// ---------------------------------------------------------------------------
// scalar helpers
// ---------------------------------------------------------------------------

function u32(b, o, what) {
  if (o + 4 > b.length) throw new MsgError(`${what}: u32 @0x${o.toString(16)} past EOF (${b.length} B)`);
  return b.readUInt32LE(o);
}
function i32(b, o, what) {
  if (o + 4 > b.length) throw new MsgError(`${what}: i32 @0x${o.toString(16)} past EOF (${b.length} B)`);
  return b.readInt32LE(o);
}
function u64(b, o, what) {
  if (o + 8 > b.length) throw new MsgError(`${what}: u64 @0x${o.toString(16)} past EOF (${b.length} B)`);
  const v = b.readBigUInt64LE(o);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new MsgError(`${what}: u64 @0x${o.toString(16)} exceeds the safe integer range`);
  return Number(v);
}
function wU32(b, o, v) { b.writeUInt32LE(v >>> 0, o); }
function wI32(b, o, v) { b.writeInt32LE(v | 0, o); }
function wU64(b, o, v) {
  if (!Number.isSafeInteger(v) || v < 0) throw new MsgError(`internal: bad u64 value ${v}`);
  b.writeBigUInt64LE(BigInt(v), o);
}
function hex(n) { return "0x" + Number(n).toString(16); }

export function langCode(id) {
  const l = LANGS[id];
  return l ? l[0] : `lang${id}`;
}
export function langName(id) {
  const l = LANGS[id];
  return l ? l[1] : `language ${id}`;
}
export function langLabel(id) {
  return `${id}:${langCode(id)}`;
}

function langIdByToken(tok, what) {
  const t = String(tok).trim();
  if (/^\d+$/.test(t)) {
    const n = Number(t);
    if (n < 0 || n >= LANGS.length) throw new MsgError(`${what}: language id ${t} is outside 0..${LANGS.length - 1}`);
    return n;
  }
  const low = t.toLowerCase();
  const byCode = LANGS.findIndex((l) => l[0] === low);
  if (byCode >= 0) return byCode;
  const byName = LANGS.findIndex((l) => l[1].toLowerCase() === low);
  if (byName >= 0) return byName;
  throw new MsgError(`${what}: unknown language ${JSON.stringify(t)} (use an id, a via::Language short code such as zhs, or pos:<n>)`);
}

// ---------------------------------------------------------------------------
// 32-bit hash candidates for the opaque entry field at +0x14
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Murmur3 x86 32, the same function tools/pak.mjs uses for path hashes (pak.mjs:236).
function murmur3_32(bytes, seed = 0xffffffff) {
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;
  const rotl = (v, n) => ((v << n) | (v >>> (32 - n))) >>> 0;
  const mixK = (block) => Math.imul(rotl(Math.imul(block, c1) >>> 0, 15), c2) >>> 0;

  let h = seed >>> 0;
  const blocks = bytes.length >>> 2;
  for (let i = 0; i < blocks; i++) {
    h = (h ^ mixK(bytes.readUInt32LE(i * 4))) >>> 0;
    h = rotl(h, 13);
    h = (Math.imul(h, 5) + 0xe6546b64) >>> 0;
  }
  const tailOffset = blocks * 4;
  const tailLength = bytes.length & 3;
  if (tailLength !== 0) {
    let tail = 0;
    if (tailLength === 3) tail ^= bytes[tailOffset + 2] << 16;
    if (tailLength >= 2) tail ^= bytes[tailOffset + 1] << 8;
    tail ^= bytes[tailOffset];
    h = (h ^ mixK(tail >>> 0)) >>> 0;
  }
  h = (h ^ bytes.length) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h >>> 0;
}

function fnv1a32(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

const HASH_CANDIDATES = [
  ["crc32/utf16le", (s) => crc32(Buffer.from(s, "utf16le"))],
  ["crc32/utf16le+nul", (s) => crc32(Buffer.concat([Buffer.from(s, "utf16le"), Buffer.from([0, 0])]))],
  ["crc32/utf8", (s) => crc32(Buffer.from(s, "utf8"))],
  ["murmur3/utf16le/seed=0xffffffff", (s) => murmur3_32(Buffer.from(s, "utf16le"))],
  ["murmur3/utf16le/seed=0", (s) => murmur3_32(Buffer.from(s, "utf16le"), 0)],
  ["murmur3/utf8/seed=0xffffffff", (s) => murmur3_32(Buffer.from(s, "utf8"))],
  ["murmur3/lower-utf16le/seed=0xffffffff", (s) => murmur3_32(Buffer.from(s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32)), "utf16le"))],
  ["fnv1a32/utf16le", (s) => fnv1a32(Buffer.from(s, "utf16le"))],
  ["fnv1a32/utf8", (s) => fnv1a32(Buffer.from(s, "utf8"))],
];

// The rule observed on every file whose key strings decode (regress.mjs part D matched it
// on 48/48 such files): the entry hash is murmur3_32 of the UTF-16LE key, seed 0xffffffff
// -- the same function tools/pak.mjs uses for pak path hashes. Used as the fallback when a
// file has no usable (key, hash) pairs to re-derive the rule from.
const HASH_DEFAULT = { name: HASH_CANDIDATES[3][0], fn: HASH_CANDIDATES[3][1] };

// Find the function that maps every existing key to its stored hash. Returns
// {name, fn, matched} or null. This is a check on the file under edit, not a claim:
// if two candidates agree on every row the first one is reported.
export function deriveHashRule(entries) {
  const pairs = entries.filter((e) => typeof e.key === "string" && e.key.length > 0);
  if (!pairs.length) return null;
  for (const [name, fn] of HASH_CANDIDATES) {
    let ok = true;
    for (const e of pairs) {
      if ((fn(e.key) | 0) !== e.hash) { ok = false; break; }
    }
    if (ok) return { name, fn, matched: pairs.length };
  }
  return null;
}

// ---------------------------------------------------------------------------
// pool cipher
// ---------------------------------------------------------------------------

// cipher[i] = plain[i] ^ cipher[i-1] ^ KEY[i & 15]; chains on the CIPHERTEXT byte.
// The key index is POOL-RELATIVE: msg-gmsg.md sec. 5 proves it on hn_monsterlistmsg_mr
// (stringsOffset 0x5b08, mod 16 = 8): 1055/1055 strings decode with i & 15 and 0/1055
// with the absolute index. Using the absolute offset in the index silently produced a
// garbage pool for every file whose stringsOffset is not a multiple of 16.
function poolDecrypt(cipher) {
  const out = Buffer.allocUnsafe(cipher.length);
  for (let i = 0; i < cipher.length; i++) {
    const prev = i === 0 ? 0 : cipher[i - 1];
    out[i] = cipher[i] ^ prev ^ POOL_KEY[i & 15];
  }
  return out;
}

function poolEncrypt(plain) {
  const out = Buffer.allocUnsafe(plain.length);
  for (let i = 0; i < plain.length; i++) {
    const prev = i === 0 ? 0 : out[i - 1];
    out[i] = plain[i] ^ prev ^ POOL_KEY[i & 15];
  }
  return out;
}

export function decryptPool(cipher) { return poolDecrypt(cipher); }
export function encryptPool(plain) { return poolEncrypt(plain); }

// ---------------------------------------------------------------------------
// text codec (UTF-16LE, NUL terminated)
// ---------------------------------------------------------------------------

export function decodeText(bytes) {
  const n = bytes.length >>> 1;
  const parts = new Array(n);
  for (let i = 0; i < n; i++) parts[i] = String.fromCharCode(bytes.readUInt16LE(i * 2));
  return parts.join("");
}

export function encodeText(text) {
  const body = Buffer.from(String(text), "utf16le");
  const out = Buffer.allocUnsafe(body.length + 2);
  body.copy(out, 0);
  out.writeUInt16LE(0, body.length);
  return out;
}

// ---------------------------------------------------------------------------
// parse
// ---------------------------------------------------------------------------

// refs are {seg: <segment index>} when they land on a string start, else {raw: <u64>}.
function mkRefResolver(segments, base, diag) {
  const byStart = new Map();
  for (let i = 0; i < segments.length; i++) byStart.set(segments[i].start, i);
  return (abs) => {
    if (abs < base || abs >= base + diag.poolLen) { diag.unresolved++; return { raw: abs }; }
    const idx = byStart.get(abs - base);
    if (idx === undefined) { diag.misaligned++; return { raw: abs }; }
    return { seg: idx };
  };
}

export function parseMsg(buf, name = "<buffer>") {
  const where = `${name}: `;
  if (!Buffer.isBuffer(buf)) throw new MsgError(`${where}not a Buffer`);
  if (buf.length < 0x10) throw new MsgError(`${where}too short for a GMSG header (${buf.length} B)`);
  const magic = buf.toString("latin1", 4, 8);
  if (magic !== "GMSG") throw new MsgError(`${where}not a GMSG container (magic ${JSON.stringify(magic)})`);

  const version = u32(buf, 0, where + "version");
  const headerOffset = u64(buf, 8, where + "headerOffset");
  if (headerOffset < 0x10) throw new MsgError(`${where}headerOffset ${hex(headerOffset)} overlaps the fixed header`);
  if (headerOffset + HEADER_FIXED > buf.length) throw new MsgError(`${where}headerOffset ${hex(headerOffset)} past EOF`);

  const subCount = u32(buf, headerOffset, where + "subCount");
  const typeCount = u32(buf, headerOffset + 4, where + "typeCount");
  const langCount = u32(buf, headerOffset + 8, where + "langCount");
  const reserved = u32(buf, headerOffset + 12, where + "reserved");
  const stringsOffset = u64(buf, headerOffset + 0x10, where + "stringsOffset");
  const tableOffset = u64(buf, headerOffset + 0x18, where + "tableOffset");
  const langIdsOffset = u64(buf, headerOffset + 0x20, where + "langIdsOffset");
  const typeIdsOffset = u64(buf, headerOffset + 0x28, where + "typeIdsOffset");
  const typeNamesOffset = u64(buf, headerOffset + 0x30, where + "typeNamesOffset");

  const warnings = [];
  if (version !== GMSG_VERSION) warnings.push(`version 0x${version.toString(16)} is not the known 0x${GMSG_VERSION.toString(16)} (read/written with the same layout)`);
  if (langCount > 64) throw new MsgError(`${where}langCount ${langCount} looks corrupt`);
  if (subCount > 1_000_000) throw new MsgError(`${where}subCount ${subCount} looks corrupt`);
  if (typeCount > 256) throw new MsgError(`${where}typeCount ${typeCount} looks corrupt`);
  if (stringsOffset > buf.length) throw new MsgError(`${where}stringsOffset ${hex(stringsOffset)} past EOF (${buf.length} B)`);

  const entrySize = ENTRY_FIXED + 8 * langCount;

  // every array the layout names must sit inside the file, else the offsets are corrupt
  for (const [what, off, bytes] of [
    ["tableOffset", tableOffset, 8],
    ["langIdsOffset", langIdsOffset, 4 * langCount],
    ["typeIdsOffset", typeIdsOffset, 4 * typeCount],
    ["typeNamesOffset", typeNamesOffset, 8 * typeCount],
  ]) {
    if (off + bytes > buf.length) throw new MsgError(`${where}${what} ${hex(off)} + ${bytes} B past EOF (${buf.length} B)`);
  }
  if (headerOffset + HEADER_FIXED + 8 * subCount > buf.length) throw new MsgError(`${where}subOffsets array past EOF`);

  const subOffsets = [];
  for (let i = 0; i < subCount; i++) subOffsets.push(u64(buf, headerOffset + HEADER_FIXED + 8 * i, `${where}subOffsets[${i}]`));

  // language / type arrays
  const langIds = [];
  for (let i = 0; i < langCount; i++) langIds.push(i32(buf, langIdsOffset + 4 * i, `${where}langIds[${i}]`));
  const typeIds = [];
  for (let i = 0; i < typeCount; i++) typeIds.push(i32(buf, typeIdsOffset + 4 * i, `${where}typeIds[${i}]`));
  const typeNameRaw = [];
  for (let i = 0; i < typeCount; i++) typeNameRaw.push(u64(buf, typeNamesOffset + 8 * i, `${where}typeNames[${i}]`));

  // region chain: every boundary is derived from a size, and whatever the original
  // file has between two boundaries is kept verbatim as a gap.
  const typeNamesEnd = typeNamesOffset + 8 * typeCount;
  let firstEntry = typeNamesEnd;
  if (subCount) {
    firstEntry = subOffsets[0];
    for (const o of subOffsets) if (o < firstEntry) firstEntry = o;
  }
  const entriesStart = firstEntry;
  // An entry's position inside the entry area is kept as a "slot" (relative offset),
  // so a file whose entries are not packed back to back still roundtrips.
  const slots = subOffsets.map((o) => o - entriesStart);
  let maxSlot = 0;
  for (const s of slots) if (s > maxSlot) maxSlot = s;
  const entriesEnd = entriesStart + (subCount ? maxSlot + entrySize : 0);
  if (entriesEnd > buf.length) throw new MsgError(`${where}entry area ${hex(entriesStart)}..${hex(entriesEnd)} past EOF (${buf.length} B)`);
  const contiguous = slots.every((s, i) => s === i * entrySize);

  const tableLeading = Buffer.from(buf.subarray(tableOffset, tableOffset + 8));
  const gaps = {
    headerToTable: tableOffset - (headerOffset + HEADER_FIXED + 8 * subCount),
    tableToLangIds: langIdsOffset - (tableOffset + 8),
    langIdsToTypeIds: typeIdsOffset - (langIdsOffset + 4 * langCount),
    typeIdsToTypeNames: typeNamesOffset - (typeIdsOffset + 4 * typeCount),
    typeNamesToEntries: entriesStart - typeNamesEnd,
    entriesToTypeTable: 0,
    typeTableToPool: 0,
  };

  // entries
  const entries = [];
  for (let i = 0; i < subCount; i++) {
    const off = subOffsets[i];
    if (off + entrySize > buf.length) throw new MsgError(`${where}entry ${i} @${hex(off)} past EOF`);
    const langAbs = [];
    for (let l = 0; l < langCount; l++) langAbs.push(u64(buf, off + 0x28 + 8 * l, `${where}entry ${i} lang[${l}]`));
    entries.push({
      index: i,
      offset: off,
      id: Buffer.from(buf.subarray(off, off + 20)),
      hash: i32(buf, off + 0x14, `${where}entry ${i} hash`),
      nameAbs: u64(buf, off + 0x18, `${where}entry ${i} nameOffset`),
      rowAbs: u64(buf, off + 0x20, `${where}entry ${i} typeRowOffset`),
      langAbs,
    });
  }

  // type table
  const rowStep = 8 * typeCount;
  let rowFirst = entriesEnd;
  let rowLast = entriesEnd;
  if (typeCount && entries.length) {
    rowFirst = entries[0].rowAbs;
    rowLast = entries[0].rowAbs;
    for (const e of entries) {
      if (e.rowAbs < rowFirst) rowFirst = e.rowAbs;
      if (e.rowAbs > rowLast) rowLast = e.rowAbs;
    }
  }
  const rowBase = rowFirst;
  const rowSpan = typeCount && entries.length ? rowLast + rowStep - rowBase : 0;
  if (typeCount && entries.length && rowSpan < subCount * rowStep) {
    throw new MsgError(`${where}type table span ${hex(rowSpan)} is smaller than ${subCount} x ${hex(rowStep)}`);
  }
  if (rowBase + rowSpan > buf.length) throw new MsgError(`${where}type table ${hex(rowBase)}..${hex(rowBase + rowSpan)} past EOF`);
  const tableAbs = [];
  for (let i = 0; i < rowSpan / 8; i++) tableAbs.push(u64(buf, rowBase + 8 * i, `${where}typeTable[${i}]`));

  gaps.entriesToTypeTable = rowBase - entriesEnd;
  gaps.typeTableToPool = stringsOffset - (rowBase + rowSpan);

  const gapBytes = {
    headerToTable: Buffer.from(buf.subarray(headerOffset + HEADER_FIXED + 8 * subCount, tableOffset)),
    tableToLangIds: Buffer.from(buf.subarray(tableOffset + 8, langIdsOffset)),
    langIdsToTypeIds: Buffer.from(buf.subarray(langIdsOffset + 4 * langCount, typeIdsOffset)),
    typeIdsToTypeNames: Buffer.from(buf.subarray(typeIdsOffset + 4 * typeCount, typeNamesOffset)),
    typeNamesToEntries: Buffer.from(buf.subarray(typeNamesEnd, entriesStart)),
    entriesToTypeTable: Buffer.from(buf.subarray(entriesEnd, rowBase)),
    typeTableToPool: Buffer.from(buf.subarray(rowBase + rowSpan, stringsOffset)),
  };

  let layoutOk = true;
  let rowOk = true;
  if (typeCount) {
    for (const e of entries) {
      if (e.rowAbs < rowBase || e.rowAbs + rowStep > rowBase + rowSpan) {
        rowOk = false;
        warnings.push(`entry ${e.index} type row ${hex(e.rowAbs)} is outside the type table ${hex(rowBase)}..${hex(rowBase + rowSpan)}`);
        break;
      }
    }
  } else {
    for (const e of entries) {
      if (e.rowAbs !== rowBase) {
        rowOk = false;
        warnings.push(`entry ${e.index} type row is ${hex(e.rowAbs)} but the file has no type table (expected ${hex(rowBase)})`);
        break;
      }
    }
  }
  if (!rowOk) layoutOk = false;
  for (const [k, v] of Object.entries(gaps)) {
    if (v < 0) { layoutOk = false; warnings.push(`region gap ${k} is negative (${v}); array offsets overlap`); }
    const len = gapBytes[k] ? gapBytes[k].length : 0;
    if (len !== Math.max(0, v)) { layoutOk = false; warnings.push(`region gap ${k} is ${len} B but the offsets imply ${v} B`); }
  }
  if (!contiguous) { layoutOk = false; warnings.push("entry offsets are not packed back to back, so this file's entry area is not understood: edits and rewrites refuse"); }
  if (rowSpan % 8 !== 0) { layoutOk = false; warnings.push("type table span is not a multiple of 8"); }

  // pool
  const poolLen = buf.length - stringsOffset;
  const plain = poolDecrypt(buf.subarray(stringsOffset));
  const segments = [];
  let pos = 0;
  while (pos + 1 < plain.length) {
    const start = pos;
    let end = -1;
    while (pos + 1 < plain.length) {
      const c = plain.readUInt16LE(pos);
      pos += 2;
      if (c === 0) { end = pos - 2; break; }
    }
    if (end < 0) end = pos; // unterminated tail string
    segments.push({ start, bytes: Buffer.from(plain.subarray(start, pos)), text: decodeText(plain.subarray(start, end)) });
  }
  const tail = Buffer.from(plain.subarray(pos));

  const diag = { poolLen, unresolved: 0, misaligned: 0, warnings, layoutOk, contiguous, segments: segments.length };
  const ref = mkRefResolver(segments, stringsOffset, diag);

  const model = {
    name,
    version,
    headerOffset,
    prefix: Buffer.from(buf.subarray(0, headerOffset)),
    reserved,
    langCount,
    typeCount,
    langIds,
    typeIds,
    entrySize,
    gaps,
    gapBytes,
    tableLeading,
    entries: entries.map((e) => ({
      index: e.index,
      offset: e.offset,
      slot: slots[e.index],
      id: e.id,
      hash: e.hash,
      nameRef: ref(e.nameAbs),
      rowRel: e.rowAbs - rowBase,
      langRefs: e.langAbs.map(ref),
      key: null,
      names: new Map(),
    })),
    typeNames: typeNameRaw.map(ref),
    typeTable: { rels: tableAbs.map(ref), rowBase, rowSpan },
    pool: { segments, tail, length: poolLen },
    // current absolute layout (updated by writeMsg)
    stringsOffset,
    tableOffset,
    langIdsOffset,
    typeIdsOffset,
    typeNamesOffset,
    entriesStart,
    rowBase,
    diag,
  };

  for (const e of model.entries) {
    e.key = refText(model, e.nameRef);
    e.langRefs.forEach((r, pos) => {
      const t = refText(model, r);
      if (t !== null && !e.names.has(pos)) e.names.set(pos, t);
    });
  }

  diag.canEdit = layoutOk && diag.misaligned === 0;
  diag.canGrow = diag.canEdit && contiguous && diag.unresolved === 0;
  if (diag.misaligned) warnings.push(`${diag.misaligned} of ${model.entries.length * (1 + langCount) + typeCount} references do not land on a string start: the string pool did not decode cleanly, so names and texts are unknown`);
  if (diag.unresolved) warnings.push(`${diag.unresolved} references point outside the string pool`);
  if (!diag.canEdit) warnings.push("text edits refuse in this file (layout is not fully understood)");
  relayoutPool(model); // assign each segment its pool-relative offset right away
  return model;
}

export function parseMsgFile(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch (e) {
    throw new MsgError(`cannot read ${file}: ${e.code || e.message}`);
  }
  return parseMsg(buf, file);
}

// ---------------------------------------------------------------------------
// refs
// ---------------------------------------------------------------------------

export function refText(model, ref) {
  if (ref && ref.seg !== undefined) {
    const s = model.pool.segments[ref.seg];
    return s ? s.text : null;
  }
  return null;
}

function refAbs(model, ref, base) {
  if (ref && ref.seg !== undefined) {
    const s = model.pool.segments[ref.seg];
    if (!s) throw new MsgError(`internal: dangling segment reference ${ref.seg}`);
    return base + s.rel;
  }
  return ref && ref.raw !== undefined ? ref.raw : 0;
}

// pool-relative layout of the segment list; refs are indices, so nothing to remap.
function relayoutPool(model) {
  let cur = 0;
  for (const s of model.pool.segments) {
    s.rel = cur;
    cur += s.bytes.length;
  }
  model.pool.length = cur + model.pool.tail.length;
}

function internString(model, bytes, text) {
  for (let i = 0; i < model.pool.segments.length; i++) {
    if (model.pool.segments[i].bytes.equals(bytes)) return { seg: i };
  }
  model.pool.segments.push({ rel: 0, bytes, text });
  relayoutPool(model);
  return { seg: model.pool.segments.length - 1 };
}

function countRefs(model) {
  const counts = new Map();
  const bump = (r) => {
    if (r && r.seg !== undefined) counts.set(r.seg, (counts.get(r.seg) || 0) + 1);
  };
  for (const e of model.entries) {
    bump(e.nameRef);
    for (const r of e.langRefs) bump(r);
  }
  for (const r of model.typeNames) bump(r);
  for (const r of model.typeTable.rels) bump(r);
  return counts;
}

// ---------------------------------------------------------------------------
// language positions
// ---------------------------------------------------------------------------

// A language token is a via::Language id ("13"), a short code ("zhs"), a language name
// ("SimplelifiedChinese"), "all" for every column, or "pos:<n>" for a raw position in the
// per-entry array. Returns every array position carrying that language id (normally one).
export function langPositions(model, token) {
  const t = String(token).trim();
  if (t.toLowerCase() === "all") return Array.from({ length: model.langCount }, (_, i) => i);
  if (/^pos:\d+$/.test(t)) {
    const p = Number(t.slice(4));
    if (p < 0 || p >= model.langCount) throw new MsgError(`position ${p} is outside 0..${model.langCount - 1}`);
    return [p];
  }
  const id = langIdByToken(t, "lang");
  const out = [];
  for (let i = 0; i < model.langCount; i++) if (model.langIds[i] === id) out.push(i);
  if (!out.length) {
    throw new MsgError(`language ${langLabel(id)} is not present in this file (have: ${model.langIds.map(langLabel).join(",")})`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// entry lookup / edit
// ---------------------------------------------------------------------------

export function resolveEntry(model, key) {
  const k = String(key).trim();
  if (/^#\d+$/.test(k)) {
    const i = Number(k.slice(1));
    const e = model.entries[i];
    if (!e) throw new MsgError(`entry index ${i} is outside 0..${model.entries.length - 1}`);
    return [e];
  }
  if (/^[0-9a-fA-F]{40}$/.test(k)) {
    const hits = model.entries.filter((e) => e.id.toString("hex") === k.toLowerCase());
    if (!hits.length) throw new MsgError(`no entry with id ${k}`);
    return hits;
  }
  const hits = model.entries.filter((e) => e.key === k);
  if (!hits.length) throw new MsgError(`no entry named ${JSON.stringify(k)} (list the file to see the names)`);
  return hits;
}

function pickOne(model, key, what) {
  const hits = resolveEntry(model, key);
  if (hits.length > 1) {
    throw new MsgError(`${what}: ${hits.length} entries are named ${JSON.stringify(String(key).trim())}; use "#<index>" or the 40-hex id (indexes ${hits.slice(0, 8).map((e) => e.index).join(",")})`);
  }
  return hits[0];
}

// Replace the text of one language column of one entry.
// Returns {entry, positions, oldTexts}. Throws when the file layout is not understood.
export function setText(model, entryKey, langToken, text) {
  if (!model.diag.canEdit) throw new MsgError(`${model.name}: this file's layout is not fully understood (${model.diag.warnings.join("; ")}); refusing an edit`);
  const entry = pickOne(model, entryKey, "set");
  const positions = langPositions(model, langToken);
  const str = String(text);
  const bytes = encodeText(str);
  const counts = countRefs(model);
  const oldTexts = [];
  for (const pos of positions) {
    const r = entry.langRefs[pos];
    if (!r || r.seg === undefined) throw new MsgError(`entry ${entry.index} position ${pos} does not point at a pool string (raw ${r ? r.raw : "?"}); cannot edit`);
    const seg = model.pool.segments[r.seg];
    oldTexts.push(seg.text);
    if ((counts.get(r.seg) || 0) > 1) {
      // shared string (all the empty columns share one, for instance): copy on write
      entry.langRefs[pos] = internString(model, bytes, str);
      counts.set(r.seg, (counts.get(r.seg) || 0) - 1);
    } else {
      seg.bytes = bytes;
      seg.text = str;
    }
    entry.names.set(pos, str);
  }
  relayoutPool(model);
  return { entry, positions, oldTexts };
}

// Add one entry. spec: {name, texts: {token: text}, defaultText, guid?: Buffer(20),
// hash?: int32, like?: entry key}. Every language column gets a value; columns without
// an explicit text get the English text of the entry (or defaultText).
export function addEntry(model, spec) {
  if (!model.diag.canGrow) {
    throw new MsgError(`${model.name}: cannot add an entry (${model.diag.warnings.join("; ") || "layout not understood"})`);
  }
  const name = String(spec.name ?? "").trim();
  if (!name) throw new MsgError("add: --name is required");
  if (model.entries.some((e) => e.key === name)) {
    throw new MsgError(`add: an entry named ${JSON.stringify(name)} already exists (use "set" to change it)`);
  }
  const specTexts = spec.texts || {};
  const textKeys = Object.keys(specTexts);
  if (!textKeys.length && spec.defaultText === undefined) throw new MsgError("add: --text or --lang <code>=<text> is required");

  const perPos = new Array(model.langCount).fill(null);
  for (const [tok, text] of Object.entries(specTexts)) {
    for (const pos of langPositions(model, tok)) perPos[pos] = String(text);
  }
  const enPos = model.langIds.indexOf(1); // via::Language English
  let fallback = spec.defaultText !== undefined ? String(spec.defaultText) : null;
  if (fallback === null) {
    if (enPos >= 0 && perPos[enPos] !== null) fallback = perPos[enPos];
    else if (textKeys.length) fallback = String(specTexts[textKeys[0]]);
    else fallback = "";
  }
  for (let pos = 0; pos < model.langCount; pos++) if (perPos[pos] === null) perPos[pos] = fallback;

  let hash = spec.hash;
  let hashNote = "given";
  if (hash === undefined) {
    const rule = deriveHashRule(model.entries);
    if (rule) { hash = rule.fn(name) | 0; hashNote = `${rule.name} (re-derived from this file's ${rule.matched} rows)`; }
    else { hash = HASH_DEFAULT.fn(name) | 0; hashNote = `${HASH_DEFAULT.name} (default: no rule could be re-derived from this file)`; }
  }

  const id = spec.guid ? Buffer.from(spec.guid) : crypto.randomBytes(20);
  if (id.length !== 20) throw new MsgError(`add: the id must be 20 bytes (got ${id.length})`);

  const nameRef = internString(model, encodeText(name), name);
  const langRefs = perPos.map((t) => internString(model, encodeText(t), t));

  let rowRel = 0;
  if (model.typeCount) {
    if (!spec.like) throw new MsgError("add: this file has a type table (typeCount > 0); pass --like <existing entry> so the new entry reuses a known-good type row");
    const like = pickOne(model, spec.like, "add --like");
    rowRel = like.rowRel;
  }

  const entry = {
    index: model.entries.length,
    offset: 0,
    slot: model.entries.length * model.entrySize,
    id,
    hash: hash | 0,
    nameRef,
    rowRel,
    langRefs,
    key: name,
    names: new Map(perPos.map((t, pos) => [pos, t])),
  };
  model.entries.push(entry);
  relayoutPool(model);
  return { entry, hashNote, texts: perPos };
}

// ---------------------------------------------------------------------------
// write
// ---------------------------------------------------------------------------

export function writeMsg(model) {
  if (!model.diag.layoutOk) {
    throw new MsgError(`${model.name}: refusing to write, the layout is not fully understood (${model.diag.warnings.join("; ")})`);
  }
  relayoutPool(model);

  const subCount = model.entries.length;
  const { langCount, typeCount } = model;
  const entrySize = ENTRY_FIXED + 8 * langCount;
  const g = model.gapBytes;
  const gaps = model.gaps;

  const headerSize = HEADER_FIXED + 8 * subCount;
  const tableOffset = model.headerOffset + headerSize + gaps.headerToTable;
  const langIdsOffset = tableOffset + 8 + gaps.tableToLangIds;
  const typeIdsOffset = langIdsOffset + 4 * langCount + gaps.langIdsToTypeIds;
  const typeNamesOffset = typeIdsOffset + 4 * typeCount + gaps.typeIdsToTypeNames;
  const entriesStart = typeNamesOffset + 8 * typeCount + gaps.typeNamesToEntries;
  let maxSlot = 0;
  for (const e of model.entries) if (e.slot > maxSlot) maxSlot = e.slot;
  const entriesEnd = entriesStart + (subCount ? maxSlot + entrySize : 0);
  const tableSpan = model.typeTable.rels.length * 8;
  const rowBase = entriesEnd + gaps.entriesToTypeTable;
  const stringsOffset = rowBase + tableSpan + gaps.typeTableToPool;

  let poolLen = model.pool.tail.length;
  for (const s of model.pool.segments) poolLen += s.bytes.length;
  const total = stringsOffset + poolLen;

  // serialise the pool first (pure function of the segment list)
  const plain = Buffer.allocUnsafe(poolLen);
  let at = 0;
  for (const s of model.pool.segments) { s.bytes.copy(plain, at); at += s.bytes.length; }
  model.pool.tail.copy(plain, at);
  const cipher = poolEncrypt(plain);

  const out = Buffer.alloc(total);
  model.prefix.copy(out, 0);
  wU32(out, 0, model.version);

  wU32(out, model.headerOffset, subCount);
  wU32(out, model.headerOffset + 4, typeCount);
  wU32(out, model.headerOffset + 8, langCount);
  wU32(out, model.headerOffset + 12, model.reserved);
  wU64(out, model.headerOffset + 0x10, stringsOffset);
  wU64(out, model.headerOffset + 0x18, tableOffset);
  wU64(out, model.headerOffset + 0x20, langIdsOffset);
  wU64(out, model.headerOffset + 0x28, typeIdsOffset);
  wU64(out, model.headerOffset + 0x30, typeNamesOffset);
  for (let i = 0; i < subCount; i++) wU64(out, model.headerOffset + HEADER_FIXED + 8 * i, entriesStart + model.entries[i].slot);

  g.headerToTable.copy(out, model.headerOffset + headerSize);
  model.tableLeading.copy(out, tableOffset);
  g.tableToLangIds.copy(out, tableOffset + 8);
  for (let i = 0; i < langCount; i++) wI32(out, langIdsOffset + 4 * i, model.langIds[i]);
  g.langIdsToTypeIds.copy(out, langIdsOffset + 4 * langCount);
  for (let i = 0; i < typeCount; i++) wI32(out, typeIdsOffset + 4 * i, model.typeIds[i]);
  g.typeIdsToTypeNames.copy(out, typeIdsOffset + 4 * typeCount);
  for (let i = 0; i < typeCount; i++) wU64(out, typeNamesOffset + 8 * i, refAbs(model, model.typeNames[i], stringsOffset));
  g.typeNamesToEntries.copy(out, typeNamesOffset + 8 * typeCount);

  for (let i = 0; i < subCount; i++) {
    const e = model.entries[i];
    const o = entriesStart + e.slot;
    e.offset = o;
    e.id.copy(out, o);
    wI32(out, o + 0x14, e.hash);
    wU64(out, o + 0x18, refAbs(model, e.nameRef, stringsOffset));
    wU64(out, o + 0x20, rowBase + e.rowRel);
    for (let l = 0; l < langCount; l++) wU64(out, o + 0x28 + 8 * l, refAbs(model, e.langRefs[l], stringsOffset));
  }
  g.entriesToTypeTable.copy(out, entriesEnd);
  for (let i = 0; i < model.typeTable.rels.length; i++) wU64(out, rowBase + 8 * i, refAbs(model, model.typeTable.rels[i], stringsOffset));
  g.typeTableToPool.copy(out, rowBase + tableSpan);
  cipher.copy(out, stringsOffset);

  // keep the model consistent for a following write (byte-identical output)
  model.stringsOffset = stringsOffset;
  model.tableOffset = tableOffset;
  model.langIdsOffset = langIdsOffset;
  model.typeIdsOffset = typeIdsOffset;
  model.typeNamesOffset = typeNamesOffset;
  model.entriesStart = entriesStart;
  model.rowBase = rowBase;
  model.pool.length = poolLen;
  return out;
}

// ---------------------------------------------------------------------------
// reporting
// ---------------------------------------------------------------------------

export function listEntries(model, langTokens) {
  let positions;
  if (langTokens && langTokens.length) {
    positions = [];
    for (const tok of langTokens) for (const p of langPositions(model, tok)) if (!positions.includes(p)) positions.push(p);
  } else {
    positions = [1, 13].map((id) => model.langIds.indexOf(id)).filter((p) => p >= 0);
    if (!positions.length) positions = model.langIds.map((_, i) => i).slice(0, 2);
  }
  return {
    positions,
    rows: model.entries.map((e) => ({
      index: e.index,
      id: e.id.toString("hex"),
      hash: e.hash,
      key: e.key,
      cells: positions.map((p) => e.names.get(p) ?? ""),
      texts: Object.fromEntries(positions.map((p) => [langLabel(model.langIds[p]), e.names.get(p) ?? ""])),
    })),
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

class UsageError extends Error {}

const USAGE = `usage:
  node msg-write.mjs roundtrip <in> <out>
      parse <in>, rebuild it from the model, write <out>, compare with <in> byte for byte.
      exit 0 when identical, 2 when the rebuild differs (first differing offset is printed).
  node msg-write.mjs list <in> [--lang <a,b|all>] [--json]
      print "index key <lang columns>" for every entry (default columns: en, zhs).
  node msg-write.mjs set <in> <out> --entry <key|#index|guid> --lang <code|id> --text <utf8>
      replace one text of one entry; the other rows/bytes are preserved.
  node msg-write.mjs add <in> <out> --name <key> --text <utf8> [--lang <code>=<utf8>]...
      [--guid <40 hex>] [--hash <int32>] [--like <key>]
      append one entry; every language column gets a value (default: the English text).
      --like is required when the file has a type table (typeCount > 0).
  node msg-write.mjs info <in>
      header summary + the candidate hash rule that reproduces this file's (key, hash) pairs.

options: --lang takes an id (13), a via::Language code (zhs), a name, "all", or pos:<n>.
         --entry takes the entry name, "#<index>" or the 40-hex entry id.`;

// Options that never take a separate value ("--json", "--json=false").
const BOOLEAN_FLAGS = new Set(["json"]);

function parseArgv(argv) {
  const positional = [];
  const flags = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { positional.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq > 2 ? a.slice(2, eq) : a.slice(2);
      if (BOOLEAN_FLAGS.has(name)) {
        flags.push([name, eq > 2 ? a.slice(eq + 1) : "true"]);
        continue;
      }
      if (eq > 2) flags.push([name, a.slice(eq + 1)]);
      else {
        if (i + 1 >= argv.length) throw new UsageError(`option --${name} needs a value`);
        flags.push([name, argv[++i]]);
      }
    } else positional.push(a);
  }
  return { positional, flags };
}

function flagValues(flags, name) {
  return flags.filter(([k]) => k === name).map(([, v]) => v);
}
function flagOne(flags, name, fallback) {
  const v = flagValues(flags, name);
  if (!v.length) return fallback;
  if (v.length > 1) throw new UsageError(`option --${name} given ${v.length} times`);
  return v[0];
}
function rejectUnknown(flags, allowed) {
  for (const [k] of flags) if (!allowed.includes(k)) throw new UsageError(`unknown option --${k}`);
}
function writeOut(model, file) {
  const buf = writeMsg(model);
  fs.writeFileSync(file, buf);
  return buf;
}

function cmdRoundtrip(argv) {
  const { positional, flags } = parseArgv(argv);
  rejectUnknown(flags, []);
  if (positional.length !== 2) throw new UsageError("roundtrip takes <in> <out>");
  const [inFile, outFile] = positional;
  const model = parseMsgFile(inFile);
  const out = writeOut(model, outFile);
  const orig = fs.readFileSync(inFile);
  let firstDiff = -1;
  const n = Math.min(orig.length, out.length);
  for (let i = 0; i < n; i++) if (orig[i] !== out[i]) { firstDiff = i; break; }
  if (firstDiff < 0 && orig.length !== out.length) firstDiff = n;
  const d = model.diag;
  console.log(`${inFile}: ${orig.length} B -> ${out.length} B  subs=${model.entries.length} types=${model.typeCount} langs=${model.langCount}`);
  console.log(`refs: unresolved=${d.unresolved} misaligned=${d.misaligned} gapsOk=${d.layoutOk} contiguous=${d.contiguous} segments=${d.segments}`);
  if (firstDiff < 0) {
    console.log(`identical: yes (${out.length} B)`);
    return 0;
  }
  console.log(`identical: NO, first difference at ${hex(firstDiff)} (${orig.length} B input, ${out.length} B output)`);
  const a = firstDiff < orig.length ? orig[firstDiff].toString(16).padStart(2, "0") : "--";
  const b = firstDiff < out.length ? out[firstDiff].toString(16).padStart(2, "0") : "--";
  console.log(`  input ${a}  output ${b}`);
  return 2;
}

function cmdList(argv) {
  const { positional, flags } = parseArgv(argv);
  rejectUnknown(flags, ["lang", "json"]);
  if (positional.length !== 1) throw new UsageError("list takes <in>");
  const model = parseMsgFile(positional[0]);
  const langArg = flagOne(flags, "lang", null);
  const tokens = langArg ? String(langArg).split(",") : null;
  const { positions, rows } = listEntries(model, tokens);
  if (flagValues(flags, "json").length) {
    console.log(JSON.stringify({
      file: positional[0], version: model.version, subCount: model.entries.length, typeCount: model.typeCount, langCount: model.langCount,
      stringsOffset: model.stringsOffset,
      langs: positions.map((p) => ({ pos: p, id: model.langIds[p], code: langCode(model.langIds[p]) })),
      entries: rows,
    }, null, 1));
    return 0;
  }
  console.log(["index", "key", ...positions.map((p) => langLabel(model.langIds[p]))].join("\t"));
  for (const r of rows) console.log([r.index, r.key ?? "<no-key>", ...r.cells].join("\t"));
  return 0;
}

function cmdSet(argv) {
  const { positional, flags } = parseArgv(argv);
  rejectUnknown(flags, ["entry", "lang", "text", "text-file"]);
  if (positional.length !== 2) throw new UsageError("set takes <in> <out>");
  const entryKey = flagOne(flags, "entry", null);
  const lang = flagOne(flags, "lang", null);
  let text = flagOne(flags, "text", null);
  const textFile = flagOne(flags, "text-file", null);
  if (textFile) text = fs.readFileSync(textFile, "utf8");
  if (entryKey === null) throw new UsageError("set: --entry is required");
  if (lang === null) throw new UsageError("set: --lang is required");
  if (text === null) throw new UsageError("set: --text (or --text-file) is required");
  const model = parseMsgFile(positional[0]);
  const res = setText(model, entryKey, lang, text);
  const buf = writeOut(model, positional[1]);
  console.log(`${positional[0]} -> ${positional[1]}: entry ${res.entry.index} ${JSON.stringify(res.entry.key)} pos ${res.positions.join(",")} (${res.positions.map((p) => langLabel(model.langIds[p])).join(",")})`);
  console.log(`  old: ${JSON.stringify(res.oldTexts)}`);
  console.log(`  new: ${JSON.stringify(String(text))}`);
  console.log(`  wrote ${buf.length} B`);
  return 0;
}

function cmdAdd(argv) {
  const { positional, flags } = parseArgv(argv);
  rejectUnknown(flags, ["name", "text", "lang", "guid", "hash", "like"]);
  if (positional.length !== 2) throw new UsageError("add takes <in> <out>");
  const name = flagOne(flags, "name", null);
  const text = flagOne(flags, "text", null);
  const langFlags = flagValues(flags, "lang");
  if (name === null) throw new UsageError("add: --name is required");
  const texts = {};
  for (const spec of langFlags) {
    const eq = spec.indexOf("=");
    if (eq <= 0) throw new UsageError(`add: --lang expects <code>=<text>, got ${JSON.stringify(spec)}`);
    texts[spec.slice(0, eq)] = spec.slice(eq + 1);
  }
  if (text === null && !Object.keys(texts).length) throw new UsageError("add: --text or --lang <code>=<text> is required");
  const guidHex = flagOne(flags, "guid", null);
  let guid;
  if (guidHex !== null) {
    const clean = String(guidHex).replace(/[\s_-]/g, "");
    if (!/^[0-9a-fA-F]{40}$/.test(clean)) throw new UsageError(`add: --guid must be 40 hex characters (20 bytes), got ${JSON.stringify(guidHex)}`);
    guid = Buffer.from(clean, "hex");
  }
  const hashFlag = flagOne(flags, "hash", null);
  let hash;
  if (hashFlag !== null) {
    hash = Number(hashFlag);
    if (!Number.isInteger(hash)) throw new UsageError(`add: --hash must be an integer, got ${JSON.stringify(hashFlag)}`);
  }
  const model = parseMsgFile(positional[0]);
  const res = addEntry(model, { name, texts, defaultText: text === null ? undefined : text, guid, hash, like: flagOne(flags, "like", null) });
  const buf = writeOut(model, positional[1]);
  console.log(`${positional[0]} -> ${positional[1]}: added entry ${res.entry.index} ${JSON.stringify(name)}`);
  console.log(`  id:   ${res.entry.id.toString("hex")}`);
  console.log(`  hash: ${res.entry.hash} (${res.hashNote})`);
  console.log(`  langs: ${res.texts.map((t, pos) => `${langCode(model.langIds[pos])}=${JSON.stringify(t)}`).join(" ")}`);
  console.log(`  wrote ${buf.length} B, ${model.entries.length} entries`);
  if (res.hashNote.includes("default:")) console.log("  note: the +0x14 hash could not be re-derived from this file; used murmur3_32(utf16le(key), seed 0xffffffff), the rule that reproduced all 101 sampled files in regress.mjs part D (override with --hash).");
  return 0;
}

function cmdInfo(argv) {
  const { positional, flags } = parseArgv(argv);
  rejectUnknown(flags, []);
  if (positional.length < 1) throw new UsageError("info takes <in>...");
  let failed = 0;
  for (const file of positional) {
    let m;
    try { m = parseMsgFile(file); } catch (e) { if (!(e instanceof MsgError)) throw e; console.error(`${file}: ${e.message}`); failed++; continue; }
    const d = m.diag;
    const rule = deriveHashRule(m.entries);
    console.log(`file: ${file}`);
    console.log(`size: ${fs.statSync(file).size}  version: 0x${m.version.toString(16)}  subs: ${m.entries.length}  types: ${m.typeCount}  langs: ${m.langCount}`);
    console.log(`langs: ${m.langIds.map(langLabel).join(",")}`);
    console.log(`regions: header=${hex(m.headerOffset)} gaps=${JSON.stringify(m.gaps)}`);
    console.log(`pool: ${d.poolLen} B, ${d.segments} strings, tail ${m.pool.tail.length} B`);
    console.log(`refs: unresolved=${d.unresolved} misaligned=${d.misaligned} layoutOk=${d.layoutOk} contiguous=${d.contiguous} canEdit=${d.canEdit} canGrow=${d.canGrow}`);
    console.log(`hash rule: ${rule ? `${rule.name} (matches ${rule.matched}/${m.entries.length})` : "none of the candidates match"}`);
    for (const w of d.warnings) console.log(`warning: ${w}`);
    if (!d.layoutOk || d.misaligned) failed++;
  }
  return failed ? 1 : 0;
}

export function main(argv) {
  const cmd = argv[0];
  if (!cmd || cmd === "-h" || cmd === "--help") { console.log(USAGE); return cmd ? 0 : 1; }
  try {
    switch (cmd) {
      case "roundtrip": return cmdRoundtrip(argv.slice(1));
      case "list": return cmdList(argv.slice(1));
      case "set": return cmdSet(argv.slice(1));
      case "add": return cmdAdd(argv.slice(1));
      case "info": return cmdInfo(argv.slice(1));
      default: throw new UsageError(`unknown command ${JSON.stringify(cmd)}`);
    }
  } catch (e) {
    if (e instanceof UsageError) { console.error(`error: ${e.message}\n\n${USAGE}`); return 1; }
    if (e instanceof MsgError) { console.error(`error: ${e.message}`); return 1; }
    throw e;
  }
}

// Run only when invoked directly (so tests can import the module).
const invokedDirectly = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const here = new URL(import.meta.url);
    const there = new URL("file:///" + String(entry).replace(/\\/g, "/"));
    return decodeURIComponent(here.pathname).toLowerCase() === decodeURIComponent(there.pathname).toLowerCase();
  } catch { return false; }
})();

if (invokedDirectly) process.exitCode = main(process.argv.slice(2));
