#!/usr/bin/env node
// MH Rise motlist (.motlist.528) model + writer with relocation. Copy of
// G:/tmp/kb-OpusMotWriter/motwrite.mjs; this version lets a mot grow and shifts later payloads
// and the tail. Report: .tmp/reports-opus/mot-grow.md.
//
// Model (offsets inside a mot are relative to the mot start; motlist offsets are absolute):
//   motlist: 52 B header, UTF-16 name, pad16, count x u64 payload offsets, pad16, payloads in
//            first-use order, each padded to 16, then the tail section (u64@24 .. EOF).
//   mot 495: 128 B header, n x 12 B rows, 20 B blocks, key data, then the post section from
//            u64@56 to the end (CLIP/event tracks, bone name pool, skeleton in the first mot).
//   Non-"mot " payloads (mtre) are raw blobs.
//
// Pointer map (found by scan at parse time, see scanMotPointers / scanTailPointers):
//   mot header: u32 @12, @16, @88 and u64 @24..@120 (step 8, not @88) whose value lies in
//               [postStart, size] -> mot-relative pointers into the post section.
//   mot post:   every 8-aligned u64 in [postStart, size) with value in [postStart, size].
//   tail:       every 8-aligned u64 in [tailAt, EOF) with value in [firstPayload, EOF]
//               -> absolute pointers (into the tail itself or into payloads).
// Growing a mot by D (multiple of 16) moves its post section by D; every mapped pointer with an
// old target >= postStart gets +D, pointers below postStart (header/rows/blocks/keys) stay.
//
// The scans above are value-range heuristics. parseMotlistModel refines them with the game's own load-time model
// (newem/motsim.mjs, S-B 2026-10-30): a qword the loader reads as a count / flag / index (r8/r16/r32 reads, index
// conversions) is data and is never shifted, and every loader relocation relative to the mot start (or, in the tail,
// to the file) is a pointer even if the range test missed it. Origin: em005_00_22 slot 52, where four
// {u16 c0=0, u16 c2=1} words of a sub's 0x28-stride t18 table read as u64 0x10000, fell in [postStart, size), were
// shifted by the growth (0xEF0) and made the game recurse forever at load (S-B outbox 2026-10-30 21:55).
import fs from "node:fs";
import { Sim } from "./newem/motsim.mjs";

const SIM_BASE = 0x7ff691c10000n; // motsim's buffer base (BASE in motsim.mjs)
class SiteSim extends Sim {
  constructor(...a) { super(...a); this.relocs = []; this.dataWords = new Set(); }
  relocFrom(addr, old, baseAbs, what, al) { this.relocs.push({ off: Number(addr - SIM_BASE), base: Number(baseAbs - SIM_BASE) }); return super.relocFrom(addr, old, baseAbs, what, al); }
  index(addr, tableAbs, stride, what) { this.data(addr); return super.index(addr, tableAbs, stride, what); }
  r8(addr, what) { this.data(addr); return super.r8(addr, what); }
  r16(addr, what) { this.data(addr); return super.r16(addr, what); }
  r32(addr, what) { this.data(addr); return super.r32(addr, what); }
  data(addr) { this.dataWords.add(Number(addr - SIM_BASE) & ~7); }
}
/** Loader-model pointer facts of a whole motlist: { ok, relocs: [{off, base}], dataWords: Set(8-aligned abs offsets) }. */
export function loaderSites(buf) {
  const sim = new SiteSim(buf, "motwrite");
  try { sim.runMotlist(0n); } catch (e) { return { ok: false, error: String(e?.message ?? e) }; }
  const reloc = new Set(sim.relocs.map((r) => r.off));
  for (const o of reloc) sim.dataWords.delete(o); // a relocated qword is a pointer whatever else read it
  return { ok: true, relocs: sim.relocs, dataWords: sim.dataWords };
}

/**
 * Re-run the loader's relocation over a span that was byte-copied out of another motlist.
 *
 * `slot-donor.mjs appendSlotFrom` copies the donor's [srcAt, srcEnd) — the record's clip array plus the CLIP block it
 * points at — to `dstAt`, and shifts every 8-aligned word whose value lies in the HALF-OPEN range [srcAt, srcEnd).
 * A word holding exactly srcEnd is the block's one-past end marker (the next clip array's address; the same shape
 * appears in vanilla lists whose block ends at the file's end, where the value equals the file size: 25 files per
 * G:/tmp/S-B/MotlistLoadSim/MotlistLoadSim.md). Such a word is copied VERBATIM, i.e. left pointing into the donor
 * file, which is out of file as soon as the donor is larger than the target — em057_00: donor em057_00_02 (5,744,492 B)
 * block 2:309 end marker 0x573b90 copied into the 2,272,800 B em057_00_100 list, where motsim reports
 * `rec[57].clip[0] block+0x10: result ... outside file`.
 *
 * This applies the loader's own relocation set to the copy instead of a value range: every relocation the loader
 * performs at a position inside the span (base 0 = file-relative, i.e. a tail pointer) becomes
 * srcValue + (dstAt - srcAt). Words the loader does not relocate are never touched, so a data word that merely equals
 * srcEnd stays as it is. Relocations whose source value leaves the span (`outside`) cannot be reproduced by a byte
 * copy; the caller decides (newstate's append path records them as stage warnings and lets motsim rule on the file).
 *
 * @returns {{delta:number, len:number, sites:number, fixed:{at:number,from:number,to:number}[], outside:{at:number,src:number}[]}}
 */
