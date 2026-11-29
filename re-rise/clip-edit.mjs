// clip-edit.mjs — read, annotate and retime the CLIP event tracks inside one slot of a Rise
// `.motlist.528`, in place and without changing one byte of file length.
//
// Layout sources (all re-derived from bytes by this tool before it writes anything):
//   - tail slot table + clip blocks (re-derived from binary layout)
//   - CLIP struct / track / key / param records and value encodings
//
// Usage
//   node clip-edit.mjs slots <motlist>
//   node clip-edit.mjs list  <motlist> <slotId> [--json]
//   node clip-edit.mjs set   <in.motlist.528> <out.motlist.528> <patch.json>
//   API only: clearSlotEvents(buffer, slotId) -> { out, info }
//     For an exclusively owned appended slot, detach both the tail and the mot
//     payload CLIP selectors, erase the slot's private tail CLIP bytes in place,
//     and trim any trailing unreferenced zero tail at EOF so neither extent-based
//     readers nor clip-track-add inherit orphan donor CLIPs.
//     Run after all appends and copied-pointer repairs, before rewriting the list.
//     Unmodeled geometry or shared input is refused. This does not validate runtime.
//
// `set` accepts only fixed-size edits of four scalar kinds and refuses everything else:
//   clip frames field        { field: "frames", value }
//   key   start / end frame  { track, key, field: "start"|"end", value }
//   param sample frame       { track, key, param, field: "frame", value }
//   param sample value       { track, key, param, field: "value", value }
// After writing it re-reads the output, decodes input and output, and fails unless
//   (a) the file length is unchanged,
//   (b) the set of changed 4-byte words is exactly the set the patches name, and
//   (c) the decoded-field diff is exactly the patched fields (nothing else moved).

import fs from "node:fs";
import { parseMotlistModel } from "./motwrite.mjs";
import { readModel as readClipModel, parseClipStrict } from "./clip-track-add.mjs";

// ---------------------------------------------------------------------------
// murmur3_32 (identical to MHRS/tools/mdf2.mjs murmur3: seed 0xffffffff)
// ---------------------------------------------------------------------------
export function murmur3(bytes, seed = 0xffffffff) {
  let h = seed >>> 0;
  const n = bytes.length, nb = n & ~3;
  for (let i = 0; i < nb; i += 4) {
    let k = bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24);
    k = Math.imul(k, 0xcc9e2d51); k = (k << 15) | (k >>> 17); k = Math.imul(k, 0x1b873593);
    h ^= k; h = (h << 13) | (h >>> 19); h = (Math.imul(h, 5) + 0xe6546b64) | 0;
  }
  let k = 0;
  switch (n & 3) {
    case 3: k ^= bytes[nb + 2] << 16; // fallthrough
    case 2: k ^= bytes[nb + 1] << 8; // fallthrough
    case 1: k ^= bytes[nb];
      k = Math.imul(k, 0xcc9e2d51); k = (k << 15) | (k >>> 17); k = Math.imul(k, 0x1b873593); h ^= k;
  }
  h ^= n; h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16;
  return h >>> 0;
}

const ASCII_NAME = (s) => murmur3(Buffer.from(s, "latin1"));
const UTF16_NAME = (s) => murmur3(Buffer.from(s, "utf16le"));

// ---------------------------------------------------------------------------
// RSZ type/field name tables (optional: names degrade to #hash without the dump)
// ---------------------------------------------------------------------------
const RSZ_DUMP = process.env.RSZ_DUMP || "";
let NAMES = null;
export function loadNames(dumpPath = RSZ_DUMP) {
  if (NAMES && !dumpPath) return NAMES;
  const typeByMurmur = new Map(), fieldByMurmur = new Map();
  if (dumpPath) {
    try {
      const db = JSON.parse(fs.readFileSync(dumpPath, "utf8"));
      for (const [h, v] of Object.entries(db)) {
        if (!v || !v.name) continue;
        const key = parseInt(h, 16);
        if (!typeByMurmur.has(key)) typeByMurmur.set(key, v.name);
        for (const f of v.fields ?? []) {
          const m = ASCII_NAME(f.name);
          if (!fieldByMurmur.has(m)) fieldByMurmur.set(m, f.name);
        }
      }
    } catch (e) {
      console.error(`note: RSZ dump unreadable (${e.message}); class/field names will print as #hash`);
    }
  }
  const out = { typeByMurmur, fieldByMurmur, ok: typeByMurmur.size > 0 };
  if (!NAMES || out.ok) NAMES = out;
  return out;
}

const TYPES = { 1: "Bool", 2: "S8", 3: "U8", 4: "S16", 5: "U16", 6: "S32", 7: "U32", 8: "S64", 9: "U64", 10: "F32", 11: "Double", 12: "C8", 13: "String", 14: "enum", 19: "Object", 22: "Vec3" };
const CONTAINER = new Set([19, 22]); // +32 is a key index for these, a param index otherwise
const num = (v) => (Object.is(v, -0) ? 0 : v);
// decoded-field equality: an f32 field can decode to NaN (e.g. the trailing pair sentinel ffffffff); with `!==`
// an untouched NaN word reads as a change and turns a clean retime into "unexpected field(s)". Keep === so 0 vs -0
// stays equal, and add NaN-vs-NaN.
const sameValue = (x, y) => x === y || (typeof x === "number" && typeof y === "number" && Number.isNaN(x) && Number.isNaN(y));

// ---------------------------------------------------------------------------
// container
// ---------------------------------------------------------------------------
function readU16(b, o) { return b.readUInt16LE(o); }

const alignUp = (v, a) => Math.ceil(v / a) * a;

// Bound one CLIP block starting at 8-aligned `blk` within `[blk, blkLimit)` using its 64 B block header,
// CLIP v43 pointer table `ptrs[0..10]`, trailing table `u32@ptrs[10]`, and `(nTracks-1)` 28 B record array.
export function resolveClipBlockEnd(buf, blk, blkLimit, label = `block @${blk}`) {
  if (!Number.isSafeInteger(blk) || blk < 0 || blk % 8 !== 0) {
    throw new Error(`${label}: invalid 8-aligned block offset ${blk}`);
  }
  if (!Number.isSafeInteger(blkLimit) || blk + 176 > blkLimit || blkLimit > buf.length) {
    throw new Error(`${label}: block/CLIP header [${blk}..${blk + 176}) exceeds limit ${blkLimit}`);
  }
  const sub = Number(buf.readBigUInt64LE(blk + 8));
  if (sub !== blk + 64) {
    throw new Error(`${label}: block+0x08 sub pointer ${sub} != ${blk + 64}`);
  }
  if (buf.readUInt32LE(sub) !== 0x50494c43 || buf.readUInt32LE(sub + 4) !== 43) {
    throw new Error(`${label}: missing CLIP v43 header at ${sub}`);
  }
  const nTracks = buf.readUInt32LE(sub + 12);
  const nKeys = buf.readUInt32LE(sub + 16);
  const nParams = buf.readUInt32LE(sub + 20);
  if (nTracks < 1) throw new Error(`${label}: CLIP at ${sub} has nTracks=${nTracks} (< 1)`);
  const hdr3 = buf.readBigUInt64LE(blk + 24);
  if (Number(hdr3 & 0xffffffffn) !== 0 || Number(hdr3 >> 32n) !== nTracks - 1) {
    throw new Error(`${label}: block+0x18 (0x${hdr3.toString(16)}) != ((nTracks-1)<<32) for nTracks=${nTracks}`);
  }
  const ptrs = Array.from({ length: 11 }, (_, k) => Number(buf.readBigUInt64LE(sub + 24 + k * 8)));
  if (ptrs[0] !== sub + 112) throw new Error(`${label}: ptrs[0] (${ptrs[0]}) != sub+112 (${sub + 112})`);
  if (ptrs[1] - ptrs[0] !== nTracks * 40) throw new Error(`${label}: track table span ${ptrs[1] - ptrs[0]} != ${nTracks}*40`);
  if (ptrs[2] - ptrs[1] !== nKeys * 72) throw new Error(`${label}: key table span ${ptrs[2] - ptrs[1]} != ${nKeys}*72`);
  if (ptrs[3] - ptrs[2] !== nParams * 32) throw new Error(`${label}: param table span ${ptrs[3] - ptrs[2]} != ${nParams}*32`);
  for (let k = 1; k < 11; k += 1) {
    if (ptrs[k] < ptrs[k - 1]) throw new Error(`${label}: ptrs[${k}] (${ptrs[k]}) < ptrs[${k - 1}] (${ptrs[k - 1]})`);
  }
  if (ptrs[0] < blk || ptrs[10] + 16 > blkLimit) {
    throw new Error(`${label}: CLIP ptrs [${ptrs[0]}..${ptrs[10]}+16) exceed [${blk}..${blkLimit})`);
  }
  const tbl = ptrs[10];
  const C = buf.readUInt32LE(tbl);
  if (C > 4095 || tbl + 16 + C * 16 > blkLimit) {
    throw new Error(`${label}: trailing table @${tbl} (C=${C}) exceeds limit ${blkLimit}`);
  }
  let sumWin = 0;
  for (let i = 0; i < C; i += 1) sumWin += buf.readUInt32LE(tbl + 16 + i * 16 + 4) >>> 16;
  const cellsAt = tbl + 16 + C * 16;
  const cellsEnd = cellsAt + sumWin * 8;
  if (cellsEnd > blkLimit) {
    throw new Error(`${label}: trailing cells end ${cellsEnd} exceeds limit ${blkLimit}`);
  }
  const nRec = nTracks - 1;
  const hdrRecordsAt = Number(buf.readBigUInt64LE(blk + 16));
  const computedRecordsAt = alignUp(cellsEnd, 16);
  let recordsAt;
  if (nRec > 0) {
    const runOk = (at) => {
      if (!Number.isSafeInteger(at) || at < cellsEnd || at + nRec * 28 > blkLimit) return false;
      for (let i = 0; i < nRec; i += 1) {
        if (buf.readUInt32LE(at + i * 28) !== 0xffffffff) return false;
      }
      return true;
    };
    if (runOk(hdrRecordsAt)) recordsAt = hdrRecordsAt;
    else if (runOk(computedRecordsAt)) recordsAt = computedRecordsAt;
    else {
      throw new Error(`${label}: neither block+0x10 (${hdrRecordsAt}) nor align16(cellsEnd) (${computedRecordsAt}) holds ${nRec} valid 28B records within ${blkLimit}`);
    }
  } else {
    if (hdrRecordsAt !== 0 && (hdrRecordsAt < cellsEnd || hdrRecordsAt > blkLimit)) {
      throw new Error(`${label}: nRec=0 block+0x10 (${hdrRecordsAt}) outside [${cellsEnd}..${blkLimit}]`);
    }
    recordsAt = hdrRecordsAt >= cellsEnd ? hdrRecordsAt : cellsEnd;
  }
  const recordsEnd = recordsAt + nRec * 28;
  if (recordsEnd > blkLimit) throw new Error(`${label}: recordsEnd ${recordsEnd} exceeds limit ${blkLimit}`);
  const contentEnd = Math.min(alignUp(recordsEnd, 8), blkLimit);
  return { blockAt: blk, sub, nTracks, nKeys, nParams, C, sumWin, cellsEnd, recordsAt, recordsEnd, contentEnd };
}

