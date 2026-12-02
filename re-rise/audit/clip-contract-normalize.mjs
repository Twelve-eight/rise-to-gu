#!/usr/bin/env node
// clip-contract-normalize.mjs — Lossless, fail-closed RE Engine CLIP consumer-contract normalizer
// for Monster Hunter Rise: Sunbreak `.motlist.528` files.
//
// Zero hardcoded private paths, zero retail assets, zero external npm dependencies.
//
// Enforces the three RE Engine consumer contracts verified by `shell-epv-closure-gate.mjs`:
//   (a) Block category header (`block+0x24`):
//         0 = Gameplay (`EnemyHitAttackTrack`, `CreateEmShell*`, `EnemyRefreshTargetPosTrack`, `EnemyTurnTarget*`, etc.)
//         1 = Sound    (`snow.wwise.*`, `*Sound*TriggerTracks`; `C = 0` trailing entries)
//         2 = VFX      (`via.effect.script.VFXRangeTrack`, `via.effect.*`)
//       Mixed-category blocks (e.g., Gameplay+VFX in `cat=0` or Gameplay+Sound+VFX in `cat=1`) are
//       losslessly partitioned and re-emitted into distinct, 16-byte-aligned `[cat=0, cat=1, cat=2]` blocks
//       with exact track, key, param, trailing-cell, and 28B-record conservation.
//   (b) `cat=2` `VFXRangeTrack` empty-subkey `[0..-1]` sentinels on `>=30000` custom slots (and zero cell-pad
//       bytes between trailing cells and 16B-aligned 28B records).
//   (c) Custom `>=30000` slot donor payload CLIP detachment (`mot+0x30 = 0`, `mot+0x74 = 0`), refusing if
//       the underlying `mot ` payload is shared with any `<30000` or non-target slot.
//
// Strictly OFFLINE & non-destructive by default: refuses same-path overwrite unless `--in-place` is given.
//
// Usage:
//   node re-rise/audit/clip-contract-normalize.mjs --selftest
//   node re-rise/audit/clip-contract-normalize.mjs --in <in.motlist.528> --out <out.motlist.528>
//        [--rsz-dump <rszmhrise.json>] [--slots <id1,id2,...>] [--no-clear-payload]
//        [--no-repair-sentinels] [--no-repair-cellpad] [--no-motsim] [--in-place] [--json <report.json>]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as CE from "../clip-edit.mjs";
import * as CTA from "../clip-track-add.mjs";
import { Sim } from "../newem/motsim.mjs";

const DEFAULT_RSZ_DUMP = process.env.RSZ_DUMP || "";

const CLIP_MAGIC = 0x50494c43;
const CLIP_VERSION = 43;
const MOT_MAGIC = 0x20746f6d; // "mot "
const MOT_VERSION = 495;
const MLST_MAGIC = 0x74736c6d; // "mlst"
const MLST_VERSION = 528;
const BLOCK_HDR_SIZE = 64;
const TRACK_STRIDE = 40;
const KEY_STRIDE = 72;
const PARAM_STRIDE = 32;
const ENTRY_STRIDE = 16;
const CELL_STRIDE = 8;
const RECORD_STRIDE = 28;
const RECORD_TAG = 0xffffffff;

const K_ASCII = new Set([12, 14]);
const K_UTF16 = new Set([13, 32, 34, 56]);
const K_CONTAINER = new Set([19, 22]);
const K_PLAIN = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 19, 22]);
const K_REFUSE_TYPE = new Set([33, 44, 50]);
const PARAM_REFUSE_KIND = new Set([5, 7, 0x0c]);

const ROOT_ASCII_MURMUR = CE.murmur3(Buffer.from("Root", "latin1"));
const ROOT_UTF16_MURMUR = CE.murmur3(Buffer.from("Root", "utf16le"));

const alignUp = (v, a) => Math.ceil(v / a) * a;
const u16 = (b, o) => b.readUInt16LE(o);
const u32 = (b, o) => b.readUInt32LE(o);
const u64 = (b, o) => Number(b.readBigUInt64LE(o));
const f32 = (b, o) => b.readFloatLE(o);
const w16 = (b, o, v) => b.writeUInt16LE(v & 0xffff, o);
const w32 = (b, o, v) => b.writeUInt32LE(v >>> 0, o);
const w64 = (b, o, v) => b.writeBigUInt64LE(BigInt(Math.round(v)), o);
const wf32 = (b, o, v) => b.writeFloatLE(v, o);
const normNum = (v) => (Object.is(v, -0) ? 0 : v);

function cstr(buf, at, end, enc) {
  let e = at;
  if (enc === "utf16le") {
    while (e + 1 < end && (buf[e] | buf[e + 1]) !== 0) e += 2;
    return buf.toString("utf16le", at, e);
  }
  while (e < end && buf[e] !== 0) e += 1;
  return buf.toString("latin1", at, e);
}