export function rebaseCopiedSpan(dst, srcBuf, { srcAt, srcEnd, dstAt, sites = null }) {
  const L = sites ?? loaderSites(srcBuf);
  if (!L.ok) throw new Error(`rebaseCopiedSpan: the source list does not walk (${L.error})`);
  const len = srcEnd - srcAt;
  if (!(len > 0)) throw new Error(`rebaseCopiedSpan: empty span ${srcAt}..${srcEnd}`);
  if (dstAt < 0 || dstAt + len > dst.length) throw new Error(`rebaseCopiedSpan: copy at ${dstAt}+${len} does not fit the ${dst.length} B target`);
  const delta = dstAt - srcAt;
  const inside = [], outside = [];
  for (const r of L.relocs) {
    if (r.base !== 0 || r.off < srcAt || r.off + 8 > srcEnd) continue;   // file-relative sites inside the span only
    const srcValue = Number(srcBuf.readBigUInt64LE(r.off));
    if (srcValue === 0) continue;                                        // a null stays null
    if (srcValue < srcAt || srcValue > srcEnd) { outside.push({ at: r.off + delta, src: srcValue }); continue; }
    inside.push({ at: r.off + delta, to: srcValue + delta });
  }
  const fixed = [];
  for (const s of inside) {
    const cur = Number(dst.readBigUInt64LE(s.at));
    if (cur === s.to) continue;                                          // already right (the half-open scan caught it)
    dst.writeBigUInt64LE(BigInt(s.to), s.at);
    fixed.push({ at: s.at, from: cur, to: s.to });
  }
  return { delta, len, sites: inside.length, fixed, outside };
}

const align = (x, a) => (x + a - 1) & ~(a - 1);

function u16z(buf, at) {
  let n = 0;
  while (buf.readUInt16LE(at + 2 * n) !== 0) n += 1;
  return buf.toString("utf16le", at, at + 2 * n);
}

// ---- codec table --------------------------------------------------------------------------
// fmt = bits 16-19, comp = bits 12-15, ch = channel 0 translation, 1 rotation, 2 scale.
export function valueWidth(ch, fmt, comp) {
  if (fmt === 0 || fmt === 0xc) return 12;
  return fmt; // 2..8 (fmt7/8 fitted by position only)
}
// Coefficient bytes per block. Translation (ch 0) fmt 2 with a single animated component (comp 1/2/3) stores 16 B
// (span, low + the two constant axes), not 8: S-C 2026-10-30 census over the 242 host-clone lists of
// G:/tmp/NewEmMulti/wex32 found every ch0 fmt2 comp1 (47) and comp2 (349) block followed by exactly 8 non-zero bytes
// up to the next key range; with 8 here writeMot dropped those bytes (the em008_00_07 "8-byte" integrity failure of
// newstate/motlist-append, payloads 52/53/54).
export function coefLen(ch, fmt, comp) {
  if (fmt === 0 || fmt === 0xc) return 0;
  if (fmt === 2) return comp === 0 ? (ch === 0 ? 24 : 32) : ch === 0 ? 16 : 8;
  if (fmt === 4) return comp === 0 ? 32 : ch === 0 ? 12 : 0;
  return 32;
}

// ---- pointer scan -------------------------------------------------------------------------
const HEADER_U32 = [12, 16, 88];
// u64 @24..@80; @88.. holds the clip-name u32, f32 frames, u16 counters and fps (not pointers).
const HEADER_U64 = [24, 32, 40, 48, 56, 64, 72, 80];

// Returns { header: [{off, w}], post: [off] } in mot-relative old coordinates.
export function scanMotPointers(m, postStart, size) {
  const inPost = (v) => v >= postStart && v <= size;
  const header = [];
  for (const off of HEADER_U32) if (inPost(m.readUInt32LE(off))) header.push({ off, w: 4 });
  for (const off of HEADER_U64) {
    if (m.readUInt32LE(off + 4) !== 0) continue;
    if (inPost(m.readUInt32LE(off))) header.push({ off, w: 8 });
  }
  const post = [];
  let lower = 0;
  for (let o = align(postStart, 8); o + 8 <= size; o += 8) {
    if (m.readUInt32LE(o + 4) !== 0) continue;
    const v = m.readUInt32LE(o);
    if (inPost(v)) post.push(o);
    else if (v >= 128 && v < postStart) lower += 1;
  }
  return { header, post, lower };
}

// Tail: offsets relative to the tail start of u64 absolute pointers into [lo, eof].
export function scanTailPointers(buf, tailAt, lo) {
  const out = [];
  for (let o = tailAt; o + 8 <= buf.length; o += 8) {
    if (buf.readUInt32LE(o + 4) !== 0) continue;
    const v = buf.readUInt32LE(o);
    if (v >= lo && v <= buf.length) out.push(o - tailAt);
  }
  return out;
}

