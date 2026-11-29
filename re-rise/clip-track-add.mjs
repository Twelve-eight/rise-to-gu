#!/usr/bin/env node
// clip-track-add.mjs — add ONE event track to an EXISTING clip block of a Rise `.motlist.528`.
//
// What it does, in one sentence: clone the target slot's clip region to EOF, append a track record
// (`40 B`), its key records (`72 B` each) and param records (`32 B` each), extend the two string
// pools, append one trailing-table entry (`16 B`) with its window cell (`8 B`), append one record
// (`28 B`) to the per-track record array, then rewrite every pointer the loader relocates and
// repoint the slot record's `u64@rec+0x00` at the new copy.  Nothing else in the file moves.
//
// Measured layout this tool relies on (all of it re-checked against the input before it writes;
// a mismatch is a REFUSE, never a best effort).  Counts below are over a 638-motlist corpus
// (41,880 blocks / 33,077 clip-array regions):
//
//   block            [0] 64 B header: +0x00 (reloc), +0x08 sub (reloc, 8-aligned),
//                        +0x10 recordsAt (reloc), +0x18 ((nTracks-1)<<32), +0x20 {1, x} [U],
//                        +0x28/+0x30/+0x38 zero.  Header size measured 41,880/41,880 = 64 B.
//   sub              [64] CLIP: +0x00 "CLIP", +0x04 version 43, +0x08 f32 frames,
//                        +0x0C nTracks, +0x10 nKeys, +0x14 nParams,
//                        +0x18 u64[11] ptrs[0..10] = ABSOLUTE file offsets.
//   tracks           ptrs[0], stride 40: +0x00 u16 childCount, +0x02 u16 leafKeys,
//                        +0x04 zero, +0x08 class murmur (ASCII name), +0x0C class hash
//                        (UTF-16 name), +0x10 name offset in UTF-16 CODE UNITS, +0x14 zero,
//                        +0x18 child index, +0x20 first key index.
//   keys             ptrs[1], stride 72: +0x00 f32 start, +0x04 f32 end, +0x08 field murmur,
//                        +0x10 ASCII-pool offset, +0x18 trailing-table offset, +0x20 target
//                        index (param index, or key index for type 19/22), +0x28 low u16 count,
//                        +0x2D typeId, +0x2E flags.
//   params           ptrs[2], stride 32: +0x00 f32 frame, +0x08 kind, +0x10 value.
//   pools            [ptrs[3], ptrs[7]) auxiliary (empty in every measured block),
//                        [ptrs[7], ptrs[8]) ASCII names, [ptrs[8], ptrs[9]) UTF-16 names,
//                        [ptrs[9], ptrs[10]) 16-byte-element table (type 44).
//   trailing table   ptrs[10]: u32 count C, u32 pad == 0, u64 selfPtr == tbl+16 (41,880/41,880),
//                        C * 16 B {u32 classHash(UTF-16 murmur), u32 meta, u64 cellPtr},
//                        cell array at cellsAt = tbl+16+16C: {f32 start, u32 length}.
//                        meta = (windowCount << 16) | low16, where low16 is the entry index in
//                        21,669/21,791 blocks, a single shared constant in 92 and mixed in 30.
//                        cellPtr(i) = cellsAt + 8 * sum(windowCount[j] for j < i) for every entry
//                        with windowCount > 0 (41,880/41,880 blocks); a windowCount of 0 points AT
//                        the array end (112 entries in 106 blocks) and owns no cell.
//   record array     recordsAt = align16(cellsAt + 8*sum(windowCount)) on the ABSOLUTE file offset:
//                        (nTracks-1) * 28 B, each starting with u32 0xFFFFFFFF  41,880/41,880.
//                        Then padded to 8; the rest of the block is unread slack.
//
// The 0xFFFFFFFF word that older notes call a "terminator sentinel" is the first u32 of the FIRST
// 28-byte record, not a sentinel: the record array is exactly (nTracks-1) long, NOT C long.
// The two readings coincide only when C == nTracks-1 (always true for C > 0 in this corpus, which
// is why a C-based census could not tell them apart) or when the cell array ends on a 16 boundary
// and C is 0.  Measured: 16,061 blocks with C != nTracks-1 all have run == nTracks-1, none has C.
//
// Usage
//   node clip-track-add.mjs check    <motlist> [--slot=N] [--clip=i] [--pad=16] [--json]
//   node clip-track-add.mjs rebuild  <in> [<out>|--all] [--slot=N] [--clip=i]
//   node clip-track-add.mjs add      <in> <out> --slot=N [--clip=i] [--class=NAME]
//                                    [--donor=<motlist>] [--donor-slot=N] [--donor-clip=i]
//                                    [--donor-track=j] [--window=a:b | --windows=a:b,c:d]
//                                    [--json] [--no-motsim]
//   node clip-track-add.mjs selftest <motlist> --slot=N [--clip=i]
//   node clip-track-add.mjs corpus   <motlist...> [--pad=16|8|4|32|none] [--json]
//
// Controls enforced by the tool itself:
//   1. `rebuild` with no insert must reproduce the input BYTE FOR BYTE (exit 1 otherwise).
//   2. `selftest` corrupts the cell alignment / record tag / cellPtr / meta in the produced file and
//      requires `parseClipStrict` to reject each variant; if any variant passes, exit 1.
//   3. `add` re-parses the output, diffs every decoded field of every existing clip against the
//      input, asserts the file-length delta and the byte-diff set, and runs `newem/motsim.mjs`.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { murmur3, loadNames, decodeClip, fieldMap, resolveClipRegion } from "./clip-edit.mjs";
import { simulate } from "./newem/motsim.mjs";

// ---------------------------------------------------------------------------
// layout constants — the cell-array end rule is a PARAMETER on purpose: `--pad=N` swaps the
// alignment hypothesis for check/rebuild/corpus/selftest without touching any other code, so a
// corpus review that overturns it is a one-line change.
// ---------------------------------------------------------------------------
export const LAYOUT = {
  blockHeaderSize: 64,
  trackStride: 40,
  keyStride: 72,
  paramStride: 32,
  entryStride: 16,
  cellStride: 8,
  recordStride: 28,
  recordTag: 0xffffffff,
  recordPadAlign: 8,
  blockAlign: 16,
  cellAlign: 16,      // pad from the end of the cell array to the record array
  cellRule: "dense",  // "dense" = cellPtr(i) == cellsAt + 8*sum(win[j], j<i); "pointer" = any in-range
};

const CLIP_MAGIC = 0x50494c43;
const CLIP_VERSION = 43;
const K_ASCII = new Set([12, 14]);                 // param value = ASCII pool byte offset
const K_UTF16 = new Set([13, 32, 34, 56]);         // param value = UTF-16 pool unit index
const K_T44 = 44;                                  // param value = index into the 16-byte table (not modelled)
const K_PLAIN = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 19, 22]);
const K_REFUSE_TYPE = new Set([33, 50]);           // in the loader's type predicate, semantics unknown
const PARAM_REFUSE_KIND = new Set([5, 7, 0x0c]);   // index into [sub+0x38] / [sub+0x40]

class Refuse extends Error {}
const refuse = (msg) => { throw new Refuse(msg); };

const align = (x, a) => Math.ceil(x / a) * a;
const hex = (v) => "0x" + (v >>> 0).toString(16);
const pad = (s, n) => String(s).padEnd(n);
const u16 = (b, o) => b.readUInt16LE(o);
const u32 = (b, o) => b.readUInt32LE(o);
const u64 = (b, o) => Number(b.readBigUInt64LE(o));
const f32 = (b, o) => b.readFloatLE(o);
const w32 = (b, o, v) => b.writeUInt32LE(v >>> 0, o);
const w64 = (b, o, v) => b.writeBigUInt64LE(BigInt(Math.round(v)), o);
const wf32 = (b, o, v) => b.writeFloatLE(v, o);
const asciiMurmur = (s) => murmur3(Buffer.from(s, "latin1"));
const utf16Murmur = (s) => murmur3(Buffer.from(s, "utf16le"));

function cstr(buf, at, end, enc) {
  let e = at;
  if (enc === "utf16le") { while (e + 1 < end && (buf[e] | buf[e + 1]) !== 0) e += 2; return buf.toString("utf16le", at, e); }
  while (e < end && buf[e] !== 0) e += 1;
  return buf.toString("latin1", at, e);
}

// ---------------------------------------------------------------------------
// file model: header, slot records, regions (a region = one clip-array value .. the next one)
// ---------------------------------------------------------------------------
export function readModel(buf) {
  if (buf.length < 64) refuse("file smaller than a motlist header");
  const version = u32(buf, 0), magic = u32(buf, 4);
  if (magic !== 0x74736c6d) refuse(`not a motlist: magic 0x${magic.toString(16)} (want "mlst")`);
  if (version !== 0x210) refuse(`version ${version} != 528; the loader rejects it (0x754b8d6)`);
  const tableOffset = u64(buf, 16), tailOffset = u64(buf, 24), nameOffset = u64(buf, 32), w40 = u64(buf, 40);
  const count = u32(buf, 48);
  if (tailOffset + count * 72 > buf.length) refuse(`slot table (tail ${tailOffset}, ${count} x 72) runs past EOF`);
  if (nameOffset + 2 > buf.length) refuse(`name offset ${nameOffset} outside the file`);
  const slots = [];
  for (let i = 0; i < count; i += 1) {
    const rec = tailOffset + i * 72;
    slots.push({
      index: i, rec, arr: u64(buf, rec), slotId: u32(buf, rec + 8),
      listHash: u32(buf, rec + 16), flags: u32(buf, rec + 20), K: buf[rec + 0x17],
    });
  }
  const tailTableEnd = tailOffset + count * 72;
  const arrs = [...new Set(slots.map((s) => s.arr).filter(Boolean))].sort((a, b) => a - b);
  const regions = new Map();
  arrs.forEach((a, k) => {
    const ceiling = k + 1 < arrs.length ? arrs[k + 1] : buf.length;
    regions.set(a, { start: a, ceiling, end: ceiling, slots: [], blocks: null, problems: [] });
  });
  for (const s of slots) if (s.arr) regions.get(s.arr).slots.push(s);
  for (const [a, r] of regions) {
    // region-level facts are recorded, not thrown: a file may legitimately contain a degenerate
    // region this writer refuses to touch, and the rest of the file stays verifiable.
    if (a % 8) r.problems.push(`clip array ${a} is not 8-aligned`);
    if (r.ceiling > buf.length) r.problems.push(`region ${a}..${r.ceiling} runs past EOF`);
    const K = r.slots.reduce((m, s) => Math.max(m, s.K), 0);
    const blocks = [];
    for (const s of r.slots) {
      for (let k = 0; k < s.K; k += 1) blocks.push(u64(buf, a + 8 * k));
    }
    const uniq = [...new Set(blocks)].sort((x, y) => x - y);
    // Bound r.end to the structural contentEnd of the region's owned blocks so zeroed interior holes
    // (left by clearSlotEvents on a non-EOF slot) or orphan donor tails are never swallowed as slack.
    // On synthetically corrupted blocks (e.g. selftest/corpus), fall back to r.ceiling so parseClipStrict
    // reports its exact block-level diagnostic.
    if (K > 0 && uniq.length === K && a % 8 === 0 && r.ceiling <= buf.length) {
      try {
        r.end = resolveClipRegion(buf, a, K, r.ceiling, tailTableEnd).extent;
      } catch {
        r.end = r.ceiling;
      }
    }
    for (const b of uniq) {
      if (b % 8) r.problems.push(`block ${b} is not 8-aligned`);
      if (b < a || b > r.end) r.problems.push(`block ${b} lies outside region ${a}..${r.end}`);
    }
    r.blocks = uniq;
    r.headerLen = uniq.length ? uniq[0] - a : null;
    if (uniq.length) {
      if (r.headerLen < 8 * K) r.problems.push(`clip array ${r.headerLen} B shorter than its ${K} K entries`);
      for (let o = a + 8 * K; o < Math.min(uniq[0], buf.length); o += 1) if (buf[o] !== 0) r.problems.push(`clip-array padding byte ${o} != 0`);
    }
  }
  return {
    version, tableOffset, tailOffset, nameOffset, w40, count, slots, regions,
    name: cstr(buf, nameOffset, buf.length, "utf16le"),
  };
}

/** End of the block that starts at `blockAt`: the next block of the same region, else the region end. */
function blockEndOf(region, blockAt) {
  const s = region.blocks;
  const i = s.indexOf(blockAt);
  return i + 1 < s.length ? s[i + 1] : region.end;
}