// Bound a slot record's `u64[K]` CLIP block pointer table at `blockPtr` within `[blockPtr, ceiling)` so the
// region extent reflects ONLY the `K` blocks owned by that table, excluding unreachable trailing orphan bytes.
export function resolveClipRegion(buf, blockPtr, K, ceiling, tailTableEnd = 0, label = `clip region @${blockPtr}`) {
  if (!Number.isSafeInteger(blockPtr) || blockPtr < tailTableEnd || blockPtr % 8 !== 0) {
    throw new Error(`${label}: invalid 8-aligned array pointer ${blockPtr} (tailTableEnd ${tailTableEnd})`);
  }
  if (!Number.isInteger(K) || K < 1 || blockPtr + K * 8 > ceiling || ceiling > buf.length) {
    throw new Error(`${label}: array of K=${K} u64 pointers [${blockPtr}..${blockPtr + K * 8}) exceeds ceiling ${ceiling}`);
  }
  const blockAddrs = Array.from({ length: K }, (_, k) => Number(buf.readBigUInt64LE(blockPtr + k * 8)));
  for (let k = 0; k < K; k += 1) {
    if (blockAddrs[k] < blockPtr + K * 8 || blockAddrs[k] >= ceiling) {
      throw new Error(`${label}: entry[${k}] = ${blockAddrs[k]} outside [${blockPtr + K * 8}..${ceiling})`);
    }
    if (k > 0 && blockAddrs[k] <= blockAddrs[k - 1]) {
      throw new Error(`${label}: entries not strictly ascending at [${k}] (${blockAddrs[k - 1]} >= ${blockAddrs[k]})`);
    }
  }
  const parsedBlocks = blockAddrs.map((blk, k) => {
    const lim = k + 1 < K ? blockAddrs[k + 1] : ceiling;
    return resolveClipBlockEnd(buf, blk, lim, `${label} block[${k}] @${blk}`);
  });
  return {
    arrayAt: blockPtr,
    count: K,
    ceiling,
    extent: parsedBlocks[K - 1].contentEnd,
    blocks: parsedBlocks,
    blockAddrs,
    clipAddrs: parsedBlocks.map((b) => b.sub),
  };
}

export function readMotlist(buf) {
  if (buf.length < 64) throw new Error("file too small for a motlist header");
  const version = buf.readUInt32LE(0), tag = buf.readUInt32LE(4);
  if (tag !== 0x74736c6d) throw new Error(`not a motlist: tag 0x${tag.toString(16)} (expected "mlst")`);
  const tableOffset = Number(buf.readBigUInt64LE(16));
  const tailOffset = Number(buf.readBigUInt64LE(24));
  const nameOffset = Number(buf.readBigUInt64LE(32));
  const count = buf.readUInt32LE(48);
  let end = nameOffset;
  while (end + 1 < buf.length && (buf[end] | buf[end + 1]) !== 0) end += 2;
  const name = buf.toString("utf16le", nameOffset, end);
  const tailTableEnd = tailOffset + count * 72;
  if (tailTableEnd > buf.length) throw new Error(`slot table (tail ${tailOffset}, ${count} records) runs past EOF`);
  const slots = [];
  for (let i = 0; i < count; i += 1) {
    const rec = tailOffset + i * 72;
    const blockPtr = Number(buf.readBigUInt64LE(rec));
    const slotId = buf.readUInt32LE(rec + 8);
    const listHash = buf.readUInt32LE(rec + 16);
    const flags = buf.readUInt32LE(rec + 20);
    const clipCount = (flags >>> 24) & 0xff;
    if (!blockPtr && clipCount !== 0) {
      throw new Error(`layout check failed: slot ${slotId} (record @${rec}) has rec+0x00 = 0 but rec+0x17 = ${clipCount}`);
    }
    if (blockPtr && clipCount === 0) {
      throw new Error(`layout check failed: slot ${slotId} (record @${rec}) has rec+0x00 = ${blockPtr} but rec+0x17 = 0`);
    }
    slots.push({ index: i, rec, blockPtr, slotId, listHash, flags, clipCount });
  }
  const ptrs = [...new Set(slots.map((s) => s.blockPtr).filter(Boolean))].sort((a, b) => a - b);
  const regions = new Map();
  ptrs.forEach((p, k) => {
    const ceiling = k + 1 < ptrs.length ? ptrs[k + 1] : buf.length;
    const owners = slots.filter((s) => s.blockPtr === p);
    const maxK = Math.max(...owners.map((o) => o.clipCount));
    regions.set(p, resolveClipRegion(buf, p, maxK, ceiling, tailTableEnd, `slot(${owners.map((o) => o.slotId).join(",")}) region @${p}`));
  });
  for (const s of slots) {
    if (!s.blockPtr) {
      s.extent = null;
      s.clipAddrs = [];
      s.sharedWith = [];
      continue;
    }
    const reg = regions.get(s.blockPtr);
    s.extent = reg.blocks[s.clipCount - 1].contentEnd;
    s.clipAddrs = reg.clipAddrs.slice(0, s.clipCount);
    s.sharedWith = slots.filter((o) => o.blockPtr === s.blockPtr && o !== s).map((o) => o.slotId);
  }
  return { version, name, tableOffset, tailOffset, count, slots, blocks: ptrs, entryCount: count };
}

// A CLIP is accepted only if every geometry invariant gen.mjs uses holds (602/602 in vanilla).
export function clipStructs(buf, p, limit) {
  const found = [];
  for (let o = p; o + 112 <= limit; o += 4) if (buf.readUInt32LE(o) === 0x50494c43) found.push(o);
  return found.filter((c) => {
    if (buf.readUInt32LE(c + 4) !== 43) return false;
    const q = Array.from({ length: 11 }, (_, k) => Number(buf.readBigUInt64LE(c + 24 + k * 8)));
    if (q[0] !== c + 112) return false;
    if (q[1] < q[0] || q[2] < q[1]) return false;
    if ((q[1] - q[0]) % 40 !== 0 || (q[2] - q[1]) % 72 !== 0) return false;
    if (buf.readUInt32LE(c + 16) !== (q[2] - q[1]) / 72) return false;
    if (q[3] < q[2] || q[8] < q[3] || q[9] < q[8]) return false;
    return q.every((v) => v >= p && v <= limit);
  });
}

// ---------------------------------------------------------------------------
// decode
// ---------------------------------------------------------------------------
const asciiAt = (b, base, off) => { let e = base + off; while (e < b.length && b[e] !== 0) e += 1; return b.toString("latin1", base + off, e); };
const utf16At = (b, base, units) => { let e = base + units * 2; while (e + 1 < b.length && (b[e] | b[e + 1]) !== 0) e += 2; return b.toString("utf16le", base + units * 2, e); };