// ---- mot ----------------------------------------------------------------------------------
export function parseMot(buf, at, size) {
  const m = buf.subarray(at, at + size);
  const header = Buffer.from(m.subarray(0, 128));
  const n = m.readUInt16LE(114);
  const first = m.readUInt32LE(12) === 0; // first mot of a list: @12 = 0, @16 = skeleton offset
  const frames = m.readFloatLE(96);
  const rows = [];
  for (let i = 0; i < n; i += 1) {
    const r = 128 + 12 * i;
    if (m[r + 3] !== 0xff) throw new Error(`mot@${at}: row ${i} byte 3 = ${m[r + 3]}`);
    const flags = m[r + 2];
    const blockOff = m.readUInt32LE(r + 8);
    const blocks = [];
    let j = 0;
    for (let ch = 0; ch < 8; ch += 1) {
      if (!((flags >> ch) & 1)) continue;
      const p = blockOff + 20 * j;
      j += 1;
      const type = m.readUInt32LE(p), keys = m.readUInt32LE(p + 4);
      const timeOff = m.readUInt32LE(p + 8), valueOff = m.readUInt32LE(p + 12), coefOff = m.readUInt32LE(p + 16);
      const fmt = (type >>> 16) & 15, comp = (type >>> 12) & 15, tw = (type >>> 20) & 15;
      const tb = tw === 2 ? 1 : 2;
      const blk = { ch, type, keys, timeOff, valueOff, coefOff };
      blk.times = timeOff ? Buffer.from(m.subarray(timeOff, timeOff + keys * tb)) : null;
      blk.values = Buffer.from(m.subarray(valueOff, valueOff + keys * valueWidth(ch, fmt, comp)));
      blk.coef = coefOff ? Buffer.from(m.subarray(coefOff, coefOff + coefLen(ch, fmt, comp))) : null;
      blocks.push(blk);
    }
    rows.push({ bone: m.readUInt16LE(r), flags, hash: m.readUInt32LE(r + 4), blockOff, blocks });
  }
  const postStart = Number(m.readBigUInt64LE(56));
  const post = Buffer.from(m.subarray(postStart, size));
  const ptrs = scanMotPointers(m, postStart, size);
  return { kind: "mot", first, frames, header, rows, postStart, post, size, ptrs, grow: 0, shifts: [] };
}

// Lays out key data like the exporter: per block, times then values then coef, each start
// aligned to 4; constants pooled. `fresh` = recompute offsets, else keep the model's offsets.
function layoutKeys(mot, fresh) {
  let cur = 128 + 12 * mot.rows.length;
  for (const row of mot.rows) {
    row.blockOff = cur;
    cur += 20 * row.blocks.length;
  }
  if (!fresh) {
    // a block added or replaced in the model has no file offsets yet; keeping "the model's offsets" would write its
    // header with offset 0 and drop its data silently (S-D ChainFix 2026-10-30): such a mot must be written fresh
    for (const row of mot.rows) for (const b of row.blocks) {
      if (!b.valueOff || (b.times && !b.timeOff) || (b.coef && !b.coefOff)) throw new Error(`writeMot: bone ${row.bone} ch ${b.ch} block has no file offsets; pass this payload in writeMotlist's { fresh } set`);
    }
    return cur;
  }
  const constPool = new Map();
  for (const row of mot.rows) {
    for (const b of row.blocks) {
      if (b.keys === 1 && !b.coef && !b.times) {
        const k = b.values.toString("hex");
        if (constPool.has(k)) { b.valueOff = constPool.get(k); continue; }
        cur = align(cur, 4); b.valueOff = cur; cur += b.values.length; constPool.set(k, b.valueOff);
        b.timeOff = 0; b.coefOff = 0;
        continue;
      }
      if (b.times) { cur = align(cur, 4); b.timeOff = cur; cur += b.times.length; } else b.timeOff = 0;
      cur = align(cur, 4); b.valueOff = cur; cur += b.values.length;
      if (b.coef) { cur = align(cur, 4); b.coefOff = cur; cur += b.coef.length; } else b.coefOff = 0;
    }
  }
  return cur;
}

export function keyDataEnd(mot) {
  let end = 128 + 12 * mot.rows.length + 20 * mot.rows.reduce((s, r) => s + r.blocks.length, 0);
  for (const row of mot.rows) for (const b of row.blocks) {
    if (b.times) end = Math.max(end, b.timeOff + b.times.length);
    end = Math.max(end, b.valueOff + b.values.length);
    if (b.coef) end = Math.max(end, b.coefOff + b.coef.length);
  }
  return end;
}

// Serialises a mot. The post section moves to postStart + grow, where grow is the 16-aligned
// amount needed for the key data plus mot.grow (forced extra growth, multiple of 16). Every
// mapped pointer whose old target is >= postStart is shifted by the same amount.
export function writeMot(mot, { fresh = false } = {}) {
  layoutKeys(mot, fresh);
  const end = keyDataEnd(mot);
  if (mot.grow % 16) throw new Error(`grow ${mot.grow} is not a multiple of 16`);
  const need = end > mot.postStart ? align(end - mot.postStart, 16) : 0;
  const d = need + mot.grow;
  const newPost = mot.postStart + d;
  const out = Buffer.alloc(newPost + mot.post.length);
  mot.header.copy(out, 0);
  out.writeUInt16LE(mot.rows.length, 114);
  mot.rows.forEach((row, i) => {
    const r = 128 + 12 * i;
    out.writeUInt16LE(row.bone, r); out[r + 2] = row.flags; out[r + 3] = 0xff;
    out.writeUInt32LE(row.hash, r + 4); out.writeUInt32LE(row.blockOff, r + 8);
    row.blocks.forEach((b, j) => {
      const p = row.blockOff + 20 * j;
      out.writeUInt32LE(b.type, p); out.writeUInt32LE(b.keys, p + 4); out.writeUInt32LE(b.timeOff, p + 8);
      out.writeUInt32LE(b.valueOff, p + 12); out.writeUInt32LE(b.coefOff, p + 16);
      if (b.times) b.times.copy(out, b.timeOff);
      b.values.copy(out, b.valueOff);
      if (b.coef) b.coef.copy(out, b.coefOff);
    });
  });
  mot.post.copy(out, newPost);
  if (d) {
    if (mot.ptrs.source !== "loader") throw new Error(`writeMot: growing a mot by ${d} needs the loader-model pointer set (source: ${mot.ptrs.source ?? "parseMot without a list"})`);
    for (const { off, w } of mot.ptrs.header) {
      if (w === 4) out.writeUInt32LE(out.readUInt32LE(off) + d, off);
      else out.writeBigUInt64LE(out.readBigUInt64LE(off) + BigInt(d), off);
    }
    for (const o of mot.ptrs.post) {
      const at = o + d;
      out.writeBigUInt64LE(out.readBigUInt64LE(at) + BigInt(d), at);
    }
  }
  mot.written = { d, postStart: mot.postStart, size: out.length };
  return out;
}

