#!/usr/bin/env node
// RE Engine motion-list / motion-bank reader for Monster Hunter Rise: Sunbreak (PC/Steam).
//
// Reads the two Capcom containers that hold motions:
//   .motlist.528  tag "mlst" - a named list of motions, each an embedded .mot blob
//   .motbank.3    tag "mbnk" - a named .uvar path plus .motlist paths and their numbers
//
// Read-only by construction: the input file is read once with fs.readFileSync and never
// written; the only output is stdout (plus stderr diagnostics).
//
// Format: docs/formats/mesh-motion.md sec. P7 (motlist), sec. P8 (motbank) and sec. P6
// (the .mot header that a motlist embeds). The table/string arithmetic below was
// re-checked against MHRS-private/mesh-motion-probe/logs/slices/r7-motlist.txt and
// logs/motbank-dump.txt while this file was written. License: GPL-3.0-or-later.
//
// Layout, little-endian throughout. All u64 fields are file offsets and stay below 2^53
// in the samples, so they are emitted as JSON numbers.
//
// motlist (P7). The header is 52 B, then the list name, then the entry table, then the
// motion blobs, then a tail section that is not parsed:
//   +0  u32  version 528
//   +4  4 B  tag "mlst"
//   +8  u64  0 in every sample (reserved)
//   +16 u64  offset of the entry table: count x u64 file offsets of embedded .mot blobs
//   +24 u64  offset of the tail section; contents are [U] in the format doc, so the
//            offset is reported and nothing is read there
//   +32 u64  offset of the list name (UTF-16LE, NUL-terminated, no length prefix)
//   +40 u32  0 in every sample (reserved)
//   +44 u32  0 in every sample (reserved)
//   +48 u32  entry count
// The name follows the 52 B header (offset 52 in all four samples, P2), the table
// follows the name (80 B template: table at 80 = EOF with count 0; em001_00_00: table at
// 80 and 80 + 102*8 = 896 = first blob), and table offsets may repeat (102 entries share
// 55 blobs in em001_00_00), so an entry is not an identity for a motion.
//
// embedded .mot (P6 offsets, relative to the blob start):
//   +0   u32  495 version
//   +4   4 B  tag "mot "
//   +12  u32  data-section offset (reported raw for an embedded blob: only a standalone
//            .mot proves the base)
//   +16  u32  tail-section offset (same caveat)
//   +24  u64  128 = header length, so the 12 B bone-track rows start at +128
//   +88  u32  clip-name offset (see the UNCONFIRMED note below)
//   +96  f32  clip length in frames [C: equals the largest decoded keyframe in 2291/2291
//            em001/em002/em024 clips, .tmp/reports-rds/kb-rise-motion-files.md]
//   +112 u16  small counter [U: NOT the frame count; 3..89 in the 31 standalone .mot]
//   +114 u16  bone-track count (the 12 B rows at +128; 31 of 31 standalone .mot)
//   +120 u32  60 [I: frames per second]
//
// The payload tag decides whether that header is read at all: version 495 + tag "mot " is
// parsed as above; any other version and tag (npc502_00_tree.motlist.528 embeds version 14
// with tag "mtre" in both of its entries) is listed as {offset, version, tag,
// parsed: false} with no throw, and summary.payloadTags counts the tags over distinct
// payloads, so an undecoded payload is visible instead of aborting the file.
//
// motbank (P8). 44 B header, entry table, then UTF-16LE strings to the end of the file:
//   +0  u32  version 3
//   +4  4 B  tag "mbnk"
//   +8  u64  0 in every sample (reserved, [U])
//   +16 u64  offset of the entry table
//   +24 u64  offset of the .uvar path (UTF-16LE, NUL-terminated)
//   +32 u64  offset of the optional .jmap path (UTF-16LE, NUL-terminated), or 0 when absent (em077_00_bank.motbank.3 carries 140)
//   +40 u32  entry count
// Entry (24 B): u64 path offset -> .motlist path (UTF-16LE, NUL-terminated), u32 motlist
// number, then 12 B that are 0 in all three samples. The table is followed immediately by
// the strings (144 + 8*24 = 336, 144 + 6*24 = 288, 128 + 2*24 = 176) and the last string
// ends exactly at EOF in all three (882+82 = 964, 698+86 = 784, 254+78 = 332). The number
// is the .motlist file-name suffix (_22 -> 22, _tree -> 50), i.e. the bank's own key for
// the list [I].
//
// UNCONFIRMED: the base of the embedded .mot's +88 clip-name offset. A standalone .mot
// stores that offset relative to its own file start, and a motlist embeds the whole .mot,
// so "relative to the blob" and "relative to the motlist" are both open; no dump shows the
// header of an embedded blob. This reader tries blob-relative first (the target must also
// lie inside the blob's extent, which is the next table offset), then motlist-relative,
// then blob-relative unbounded (a name stored past the next blob start while the offset is
// still blob-relative), and requires the target to decode as a NUL-terminated UTF-16LE
// string of printable code units. summary.clipNameBase reports how many distinct blobs
// needed each base. A blob that satisfies none is an error, never a null name. Delete the
// extra attempts once a dump of an embedded blob's header exists.
//
// Strictness: every documented constant is checked - version and tag of the container,
// the entry table inside the file, the 128 B header of every "mot " payload (the payload
// tag itself selects the parse, see above), a non-empty NUL-terminated name and path. A
// violation raises MotError naming the offset and the entry index, so a layout drift is
// loud instead of producing plausible-looking offsets. The one soft check (a blob whose
// bone tracks run past the next blob but stay inside the file) becomes an issue instead of
// an error, because the tail section may be that neighbour.
//
// Usage:
//   node tools/motlist.mjs <file>
//
// Prints the parse result as JSON. The format is picked from the tag at offset 4: "mlst"
// -> parseMotlist, "mbnk" -> parseMotbank. Exit code is 2 on a usage error and 1 on a
// parse error (stderr names the offset and entry).