// ---------------------------------------------------------------------------
// strict parse of one clip block.  Every rule below is measured (see the report); a violation is a
// REFUSE because the writer would otherwise be guessing.
// ---------------------------------------------------------------------------
export function parseClipStrict(buf, blockAt, blockEnd, opts = {}) {
  const cellAlign = opts.cellAlign ?? LAYOUT.cellAlign;
  const cellRule = opts.cellRule ?? LAYOUT.cellRule;
  if (!(blockEnd > blockAt)) refuse(`block ${blockAt}: empty extent (end ${blockEnd})`);
  if (blockAt % 8) refuse(`block ${blockAt}: block start is not 8-aligned`);
  const sub = u64(buf, blockAt + 8);
  if (sub !== blockAt + LAYOUT.blockHeaderSize) refuse(`block ${blockAt}: sub ${sub} != block+${LAYOUT.blockHeaderSize} (header size not modelled)`);
  if (u32(buf, sub) !== CLIP_MAGIC) refuse(`block ${blockAt}: no CLIP magic at sub ${sub}`);
  if (u32(buf, sub + 4) !== CLIP_VERSION) refuse(`block ${blockAt}: CLIP version ${u32(buf, sub + 4)} != ${CLIP_VERSION}`);
  const frames = f32(buf, sub + 8);
  const nTracks = u32(buf, sub + 12), nKeys = u32(buf, sub + 16), nParams = u32(buf, sub + 20);
  const ptrs = Array.from({ length: 11 }, (_, k) => u64(buf, sub + 0x18 + 8 * k));
  if (ptrs[0] !== sub + 112) refuse(`block ${blockAt}: ptrs[0] ${ptrs[0]} != sub+112`);
  const trackTableLen = ptrs[1] - ptrs[0];
  if (trackTableLen % LAYOUT.trackStride) refuse(`block ${blockAt}: track table length ${trackTableLen} not a multiple of 40`);
  if (trackTableLen / LAYOUT.trackStride !== nTracks) refuse(`block ${blockAt}: nTracks ${nTracks} != (ptrs[1]-ptrs[0])/40`);
  const keyTableLen = ptrs[2] - ptrs[1];
  if (keyTableLen % LAYOUT.keyStride) refuse(`block ${blockAt}: key table length ${keyTableLen} not a multiple of 72`);
  if (keyTableLen / LAYOUT.keyStride !== nKeys) refuse(`block ${blockAt}: nKeys ${nKeys} != (ptrs[2]-ptrs[1])/72`);
  const paramTableLen = ptrs[3] - ptrs[2];
  if (paramTableLen % LAYOUT.paramStride) refuse(`block ${blockAt}: param table length ${paramTableLen} not a multiple of 32`);
  if (paramTableLen / LAYOUT.paramStride !== nParams) refuse(`block ${blockAt}: nParams ${nParams} != (ptrs[3]-ptrs[2])/32`);
  for (let k = 1; k < 11; k += 1) if (ptrs[k] < ptrs[k - 1]) refuse(`block ${blockAt}: ptrs[${k}] < ptrs[${k - 1}]`);
  for (let k = 0; k < 11; k += 1) if (ptrs[k] < blockAt || ptrs[k] > blockEnd) refuse(`block ${blockAt}: ptrs[${k}] ${ptrs[k]} outside [${blockAt},${blockEnd}]`);
  if (ptrs[10] + 16 > blockEnd) refuse(`block ${blockAt}: trailing table ${ptrs[10]} leaves no room inside the block`);

  const readAscii = (off) => {
    if (off >= ptrs[8] - ptrs[7]) refuse(`block ${blockAt}: ASCII offset ${off} outside the ${ptrs[8] - ptrs[7]} B pool`);
    return cstr(buf, ptrs[7] + off, ptrs[8], "latin1");
  };
  const readUtf16 = (unit) => {
    if (2 * unit >= ptrs[9] - ptrs[8]) refuse(`block ${blockAt}: UTF-16 unit ${unit} outside the ${ptrs[9] - ptrs[8]} B pool`);
    return cstr(buf, ptrs[8] + 2 * unit, ptrs[9], "utf16le");
  };

  const tracks = [];
  for (let t = 0; t < nTracks; t += 1) {
    const at = ptrs[0] + t * LAYOUT.trackStride;
    const childCount = u16(buf, at), leafKeys = u16(buf, at + 2);
    const w04 = u32(buf, at + 4), w14 = u32(buf, at + 0x14);
    if (w04 !== 0) refuse(`block ${blockAt} track ${t}: +0x04 = ${hex(w04)} != 0 (unmodelled word)`);
    if (w14 !== 0) refuse(`block ${blockAt} track ${t}: +0x14 = ${hex(w14)} != 0 (unmodelled word)`);
    const murmur = u32(buf, at + 8), hash = u32(buf, at + 12), nameOff = u32(buf, at + 16);
    tracks.push({
      index: t, at, childCount, leafKeys, murmur, hash, nameOff,
      childIndex: u64(buf, at + 0x18), firstKey: u64(buf, at + 0x20),
      cls: nameOff * 2 < ptrs[9] - ptrs[8] ? readUtf16(nameOff) : "",
    });
  }
  for (let t = 0; t < nTracks; t += 1) {
    const tr = tracks[t];
    if (tr.childCount > 0 && (tr.childIndex <= t || tr.childIndex + tr.childCount > nTracks)) {
      refuse(`block ${blockAt} track ${t}: child range [${tr.childIndex}..${tr.childIndex + tr.childCount - 1}] invalid or self-cyclic (nTracks=${nTracks})`);
    }
    const next = t + 1 < nTracks ? tracks[t + 1].firstKey : nKeys;
    if (tr.firstKey > next) refuse(`block ${blockAt}: track ${t} firstKey ${tr.firstKey} > next track's ${next}`);
    if (next > nKeys) refuse(`block ${blockAt}: track ${t} key span ends at ${next} > nKeys ${nKeys}`);
    tr.keySpan = [tr.firstKey, Math.max(tr.firstKey, next)];
  }

  const keys = [];
  for (let k = 0; k < nKeys; k += 1) {
    const at = ptrs[1] + k * LAYOUT.keyStride;
    const type = buf[at + 0x2d];
    keys.push({
      index: k, at, start: f32(buf, at), end: f32(buf, at + 4), murmur: u32(buf, at + 8),
      nameOff: u32(buf, at + 0x10), tblOff: u64(buf, at + 0x18), target: u64(buf, at + 0x20),
      count: u16(buf, at + 0x28), countHi: u16(buf, at + 0x2a), type,
      flags: buf[at + 0x2e], w30: u64(buf, at + 0x30), w38: u64(buf, at + 0x38),
      field: readAscii(u32(buf, at + 0x10)),
    });
  }
  const params = [];
  for (let k = 0; k < nParams; k += 1) {
    const at = ptrs[2] + k * LAYOUT.paramStride;
    params.push({ index: k, at, frame: f32(buf, at), kind: u32(buf, at + 8), value: u32(buf, at + 0x10) });
  }

  // ---- trailing table -----------------------------------------------------
  const tbl = ptrs[10];
  const C = u32(buf, tbl);
  if (C > 4095) refuse(`block ${blockAt}: trailing count ${C} implausible`);
  const selfPtr = u64(buf, tbl + 8);
  if (selfPtr !== tbl + 16) refuse(`block ${blockAt}: trailing selfPtr ${selfPtr} != tbl+16 (${tbl + 16})`);
  const entries = [];
  let sumWin = 0;
  for (let i = 0; i < C; i += 1) {
    const at = tbl + 16 + i * LAYOUT.entryStride;
    if (at + 16 > blockEnd) refuse(`block ${blockAt}: entry ${i} past the block end`);
    const classHash = u32(buf, at), meta = u32(buf, at + 4), cellPtr = u64(buf, at + 8);
    const win = meta >>> 16, ordinal = meta & 0xffff;
    entries.push({ index: i, at, classHash, meta, win, ordinal, cellPtr, sumBefore: sumWin });
    sumWin += win;
  }
  // meta low 16 bits: the RECORD identity (record i names track i+1) in 63,558/63,558 entries the identity test was
  // run on; that coincides with the table position in 21,669 / 21,791 blocks (every track carries an entry), reads as
  // a shared constant in 92 and as neither in 30. "identity" is the reading the write path below already uses, so a
  // block whose entries are distinct-but-not-positional must not be called undecidable.
  let loConvention = "none";
  if (entries.length) {
    const distinct = new Set(entries.map((e) => e.ordinal)).size === entries.length;
    if (entries.every((e) => e.ordinal === e.index)) loConvention = "ordinal";
    else if (entries.every((e) => e.ordinal === entries[0].ordinal)) loConvention = "shared";
    else if (distinct) loConvention = "identity";
    else loConvention = "mixed";
  }
  const cellsAt = tbl + 16 + C * LAYOUT.entryStride;
  const cells = [];
  for (let i = 0; i < sumWin; i += 1) {
    const at = cellsAt + i * LAYOUT.cellStride;
    if (at + 8 > blockEnd) refuse(`block ${blockAt}: cell ${i} past the block end`);
    cells.push({ index: i, at, start: f32(buf, at), len: u32(buf, at + 4) });
  }
  for (const e of entries) {
    const want = cellsAt + e.sumBefore * LAYOUT.cellStride;
    if (cellRule === "dense" && e.win > 0 && e.cellPtr !== want) {
      refuse(`block ${blockAt}: entry ${e.index} cellPtr ${e.cellPtr} != cellsAt+8*sum(win[<i]) = ${want}`);
    }
    // a window count of 0 points AT the array end (measured: 112 entries in 106 blocks), so the
    // upper bound is inclusive and such an entry owns no cell
    if (e.cellPtr < cellsAt || e.cellPtr > cellsAt + sumWin * LAYOUT.cellStride || (e.cellPtr - cellsAt) % 8) {
      refuse(`block ${blockAt}: entry ${e.index} cellPtr ${e.cellPtr} outside the ${sumWin}-cell array at ${cellsAt}`);
    }
  }
  const cellsEnd = cellsAt + sumWin * LAYOUT.cellStride;
  // recordsAt: the block header owns it at +0x10. Recomputed from cellsEnd it agrees on every seed block,
  // but blocks appended by slot-donor.mjs (align8(EOF), fixed 2026-11-08) keep a copy whose absolute base is
  // 8 off, so the header and the computed value disagree by 8 there. Bank100Layout 2026-11-08: 118/118 blocks
  // with a record array have a (nTracks-1)-long 0xFFFFFFFF run exactly at +0x10, and rewriting +0x10 to
  // align16(cellsEnd) is expressly WRONG -- the engine reads the header. So prefer the header and require it
  // to validate; fall back to the computed address only when the header does not describe a valid run.
  const computedRecordsAt = cellAlign ? align(cellsEnd, cellAlign) : cellsEnd;
  const hdrRecordsAt = Number(u64(buf, blockAt + 0x10));
  const nRecProbe = nTracks - 1;
  const runOk = (at) => {
    if (!Number.isFinite(at) || at < cellsEnd || at + nRecProbe * LAYOUT.recordStride > blockEnd) return false;
    for (let i = 0; i < nRecProbe; i += 1) if (u32(buf, at + i * LAYOUT.recordStride) !== LAYOUT.recordTag) return false;
    return true;
  };
  let recordsAt = computedRecordsAt;
  if (hdrRecordsAt !== computedRecordsAt && runOk(hdrRecordsAt)) recordsAt = hdrRecordsAt;
  else if (hdrRecordsAt !== computedRecordsAt && !runOk(computedRecordsAt) && nRecProbe > 0) {
    refuse(`block ${blockAt}: header recordsAt ${hdrRecordsAt} and computed ${computedRecordsAt} both fail the ${nRecProbe}-long 0xFFFFFFFF run check`);
  }
  const nRec = nTracks - 1;
  const records = [];
  for (let i = 0; i < nRec; i += 1) {
    const at = recordsAt + i * LAYOUT.recordStride;
    if (at + LAYOUT.recordStride > blockEnd) refuse(`block ${blockAt}: record ${i} of ${nRec} past the block end (${at + LAYOUT.recordStride} > ${blockEnd})`);
    const tag = u32(buf, at);
    if (tag !== LAYOUT.recordTag) refuse(`block ${blockAt}: record ${i} tag ${hex(tag)} != 0xffffffff at ${at}`);
    let payloadZero = true;
    for (let k = 4; k < LAYOUT.recordStride; k += 1) if (buf[at + k] !== 0) { payloadZero = false; break; }
    records.push({ index: i, at, tag, payloadZero });
  }
  const recordsEnd = recordsAt + nRec * LAYOUT.recordStride;
  if (recordsEnd > blockEnd) refuse(`block ${blockAt}: record array ends at ${recordsEnd} past the block end ${blockEnd}`);
  // the pad after the last record is 8-aligned, but the file may end inside it (vanilla: the last
  // block of a list ends at EOF, 4 mod 8), so the pad is clipped by the block end
  const contentEnd = Math.min(align(recordsEnd, LAYOUT.recordPadAlign), blockEnd);
  for (let o = cellsEnd; o < recordsAt; o += 1) if (buf[o] !== 0) refuse(`block ${blockAt}: cell-pad byte ${o} = ${buf[o]} != 0`);
  for (let o = recordsEnd; o < contentEnd; o += 1) if (buf[o] !== 0) refuse(`block ${blockAt}: record-pad byte ${o} = ${buf[o]} != 0`);

  // ---- block header words -------------------------------------------------
  const hdr = Array.from({ length: 8 }, (_, k) => u64(buf, blockAt + 8 * k));
  if (hdr[2] !== recordsAt) refuse(`block ${blockAt}: block+0x10 = ${hdr[2]} != recordsAt ${recordsAt}`);
  const countHi = Math.floor(hdr[3] / 4294967296);
  if (hdr[3] % 4294967296 !== 0) refuse(`block ${blockAt}: block+0x18 low word ${hdr[3] % 4294967296} != 0`);
  if (countHi !== nRec) refuse(`block ${blockAt}: block+0x18 high word ${countHi} != nTracks-1 = ${nRec}`);

  return {
    blockAt, blockEnd, blockLen: blockEnd - blockAt, sub, frames, nTracks, nKeys, nParams, ptrs,
    hdr, tracks, keys, params,
    pools: {
      auxAt: ptrs[3], asciiAt: ptrs[7], asciiLen: ptrs[8] - ptrs[7],
      utf16At: ptrs[8], utf16Len: ptrs[9] - ptrs[8], t44At: ptrs[9], t44Len: ptrs[10] - ptrs[9],
      caps: [3, 4, 5, 6, 7].map((k) => ptrs[k] - ptrs[3]),
    },
    ascii: Buffer.from(buf.subarray(ptrs[7], ptrs[8])),
    utf16: Buffer.from(buf.subarray(ptrs[8], ptrs[9])),
    trailing: {
      at: tbl, C, padHi: u32(buf, tbl + 4), entries, cellsAt, cells, sumWin, cellsEnd, recordsAt, records, recordsEnd, contentEnd, loConvention,
      // block-relative copies (the absolute values above are file offsets; geometry needs these)
      atRel: tbl - blockAt, cellsAtRel: cellsAt - blockAt, cellsEndRel: cellsEnd - blockAt,
      recordsAtRel: recordsAt - blockAt, contentEndRel: contentEnd - blockAt,
    },
    slack: blockEnd - contentEnd,
    readAscii, readUtf16,
  };
}