// Validated CLIP structs in [lo, EOF): returns [start, end) absolute non-pointer ranges to skip:
// table/key/param records [ptr0, ptr2 + 32*nParams) and string pools [ptr3, ptr9) (ascii, utf16;
// run 4 diag: UTF-16 "00\0" of "Head_00" reads as u64 3145776, a false tail pointer).
function clipRecordRanges(buf, lo) {
  const u32 = (o) => buf.readUInt32LE(o), u64 = (o) => Number(buf.readBigUInt64LE(o));
  const out = [];
  for (let c = align(lo, 4); c + 112 <= buf.length; c += 4) {
    if (u32(c) !== 0x50494c43 || u32(c + 4) !== 43) continue;
    const q = Array.from({ length: 11 }, (_, k) => u64(c + 24 + k * 8));
    if (q[0] !== c + 112 || q[1] < q[0] || q[2] < q[1]) continue;
    if ((q[1] - q[0]) % 40 || (q[2] - q[1]) % 72 || u32(c + 16) !== (q[2] - q[1]) / 72) continue;
    if (!q.every((v) => v >= lo && v <= buf.length)) continue;
    out.push([q[0], q[2] + 32 * u32(c + 20)], [q[3], q[9]]);
  }
  return out;
}

// ---- motlist ------------------------------------------------------------------------------
export function parseMotlistModel(buf) {
  if (buf.readUInt32LE(0) !== 528 || buf.toString("latin1", 4, 8) !== "mlst") throw new Error("not a motlist.528");
  const header = Buffer.from(buf.subarray(0, 52));
  const count = buf.readUInt32LE(48);
  const table = Number(buf.readBigUInt64LE(16));
  const tail = Number(buf.readBigUInt64LE(24));
  const name = u16z(buf, Number(buf.readBigUInt64LE(32)));
  const targets = Array.from({ length: count }, (_, i) => Number(buf.readBigUInt64LE(table + 8 * i)));
  const order = [...new Set(targets)].sort((a, b) => a - b);
  const payloads = order.map((at, k) => {
    const size = (order[k + 1] ?? tail) - at;
    const isMot = buf.readUInt32LE(at) === 495 && buf.toString("latin1", at + 4, at + 8) === "mot ";
    return isMot ? { at, ...parseMot(buf, at, size) } : { at, kind: "raw", bytes: Buffer.from(buf.subarray(at, at + size)), size };
  });
  const entries = targets.map((t) => order.indexOf(t));
  // Tail pointers: absolute u64 whose value lies in [tailAt, EOF] (the tail points into
  // itself). Inside the 72 B slot records only +0 is a pointer (+8 slot id, +16 hash, +20
  // flags), so other record words are skipped. Run 2 showed CLIP data holds both real tail
  // pointers and u32 values (+ zero u32) that fall into the payload range, so the target
  // range, not the region, separates them.
  // Run 3: CLIP param values (u32 + zero u32) still fell in range. Inside validated CLIP
  // structs (layout: G:/tmp/kb-motlist-events/gen.mjs parseSlot) only the 11 ptr fields are
  // pointers; table/key/param records [ptr0, ptr2 + 32*nParams) are skipped.
  const skip = clipRecordRanges(buf, tail).map(([a, b]) => [a - tail, b - tail]);
  let tailPtrs = scanTailPointers(buf, tail, tail)
    .filter((o) => o >= count * 72 || o % 72 === 0)
    .filter((o) => !skip.some(([a, b]) => o >= a && o < b));
  // Loader model (header note): drop data words, add the loader's own relocations (mot-relative in a mot's post
  // section, file-relative in the tail). A list the model cannot walk keeps the heuristic sets and is marked, and
  // writeMot refuses to grow such a mot (it would shift by guesswork).
  const L = loaderSites(buf);
  if (L.ok) {
    const byBase = new Map();
    for (const r of L.relocs) { if (!byBase.has(r.base)) byBase.set(r.base, new Set()); byBase.get(r.base).add(r.off); }
    for (const p of payloads) {
      if (p.kind !== "mot") continue;
      const inPost = (o) => o >= p.postStart && o + 8 <= p.size;
      const tgtPost = (o) => { const v = buf.readBigUInt64LE(p.at + o); return v >= BigInt(p.postStart) && v <= BigInt(p.size); };
      const set = new Set(p.ptrs.post.filter((o) => !L.dataWords.has(p.at + o)));
      for (const a of byBase.get(p.at) ?? []) { const o = a - p.at; if (inPost(o) && tgtPost(o)) set.add(o); }
      p.ptrs.dropped = p.ptrs.post.filter((o) => !set.has(o));
      p.ptrs.post = [...set].sort((x, y) => x - y);
      p.ptrs.source = "loader";
    }
    const tset = new Set(tailPtrs.filter((o) => !L.dataWords.has(tail + o)));
    for (const a of byBase.get(0) ?? []) if (a >= tail && a + 8 <= buf.length) { const v = buf.readBigUInt64LE(a); if (v >= BigInt(tail) && v <= BigInt(buf.length)) tset.add(a - tail); }
    tailPtrs = [...tset].sort((x, y) => x - y);
  } else for (const p of payloads) if (p.kind === "mot") p.ptrs.source = `heuristic (loader model failed: ${L.error})`;
  return { header, name, entries, payloads, tailAt: tail, tail: Buffer.from(buf.subarray(tail)), tailPtrs, loader: L.ok ? "ok" : L.error };
}