import fs from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------------------
// Documented constants (docs/formats/mesh-motion.md P6, P7, P8)
// ---------------------------------------------------------------------------

const MOTLIST_VERSION = 528;
const MOTLIST_TAG = 0x74736c6d; // bytes 6d 6c 73 74 = "mlst"
const MOTLIST_NAME_HEADER_BYTES = 52; // +0..+51; the name offset target follows
const MOTLIST_ENTRY_BYTES = 8; // u64 blob offset per entry

const MOTBANK_VERSION = 3;
const MOTBANK_TAG = 0x6b6e626d; // bytes 6d 62 6e 6b = "mbnk"
const MOTBANK_HEADER_BYTES = 44; // +0..+43; the .uvar path follows at +44
const MOTBANK_ENTRY_BYTES = 24; // u64 path offset, u32 number, 12 B reserved

const MOT_VERSION = 495;
const MOT_TAG = 0x20746f6d; // bytes 6d 6f 74 20 = "mot "
const MOT_HEADER_BYTES = 128; // u64 @+24 of the blob
const MOT_TRACK_BYTES = 12; // bone-track row, starting at +128
const PAYLOAD_TAG_BYTES = 8; // u32 version + 4 B tag: the minimum needed to dispatch a payload

const MAX_ENTRY_COUNT = 1 << 20;
const MAX_STRING_CHARS = 512;
const ISSUE_LIMIT = 200;

// ---------------------------------------------------------------------------
// Errors and primitives
// ---------------------------------------------------------------------------

class UsageError extends Error {}

class MotError extends Error {
  constructor(message, context = {}) {
    super(message);
    this.name = "MotError";
    this.context = context;
  }
}

function hex8(value) {
  return (value >>> 0).toString(16).padStart(8, "0");
}