/**
 * Restore ONE invariant in the blocks a byte-copied span brings along: each CLIP block's trailing table self-pointer
 * (`u64@tbl+8`) must equal `tbl+16` (41,880/41,880 corpus blocks).
 *
 * Why a copy needs it: this module's layout addresses the table through the CLIP header's `ptrs[10]`
 * (`u64@sub+0x18+8*10`) and holds the self-pointer as a plain file offset. The loader model never relocates that
 * qword, so `motwrite.loaderSites()` has no site inside the table (measured 2026-11-08 on the em057_00 donor
 * 2:309: 13 relocation sites inside the block, 0 of them in `[tbl, tbl+16)`), and `slot-donor.mjs`'s value-range
 * scan cannot see it either: the donor's value IS the block's one-past-end, i.e. outside the half-open span that
 * scan shifts. A copy therefore keeps the donor's ABSOLUTE `tbl+16`, which points outside every smaller target
 * list (em057_00 100:110 <- 2:309: 0x573b90 = 5,716,880 B copied into the 2,232,176 B bank-100 list).
 *
 * The span is the region `slot-donor.mjs` copies: the clip array (its entries are absolute block addresses, the same
 * rule `readModel` applies to a target file) followed by the blocks. A slot record 0x10 above the array's first entry
 * is what makes this necessary: `blockAt` is not passed in, it is read back out of the copy.
 *
 * Nothing is guessed: a word is taken as a block pointer only when THIS module's invariants hold at its target
 * (`u64@blk+8 == blk + 64` and the CLIP magic/version at that header). A table that lies outside the copied span is
 * reported, never rewritten.
 * @returns {{blocks:number, fixed:{block:number,tbl:number,from:number,to:number}[], already:number, outside:{block:number,tbl:number}[]}}
 */
export function fixCopiedTrailingSelfPtr(buf, { spanAt, spanLen }) {
  const out = { blocks: 0, fixed: [], already: 0, outside: [] };
  if (!Number.isInteger(spanAt) || !(spanLen > 0)) return out;
  const spanEnd = spanAt + spanLen;
  for (let a = spanAt; a + 8 <= spanEnd; a += 8) {
    const blk = u64(buf, a);
    if (blk < a + 8 || blk + LAYOUT.blockHeaderSize + 112 > spanEnd) continue;
    const sub = blk + LAYOUT.blockHeaderSize;
    if (u64(buf, blk + 8) !== sub) continue;
    if (u32(buf, sub) !== CLIP_MAGIC || u32(buf, sub + 4) !== CLIP_VERSION) continue;
    out.blocks += 1;
    const tbl = u64(buf, sub + 0x18 + 8 * 10);                  // ptrs[10], per this module's layout
    if (tbl < sub || tbl + 16 > spanEnd || u32(buf, tbl) > 4095) { out.outside.push({ block: blk, tbl }); continue; }
    const from = u64(buf, tbl + 8);
    const to = tbl + 16;
    if (from === to) { out.already += 1; continue; }
    w64(buf, tbl + 8, to);
    out.fixed.push({ block: blk, tbl, from, to });
  }
  return out;
}

/** The key/param window of one track, plus the param span its keys cover. */
function trackWindow(clip, t) {
  const track = clip.tracks[t];
  const [ks, ke] = track.keySpan;
  let lo = Infinity, hi = -Infinity, any = false, pLo = Infinity, pHi = -Infinity;
  const covered = new Set();
  for (let k = ks; k < ke; k += 1) {
    const key = clip.keys[k];
    if (key.type === 19 || key.type === 22) continue;
    if (!key.count) continue;
    any = true;
    lo = Math.min(lo, key.start);
    hi = Math.max(hi, key.end);
    for (let j = 0; j < key.count; j += 1) { covered.add(key.target + j); pLo = Math.min(pLo, key.target + j); pHi = Math.max(pHi, key.target + j + 1); }
  }
  return {
    keySpan: [ks, ke], keyCount: ke - ks, window: any ? { start: lo, end: hi } : null,
    paramSpan: any ? [pLo, pHi] : null, covered,
  };
}

// ---------------------------------------------------------------------------
// pool arithmetic: find-or-append, so that appending never renumbers an existing string
// ---------------------------------------------------------------------------
function findAscii(pool, s) {
  const needle = Buffer.concat([Buffer.from(s, "latin1"), Buffer.from([0])]);
  for (let o = 0; o + needle.length <= pool.length; o += 1) {
    if (o > 0 && pool[o - 1] !== 0) continue;           // only accept a real string start
    if (pool.compare(needle, 0, needle.length, o, o + needle.length) === 0) return o;
  }
  return -1;
}
function findUtf16(pool, s) {
  const needle = Buffer.concat([Buffer.from(s, "utf16le"), Buffer.from([0, 0])]);
  for (let o = 0; o + needle.length <= pool.length; o += 2) {
    if (o > 0 && (pool[o - 2] | pool[o - 1]) !== 0) continue;
    if (pool.compare(needle, 0, needle.length, o, o + needle.length) === 0) return o / 2;
  }
  return -1;
}
class PoolAppender {
  constructor(pool, enc) { this.pool = Buffer.from(pool); this.encoder = enc; this.added = 0; }
  ensure(s) {
    const found = this.encoder === "utf16le" ? findUtf16(this.pool, s) : findAscii(this.pool, s);
    if (found >= 0) return found;
    const piece = Buffer.concat([Buffer.from(s, this.encoder), Buffer.from(this.encoder === "utf16le" ? [0, 0] : [0])]);
    if (this.encoder === "utf16le" && this.pool.length % 2) refuse(`UTF-16 pool length ${this.pool.length} is odd`);
    const at = this.encoder === "utf16le" ? this.pool.length / 2 : this.pool.length;
    this.pool = Buffer.concat([this.pool, piece]);
    return at;
  }
  finish() { // pad to 8 bytes so every following structure keeps its alignment
    const extra = (8 - (this.pool.length % 8)) % 8;
    if (extra) this.pool = Buffer.concat([this.pool, Buffer.alloc(extra)]);
    return this.pool;
  }
}

// ---------------------------------------------------------------------------
// donor extraction
// ---------------------------------------------------------------------------
export function extractTrack(clip, t) {
  const win = trackWindow(clip, t);
  const track = clip.tracks[t];
  if (!win.window) refuse(`donor track ${t} (${track.cls}) has no scalar keys: no window to reproduce`);
  const keyRecords = [];
  const paramRecords = [];
  const asciiRefs = new Set();
  const utf16Refs = new Set();
  const [pLo, pHi] = win.paramSpan;
  for (let k = win.keySpan[0]; k < win.keySpan[1]; k += 1) {
    const key = clip.keys[k];
    if (key.tblOff !== 0) refuse(`donor key ${k}: trailing offset ${key.tblOff} != 0 (per-key trailing cells are not modelled)`);
    if (key.w30 !== 0 || key.w38 !== 0) refuse(`donor key ${k}: +0x30/${key.w38} nonzero (aux table indices not modelled)`);
    if (key.flags & 4) refuse(`donor key ${k}: +0x2E bit 2 set (second pool branch not modelled)`);
    if (K_REFUSE_TYPE.has(key.type)) refuse(`donor key ${k}: typeId ${key.type} has no modelled param semantics`);
    if (!K_PLAIN.has(key.type) && !K_ASCII.has(key.type) && !K_UTF16.has(key.type) && key.type !== K_T44) refuse(`donor key ${k}: unknown typeId ${key.type}`);
    if (key.type === K_T44) refuse(`donor key ${k}: typeId 44 indexes the 16-byte table at [sub+0x60], not modelled`);
    asciiRefs.add(clip.readAscii(key.nameOff));
    if (K_ASCII.has(key.type)) for (let j = 0; j < key.count; j += 1) asciiRefs.add(clip.readAscii(clip.params[key.target + j].value));
    if (K_UTF16.has(key.type)) for (let j = 0; j < key.count; j += 1) utf16Refs.add(clip.readUtf16(clip.params[key.target + j].value));
    if (key.type === 19 || key.type === 22) {
      if (key.target < win.keySpan[0] || key.target + key.count > win.keySpan[1]) refuse(`donor key ${k}: container target ${key.target}..${key.target + key.count} outside the track's key span [${win.keySpan}]`);
    } else if (key.count) {
      if (key.target < pLo || key.target + key.count > pHi) refuse(`donor key ${k}: param run ${key.target}..${key.target + key.count} outside the track's param span [${pLo},${pHi})`);
    }
    keyRecords.push({ src: Buffer.from(clipBufOf(clip).subarray(key.at, key.at + LAYOUT.keyStride)), key });
  }
  for (let p = pLo; p < pHi; p += 1) {
    const param = clip.params[p];
    if (PARAM_REFUSE_KIND.has(param.kind)) refuse(`donor param ${p}: kind ${param.kind} indexes an auxiliary table, not modelled`);
    paramRecords.push({ src: Buffer.from(clipBufOf(clip).subarray(param.at, param.at + LAYOUT.paramStride)), param });
  }
  return {
    track, win, keyRecords, paramRecords, asciiRefs: [...asciiRefs], utf16Refs: [...utf16Refs],
    trackBytes: Buffer.from(clipBufOf(clip).subarray(track.at, track.at + LAYOUT.trackStride)),
    pBase: pLo, pCount: pHi - pLo,
  };
}
// clip objects carry no buffer; remember it on the object so extractTrack can slice records
function clipBufOf(clip) {
  if (!clip.__buf) refuse("internal: clip buffer not attached");
  return clip.__buf;
}

/** Locate the donor clip and the track of the requested class inside it. */
export function findDonorClip(buf, model, { slotId, clipIndex = 0 }) {
  const slot = model.slots.find((s) => s.slotId === slotId);
  if (!slot) refuse(`donor slot ${slotId} not found (have ${model.slots.map((s) => s.slotId).join(",")})`);
  if (!slot.arr) refuse(`donor slot ${slotId} has no clip block`);
  const region = model.regions.get(slot.arr);
  const blocks = KArrayBlocks(buf, slot, region);
  const blockAt = blocks[clipIndex];
  if (blockAt === undefined) refuse(`donor slot ${slotId} has ${blocks.length} clip(s), clip ${clipIndex} requested`);
  const clip = parseClipStrict(buf, blockAt, blockEndOf(region, blockAt));
  clip.__buf = buf;
  return clip;
}

function KArrayBlocks(buf, slot, region) {
  const out = [];
  for (let k = 0; k < slot.K; k += 1) out.push(u64(buf, slot.arr + 8 * k));
  return out;
}