// Maps an old absolute address to the new one after layout.
function makeAbsMap(model, placed, newTail) {
  return (v) => {
    if (v >= model.tailAt) return v - model.tailAt + newTail;
    for (let k = model.payloads.length - 1; k >= 0; k -= 1) {
      const p = model.payloads[k];
      if (v < p.at) continue;
      let rel = v - p.at;
      // appendBone insertions (mot-relative old coords, applied in insertion order).
      if (p.kind === "mot") for (const s of p.shifts) if (rel >= s.at) rel += s.len;
      const d = p.kind === "mot" && rel >= p.postStart ? p.written.d : 0;
      return placed[k] + rel + d;
    }
    return v;
  };
}

export function writeMotlist(model, { fresh = new Set() } = {}) {
  const nameBytes = Buffer.from(model.name + "\0", "utf16le");
  const table = align(52 + nameBytes.length, 16);
  let cur = align(table + 8 * model.entries.length, 16);
  const blobs = model.payloads.map((p, k) => {
    const bytes = p.kind === "mot" ? writeMot(p, { fresh: fresh.has(k) }) : p.bytes;
    const at = cur;
    cur = align(cur + bytes.length, 16);
    return { at, bytes };
  });
  const out = Buffer.alloc(cur + model.tail.length);
  model.header.copy(out, 0);
  out.writeBigUInt64LE(BigInt(table), 16);
  out.writeBigUInt64LE(BigInt(cur), 24);
  out.writeBigUInt64LE(52n, 32);
  out.writeUInt32LE(model.entries.length, 48);
  nameBytes.copy(out, 52);
  model.entries.forEach((k, i) => out.writeBigUInt64LE(BigInt(blobs[k].at), table + 8 * i));
  blobs.forEach((b) => b.bytes.copy(out, b.at));
  model.tail.copy(out, cur);
  const map = makeAbsMap(model, blobs.map((b) => b.at), cur);
  for (const o of model.tailPtrs) {
    const at = cur + o;
    const v = Number(out.readBigUInt64LE(at));
    out.writeBigUInt64LE(BigInt(map(v)), at);
  }
  return out;
}