export function decodeClip(buf, names, c, limit) {
  const u32 = (o) => buf.readUInt32LE(o), u64 = (o) => Number(buf.readBigUInt64LE(o)), f32 = (o) => buf.readFloatLE(o);
  const ptrs = Array.from({ length: 11 }, (_, k) => u64(c + 24 + k * 8));
  const nKeys = u32(c + 16), nParams = u32(c + 20);
  const nTracks = (ptrs[1] - ptrs[0]) / 40;
  const asciiBase = ptrs[3], utf16Base = ptrs[8];

  const tracks = [];
  for (let t = 0; t < nTracks; t += 1) {
    const o = c + 112 + t * 40;
    const className = names.typeByMurmur.get(u32(o + 8));
    const nameOff = u32(o + 16);
    const poolName = utf16Base && nameOff * 2 < ptrs[9] - utf16Base ? utf16At(buf, utf16Base, nameOff) : "";
    tracks.push({
      index: t, at: o, kind: u32(o), kindType: u32(o) >> 16, leafKeys: u32(o) & 0xffff,
      classMurmur: u32(o + 8), classHash: u32(o + 12), nameOff,
      cls: className ?? poolName ?? `#${u32(o + 8).toString(16)}`,
      firstKey: u32(o + 32),
    });
  }
  for (let t = 0; t < tracks.length; t += 1) {
    const spanStart = tracks[t].firstKey;
    const spanEnd = t + 1 < tracks.length ? tracks[t + 1].firstKey : nKeys;
    tracks[t].keySpan = [spanStart, Math.max(spanStart, spanEnd)];
  }

  const keys = [];
  for (let k = 0; k < nKeys; k += 1) {
    const o = ptrs[1] + k * 72;
    const murmur = u32(o + 8);
    keys.push({
      index: k, at: o, start: f32(o), end: f32(o + 4), murmur,
      field: names.fieldByMurmur.get(murmur) ?? asciiAt(buf, asciiBase, u32(o + 16)) ?? `#${murmur.toString(16)}`,
      nameOff: u32(o + 16), typeId: buf[o + 45],
      target: u32(o + 32), count: u32(o + 40) & 0xffff, hi40: u32(o + 40) >>> 16,
      isContainer: CONTAINER.has(buf[o + 45]),
    });
  }
  const params = [];
  for (let k = 0; k < nParams; k += 1) {
    const o = ptrs[2] + k * 32;
    params.push({ index: k, at: o, frame: f32(o), kind: u32(o + 8), value: u32(o + 16) });
  }

  const fmtValue = (key, p) => {
    switch (key.typeId) {
      case 1: return p.value === 0 ? "false" : "true";
      case 10: return String(num(Number((p.value / 4294967296).toFixed(6))));
      case 13: return utf16At(buf, utf16Base, p.value) || `@${p.value}`;
      case 14: return asciiAt(buf, asciiBase, p.value) || `@${p.value}`;
      default: return String(p.value);
    }
  };

  // per-track view: containers are listed but not valued; scalar keys get their param run
  const bytes = [];
  for (const t of tracks) {
    const [ks, ke] = t.keySpan;
    t.keys = [];
    for (let k = ks; k < ke; k += 1) {
      const key = keys[k];
      const entry = { key, params: [] };
      if (!key.isContainer && key.count > 0) {
        for (let j = 0; j < key.count; j += 1) {
          const p = params[key.target + j];
          if (!p) break;
          entry.params.push({ param: p, text: fmtValue(key, p) });
        }
      }
      t.keys.push(entry);
    }
    t.scalars = t.keys.filter((e) => e.params.length > 0);
    t.window = t.scalars.length
      ? { start: Math.min(...t.scalars.map((e) => e.key.start)), end: Math.max(...t.scalars.map((e) => e.key.end)) }
      : null;
  }

  // trailing area: exact RE Engine layout verified across 41,880+ blocks in clip-track-add.mjs:
  //   tbl+0x00: u32 count (C), u32 padHi
  //   tbl+0x08: u64 entriesPtr (== tbl + 16)
  //   tbl+0x10: C entries x 16 B { u64 cellPtr, u32 hash, u16 ordinal (trackIdx-1), u16 winCount }
  //   cellsAt = tbl + 16 + C * 16: sum(winCount) cells x 8 B { f32 startFrame, u32 lenFrames }
  //   [cellsEnd .. recordsAt): zero cell-pad (NEVER part of pairs!)
  const trailing = { at: ptrs[10], count: 0, events: [], pairs: [], records: [], endPtr: null, valid: false, pointerMismatch: false, entriesAt: null };
  if (ptrs[10] && ptrs[10] + 16 <= limit) {
    const tbl = ptrs[10];
    const count = u32(tbl);
    trailing.entriesAt = u64(tbl + 8);
    trailing.pointerMismatch = trailing.entriesAt !== tbl + 16;
    const entriesBase = tbl + 16;
    const cellsAt = entriesBase + count * 16;
    let ok = count >= 0 && count < 4096 && !trailing.pointerMismatch && cellsAt <= limit;
    if (ok) {
      const tmp = { at: tbl, count, headerAt: tbl, events: [], pairs: [], records: [], endPtr: null, endPtrAt: null, recordsAt: null, trailer: "" };
      let sumWin = 0;
      for (let i = 0; i < count; i += 1) {
        const eo = entriesBase + i * 16;
        const hash = u32(eo);
        const meta = u32(eo + 4);
        const cellPtr = u64(eo + 8);
        const ordinal = meta & 0xffff;
        const winCount = meta >>> 16;
        tmp.events.push({ index: i, at: eo, valuePtr: cellPtr, cellPtr, hash, idx: ordinal, ordinal, flags: winCount, winCount });
        sumWin += winCount;
      }
      const cellsEnd = cellsAt + sumWin * 8;
      if (cellsEnd <= limit) {
        // Populate ONLY the `sumWin` real cells (never reading into cell-pad!) and bind each cell to its owning entry.
        const ownerByCell = new Array(sumWin).fill(null);
        for (const e of tmp.events) {
          if (e.winCount > 0 && e.cellPtr >= cellsAt && e.cellPtr + e.winCount * 8 <= cellsEnd && (e.cellPtr - cellsAt) % 8 === 0) {
            const c0 = (e.cellPtr - cellsAt) / 8;
            for (let k = 0; k < e.winCount; k += 1) ownerByCell[c0 + k] = e;
          }
        }
        for (let i = 0; i < sumWin; i += 1) {
          const co = cellsAt + i * 8;
          const own = ownerByCell[i];
          tmp.pairs.push({
            index: i, at: co, frame: f32(co), value: u32(co + 4),
            entryIndex: own ? own.index : null,
            ordinal: own ? own.ordinal : null,
            hash: own ? own.hash : null,
            winCount: own ? own.winCount : null,
          });
        }
        tmp.endPtr = cellsEnd;
        tmp.endPtrAt = tbl + 8;
        let o = Math.ceil(cellsEnd / 16) * 16;
        if (o > limit) o = cellsEnd;
        tmp.recordsAt = o;
        for (let i = 0; o + 28 <= limit - 4 && i < nTracks - 1; i += 1) {
          tmp.records.push({ index: i, at: o, words: Array.from({ length: 7 }, (_, j) => u32(o + j * 4)) });
          o += 28;
        }
        tmp.trailer = buf.subarray(o, limit).toString("hex");
        Object.assign(trailing, tmp);
        trailing.valid = true;
      }
    }
  }

  // per-track-instance class hash -> class name (UTF-16 murmur of the class)
  const clsByUtf16 = new Map();
  for (const t of tracks) if (t.cls && !t.cls.startsWith("#")) clsByUtf16.set(UTF16_NAME(t.cls), t.cls);

  return {
    // +12 is the TRACK-TABLE ENTRY COUNT (0x28 stride), not a clip id: S-D measured 445/445 clips in 769s
    // 5 motlists satisfying sub+0x0C == (keyTable - trackTable)/40, and this session re-derived it 200/200 on
    // em001 by comparing against the decoded track list. The old name is kept as an alias so existing patch
    // JSON that sets clip.clipId keeps working; print it as nTracks.
    at: c, limit, frames: f32(c + 8), clipId: u32(c + 12), nKeys, nParams, nTracks,
    ptrs, asciiBase, utf16Base, asciiLen: ptrs[8] - ptrs[3], utf16Len: ptrs[9] - ptrs[8],
    regions: {
      tracks: ptrs[0], keys: ptrs[1], params: ptrs[2], ascii: ptrs[3], utf16: ptrs[8],
      ptr9: ptrs[9], trailing: ptrs[10], asciiEnd: ptrs[8], utf16End: ptrs[9],
    },
    tracks, keys, params, trailing, fmtValue,
    asciiPool: buf.toString("latin1", ptrs[3], ptrs[8]),
    utf16Pool: buf.toString("utf16le", ptrs[8], ptrs[9]),
    clsByUtf16,
  };
}

export function readSlot(buf, names, slotId) {
  const ml = readMotlist(buf);
  const slot = ml.slots.find((s) => s.slotId === slotId);
  if (!slot) throw new Error(`no slot with motion id ${slotId} (have: ${ml.slots.map((s) => s.slotId).join(",")})`);
  if (!slot.blockPtr) throw new Error(`slot ${slotId} has no clip block (u64@rec+0 = 0)`);
  const scan = clipStructs(buf, slot.blockPtr, slot.extent);
  const cs = slot.clipAddrs;
  if (!cs.length || !cs.every((c) => scan.includes(c))) {
    throw new Error(`slot ${slotId}: pointer-table CLIP struct(s) [${cs.join(",")}] failed geometry scan in ${slot.blockPtr}..${slot.extent}`);
  }
  const dropped = scan.length > cs.length ? scan.length - cs.length : 0;
  return { ml, slot, dropped, clips: cs.map((c) => decodeClip(buf, names, c, slot.extent)) };
}

/**
 * Detach both loader-visible CLIP arrays from a private appended motlist slot,
 * erase the detached private tail CLIP bytes in place, and trim any trailing
 * unreferenced zero tail at EOF.
 *
 * The slot's payload and tail array must be unshared. Unknown block geometry is a
 * hard error. Run after slot-donor's copied-span and trailing-pointer fixes and,
 * when appending several slots, after all appends and before rewriting the list.
 * Existing readers and the command line retain their original behavior.
 *
 * @returns {{out: Buffer, info: object}} A new buffer; the input is not modified.
 */