// ---------------------------------------------------------------------------
// planning
// ---------------------------------------------------------------------------
export function planInsert(buf, model, opts) {
  const slot = model.slots.find((s) => s.slotId === opts.slotId);
  if (!slot) refuse(`slot ${opts.slotId} not found (have ${model.slots.map((s) => s.slotId).join(",")})`);
  if (!slot.arr) refuse(`slot ${opts.slotId} has no clip block; this writer only grows an existing block`);
  if (slot.K < 1) refuse(`slot ${opts.slotId}: K = ${slot.K} with a block pointer`);
  const region = model.regions.get(slot.arr);
  const blocks = KArrayBlocks(buf, slot, region);
  if (!blocks.every((v, i) => i === 0 || v > blocks[i - 1])) refuse(`slot ${opts.slotId}: K-array blocks are not strictly increasing (${blocks.join(",")})`);
  const clipIndex = opts.clipIndex ?? 0;
  const blockAt = blocks[clipIndex];
  if (blockAt === undefined) refuse(`slot ${opts.slotId} has ${blocks.length} clip(s), clip ${clipIndex} requested`);
  const target = parseClipStrict(buf, blockAt, blockEndOf(region, blockAt));
  target.__buf = buf;

  // ---- donor file ----
  const donorBuf = opts.donorFile ? fs.readFileSync(opts.donorFile) : buf;
  const donorModel = opts.donorFile ? readModel(donorBuf) : model;
  const donorSlotId0 = opts.donorSlot ?? opts.slotId;
  const donorClipIndex0 = opts.donorClip ?? 0;
  let donorSlotId = donorSlotId0, donorClipIndex = donorClipIndex0;
  let donorClip;
  if (opts.donorSlot !== undefined || opts.donorTrack !== undefined || opts.className === null) {
    donorClip = findDonorClip(donorBuf, donorModel, { slotId: donorSlotId, clipIndex: donorClipIndex });
  }

  // ---- class identity ----
  let className = opts.className ?? null;
  const names = loadNames();
  if (!className && opts.donorTrack !== undefined) {
    className = donorClip.tracks.find((t) => t.index === opts.donorTrack)?.cls ?? null;
    if (!className) refuse(`donor track ${opts.donorTrack} has no name in the UTF-16 pool`);
  }
  if (!className) refuse("no --class given and no donor track index given: cannot name the new track's class");
  const classAscii = asciiMurmur(className);
  const classHash = utf16Murmur(className);
  if (!names.ok) refuse("RSZ dump unreadable: cannot verify the class name");
  if (names.typeByMurmur.get(classAscii) !== className) {
    refuse(`class "${className}" does not round-trip through the RSZ dump (murmur ${hex(classAscii)} -> ${names.typeByMurmur.get(classAscii)})`);
  }
  if (className.startsWith("snow.wwise.")) refuse(`class "${className}" is a sound track: sound tracks carry no trailing-table entry, and this writer only models event tracks`);

  // ---- donor clip: explicit slot, else the target clip, else the first clip in the file that has
  //      a leaf track of this class (deterministic: slot order, then clip order) ----
  if (!donorClip) {
    if (target.tracks.some((t) => t.murmur === classAscii && t.childCount === 0)) donorClip = target;
    else {
      for (const s of donorModel.slots) {
        if (!s.arr || s.K < 1) continue;
        const r = donorModel.regions.get(s.arr);
        for (let k = 0; k < s.K && !donorClip; k += 1) {
          const b = u64(donorBuf, s.arr + 8 * k);
          let c;
          try { c = parseClipStrict(donorBuf, b, blockEndOf(r, b)); } catch { continue; }
          c.__buf = donorBuf;
          if (c.tracks.some((t) => t.murmur === classAscii && t.childCount === 0)) { donorClip = c; donorSlotId = s.slotId; donorClipIndex = k; }
        }
        if (donorClip) break;
      }
    }
    if (!donorClip) refuse(`no clip in ${opts.donorFile ? path.basename(opts.donorFile) : "the input file"} carries a leaf track of class ${className}; pass --donor=<motlist>, --donor-slot=N or --donor-track=j`);
  }
  let donorTrack = opts.donorTrack;
  if (donorTrack === undefined) {
    donorTrack = donorClip.tracks.findIndex((t) => t.murmur === classAscii && t.childCount === 0);
    if (donorTrack < 0) refuse(`donor slot ${opts.donorSlot ?? opts.slotId} clip ${opts.donorClip ?? 0} has no leaf track of class ${className}`);
  }
  const donor = extractTrack(donorClip, donorTrack);
  if (donor.track.murmur !== classAscii || donor.track.hash !== classHash) {
    refuse(`donor track ${donorTrack} class mismatch: murmur ${hex(donor.track.murmur)}/${hex(donor.track.hash)} vs ${hex(classAscii)}/${hex(classHash)}`);
  }
  if (donor.track.childCount !== 0) refuse(`donor track ${donorTrack} has ${donor.track.childCount} child tracks; only leaf tracks are modelled`);
  // Verify exact CLIP key-tree partition (supports 1-level and nested multi-child container keys such as CreateEmShell*Track)
  {
    const spanLen = donor.keyRecords.length;
    const owned = new Uint8Array(spanLen);
    for (let i = 0; i < donor.track.leafKeys; i += 1) owned[i] += 1;
    for (const r of donor.keyRecords) {
      if (r.key.type === 19 || r.key.type === 22) {
        const relTarget = r.key.target - donor.win.keySpan[0];
        if (relTarget < donor.track.leafKeys || relTarget + r.key.count > spanLen) {
          refuse(`donor track ${donorTrack}: container span [${relTarget}..${relTarget + r.key.count}) outside [${donor.track.leafKeys}..${spanLen})`);
        }
        for (let j = 0; j < r.key.count; j += 1) owned[relTarget + j] += 1;
      }
    }
    for (let i = 0; i < spanLen; i += 1) {
      if (owned[i] !== 1) {
        refuse(`donor track ${donorTrack}: key tree partition mismatch at relKey=${i} (owned=${owned[i]}, leafKeys=${donor.track.leafKeys}, span=${spanLen})`);
      }
    }
  }

  // ---- target pools ----
  const asc = new PoolAppender(target.ascii, "latin1");
  const ut16 = new PoolAppender(target.utf16, "utf16le");
  const newNameOff = ut16.ensure(className);
  const asciiMap = new Map();
  for (const s of donor.asciiRefs) asciiMap.set(s, asc.ensure(s));
  for (const s of opts.extraAscii || []) if (s) asciiMap.set(s, asc.ensure(s));
  const utf16Map = new Map();
  for (const s of donor.utf16Refs) utf16Map.set(s, ut16.ensure(s));
  const newAscii = asc.finish();
  const newUtf16 = ut16.finish();
  if (newAscii.length > 0x10000) refuse("ASCII pool would exceed 64 KiB (offsets are u32, but nothing measured uses >64 KiB)");

  // ---- new records, with every index re-based ----
  const newTrackBytes = Buffer.from(donor.trackBytes);
  newTrackBytes.writeUInt16LE(0, 0);                              // child count: leaf
  newTrackBytes.writeUInt16LE(donor.track.leafKeys, 2);            // walked key count
  w32(newTrackBytes, 0x10, newNameOff);                            // class name, UTF-16 code units
  w64(newTrackBytes, 0x18, 0);                                     // no children
  w64(newTrackBytes, 0x20, target.nKeys);                          // first key index
  const keyBase = target.nKeys;
  const paramBase = target.nParams;
  const newKeyBytes = [];
  for (const { src, key } of donor.keyRecords) {
    const out = Buffer.from(src);
    w32(out, 0x10, asciiMap.get(donorClip.readAscii(key.nameOff)));
    if (key.type === 19 || key.type === 22) w64(out, 0x20, keyBase + (key.target - donor.win.keySpan[0]));
    else w64(out, 0x20, paramBase + (key.target - donor.pBase));
    newKeyBytes.push(out);
  }
  const newParamBytes = [];
  for (const { src, param } of donor.paramRecords) {
    const out = Buffer.from(src);
    const key = donor.keyRecords.find((r) => r.key.target <= param.index && param.index < r.key.target + r.key.count && !(r.key.type === 19 || r.key.type === 22));
    if (key && K_ASCII.has(key.key.type)) w32(out, 0x10, asciiMap.get(donorClip.readAscii(param.value)));
    if (key && K_UTF16.has(key.key.type)) w32(out, 0x10, utf16Map.get(donorClip.readUtf16(param.value)));
    if (!key && param.kind !== 0 && param.kind !== 1 && param.kind !== 2 && param.kind !== 3 && param.kind !== 4 && param.kind !== 6) {
      refuse(`donor param ${param.index}: kind ${param.kind} is not covered by any key of the track`);
    }
    newParamBytes.push(out);
  }

  // ---- windows / cells ----
  let windows;
  if (opts.windows && opts.windows.length) windows = opts.windows;
  else if (opts.window) windows = [opts.window];
  else windows = [{ start: donor.win.window.start, len: Math.round(donor.win.window.end - donor.win.window.start + 1) }];
  for (const w of windows) {
    if (!(w.len >= 1)) refuse(`window ${w.start}+${w.len}: length must be >= 1`);
    if (w.start < 0) refuse(`window start ${w.start} < 0`);
  }
  for (let i = 1; i < windows.length; i += 1) if (windows[i].start < windows[i - 1].start) refuse("--windows must be in ascending start order");
  const trackWin = donor.win.window;
  const wantedLen = Math.round(trackWin.end - trackWin.start + 1);
  const sameWindow = windows.length === 1 && Math.abs(windows[0].start - trackWin.start) < 1e-6 && windows[0].len === wantedLen;
  if (!sameWindow && !opts.window && !opts.windows) refuse("internal: default window disagrees with the copied key window");
  // an empty-marker clip (frames = -1) has no duration to place a window in; vanilla has no
  // precedent for an event track there
  if (target.frames < 0) refuse(`slot ${opts.slotId} clip ${clipIndex}: frames = ${target.frames} (empty-marker clip), no duration to place an event window in`);
  const lastEnd = Math.max(...windows.map((w) => w.start + w.len - 1));
  if (lastEnd > target.frames) {
    refuse(`window end ${lastEnd} exceeds the target clip's ${target.frames} frames (donor window [${trackWin.start},${trackWin.end}])`);
  }
  const warnings = [];
  if (!sameWindow) {
    warnings.push(`cell window ${JSON.stringify(windows)} differs from the copied track's key window [${trackWin.start},${trackWin.end}] (len ${wantedLen}); the track fires where its keys say`);
  }

  const edit = {
    className, classAscii, classHash,
    trackBytes: newTrackBytes, keyBytes: newKeyBytes, paramBytes: newParamBytes,
    asciiBytes: newAscii, utf16Bytes: newUtf16,
    windows, winCount: windows.length, lo16: null,
    donorSlot: donorSlotId, donorClip: donorClipIndex, donorTrack,
    donorWindow: trackWin, sameWindow, warnings,
  };
  // meta low 16 bits = the RECORD index of the track (identity), not the entry's position in the table.
  // Lo16Ordinal 2026-11-08: 63,558/63,558 entries satisfy entry.classHash == tracks[lo16+1].hash, and the blocks
  // that distinguish the two readings (a track left out of the table) follow identity. So every branch below
  // writes the NEW track's own record index, tracks.length-1. The old code copied "the table's convention",
  // which silently produced a DUPLICATE identity whenever the block had holes (C=0 blocks, and the C==1 blocks
  // whose single value made an all-equal test pass trivially).
  const newOrdinal = Math.max(0, target.tracks.length - 1);
  const tEntries = target.trailing.entries;
  if (tEntries.length === 0) {
    edit.lo16 = newOrdinal;
    warnings.push(`the target block has no trailing entry to copy from; wrote the new track's own record index ${newOrdinal} (identity: record i pairs with track i+1) -- Lo16Ordinal 2026-11-08 replaced the previous 0, which named track 1`);
  } else if (target.trailing.loConvention === "ordinal") {
    // The appended track sits at index `tracks.length`, and record i pairs with track i+1, so its ordinal is
    // tracks.length - 1. That equals C only when EVERY non-Root track carries an entry; a block whose last
    // track(s) have no window has C < nTracks-1, and C would then name an existing track instead of the new
    // one (PayloadSema 2026-11-08: C == nTracks-1 in 25,819 of 41,880 blocks; 88,306 of 151,864 records carry
    // no entry). A gap in the MIDDLE still lands in the "mixed" branch below and is refused.
    edit.lo16 = newOrdinal;
  } else if (target.trailing.loConvention === "shared") {
    // Two populations hide behind "all entries carry the same low half":
    //   C == 1 - the test passes trivially and the single value IS that entry's ordinal, so the new track's
    //            own identity is the consistent value (all 92 such blocks in the corpus are C=1);
    //   C > 1  - identities are unique, so a repeated low half cannot be an identity mapping: this block uses
    //            the field for something we have not decoded. Substituting tracks.length-1 there would write a
    //            value inconsistent with the block's own convention, so refuse instead of guessing (same
    //            reasoning as the non-zero-payload branch).
    if (tEntries.length > 1) {
      refuse(`block ${blockAt}: all ${tEntries.length} entries carry meta low half ${tEntries[0].ordinal}. Identities are unique, so this block does not use the field as a record ordinal; its meaning is [U] and substituting ${newOrdinal} would contradict the block's own convention`);
    }
    edit.lo16 = newOrdinal;
    warnings.push(`the target block's single entry carries meta low half ${tEntries[0].ordinal}; the all-equal test passes trivially at C=1, so wrote the new track's own record index ${newOrdinal} instead of duplicating that identity`);
  } else if (target.trailing.loConvention === "identity") {
    // Every existing entry names a different record, so the field is the identity the writer itself relies on
    // (63,558/63,558 entries: entry.classHash == tracks[lo16+1].hash). The new track's own record index is consistent
    // with that reading as long as it is not already taken; a collision means the block was not built this way and is
    // still refused below.
    if (tEntries.some((e) => e.ordinal === newOrdinal)) {
      refuse(`block ${blockAt}: the new track's record index ${newOrdinal} is already named by an existing trailing entry; this block's identities do not follow record order`);
    }
    edit.lo16 = newOrdinal;
  } else {
    refuse(`block ${blockAt}: the entries' meta low halves are neither the ordinal, a shared constant, nor distinct record identities (${tEntries.map((e) => e.ordinal).join(",")}); cannot derive the new entry's value`);
  }

  // ---- counts (address independent); the byte sizes are recomputed once the block is placed,
  // because the cell array pad is relative to an absolute file offset ----
  const geom = clipGeometry(target, edit, 0);
  if (target.trailing.padHi !== 0) refuse(`block ${blockAt}: trailing table u32@+4 = ${target.trailing.padHi} != 0 (admission check: 21,791/21,791 vanilla blocks have 0)`);
  if (!target.trailing.records.every((r) => r.payloadZero)) {
    // The record this writer appends is exactly [recordTag, 0,0,0,0,0,0] (payloadZero). If the block already
    // carries a record with that identical shape, appending another one is a byte-identical COPY of an existing
    // record with its provenance known - not an invented payload. Slots 92/97 each hold 3 empty records plus one
    // with a non-zero word; refusing them outright blocked 4 GU rows that the copy provably satisfies.
    const emptyRec = target.trailing.records.findIndex((r) => r.payloadZero);
    if (opts.allowEmptyRecord && emptyRec >= 0) {
      const nz = target.trailing.records.filter((r) => !r.payloadZero).length;
      warnings.push(`block ${blockAt}: ${nz} of ${target.trailing.records.length} records carry a non-zero payload; record ${emptyRec} is the empty pattern [${hex(LAYOUT.recordTag)},0,0,0,0,0,0] and the appended record is a byte-identical copy of it (--allow-empty-record)`);
    } else {
      refuse(`block ${blockAt}: the ${target.trailing.records.length} existing 28-byte records carry non-zero payload words (semantics [U]); not inventing a payload for the new record (pass --allow-empty-record to append a byte-identical copy of an existing empty record instead)`);
    }
  }
  if (target.trailing.entries.some((e) => e.win === 0)) {
    refuse(`block ${blockAt}: an existing entry has window count 0 (its cellPtr points at the array end); this block's cell accounting is not modelled for insertion`);
  }

  return {
    slotId: slot.slotId, slotRec: slot.rec, clipIndex, blockAt, region, target, edit, geom,
    oldBlockLen: target.blockLen,
    sharedWith: region.slots.filter((s) => s.arr === slot.arr && s.rec !== slot.rec).map((s) => s.slotId),
    declaredDelta: null,     // filled by applyPlan once the placement is known
  };
}