// ---- rotation / translation codecs (decode + encode) -------------------------------------
// Decode one block to per-key float arrays: translation [x,y,z]; rotation quaternion [x,y,z,w].
const ROT_BITS = { 2: 5, 3: 8, 4: 10, 5: 13, 6: 16 };
export function decodeBlock(b) {
  const fmt = (b.type >>> 16) & 15, comp = (b.type >>> 12) & 15;
  const out = [];
  if (fmt === 0 || fmt === 0xc) {
    for (let i = 0; i < b.keys; i += 1) out.push([0, 1, 2].map((c) => b.values.readFloatLE(12 * i + 4 * c)));
    if (b.ch === 1) for (const q of out) q.push(Math.sqrt(Math.max(0, 1 - q[0] ** 2 - q[1] ** 2 - q[2] ** 2)));
    return out;
  }
  if (b.ch === 1 && comp === 0 && ROT_BITS[fmt]) {
    const bits = ROT_BITS[fmt], max = 2 ** bits - 1;
    const span = [0, 1, 2, 3].map((c) => b.coef.readFloatLE(4 * c)), low = [0, 1, 2, 3].map((c) => b.coef.readFloatLE(16 + 4 * c));
    for (let i = 0; i < b.keys; i += 1) {
      let u;
      if (fmt === 5) {
        let x = 0n; for (let k = 0; k < 5; k += 1) x = (x << 8n) | BigInt(b.values[5 * i + k]);
        u = [0, 1, 2].map((c) => Number((x >> BigInt(13 * c)) & 0x1fffn));
      } else {
        let x = 0n; for (let k = fmt - 1; k >= 0; k -= 1) x = (x << 8n) | BigInt(b.values[fmt * i + k]);
        u = [0, 1, 2].map((c) => Number((x >> BigInt(bits * c)) & BigInt(max)));
      }
      const q = u.map((v, c) => low[c] + (v / max) * span[c]);
      q.push(Math.sqrt(Math.max(0, 1 - q[0] ** 2 - q[1] ** 2 - q[2] ** 2)));
      out.push(q);
    }
    return out;
  }
  // fmt 2 / comp 1|2|3 rotation: one quaternion component per key, a u16 code against [low, low + span]
  // (coef = span f32, low f32), the other two vector components 0, w = +sqrt(1 - c^2); comp 1|2|3 = X|Y|Z.
  // Layout [C] over 96,480 blocks / 5,384,887 keys (G:/tmp/S-C/New769B.md, follow-up 2: reverse coef order out of
  // [-1, 1] on 2,174 blocks, unsigned smooth on 87,543 vs 877); axis [C] by the jmap IK constraint (G:/tmp/S-C/Fmt2Axis.md:
  // identity wins 6,309/6,309 effector/target tests over 2,226 clips, 0.007 m median gap vs 1.9-3.1 m for any other axis).
  if (b.ch === 1 && fmt === 2 && comp >= 1 && comp <= 3 && b.coef && b.coef.length >= 8) {
    const span = b.coef.readFloatLE(0), low = b.coef.readFloatLE(4), axis = comp - 1;
    for (let i = 0; i < b.keys; i += 1) {
      const c = low + span * (b.values.readUInt16LE(2 * i) / 65535);
      const q = [0, 0, 0, Math.sqrt(Math.max(0, 1 - c * c))];
      q[axis] = c;
      out.push(q);
    }
    return out;
  }
  // ch1 fmt4 comp 1|2|3: one RAW f32 quaternion component (no coef); comp 1|2|3 = X|Y|Z (|c| <= 1 on all 86,101
  // blocks of the 242 wex32 lists; retarget-x's decodeBlockX already read it this way). G:/tmp/S-C/Fmt2Axis.md follow-up.
  if (b.ch === 1 && fmt === 4 && comp >= 1 && comp <= 3) {
    const axis = comp - 1;
    for (let i = 0; i < b.keys; i += 1) {
      const c = b.values.readFloatLE(4 * i);
      const q = [0, 0, 0, Math.sqrt(Math.max(0, 1 - c * c))];
      q[axis] = c;
      out.push(q);
    }
    return out;
  }
  // ch1 fmt7 / fmt8 comp0: three packed codes against coef span[4] then low[4] (pair 4 = the derived-w range, as in
  // fmt3-6). fmt7 = 3 x 18 bit read BIG-endian, fmt8 = 3 x 21 bit read LITTLE-endian. Calibrated by the exporter's
  // range coverage (codes hit 0 and 2^bits-1 per component): fmt7 674/674 blocks, every other width/order <= 185;
  // fmt8 230/230, others <= 56; XYZ is the only component order with |xyz| <= 1 (G:/tmp/S-C/Fmt2Axis.md follow-up).
  if (b.ch === 1 && (fmt === 7 || fmt === 8) && comp === 0 && b.coef && b.coef.length >= 32) {
    const bits = fmt === 7 ? 18 : 21, max = 2 ** bits - 1, n = fmt;
    const span = [0, 1, 2].map((c) => b.coef.readFloatLE(4 * c)), low = [0, 1, 2].map((c) => b.coef.readFloatLE(16 + 4 * c));
    for (let i = 0; i < b.keys; i += 1) {
      let x = 0n;
      if (fmt === 7) for (let k = 0; k < n; k += 1) x = (x << 8n) | BigInt(b.values[n * i + k]);
      else for (let k = n - 1; k >= 0; k -= 1) x = (x << 8n) | BigInt(b.values[n * i + k]);
      const q = [0, 1, 2].map((c) => low[c] + span[c] * (Number((x >> BigInt(bits * c)) & BigInt(max)) / max));
      q.push(Math.sqrt(Math.max(0, 1 - q[0] * q[0] - q[1] * q[1] - q[2] * q[2])));
      out.push(q);
    }
    return out;
  }
  // ch0 fmt2 / fmt4 / fmt8 comp0: three packed translation codes, little-endian, 5 / 10 / 21 bit, coef = span[3]
  // then low[3] (the first 24 B; coefLen's 32 for fmt4/fmt8 keeps 8 trailing bytes the decoder does not use).
  // Range coverage 694/763, 7,930/8,923, 5,558/5,573 blocks; XYZ by distance to the skeleton bind.
  if (b.ch === 0 && (fmt === 2 || fmt === 4 || fmt === 8) && comp === 0 && b.coef && b.coef.length >= 24) {
    const bits = fmt === 2 ? 5 : fmt === 4 ? 10 : 21, max = 2 ** bits - 1, n = fmt === 2 ? 2 : fmt === 4 ? 4 : 8;
    const span = [0, 1, 2].map((c) => b.coef.readFloatLE(4 * c)), low = [0, 1, 2].map((c) => b.coef.readFloatLE(12 + 4 * c));
    for (let i = 0; i < b.keys; i += 1) {
      let x = 0n;
      for (let k = n - 1; k >= 0; k -= 1) x = (x << 8n) | BigInt(b.values[n * i + k]);
      out.push([0, 1, 2].map((c) => low[c] + span[c] * (Number((x >> BigInt(bits * c)) & BigInt(max)) / max)));
    }
    return out;
  }
  // ch0 fmt2 comp 1|2|3: one u16 code; coef = span, x, y, z (coef[1 + axis] is the animated component's low, the other
  // two are its constants; e.g. em011_00_07 P27 L_Lip_00 comp2: 0.06534, 0.2, -0.11928, 1.35 for bind (0.2, -0.12, 1.35))
  if (b.ch === 0 && fmt === 2 && comp >= 1 && comp <= 3 && b.coef && b.coef.length >= 16) {
    const axis = comp - 1, span = b.coef.readFloatLE(0);
    const low = [0, 1, 2].map((c) => b.coef.readFloatLE(4 + 4 * c));
    for (let i = 0; i < b.keys; i += 1) {
      const t = [low[0], low[1], low[2]];
      t[axis] = low[axis] + span * (b.values.readUInt16LE(2 * i) / 65535);
      out.push(t);
    }
    return out;
  }
  // ch0 fmt4 comp 1|2|3: one raw f32 translation component, coef = the constant x, y, z
  if (b.ch === 0 && fmt === 4 && comp >= 1 && comp <= 3 && b.coef && b.coef.length >= 12) {
    const axis = comp - 1, consts = [0, 1, 2].map((c) => b.coef.readFloatLE(4 * c));
    for (let i = 0; i < b.keys; i += 1) {
      const t = [consts[0], consts[1], consts[2]];
      t[axis] = b.values.readFloatLE(4 * i);
      out.push(t);
    }
    return out;
  }
  return null; // codec not decoded here
}