// A 4 B tag as text when every byte is printable ASCII, else as hex.
function tagText(value) {
  const bytes = [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
  return bytes.every((byte) => byte >= 0x20 && byte <= 0x7e) ? String.fromCharCode(...bytes) : hex8(value);
}

function need(pos, length, limit, what) {
  if (!Number.isInteger(pos) || pos < 0 || pos + length > limit) {
    throw new MotError(`${what}: bytes [${pos}, ${pos + length}) are outside [0, ${limit})`, {
      kind: "out-of-range",
      what,
      pos,
      length,
      limit,
    });
  }
}

function readU16(view, pos, limit, what) {
  need(pos, 2, limit, what);
  return view.getUint16(pos, true);
}

function readF32(view, pos, limit, what) {
  need(pos, 4, limit, what);
  return view.getFloat32(pos, true);
}

function readU32(view, pos, limit, what) {
  need(pos, 4, limit, what);
  return view.getUint32(pos, true);
}

// A u64 file offset. Values above 2^53 cannot be offsets of a real file and would lose
// precision in JSON, so they stop the parse instead of being rounded.
function readU64(view, pos, limit, what) {
  need(pos, 8, limit, what);
  const value = view.getBigUint64(pos, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new MotError(`${what}: u64 ${value} at ${pos} exceeds 2^53`, { kind: "u64-too-large", what, pos: pos, value: value.toString() });
  }
  return Number(value);
}

// ---------------------------------------------------------------------------
// Strings: UTF-16LE, NUL-terminated, no length prefix (P3: 100% of the string slots
// in both containers are NUL-terminated; names and paths are plain ASCII in the samples)
// ---------------------------------------------------------------------------

// Control characters, C1 controls and lone surrogates are not name bytes: rejecting them
// turns "this offset is data, not a string" into null, which the clip-name resolver and
// the required name/path reads depend on.
function isNameUnit(unit) {
  if (unit < 0x20) return false;
  if (unit >= 0x7f && unit <= 0x9f) return false;
  if (unit >= 0xd800 && unit <= 0xdfff) return false;
  return true;
}

// Returns { text, chars, end } for a NUL-terminated UTF-16LE string at `at`, or null when
// the bytes are not one. `limit` is the first byte the string may not reach (the file end,
// or a blob's extent for the clip-name probe).
function decodeUtf16Z(u8, at, limit) {
  if (!Number.isInteger(at) || at < 0 || at + 4 > limit) return null;
  let chars = 0;
  for (;;) {
    const pos = at + chars * 2;
    if (pos + 2 > limit) return null; // no terminator before the limit
    const unit = u8[pos] | (u8[pos + 1] << 8);
    if (unit === 0) break;
    if (!isNameUnit(unit)) return null;
    chars += 1;
    if (chars > MAX_STRING_CHARS) return null;
  }
  if (chars === 0) return null;
  return { text: u8.toString("utf16le", at, at + chars * 2), chars, end: at + chars * 2 + 2 };
}

function requireUtf16Z(u8, at, limit, what, context = {}) {
  const hit = decodeUtf16Z(u8, at, limit);
  if (hit === null) {
    throw new MotError(`${what}: offset ${at} does not hold a NUL-terminated UTF-16LE string (limit ${limit})`, {
      ...context,
      kind: "bad-string",
      what,
      offset: at,
      limit,
    });
  }
  return hit;
}

function note(issues, issue) {
  if (issues.length < ISSUE_LIMIT) issues.push(issue);
  else if (issues.length === ISSUE_LIMIT) issues.push({ kind: "issue-overflow", limit: ISSUE_LIMIT });
}

// ---------------------------------------------------------------------------
// Embedded motlist payload (P6 .mot header; P7: a motlist embeds whole .mot blobs)
// ---------------------------------------------------------------------------

// A motlist payload is normally a whole .mot blob (P6 header), but its tag decides:
// npc502_00_tree.motlist.528 embeds u32@0 = 14 with tag "mtre" in both of its entries
// (Main, 2026-10-24, this tool over 14 samples), and that payload has no documented
// layout. Anything that is not version 495 + tag "mot " is therefore reported by version
// and tag with `parsed: false` instead of being read as a .mot header or throwing;
// "mot " with a foreign version stays unparsed too, because the P6 layout is pinned to 495.
function readEmbeddedPayload(u8, view, at, extentEnd, fileSize, issues) {
  const where = `embedded payload @${at}`;
  const payloadVersion = readU32(view, at, fileSize, `${where}: version`);
  const payloadTag = readU32(view, at + 4, fileSize, `${where}: tag`);
  if (payloadTag !== MOT_TAG || payloadVersion !== MOT_VERSION) {
    if (payloadTag === MOT_TAG) {
      note(issues, { kind: "mot-version", offset: at, expected: MOT_VERSION, found: payloadVersion });
    }
    const out = { parsed: false, version: payloadVersion, tag: tagText(payloadTag) };
    // mtre (motion tree): u64 @+48 = name offset relative to the payload (UTF-16LE, NUL).
    // Checked 103/103 against em001_00_tree; only the name is read, the tree stays undecoded.
    if (tagText(payloadTag) === "mtre") {
      const rel = readU64(view, at + 48, fileSize, `${where}: mtre name offset`);
      out.clipName = requireUtf16Z(u8, at + rel, fileSize, `${where}: mtre name`).text;
    }
    return out;
  }

  const headerBytes = readU64(view, at + 24, fileSize, `${where}: header length`);
  if (headerBytes !== MOT_HEADER_BYTES) {
    throw new MotError(`${where}: header length ${headerBytes}, expected ${MOT_HEADER_BYTES}`, {
      kind: "mot-header-length",
      offset: at,
      expected: MOT_HEADER_BYTES,
      found: headerBytes,
    });
  }

  const dataOffset = readU32(view, at + 12, fileSize, `${where}: data offset`);
  const tailOffset = readU32(view, at + 16, fileSize, `${where}: tail offset`);
  const clipNameOffset = readU32(view, at + 88, fileSize, `${where}: clip-name offset`);
  const frameLength = readF32(view, at + 96, fileSize, `${where}: f32 @+96 frame length`);
  const counter112 = readU16(view, at + 112, fileSize, `${where}: u16 @+112`);
  const boneCount = readU16(view, at + 114, fileSize, `${where}: bone count`);
  const fps = readU32(view, at + 120, fileSize, `${where}: fps`);

  const trackTableOffset = at + MOT_HEADER_BYTES;
  const trackEnd = trackTableOffset + boneCount * MOT_TRACK_BYTES;
  if (trackEnd > fileSize) {
    throw new MotError(
      `${where}: ${boneCount} bone track row(s) of ${MOT_TRACK_BYTES} B from ${trackTableOffset} end at ${trackEnd}, past the file end ${fileSize}`,
      { kind: "mot-tracks", offset: at, boneCount, trackEnd, fileSize },
    );
  }
  if (trackEnd > extentEnd) {
    note(issues, { kind: "mot-tracks-past-extent", offset: at, boneCount, trackEnd, extentEnd });
  }

  // [U] base of +88 (see the header comment): blob-relative inside the blob first, then
  // motlist-relative, then blob-relative unbounded (a name that sits past the next blob,
  // e.g. in a shared pool, while the offset is still blob-relative).
  const candidates = [
    { base: "mot", at: at + clipNameOffset, limit: extentEnd },
    { base: "file", at: clipNameOffset, limit: fileSize },
    { base: "mot-beyond-extent", at: at + clipNameOffset, limit: fileSize },
  ];
  let clipName = null;
  let clipNameBase = null;
  for (const candidate of candidates) {
    const hit = decodeUtf16Z(u8, candidate.at, candidate.limit);
    if (hit === null) continue;
    clipName = hit.text;
    clipNameBase = candidate.base;
    break;
  }
  if (clipName === null) {
    throw new MotError(
      `${where}: clip-name offset ${clipNameOffset} does not resolve as UTF-16LE: blob-relative ${at + clipNameOffset} ` +
        `(blob extent ${extentEnd}), motlist-relative ${clipNameOffset}, or blob-relative past the extent (file end ${fileSize})`,
      { kind: "mot-clip-name", offset: at, clipNameOffset, extentEnd, fileSize },
    );
  }

  return {
    parsed: true,
    version: payloadVersion,
    tag: tagText(payloadTag),
    clipName,
    clipNameBase,
    clipNameOffset,
    boneCount,
    frameLength,
    counter112,
    fps,
    headerBytes,
    trackTableOffset,
    dataOffset,
    tailOffset,
  };
}

// ---------------------------------------------------------------------------
// P7: .motlist.528
// ---------------------------------------------------------------------------

export function parseMotlist(u8) {
  if (!Buffer.isBuffer(u8)) throw new TypeError("parseMotlist expects a Buffer (fs.readFileSync output)");
  const fileSize = u8.length;
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const issues = [];

  need(0, MOTLIST_NAME_HEADER_BYTES, fileSize, "motlist header");
  const version = readU32(view, 0, fileSize, "motlist version");
  const tag = readU32(view, 4, fileSize, "motlist tag");
  if (version !== MOTLIST_VERSION) {
    throw new MotError(`motlist version ${version}, expected ${MOTLIST_VERSION}`, { kind: "version", offset: 0, expected: MOTLIST_VERSION, found: version });
  }
  if (tag !== MOTLIST_TAG) {
    throw new MotError(`motlist tag ${hex8(tag)}, expected "mlst" (${hex8(MOTLIST_TAG)})`, { kind: "tag", offset: 4, expected: MOTLIST_TAG, found: tag });
  }

  const reservedAt8 = readU64(view, 8, fileSize, "motlist header +8");
  const tableOffset = readU64(view, 16, fileSize, "motlist header +16");
  const tailOffset = readU64(view, 24, fileSize, "motlist header +24");
  const nameOffset = readU64(view, 32, fileSize, "motlist header +32");
  const reservedAt40 = readU32(view, 40, fileSize, "motlist header +40");
  const reservedAt44 = readU32(view, 44, fileSize, "motlist header +44");
  const entryCount = readU32(view, 48, fileSize, "motlist header +48");

  if (entryCount > MAX_ENTRY_COUNT) {
    throw new MotError(`motlist entry count ${entryCount} exceeds ${MAX_ENTRY_COUNT}`, { kind: "entry-count", offset: 48, count: entryCount });
  }
  if (nameOffset < MOTLIST_NAME_HEADER_BYTES) {
    throw new MotError(`motlist name offset ${nameOffset} overlaps the ${MOTLIST_NAME_HEADER_BYTES} B header`, {
      kind: "name-offset",
      offset: 32,
      nameOffset,
    });
  }
  if (reservedAt8 !== 0) note(issues, { kind: "reserved-nonzero", field: "u64@8", value: reservedAt8 });
  if (reservedAt40 !== 0) note(issues, { kind: "reserved-nonzero", field: "u32@40", value: reservedAt40 });
  if (reservedAt44 !== 0) note(issues, { kind: "reserved-nonzero", field: "u32@44", value: reservedAt44 });
  if (tailOffset < MOTLIST_NAME_HEADER_BYTES || tailOffset > fileSize) {
    note(issues, { kind: "tail-offset", field: "u64@24", value: tailOffset, fileSize });
  }

  const name = requireUtf16Z(u8, nameOffset, fileSize, "motlist name").text;

  const tableEnd = tableOffset + entryCount * MOTLIST_ENTRY_BYTES;
  need(tableOffset, entryCount * MOTLIST_ENTRY_BYTES, fileSize, "motlist entry table");

  const targets = new Array(entryCount);
  for (let i = 0; i < entryCount; i += 1) {
    const pos = tableOffset + i * MOTLIST_ENTRY_BYTES;
    const at = readU64(view, pos, fileSize, `motlist entry ${i}: blob offset`);
    if (at < tableEnd) {
      throw new MotError(`motlist entry ${i} points at ${at}, inside the entry table that ends at ${tableEnd}`, {
        kind: "entry-target",
        entry: i,
        offset: pos,
        target: at,
        tableEnd,
      });
    }
    if (at + PAYLOAD_TAG_BYTES > fileSize) {
      throw new MotError(`motlist entry ${i} points at ${at}, leaving no room for a ${PAYLOAD_TAG_BYTES} B payload version+tag before the file end ${fileSize}`, {
        kind: "entry-target",
        entry: i,
        offset: pos,
        target: at,
        fileSize,
      });
    }
    targets[i] = at;
  }

  // Blob extent = the next distinct target, or the file end for the last one. Used only by
  // the clip-name probe, so a repeated target resolves identically for every entry.
  const distinct = [...new Set(targets)].sort((a, b) => a - b);
  const extentEnd = new Map();
  distinct.forEach((at, k) => extentEnd.set(at, k + 1 < distinct.length ? distinct[k + 1] : fileSize));

  const payloads = new Map();
  for (const at of distinct) payloads.set(at, readEmbeddedPayload(u8, view, at, extentEnd.get(at), fileSize, issues));

  // Tail table at u64@24: one 72 B record per entry in entry order; u32 @+8 = motion id
  // (the MotionID that EnemyPlayMotion / MotID refer to). Checked 609/609 on em001_00.
  const slotTableFits = tailOffset + entryCount * 72 <= fileSize;
  if (!slotTableFits) note(issues, { kind: "slot-table", tailOffset, entryCount, fileSize });
  const entries = targets.map((at, index) => ({
    index,
    slotId: slotTableFits ? view.getUint32(tailOffset + index * 72 + 8, true) : null,
    offset: at,
    ...payloads.get(at),
  }));

  const clipNameBase = {};
  const payloadTags = {};
  let minBone = null;
  let maxBone = null;
  let unparsedPayloads = 0;
  for (const payload of payloads.values()) {
    payloadTags[payload.tag] = (payloadTags[payload.tag] ?? 0) + 1;
    if (!payload.parsed) {
      unparsedPayloads += 1;
      continue;
    }
    clipNameBase[payload.clipNameBase] = (clipNameBase[payload.clipNameBase] ?? 0) + 1;
    if (minBone === null || payload.boneCount < minBone) minBone = payload.boneCount;
    if (maxBone === null || payload.boneCount > maxBone) maxBone = payload.boneCount;
  }

  return {
    format: "motlist",
    fileSize,
    version,
    tag: "mlst",
    header: {
      nameOffset,
      name,
      tableOffset,
      entryCount,
      tailOffset,
      tailParsed: false,
      reservedAt8,
      reservedAt40,
      reservedAt44,
    },
    tableEnd,
    entries,
    summary: {
      entryCount,
      distinctBlobs: distinct.length,
      firstBlob: distinct.length === 0 ? null : distinct[0],
      lastBlob: distinct.length === 0 ? null : distinct[distinct.length - 1],
      tableEndsAtFirstBlob: distinct.length === 0 ? tableEnd === fileSize : distinct[0] === tableEnd,
      clipNameBase,
      boneCountRange: minBone === null ? null : [minBone, maxBone],
      payloadTags,
      unparsedPayloads,
    },
    issues,
  };
}

// ---------------------------------------------------------------------------
// P8: .motbank.3
// ---------------------------------------------------------------------------

export function parseMotbank(u8) {
  if (!Buffer.isBuffer(u8)) throw new TypeError("parseMotbank expects a Buffer (fs.readFileSync output)");
  const fileSize = u8.length;
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const issues = [];

  need(0, MOTBANK_HEADER_BYTES, fileSize, "motbank header");
  const version = readU32(view, 0, fileSize, "motbank version");
  const tag = readU32(view, 4, fileSize, "motbank tag");
  if (version !== MOTBANK_VERSION) {
    throw new MotError(`motbank version ${version}, expected ${MOTBANK_VERSION}`, { kind: "version", offset: 0, expected: MOTBANK_VERSION, found: version });
  }
  if (tag !== MOTBANK_TAG) {
    throw new MotError(`motbank tag ${hex8(tag)}, expected "mbnk" (${hex8(MOTBANK_TAG)})`, { kind: "tag", offset: 4, expected: MOTBANK_TAG, found: tag });
  }

  const reservedAt8 = readU64(view, 8, fileSize, "motbank header +8");
  const tableOffset = readU64(view, 16, fileSize, "motbank header +16");
  const uvarPathOffset = readU64(view, 24, fileSize, "motbank header +24");
  const jmapPathOffset = readU64(view, 32, fileSize, "motbank header +32");
  const entryCount = readU32(view, 40, fileSize, "motbank header +40");

  if (entryCount > MAX_ENTRY_COUNT) {
    throw new MotError(`motbank entry count ${entryCount} exceeds ${MAX_ENTRY_COUNT}`, { kind: "entry-count", offset: 40, count: entryCount });
  }
  // +24 == 0 means the bank has no .uvar (108 of 452 base+patch_001 banks, e.g. enemy/mot/detach/Detach_bank).
  if (uvarPathOffset !== 0 && uvarPathOffset < MOTBANK_HEADER_BYTES) {
    throw new MotError(`motbank .uvar path offset ${uvarPathOffset} overlaps the ${MOTBANK_HEADER_BYTES} B header`, {
      kind: "uvar-offset",
      offset: 24,
      uvarPathOffset,
    });
  }
  if (reservedAt8 !== 0) note(issues, { kind: "reserved-nonzero", field: "u64@8", value: reservedAt8 });
  if (jmapPathOffset !== 0 && jmapPathOffset < MOTBANK_HEADER_BYTES) {
    throw new MotError(`motbank .jmap path offset ${jmapPathOffset} overlaps the ${MOTBANK_HEADER_BYTES} B header`, {
      kind: "jmap-offset",
      offset: 32,
      jmapPathOffset,
    });
  }

  let uvarPath = null;
  let jmapPath = null;
  let stringsEnd = 0;
  if (uvarPathOffset !== 0) {
    const uvarHit = requireUtf16Z(u8, uvarPathOffset, fileSize, "motbank .uvar path");
    uvarPath = uvarHit.text;
    stringsEnd = uvarHit.end;
    if (!uvarPath.toLowerCase().endsWith(".uvar")) {
      note(issues, { kind: "uvar-suffix", path: uvarPath, offset: uvarPathOffset });
    }
  }
  if (jmapPathOffset !== 0) {
    const jmapHit = requireUtf16Z(u8, jmapPathOffset, fileSize, "motbank .jmap path");
    jmapPath = jmapHit.text;
    if (jmapHit.end > stringsEnd) stringsEnd = jmapHit.end;
    if (!jmapPath.toLowerCase().endsWith(".jmap")) {
      note(issues, { kind: "jmap-suffix", path: jmapPath, offset: jmapPathOffset });
    }
  }
  const stringsStart = tableOffset + entryCount * MOTBANK_ENTRY_BYTES;
  need(tableOffset, entryCount * MOTBANK_ENTRY_BYTES, fileSize, "motbank entry table");

  const entries = [];
  const numbers = new Set();
  let unknownPaths = 0;
  for (let i = 0; i < entryCount; i += 1) {
    const pos = tableOffset + i * MOTBANK_ENTRY_BYTES;
    const pathOffset = readU64(view, pos, fileSize, `motbank entry ${i}: path offset`);
    const number = readU32(view, pos + 8, fileSize, `motbank entry ${i}: motlist number`);
    const hit = requireUtf16Z(u8, pathOffset, fileSize, `motbank entry ${i}: path`, { entry: i, entryOffset: pos });
    if (hit.end > stringsEnd) stringsEnd = hit.end;
    if (!hit.text.toLowerCase().endsWith(".motlist")) {
      unknownPaths += 1;
      note(issues, { kind: "path-suffix", entry: i, path: hit.text, pathOffset });
    }
    if (numbers.has(number)) note(issues, { kind: "duplicate-number", entry: i, number });
    else numbers.add(number);
    if (u8.subarray(pos + 12, pos + MOTBANK_ENTRY_BYTES).some((byte) => byte !== 0)) {
      note(issues, { kind: "entry-reserved-nonzero", entry: i, offset: pos + 12 });
    }
    entries.push({ index: i, number, pathOffset, path: hit.text });
  }

  if (stringsEnd !== fileSize) {
    note(issues, { kind: "strings-not-at-eof", stringsEnd, fileSize, padding: fileSize - stringsEnd });
  }

  return {
    format: "motbank",
    fileSize,
    version,
    tag: "mbnk",
    header: {
      tableOffset,
      entryCount,
      uvarPathOffset,
      uvarPath,
      reservedAt8,
      jmapPathOffset,
      jmapPath,
      reservedAt32: jmapPathOffset,
    },
    strings: { start: stringsStart, end: stringsEnd, endsAtFileEnd: stringsEnd === fileSize },
    entries,
    summary: {
      entryCount,
      uniqueNumbers: numbers.size,
      motlistPaths: entryCount - unknownPaths,
    },
    issues,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

// Both containers put their 4 B tag at offset 4 (P1: version at 0, tag at 4).
function detectFormat(u8) {
  if (!Buffer.isBuffer(u8)) throw new TypeError("detectFormat expects a Buffer");
  need(0, 8, u8.length, "file header");
  const tag = u8.readUInt32LE(4);
  if (tag === MOTLIST_TAG) return "motlist";
  if (tag === MOTBANK_TAG) return "motbank";
  throw new MotError(`tag ${hex8(tag)} at offset 4 is neither "mlst" (${hex8(MOTLIST_TAG)}) nor "mbnk" (${hex8(MOTBANK_TAG)})`, {
    kind: "tag",
    offset: 4,
    found: tag,
  });
}

function usageText() {
  return [
    "Usage: node tools/motlist.mjs <file>",
    "",
    '  <file>  a .motlist.528 (tag "mlst") or .motbank.3 (tag "mbnk"); the format is',
    "          picked from the tag at offset 4.",
    "",
    "Prints the parse result as JSON: header fields, every entry, a summary and the",
    "issues found. Exit code 2 on a usage error, 1 on a parse error.",
  ].join("\n");
}

function run(argv) {
  if (argv.length === 0) throw new UsageError("missing <file>");
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usageText());
    return;
  }
  if (argv.length !== 1) throw new UsageError(`expected exactly one <file>, got ${argv.length} argument(s)`);
  const file = argv[0];
  const u8 = fs.readFileSync(file);
  const format = detectFormat(u8);
  const result = format === "motlist" ? parseMotlist(u8) : parseMotbank(u8);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

// Same check as tools/rsz.mjs, but without node:url (this tool may only use node:fs and
// node:path): the module URL is turned into a path and compared with argv[1].
const invokedDirectly = (() => {
  const argument = process.argv[1];
  if (!argument) return false;
  try {
    const self = decodeURIComponent(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, "$1");
    const a = path.resolve(argument);
    const b = path.resolve(self);
    return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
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
    if (err instanceof MotError && err.context && Object.keys(err.context).length > 0) {
      console.error(`context: ${JSON.stringify(err.context)}`);
    }
    process.exit(1);
  }
}