/** New block-internal geometry for a clip, optionally with an inserted track.
 *  `blockAbs` matters: the cell array is padded to a 16-BYTE ABSOLUTE FILE OFFSET (vanilla has
 *  9,466 blocks whose start is 8 mod 16, so block-relative alignment would be wrong there). */
export function clipGeometry(clip, edit, blockAbs = 0) {
  const nTracks = clip.nTracks + (edit ? 1 : 0);
  const nKeys = clip.nKeys + (edit ? edit.keyBytes.length : 0);
  const nParams = clip.nParams + (edit ? edit.paramBytes.length : 0);
  const auxLen = clip.ptrs[7] - clip.ptrs[3];
  const asciiLen = edit ? edit.asciiBytes.length : clip.pools.asciiLen;
  const utf16Len = edit ? edit.utf16Bytes.length : clip.pools.utf16Len;
  const t44Len = clip.pools.t44Len;
  const C = clip.trailing.C + (edit ? 1 : 0);
  const sumWin = clip.trailing.sumWin + (edit ? edit.winCount : 0);
  const rel = LAYOUT.blockHeaderSize;
  const subRel = rel;
  const trackRel = subRel + 112;
  const keyRel = trackRel + nTracks * LAYOUT.trackStride;
  const paramRel = keyRel + nKeys * LAYOUT.keyStride;
  const poolRel = paramRel + nParams * LAYOUT.paramStride;
  const t44Rel = poolRel + auxLen + asciiLen + utf16Len;
  const tblRel = t44Rel + t44Len;
  const entriesRel = tblRel + 16;
  const cellsRel = entriesRel + C * LAYOUT.entryStride;
  const cellsEnd = cellsRel + sumWin * LAYOUT.cellStride;
  const recordsAt = LAYOUT.cellAlign
    ? align(blockAbs + cellsEnd, LAYOUT.cellAlign) - blockAbs
    : cellsEnd;
  const recordsEnd = recordsAt + (nTracks - 1) * LAYOUT.recordStride;
  const contentEnd = align(blockAbs + recordsEnd, LAYOUT.recordPadAlign) - blockAbs;
  return {
    nTracks, nKeys, nParams, auxLen, asciiLen, utf16Len, t44Len, C, sumWin,
    subRel, trackRel, keyRel, paramRel, poolRel, t44Rel, tblRel, entriesRel, cellsRel, cellsEnd,
    recordsAt, recordsEnd, contentEnd,
  };
}

// ---------------------------------------------------------------------------
// region rebuild: every byte either comes from the old region or is new; with no insert and the
// same base the result must equal the old bytes exactly (control 1).
// ---------------------------------------------------------------------------
export function rebuildRegion(buf, region, plan, newBase, geometry = null) {
  const K = region.blocks.length;
  const clips = region.blocks.map((b) => {
    const c = parseClipStrict(buf, b, blockEndOf(region, b), geometry?.parseOpts ?? {});
    c.__buf = buf;
    return c;
  });
  const editIndex = plan ? plan.clipIndex : -1;
  const hdrLen = region.headerLen ?? 8 * K;
  // Lay the blocks out in K-array order. Each block's ABSOLUTE address is needed before its own
  // geometry, because the cell array is padded to a 16-byte absolute offset; the address only
  // depends on the lengths of the blocks before it, so one forward pass suffices.
  const geoms = new Array(K), lens = new Array(K), blockAddrs = new Array(K), copyOldSlack = new Array(K).fill(true);
  let off = hdrLen;
  for (let i = 0; i < K; i += 1) {
    blockAddrs[i] = newBase + off;
    if (i === editIndex) {
      geoms[i] = clipGeometry(clips[i], plan.edit, blockAddrs[i]);
      const slackBuf = clips[i].__buf.subarray(clips[i].trailing.contentEnd, clips[i].trailing.contentEnd + clips[i].slack);
      const isZeroAlignPad = i + 1 < K && clips[i].slack < LAYOUT.blockAlign && slackBuf.every((x) => x === 0);
      if (isZeroAlignPad) {
        // Preserve the next block's required mod-16 alignment so untouched subsequent blocks
        // in the same K-array keep their measured cell->record pad (including 8-off slot-donor copies).
        const nextBlock = clips[i + 1];
        const origMod = nextBlock.blockAt % LAYOUT.blockAlign;
        const altMod = (origMod + 8) % LAYOUT.blockAlign;
        const probeOrig = clipGeometry(nextBlock, null, origMod).contentEnd + nextBlock.slack === nextBlock.blockLen;
        const nextWantMod = probeOrig ? origMod : altMod;
        const endNow = blockAddrs[i] + geoms[i].contentEnd;
        const pad = (nextWantMod - (endNow % LAYOUT.blockAlign) + LAYOUT.blockAlign) % LAYOUT.blockAlign;
        lens[i] = geoms[i].contentEnd + pad;
        copyOldSlack[i] = false;
      } else {
        lens[i] = geoms[i].contentEnd + clips[i].slack;
      }
    } else {
      geoms[i] = clipGeometry(clips[i], null, blockAddrs[i]);
      // untouched clips must reproduce the length they were measured with, otherwise the layout
      // model has a side effect and the zero-change control would have to be trusted blindly
      lens[i] = clips[i].blockLen;
      const want = geoms[i].contentEnd + clips[i].slack;
      if (want !== lens[i]) {
        // the only legitimate difference: the list ends inside the 8-byte pad after the record array
        const truncated = clips[i].slack === 0
          && clips[i].trailing.contentEndRel === lens[i]
          && want - lens[i] < LAYOUT.recordPadAlign
          && geoms[i].recordsEnd === lens[i];
        if (!truncated) {
          refuse(`block ${blockAddrs[i]}: recomputed length ${want} != measured ${lens[i]} (records end at absolute ${blockAddrs[i] + geoms[i].recordsEnd})`);
        }
      }
    }
    off += lens[i];
  }
  const total = hdrLen + lens.reduce((a, b) => a + b, 0);
  const out = Buffer.alloc(total);
  for (let i = 0; i < K; i += 1) w64(out, 8 * i, blockAddrs[i]);
  for (let i = 0; i < K; i += 1) writeClip(out, newBase, blockAddrs[i] - newBase, clips[i], i === editIndex ? plan.edit : null, geoms[i], region, copyOldSlack[i]);
  const growth = editIndex >= 0 ? lens[editIndex] - clips[editIndex].blockLen : 0;
  return { bytes: out, blockAddrs, growth };
}

function writeClip(out, base, rel, clip, edit, geom, region, copySlack = true) {
  const delta = base - region.start;              // how far every in-region pointer moves
  const shiftIfInside = (v) => (v >= region.start && v < region.end ? v + delta : v);

  // block header (64 B): three loader-relocated words, the rest copied (shifted only if they point
  // into the region, which no measured block does)
  const hdrBytes = Buffer.from(clip.__buf.subarray(clip.blockAt, clip.blockAt + LAYOUT.blockHeaderSize));
  for (let k = 0; k < LAYOUT.blockHeaderSize / 8; k += 1) {
    if (k === 0 || k === 1 || k === 2) continue;
    const v = u64(hdrBytes, 8 * k);
    const s = shiftIfInside(v);
    if (s !== v) w64(hdrBytes, 8 * k, s);
  }
  w64(hdrBytes, 0, shiftIfInside(clip.hdr[0]));
  w64(hdrBytes, 8, base + rel + geom.subRel);
  w64(hdrBytes, 16, base + rel + geom.recordsAt);
  w64(hdrBytes, 24, (geom.nTracks - 1) * 4294967296);   // (nTracks-1) << 32, low word 0
  hdrBytes.copy(out, rel);

  // CLIP header
  const subRel = rel + geom.subRel;
  Buffer.from(clip.__buf.subarray(clip.sub, clip.sub + 24)).copy(out, subRel);
  w32(out, subRel + 12, geom.nTracks);
  w32(out, subRel + 16, geom.nKeys);
  w32(out, subRel + 20, geom.nParams);
  const ptr = (k, v) => w64(out, subRel + 0x18 + 8 * k, v);
  // ptrs[3..7] keep their offsets from the pool base; ptrs[8..10] move with the appended pools.
  // All of these are BLOCK-relative; `base + rel + x` converts to an absolute file offset.
  const blockOf = (x) => base + rel + x;
  for (let k = 3; k <= 7; k += 1) ptr(k, blockOf(geom.poolRel + clip.pools.caps[k - 3]));
  const asciiRel = geom.poolRel + geom.auxLen;
  const utf16Rel = asciiRel + geom.asciiLen;
  const t44Rel = utf16Rel + geom.utf16Len;
  ptr(7, blockOf(asciiRel));
  ptr(8, blockOf(utf16Rel));
  ptr(9, blockOf(t44Rel));
  ptr(10, blockOf(geom.tblRel));
  ptr(0, blockOf(geom.trackRel));
  ptr(1, blockOf(geom.keyRel));
  ptr(2, blockOf(geom.paramRel));

  // track table
  clip.__buf.copy(out, rel + geom.trackRel, clip.ptrs[0], clip.ptrs[0] + clip.nTracks * LAYOUT.trackStride);
  if (edit) {
    const tb = Buffer.from(edit.trackBytes);
    const root = out.subarray(rel + geom.trackRel, rel + geom.trackRel + LAYOUT.trackStride);
    root.writeUInt16LE(clip.tracks[0].childCount + 1, 0);            // Root: one more child
    if (clip.tracks[0].childCount === 0) root.writeBigUInt64LE(1n, 0x18); // first child is track 1, never Root (0)
    tb.copy(out, rel + geom.trackRel + clip.nTracks * LAYOUT.trackStride);
  }
  // key table
  clip.__buf.copy(out, rel + geom.keyRel, clip.ptrs[1], clip.ptrs[1] + clip.nKeys * LAYOUT.keyStride);
  if (edit) edit.keyBytes.forEach((b, i) => b.copy(out, rel + geom.keyRel + (clip.nKeys + i) * LAYOUT.keyStride));
  // param table
  clip.__buf.copy(out, rel + geom.paramRel, clip.ptrs[2], clip.ptrs[2] + clip.nParams * LAYOUT.paramStride);
  if (edit) edit.paramBytes.forEach((b, i) => b.copy(out, rel + geom.paramRel + (clip.nParams + i) * LAYOUT.paramStride));
  // pools
  clip.__buf.copy(out, rel + geom.poolRel, clip.ptrs[3], clip.ptrs[7]);                 // aux
  (edit ? edit.asciiBytes : clip.ascii).copy(out, rel + asciiRel);
  (edit ? edit.utf16Bytes : clip.utf16).copy(out, rel + utf16Rel);
  clip.__buf.copy(out, rel + t44Rel, clip.ptrs[9], clip.ptrs[10]);                       // type-44 table

  // trailing table
  const tblRel = rel + geom.tblRel;
  w32(out, tblRel, geom.C);
  w32(out, tblRel + 4, clip.trailing.padHi);
  w64(out, tblRel + 8, base + tblRel + 16);
  const cellsAt = base + rel + geom.cellsRel;
  clip.trailing.entries.forEach((e, i) => {
    const at = rel + geom.entriesRel + i * LAYOUT.entryStride;
    w32(out, at, e.classHash);
    w32(out, at + 4, e.meta);
    w64(out, at + 8, cellsAt + e.sumBefore * LAYOUT.cellStride);
  });
  if (edit) {
    const i = clip.trailing.C;
    const at = rel + geom.entriesRel + i * LAYOUT.entryStride;
    w32(out, at, edit.classHash);
    w32(out, at + 4, ((edit.winCount & 0xffff) << 16) | (edit.lo16 & 0xffff));
    w64(out, at + 8, cellsAt + clip.trailing.sumWin * LAYOUT.cellStride);
  }
  // cells
  clip.trailing.cells.forEach((c, i) => {
    const at = rel + geom.cellsRel + i * LAYOUT.cellStride;
    wf32(out, at, c.start);
    w32(out, at + 4, c.len);
  });
  if (edit) {
    let at = rel + geom.cellsRel + clip.trailing.sumWin * LAYOUT.cellStride;
    for (const w of edit.windows) { wf32(out, at, w.start); w32(out, at + 4, w.len); at += LAYOUT.cellStride; }
  }
  // record array (28 B per non-root track) + trailing slack
  const recRel = rel + geom.recordsAt;
  clip.__buf.copy(out, recRel, clip.trailing.recordsAt, clip.trailing.recordsAt + (clip.nTracks - 1) * LAYOUT.recordStride);
  if (edit) w32(out, recRel + (clip.nTracks - 1) * LAYOUT.recordStride, LAYOUT.recordTag);
  const slackAt = recRel + (geom.nTracks - 1) * LAYOUT.recordStride;
  if (copySlack && clip.slack) clip.__buf.copy(out, slackAt, clip.trailing.contentEnd, clip.trailing.contentEnd + clip.slack);
}

// ---------------------------------------------------------------------------
// apply: place the rebuilt region at EOF and repoint the slot record
// ---------------------------------------------------------------------------
export function applyPlan(buf, model, plan) {
  const region = plan.region;
  const hdrLen = region.headerLen ?? 8 * region.blocks.length;
  // block 0 must stay 16-aligned (602/602 vanilla blocks are), so pick the array base accordingly
  const blockZero = align(buf.length + hdrLen, LAYOUT.blockAlign);
  const newBase = blockZero - hdrLen;
  if (newBase < buf.length) refuse(`internal: new array base ${newBase} would overwrite the file tail`);
  const { bytes, blockAddrs, growth } = rebuildRegion(buf, region, plan, newBase);
  const out = Buffer.alloc(newBase + bytes.length);
  buf.copy(out, 0);
  bytes.copy(out, newBase);
  w64(out, plan.slotRec, newBase);
  const declared = out.length - buf.length;
  return { out, newBase, blockAddrs, declared, regionLen: bytes.length, growth };
}