export function clearSlotEvents(buf, slotId) {
  const fail = (message) => { throw new Error(`clearSlotEvents: ${message}`); };
  const require = (condition, message) => { if (!condition) fail(message); };
  const u64 = (bytes, at) => {
    require(Number.isSafeInteger(at) && at >= 0 && at + 8 <= bytes.length, `u64 offset ${at} outside buffer`);
    const v = bytes.readBigUInt64LE(at);
    require(v <= BigInt(Number.MAX_SAFE_INTEGER), `pointer at ${at} is too large`);
    return Number(v);
  };
  require(Buffer.isBuffer(buf), "expected a Buffer");
  require(Number.isInteger(slotId) && slotId >= 0 && slotId <= 0xffffffff, "invalid slot id");
  const ml = readMotlist(buf);
  require(ml.version === 528, "only motlist.528 is supported");
  const matches = ml.slots.filter((s) => s.slotId === slotId);
  require(matches.length === 1, `slot ${slotId} is missing or duplicated`);
  const slot = matches[0];
  const model = parseMotlistModel(buf);
  require(model.loader === "ok", `input loader model failed: ${model.loader}`);
  const pi = model.entries[slot.index], payload = model.payloads[pi];
  require(payload?.kind === "mot", `slot ${slotId} is not a mot payload`);
  require(model.entries.filter((index) => index === pi).length === 1, `slot ${slotId} shares a payload`);
  require(payload.postStart >= 128 && payload.postStart < payload.size && payload.at + payload.size <= model.tailAt,
    "invalid payload bounds or post offset");
  const tailCount = buf[slot.rec + 0x17];
  const payloadCount = buf[payload.at + 0x74];
  const payloadArray = u64(buf, payload.at + 0x30);
  require(tailCount > 0 && slot.blockPtr > 0 && !slot.sharedWith.length,
    `slot ${slotId} needs a nonempty, private tail CLIP array`);
  require(payloadCount > 0 && payloadArray >= payload.postStart && payloadArray + payloadCount * 8 <= payload.size,
    `slot ${slotId} needs a bounded payload CLIP array`);

  // The strict reader takes offsets relative to its buffer. A payload subarray
  // therefore preserves the mot-relative pointer coordinates used by the loader.
  const clipModel = readClipModel(buf), record = clipModel.slots[slot.index];
  const region = clipModel.regions.get(slot.blockPtr);
  require(record?.slotId === slotId && record.K === tailCount && region && region.slots.length === 1 && !region.problems.length,
    "tail array or ownership geometry is not understood");
  const tailBlocks = Array.from({ length: tailCount }, (_, i) => u64(buf, slot.blockPtr + i * 8));
  const motBuf = buf.subarray(payload.at, payload.at + payload.size);
  const motBlocks = Array.from({ length: payloadCount }, (_, i) => u64(motBuf, payloadArray + i * 8));
  const parseBlocks = (bytes, blocks, lo, end, label) => {
    require(blocks.length > 0 && blocks.every((p, i) => p >= lo && p + 176 <= end && p % 8 === 0 && (!i || p > blocks[i - 1])),
      `${label} block order or bounds are not understood`);
    return blocks.map((p, i) => {
      const c = parseClipStrict(bytes, p, blocks[i + 1] ?? end);
      const root = c.tracks[0];
      require(c.nTracks >= 1 && root?.cls === "Root" && root.childCount === c.nTracks - 1 && root.leafKeys === 0 && root.firstKey === 0,
        `${label} block ${i} has an unknown Root track`);
      require(c.trailing.padHi === 0, `${label} block ${i} has unknown trailing metadata`);
      return { block: p, clip: c.sub, tracks: c.nTracks - 1, keys: c.nKeys, params: c.nParams, entries: c.trailing.C };
    });
  };
  require(tailBlocks.every((p, i) => p >= slot.blockPtr + tailCount * 8 && p < slot.extent && region.blocks[i] === p),
    "tail array points outside its private region");
  const tail = parseBlocks(buf, tailBlocks, slot.blockPtr + tailCount * 8, slot.extent, "tail");
  const payloadClips = parseBlocks(motBuf, motBlocks, payloadArray + payloadCount * 8, payload.size, "payload");

  const eraseStart = slot.blockPtr;
  const eraseEnd = slot.extent;
  const out = Buffer.from(buf);
  out.writeBigUInt64LE(0n, slot.rec);
  out[slot.rec + 0x17] = 0;
  out.writeBigUInt64LE(0n, payload.at + 0x30);
  out[payload.at + 0x74] = 0;
  // Erase the detached private tail CLIP array + blocks in place so no orphan CLIP structs
  // or stale tail pointers remain even when clearing an intermediate slot in a multi-slot batch.
  out.fill(0, eraseStart, eraseEnd);

  // Trim any trailing unreferenced zero tail at EOF (both zeroed donor CLIP regions and their
  // alignment pads) down to the highest remaining referenced tail offset.
  const tailTableEnd = ml.tailOffset + ml.count * 72;
  const w40 = u64(out, 40);
  let minKeep = tailTableEnd;
  for (const s of ml.slots) {
    if (s.index === slot.index || !s.blockPtr) continue;
    if (s.extent > minKeep) minKeep = s.extent;
  }
  let cut = out.length;
  if (w40 === 0 && minKeep < out.length) {
    while (cut > minKeep && out[cut - 1] === 0) cut -= 1;
    if (cut > minKeep) cut = Math.min(out.length, alignUp(cut, 8));
  }
  const trimmedTailBytes = out.length - cut;
  const finalOut = trimmedTailBytes > 0 ? Buffer.from(out.subarray(0, cut)) : out;

  const mlAfter = readMotlist(finalOut);
  const slotAfter = mlAfter.slots[slot.index];
  require(slotAfter && slotAfter.blockPtr === 0 && slotAfter.clipCount === 0 && slotAfter.extent === null,
    "post-clear slot record verification failed");

  return {
    out: finalOut,
    info: {
      slotId,
      payloadIndex: pi,
      tail: {
        count: tailCount,
        array: slot.blockPtr,
        clips: tail,
        erasedSpan: [eraseStart, eraseEnd],
        trimmedTailBytes,
      },
      payload: { count: payloadCount, array: payloadArray, at: payload.at, clips: payloadClips },
    },
  };
}

// ---------------------------------------------------------------------------
// canonical field map (the diff domain for `set`)
// ---------------------------------------------------------------------------
export function fieldMap(clip) {
  const m = new Map();
  m.set("clip.frames", clip.frames);
  m.set("clip.clipId", clip.clipId);
  m.set("clip.nKeys", clip.nKeys);
  m.set("clip.nParams", clip.nParams);
  m.set("clip.nTracks", clip.nTracks);
  clip.ptrs.forEach((v, i) => m.set(`clip.ptr${i}`, v));
  for (const t of clip.tracks) {
    m.set(`t${t.index}.kind`, t.kind);
    m.set(`t${t.index}.cls`, t.cls);
    m.set(`t${t.index}.nameOff`, t.nameOff);
    m.set(`t${t.index}.firstKey`, t.firstKey);
    m.set(`t${t.index}.classMurmur`, t.classMurmur);
  }
  for (const k of clip.keys) {
    m.set(`k${k.index}.start`, k.start);
    m.set(`k${k.index}.end`, k.end);
    m.set(`k${k.index}.murmur`, k.murmur);
    m.set(`k${k.index}.typeId`, k.typeId);
    m.set(`k${k.index}.target`, k.target);
    m.set(`k${k.index}.count`, k.count);
    m.set(`k${k.index}.at`, k.at);
  }
  for (const p of clip.params) {
    m.set(`p${p.index}.frame`, p.frame);
    m.set(`p${p.index}.kind`, p.kind);
    m.set(`p${p.index}.value`, p.value);
    m.set(`p${p.index}.at`, p.at);
  }
  const tr = clip.trailing;
  m.set("tr.count", tr.count);
  tr.events.forEach((e, i) => {
    m.set(`ev${i}.valuePtr`, e.valuePtr); m.set(`ev${i}.hash`, e.hash);
    m.set(`ev${i}.idx`, e.idx); m.set(`ev${i}.flags`, e.flags);
  });
  tr.pairs.forEach((p, i) => { m.set(`fv${i}.frame`, p.frame); m.set(`fv${i}.value`, p.value); });
  tr.records.forEach((r, i) => r.words.forEach((w, j) => m.set(`fl${i}.w${j}`, w)));
  m.set("tr.endPtr", tr.endPtr);
  return m;
}

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------
const hx = (v) => `0x${(v >>> 0).toString(16)}`;
const f2 = (v) => (Number.isInteger(v) ? String(v) : v.toFixed(3));