// Encode quaternions (w >= 0 assumed by the format) into fmt 3/4/5/6 with exporter-style
// coefficients: per axis low = min, span = max - min; 4th pair = the w range.
export function encodeRotation(quats, fmt) {
  const bits = ROT_BITS[fmt], max = 2 ** bits - 1;
  const qs = quats.map((q) => (q[3] < 0 ? q.map((x) => -x) : q));
  const low = [0, 1, 2, 3].map((c) => Math.fround(Math.min(...qs.map((q) => q[c]))));
  const span = [0, 1, 2, 3].map((c) => Math.fround(Math.max(...qs.map((q) => q[c])) - low[c]));
  const coef = Buffer.alloc(32);
  for (let c = 0; c < 4; c += 1) { coef.writeFloatLE(span[c], 4 * c); coef.writeFloatLE(low[c], 16 + 4 * c); }
  const values = Buffer.alloc(qs.length * fmt);
  qs.forEach((q, i) => {
    const u = [0, 1, 2].map((c) => (span[c] > 0 ? Math.max(0, Math.min(max, Math.round(((q[c] - low[c]) / span[c]) * max))) : 0));
    if (fmt === 5) {
      const x = (BigInt(u[2]) << 26n) | (BigInt(u[1]) << 13n) | BigInt(u[0]);
      for (let k = 0; k < 5; k += 1) values[5 * i + k] = Number((x >> BigInt(8 * (4 - k))) & 0xffn);
    } else {
      const x = (BigInt(u[2]) << BigInt(2 * bits)) | (BigInt(u[1]) << BigInt(bits)) | BigInt(u[0]);
      for (let k = 0; k < fmt; k += 1) values[fmt * i + k] = Number((x >> BigInt(8 * k)) & 0xffn);
    }
  });
  return { values, coef };
}

export function encodeF32x3(vecs) {
  const values = Buffer.alloc(12 * vecs.length);
  vecs.forEach((v, i) => [0, 1, 2].forEach((c) => values.writeFloatLE(v[c], 12 * i + 4 * c)));
  return values;
}

// Bind pose from the list's skeleton (first mot, u64@16 section).
export function bindPoseSkeleton(model) {
  const m0 = model.payloads[0];
  const buf = writeMot(m0);
  const sk = Number(buf.readBigUInt64LE(16));
  const arr = Number(buf.readBigUInt64LE(sk)), cnt = buf.readUInt32LE(sk + 8);
  const map = new Map();
  for (let i = 0; i < cnt; i += 1) {
    const r = arr + 0x50 * i;
    map.set(buf.readUInt32LE(r + 0x44), {
      t: [0, 1, 2].map((c) => buf.readFloatLE(r + 0x20 + 4 * c)),
      q: [0, 1, 2, 3].map((c) => buf.readFloatLE(r + 0x30 + 4 * c)),
      name: u16z(buf, Number(buf.readBigUInt64LE(r))),
    });
  }
  return map;
}

// ---- bone list (skeleton) -----------------------------------------------------------------
// [C probe1/2.log, scan1.log] Only the mot with u32@12 = 0 (payload 0 in every em001/em024 list
// scanned) carries a bone list; in all other mots u64@16 = mot size and no 80 B bone records
// exist, so the list is per motlist, not per mot. Layout (mot-relative, in the post section):
//   u64@16 -> list header { u64 arr, u32 count, ... }
//   arr: count x 80 B records: +0 u64 name ptr (UTF-16 z), +8 u64 parent record ptr (0 = root),
//        +16 u64 first child record ptr, +24 u64 next sibling record ptr, +0x20 f32 t[3],
//        +0x30 f32 q[4], +0x40 u32 index, +0x44 u32 hash, +0x48 u64 (0 or 1, [U]).
//   name pool: right after arr (record 0's name = arr end) up to the last name's NUL.
export function boneList(mot) {
  if (mot.kind !== "mot" || mot.header.readUInt32LE(12) !== 0) return null;
  const sk = Number(mot.header.readBigUInt64LE(16));
  if (sk < mot.postStart || sk >= mot.size) return null;
  const P = mot.post, ps = mot.postStart;
  const u64 = (rel) => Number(P.readBigUInt64LE(rel - ps));
  const arr = u64(sk), count = P.readUInt32LE(sk + 8 - ps);
  const bones = [];
  let poolEnd = arr + 0x50 * count;
  for (let i = 0; i < count; i += 1) {
    const r = arr + 0x50 * i, nameAt = u64(r);
    const name = u16z(P, nameAt - ps);
    poolEnd = Math.max(poolEnd, nameAt + 2 * name.length + 2);
    bones.push({
      index: P.readUInt32LE(r + 0x40 - ps), hash: P.readUInt32LE(r + 0x44 - ps), name, rec: r,
      parent: u64(r + 8), child: u64(r + 16), sibling: u64(r + 24),
      t: [0, 1, 2].map((c) => P.readFloatLE(r + 0x20 + 4 * c - ps)),
      q: [0, 1, 2, 3].map((c) => P.readFloatLE(r + 0x30 + 4 * c - ps)),
    });
  }
  return { sk, arr, count, arrEnd: arr + 0x50 * count, poolEnd, bones };
}