// ---------------------------------------------------------------------------
// verification
// ---------------------------------------------------------------------------
export function verify(buf, out, model, plan, info, opts = {}) {
  const checks = [];
  const add = (ok, name, detail = "") => { checks.push({ ok: !!ok, name, detail }); return !!ok; };
  const names = loadNames();

  // 1. length
  add(out.length - buf.length === info.declared, "length delta", `${out.length - buf.length} == declared ${info.declared}`);

  // 2. byte diff: only the slot record's block pointer and the appended tail
  const diffs = [];
  const common = Math.min(buf.length, out.length);
  for (let o = 0; o < common; o += 1) if (buf[o] !== out[o]) diffs.push(o);
  const allowedLo = plan.slotRec, allowedHi = plan.slotRec + 8;
  const stray = diffs.filter((o) => o < allowedLo || o >= allowedHi);
  add(stray.length === 0, "only the slot record's u64@rec+0x00 changed in the common prefix", stray.length ? `first stray ${stray[0]} (${stray.length} bytes)` : `changed ${diffs.length} B, all inside [${allowedLo},${allowedHi})`);

  // 3. every other slot untouched; target repointed
  const outModel = readModel(out);
  const sameSlots = model.slots.every((s, i) => {
    const o = outModel.slots[i];
    return o.slotId === s.slotId && o.K === s.K && o.listHash === s.listHash && o.flags === s.flags &&
      (s.rec === plan.slotRec ? o.arr === info.newBase : o.arr === s.arr);
  });
  add(sameSlots, "all slot records identical except the target's block pointer");

  // 4. every other region is byte-identical (nothing moved)
  const others = [...model.regions.keys()].filter((a) => a !== plan.region.start);
  const movedRegions = others.filter((a) => {
    const r = model.regions.get(a);
    return buf.compare(out, a, r.end, a, r.end) !== 0;
  });
  add(movedRegions.length === 0, "all non-target regions byte-identical", movedRegions.length ? `moved: ${movedRegions.slice(0, 4)}` : `${others.length} regions`);

  // 5. the target region's old bytes are still there, untouched (the copy is new bytes at EOF)
  const reg = plan.region;
  add(buf.compare(out, reg.start, reg.end, reg.start, reg.end) === 0, "old target region left byte-identical (dead bytes, nothing points at it)");
  add(outModel.regions.has(info.newBase), "new region is registered under the repointed array pointer");

  // 6. re-parse the new region strictly and compare with the input clip by clip
  const newRegion = outModel.regions.get(info.newBase);
  const oldClips = reg.blocks.map((b) => { const c = parseClipStrict(buf, b, blockEndOf(reg, b)); c.__buf = buf; return c; });
  const newClips = newRegion.blocks.map((b) => { const c = parseClipStrict(out, b, blockEndOf(newRegion, b)); c.__buf = out; return c; });
  add(newClips.length === oldClips.length, "new region holds the same number of clips", `${newClips.length}`);
  // The appended entry must name the appended track BY IDENTITY: entry.classHash == tracks[ordinal+1].hash.
  // A positional reading (copy the table's convention) produced a duplicate identity in blocks with holes, and
  // neither this tool's own verify nor motsim could see it (motsim never reads the trailing table).
  {
    const c = newClips[plan.clipIndex];
    const es = c?.trailing?.entries ?? [];
    const last = es[es.length - 1];
    const track = last ? c.tracks[last.ordinal + 1] : null;
    add(!!last && last.classHash === track?.hash, "appended entry names the appended track by class hash",
      last ? `lo16 ${last.ordinal} -> tracks[${last.ordinal + 1}] hash ${hex(track?.hash)} vs entry ${hex(last.classHash)}` : "no entry");
  }
  let perClipOk = true, detail = "";
  for (let i = 0; i < Math.min(oldClips.length, newClips.length); i += 1) {
    const a = oldClips[i], b = newClips[i];
    const edit = i === plan.clipIndex;
    const eq = (x, y, what) => { if (x !== y) { perClipOk = false; if (!detail) detail = `clip ${i} ${what}: ${x} -> ${y}`; } };
    eq(a.frames, b.frames, "frames");
    eq(a.nTracks + (edit ? 1 : 0), b.nTracks, "nTracks");
    eq(a.nKeys + (edit ? plan.edit.keyBytes.length : 0), b.nKeys, "nKeys");
    eq(a.nParams + (edit ? plan.edit.paramBytes.length : 0), b.nParams, "nParams");
    eq(a.trailing.C + (edit ? 1 : 0), b.trailing.C, "entry count");
    eq(a.trailing.sumWin + (edit ? plan.edit.winCount : 0), b.trailing.sumWin, "cell count");
    if (!edit) {
      eq(a.ascii.compare(b.ascii), 0, "ASCII pool");
      eq(a.utf16.compare(b.utf16), 0, "UTF-16 pool");
    }
    // every pre-existing track / key / param decodes identically
    for (let t = 0; t < a.nTracks; t += 1) {
      const x = a.tracks[t], y = b.tracks[t];
      // the only intended change to a pre-existing track is the Root record's child count (and childIndex 0->1 when first child added)
      const childExpect = edit && t === 0 ? x.childCount + 1 : x.childCount;
      const childIdxExpect = edit && t === 0 && x.childCount === 0 ? 1 : x.childIndex;
      eq(`${childExpect}/${x.leafKeys}/${x.murmur}/${x.hash}/${x.nameOff}/${childIdxExpect}/${x.firstKey}/${x.cls}`,
        `${y.childCount}/${y.leafKeys}/${y.murmur}/${y.hash}/${y.nameOff}/${y.childIndex}/${y.firstKey}/${y.cls}`, `track ${t}`);
    }
    for (let k = 0; k < a.nKeys; k += 1) {
      const x = a.keys[k], y = b.keys[k];
      eq(`${x.start}/${x.end}/${x.murmur}/${x.field}/${x.type}/${x.target}/${x.count}/${x.countHi}/${x.tblOff}/${x.w30}/${x.w38}/${x.flags}`,
        `${y.start}/${y.end}/${y.murmur}/${y.field}/${y.type}/${y.target}/${y.count}/${y.countHi}/${y.tblOff}/${y.w30}/${y.w38}/${y.flags}`, `key ${k}`);
    }
    for (let p = 0; p < a.nParams; p += 1) {
      const x = a.params[p], y = b.params[p];
      eq(`${x.frame}/${x.kind}/${x.value}`, `${y.frame}/${y.kind}/${y.value}`, `param ${p}`);
    }
    for (let e = 0; e < a.trailing.C; e += 1) {
      const x = a.trailing.entries[e], y = b.trailing.entries[e];
      eq(`${x.classHash}/${x.meta}`, `${y.classHash}/${y.meta}`, `entry ${e}`);
      eq(y.cellPtr, b.trailing.cellsAt + x.sumBefore * LAYOUT.cellStride, `entry ${e} cellPtr rebased`);
      eq(x.cellPtr - a.trailing.cellsAt, y.cellPtr - b.trailing.cellsAt, `entry ${e} cell offset preserved`);
    }
    for (let c = 0; c < a.trailing.cells.length; c += 1) {
      eq(`${a.trailing.cells[c].start}/${a.trailing.cells[c].len}`, `${b.trailing.cells[c].start}/${b.trailing.cells[c].len}`, `cell ${c}`);
    }
    for (let r = 0; r < a.trailing.records.length; r += 1) eq(b.trailing.records[r]?.tag, LAYOUT.recordTag, `record ${r} tag`);
  }
  add(perClipOk, "every clip's decoded geometry/records preserved (per-field compare)", detail);

  // 7. the inserted track / keys / params / entry / cells / record
  const tClip = newClips[plan.clipIndex];
  const e = plan.edit;
  const newTrack = tClip.tracks[tClip.nTracks - 1];
  const chk = [];
  chk.push([newTrack.cls === e.className, "class name resolves", newTrack.cls]);
  chk.push([newTrack.murmur === e.classAscii && newTrack.hash === e.classHash, "ASCII + UTF-16 murmur", `${hex(newTrack.murmur)}/${hex(newTrack.hash)}`]);
  chk.push([newTrack.childCount === 0, "leaf track (childCount 0)"]);
  chk.push([newTrack.firstKey === plan.target.nKeys, "firstKey == old nKeys", `${newTrack.firstKey}`]);
  chk.push([newTrack.leafKeys === e.trackBytes.readUInt16LE(2), "leafKeys copied"]);
  const win = trackWindow(tClip, tClip.nTracks - 1);
  chk.push([!!win.window, "new track has a scalar window", JSON.stringify(win.window)]);
  if (win.window) {
    chk.push([Math.abs(win.window.start - e.donorWindow.start) < 1e-6 && Math.abs(win.window.end - e.donorWindow.end) < 1e-6,
      "new track window == donor window", `[${win.window.start},${win.window.end}]`]);
  }
  const newEntry = tClip.trailing.entries[tClip.trailing.C - 1];
  chk.push([newEntry.classHash === e.classHash, "entry classHash == UTF-16 murmur", hex(newEntry.classHash)]);
  chk.push([newEntry.ordinal === (e.lo16 & 0xffff), "entry meta low half == derived convention", `${newEntry.ordinal} (want ${e.lo16})`]);
  chk.push([newEntry.win === e.winCount, "entry window count", `${newEntry.win}`]);
  chk.push([newEntry.cellPtr === tClip.trailing.cellsAt + plan.target.trailing.sumWin * LAYOUT.cellStride, "entry cellPtr == cellsAt + 8*sum(old windows)"]);
  const newCells = tClip.trailing.cells.slice(plan.target.trailing.sumWin);
  chk.push([newCells.length === e.winCount, "cell count appended", `${newCells.length}`]);
  chk.push([newCells.every((c, i) => Math.abs(c.start - e.windows[i].start) < 1e-6 && c.len === e.windows[i].len), "cell contents",
    JSON.stringify(newCells.map((c) => [c.start, c.len]))]);
  chk.push([tClip.trailing.records.length === tClip.nTracks - 1, "record array length == nTracks-1", `${tClip.trailing.records.length}`]);
  chk.push([u32(out, tClip.blockAt + 24) === 0 && Math.floor(u64(out, tClip.blockAt + 24) / 4294967296) === tClip.nTracks - 1, "block+0x18 == (nTracks-1)<<32"]);
  chk.push([u64(out, tClip.blockAt + 16) === tClip.trailing.recordsAt, "block+0x10 == recordsAt"]);
  chk.push([tClip.tracks[0].childCount === plan.target.tracks[0].childCount + 1, "Root child count + 1", `${tClip.tracks[0].childCount}`]);
  for (const [ok, name, d] of chk) add(ok, `insert: ${name}`, d ?? "");

  // 8. the new keys' indices resolve to the copied structures
  let resolveOk = true, resolveDetail = "";
  for (let k = tClip.tracks[tClip.nTracks - 1].keySpan[0]; k < tClip.tracks[tClip.nTracks - 1].keySpan[1]; k += 1) {
    const key = tClip.keys[k];
    if (key.type === 19 || key.type === 22) {
      if (key.target < tClip.tracks[tClip.nTracks - 1].keySpan[0] || key.target >= tClip.nKeys) { resolveOk = false; resolveDetail ||= `container key ${k} target ${key.target}`; }
    } else if (key.count && key.target + key.count > tClip.nParams) { resolveOk = false; resolveDetail ||= `scalar key ${k} target ${key.target}+${key.count}`; }
  }
  add(resolveOk, "new keys' targets resolve inside the new tables", resolveDetail);

  // 9. independent decoder (clip-edit) on both files: every pre-existing clip decodes identically
  const cmp = compareViaClipEdit(buf, out, model, outModel, plan, info);
  add(cmp.ok, "clip-edit decodeClip: every pre-existing clip identical", cmp.detail);

  // 10. loader oracle
  let motOk = true, motDetail = "skipped";
  if (!opts.noMotsim) {
    const inSim = simulate(simulatePath(buf, plan, "in"), {});
    const outSim = simulate(simulatePath(out, plan, "out"), {});
    motOk = inSim.uniqDouble.length === 0 && inSim.uniqOther.length === 0 && !inSim.fatal &&
      outSim.uniqDouble.length === 0 && outSim.uniqOther.length === 0 && !outSim.fatal;
    motDetail = `input ${inSim.uniqDouble.length + inSim.uniqOther.length} problem(s), output ${outSim.uniqDouble.length + outSim.uniqOther.length} problem(s)` +
      (outSim.fatal ? `, exception ${outSim.fatal.message}` : "");
    if (!motOk) motDetail += " :: " + [...outSim.uniqDouble, ...outSim.uniqOther].slice(0, 6).map((p) => p.k).join(" | ");
  }
  add(motOk, "motsim.mjs (loader model) reports 0 problems on input and output", motDetail);

  return { ok: checks.every((c) => c.ok), checks, newModel: outModel, newClips };
}

// simulate() takes a path; verification works on buffers, so materialise them under the workspace
// scratch dir (`MHRS` tool convention) and remove them again.
const SIM_TMP = [];
const SIM_DIR = process.env.CLIP_TRACK_ADD_TMP || path.join(os.tmpdir(), "clip-track-add");
function simulatePath(bytes, plan, tag) {
  fs.mkdirSync(SIM_DIR, { recursive: true });
  const p = path.join(SIM_DIR, `${path.basename(plan.simName ?? "motlist")}-${process.pid}-${tag}-${plan.slotId}.motlist.528`);
  fs.writeFileSync(p, bytes);
  SIM_TMP.push(p);
  return p;
}
export function cleanupSimTmp() { for (const p of SIM_TMP) { try { fs.unlinkSync(p); } catch { /* best effort */ } } SIM_TMP.length = 0; }