export function describeClip(buf, clip, blockPtr = null, out = console.log) {
  out(`CLIP @${clip.at}${blockPtr !== null ? ` (block ${blockPtr} +${clip.at - blockPtr})` : ""}; struct ends where the block ends: ${clip.limit}`);
  out(`  tag "CLIP" v${buf.readUInt32LE(clip.at + 4)}, frames(f32@+8)=${f2(clip.frames)}, nTracks(u32@+12)=${clip.nTracks}, nKeys(u32@+16)=${clip.nKeys}, nParams(u32@+20)=${clip.nParams}, tracks(derived)=${clip.nTracks}`);
  const r = clip.regions;
  out(`  regions: tracks ${r.tracks} (-${clip.at})=+${r.tracks - clip.at} (${clip.nTracks}*40) | keys ${r.keys}=+${r.keys - clip.at} (${clip.nKeys}*72) | params ${r.params}=+${r.params - clip.at} (${clip.nParams}*32)`);
  out(`           ascii ${r.ascii}=+${r.ascii - clip.at} (${clip.asciiLen} B) | utf16 ${r.utf16}=+${r.utf16 - clip.at} (${clip.utf16Len} B) | ptr9 ${r.ptr9} | trailing ${r.trailing}=+${r.trailing - clip.at}`);
  out(`  ptr table: ${clip.ptrs.map((v, i) => `p${i}=${v}`).join(" ")}`);
  out(`  ASCII pool: ${JSON.stringify(clip.asciiPool.slice(0, 240))}${clip.asciiPool.length > 240 ? "…" : ""}`);
  out(`  UTF16 pool: ${JSON.stringify(clip.utf16Pool.slice(0, 240))}${clip.utf16Pool.length > 240 ? "…" : ""}`);
  for (const t of clip.tracks) {
    const win = t.window ? `${f2(t.window.start)}-${f2(t.window.end)}` : "-";
    out(`  t${String(t.index).padStart(2)} @${t.at} kind=${t.kind} (${hx(t.kindType)}<<16|${t.leafKeys}) ${t.cls} nameOff=${t.nameOff} keys[${t.keySpan[0]}..${t.keySpan[1] - 1}] window=${win}`);
    for (const e of t.keys) {
      const k = e.key;
      const head = `      k${String(k.index).padStart(2)} @${k.at} ${f2(k.start)}-${f2(k.end)} ${String(k.field).padEnd(20)} ${(TYPES[k.typeId] ?? k.typeId).padEnd(6)}` +
        (k.isContainer ? ` container target=k${k.target} n=${k.count}` : ` target=p${k.target} n=${k.count}`);
      if (e.params.length) {
        const vals = e.params.map((p) => `${p.text}@${f2(p.param.frame)}(p${p.param.index}@${p.param.at})`);
        out(`${head} = ${[...new Set(vals.map((v) => v.split("@")[0]))].join("|")}  [${vals.join(" ")}]`);
      } else out(head);
    }
  }
  // ---- checks (every one is a property the writer relies on) ----
  const tr = clip.trailing;
  const scalar = clip.keys.filter((k) => !k.isContainer);
  let tile = 0, tileOk = true;
  for (const k of scalar) { if (k.count > 0 && k.target !== tile) tileOk = false; if (k.count > 0) tile += k.count; }
  const lastKey = clip.keys.reduce((m, k) => Math.max(m, k.end, k.start), -Infinity);
  const lastPair = tr.count ? Math.max(...tr.pairs.map((p) => p.frame)) : -Infinity;
  const windowMismatch = [];
  for (const t of clip.tracks) {
    for (const e of t.scalars) {
      const ps = e.params.map((p) => p.param.frame);
      if (ps[0] !== e.key.start) windowMismatch.push(`k${e.key.index}.start=${f2(e.key.start)}!=p${e.params[0].param.index}@${f2(ps[0])}`);
      if (ps[ps.length - 1] !== e.key.end) windowMismatch.push(`k${e.key.index}.end=${f2(e.key.end)}!=p${e.params[e.params.length - 1].param.index}@${f2(ps[ps.length - 1])}`);
    }
  }
  out(`  CHK param tiling: ${tileOk ? "ok" : "BROKEN"} (scalar runs contiguous from 0, sum ${tile} = nParams ${clip.nParams}? ${tile === clip.nParams ? "yes" : "NO"})`);
  const empty = clip.nKeys === 0;
  out(`  CHK frames(f32@+8)=${f2(clip.frames)} vs last key frame ${f2(lastKey)} / last trailing pair ${f2(lastPair)}: ${empty ? `empty clip (${clip.nKeys} keys)${clip.frames === -1 ? " with the -1 marker, as vanilla does" : ""}` : clip.frames === lastKey || clip.frames === lastPair ? "equals the last keyed frame" : "MISMATCH"}`);
  out(`  CHK key window == first/last param frame: ${windowMismatch.length ? `MISMATCH ${windowMismatch.slice(0, 6).join(", ")}${windowMismatch.length > 6 ? " …" : ""}` : "ok on all scalar keys"}`);
  if (tr.count) {
    const bad = [];
    let ok = 0;
    for (const t of clip.tracks) {
      if (!t.window) continue;
      const pair = tr.pairs[t.index - 1];
      if (!pair) { bad.push(`t${t.index}: no pair`); continue; }
      if (pair.frame === t.window.start && pair.value === t.window.end - t.window.start + 1) ok += 1;
      else bad.push(`t${t.index}: pair{${f2(pair.frame)},${pair.value}} vs window{${f2(t.window.start)},${f2(t.window.end - t.window.start + 1)}}`);
    }
    out(`  CHK trailing pair[i-1] mirrors {track first frame, window length}: ${ok}/${ok + bad.length} tracks${bad.length ? ` — differs on ${bad.slice(0, 4).join("; ")}${bad.length > 4 ? " …" : ""} (semantics [U], see report)` : ""}`);
  }
  if (tr.count) {
    out(`  trailing @${tr.at}: ${tr.count} records (${tr.count} * 16 B) + endPtr@${tr.endPtrAt}=${tr.endPtr} + ${tr.count + 1} frame/value pairs + ${tr.records.length} * 28 B`);
    for (const e of tr.events) {
      const who = tr.pairs.find((p) => p.at === e.valuePtr);
      const cls = clip.clsByUtf16.get(e.hash) ?? hx(e.hash);
      const t = clip.tracks[e.idx + 1];
      out(`    ev${e.index} @${e.at} track=${t ? `t${t.index}` : `#${e.idx + 1}`} class=${cls} valuePtr=${e.valuePtr}${who ? ` -> {frame ${f2(who.frame)}, value ${who.value}}` : ""} idx=${e.idx} flags=${e.flags}`);
    }
    out(`    pairs: ${tr.pairs.map((p) => `{${f2(p.frame)},${p.value}}@${p.at}`).join(" ")}`);
    out(`    28B:   ${tr.records.map((rec) => `[${rec.words.map((w) => hx(w)).join(",")}]@${rec.at}`).join(" ")}`);
    out(`    trailer: ${tr.trailer}`);
  } else if (tr.at) {
    out(`  trailing @${tr.at}: no decodable per-track area (count 0 or failed the end-pointer plausibility check); ptr10 ${tr.at}, ptr9 ${clip.regions.ptr9}`);
  }
}

export function listSlot(buf, slotId, { json = false } = {}) {
  const names = loadNames();
  const { ml, slot, dropped, clips } = readSlot(buf, names, slotId);
  if (dropped) console.error(`note: slot ${slotId}: ${dropped} CLIP struct(s) beyond the declared count were ignored (phantom / superseded block)`);
  if (json) {
    const strip = (c) => ({
      at: c.at, frames: c.frames, clipId: c.clipId, nKeys: c.nKeys, nParams: c.nParams,
      tracks: c.tracks.map((t) => ({
        index: t.index, at: t.at, cls: t.cls, kind: t.kind, nameOff: t.nameOff,
        keySpan: t.keySpan, window: t.window,
        keys: t.keys.map((e) => ({
          key: e.key.index, at: e.key.at, start: e.key.start, end: e.key.end, field: e.key.field,
          type: TYPES[e.key.typeId] ?? e.key.typeId, target: e.key.target, count: e.key.count,
          params: e.params.map((p) => ({ param: p.param.index, at: p.param.at, frame: p.param.frame, value: p.param.value, text: p.text })),
        })),
      })),
      trailing: c.trailing, asciiPool: c.asciiPool, utf16Pool: c.utf16Pool,
    });
    return { file: ml.name, slots: ml.count, slot: { index: slot.index, slotId: slot.slotId, blockPtr: slot.blockPtr, extent: slot.extent, flags: slot.flags, sharedWith: slot.sharedWith }, clips: clips.map(strip) };
  }
  console.log(`motlist "${ml.name}" v${ml.version}, ${ml.count} slots, table ${ml.tableOffset}, tail ${ml.tailOffset}`);
  console.log(`slot id ${slot.slotId} (index ${slot.index}) rec @${slot.rec}: block ${slot.blockPtr}..${slot.extent} (${slot.extent - slot.blockPtr} B), listHash ${hx(slot.listHash)}, flags ${hx(slot.flags)}${slot.sharedWith.length ? `, BLOCK SHARED WITH slot(s) ${slot.sharedWith.join(",")}` : ""}`);
  console.log(`block header: ${Array.from({ length: 16 }, (_, i) => buf.readUInt32LE(slot.blockPtr + i * 4).toString(16)).join(" ")}`);
  console.log(`CLIP structs in block: ${clips.length}`);
  for (const [i, c] of clips.entries()) {
    console.log(`\n--- clip ${i} ---`);
    describeClip(buf, c, slot.blockPtr);
  }
  return { ml, slot, clips };
}

// ---------------------------------------------------------------------------
// set
// ---------------------------------------------------------------------------
const ALLOWED = {
  key: new Set(["start", "end"]),
  param: new Set(["frame", "value"]),
  clip: new Set(["frames"]),
  pair: new Set(["pairFrame", "pairValue"]),
};

// One patch op expands to one or more word targets. `retime` is the composite: it moves a whole
// track's window (every key's start/end), linearly re-maps every param sample frame inside that
// track, and keeps the trailing per-track pair {first frame, window length} in step. Every word it
// touches is reported, so the audit trail stays per-word.
function expandPatch(clip, p, opIndex) {
  const where = `patch[${opIndex}]`;
  const KNOWN = new Set(["frames", "retime", "pairFrame", "pairValue", "start", "end", "frame", "value"]);
  if (!KNOWN.has(p.field)) {
    throw new Error(`${where}: unknown field "${p.field}" (allowed: clip frames|retime|pairFrame|pairValue, key start|end, param frame|value); counts, pointers and region sizes cannot be patched, they would change the file size`);
  }
  const t = (i) => {
    const tr = clip.tracks[i];
    if (!tr) throw new Error(`${where}: no track ${i} (clip has ${clip.nTracks})`);
    return tr;
  };
  if (p.field === "frames") {
    if (p.key !== undefined || p.param !== undefined || p.track !== undefined) throw new Error(`${where}: "frames" is a clip field; drop track/key/param`);
    return [{ kind: "clip", at: clip.at + 8, enc: "f32", path: "clip.frames", label: "clip frames", value: p.value }];
  }
  if (p.field === "retime") {
    if (p.track === undefined) throw new Error(`${where}: "retime" needs "track"`);
    const tr = t(p.track);
    const [ks, ke] = tr.keySpan;
    if (ks >= ke) throw new Error(`${where}: track ${p.track} (${tr.cls}) has no keys`);
    if (typeof p.start !== "number" || typeof p.end !== "number") throw new Error(`${where}: "retime" needs numeric start and end`);
    if (p.end < p.start) throw new Error(`${where}: retime end ${p.end} < start ${p.start}`);
    const oldStart = tr.window ? tr.window.start : clip.keys[ks].start;
    const oldEnd = tr.window ? tr.window.end : clip.keys[ks].end;
    const map = (f) => (oldEnd > oldStart ? p.start + ((f - oldStart) * (p.end - p.start)) / (oldEnd - oldStart) : p.start);
    const out = [];
    for (let k = ks; k < ke; k += 1) {
      const key = clip.keys[k];
      out.push({ kind: "key", at: key.at, enc: "f32", path: `k${key.index}.start`, label: `key k${key.index} (${key.field}) start`, value: p.start });
      out.push({ kind: "key", at: key.at + 4, enc: "f32", path: `k${key.index}.end`, label: `key k${key.index} (${key.field}) end`, value: p.end });
    }
    for (const e of tr.scalars) {
      for (const s of e.params) {
        const nf = Math.round(map(s.param.frame) * 1000) / 1000;
        out.push({ kind: "param", at: s.param.at, enc: "f32", path: `p${s.param.index}.frame`, label: `param p${s.param.index} (${e.key.field}) frame`, value: nf });
      }
    }
    // Match the exact owning trailing cell first (ordinal === trackIndex - 1 from the tbl+16 entry table),
    // preventing cross-track hijacking of another track's [0..0] cell (e.g. EnemyRefreshTargetPosTrack)
    // and never touching alignment cell-pad bytes past sumWin cells.
    const pool = p.__pairPool ?? [];
    const wantOrdinal = p.track - 1;
    let pick = pool.findIndex((i) => clip.trailing.pairs[i].ordinal === wantOrdinal && clip.trailing.pairs[i].frame === oldStart && clip.trailing.pairs[i].value === oldEnd - oldStart + 1);
    if (pick < 0) pick = pool.findIndex((i) => clip.trailing.pairs[i].ordinal === wantOrdinal);
    if (pick < 0) pick = pool.findIndex((i) => clip.trailing.pairs[i].ordinal == null && clip.trailing.pairs[i].frame === oldStart && clip.trailing.pairs[i].value === oldEnd - oldStart + 1);
    if (pick < 0) pick = pool.findIndex((i) => clip.trailing.pairs[i].ordinal == null && clip.trailing.pairs[i].frame === oldStart);
    if (pick >= 0) {
      const pi = pool.splice(pick, 1)[0];
      const pair = clip.trailing.pairs[pi];
      out.push({ kind: "pair", at: pair.at, enc: "f32", path: `fv${pi}.frame`, label: `trailing pair ${pi} frame (track t${p.track})`, value: p.start });
      if (pair.value === oldEnd - oldStart + 1 || pair.ordinal === wantOrdinal) {
        out.push({ kind: "pair", at: pair.at + 4, enc: "u32", path: `fv${pi}.value`, label: `trailing pair ${pi} value (track t${p.track} window length)`, value: p.end - p.start + 1 });
      } else {
        p.__note = `trailing pair ${pi} {${pair.frame},${pair.value}}: frame follows the track, value ${pair.value} != old window length ${oldEnd - oldStart + 1}, left as is`;
      }
    } else {
      p.__note = `no free trailing pair owned by track t${p.track} (ordinal ${wantOrdinal}); pairs left as they are`;
    }
    return out;
  }
  if (p.field === "pairFrame" || p.field === "pairValue") {
    if (!ALLOWED.pair.has(p.field)) throw new Error(`${where}: unknown field "${p.field}"`);
    const i = p.pair ?? (p.track !== undefined ? p.track - 1 : undefined);
    const pair = clip.trailing.pairs[i];
    if (!pair) throw new Error(`${where}: no trailing pair ${i} (clip trailing count ${clip.trailing.count})`);
    return [{ kind: "pair", at: pair.at + (p.field === "pairFrame" ? 0 : 4), enc: p.field === "pairFrame" ? "f32" : "u32", path: `fv${i}.${p.field === "pairFrame" ? "frame" : "value"}`, label: `trailing pair ${i} ${p.field === "pairFrame" ? "frame" : "value"}`, value: p.value }];
  }
  if (p.key === undefined) throw new Error(`${where}: needs "key" (and "track") or a clip/pair field`);
  let keyIndex = p.key;
  if (p.track !== undefined) {
    const tr = t(p.track);
    const [ks, ke] = tr.keySpan;
    if (p.key < 0 || ks + p.key >= ke) throw new Error(`${where}: track ${p.track} spans keys ${ks}..${ke - 1}; key ${p.key} out of range`);
    keyIndex = ks + p.key;
  }
  const key = clip.keys[keyIndex];
  if (!key) throw new Error(`${where}: no key ${keyIndex}`);
  if (p.param === undefined && ALLOWED.key.has(p.field)) {
    const off = p.field === "start" ? 0 : 4;
    return [{ kind: "key", at: key.at + off, enc: "f32", path: `k${key.index}.${p.field}`, label: `key k${key.index} (${key.field}) ${p.field}`, value: p.value }];
  }
  if (p.param === undefined) throw new Error(`${where}: field "${p.field}" is a param field; needs "param" index`);
  if (!ALLOWED.param.has(p.field)) throw new Error(`${where}: param field must be one of ${[...ALLOWED.param].join("/")} (got "${p.field}")`);
  if (key.isContainer) throw new Error(`${where}: key k${keyIndex} (${key.field}) is a container; its target is a key index, not a param run`);
  if (p.param < 0 || p.param >= key.count) throw new Error(`${where}: key k${keyIndex} has ${key.count} param(s); param ${p.param} out of range`);
  const param = clip.params[key.target + p.param];
  if (!param) throw new Error(`${where}: param index ${key.target + p.param} out of range`);
  const off = p.field === "frame" ? 0 : 16;
  return [{
    kind: "param", at: param.at + off, enc: p.field === "frame" ? "f32" : "u32",
    path: `p${param.index}.${p.field}`, label: `param p${param.index} (${key.field}) ${p.field}`, value: p.value,
  }];
}

function encodeValue(enc, value) {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`value must be a finite number (got ${JSON.stringify(value)})`);
  if (enc === "f32") {
    const f = Math.fround(value);
    if (Math.abs(f - value) > 1e-4 * Math.max(1, Math.abs(value))) throw new Error(`value ${value} is not representable as f32 (nearest ${f})`);
    return { write: (buf, at) => buf.writeFloatLE(f, at), read: (buf, at) => buf.readFloatLE(at), stored: f };
  }
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error(`value must be a u32 integer (got ${value})`);
  return { write: (buf, at) => buf.writeUInt32LE(value, at), read: (buf, at) => buf.readUInt32LE(at), stored: value };
}