// Appends a bone to payload k's bone list; returns { index, added }. If the hash is already
// listed nothing changes and its index is returned. Inserts the 80 B record at the array end
// and the name (padded so the total growth is a multiple of 16) at the pool end, shifts every
// mapped header/post pointer and the tail map behind each insertion point, prepends the record
// to the parent's child chain (new.sibling = old first child, parent.child = new) and bumps
// the count. Rows that animate it use the returned index.
export function appendBone(model, k, { name, hash, parentHash, t, q }) {
  const mot = model.payloads[k];
  const L = boneList(mot);
  if (!L) throw new Error(`payload ${k} has no bone list`);
  const have = L.bones.find((b) => b.hash === hash);
  if (have) return { index: have.index, added: false };
  const parent = L.bones.find((b) => b.hash === parentHash);
  if (!parent) throw new Error(`parent hash ${parentHash.toString(16)} not in payload ${k}'s bone list`);
  const ps = mot.postStart, P = mot.post;
  const nameBytes = Buffer.from(name + "\0", "utf16le");
  const L2 = align(0x50 + nameBytes.length, 16) - 0x50;
  const at1 = L.arrEnd, at2 = L.poolEnd;
  const shift = (rel) => rel + (rel >= at1 ? 0x50 : 0) + (rel >= at2 ? L2 : 0);
  const name2 = Buffer.alloc(L2);
  nameBytes.copy(name2, 0);
  const out = Buffer.concat([P.subarray(0, at1 - ps), Buffer.alloc(0x50), P.subarray(at1 - ps, at2 - ps), name2, P.subarray(at2 - ps)]);
  for (const { off, w } of mot.ptrs.header) {
    if (w === 4) mot.header.writeUInt32LE(shift(mot.header.readUInt32LE(off)), off);
    else mot.header.writeBigUInt64LE(BigInt(shift(Number(mot.header.readBigUInt64LE(off)))), off);
  }
  const post = [];
  for (const o of mot.ptrs.post) {
    const no = shift(o);
    out.writeBigUInt64LE(BigInt(shift(Number(P.readBigUInt64LE(o - ps)))), no - ps);
    post.push(no);
  }
  // New record at at1 (positions below at1 are unchanged).
  const w64 = (rel, v) => out.writeBigUInt64LE(BigInt(v), rel - ps);
  const r = at1, oldChild = parent.child ? shift(parent.child) : 0;
  w64(r, at2 + 0x50); w64(r + 8, parent.rec); w64(r + 16, 0); w64(r + 24, oldChild);
  [0, 1, 2].forEach((c) => out.writeFloatLE(t[c], r + 0x20 + 4 * c - ps));
  [0, 1, 2, 3].forEach((c) => out.writeFloatLE(q[c], r + 0x30 + 4 * c - ps));
  out.writeUInt32LE(L.count, r + 0x40 - ps); out.writeUInt32LE(hash, r + 0x44 - ps);
  post.push(r, r + 8);
  if (oldChild) post.push(r + 24);
  w64(parent.rec + 16, r);
  if (!post.includes(parent.rec + 16)) post.push(parent.rec + 16);
  out.writeUInt32LE(L.count + 1, L.sk + 8 - ps);
  mot.post = out;
  mot.size += 0x50 + L2;
  mot.ptrs = { ...mot.ptrs, post: post.sort((a, b) => a - b) };
  mot.shifts.push({ at: at1, len: 0x50 }, { at: at2 + 0x50, len: L2 });
  return { index: L.count, added: true };
}

export function replaceWithBindPose(model, k) {
  const skel = bindPoseSkeleton(model);
  const mot = model.payloads[k];
  const tw = mot.frames < 256 ? 2 : 4;
  for (const row of mot.rows) {
    const bp = skel.get(row.hash);
    if (!bp) throw new Error(`bone hash ${row.hash.toString(16)} not in the skeleton`);
    row.flags = 3; // translation + rotation
    row.blocks = [
      { ch: 0, type: (tw << 20) | 0x0f2, keys: 1, times: null, values: encodeF32x3([bp.t]), coef: null },
      { ch: 1, type: (tw << 20) | 0xc0000 | 0x112, keys: 1, times: null, values: encodeF32x3([bp.q.slice(0, 3)]), coef: null },
    ];
  }
  return skel;
}

// ---- CLI ----------------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith("motwrite2.mjs")) {
  const [cmd, inp, outp, idx, extra] = process.argv.slice(2);
  const buf = fs.readFileSync(inp);
  const model = parseMotlistModel(buf);
  if (cmd === "roundtrip") {
    console.log(writeMotlist(model).equals(buf) ? "identical" : "DIFFERENT");
  } else if (cmd === "bindpose") {
    const k = Number(idx);
    replaceWithBindPose(model, k);
    fs.writeFileSync(outp, writeMotlist(model, { fresh: new Set([k]) }));
    console.log(`wrote ${outp}`);
  } else if (cmd === "grow") {
    model.payloads[Number(idx)].grow = Number(extra ?? 4096);
    fs.writeFileSync(outp, writeMotlist(model));
    console.log(`wrote ${outp}`);
  } else {
    console.error("usage: motwrite2.mjs roundtrip <in> | bindpose <in> <out> <k> | grow <in> <out> <k> [bytes]");
    process.exit(2);
  }
}