/** Independent second reader: clip-edit's own decoder, keyed by block address so that the dead
 *  copy of the old region (now physically inside a neighbouring region's span) cannot confuse it. */
function compareViaClipEdit(buf, out, model, outModel, plan, info) {
  const names = loadNames();
  // clip-edit's trailing-table model is the 8-byte-shifted one (Q53b C15), and absolute offsets move
  // with the block, so compare the fields it does decode correctly and leave the trailing table to
  // the strict parser above.
  const keep = (k) => {
    if (/^clip\.ptr\d+$/.test(k)) return false;
    if (/^(tr\.|ev\d+\.|fv\d+\.|fl\d+\.)/.test(k)) return false;   // clip-edit's shifted trailing view
    if (/^[kp]\d+\.at$/.test(k)) return false;
    return true;
  };
  const mapOf = (b, m) => {
    const map = new Map();
    for (const slot of m.slots) {
      if (!slot.arr) continue;
      const r = m.regions.get(slot.arr);
      for (let k = 0; k < slot.K; k += 1) {
        const block = Number(b.readBigUInt64LE(slot.arr + 8 * k));
        // identity is (slot, clip index): cloning the region moves every block of that slot, so a
        // block address is not a stable key
        map.set(`${slot.slotId}:${k}`, { block, clip: decodeClip(b, names, block + LAYOUT.blockHeaderSize, r.end) });
      }
    }
    return map;
  };
  const a = mapOf(buf, model), b = mapOf(out, outModel);
  let compared = 0;
  for (const [key, { block, clip }] of a) {
    if (key === `${plan.slotId}:${plan.clipIndex}`) continue;   // handled by the strict per-field compare
    const other = b.get(key);
    if (!other) return { ok: false, detail: `clip-edit loses slot ${key}` };
    const fa = fieldMap(clip), fb = fieldMap(other.clip);
    for (const [k, v] of fa) {
      if (!keep(k)) continue;
      const w = fb.get(k);
      const same = v === w || (typeof v === "number" && typeof w === "number" && (Number.isNaN(v) && Number.isNaN(w) || v === w));
      if (!same) return { ok: false, detail: `block ${block} (slot ${key}) field ${k}: ${v} -> ${w}` };
    }
    compared += 1;
  }
  // the target clip's pre-existing tracks/keys/params must also decode identically
  const ta = a.get(`${plan.slotId}:${plan.clipIndex}`), tb = b.get(`${plan.slotId}:${plan.clipIndex}`);
  if (!ta || !tb) return { ok: false, detail: `target clip not found via clip-edit (${!!ta}/${!!tb})` };
  const fa = fieldMap(ta.clip), fb = fieldMap(tb.clip);
  const prefix = ta.clip.tracks.length;
  for (const [k, v] of fa) {
    if (!keep(k)) continue;
    if (/^clip\.(clipId|nTracks|nKeys|nParams)$/.test(k)) continue;   // counts change by design
    if (k === "t0.kind") continue;                                    // u32@+0 == the Root child count
    const m = /^t(\d+)\./.exec(k);
    if (m && Number(m[1]) >= prefix) continue;
    const w = fb.get(k);
    const same = v === w || (typeof v === "number" && typeof w === "number" && (Number.isNaN(v) && Number.isNaN(w) || v === w));
    if (!same) return { ok: false, detail: `target clip field ${k}: ${v} -> ${w}` };
  }
  return { ok: true, detail: `${compared} clips identical via clip-edit decodeClip (keyed by block address)` };
}

// ---------------------------------------------------------------------------
// selftest: the validator must reject deliberate corruption of the new region
// ---------------------------------------------------------------------------
export function selftest(buf, model, plan, info, out) {
  const results = [];
  const expect = (ok, name, detail = "") => results.push({ ok: !!ok, name, detail });
  const outModel = readModel(out);
  const region = outModel.regions.get(info.newBase);
  const clip = parseClipStrict(out, region.blocks[plan.clipIndex], blockEndOf(region, region.blocks[plan.clipIndex]));
  const base = { region, clip };
  // layer 1 = structural parse (must throw); layer 2 = the post-write verifier (must return ok:false)
  const attempt = (name, mutate, opts = {}) => {
    const copy = Buffer.from(out);
    mutate(copy, base);
    let rejected = false, why = "";
    try {
      const m2 = readModel(copy);
      const r2 = m2.regions.get(info.newBase);
      for (const b of r2.blocks) parseClipStrict(copy, b, blockEndOf(r2, b), opts.parseOpts ?? {});
      if (opts.verify) {
        const v = verify(buf, copy, model, plan, info, { noMotsim: true });
        if (!v.ok) { rejected = true; why = v.checks.filter((c) => !c.ok).map((c) => c.name).join("; "); }
      }
    } catch (err) { rejected = true; why = String(err.message ?? err); }
    expect(rejected, `must-fail [${opts.verify ? "verify" : "parse"}]: ${name}`, rejected ? why.slice(0, 150) : "ACCEPTED (validator is blind here)");
    return rejected;
  };

  const c0 = clip;
  attempt("cell array not padded to the configured alignment", (b) => {
    // shift the record array back by 8 bytes (align8 instead of align16) and move the tag with it
    const recAt = c0.trailing.recordsAt;
    b.writeUInt32LE(0, recAt);                                 // clear the real tag
    b.writeUInt32LE(LAYOUT.recordTag, recAt - 8);              // put it where pad-8 would put it
    w64(b, c0.blockAt + 16, recAt - 8);                        // keep block+0x10 consistent
  }, { parseOpts: { cellAlign: 8 } });
  attempt("record array tag not 0xFFFFFFFF", (b) => {
    w32(b, c0.trailing.recordsAt, 0);
  });
  attempt("entry window count disagrees with the cell pointers", (b) => {
    const e = c0.trailing.entries[c0.trailing.C - 1];
    w32(b, e.at + 4, (7 << 16) | e.ordinal);
  });
  attempt("cellPtr shifted by one cell", (b) => {
    const e = c0.trailing.entries[c0.trailing.C - 1];
    w64(b, e.at + 8, e.cellPtr + LAYOUT.cellStride);
  });
  attempt("trailing selfPtr no longer tbl+16", (b) => {
    w64(b, c0.trailing.at + 8, c0.trailing.at);
  });
  attempt("block+0x10 no longer recordsAt", (b) => {
    w64(b, c0.blockAt + 16, c0.trailing.recordsAt + 8);
  });
  attempt("block+0x18 no longer (nTracks-1)<<32", (b) => {
    w64(b, c0.blockAt + 24, (c0.nTracks - 2) * 4294967296);
  });
  attempt("CLIP ptrs[0] no longer sub+112", (b) => {
    w64(b, c0.sub + 0x18, c0.sub + 120);
  });
  attempt("trailing count one higher than the entries", (b) => {
    w32(b, c0.trailing.at, c0.trailing.C + 1);
  });
  // ---- layer 2: semantics of the inserted track / entry / cell ----
  attempt("new entry's meta low half changed", (b) => {
    const e = c0.trailing.entries[c0.trailing.C - 1];
    w32(b, e.at + 4, (e.win << 16) | ((e.ordinal + 1) & 0xffff));
  }, { verify: true });
  attempt("new entry's classHash changed", (b) => {
    const e = c0.trailing.entries[c0.trailing.C - 1];
    w32(b, e.at, e.classHash ^ 0x1234);
  }, { verify: true });
  attempt("new cell length changed", (b) => {
    const e = c0.trailing.entries[c0.trailing.C - 1];
    w32(b, e.cellPtr + 4, 7);
  }, { verify: true });
  attempt("new track's firstKey changed", (b) => {
    const t = c0.tracks[c0.nTracks - 1];
    w64(b, t.at + 0x20, t.firstKey + 1);
  }, { verify: true });
  attempt("new track's class murmur changed", (b) => {
    const t = c0.tracks[c0.nTracks - 1];
    w32(b, t.at + 8, t.murmur ^ 1);
  }, { verify: true });
  attempt("new key's param target moved out of range", (b) => {
    const k = c0.keys[c0.nKeys - 1];
    w64(b, k.at + 0x20, 60000);
  }, { verify: true });
  attempt("Root child count not bumped", (b) => {
    b.writeUInt16LE(c0.tracks[0].childCount - 1, c0.tracks[0].at);
  }, { verify: true });
  attempt("cell count says one more window than the entries own", (b) => {
    w32(b, c0.trailing.at, c0.trailing.C + 1);
  });

  // the four alignment hypotheses: only the configured one must accept the real output
  const alt = {};
  for (const p of [4, 8, 16, 32, 0]) {
    let ok = true;
    try {
      const r2 = outModel.regions.get(info.newBase);
      for (const b of r2.blocks) parseClipStrict(out, b, blockEndOf(r2, b), { cellAlign: p });
    } catch { ok = false; }
    alt[p || "none"] = ok;
  }
  expect(alt[LAYOUT.cellAlign] === true, `the configured pad (${LAYOUT.cellAlign}) accepts the real output`);
  results.push({ ok: true, name: "INFO: alternative pad hypotheses on this output", detail: JSON.stringify(alt) });

  // motsim's own blindness: report whether it notices the corrupted variants (expected: it does not)
  const blind = [];
  for (const [name, mutate] of [["tag", (b, c) => w32(b, c.clip.trailing.recordsAt, 0)], ["pad", (b, c) => { b.writeUInt32LE(0, c.clip.trailing.recordsAt); b.writeUInt32LE(LAYOUT.recordTag, c.clip.trailing.recordsAt - 8); }]]) {
    const copy = Buffer.from(out);
    mutate(copy, base);
    const p = simulatePath(copy, plan, "selftest-" + name);
    const r = simulate(p, {});
    blind.push(`${name}: motsim problems=${r.uniqDouble.length + r.uniqOther.length}${r.fatal ? "/fatal" : ""}`);
  }
  results.push({ ok: true, name: "INFO: motsim on the same corrupted variants", detail: blind.join(", ") });
  return { ok: results.every((r) => r.ok), results, alternatives: alt };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const a = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const s = argv[i];
    if (!s.startsWith("--")) { a._.push(s); continue; }
    const eq = s.indexOf("=");
    const key = (eq >= 0 ? s.slice(2, eq) : s.slice(2)).replace(/-/g, "_");
    let val = eq >= 0 ? s.slice(eq + 1) : null;
    if (val === null) {
      const nxt = argv[i + 1];
      if (nxt !== undefined && !nxt.startsWith("--")) { val = nxt; i += 1; } else val = true;
    }
    a[key] = val;
  }
  return a;
}

function parseWindowArg(s) {
  const m = /^(-?\d+(?:\.\d+)?):(-?\d+(?:\.\d+)?)$/.exec(String(s));
  if (!m) refuse(`--window/--windows entry "${s}" is not start:end`);
  const start = Number(m[1]), end = Number(m[2]);
  if (!(end >= start)) refuse(`window ${s}: end < start`);
  return { start, len: Math.round(end - start + 1) };
}

function fmtClipReport(clip) {
  const L = [];
  L.push(`block ${clip.blockAt}..${clip.blockEnd} (${clip.blockLen} B)  sub ${clip.sub} (block+64)  frames ${clip.frames}`);
  L.push(`  nTracks ${clip.nTracks}  nKeys ${clip.nKeys}  nParams ${clip.nParams}`);
  L.push(`  ptrs rel sub: ${clip.ptrs.map((p, i) => `${i}:${p - clip.sub}`).join(" ")}`);
  L.push(`  pools: aux ${clip.ptrs[7] - clip.ptrs[3]} B, ASCII ${clip.pools.asciiLen} B, UTF-16 ${clip.pools.utf16Len} B, type44 ${clip.pools.t44Len} B`);
  L.push(`  block hdr: ${clip.hdr.map((v, i) => `+0x${(8 * i).toString(16)}=0x${v.toString(16)}`).join(" ")}`);
  for (const t of clip.tracks) {
    const w = trackWindow(clip, t.index);
    L.push(`  T${pad(t.index, 2)} ${pad(t.cls, 40)} child=${t.childCount} keys=${t.leafKeys} firstKey=${t.firstKey} span=[${t.keySpan}] window=${w.window ? `[${w.window.start},${w.window.end}]` : "-"} murmur=${hex(t.murmur)} hash=${hex(t.hash)}`);
  }
  L.push(`  trailing: tbl ${clip.trailing.at} C=${clip.trailing.C} sumWin=${clip.trailing.sumWin} cellsAt ${clip.trailing.cellsAt}`);
  for (const e of clip.trailing.entries) L.push(`    E${e.index} hash=${hex(e.classHash)} meta=${hex(e.meta)} win=${e.win} cellPtr=${e.cellPtr} (+${e.cellPtr - clip.trailing.cellsAt})`);
  for (const c of clip.trailing.cells) L.push(`    cell${c.index} {${c.start}, ${c.len}}`);
  L.push(`  recordsAt ${clip.trailing.recordsAt} (align ${LAYOUT.cellAlign} of cellsEnd ${clip.trailing.cellsEnd}${clip.trailing.cellsEnd === clip.trailing.recordsAt ? "" : ", +" + (clip.trailing.recordsAt - clip.trailing.cellsEnd)})  records ${clip.trailing.records.length}  contentEnd ${clip.trailing.contentEnd}  slack ${clip.slack}`);
  return L.join("\n");
}