export function applyPatches(inPath, outPath, patchSpec) {
  const names = loadNames();
  const inBuf = fs.readFileSync(inPath);
  const ml = readMotlist(inBuf);
  const ops = Array.isArray(patchSpec) ? patchSpec : patchSpec.patches;
  if (!Array.isArray(ops) || !ops.length) throw new Error("patch file must be a non-empty array (or {patches:[...]})");

  const bySlot = new Map();
  for (const [i, p] of ops.entries()) {
    if (p.slot === undefined) throw new Error(`patch[${i}]: needs "slot" (motion id)`);
    if (!bySlot.has(p.slot)) bySlot.set(p.slot, []);
    bySlot.get(p.slot).push([i, p]);
  }

  const outBuf = Buffer.from(inBuf);
  const resolved = [];
  const notes = [];
  for (const [slotId, list] of bySlot) {
    const slot = ml.slots.find((s) => s.slotId === slotId);
    if (!slot) throw new Error(`slot ${slotId} not in ${path0(inPath)} (ids: ${ml.slots.map((s) => s.slotId).join(",")})`);
    if (!slot.blockPtr) throw new Error(`slot ${slotId} has no clip block`);
    const clipAddrs = slot.clipAddrs;
    const scanAddrs = clipStructs(inBuf, slot.blockPtr, slot.extent);
    if (!clipAddrs.every((c) => scanAddrs.includes(c))) {
      throw new Error(`slot ${slotId}: pointer-table CLIP struct(s) failed geometry scan in ${slot.blockPtr}..${slot.extent}`);
    }
    const pairPools = clipAddrs.map((addr) => decodeClip(inBuf, names, addr, slot.extent).trailing.pairs.map((_, i) => i));
    for (const [i, p] of list) {
      const clipIdx = p.clip ?? 0;
      const addr = clipAddrs[clipIdx];
      if (addr === undefined) throw new Error(`patch[${i}]: slot ${slotId} has ${clipAddrs.length} CLIP struct(s); clip ${clipIdx} does not exist`);
      const clip = decodeClip(inBuf, names, addr, slot.extent);
      p.__pairPool = pairPools[clipIdx];
      for (const r of expandPatch(clip, p, i)) {
        const enc = encodeValue(r.enc, r.value);
        const before = enc.read(inBuf, r.at);
        resolved.push({ opIndex: i, slotId, clipIdx, ...r, enc, before, after: enc.stored });
      }
      if (p.__note) notes.push(`patch[${i}] slot ${slotId}: ${p.__note}`);
      else notes.push(...[]);
    }
  }
  for (const r of resolved) r.enc.write(outBuf, r.at);

  const changed = [];
  for (let o = 0; o + 4 <= outBuf.length; o += 4) if (outBuf.readUInt32LE(o) !== inBuf.readUInt32LE(o)) changed.push(o);
  for (const r of resolved) r.unchanged = r.before === r.after;
  const expected = [...new Set(resolved.filter((r) => !r.unchanged).map((r) => r.at))].sort((a, b) => a - b);
  if (outBuf.length !== inBuf.length) throw new Error(`length changed: ${inBuf.length} -> ${outBuf.length} (refused)`);
  const extra = changed.filter((o) => !expected.includes(o));
  const missing = expected.filter((o) => !changed.includes(o));
  if (extra.length || missing.length) {
    throw new Error(`byte diff is not exactly the patched words (extra ${extra.join(",") || "none"}; not written ${missing.join(",") || "none"})`);
  }
  // decoded-field diff on the same addresses (nothing moved, so a re-decode must agree everywhere else)
  const mlOut = readMotlist(outBuf);
  const fieldDiff = [];
  for (const [slotId] of bySlot) {
    const slot = ml.slots.find((s) => s.slotId === slotId);
    const slotOut = mlOut.slots.find((s) => s.slotId === slotId);
    if (!slotOut || slotOut.extent !== slot.extent) throw new Error(`slot ${slotId} extent changed after patch`);
    for (const [ci, addr] of slot.clipAddrs.entries()) {
      const a = fieldMap(decodeClip(inBuf, names, addr, slot.extent));
      const b = fieldMap(decodeClip(outBuf, names, addr, slot.extent));
      if (a.size !== b.size) throw new Error(`decode shape changed for slot ${slotId} clip ${ci}`);
      for (const [k, v] of a) if (!sameValue(b.get(k), v)) fieldDiff.push({ slotId, clipIdx: ci, path: k, before: v, after: b.get(k) });
    }
  }
  const expectedPaths = resolved.filter((r) => !r.unchanged).map((r) => `${r.slotId}:${r.clipIdx}:${r.path}`);
  const actualPaths = fieldDiff.map((d) => `${d.slotId}:${d.clipIdx}:${d.path}`);
  const unexpected = actualPaths.filter((x) => !expectedPaths.includes(x));
  if (unexpected.length) throw new Error(`decoded diff contains unexpected field(s): ${unexpected.join(", ")}`);

  fs.writeFileSync(outPath, outBuf);
  return { inPath, outPath, bytes: inBuf.length, slots: ml.count, resolved, changed, fieldDiff, notes };
}