function findAscii(pool, s) {
  const needle = Buffer.concat([Buffer.from(s, "latin1"), Buffer.from([0])]);
  for (let o = 0; o + needle.length <= pool.length; o += 1) {
    if (o > 0 && pool[o - 1] !== 0) continue;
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

class PoolBuilder {
  constructor(enc) {
    this.enc = enc;
    this.pool = Buffer.alloc(0);
  }
  ensure(s) {
    const found = this.enc === "utf16le" ? findUtf16(this.pool, s) : findAscii(this.pool, s);
    if (found >= 0) return found;
    const piece = Buffer.concat([
      Buffer.from(s, this.enc),
      Buffer.from(this.enc === "utf16le" ? [0, 0] : [0]),
    ]);
    const at = this.enc === "utf16le" ? this.pool.length / 2 : this.pool.length;
    this.pool = Buffer.concat([this.pool, piece]);
    return at;
  }
  finish() {
    const pad = (8 - (this.pool.length % 8)) % 8;
    return pad ? Buffer.concat([this.pool, Buffer.alloc(pad)]) : Buffer.from(this.pool);
  }
}

export function requiredTrackCategory(cls) {
  if (!cls) return null;
  if (/Sound.*TriggerTracks$/i.test(cls) || cls.startsWith("snow.wwise.")) return 1;
  if (/VFXRangeTrack$/i.test(cls) || cls.startsWith("via.effect.")) return 2;
  if (/EnemyHitAttackTrack$|CreateEmShell|EnemyRefreshTargetPosTrack$|EnemyTurnTarget/i.test(cls)) return 0;
  return null;
}

export function classifyTrackCategory(cls, sourceCat = 0) {
  const req = requiredTrackCategory(cls);
  if (req !== null) return req;
  // Non-Sound, non-VFX tracks keep their native category (e.g., cat=0 gameplay or vanilla cat=3 IK);
  // if stranded inside a hijacked cat=1 (Sound) or cat=2 (VFX) block, move them to cat=0 (Gameplay).
  return (sourceCat === 1 || sourceCat === 2) ? 0 : sourceCat;
}

function isSameFilePath(pA, pB) {
  const rA = path.resolve(pA);
  const rB = path.resolve(pB);
  if (process.platform === "win32" ? rA.toLowerCase() === rB.toLowerCase() : rA === rB) return true;
  try {
    if (fs.existsSync(rA) && fs.existsSync(rB)) {
      const sA = fs.statSync(rA, { bigint: true });
      const sB = fs.statSync(rB, { bigint: true });
      if (sA.dev === sB.dev && sA.ino === sB.ino && sA.ino !== 0n) return true;
    }
  } catch { /* ignore */ }
  return false;
}

// ---------------------------------------------------------------------------
// Strict structural parse of one CLIP block (matching CTA.parseClipStrict,
// with optional diagnostic allowance ONLY for non-zero cell-pad bytes so dirty
// blocks can be cleanly rebuilt with zeroed padding).
// ---------------------------------------------------------------------------
function parseBlockStrictOrDirtyPad(buf, blockAt, blockEnd, { allowDirtyCellPad = true, label = `block @${blockAt}` } = {}) {
  if (!(blockEnd > blockAt) || blockAt + 176 > blockEnd || blockEnd > buf.length) {
    throw new Error(`${label}: invalid extent [${blockAt}..${blockEnd})`);
  }
  if (blockAt % 8 !== 0) throw new Error(`${label}: blockAt ${blockAt} not 8-aligned`);

  const hdr = Array.from({ length: 8 }, (_, k) => u64(buf, blockAt + 8 * k));
  if (hdr[0] !== 0) throw new Error(`${label}: unexpected block+0x00 = 0x${hdr[0].toString(16)} != 0`);
  const sub = hdr[1];
  if (sub !== blockAt + BLOCK_HDR_SIZE) throw new Error(`${label}: block+0x08 (${sub}) != block+64`);
  const w20 = u32(buf, blockAt + 0x20);
  const cat = u32(buf, blockAt + 0x24);
  if (w20 !== 1) throw new Error(`${label}: unexpected block+0x20 = ${w20} != 1`);
  if (hdr[5] !== 0 || hdr[6] !== 0 || hdr[7] !== 0) {
    throw new Error(`${label}: unexpected non-zero block header tail (+0x28..+0x3F)`);
  }

  if (u32(buf, sub) !== CLIP_MAGIC) throw new Error(`${label}: missing CLIP magic at ${sub}`);
  if (u32(buf, sub + 4) !== CLIP_VERSION) throw new Error(`${label}: CLIP version ${u32(buf, sub + 4)} != ${CLIP_VERSION}`);
  const frames = f32(buf, sub + 8);
  const nTracks = u32(buf, sub + 12);
  const nKeys = u32(buf, sub + 16);
  const nParams = u32(buf, sub + 20);
  if (nTracks < 1) throw new Error(`${label}: nTracks=${nTracks} < 1`);

  const ptrs = Array.from({ length: 11 }, (_, k) => u64(buf, sub + 0x18 + 8 * k));
  if (ptrs[0] !== sub + 112) throw new Error(`${label}: ptrs[0] (${ptrs[0]}) != sub+112`);
  if (ptrs[1] - ptrs[0] !== nTracks * TRACK_STRIDE) throw new Error(`${label}: track table span mismatch`);
  if (ptrs[2] - ptrs[1] !== nKeys * KEY_STRIDE) throw new Error(`${label}: key table span mismatch`);
  if (ptrs[3] - ptrs[2] !== nParams * PARAM_STRIDE) throw new Error(`${label}: param table span mismatch`);
  for (let k = 1; k < 11; k++) {
    if (ptrs[k] < ptrs[k - 1]) throw new Error(`${label}: ptrs[${k}] < ptrs[${k - 1}]`);
  }
  for (let k = 0; k < 11; k++) {
    if (ptrs[k] < blockAt || ptrs[k] > blockEnd) throw new Error(`${label}: ptrs[${k}] outside block`);
  }
  if (ptrs[10] + 16 > blockEnd) throw new Error(`${label}: trailing table past blockEnd`);

  // Auxiliary pools [ptrs[3]..ptrs[7]) must be empty; [ptrs[9]..ptrs[10]) (t44) must be all-zero padding
  if (ptrs[7] !== ptrs[3]) throw new Error(`${label}: non-empty aux pool (${ptrs[7] - ptrs[3]} B) not modelled`);
  for (let o = ptrs[9]; o < ptrs[10]; o++) {
    if (buf[o] !== 0) throw new Error(`${label}: non-zero type-44 table byte at ${o} (not modelled)`);
  }

  const readAscii = (off) => {
    if (off >= ptrs[8] - ptrs[7]) throw new Error(`${label}: ASCII offset ${off} outside pool`);
    return cstr(buf, ptrs[7] + off, ptrs[8], "latin1");
  };
  const readUtf16 = (unit) => {
    if (unit * 2 >= ptrs[9] - ptrs[8]) throw new Error(`${label}: UTF-16 unit ${unit} outside pool`);
    return cstr(buf, ptrs[8] + unit * 2, ptrs[9], "utf16le");
  };

  const tracks = [];
  for (let t = 0; t < nTracks; t++) {
    const at = ptrs[0] + t * TRACK_STRIDE;
    const childCount = u16(buf, at);
    const leafKeys = u16(buf, at + 2);
    const w04 = u32(buf, at + 4);
    const w14 = u32(buf, at + 0x14);
    if (w04 !== 0 || w14 !== 0) throw new Error(`${label} track ${t}: non-zero reserved word`);
    const murmur = u32(buf, at + 8);
    const hash = u32(buf, at + 12);
    const nameOff = u32(buf, at + 16);
    const childIndex = u64(buf, at + 0x18);
    const firstKey = u64(buf, at + 0x20);
    const cls = readUtf16(nameOff);
    tracks.push({
      index: t, at, childCount, leafKeys, murmur, hash, nameOff, childIndex, firstKey, cls,
      raw: Buffer.from(buf.subarray(at, at + TRACK_STRIDE)),
    });
  }
  for (let t = 0; t < nTracks; t++) {
    const next = t + 1 < nTracks ? tracks[t + 1].firstKey : nKeys;
    if (tracks[t].firstKey > next || next > nKeys) {
      throw new Error(`${label} track ${t}: invalid keySpan [${tracks[t].firstKey}..${next}) (nKeys=${nKeys})`);
    }
    tracks[t].keySpan = [tracks[t].firstKey, next];
  }

  const keys = [];
  for (let k = 0; k < nKeys; k++) {
    const at = ptrs[1] + k * KEY_STRIDE;
    keys.push({
      index: k, at,
      start: f32(buf, at), end: f32(buf, at + 4),
      murmur: u32(buf, at + 8), nameOff: u32(buf, at + 0x10),
      tblOff: u64(buf, at + 0x18), target: u64(buf, at + 0x20),
      count: u16(buf, at + 0x28), countHi: u16(buf, at + 0x2a),
      type: buf[at + 0x2d], flags: buf[at + 0x2e],
      w30: u64(buf, at + 0x30), w38: u64(buf, at + 0x38),
      field: readAscii(u32(buf, at + 0x10)),
      raw: Buffer.from(buf.subarray(at, at + KEY_STRIDE)),
    });
  }

  const params = [];
  for (let p = 0; p < nParams; p++) {
    const at = ptrs[2] + p * PARAM_STRIDE;
    params.push({
      index: p, at,
      frame: f32(buf, at), kind: u32(buf, at + 8), value: u32(buf, at + 0x10),
      raw: Buffer.from(buf.subarray(at, at + PARAM_STRIDE)),
    });
  }

  const tbl = ptrs[10];
  const C = u32(buf, tbl);
  const padHi = u32(buf, tbl + 4);
  if (C > 4095) throw new Error(`${label}: trailing count ${C} implausible`);
  if (padHi !== 0) throw new Error(`${label}: trailing padHi ${padHi} != 0`);
  if (u64(buf, tbl + 8) !== tbl + 16) throw new Error(`${label}: trailing selfPtr != tbl+16`);

  const entries = [];
  let sumWin = 0;
  for (let i = 0; i < C; i++) {
    const at = tbl + 16 + i * ENTRY_STRIDE;
    if (at + 16 > blockEnd) throw new Error(`${label}: entry ${i} past blockEnd`);
    const classHash = u32(buf, at);
    const meta = u32(buf, at + 4);
    const cellPtr = u64(buf, at + 8);
    const win = meta >>> 16;
    const ordinal = meta & 0xffff;
    entries.push({ index: i, classHash, meta, win, ordinal, cellPtr, sumBefore: sumWin });
    sumWin += win;
  }
  const cellsAt = tbl + 16 + C * ENTRY_STRIDE;
  const cellsEnd = cellsAt + sumWin * CELL_STRIDE;
  if (cellsEnd > blockEnd) throw new Error(`${label}: trailing cells past blockEnd`);
  const cells = [];
  for (let i = 0; i < sumWin; i++) {
    const at = cellsAt + i * CELL_STRIDE;
    cells.push({ start: f32(buf, at), len: u32(buf, at + 4) });
  }
  for (const e of entries) {
    const want = cellsAt + e.sumBefore * CELL_STRIDE;
    if (e.win > 0 && e.cellPtr !== want) {
      throw new Error(`${label}: entry ${e.index} cellPtr ${e.cellPtr} != dense ${want}`);
    }
    if (e.cellPtr < cellsAt || e.cellPtr > cellsEnd || (e.cellPtr - cellsAt) % 8 !== 0) {
      throw new Error(`${label}: entry ${e.index} cellPtr ${e.cellPtr} out of range`);
    }
    const ownTrack = tracks[e.ordinal + 1];
    if (!ownTrack) {
      throw new Error(`${label}: trailing entry ${e.index} ordinal ${e.ordinal} outside nTracks=${nTracks}`);
    }
    if (ownTrack.hash !== e.classHash) {
      throw new Error(`${label}: trailing entry ${e.index} hash 0x${e.classHash.toString(16)} != track[${e.ordinal + 1}] hash 0x${ownTrack.hash.toString(16)}`);
    }
  }

  const nRec = nTracks - 1;
  const hdrRecordsAt = hdr[2];
  const computedRecordsAt = alignUp(cellsEnd, 16);
  const runOk = (at) => {
    if (!Number.isSafeInteger(at) || at < cellsEnd || at + nRec * RECORD_STRIDE > blockEnd) return false;
    for (let i = 0; i < nRec; i++) {
      if (u32(buf, at + i * RECORD_STRIDE) !== RECORD_TAG) return false;
    }
    return true;
  };
  let recordsAt;
  if (nRec === 0) {
    recordsAt = hdrRecordsAt;
    if (recordsAt !== computedRecordsAt && recordsAt !== cellsEnd) {
      throw new Error(`${label}: nRec=0 block+0x10 (${recordsAt}) unexpected (cellsEnd=${cellsEnd}, align16=${computedRecordsAt})`);
    }
  } else if (runOk(hdrRecordsAt)) {
    recordsAt = hdrRecordsAt;
  } else {
    throw new Error(`${label}: block+0x10 (${hdrRecordsAt}) does not point to ${nRec} valid 0xFFFFFFFF 28B records`);
  }
  const recordsEnd = recordsAt + nRec * RECORD_STRIDE;
  if (recordsEnd > blockEnd) throw new Error(`${label}: recordsEnd past blockEnd`);

  const hdr3 = buf.readBigUInt64LE(blockAt + 0x18);
  if (Number(hdr3 & 0xffffffffn) !== 0 || Number(hdr3 >> 32n) !== nRec) {
    throw new Error(`${label}: block+0x18 mismatch for nRec=${nRec}`);
  }

  let dirtyCellPadBytes = 0;
  for (let o = cellsEnd; o < recordsAt; o++) {
    if (buf[o] !== 0) dirtyCellPadBytes++;
  }
  if (dirtyCellPadBytes > 0 && !allowDirtyCellPad) {
    throw new Error(`${label}: ${dirtyCellPadBytes} non-zero cell-pad byte(s) in [${cellsEnd}..${recordsAt})`);
  }

  const contentEnd = Math.min(alignUp(recordsEnd, 8), blockEnd);
  for (let o = recordsEnd; o < contentEnd; o++) {
    if (buf[o] !== 0) throw new Error(`${label}: non-zero record-pad byte at ${o}`);
  }

  const records = [];
  for (let i = 0; i < nRec; i++) {
    const at = recordsAt + i * RECORD_STRIDE;
    records.push(Buffer.from(buf.subarray(at, at + RECORD_STRIDE)));
  }

  return {
    blockAt, blockEnd, sub, cat, frames, nTracks, nKeys, nParams, ptrs,
    tracks, keys, params, entries, cells, records,
    readAscii, readUtf16, dirtyCellPadBytes,
  };
}

function isEmptyParsedKey(keys, keyIdx, depth = 0) {
  if (depth > 8) return false;
  const k = keys[keyIdx];
  if (!k) return true;
  if (!K_CONTAINER.has(k.type)) return k.count === 0;
  if (k.count === 0) return true;
  for (let ci = 0; ci < k.count; ci++) {
    if (!isEmptyParsedKey(keys, k.target + ci, depth + 1)) return false;
  }
  return true;
}

function hasCorruptVfxSentinel(block) {
  for (let t = 1; t < block.nTracks; t++) {
    const tr = block.tracks[t];
    if (!/VFXRangeTrack$/i.test(tr.cls)) continue;
    const [ks, ke] = tr.keySpan;
    for (let k = ks; k < ke; k++) {
      const key = block.keys[k];
      if (/^_?EffectId$/i.test(key.field)) continue;
      if (isEmptyParsedKey(block.keys, k) && (key.start !== 0 || key.end !== -1)) {
        return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Extract one non-root track into a self-contained portable IR (validating every
// key/param invariant fail-closed so emission is 100% lossless).
// ---------------------------------------------------------------------------
function extractTrackIR(block, trackIdx, label) {
  const tr = block.tracks[trackIdx];
  if (tr.childCount !== 0) {
    throw new Error(`${label} track ${trackIdx} (${tr.cls}): childCount=${tr.childCount} != 0 (nested track trees not modelled)`);
  }
  const [ks, ke] = tr.keySpan;
  const spanLen = ke - ks;
  const keyIRs = [];

  const owned = new Uint8Array(spanLen);
  if (tr.leafKeys > spanLen) {
    throw new Error(`${label} track ${trackIdx} (${tr.cls}): leafKeys ${tr.leafKeys} > span ${spanLen}`);
  }
  for (let i = 0; i < tr.leafKeys; i++) owned[i] += 1;

  for (let i = 0; i < spanLen; i++) {
    const k = block.keys[ks + i];
    if (k.tblOff !== 0) throw new Error(`${label} track ${trackIdx} key ${ks + i}: tblOff=${k.tblOff} != 0`);
    if (k.w30 !== 0 || k.w38 !== 0) throw new Error(`${label} track ${trackIdx} key ${ks + i}: +0x30/+0x38 non-zero`);
    if (k.flags & 4) throw new Error(`${label} track ${trackIdx} key ${ks + i}: flags bit 2 set`);
    if (K_REFUSE_TYPE.has(k.type)) throw new Error(`${label} track ${trackIdx} key ${ks + i}: unmodelled typeId ${k.type}`);
    if (!K_PLAIN.has(k.type) && !K_ASCII.has(k.type) && !K_UTF16.has(k.type)) {
      throw new Error(`${label} track ${trackIdx} key ${ks + i}: unknown typeId ${k.type}`);
    }

    const empty = isEmptyParsedKey(block.keys, ks + i);
    if (K_CONTAINER.has(k.type)) {
      const relTarget = k.target - ks;
      if (k.count > 0 && (relTarget < tr.leafKeys || relTarget + k.count > spanLen)) {
        throw new Error(`${label} track ${trackIdx} key ${ks + i}: container target [${relTarget}..${relTarget + k.count}) outside [${tr.leafKeys}..${spanLen})`);
      }
      for (let j = 0; j < k.count; j++) owned[relTarget + j] += 1;
      keyIRs.push({
        raw: Buffer.from(k.raw),
        field: k.field,
        type: k.type,
        isContainer: true,
        relTarget: k.count > 0 ? relTarget : 0,
        count: k.count,
        isEmpty: empty,
        params: [],
      });
    } else {
      const paramIRs = [];
      for (let j = 0; j < k.count; j++) {
        const pIdx = k.target + j;
        if (pIdx < 0 || pIdx >= block.nParams) {
          throw new Error(`${label} track ${trackIdx} key ${ks + i}: param ${pIdx} outside nParams=${block.nParams}`);
        }
        const p = block.params[pIdx];
        if (PARAM_REFUSE_KIND.has(p.kind)) {
          throw new Error(`${label} track ${trackIdx} key ${ks + i} param ${pIdx}: aux-table kind ${p.kind} not modelled`);
        }
        let strVal = null;
        if (K_ASCII.has(k.type)) strVal = block.readAscii(p.value);
        else if (K_UTF16.has(k.type)) strVal = block.readUtf16(p.value);
        paramIRs.push({ raw: Buffer.from(p.raw), strVal });
      }
      keyIRs.push({
        raw: Buffer.from(k.raw),
        field: k.field,
        type: k.type,
        isContainer: false,
        relTarget: 0,
        count: k.count,
        isEmpty: empty,
        params: paramIRs,
      });
    }
  }

  for (let i = 0; i < spanLen; i++) {
    if (owned[i] !== 1) {
      throw new Error(`${label} track ${trackIdx} (${tr.cls}): key tree partition mismatch at rel=${i} (owned=${owned[i]})`);
    }
  }

  const trailingEntries = block.entries
    .filter((e) => e.ordinal === trackIdx - 1)
    .map((e) => ({
      classHash: e.classHash,
      cells: block.cells.slice(e.sumBefore, e.sumBefore + e.win).map((c) => ({ start: c.start, len: c.len })),
    }));

  return {
    cls: tr.cls,
    murmur: tr.murmur,
    hash: tr.hash,
    leafKeys: tr.leafKeys,
    rawTrack: Buffer.from(tr.raw),
    keyIRs,
    trailingEntries,
    recordBytes: Buffer.from(block.records[trackIdx - 1]),
    sourceFrames: block.frames,
    category: classifyTrackCategory(tr.cls, block.cat),
  };
}

// ---------------------------------------------------------------------------
// Emit one clean, strict-valid CLIP block at offset `blockAbs` (relative to base).
// ---------------------------------------------------------------------------
function emitCategoryClipBlock({
  cat,
  frames,
  trackIRs,
  blockAbs,
  repairVfxSentinels = true,
  isCustomSlot = false,
  t44PadBytes = 0,
  t44DirtyByte = 0,
  dirtyCellPadByte = 0,
}) {
  if (blockAbs % 8 !== 0) throw new Error(`emitCategoryClipBlock: blockAbs ${blockAbs} not 8-aligned`);

  const asc = new PoolBuilder("latin1");
  const u16p = new PoolBuilder("utf16le");
  const rootNameOff = u16p.ensure("Root");
  if (rootNameOff !== 0) throw new Error("internal: Root must be at UTF-16 offset 0");

  const nTracks = 1 + trackIRs.length;
  const trackBufs = [];
  const keyBufs = [];
  const paramBufs = [];
  const trailingOut = []; // { classHash, ordinal, cells }
  const recordBufs = [];
  let repairedSentinels = 0;

  // Root track (index 0)
  const rootBuf = Buffer.alloc(TRACK_STRIDE, 0);
  w16(rootBuf, 0, trackIRs.length);
  w16(rootBuf, 2, 0);
  w32(rootBuf, 8, ROOT_ASCII_MURMUR);
  w32(rootBuf, 12, ROOT_UTF16_MURMUR);
  w32(rootBuf, 0x10, 0);
  w64(rootBuf, 0x18, trackIRs.length > 0 ? 1 : 0);
  w64(rootBuf, 0x20, 0);
  trackBufs.push(rootBuf);

  for (let i = 0; i < trackIRs.length; i++) {
    const tIR = trackIRs[i];
    const nameOff = u16p.ensure(tIR.cls);
    const keyBase = keyBufs.length;

    const tb = Buffer.from(tIR.rawTrack);
    w16(tb, 0, 0);
    w16(tb, 2, tIR.leafKeys);
    w32(tb, 4, 0);
    w32(tb, 8, tIR.murmur);
    w32(tb, 12, tIR.hash);
    w32(tb, 0x10, nameOff);
    w32(tb, 0x14, 0);
    w64(tb, 0x18, 0);
    w64(tb, 0x20, keyBase);
    trackBufs.push(tb);

    const isVfxTrack = cat === 2 && /VFXRangeTrack$/i.test(tIR.cls);

    for (const kIR of tIR.keyIRs) {
      const kb = Buffer.from(kIR.raw);
      const fieldOff = asc.ensure(kIR.field);
      w32(kb, 0x10, fieldOff);
      if (isVfxTrack && repairVfxSentinels && isCustomSlot && kIR.isEmpty && !/^_?EffectId$/i.test(kIR.field)) {
        const curS = f32(kb, 0);
        const curE = f32(kb, 4);
        if (curS !== 0 || curE !== -1) {
          wf32(kb, 0, 0);
          wf32(kb, 4, -1);
          repairedSentinels++;
        }
      }
      if (kIR.isContainer) {
        w64(kb, 0x20, kIR.count > 0 ? keyBase + kIR.relTarget : 0);
      } else if (kIR.count === 0) {
        w64(kb, 0x20, 0);
      } else {
        const pBase = paramBufs.length;
        w64(kb, 0x20, pBase);
        for (const pIR of kIR.params) {
          const pb = Buffer.from(pIR.raw);
          if (K_ASCII.has(kIR.type)) w32(pb, 0x10, asc.ensure(pIR.strVal));
          else if (K_UTF16.has(kIR.type)) w32(pb, 0x10, u16p.ensure(pIR.strVal));
          paramBufs.push(pb);
        }
      }
      keyBufs.push(kb);
    }

    for (const te of tIR.trailingEntries) {
      trailingOut.push({ classHash: te.classHash, ordinal: i, cells: te.cells });
    }
    recordBufs.push(Buffer.from(tIR.recordBytes));
  }

  const asciiBuf = asc.finish();
  const utf16Buf = u16p.finish();
  const nKeys = keyBufs.length;
  const nParams = paramBufs.length;
  const C = trailingOut.length;
  const sumWin = trailingOut.reduce((s, e) => s + e.cells.length, 0);

  const subRel = BLOCK_HDR_SIZE;
  const trackRel = subRel + 112;
  const keyRel = trackRel + nTracks * TRACK_STRIDE;
  const paramRel = keyRel + nKeys * KEY_STRIDE;
  const asciiRel = paramRel + nParams * PARAM_STRIDE;
  const utf16Rel = asciiRel + asciiBuf.length;
  const t44Rel = utf16Rel + utf16Buf.length;
  const t44Len = alignUp(Math.max(0, t44PadBytes), 8);
  const tblRel = t44Rel + t44Len;
  const entriesRel = tblRel + 16;
  const cellsRel = entriesRel + C * ENTRY_STRIDE;
  const cellsEndRel = cellsRel + sumWin * CELL_STRIDE;
  let recordsAtRel = alignUp(blockAbs + cellsEndRel, 16) - blockAbs;
  if (dirtyCellPadByte && recordsAtRel === cellsEndRel) {
    // Ensure a 16-byte gap exists when caller explicitly requests a synthetic dirty cell-pad fixture.
    recordsAtRel += 16;
  }
  const recordsEndRel = recordsAtRel + (nTracks - 1) * RECORD_STRIDE;
  const contentEndRel = alignUp(blockAbs + recordsEndRel, 8) - blockAbs;

  const out = Buffer.alloc(contentEndRel, 0);
  const abs = (rel) => blockAbs + rel;

  // 64B block header
  w64(out, 0x00, 0);
  w64(out, 0x08, abs(subRel));
  w64(out, 0x10, abs(recordsAtRel));
  out.writeBigUInt64LE(BigInt(nTracks - 1) << 32n, 0x18);
  w32(out, 0x20, 1);
  w32(out, 0x24, cat);

  // 112B CLIP header
  w32(out, subRel + 0x00, CLIP_MAGIC);
  w32(out, subRel + 0x04, CLIP_VERSION);
  wf32(out, subRel + 0x08, frames);
  w32(out, subRel + 0x0c, nTracks);
  w32(out, subRel + 0x10, nKeys);
  w32(out, subRel + 0x14, nParams);

  const ptrVals = [
    abs(trackRel), abs(keyRel), abs(paramRel),
    abs(asciiRel), abs(asciiRel), abs(asciiRel), abs(asciiRel), abs(asciiRel),
    abs(utf16Rel), abs(t44Rel), abs(tblRel),
  ];
  for (let k = 0; k < 11; k++) w64(out, subRel + 0x18 + k * 8, ptrVals[k]);

  // Tables & pools
  trackBufs.forEach((b, i) => b.copy(out, trackRel + i * TRACK_STRIDE));
  keyBufs.forEach((b, i) => b.copy(out, keyRel + i * KEY_STRIDE));
  paramBufs.forEach((b, i) => b.copy(out, paramRel + i * PARAM_STRIDE));
  asciiBuf.copy(out, asciiRel);
  utf16Buf.copy(out, utf16Rel);
  if (t44Len > 0 && t44DirtyByte) out[t44Rel] = t44DirtyByte & 0xff;

  // Trailing table
  w32(out, tblRel + 0x00, C);
  w32(out, tblRel + 0x04, 0);
  w64(out, tblRel + 0x08, abs(entriesRel));

  let cellCursor = 0;
  for (let i = 0; i < C; i++) {
    const e = trailingOut[i];
    const eat = entriesRel + i * ENTRY_STRIDE;
    w32(out, eat + 0x00, e.classHash);
    w32(out, eat + 0x04, ((e.cells.length & 0xffff) << 16) | (e.ordinal & 0xffff));
    w64(out, eat + 0x08, abs(cellsRel + cellCursor * CELL_STRIDE));
    for (const c of e.cells) {
      const catOff = cellsRel + cellCursor * CELL_STRIDE;
      wf32(out, catOff, c.start);
      w32(out, catOff + 4, c.len);
      cellCursor++;
    }
  }
  if (dirtyCellPadByte && recordsAtRel > cellsEndRel) {
    out[cellsEndRel] = dirtyCellPadByte & 0xff;
  }

  // 28B records
  recordBufs.forEach((b, i) => b.copy(out, recordsAtRel + i * RECORD_STRIDE));

  return { bytes: out, repairedSentinels, nTracks, nKeys, nParams, C, sumWin };
}

// ---------------------------------------------------------------------------
// Synthetic clean-room `.motlist.528` builder (zero retail assets)
// ---------------------------------------------------------------------------
export function buildSyntheticTrackIR({
  cls,
  keys = [],
  trailingCells = null,
  sourceFrames = 60,
}) {
  const murmur = CE.murmur3(Buffer.from(cls, "latin1"));
  const hash = CE.murmur3(Buffer.from(cls, "utf16le"));
  const rawTrack = Buffer.alloc(TRACK_STRIDE, 0);
  w16(rawTrack, 2, keys.length);
  w32(rawTrack, 8, murmur);
  w32(rawTrack, 12, hash);

  const keyIRs = keys.map((k) => {
    const type = k.type ?? 6;
    const params = k.params ?? [];
    const kb = Buffer.alloc(KEY_STRIDE, 0);
    wf32(kb, 0, k.start ?? 0);
    wf32(kb, 4, k.end ?? -1);
    w32(kb, 8, CE.murmur3(Buffer.from(k.field, "latin1")));
    w16(kb, 0x28, params.length);
    kb[0x2d] = type;
    const paramIRs = params.map((p) => {
      const pb = Buffer.alloc(PARAM_STRIDE, 0);
      wf32(pb, 0, p.frame ?? 0);
      w32(pb, 8, p.kind ?? 1);
      if (p.value !== undefined) w32(pb, 0x10, p.value);
      return { raw: pb, strVal: p.strVal ?? null };
    });
    return {
      raw: kb,
      field: k.field,
      type,
      isContainer: K_CONTAINER.has(type),
      relTarget: 0,
      count: params.length,
      isEmpty: params.length === 0,
      params: paramIRs,
    };
  });

  const rec = Buffer.alloc(RECORD_STRIDE, 0);
  w32(rec, 0, RECORD_TAG);
  const trailingEntries = trailingCells
    ? [{ classHash: hash, cells: trailingCells }]
    : [];

  return {
    cls,
    murmur,
    hash,
    leafKeys: keys.length,
    rawTrack,
    keyIRs,
    trailingEntries,
    recordBytes: rec,
    sourceFrames,
    category: classifyTrackCategory(cls, 0),
  };
}

export function buildSyntheticMotlist528({ listName = "synth_motlist", slots = [] }) {
  const nameBuf = Buffer.concat([Buffer.from(listName, "utf16le"), Buffer.from([0, 0])]);
  const nameOff = 0x34;
  const tableOff = alignUp(nameOff + nameBuf.length, 8);
  const nSlots = slots.length;
  const firstMotOff = alignUp(tableOff + nSlots * 8, 16);

  // Build embedded `mot ` payloads (each 128B header + optional mot-relative payload CLIP block)
  const motBlobs = [];
  const motOffsets = [];
  let cursor = firstMotOff;
  for (let i = 0; i < nSlots; i++) {
    const s = slots[i];
    if (s.sharePayloadFromIndex !== undefined && s.sharePayloadFromIndex >= 0 && s.sharePayloadFromIndex < motOffsets.length) {
      motOffsets.push(motOffsets[s.sharePayloadFromIndex]);
      continue;
    }
    cursor = alignUp(cursor, 16);
    motOffsets.push(cursor);
    const frames = s.frames ?? 60;
    const hdr = Buffer.alloc(128, 0);
    w32(hdr, 0x00, MOT_VERSION);
    w32(hdr, 0x04, MOT_MAGIC);
    wf32(hdr, 96, frames);
    w32(hdr, 120, 60);

    let blob = hdr;
    if (s.payloadClip) {
      const pArrOff = 128; // mot-relative
      const pBlkOff = alignUp(pArrOff + 8, 16);
      const pArr = Buffer.alloc(pBlkOff - pArrOff, 0);
      w64(pArr, 0, pBlkOff);
      const emitted = emitCategoryClipBlock({
        cat: s.payloadClip.cat ?? 0,
        frames: s.payloadClip.frames ?? frames,
        trackIRs: s.payloadClip.trackIRs ?? [],
        blockAbs: pBlkOff,
        repairVfxSentinels: false,
        isCustomSlot: false,
      });
      w64(hdr, 0x30, pArrOff);
      hdr[0x74] = 1;
      blob = Buffer.concat([hdr, pArr, emitted.bytes]);
    }
    const padLen = alignUp(blob.length, 16) - blob.length;
    if (padLen > 0) blob = Buffer.concat([blob, Buffer.alloc(padLen, 0)]);
    motBlobs.push({ at: cursor, buf: blob });
    cursor += blob.length;
  }

  const tailOff = alignUp(cursor, 16);
  const slotRecs = Buffer.alloc(nSlots * 72, 0);
  cursor = tailOff + slotRecs.length;

  const tailChunks = [];
  for (let i = 0; i < nSlots; i++) {
    const s = slots[i];
    const recOff = i * 72;
    w32(slotRecs, recOff + 8, s.slotId);
    slotRecs[recOff + 0x14] = 1; // payloadType = 1 (mot )

    const blocks = s.blocks || [];
    if (blocks.length > 0) {
      const K = blocks.length;
      const hdrLen = 8 * K;
      const blockZero = alignUp(cursor + hdrLen, 16);
      const arrOff = blockZero - hdrLen;
      const prePad = arrOff - cursor;
      if (prePad > 0) tailChunks.push(Buffer.alloc(prePad, 0));

      const arrBuf = Buffer.alloc(hdrLen, 0);
      const blkBufs = [];
      let blkCursor = blockZero;
      for (let bi = 0; bi < K; bi++) {
        const bSpec = blocks[bi];
        w64(arrBuf, bi * 8, blkCursor);
        const emitted = emitCategoryClipBlock({
          cat: bSpec.cat ?? 0,
          frames: bSpec.frames ?? s.frames ?? 60,
          trackIRs: bSpec.trackIRs ?? [],
          blockAbs: blkCursor,
          repairVfxSentinels: false,
          isCustomSlot: false,
          t44PadBytes: bSpec.t44PadBytes ?? 0,
          t44DirtyByte: bSpec.t44DirtyByte ?? 0,
          dirtyCellPadByte: bSpec.dirtyCellPadByte ?? 0,
        });
        blkBufs.push(emitted.bytes);
        blkCursor += emitted.bytes.length;
        if (bi + 1 < K) {
          const nextA = alignUp(blkCursor, 16);
          if (nextA > blkCursor) {
            blkBufs.push(Buffer.alloc(nextA - blkCursor, 0));
            blkCursor = nextA;
          }
        }
      }
      tailChunks.push(arrBuf, ...blkBufs);
      w64(slotRecs, recOff + 0x00, arrOff);
      slotRecs[recOff + 0x17] = K;
      cursor = blkCursor;
    }
  }

  const out = Buffer.alloc(cursor, 0);
  w32(out, 0x00, MLST_VERSION);
  w32(out, 0x04, MLST_MAGIC);
  w64(out, 0x10, tableOff);
  w64(out, 0x18, tailOff);
  w64(out, 0x20, nameOff);
  w32(out, 0x30, nSlots);
  nameBuf.copy(out, nameOff);

  for (let i = 0; i < nSlots; i++) w64(out, tableOff + i * 8, motOffsets[i]);
  for (const mb of motBlobs) mb.buf.copy(out, mb.at);
  slotRecs.copy(out, tailOff);
  let tc = tailOff + slotRecs.length;
  for (const ch of tailChunks) {
    ch.copy(out, tc);
    tc += ch.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Track multiset fingerprint for lossless conservation verification
// ---------------------------------------------------------------------------
function isEmptyDecodedKey(clip, keyIdx, depth = 0) {
  if (depth > 8) return false;
  const k = clip.keys?.[keyIdx];
  if (!k) return true;
  if (!k.isContainer) return k.count === 0;
  if (k.count === 0) return true;
  for (let ci = 0; ci < k.count; ci++) {
    if (!isEmptyDecodedKey(clip, k.target + ci, depth + 1)) return false;
  }
  return true;
}

function decodeClipParamCanonicalValue(buf, clip, keyTypeId, paramObj) {
  const val = paramObj.param.value;
  if (K_ASCII.has(keyTypeId)) return cstr(buf, clip.ptrs[7] + val, clip.ptrs[8], "latin1");
  if (K_UTF16.has(keyTypeId)) return cstr(buf, clip.ptrs[8] + val * 2, clip.ptrs[9], "utf16le");
  return paramObj.text;
}

function slotTrackMultiset(buf, names, slot, { ignoreVfxEmptySentinels = false } = {}) {
  const sigs = [];
  if (!slot.blockPtr || !slot.clipAddrs?.length) return sigs;
  for (let ci = 0; ci < slot.clipAddrs.length; ci++) {
    const clip = CE.decodeClip(buf, names, slot.clipAddrs[ci], slot.extent);
    const entriesByOrd = new Map();
    for (const e of clip.trailing.events || []) {
      const list = entriesByOrd.get(e.ordinal) || [];
      const cells = (clip.trailing.pairs || [])
        .filter((p) => p.entryIndex === e.index)
        .map((p) => [normNum(p.frame), p.value]);
      list.push({ hash: e.hash >>> 0, cells });
      entriesByOrd.set(e.ordinal, list);
    }
    for (let t = 1; t < clip.tracks.length; t++) {
      const tr = clip.tracks[t];
      const isVfx = /VFXRangeTrack$/i.test(tr.cls || "");
      const keys = (tr.keys || []).map((kObj) => {
        const k = kObj.key;
        const empty = isEmptyDecodedKey(clip, k.index);
        const maskSentinel = ignoreVfxEmptySentinels && isVfx && !/^_?EffectId$/i.test(k.field || "") && empty;
        return {
          field: k.field,
          typeId: k.typeId,
          start: maskSentinel ? null : normNum(k.start),
          end: maskSentinel ? null : normNum(k.end),
          count: k.count,
          params: kObj.params.map((p) => [normNum(p.param.frame), p.param.kind, decodeClipParamCanonicalValue(buf, clip, k.typeId, p)]),
        };
      });
      sigs.push(JSON.stringify({
        cls: tr.cls,
        hash: tr.classHash >>> 0,
        keys,
        trailing: entriesByOrd.get(t - 1) || [],
      }));
    }
  }
  sigs.sort();
  return sigs;
}

// ---------------------------------------------------------------------------
// Main Normalization Export: normalizeMotlistClipContracts
// ---------------------------------------------------------------------------
export function normalizeMotlistClipContracts(inBuf, opts = {}) {
  const {
    slotIds = null,
    clearPayloadClips = true,
    repairVfxSentinels = true,
    repairCellPad = true,
    verifyMotsim = true,
    rszDumpPath = DEFAULT_RSZ_DUMP,
    names = null,
    label = "motlist",
  } = opts;

  const clipNames = names || CE.loadNames(rszDumpPath);
  const ml = CE.readMotlist(inBuf);
  const model = CTA.readModel(inBuf);
  const targetSet = slotIds ? new Set(slotIds.map(Number)) : null;

  // Build payload offset -> referencing slotIds map so we never mutate a payload shared with <30000/untargeted slots
  const payloadUsers = new Map();
  const slotPayloadAt = new Map();
  if (ml.tableOffset + ml.count * 8 <= inBuf.length) {
    for (const s of ml.slots) {
      const pAt = u64(inBuf, ml.tableOffset + s.index * 8);
      slotPayloadAt.set(s.index, pAt);
      if (pAt > 0) {
        if (!payloadUsers.has(pAt)) payloadUsers.set(pAt, []);
        payloadUsers.get(pAt).push(s.slotId);
      }
    }
  }

  const payloadClears = [];
  const clearedPayloadOffsets = new Set();
  const tailRebuilds = [];
  const slotReports = [];
  const warnings = [];

  for (const s of ml.slots) {
    if (targetSet && !targetSet.has(s.slotId)) continue;
    const isCustomSlot = s.slotId >= 30000;
    const report = {
      slotId: s.slotId,
      clearedPayload: false,
      rebuiltTail: false,
      reasons: [],
      blocksBefore: s.clipCount,
      blocksAfter: s.clipCount,
      repairedSentinels: 0,
      dirtyCellPadBytes: 0,
    };

    // (1) Check mot+0x30 / mot+0x74 donor payload CLIPs on >=30000 slots
    const pAt = slotPayloadAt.get(s.index) || 0;
    let motFrames = -1;
    if (pAt > 0 && pAt + 128 <= inBuf.length && u32(inBuf, pAt + 4) === MOT_MAGIC) {
      motFrames = f32(inBuf, pAt + 96);
      if (clearPayloadClips && isCustomSlot) {
        const payCnt = inBuf[pAt + 0x74];
        const payArr = u64(inBuf, pAt + 0x30);
        if (payCnt !== 0 || payArr !== 0) {
          const users = payloadUsers.get(pAt) || [];
          const sharedUnsafe = users.some((uid) => uid < 30000 || (targetSet && !targetSet.has(uid)));
          if (sharedUnsafe) {
            throw new Error(`SHARED_MOT_PAYLOAD_REFUSED: ${label}#${s.slotId} mot payload @0x${pAt.toString(16)} is shared with slot(s) [${users.join(",")}]`);
          }
          if (!clearedPayloadOffsets.has(pAt)) {
            clearedPayloadOffsets.add(pAt);
            payloadClears.push({ slotId: s.slotId, pAt, oldCnt: payCnt, oldArr: payArr });
          }
          report.clearedPayload = true;
          report.reasons.push(`STALE_PAYLOAD_CLIP(cnt=${payCnt},arr=0x${payArr.toString(16)})`);
        }
      }
    }

    // (2) Check tail CLIP blocks
    if (s.blockPtr && s.clipCount > 0) {
      const reg = model.regions.get(s.blockPtr);
      if (!reg) throw new Error(`${label}#${s.slotId}: missing clip region @${s.blockPtr}`);
      const parsedBlocks = [];
      let hasCatMismatch = false;
      let hasDirtyPad = false;
      let hasBadSentinel = false;
      let hasDupCategory = false;
      const seenCats = new Set();

      for (let ci = 0; ci < s.clipCount; ci++) {
        const blkAddr = u64(inBuf, s.blockPtr + ci * 8);
        const idxInReg = reg.blocks.indexOf(blkAddr);
        const blkLim = idxInReg >= 0 && idxInReg + 1 < reg.blocks.length ? reg.blocks[idxInReg + 1] : reg.end;
        const pb = parseBlockStrictOrDirtyPad(inBuf, blkAddr, blkLim, {
          allowDirtyCellPad: repairCellPad,
          label: `${label}#${s.slotId} clip[${ci}]`,
        });
        parsedBlocks.push(pb);
        if (pb.dirtyCellPadBytes > 0) {
          hasDirtyPad = true;
          report.dirtyCellPadBytes += pb.dirtyCellPadBytes;
        }
        if (seenCats.has(pb.cat)) hasDupCategory = true;
        seenCats.add(pb.cat);

        for (let t = 1; t < pb.nTracks; t++) {
          const wantCat = classifyTrackCategory(pb.tracks[t].cls, pb.cat);
          if (wantCat !== pb.cat) hasCatMismatch = true;
        }
        if (repairVfxSentinels && isCustomSlot && hasCorruptVfxSentinel(pb)) {
          hasBadSentinel = true;
        }
      }

      if (hasCatMismatch || hasDirtyPad || hasBadSentinel) {
        if (hasCatMismatch) report.reasons.push("CLIP_CATEGORY_MISMATCH");
        if (hasDupCategory) report.reasons.push("DUPLICATE_CLIP_CATEGORY");
        if (hasBadSentinel) report.reasons.push("VFX_SENTINEL_CORRUPTED");
        if (hasDirtyPad) report.reasons.push(`DIRTY_CELL_PAD(${report.dirtyCellPadBytes}B)`);

        const buckets = new Map();
        const bucketFrames = new Map();
        const allPosFrames = [];

        for (let ci = 0; ci < parsedBlocks.length; ci++) {
          const pb = parsedBlocks[ci];
          if (Number.isFinite(pb.frames) && pb.frames > 0) allPosFrames.push(pb.frames);
          for (let t = 1; t < pb.nTracks; t++) {
            const ir = extractTrackIR(pb, t, `${label}#${s.slotId} clip[${ci}]`);
            if (!buckets.has(ir.category)) {
              buckets.set(ir.category, []);
              bucketFrames.set(ir.category, []);
            }
            buckets.get(ir.category).push(ir);
            if (Number.isFinite(pb.frames) && pb.frames > 0) bucketFrames.get(ir.category).push(pb.frames);
          }
        }

        const fallbackFrames = allPosFrames.length
          ? Math.max(...allPosFrames)
          : (Number.isFinite(motFrames) && motFrames > 0 ? motFrames : parsedBlocks[0].frames);

        const newBlocksSpec = [];
        const sortedCats = [...buckets.keys()].sort((a, b) => a - b);
        for (const cat of sortedCats) {
          const tList = buckets.get(cat);
          if (!tList || tList.length === 0) continue;
          const bfList = bucketFrames.get(cat) || [];
          const bf = bfList.length ? Math.max(...bfList) : fallbackFrames;
          newBlocksSpec.push({ cat, frames: bf, trackIRs: tList });
        }
        if (newBlocksSpec.length === 0) {
          newBlocksSpec.push({ cat: 0, frames: fallbackFrames, trackIRs: [] });
        }

        report.rebuiltTail = true;
        report.blocksAfter = newBlocksSpec.length;
        const beforeSigs = slotTrackMultiset(inBuf, clipNames, s, { ignoreVfxEmptySentinels: repairVfxSentinels && isCustomSlot });
        tailRebuilds.push({ slot: s, isCustomSlot, newBlocksSpec, report, beforeSigs });
      }
    }

    if (report.clearedPayload || report.rebuiltTail) slotReports.push(report);
  }

  // Zero-op fast path (idempotency guarantee)
  if (payloadClears.length === 0 && tailRebuilds.length === 0) {
    return {
      outBuf: Buffer.from(inBuf),
      changed: false,
      stats: {
        slotsInspected: targetSet ? targetSet.size : ml.slots.length,
        slotsNormalized: 0,
        payloadClipsCleared: 0,
        tailRegionsRebuilt: 0,
        sentinelsRepaired: 0,
        dirtyCellPadBytesRepaired: 0,
        bytesIn: inBuf.length,
        bytesOut: inBuf.length,
      },
      slotReports,
      warnings,
    };
  }

  // Build appended regions sequentially starting at EOF
  const appendedChunks = [];
  let cursor = inBuf.length;
  const repoints = [];
  let totalSentinelsRepaired = 0;

  for (const job of tailRebuilds) {
    const newK = job.newBlocksSpec.length;
    const hdrLen = 8 * newK;
    const blockZero = alignUp(cursor + hdrLen, 16);
    const newArr = blockZero - hdrLen;
    if (newArr < cursor) throw new Error("internal: newArr underflow");
    const prePad = newArr - cursor;
    if (prePad > 0) appendedChunks.push(Buffer.alloc(prePad, 0));

    const arrBuf = Buffer.alloc(hdrLen, 0);
    const blkChunks = [];
    let blkCursor = blockZero;

    for (let bi = 0; bi < newK; bi++) {
      const spec = job.newBlocksSpec[bi];
      w64(arrBuf, bi * 8, blkCursor);
      const emitted = emitCategoryClipBlock({
        cat: spec.cat,
        frames: spec.frames,
        trackIRs: spec.trackIRs,
        blockAbs: blkCursor,
        repairVfxSentinels,
        isCustomSlot: job.isCustomSlot,
      });
      job.report.repairedSentinels += emitted.repairedSentinels;
      totalSentinelsRepaired += emitted.repairedSentinels;
      blkChunks.push(emitted.bytes);
      blkCursor += emitted.bytes.length;
      if (bi + 1 < newK) {
        const nextAligned = alignUp(blkCursor, 16);
        if (nextAligned > blkCursor) {
          blkChunks.push(Buffer.alloc(nextAligned - blkCursor, 0));
          blkCursor = nextAligned;
        }
      }
    }

    appendedChunks.push(arrBuf, ...blkChunks);
    repoints.push({ slotRec: job.slot.rec, newArr, newK, slotId: job.slot.slotId });
    cursor = blkCursor;
  }

  const outBuf = Buffer.concat([inBuf, ...appendedChunks]);
  if (outBuf.length !== cursor) throw new Error(`internal: outBuf length ${outBuf.length} != cursor ${cursor}`);

  // Apply mot+0x30 / mot+0x74 clears
  for (const pc of payloadClears) {
    outBuf.writeBigUInt64LE(0n, pc.pAt + 0x30);
    outBuf[pc.pAt + 0x74] = 0;
  }

  // Apply slot record repoints (rec+0x00 = newArr, rec+0x17 = newK)
  for (const rp of repoints) {
    w64(outBuf, rp.slotRec, rp.newArr);
    outBuf[rp.slotRec + 0x17] = rp.newK;
  }

  // Post-write fail-closed verification (4 independent layers)
  const mlOut = CE.readMotlist(outBuf);
  const modelOut = CTA.readModel(outBuf);

  // Layer 1: strict parse of every rebuilt slot block
  const rebuiltSlotIndices = new Set(tailRebuilds.map((j) => j.slot.index));
  for (const job of tailRebuilds) {
    const sOut = mlOut.slots[job.slot.index];
    const mSlotOut = modelOut.slots[job.slot.index];
    if (!sOut || !mSlotOut || sOut.slotId !== job.slot.slotId || !mSlotOut.arr) {
      throw new Error(`verify failed: slot ${job.slot.slotId} (idx=${job.slot.index}) missing in output`);
    }
    if (sOut.clipCount !== job.newBlocksSpec.length) {
      throw new Error(`verify failed: slot ${job.slot.slotId} K=${sOut.clipCount} != ${job.newBlocksSpec.length}`);
    }
    const regOut = modelOut.regions.get(mSlotOut.arr);
    if (!regOut || regOut.problems.length > 0) {
      throw new Error(`verify failed: slot ${job.slot.slotId} output region problems: ${regOut?.problems?.join("; ")}`);
    }
    for (let ci = 0; ci < sOut.clipCount; ci++) {
      const blk = u64(outBuf, mSlotOut.arr + ci * 8);
      const lim = ci + 1 < regOut.blocks.length ? regOut.blocks[ci + 1] : regOut.end;
      const sc = CTA.parseClipStrict(outBuf, blk, lim);
      const outCat = u32(outBuf, blk + 0x24);
      if (outCat !== job.newBlocksSpec[ci].cat) {
        throw new Error(`verify failed: slot ${job.slot.slotId} clip[${ci}] cat=${outCat} != ${job.newBlocksSpec[ci].cat}`);
      }
      for (let t = 1; t < sc.nTracks; t++) {
        if (classifyTrackCategory(sc.tracks[t].cls, outCat) !== outCat) {
          throw new Error(`verify failed: slot ${job.slot.slotId} clip[${ci}] T[${t}] (${sc.tracks[t].cls}) mismatched cat=${outCat}`);
        }
      }
      if (outCat === 2 && repairVfxSentinels && job.isCustomSlot) {
        const pbOut = parseBlockStrictOrDirtyPad(outBuf, blk, lim, { allowDirtyCellPad: false });
        if (hasCorruptVfxSentinel(pbOut)) {
          throw new Error(`verify failed: slot ${job.slot.slotId} clip[${ci}] still has corrupt VFXRangeTrack sentinel`);
        }
      }
    }

    // Layer 2: exact lossless track/key/param/cell multiset conservation
    const afterSigs = slotTrackMultiset(outBuf, clipNames, sOut, { ignoreVfxEmptySentinels: repairVfxSentinels && job.isCustomSlot });
    if (afterSigs.length !== job.beforeSigs.length) {
      throw new Error(`verify failed: slot ${job.slot.slotId} track count changed ${job.beforeSigs.length} -> ${afterSigs.length}`);
    }
    for (let i = 0; i < afterSigs.length; i++) {
      if (afterSigs[i] !== job.beforeSigs[i]) {
        throw new Error(`verify failed: slot ${job.slot.slotId} track multiset diff at [${i}]\n  BEFORE: ${job.beforeSigs[i]}\n  AFTER:  ${afterSigs[i]}`);
      }
    }
  }

  // Layer 3: all non-rebuilt slots kept their exact slot record & clip pointer
  for (let i = 0; i < ml.slots.length; i++) {
    const a = ml.slots[i];
    const b = mlOut.slots[i];
    if (rebuiltSlotIndices.has(a.index)) continue;
    if (a.blockPtr !== b.blockPtr || a.clipCount !== b.clipCount || a.flags !== b.flags) {
      throw new Error(`verify failed: untouched slot ${a.slotId} record mutated`);
    }
  }

  // Layer 4: full RE Engine load-time relocation simulation (motsim, 100% in-memory)
  if (verifyMotsim) {
    const sim = new Sim(outBuf, label);
    let fatal = null;
    try { sim.runMotlist(0n); } catch (e) { fatal = e; }
    if (fatal || sim.problems.length > 0) {
      const sample = fatal
        ? `fatal:${fatal.message}`
        : sim.problems.slice(0, 5).map((p) => `${p.kind}@0x${p.off.toString(16)}:${p.msg}`).join("; ");
      throw new Error(`verify failed: motsim rejected normalized output (${sim.problems.length} problems: ${sample})`);
    }
  }

  return {
    outBuf,
    changed: true,
    stats: {
      slotsInspected: targetSet ? targetSet.size : ml.slots.length,
      slotsNormalized: slotReports.length,
      payloadClipsCleared: payloadClears.length,
      tailRegionsRebuilt: tailRebuilds.length,
      sentinelsRepaired: totalSentinelsRepaired,
      dirtyCellPadBytesRepaired: slotReports.reduce((s, r) => s + r.dirtyCellPadBytes, 0),
      bytesIn: inBuf.length,
      bytesOut: outBuf.length,
    },
    slotReports,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Zero-retail-asset pure-synthetic self-test (100% in-memory)
// ---------------------------------------------------------------------------
export async function runSelftest() {
  const { auditMotlistClipContracts } = await import("./shell-epv-closure-gate.mjs");
  const clipNames = CE.loadNames("");
  const assert = (cond, msg) => {
    if (!cond) throw new Error(`SELFTEST FAIL: ${msg}`);
  };

  // Reusable synthetic tracks covering Gameplay (cat=0), Sound (cat=1), VFX (cat=2), ASCII typeId=12 & UTF-16 typeId=13
  const mkHitTrack = () => buildSyntheticTrackIR({
    cls: "snow.enemy.EnemyHitAttackTrack",
    keys: [
      { field: "_hitDataId", type: 6, start: 18, end: 36, params: [{ frame: 18, kind: 1, value: 11 }] },
      { field: "_TagC8", type: 12, start: 18, end: 36, params: [{ frame: 18, kind: 1, strVal: "tail_swipe" }] },
    ],
    trailingCells: [{ start: 18, len: 18 }],
  });
  const mkSoundTrack = () => buildSyntheticTrackIR({
    cls: "snow.wwise.WwiseSoundTriggerTracks",
    keys: [
      { field: "_TriggerId", type: 7, start: 12, end: 24, params: [{ frame: 12, kind: 1, value: 4001 }] },
    ],
  });
  const mkVfxTrack = ({ emptyStart = 0, emptyEnd = -1 } = {}) => buildSyntheticTrackIR({
    cls: "via.effect.script.VFXRangeTrack",
    keys: [
      { field: "_EffectId", type: 13, start: 15, end: 40, params: [{ frame: 15, kind: 1, strVal: "50-3" }] },
      { field: "_JointName", type: 13, start: emptyStart, end: emptyEnd, params: [] },
    ],
    trailingCells: [{ start: 15, len: 25 }],
  });
  const mkDonorCatchTrack = () => buildSyntheticTrackIR({
    cls: "snow.enemy.EnemyCatchReleaseTrack",
    keys: [{ field: "_Release", type: 1, start: 0, end: 10, params: [{ frame: 0, kind: 1, value: 1 }] }],
    trailingCells: [{ start: 0, len: 10 }],
  });

  // 1. Mixed-category block (cat=1 carrying Gameplay+Sound+VFX) + corrupt VFX sentinel [5..10]
  //    + dirty cell-pad + stale donor payload CLIP + untouched <30000 clean slot!
  const dirtyMotlist = buildSyntheticMotlist528({
    listName: "synth_mixed",
    slots: [
      {
        slotId: 10,
        frames: 60,
        blocks: [
          { cat: 0, frames: 60, trackIRs: [mkHitTrack()] },
        ],
      },
      {
        slotId: 30001,
        frames: 60,
        payloadClip: { cat: 0, frames: 90, trackIRs: [mkDonorCatchTrack()] },
        blocks: [
          {
            cat: 1,
            frames: 60,
            trackIRs: [mkHitTrack(), mkSoundTrack(), mkVfxTrack({ emptyStart: 5, emptyEnd: 10 })],
            dirtyCellPadByte: 0xaa,
            t44PadBytes: 8, // zero t44 gap is tolerated & compacted
          },
        ],
      },
    ],
  });

  // Pre-audit must detect all 3 contract violations on dirty synthetic motlist
  const preAudit = auditMotlistClipContracts(dirtyMotlist, "synth_mixed.motlist.528", clipNames, { isOverlayMot: true });
  assert(preAudit.clipCategoryMismatches >= 2, `expected pre-audit CLIP_CATEGORY_MISMATCH >= 2, got ${preAudit.clipCategoryMismatches}`);
  assert(preAudit.stalePayloadClips === 1, `expected pre-audit STALE_PAYLOAD_CLIP=1, got ${preAudit.stalePayloadClips}`);

  // Normalize -> splits into [cat=0, cat=1, cat=2], clears payload CLIP, repairs sentinel & cell-pad, passes 4-layer verify + motsim
  const res1 = normalizeMotlistClipContracts(dirtyMotlist, { names: clipNames, label: "synth_mixed" });
  assert(res1.changed === true, "expected changed=true on mixed dirty motlist");
  assert(res1.stats.tailRegionsRebuilt === 1, `expected tailRegionsRebuilt=1, got ${res1.stats.tailRegionsRebuilt}`);
  assert(res1.stats.payloadClipsCleared === 1, `expected payloadClipsCleared=1, got ${res1.stats.payloadClipsCleared}`);
  assert(res1.stats.sentinelsRepaired === 1, `expected sentinelsRepaired=1, got ${res1.stats.sentinelsRepaired}`);
  assert(res1.stats.dirtyCellPadBytesRepaired >= 1, `expected dirtyCellPadBytesRepaired>=1, got ${res1.stats.dirtyCellPadBytesRepaired}`);
  assert(res1.slotReports[0].blocksAfter === 3, `expected 3 split blocks [cat=0,1,2], got ${res1.slotReports[0].blocksAfter}`);

  // Post-audit via shell-epv-closure-gate must report 0 contract failures and still extract VFXRangeTrack 50-3!
  const postAudit = auditMotlistClipContracts(res1.outBuf, "synth_mixed.motlist.528", clipNames, { isOverlayMot: true });
  assert(postAudit.failures.length === 0, `post-audit residual failures: ${JSON.stringify(postAudit.failures)}`);
  assert(postAudit.vfxTrackEvents.some((e) => e.effectId === "50-3"), "post-audit lost VFXRangeTrack 50-3");

  // 2. Idempotency check: second pass is 0-change and byte-identical
  const res2 = normalizeMotlistClipContracts(res1.outBuf, { names: clipNames, label: "synth_mixed_pass2" });
  assert(res2.changed === false, "pass2 must be changed=false");
  assert(Buffer.compare(res1.outBuf, res2.outBuf) === 0, "pass2 must be byte-identical");

  // 3. Standalone VFX sentinel corruption on already-cat=2 block ([0..-1] -> [5..10]) is detected & repaired
  {
    const badSent = buildSyntheticMotlist528({
      listName: "synth_sent",
      slots: [{
        slotId: 30002,
        frames: 60,
        blocks: [{ cat: 2, frames: 60, trackIRs: [mkVfxTrack({ emptyStart: 5, emptyEnd: 10 })] }],
      }],
    });
    const preS = auditMotlistClipContracts(badSent, "synth_sent.motlist.528", clipNames, { isOverlayMot: true });
    assert(preS.vfxSentinelCorrupted === 1, "expected pre-audit VFX_SENTINEL_CORRUPTED=1");
    const fixedS = normalizeMotlistClipContracts(badSent, { names: clipNames, label: "synth_sent" });
    assert(fixedS.changed === true && fixedS.stats.sentinelsRepaired === 1, "expected sentinelsRepaired=1");
    const postS = auditMotlistClipContracts(fixedS.outBuf, "synth_sent.motlist.528", clipNames, { isOverlayMot: true });
    assert(postS.vfxSentinelCorrupted === 0 && postS.failures.length === 0, "sentinel repair did not clear gate");
  }

  // 4. Negative control: shared mot payload with <30000 slot MUST refuse with SHARED_MOT_PAYLOAD_REFUSED
  {
    const sharedMot = buildSyntheticMotlist528({
      listName: "synth_shared_pay",
      slots: [
        { slotId: 10, frames: 60, payloadClip: { cat: 0, frames: 60, trackIRs: [mkDonorCatchTrack()] }, blocks: [] },
        { slotId: 30003, frames: 60, sharePayloadFromIndex: 0, blocks: [] },
      ],
    });
    let threw = "";
    try {
      normalizeMotlistClipContracts(sharedMot, { names: clipNames, label: "neg_shared_pay" });
    } catch (e) {
      threw = e.message;
    }
    assert(threw.includes("SHARED_MOT_PAYLOAD_REFUSED"), `expected SHARED_MOT_PAYLOAD_REFUSED, got: ${threw}`);
  }

  // 5. Negative control: non-zero type-44 table byte MUST refuse fail-closed
  {
    const badT44 = buildSyntheticMotlist528({
      listName: "synth_t44",
      slots: [{
        slotId: 30004,
        frames: 60,
        blocks: [{ cat: 1, frames: 60, trackIRs: [mkHitTrack()], t44PadBytes: 8, t44DirtyByte: 0x55 }],
      }],
    });
    let threw = "";
    try {
      normalizeMotlistClipContracts(badT44, { names: clipNames, label: "neg_t44" });
    } catch (e) {
      threw = e.message;
    }
    assert(threw.includes("non-zero type-44"), `expected non-zero type-44 refusal, got: ${threw}`);
  }

  console.log("SELFTEST PASS: clip-contract-normalize.mjs (5/5 synthetic controls: cat0/1/2 split + typeId=12 C8 + sentinel + cell-pad + stale payload + idempotency + shared-payload/t44 refusals + motsim OK)");
  return true;
}

export const runSelfTest = runSelftest;

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------
async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--selftest")) {
    await runSelftest();
    return;
  }
  const getArg = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
  };
  const inPath = getArg("--in");
  const outPath = getArg("--out");
  if (!inPath || !outPath) {
    console.error("Usage: node clip-contract-normalize.mjs --selftest | --in <in.motlist.528> --out <out.motlist.528> [--rsz-dump <json>] [--slots <id1,id2>] [--no-clear-payload] [--no-repair-sentinels] [--no-repair-cellpad] [--no-motsim] [--in-place] [--json <report.json>]");
    process.exitCode = 2;
    return;
  }
  if (!args.includes("--in-place") && isSameFilePath(inPath, outPath)) {
    throw new Error(`Refusing to overwrite input in-place (${inPath}); pass a distinct --out or explicit --in-place`);
  }
  const slotsRaw = getArg("--slots");
  let slotIds = null;
  if (slotsRaw !== null) {
    const tokens = slotsRaw.split(",").map((x) => x.trim());
    if (tokens.length === 0 || tokens.some((tok) => !/^\d+$/.test(tok))) {
      console.error(`ERROR: invalid --slots value "${slotsRaw}" (expected comma-separated non-negative integers, e.g. 30001,30002)`);
      process.exitCode = 2;
      return;
    }
    slotIds = tokens.map((tok) => Number(tok));
  }
  const inBuf = fs.readFileSync(inPath);
  const res = normalizeMotlistClipContracts(inBuf, {
    slotIds,
    rszDumpPath: getArg("--rsz-dump") || DEFAULT_RSZ_DUMP,
    clearPayloadClips: !args.includes("--no-clear-payload"),
    repairVfxSentinels: !args.includes("--no-repair-sentinels"),
    repairCellPad: !args.includes("--no-repair-cellpad"),
    verifyMotsim: !args.includes("--no-motsim"),
    label: path.basename(inPath),
  });
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, res.outBuf);
  const jsonPath = getArg("--json");
  if (jsonPath) {
    fs.mkdirSync(path.dirname(path.resolve(jsonPath)), { recursive: true });
    fs.writeFileSync(jsonPath, JSON.stringify({ stats: res.stats, slotReports: res.slotReports, warnings: res.warnings }, null, 2));
  }
  console.log(`OK ${path.basename(inPath)} -> ${path.basename(outPath)}: changed=${res.changed} slots=${res.stats.slotsNormalized} tail=${res.stats.tailRegionsRebuilt} pay=${res.stats.payloadClipsCleared} sent=${res.stats.sentinelsRepaired} padB=${res.stats.dirtyCellPadBytesRepaired} (${res.stats.bytesIn} -> ${res.stats.bytesOut} B)`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((e) => {
    console.error(`ERROR: ${e.message}`);
    process.exitCode = 1;
  });
}