function collectFiles(targets) {
  const out = [];
  const walk = (p, d) => {
    let st; try { st = fs.statSync(p); } catch { return; }
    if (st.isDirectory()) { if (d > 12) return; for (const e of fs.readdirSync(p, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) walk(path.join(p, e.name), d + 1); }
    else if (/\.motlist(\.\d+)?$/i.test(p)) out.push(p);
  };
  for (const t of targets) walk(t, 0);
  return out;
}

/**
 * Record that an insert was applied to a stage output. The marker lives beside the stage's stage.json and
 * stores that stage's `at`, so a later stage can tell "the tracks I see belong to this build" from "the stage
 * was rebuilt after the insert and the tracks are gone". Read by hits.mjs.
 */
function stampApplied(outPath, inPath, slot, clip) {
  // Walk up from the INPUT (the stage file the insert is meant to land in), not the output: writing the product
  // to a scratch path is a normal way to test, and keying on the output made the guard silently inert in exactly
  // those runs. When no ancestor stage.json exists the caller is not editing a stage tree at all, so say so
  // instead of returning quietly.
  let dir = path.dirname(path.resolve(inPath));
  let stageDir = null;
  for (let i = 0; i < 12 && dir; i += 1) {
    if (fs.existsSync(path.join(dir, "stage.json"))) { stageDir = dir; break; }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  if (!stageDir) {
    console.log(`NOTE  no stage.json above ${inPath}; the output was not written into a stage tree, so nothing was stamped and hits.mjs cannot tell this insert happened`);
    return null;
  }
  let stageAt = null;
  try { stageAt = JSON.parse(fs.readFileSync(path.join(stageDir, "stage.json"), "utf8")).at ?? null; } catch { return null; }
  const markerPath = path.join(stageDir, ".tracks-applied.json");
  let marker = { stageAt, applied: [] };
  try { marker = JSON.parse(fs.readFileSync(markerPath, "utf8")); } catch { /* first insert */ }
  if (marker.stageAt !== stageAt) marker = { stageAt, applied: [] };
  marker.stageAt = stageAt;
  marker.applied.push({
    file: path.relative(stageDir, path.resolve(inPath)).replace(/\\/g, "/"),
    out: path.relative(stageDir, path.resolve(outPath)).replace(/\\/g, "/"),
    slot, clip, at: new Date().toISOString(),
  });
  fs.writeFileSync(markerPath, `${JSON.stringify(marker, null, 1)}\n`);
  if (!path.resolve(outPath).startsWith(path.resolve(stageDir))) {
    console.log(`NOTE  the product went to ${outPath}, outside ${stageDir}: the stamp records that an insert was APPLIED, but hits will still read the stage's own file, which this run did not change`);
  }
  return markerPath;
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const a = parseArgs(argv.slice(1));
  const json = !!a.json;
  const slotId = a.slot !== undefined ? Number(a.slot) : null;
  const clipIndex = a.clip !== undefined ? Number(a.clip) : 0;
  const cellAlign = a.pad === undefined ? LAYOUT.cellAlign : (String(a.pad) === "none" ? 0 : Number(a.pad));
  const parseOpts = { cellAlign, cellRule: LAYOUT.cellRule };

  try {
    if (cmd === "check") {
      const file = a._[0];
      const buf = fs.readFileSync(file);
      const model = readModel(buf);
      const targets = [];
      if (slotId !== null) targets.push(model.slots.find((s) => s.slotId === slotId) ?? refuse(`slot ${slotId} not found`));
      else for (const s of model.slots) if (s.arr) targets.push(s);
      const rows = [];
      for (const s of targets) {
        if (!s.arr) { rows.push({ slot: s.slotId, blocks: 0, note: "no block" }); continue; }
        const region = model.regions.get(s.arr);
        const blocks = KArrayBlocks(buf, s, region);
        for (let k = 0; k < blocks.length; k += 1) {
          const clip = parseClipStrict(buf, blocks[k], blockEndOf(region, blocks[k]), parseOpts);
          rows.push({ slot: s.slotId, clip: k, report: fmtClipReport(clip) });
        }
      }
      if (json) console.log(JSON.stringify(rows, null, 2));
      else console.log(rows.map((r) => (r.report ? `slot ${r.slot} clip ${r.clip}\n${r.report}` : `slot ${r.slot}: ${r.note}`)).join("\n\n"));
      const summary = `${file}: ${model.slots.length} slot(s), ${model.regions.size} region(s), ${rows.filter((r) => r.report).length} clip(s) parsed under cellAlign=${cellAlign ?? "none"}`;
      if (json) console.error(summary); else console.log(`\n${summary}`);
      return 0;
    }

    if (cmd === "corpus") {
      const files = collectFiles(a._);
      const tally = { files: 0, blocks: 0, ok: 0, refused: [], pads: { 4: 0, 8: 0, 16: 0, 32: 0, none: 0 } };
      for (const f of files) {
        const buf = fs.readFileSync(f);
        let model;
        try { model = readModel(buf); } catch (e) { tally.refused.push(`${path.basename(f)}: ${e.message}`); continue; }
        tally.files += 1;
        for (const [arr, region] of model.regions) {
          for (const b of region.blocks) {
            tally.blocks += 1;
            let okThis = true;
            try { parseClipStrict(buf, b, blockEndOf(region, b), parseOpts); } catch (e) { okThis = false; tally.refused.push(`${path.basename(f)} block ${b}: ${e.message}`); }
            if (okThis) tally.ok += 1;
            for (const p of [4, 8, 16, 32, 0]) {
              try { parseClipStrict(buf, b, blockEndOf(region, b), { cellAlign: p }); tally.pads[p || "none"] += 1; } catch { /* counted by omission */ }
            }
          }
        }
      }
      if (json) console.log(JSON.stringify(tally, null, 2));
      else {
        console.log(`files ${tally.files}, blocks ${tally.blocks}, blocks accepted under cellAlign=${cellAlign ?? "none"}: ${tally.ok}`);
        for (const m of tally.refused.slice(0, 15)) console.log(`  REFUSED ${m}`);
        if (tally.refused.length > 15) console.log(`  ... ${tally.refused.length - 15} more`);
        console.log(`alternative pad hypotheses, blocks accepted: ${Object.entries(tally.pads).map(([k, v]) => `pad-${k} ${v}/${tally.blocks}`).join("  ")}`);
      }
      return tally.refused.length ? 1 : 0;
    }

    if (cmd === "rebuild") {
      const inp = a._[0];
      const buf = fs.readFileSync(inp);
      const model = readModel(buf);
      const all = !!a.all || !a._[1];
      const regions = all ? [...model.regions.values()] : [model.regions.get((model.slots.find((s) => s.slotId === slotId) ?? refuse(`slot ${slotId} not found`)).arr)];
      let ok = 0, bad = 0, skipped = 0;
      const out = Buffer.from(buf);
      for (const region of regions) {
        if (region.problems.length) { skipped += 1; console.log(`SKIP region ${region.start}: ${region.problems[0]}`); continue; }
        let bytes;
        try { ({ bytes } = rebuildRegion(buf, region, null, region.start, { parseOpts })); }
        catch (e) { if (e instanceof Refuse) { skipped += 1; console.log(`SKIP region ${region.start}: ${e.message}`); continue; } throw e; }
        const same = buf.compare(bytes, 0, bytes.length, region.start, region.start + bytes.length) === 0;
        if (same) ok += 1;
        else {
          bad += 1;
          let first = -1;
          for (let i = 0; i < bytes.length; i += 1) if (buf[region.start + i] !== bytes[i]) { first = i; break; }
          console.log(`REBUILD MISMATCH region ${region.start}: first differing byte at +${first} (old 0x${buf[region.start + first].toString(16)} new 0x${bytes[first].toString(16)})`);
        }
        bytes.copy(out, region.start);
      }
      if (!all) {
        const identical = out.equals(buf);
        if (!identical) {
          let first = -1; for (let i = 0; i < buf.length; i += 1) if (buf[i] !== out[i]) { first = i; break; }
          console.log(`zero-change rebuild is NOT byte-identical: first diff at ${first}`);
        }
        if (a._[1]) fs.writeFileSync(a._[1], out);
        console.log(`zero-change rebuild: ${identical ? "BYTE-IDENTICAL" : "DIFFERS"} (${regions.length} region(s), ${buf.length} B)`);
        return identical ? 0 : 1;
      }
      console.log(`zero-change rebuild over ${regions.length} region(s): ${ok} identical, ${bad} differing`);
      return bad ? 1 : 0;
    }

    if (cmd === "add") {
      const [inp, outp] = a._;
      if (!inp || !outp) refuse("usage: add <in> <out> --slot=N [--class=NAME]");
      if (slotId === null) refuse("add needs --slot=N");
      const buf = fs.readFileSync(inp);
      const model = readModel(buf);
      const opts = {
        slotId, clipIndex,
        className: a.class ?? null,
        donorSlot: a.donor_slot !== undefined ? Number(a.donor_slot) : undefined,
        donorClip: a.donor_clip !== undefined ? Number(a.donor_clip) : undefined,
        donorTrack: a.donor_track !== undefined ? Number(a.donor_track) : undefined,
        donorFile: a.donor ?? null,
        window: a.window !== undefined ? parseWindowArg(a.window) : null,
        windows: a.windows !== undefined ? String(a.windows).split(",").map(parseWindowArg) : null,
        allowEmptyRecord: !!a.allow_empty_record,
        extraAscii: a.extra_ascii ? String(a.extra_ascii).split(",").filter(Boolean) : [],
      };
      const plan = planInsert(buf, model, opts);
      plan.simName = path.basename(inp).replace(/\.motlist\.\d+$/, "");
      plan.target.__buf = buf;
      const info = applyPlan(buf, model, plan);
      plan.declaredDelta = info.declared;
      const report = verify(buf, info.out, model, plan, info, { noMotsim: !!a.no_motsim });
      // A product that failed its own verification must never reach the tree or the stamp: writing it leaves a list
      // the stage's gates reject, and stamping it leaves an `applied[]` entry for an insert that does not exist (the
      // next `hits` then announces a phantom insert and fails track.addedWindow, which makes the tree non-deployable
      // and refuses its rebuild). 2026-11-09 review, reachable with no crash.
      if (report.ok) {
        fs.writeFileSync(outp, info.out);
        // A stage output is rebuilt from scratch on every newstate run, so an insert into it disappears with no
        // message, and the driver's staleness check compares stage timestamps only (a manual edit is invisible to
        // it). Stamp the owning stage with what was applied so the downstream stage can say the tracks are gone.
        stampApplied(outp, inp, slotId, clipIndex);
      }
      const summary = {
        input: inp, output: outp, slot: slotId, clip: clipIndex,
        class: plan.edit.className, murmur: hex(plan.edit.classAscii), hash: hex(plan.edit.classHash),
        donor: `${path.basename(opts.donorFile ?? inp)} slot ${plan.edit.donorSlot} clip ${plan.edit.donorClip} track ${plan.edit.donorTrack}`,
        newArr: info.newBase, delta: info.declared, growth: info.growth,
        newTracks: plan.geom.nTracks, newKeys: plan.geom.nKeys, newParams: plan.geom.nParams,
        newEntries: plan.geom.C, newCells: plan.geom.sumWin,
        window: plan.edit.windows, donorWindow: plan.edit.donorWindow, sameWindow: plan.edit.sameWindow,
        warnings: plan.edit.warnings, sharedWith: plan.sharedWith,
        ok: report.ok,
      };
      if (json) console.log(JSON.stringify({ summary, checks: report.checks }, null, 2));
      else {
        for (const c of report.checks) console.log(`${c.ok ? "ok  " : "FAIL"}  ${c.name}${c.detail ? `  [${c.detail}]` : ""}`);
        console.log(`\n${report.ok ? "PASS" : "FAIL"}  ${inp} -> ${outp}  +${info.declared} B  slot ${slotId} clip ${clipIndex}`);
        for (const w of plan.edit.warnings) console.log(`WARN  ${w}`);
        if (plan.sharedWith.length) console.log(`NOTE  the region is shared with slot(s) ${plan.sharedWith.join(",")}; only slot ${slotId} was repointed`);
        console.log(`NOTE  new track window ${JSON.stringify(plan.edit.windows)} (donor window [${plan.edit.donorWindow.start},${plan.edit.donorWindow.end}])`);
      }
      cleanupSimTmp();
      return report.ok ? 0 : 1;
    }

    if (cmd === "selftest") {
      const inp = a._[0];
      if (slotId === null) refuse("selftest needs --slot=N");
      const buf = fs.readFileSync(inp);
      const model = readModel(buf);
      const opts = {
        slotId, clipIndex, className: a.class ?? null,
        donorSlot: a.donor_slot !== undefined ? Number(a.donor_slot) : undefined,
        donorClip: a.donor_clip !== undefined ? Number(a.donor_clip) : undefined,
        donorTrack: a.donor_track !== undefined ? Number(a.donor_track) : undefined,
        windows: a.windows !== undefined ? String(a.windows).split(",").map(parseWindowArg) : null,
        window: a.window !== undefined ? parseWindowArg(a.window) : null,
      };
      const plan = planInsert(buf, model, opts);
      plan.simName = path.basename(inp).replace(/\.motlist\.\d+$/, "");
      plan.target.__buf = buf;
      const info = applyPlan(buf, model, plan);
      plan.declaredDelta = info.declared;
      const st = selftest(buf, model, plan, info, info.out);
      if (json) console.log(JSON.stringify(st, null, 2));
      else {
        for (const r of st.results) console.log(`${r.ok ? "ok  " : "FAIL"}  ${r.name}${r.detail ? `  [${r.detail}]` : ""}`);
        console.log(`\n${st.ok ? "PASS" : "FAIL"}  selftest slot ${slotId} clip ${clipIndex} (configured pad ${LAYOUT.cellAlign})`);
      }
      cleanupSimTmp();
      return st.ok ? 0 : 1;
    }

    console.error("usage: clip-track-add.mjs <check|rebuild|add|selftest|corpus> ...  (see the file header)");
    return 2;
  } catch (err) {
    if (err instanceof Refuse) { console.error(`REFUSE: ${err.message}`); return 1; }
    throw err;
  }
}

if (process.argv[1] && /clip-track-add\.mjs$/.test(process.argv[1].replace(/\\/g, "/"))) {
  process.exitCode = main();
}