const path0 = (p) => p.split(/[\\/]/).pop();

// ---------------------------------------------------------------------------
// clone-block: give one slot its own deep copy of a shared clip block
// ---------------------------------------------------------------------------
const align8 = (v) => (v + 7) & ~7;

// Every 8-aligned u64 whose value lands inside the block is a pointer candidate. Each one must sit at
// a position this decoder understands: the block header (before the first CLIP), a CLIP ptr[] slot,
// the per-CLIP trailing record area (event valuePtrs + the end pointer), or the gap between one CLIP's
// trailing end and the next CLIP start (per-CLIP sub-headers live there in multi-CLIP blocks).
// Anything else is refused instead of rewritten.
export function classifyBlockPointers(blockPtr, blockEnd, clips) {
  const at = new Map();
  const firstClip = clips.length ? clips[0].at : blockEnd;
  for (let o = blockPtr; o < firstClip; o += 8) at.set(o, "header");
  clips.forEach((c, i) => {
    for (let k = 0; k < 11; k += 1) at.set(c.at + 24 + k * 8, "clipPtr");
    const tr = c.trailing;
    if (tr.count) {
      for (const e of tr.events) at.set(e.at, "trailing");
      at.set(tr.endPtrAt, "trailing");
    }
    const next = i + 1 < clips.length ? clips[i + 1].at : blockEnd;
    const trailEnd = tr.count && tr.recordsAt ? align8(tr.recordsAt + tr.count * 28 + 4) : (tr.count ? align8(tr.endPtrAt + 8 + (tr.count + 1) * 8) : c.at);
    for (let o = Math.min(trailEnd, next); o < next; o += 8) if (!at.has(o)) at.set(o, "gap");
  });
  return at;
}

export function blockSignature(buf, blockPtr, clips) {
  // decoded structure with block-relative addresses: two blocks with equal signatures hold the same data
  const sig = [];
  for (const c of clips) {
    const rel = (v) => (v >= blockPtr ? v - blockPtr : v);
    sig.push({ kind: "clip", at: rel(c.at), frames: c.frames, clipId: c.clipId, nKeys: c.nKeys, nParams: c.nParams, nTracks: c.nTracks, ptrs: c.ptrs.map(rel) });
    for (const t of c.tracks) sig.push({ kind: "track", at: rel(t.at), cls: t.cls, k: t.kind, nameOff: t.nameOff, firstKey: t.firstKey, span: t.keySpan });
    for (const k of c.keys) sig.push({ kind: "key", at: rel(k.at), start: k.start, end: k.end, murmur: k.murmur, type: k.typeId, target: k.target, count: k.count });
    for (const p of c.params) sig.push({ kind: "param", at: rel(p.at), frame: p.frame, kind: p.kind, value: p.value });
    const tr = c.trailing;
    sig.push({ kind: "trailing", at: rel(tr.at), count: tr.count, valid: tr.valid, endPtr: tr.endPtr === null ? null : rel(tr.endPtr) });
    for (const e of tr.events) sig.push({ kind: "event", at: rel(e.at), valuePtr: rel(e.valuePtr), hash: e.hash, idx: e.idx, flags: e.flags });
    for (const p of tr.pairs) sig.push({ kind: "pair", at: rel(p.at), frame: p.frame, value: p.value });
    for (const r of tr.records) sig.push({ kind: "rec", at: rel(r.at), words: r.words });
  }
  return JSON.stringify(sig);
}

export function cloneBlock(inPath, outPath, slotId) {
  const names = loadNames();
  const inBuf = fs.readFileSync(inPath);
  const ml = readMotlist(inBuf);
  const slot = ml.slots.find((s) => s.slotId === slotId);
  if (!slot) throw new Error(`no slot with motion id ${slotId}`);
  if (!slot.blockPtr) throw new Error(`slot ${slotId} has no clip block; nothing to clone`);
  const oldStart = slot.blockPtr, oldEnd = slot.extent;
  const len = oldEnd - oldStart;
  const clips = clipStructs(inBuf, oldStart, oldEnd).map((c) => decodeClip(inBuf, names, c, oldEnd));
  if (!clips.length) throw new Error(`slot ${slotId}: block ${oldStart} has no valid CLIP struct`);

  const classified = classifyBlockPointers(oldStart, oldEnd, clips);
  const cands = [];
  for (let o = oldStart; o + 8 <= oldEnd; o += 8) {
    const v = Number(inBuf.readBigUInt64LE(o));
    if (v < oldStart || v >= oldEnd) continue;
    cands.push({ at: o, value: v, cls: classified.get(o) ?? null });
  }
  const unknown = cands.filter((c) => !c.cls);
  if (unknown.length) {
    throw new Error(`refused: ${unknown.length} in-block pointer candidate(s) at positions this decoder does not classify — ` +
      unknown.map((c) => `+${c.at - oldStart} -> +${c.value - oldStart}`).join(", ") +
      ` (multi-CLIP blocks are only relocatable when every candidate sits in the header, a CLIP ptr[] slot, a trailing record area or a CLIP gap)`);
  }

  const newStart = align8(inBuf.length);
  const pad = newStart - inBuf.length;
  const delta = newStart - oldStart;
  const outBuf = Buffer.alloc(newStart + len);
  inBuf.copy(outBuf, 0);
  inBuf.copy(outBuf, newStart, oldStart, oldEnd);
  for (const c of cands) outBuf.writeBigUInt64LE(BigInt(c.value + delta), c.at - oldStart + newStart);
  outBuf.writeBigUInt64LE(BigInt(newStart), slot.rec);

  // ---- verification -------------------------------------------------------------------------
  // (1) everything outside the appended copy and the slot record is byte-identical
  for (let i = 0; i < inBuf.length; i += 1) {
    if (i >= slot.rec && i < slot.rec + 8) continue;
    if (outBuf[i] !== inBuf[i]) throw new Error(`byte ${i} differs outside the slot record (refused)`);
  }
  for (let i = 0; i < pad; i += 1) if (outBuf[inBuf.length + i] !== 0) throw new Error(`pad byte ${i} is not zero`);
  // (2) the copy decodes to the same structure, block-relative
  const ml2 = readMotlist(outBuf);
  const slot2 = ml2.slots.find((s) => s.slotId === slotId);
  if (slot2.blockPtr !== newStart) throw new Error(`slot record was not repointed (${slot2.blockPtr} != ${newStart})`);
  if (slot2.extent !== outBuf.length) throw new Error(`new block extent ${slot2.extent} != file length ${outBuf.length}`);
  const clips2 = clipStructs(outBuf, newStart, slot2.extent).map((c) => decodeClip(outBuf, names, c, slot2.extent));
  if (clips2.length !== clips.length) throw new Error(`clone holds ${clips2.length} CLIP struct(s), source ${clips.length}`);
  if (blockSignature(outBuf, newStart, clips2) !== blockSignature(inBuf, oldStart, clips)) {
    throw new Error("clone does not decode to the same structure as the source block (refused)");
  }
  // (3) every other slot keeps its block and its decoded data
  for (const s of ml.slots) {
    if (s.slotId === slotId) continue;
    const s2 = ml2.slots.find((x) => x.slotId === s.slotId);
    if (s2.blockPtr !== s.blockPtr) throw new Error(`slot ${s.slotId} moved (${s.blockPtr} -> ${s2.blockPtr})`);
    if (!s.blockPtr) continue;
    const a = clipStructs(inBuf, s.blockPtr, s.extent).map((c) => blockSignature(inBuf, s.blockPtr, [decodeClip(inBuf, names, c, s.extent)]));
    const b = clipStructs(outBuf, s.blockPtr, s.extent).map((c) => blockSignature(outBuf, s.blockPtr, [decodeClip(outBuf, names, c, s.extent)]));
    if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`slot ${s.slotId} decodes differently after the clone (refused)`);
  }

  fs.writeFileSync(outPath, outBuf);
  const notes = [];
  if (!slot.sharedWith.length) {
    notes.push(`block ${oldStart} was not shared, so it is now unreferenced (dead ${len} B at ${oldStart}..${oldEnd}); ` +
      `extent-based readers derive a block's end from the next slot-record pointer, so they will attribute those bytes to the slot whose block precedes it (measured on em001_00_02: slot 51 went from 2 to 5 CLIP structs). ` +
      `The engine follows block-internal pointers, so the dead bytes are inert; cloning a shared block (the port's case) leaves the original referenced and has no such effect.`);
  }
  return {
    inPath, outPath, slotId, oldStart, oldEnd, newStart, delta, pad,
    bytesIn: inBuf.length, bytesOut: outBuf.length,
    clips: clips.length, candidates: cands, sharedWith: slot.sharedWith, notes,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
export function main(argv) {
  const [cmd, ...rest] = argv;
  const flags = new Set(rest.filter((a) => a.startsWith("--")));
  const args = rest.filter((a) => !a.startsWith("--"));
  if (cmd === "slots") {
    const [file] = args;
    const buf = fs.readFileSync(file);
    const ml = readMotlist(buf);
    const names = loadNames();
    console.log(`motlist "${ml.name}" v${ml.version}: ${ml.count} slots, tail ${ml.tailOffset}, table ${ml.tableOffset}`);
    console.log("idx  slotId  blockPtr   extent     size   frames  clips  flags      shared");
    const counts = new Map();
    for (const s of ml.slots) if (s.blockPtr) counts.set(s.blockPtr, (counts.get(s.blockPtr) ?? 0) + 1);
    for (const s of ml.slots) {
      let frames = "-", clips = "-";
      if (s.blockPtr) {
        const cs = s.clipAddrs;
        clips = String(cs.length);
        frames = cs.length ? f2(decodeClip(buf, names, cs[0], s.extent).frames) : "-";
      }
      console.log(`${String(s.index).padStart(3)}  ${String(s.slotId).padStart(6)}  ${String(s.blockPtr).padStart(9)}  ${String(s.extent ?? "-").padStart(9)}  ${String(s.blockPtr ? s.extent - s.blockPtr : 0).padStart(6)}  ${String(frames).padStart(6)}  ${clips.padStart(5)}  ${hx(s.flags)}  ${s.sharedWith.length ? s.sharedWith.join(",") : ""}`);
    }
    return;
  }
  if (cmd === "list") {
    const [file, slotStr] = args;
    const slotId = Number(slotStr);
    if (!file || !Number.isFinite(slotId)) throw new Error("usage: list <motlist> <slotId> [--json]");
    const buf = fs.readFileSync(file);
    const result = listSlot(buf, slotId, { json: flags.has("--json") });
    if (flags.has("--json")) console.log(JSON.stringify(result, null, 1));
    return;
  }
  if (cmd === "clone-block") {
    const [inPath, outPath, slotStr] = args;
    const slotId = Number(slotStr);
    if (!inPath || !outPath || !Number.isFinite(slotId)) throw new Error("usage: clone-block <in> <out> <slotId>");
    const r = cloneBlock(inPath, outPath, slotId);
    console.log(`clone-block: ${path0(inPath)} -> ${path0(outPath)}`);
    console.log(`  slot ${r.slotId}${r.sharedWith.length ? ` (was sharing its block with slot(s) ${r.sharedWith.join(",")})` : " (block was not shared)"}`);
    console.log(`  source block ${r.oldStart}..${r.oldEnd} (${r.oldEnd - r.oldStart} B, ${r.clips} CLIP struct) -> copy ${r.newStart}..${r.newStart + (r.oldEnd - r.oldStart)} (delta ${r.delta}${r.pad ? `, ${r.pad} B zero pad` : ""})`);
    console.log(`  file ${r.bytesIn} -> ${r.bytesOut} B (+${r.bytesOut - r.bytesIn}); slot record repointed to ${r.newStart}`);
    const byCls = new Map();
    for (const c of r.candidates) byCls.set(c.cls, (byCls.get(c.cls) ?? 0) + 1);
    console.log(`  pointer candidates relocated: ${r.candidates.length} (${[...byCls].map(([k, v]) => `${k} ${v}`).join(", ")}), 0 unclassified`);
    for (const c of r.candidates) console.log(`    ${c.cls.padEnd(9)} +${String(c.at - r.oldStart).padStart(6)}: ${c.value} -> ${c.value + r.delta}`);
    console.log("  verify: bytes outside the slot record identical, pad zero, copy decodes to the same block-relative structure, every other slot unchanged");
    for (const n of r.notes) console.log(`  NOTE ${n}`);
    return;
  }
  if (cmd === "set") {
    const [inPath, outPath, patchPath] = args;
    if (!inPath || !outPath || !patchPath) throw new Error("usage: set <in> <out> <patch.json>");
    const spec = JSON.parse(fs.readFileSync(patchPath, "utf8"));
    const res = applyPatches(inPath, outPath, spec);
    console.log(`set: ${path0(inPath)} -> ${path0(outPath)} (${res.bytes} B, ${res.slots} slots, length unchanged)`);
    for (const r of res.resolved) {
      console.log(`  slot ${r.slotId} clip ${r.clipIdx} ${r.label}: word @${r.at}  ${r.before} -> ${r.after}${r.unchanged ? "  (already equal, no-op)" : ""}`);
    }
    console.log(`  changed 4-byte words: ${res.changed.length} (${res.changed.map(hx).join(" ")}), all named by the patches: yes`);
    for (const n of res.notes) console.log(`  NOTE ${n}`);
    console.log(`  decoded-field diff: ${res.fieldDiff.length}`);
    for (const d of res.fieldDiff) console.log(`    ${d.slotId}:clip${d.clipIdx}:${d.path}  ${d.before} -> ${d.after}`);
    return;
  }
  if (cmd === "help" || cmd === undefined) {
    console.log(`clip-edit.mjs — list, retime (fixed size) and clone the CLIP event block of one .motlist.528 slot

  slots <motlist>                    every slot: id, block, extent, frames, clip count, sharing
  list  <motlist> <slotId> [--json]  every CLIP struct, track, key, param with byte offsets
  set   <in> <out> <patch.json>      apply fixed-size patches, then prove the diff
  clone-block <in> <out> <slotId>    give that slot its own deep copy of its (possibly shared) clip block

patch.json = one array of ops, addressed by slot / clip / track / key / param / field:
  {"slot":209,"clip":0,"track":1,"key":1,"param":0,"field":"frame","value":43}   param sample frame
  {"slot":209,"clip":0,"track":1,"key":1,"param":0,"field":"value","value":37}   param sample value
  {"slot":209,"clip":0,"track":1,"key":1,"field":"start","value":43}             key window start/end
  {"slot":209,"clip":0,"track":1,"field":"retime","start":43,"end":155}          whole track (composite)
  {"slot":209,"clip":0,"field":"pairFrame","pair":2,"value":105}                 trailing pair entry
  {"slot":209,"clip":0,"field":"frames","value":328}                             CLIP last keyed frame

"retime" moves every key start/end in the track's key span, linearly re-maps every param frame of that
track, and moves the track's trailing pair when the pair still mirrors the old window. Anything that
would change a count, a pointer or the file length is refused, and the output is re-decoded and diffed
against the input: the changed 4-byte words must be exactly the patched ones, and the decoded-field diff
must contain nothing else. Fields: key start|end, param frame|value, clip frames, pairFrame|pairValue,
track retime.`);
    return;
  }
  throw new Error(`unknown command "${cmd}" (try help)`);
}

if (process.argv[1] && /(?:^|\/)clip-edit\.mjs$/.test(process.argv[1].replace(/\\/g, "/"))) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`ERROR: ${e.message}`); process.exitCode = 1; }
}
