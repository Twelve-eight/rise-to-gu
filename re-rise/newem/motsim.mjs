#!/usr/bin/env node
// motsim.mjs — static simulator of Monster Hunter Rise: Sunbreak motlist v528 load-time relocation.
//
// Usage: node motsim.mjs <file|dir> [<file|dir> ...]
//        node motsim.mjs --verbose <...>      (print every relocation)
//        node motsim.mjs --max N <...>        (cap printed problems per file, default 40)
//
// Model (RVAs correspond to RE Engine motlist v528 loader fixup routines):
//   0x754b840 motlist loader   : header +0x10/+0x18/+0x20/+0x28, per record rec+0x00,
//                                per clip-array element, per mot-payload-table entry.
//   0x472f9d0 mot fixup        : mot +0x10..+0x58, [mot+0x10] struct (0x50 stride),
//                                [mot+0x20] table (u16 @mot+0x7A, 0x10 stride),
//                                [mot+0x30] (u8 @mot+0x74) -> 0x4730030 per element,
//                                [mot+0x40] (u8 @mot+0x75), [mot+0x48] (u8 @mot+0x76),
//                                0x459ae10([mot+0x50]), 0x47303f0/0x4730450 ([mot+0x38]).
//   0x4730030 clip block fixup : block +0x00/+0x10/+0x08, 0x4d25430(sub=[block+8]),
//                                0x4730160 per [sub+0x18]+0x18 entry, [sub+0x68] table.
//   0x4d25430 sub fixup        : sub +0x18/+0x20/+0x28/+0x38/+0x40/+0x48/+0x30/+0x50/+0x58/+0x60/+0x68,
//                                [sub+0x18] entries (0x28 stride), [sub+0x20] entries (0x48 stride).
//   0x459ae10 self-relative fixup of the [mot+0x50] structure.
//   0x47303f0 / 0x4730450      : [mot+0x38] version-flag tables.
"use strict";
import fs from "node:fs";
import path from "node:path";

// The game adds an absolute buffer pointer to the raw file offset. Any base works for the
// simulator; use the real image base so double-relocated values look like the observed garbage.
const BASE = 0x7ff691c10000n;

// ---- 0x4d39250: predicate on u8[entry+0x2D]; jumptables at 0x4d39280 (offset dwords) +
// 0x4d3928c (byte index), 0x38 entries for type 1..0x38. Handler 0x4d39278 returns 1.
const PRED_TRUE = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 32, 33, 34, 44, 50, 56]);
// 0x4d25430 first group, jumptables 0x4d25808/0x4d25818, key = type-0x0C, 0x2D entries.
//   handler 0x4d2562c (A: += [sub+0x50]) for {12,14}
//   handler 0x4d25657 (B: = [sub+0x58] + idx*2) for {13,32,34,56}
//   handler 0x4d25691 (C: = [sub+0x60] + idx*16) for {44}
const GRP1 = new Map([[12, "A"], [14, "A"], [13, "B"], [32, "B"], [34, "B"], [56, "B"], [44, "C"]]);
// 0x4d25430 second group, jumptables 0x4d25848/0x4d25858.
const GRP2 = new Map(GRP1);

const KIND_DOUBLE = "double-relocation";
const KIND_RANGE = "out-of-file";
const KIND_ALIGN = "misaligned";
const KIND_SPAN = "count/stride-overrun";
const KIND_PRE = "bad-prev-value";

class Sim {
  constructor(bytes, name, opts = {}) {
    this.buf = Buffer.from(bytes);
    this.size = this.buf.length;
    this.name = name;
    this.verbose = !!opts.verbose;
    this.writes = new Map();      // file offset (BigInt) -> number of relocations applied
    this.problems = [];
    this.log = [];
    this.depth = 0;
    this.seen = new Set();        // recursion guard for read-only traversals
    this.walkStack = new Set();   // active ancestor set to detect 0x4730160 infinite recursion cycles
    this.stats = { relocs: 0, blocks: 0, subs: 0, mots: 0, walks: 0 };
    this.census = [];             // t18 entry counts, for the "vanilla never has this" check
  }
  // ---- diagnostics ------------------------------------------------------
  off(addr) { return addr - BASE; }
  inFile(addr, n = 1) { return addr >= BASE && addr - BASE + BigInt(n) <= BigInt(this.size); }
  prob(kind, addr, msg) {
    const c = this.off(addr);
    this.problems.push({ kind, off: c, msg });
    if (this.verbose) this.log.push(`  ${kind} @${fmt(c)} ${msg}`);
    return false;
  }
  // read helpers: every read of the loader is bounds-checked here (a fault means the game would fault)
  ru8(o) { return this.buf.readUInt8(Number(o)); }
  rd8(addr, what) {
    if (!this.inFile(addr, 8)) return this.prob(KIND_RANGE, addr, `read u64 for ${what} outside file`);
    return this.buf.readBigUInt64LE(Number(addr - BASE));
  }
  r64(addr, what) { return this.rd8(addr, what); }
  r32(addr, what) {
    if (!this.inFile(addr, 4)) return this.prob(KIND_RANGE, addr, `read u32 for ${what} outside file`);
    return this.buf.readUInt32LE(Number(addr - BASE));
  }
  r16(addr, what) {
    if (!this.inFile(addr, 2)) return this.prob(KIND_RANGE, addr, `read u16 for ${what} outside file`);
    return this.buf.readUInt16LE(Number(addr - BASE));
  }
  r8(addr, what) {
    if (!this.inFile(addr, 1)) return this.prob(KIND_RANGE, addr, `read u8 for ${what} outside file`);
    return this.buf.readUInt8(Number(addr - BASE));
  }
  // ---- store with write accounting -------------------------------------
  store64(addr, val, what) {
    if (!this.inFile(addr, 8)) { this.prob(KIND_RANGE, addr, `write u64 for ${what} outside file`); return false; }
    this.buf.writeBigUInt64LE(val, Number(addr - BASE));
    return true;
  }
  // span check: `count` items of `stride` bytes starting at addr must live inside the file
  span(addr, count, stride, what) {
    if (!addr || addr < BASE) { this.prob(KIND_RANGE, addr ?? 0n, `${what}: null/negative table pointer`); return false; }
    const bytes = BigInt(count) * BigInt(stride);
    if (!this.inFile(addr) || addr - BASE + bytes > BigInt(this.size)) {
      this.prob(KIND_SPAN, addr, `${what}: ${count} x ${stride} bytes does not fit (end 0x${(this.off(addr) + bytes).toString(16)})`);
      return false;
    }
    return true;
  }
  // A normal pointer field: value += BASE + baseOff, i.e. old + baseAbs.
  // baseOff = file offset of the object the field values are relative to.
  reloc(addr, baseOff, what, align = false) {
    const old = this.rd8(addr, what);
    if (old === false) return false;
    if (old === 0n) { return 0n; }              // game stores 0; not a relocation
    return this.relocFrom(addr, old, BASE + baseOff, what, align);
  }
  relocFrom(addr, old, baseAbs, what, align = false) {
    if (old - BASE >= BigInt(this.size)) {
      // Either the file is corrupt or this location was already relocated once.
      this.prob(KIND_PRE, addr, `${what}: pre-value 0x${old.toString(16)} is not a file offset (relocated twice?)`);
      return false;
    }
    const val = old + baseAbs;
    const n = (this.writes.get(addr) || 0) + 1;
    this.writes.set(addr, n);
    if (n > 1) this.prob(KIND_DOUBLE, addr, `${what}: location relocated ${n}x (second pass gives 0x${val.toString(16)})`);
    if (val - BASE > BigInt(this.size)) { this.prob(KIND_RANGE, addr, `${what}: result 0x${val.toString(16)} outside file`); this.store64(addr, val, what); return false; }
    if (align && val % 8n !== 0n) this.prob(KIND_ALIGN, addr, `${what}: result 0x${val.toString(16)} not 8-aligned`);
    this.store64(addr, val, what);
    this.stats.relocs++;
    if (this.verbose) this.log.push(`  reloc ${what} @${fmt(this.off(addr))} 0x${old.toString(16)} -> 0x${val.toString(16)}`);
    return val;
  }
  // index conversion: value = table + idx*stride (NOT idempotent)
  index(addr, tableAbs, stride, what) {
    const idx = this.rd8(addr, what);
    if (idx === false) return false;
    if (idx > BigInt(this.size)) {
      this.prob(KIND_RANGE, addr, `${what}: index ${idx} exceeds file size, table 0x${tableAbs.toString(16)}`);
      return false;
    }
    const val = tableAbs + idx * BigInt(stride);
    const n = (this.writes.get(addr) || 0) + 1;
    this.writes.set(addr, n);
    if (n > 1) this.prob(KIND_DOUBLE, addr, `${what}: location converted ${n}x (second pass gives 0x${val.toString(16)})`);
    if (val - BASE > BigInt(this.size)) { this.prob(KIND_RANGE, addr, `${what}: index ${idx} -> 0x${val.toString(16)} outside file`); this.store64(addr, val, what); return false; }
    this.store64(addr, val, what);
    this.stats.relocs++;
    if (this.verbose) this.log.push(`  index ${what} @${fmt(this.off(addr))} idx=${idx} -> 0x${val.toString(16)}`);
    return val;
  }

  // =====================================================================
  // 0x754b840 + 0x754b8d6 : motlist loader
  // =====================================================================
  runMotlist(headerOff = 0n) {
    // header is read through [rdi+0x58]; for a loose file it is at offset 0 of the buffer
    const H = headerOff;
    const hdr = BASE + H;
    if (!this.inFile(hdr, 0x38)) return this.prob(KIND_RANGE, hdr, "motlist header outside file");
    const ver = this.buf.readUInt32LE(Number(H));
    const ver2 = this.buf.readUInt32LE(Number(H) + 4);
    this.log.push(`  header@${fmt(H)} version=${ver} (0x${ver.toString(16)}) magic=0x${ver2.toString(16)}`);
    if (ver !== 0x210) { this.prob(KIND_RANGE, hdr, `version ${ver} != 528, loader rejects the file (0x754b8d6)`); return; }
    // 0x754b8e2..: header pointer fields, delta = header_ptr - [rdi+0x60] == BASE + H
    for (const o of [0x10n, 0x18n, 0x20n, 0x28n]) this.reloc(hdr + o, H, `hdr+${hex(o)}`, o === 0x10n || o === 0x18n);

    const recCnt = this.r32(hdr + 0x30n, "hdr+0x30 record count");
    const recTab = this.r64(hdr + 0x18n, "hdr+0x18 record table");
    if (recCnt === false || recTab === false) return;
    // 0x754ba20..0x754ba8a : per record clip arrays + clip blocks
    if (recCnt > 0) {
      if (!this.span(recTab, recCnt, 0x48, `record table`)) { /* continue: spans are the report */ }
      else {
        for (let i = 0; i < recCnt; i++) {
          const rec = recTab + BigInt(i) * 0x48n;
          const K = this.r8(rec + 0x17n, `rec[${i}]+0x17 K`);
          if (K === false) return;
          if (K === 0) continue;                     // 0x754ba2b: K == 0 -> whole record skipped
          const arr = this.reloc(rec, H, `rec[${i}]+0x00 clip-array`, true);
          if (arr === false) continue;
          if (arr === 0n) continue;
          this.stats.blocks += K;
          if (!this.span(arr, K, 8, `rec[${i}] clip array`)) continue;
          for (let k = 0; k < K; k++) {
            const slot = arr + BigInt(k) * 8n;
            const blk = this.reloc(slot, H, `rec[${i}] clip[${k}]`, true);
            if (blk === false || blk === 0n) continue;
            this.simBlock(blk, H, `rec[${i}].clip[${k}]`);
          }
        }
      }
    }
    // 0x754baf1..0x754bc6d : mot payload table, dedup by pointer
    if (recCnt > 0) {
      const ptrTab = this.r64(hdr + 0x10n, "hdr+0x10 payload pointer table");
      if (ptrTab === false) return;
      if (ptrTab === 0n) { this.prob(KIND_RANGE, hdr + 0x10n, "payload pointer table is null but record count > 0 (loader reads [0])"); return; }
      if (!this.span(ptrTab, recCnt, 8, "payload pointer table")) return;
      const done = [];
      for (let i = 0; i < recCnt; i++) {
        const slot = ptrTab + BigInt(i) * 8n;
        const p = this.reloc(slot, H, `payload[${i}] ptr`, true);
        if (p === false) continue;
        if (p === 0n) continue;
        const type = this.r8(recTab + BigInt(i) * 0x48n + 0x14n, `rec[${i}]+0x14 payload type`);
        if (type === false) return;
        const dup = done.includes(p);
        if (!dup) done.push(p);
        if (this.verbose) this.log.push(`  payload[${i}] type=${type} @${fmt(this.off(p))}${dup ? " (duplicate, skipped)" : ""}`);
        if (dup) continue;
        if (type === 1) this.simMot(p, `mot[${i}]`);
        else if (type === 2) this.simMot2(p, `mot2[${i}]`);
        else if (type === 3) this.log.push(`  payload[${i}] type 3 -> 0x7566250 not modeled`);
      }
    }
  }

  // =====================================================================
  // 0x472f9d0 : mot payload fixup; base = the mot header itself
  // =====================================================================
  simMot(mot, tag) {
    if (this.depth > 6) return;
    this.depth++;
    try {
      this.stats.mots++;
      const baseOff = this.off(mot);
      const reset = this.r32(mot + 0x0Cn, `${tag}+0x0C`);
      if (reset !== false && reset !== 0) {
        // r8b == 1 in the loader path: mot+0x10 is zeroed, not relocated
        this.store64(mot + 0x10n, 0n, `${tag}+0x10 zeroed`);
        if (this.verbose) this.log.push(`  ${tag}+0x10 zeroed (flag +0x0C set)`);
      } else this.reloc(mot + 0x10n, baseOff, `${tag}+0x10`);
      for (const o of [0x18n, 0x20n, 0x28n, 0x30n, 0x38n, 0x40n, 0x48n, 0x50n, 0x58n])
        this.reloc(mot + o, baseOff, `${tag}+${hex(o)}`);
      // [mot+0x10] -> struct: qword array + u32 count at +8, 0x50-byte elements
      const t = this.r64(mot + 0x10n, `${tag}+0x10`);
      if (t !== false && t !== 0n) {
        this.reloc(t, baseOff, `${tag}.ext+0x00`);
        const cnt = this.r32(t + 8n, `${tag}.ext+0x08 count`);
        const arr = this.r64(t, `${tag}.ext array`);
        if (cnt !== false && arr !== false && this.span(arr, cnt, 0x50, `${tag}.ext elements`)) {
          for (let i = 0; i < cnt; i++) {
            const e = arr + BigInt(i) * 0x50n;
            for (const o of [0n, 8n, 0x10n, 0x18n]) this.reloc(e + o, baseOff, `${tag}.ext[${i}]+${hex(o)}`);
          }
        }
      }
      // u16 at +0x7A: qword table at [mot+0x20], stride 0x10
      const c7a = this.r16(mot + 0x7An, `${tag}+0x7A`);
      if (c7a) {
        const t20 = this.r64(mot + 0x20n, `${tag}+0x20`);
        if (t20 !== false && this.span(t20, c7a, 0x10, `${tag}+0x20 table`))
          for (let i = 0; i < c7a; i++) this.reloc(t20 + BigInt(i) * 0x10n, baseOff, `${tag}.t20[${i}]`, true);
      }
      // u8 at +0x74: qword table at [mot+0x30]; element relocated then 0x4730030(elem, mot)
      const c74 = this.r8(mot + 0x74n, `${tag}+0x74`);
      if (c74) {
        const t30 = this.r64(mot + 0x30n, `${tag}+0x30`);
        if (t30 !== false && this.span(t30, c74, 8, `${tag}+0x30 table`))
          for (let i = 0; i < c74; i++) {
            const slot = t30 + BigInt(i) * 8n;
            const blk = this.reloc(slot, baseOff, `${tag}.t30[${i}]`, true);
            if (blk === false || blk === 0n) continue;
            this.stats.blocks++;
            this.simBlock(blk, baseOff, `${tag}.t30[${i}]`);
          }
      }
      // u8 at +0x75: table [mot+0x40]; u8 at +0x76: table [mot+0x48] (no recursion)
      for (const [cntOff, tabOff, nm] of [[0x75n, 0x40n, "t40"], [0x76n, 0x48n, "t48"]]) {
        const c = this.r8(mot + cntOff, `${tag}+${hex(cntOff)}`);
        if (!c) continue;
        const t = this.r64(mot + tabOff, `${tag}+${hex(tabOff)}`);
        if (t !== false && this.span(t, c, 8, `${tag}.${nm}`))
          for (let i = 0; i < c; i++) this.reloc(t + BigInt(i) * 8n, baseOff, `${tag}.${nm}[${i}]`, true);
      }
      // [mot+0x50] -> 0x459ae10 (self-relative)
      const p50 = this.r64(mot + 0x50n, `${tag}+0x50`);
      if (p50 !== false && p50 !== 0n) this.simExt(p50, `${tag}.ext50`);
      // u16 flags at +0x7C with [mot+0x38]
      const fl = this.r16(mot + 0x7Cn, `${tag}+0x7C flags`);
      const p38 = this.r64(mot + 0x38n, `${tag}+0x38`);
      if (fl !== false) {
        if ((fl & 1) && p38 !== false && p38 !== 0n) this.sim47303f0(mot, baseOff, p38, `${tag}.f38a`);
        else if ((fl & 2) && p38 !== false && p38 !== 0n) this.sim4730450(mot, baseOff, p38, `${tag}.f38b`);
      }
    } finally { this.depth--; }
  }

  // =====================================================================
  // 0x459b6c0 : payload type 2 fixup (base = rdx, else the payload itself)
  // =====================================================================
  simMot2(p, tag) {
    if (this.depth > 6) return;
    this.depth++;
    try {
      const baseOff = this.off(p);
      for (const o of [0x10n, 0x18n, 0x20n, 0x28n, 0x30n, 0x38n]) this.reloc(p + o, baseOff, `${tag}+${hex(o)}`);
      // u16[+0x46]: qword table at [p+0x18]
      const c46 = this.r16(p + 0x46n, `${tag}+0x46`);
      const t18 = this.r64(p + 0x18n, `${tag}+0x18`);
      if (c46 && t18 !== false && this.span(t18, c46, 8, `${tag}+0x18 table`))
        for (let i = 0; i < c46; i++) this.reloc(t18 + BigInt(i) * 8n, baseOff, `${tag}.t18[${i}]`, true);
      // u16[+0x40]: 0x38-stride table at [p+0x20]
      const c40 = this.r16(p + 0x40n, `${tag}+0x40`);
      const t20 = this.r64(p + 0x20n, `${tag}+0x20`);
      if (c40 && t20 !== false && this.span(t20, c40, 0x38, `${tag}+0x20 table`))
        for (let i = 0; i < c40; i++) this.sim459b830(t20 + BigInt(i) * 0x38n, baseOff, `${tag}.e[${i}]`);
      // u16[+0x42]: 0x28-stride table at [p+0x28]
      const c42 = this.r16(p + 0x42n, `${tag}+0x42`);
      const t28 = this.r64(p + 0x28n, `${tag}+0x28`);
      if (c42 && t28 !== false && this.span(t28, c42, 0x28, `${tag}+0x28 table`))
        for (let i = 0; i < c42; i++) {
          const e = t28 + BigInt(i) * 0x28n;
          this.reloc(e + 0x18n, baseOff, `${tag}.t28[${i}]+0x18`);
          this.reloc(e + 0x20n, baseOff, `${tag}.t28[${i}]+0x20`);
        }
    } finally { this.depth--; }
  }
  // 0x459b830 : element fixup of the type-2 0x38 table
  sim459b830(e, baseOff, tag) {
    for (const o of [0n, 8n, 0x10n, 0x18n]) this.reloc(e + o, baseOff, `${tag}+${hex(o)}`);
    const c30 = this.r8(e + 0x30n, `${tag}+0x30`);
    const t8 = this.r64(e + 8n, `${tag}+0x08`);
    const t10 = this.r64(e + 0x10n, `${tag}+0x10`);
    if (c30 && t8 !== false && this.span(t8, c30, 8, `${tag}+0x08 table`)) {
      for (let i = 0; i < c30; i++) {
        const slot = t8 + BigInt(i) * 8n;
        this.reloc(slot, baseOff, `${tag}.a[${i}]`, true);
        // hash backfill: if u32 at [e+0x10]+i*4 == 0 and the element is non-null the game writes a u32 hash
        if (t10 !== false) {
          const hashSlot = t10 + BigInt(i) * 4n;
          const hv = this.r32(hashSlot, `${tag}.h[${i}]`);
          const el = this.r64(slot, `${tag}.a[${i}]`);
          if (hv === 0 && el !== false && el !== 0n) {
            // value is a runtime hash of the target data: not a file pointer, cannot be replayed
            if (this.verbose) this.log.push(`  hash backfill ${tag}.h[${i}] @${fmt(this.off(hashSlot))} (value unmodeled)`);
          }
        }
      }
    }
    const c31 = this.r8(e + 0x31n, `${tag}+0x31`);
    const t18 = this.r64(e + 0x18n, `${tag}+0x18`);
    if (c31 && t18 !== false && this.span(t18, c31, 0x10, `${tag}+0x18 table`)) {
      for (let i = 0; i < c31; i++) {
        const x = t18 + BigInt(i) * 0x10n;
        const kind = this.r32(x, `${tag}.b[${i}]`);
        if (kind === 0x0b || kind === 0x0c || kind >= 0x0d) this.reloc(x + 8n, baseOff, `${tag}.b[${i}]+0x08`);
      }
    }
  }
  // =====================================================================
  // 0x459ae10 : self-relative fixup of the [mot+0x50] structure (base = itself)
  // =====================================================================
  simExt(t, tag) {
    if (this.depth > 8) return;
    this.depth++;
    try {
      const baseOff = this.off(t);
      this.reloc(t, baseOff, `${tag}+0x00`);
      this.reloc(t + 8n, baseOff, `${tag}+0x08`);
      const cnt = this.r32(t + 0x10n, `${tag}+0x10 count`);
      const arr = this.r64(t, `${tag} array`);
      if (cnt === false || arr === false) return;
      if (cnt === 0) return;
      if (!this.span(arr, cnt, 0x20, `${tag} elements`)) return;
      for (let i = 0; i < cnt; i++) {
        const e = arr + BigInt(i) * 0x20n;
        this.reloc(e, baseOff, `${tag}[${i}]+0x00`);
        this.reloc(e + 8n, baseOff, `${tag}[${i}]+0x08`);
        const c2 = this.r32(e + 0x10n, `${tag}[${i}]+0x10 count`);
        const a2 = this.r64(e, `${tag}[${i}] array`);
        if (c2 && a2 !== false && this.span(a2, c2, 0x10, `${tag}[${i}] sub-array`)) {
          for (let j = 0; j < c2; j++) {
            const x = a2 + BigInt(j) * 0x10n;
            const ty = this.r8(x + 0x0Cn, `${tag}[${i}][${j}]+0x0C type`);
            if (ty === 0x0f || ty === 0x10 || ty === 0x11) this.reloc(x, baseOff, `${tag}[${i}][${j}]+0x00`);
          }
        }
        const c3 = this.r32(e + 0x14n, `${tag}[${i}]+0x14 count`);
        const a3 = this.r64(e + 8n, `${tag}[${i}]+0x08 array`);
        if (c3 && a3 !== false && this.span(a3, c3, 0x18, `${tag}[${i}] third-array`))
          for (let j = 0; j < c3; j++) this.reloc(a3 + BigInt(j) * 0x18n, baseOff, `${tag}[${i}].c[${j}]`);
      }
    } finally { this.depth--; }
  }

  // =====================================================================
  // 0x47303f0 / 0x4730450 : [mot+0x38] tables selected by the +0x7C flags
  // =====================================================================
  sim47303f0(mot, baseOff, p, tag) {
    this.reloc(p, baseOff, `${tag}+0x00`);
    this.reloc(p + 8n, baseOff, `${tag}+0x08`);
    this.reloc(p + 0x10n, baseOff, `${tag}+0x10`);
    this.reloc(p + 0x18n, baseOff, `${tag}+0x18`);
    this.reloc(p + 0x28n, baseOff, `${tag}+0x28`);
  }
  sim4730450(mot, baseOff, p, tag) {
    this.reloc(p, baseOff, `${tag}+0x00`);
    this.store64(p + 8n, BASE + baseOff, `${tag}+0x08 = base`);
    const cnt = this.r32(p + 0x10n, `${tag}+0x10 count`);
    const arr = this.r64(p, `${tag} array`);
    if (cnt === false || arr === false || cnt <= 0) return;
    if (!this.span(arr, cnt, 8, `${tag} elements`)) return;
    for (let i = 0; i < cnt; i++) {
      const slot = arr + BigInt(i) * 8n;
      const q = this.reloc(slot, baseOff, `${tag}[${i}]`);
      if (q === false || q === 0n) continue;
      this.reloc(q + 8n, baseOff, `${tag}[${i}]+0x08`);
      const inner = this.r64(q + 8n, `${tag}[${i}]+0x08`);
      const n = this.r32(q + 4n, `${tag}[${i}]+0x04 count`);
      if (n === false || n <= 0 || inner === false) continue;
      if (!this.span(inner, n, 8, `${tag}[${i}] inner`)) continue;
      for (let j = 0; j < n; j++) this.reloc(inner + BigInt(j) * 8n, baseOff, `${tag}[${i}][${j}]`);
    }
  }

  // =====================================================================
  // 0x4730030 : clip block fixup
  // =====================================================================
  simBlock(block, baseOff, tag) {
    if (this.depth > 6) return;
    this.depth++;
    try {
      this.reloc(block, baseOff, `${tag} block+0x00`);
      this.reloc(block + 0x10n, baseOff, `${tag} block+0x10`);
      const sub = this.reloc(block + 8n, baseOff, `${tag} block+0x08 sub`, true);
      if (sub === false || sub === 0n) return;
      this.stats.subs++;
      this.simSub(sub, baseOff, `${tag}.sub`);
      // 0x47300ad.. : 0x4730160 over [sub+0x18]+0x18, stride 0x28
      const c12 = this.r32(sub + 0x0Cn, `${tag}.sub+0x0C`);
      const t18 = this.r64(sub + 0x18n, `${tag}.sub+0x18`);
      if (c12 && t18 !== false && t18 !== 0n) {
        const n = this.r16(t18, `${tag}.sub.t18 count`);
        const kids = this.r64(t18 + 0x18n, `${tag}.sub.t18+0x18`);
        if (n && kids !== false && kids !== 0n && this.span(kids, n, 0x28, `${tag}.sub.t18 children`))
          for (let i = 0; i < n; i++) this.walk160(kids + BigInt(i) * 0x28n, `${tag}.sub.t18[${i}]`);
      }
      // then [sub+0x68] table of 0x10-byte entries with a pointer at +8
      const tbl = this.r64(sub + 0x68n, `${tag}.sub+0x68`);
      if (tbl !== false && tbl !== 0n) {
        const n = this.r32(tbl, `${tag}.sub.t68 count`);
        if (n) {
          const arr = this.reloc(tbl + 8n, baseOff, `${tag}.sub.t68+0x08`);
          if (arr !== false && arr !== 0n && this.span(arr, n, 0x10, `${tag}.sub.t68 entries`))
            for (let i = 0; i < n; i++) this.reloc(arr + BigInt(i) * 0x10n + 8n, baseOff, `${tag}.sub.t68[${i}]+0x08`);
        }
      }
    } finally { this.depth--; }
  }

  // =====================================================================
  // 0x4d25430 : sub structure fixup (index -> pointer conversions)
  // =====================================================================
  simSub(sub, baseOff, tag) {
    this.reloc(sub + 0x18n, baseOff, `${tag}+0x18`);
    this.reloc(sub + 0x20n, baseOff, `${tag}+0x20`);
    this.reloc(sub + 0x28n, baseOff, `${tag}+0x28`);
    this.reloc(sub + 0x38n, baseOff, `${tag}+0x38`);
    this.reloc(sub + 0x40n, baseOff, `${tag}+0x40`);
    this.reloc(sub + 0x48n, baseOff, `${tag}+0x48`);
    this.reloc(sub + 0x30n, baseOff, `${tag}+0x30`, true);
    this.reloc(sub + 0x50n, baseOff, `${tag}+0x50`);
    this.reloc(sub + 0x58n, baseOff, `${tag}+0x58`);
    this.reloc(sub + 0x60n, baseOff, `${tag}+0x60`);
    this.reloc(sub + 0x68n, baseOff, `${tag}+0x68`);

    const c12 = this.r32(sub + 0x0Cn, `${tag}+0x0C`);
    const a18 = this.r64(sub + 0x18n, `${tag}+0x18`);
    const to58v = this.r64(sub + 0x58n, `${tag}+0x58`);
    // 0x4d25540..0x4d25598
    if (c12 && a18 !== false && to58v !== false && this.span(a18, c12, 0x28, `${tag}.t18 entries`)) {
      const a20 = this.r64(sub + 0x20n, `${tag}+0x20`);
      for (let i = 0; i < c12; i++) {
        const e = a18 + BigInt(i) * 0x28n;
        // +0x10 = [sub+0x58] + idx*2
        this.index(e + 0x10n, to58v, 2, `${tag}.t18[${i}]+0x10`);
        const c0 = this.r16(e, `${tag}.t18[${i}]+0x00`);
        const c2 = this.r16(e + 2n, `${tag}.t18[${i}]+0x02`);
        const rawI18 = this.r64(e + 0x18n, "idx");
        this.census.push({ tag: `${tag}.t18[${i}]`, c0, c2, i18: rawI18, i20: this.r64(e + 0x20n, "idx"), off: this.off(e) });
        if (c0) {
          if (rawI18 !== false && (rawI18 <= BigInt(i) || rawI18 + BigInt(c0) > BigInt(c12))) {
            this.prob("cycle", e + 0x18n, `${tag}.t18[${i}]+0x18: invalid/self-cyclic childIndex=${rawI18} count=${c0} nTracks=${c12}`);
          }
          this.index(e + 0x18n, a18, 0x28, `${tag}.t18[${i}]+0x18`);
        }
        else { this.writes.set(e + 0x18n, (this.writes.get(e + 0x18n) || 0)); this.store64(e + 0x18n, 0n, `${tag}.t18[${i}]+0x18`); }
        if (c2) { if (a20 !== false) this.index(e + 0x20n, a20, 0x48, `${tag}.t18[${i}]+0x20`); }
        else { this.writes.set(e + 0x20n, (this.writes.get(e + 0x20n) || 0)); this.store64(e + 0x20n, 0n, `${tag}.t18[${i}]+0x20`); }
      }
    }
    const c10 = this.r32(sub + 0x10n, `${tag}+0x10`);
    const a20 = this.r64(sub + 0x20n, `${tag}+0x20`);
    if (!c10 || a20 === false) return;
    const p50 = this.r64(sub + 0x50n, `${tag}+0x50`);
    const p60 = this.r64(sub + 0x60n, `${tag}+0x60`);
    const p68 = this.r64(sub + 0x68n, `${tag}+0x68`);
    const p38 = this.r64(sub + 0x38n, `${tag}+0x38`);
    const p40 = this.r64(sub + 0x40n, `${tag}+0x40`);
    const t58 = this.r64(sub + 0x58n, `${tag}+0x58`);
    if (!this.span(a20, c10, 0x48, `${tag}.t20 entries`)) return;
    for (let i = 0; i < c10; i++) {
      const e = a20 + BigInt(i) * 0x48n;
      // 0x4d255c0: entry+0x10 += [sub+0x50]; entry+0x18 += [sub+0x68]
      this.addRel(e + 0x10n, baseOff, p50, `${tag}.t20[${i}]+0x10`);
      this.addRel(e + 0x18n, baseOff, p68, `${tag}.t20[${i}]+0x18`);
      const type = this.r8(e + 0x2Dn, `${tag}.t20[${i}]+0x2D type`);
      const pred = PRED_TRUE.has(type);
      const cnt28 = this.r16(e + 0x28n, `${tag}.t20[${i}]+0x28 count`);
      if (pred) {
        if (!cnt28) { this.store64(e + 0x20n, 0n, `${tag}.t20[${i}]+0x20`); }
        else {
          const a28 = this.r64(sub + 0x28n, `${tag}+0x28`);
          const base28 = this.index(e + 0x20n, a28 === false ? 0n : a28, 0x20, `${tag}.t20[${i}]+0x20`);
          if (base28 !== false && this.span(base28, cnt28, 0x20, `${tag}.t20[${i}] inner`)) {
            const g = GRP1.get(type);           // undefined -> default (no write)
            for (let j = 0; j < cnt28; j++) {
              const x = base28 + 0x10n + BigInt(j) * 0x20n;
              if (g === "A") this.addRel(x, baseOff, p50, `${tag}.t20[${i}].i[${j}]+0x10`);
              else if (g === "B") this.index(x, t58 === false ? 0n : t58, 2, `${tag}.t20[${i}].i[${j}]+0x10`);
              else if (g === "C") this.index(x, p60 === false ? 0n : p60, 16, `${tag}.t20[${i}].i[${j}]+0x10`);
            }
            // 0x4d256d0: elem+0x08 in {5,7} -> [elem+0x10] = [sub+0x38] + v*16 ; == 0x0C -> [sub+0x40] + v*0x20
            for (let j = 0; j < cnt28; j++) {
              const y = base28 + BigInt(j) * 0x20n;
              const d = this.r32(y + 8n, `${tag}.t20[${i}].i[${j}]+0x08 kind`);
              if (d === 5 || d === 7) this.index(y + 0x10n, p38 === false ? 0n : p38, 16, `${tag}.t20[${i}].i[${j}]+0x10b`);
              else if (d === 0x0c) this.index(y + 0x10n, p40 === false ? 0n : p40, 0x20, `${tag}.t20[${i}].i[${j}]+0x10b`);
            }
          }
        }
      } else {
        const a20b = this.r64(sub + 0x20n, `${tag}+0x20`);
        this.index(e + 0x20n, a20b === false ? 0n : a20b, 0x48, `${tag}.t20[${i}]+0x20sel`);
      }
      // 0x4d25724: entry+0x30 = [sub+0x48] + v*0x20
      const a48 = this.r64(sub + 0x48n, `${tag}+0x48`);
      const e30 = this.index(e + 0x30n, a48 === false ? 0n : a48, 0x20, `${tag}.t20[${i}]+0x30`);
      const fl2e = this.r8(e + 0x2En, `${tag}.t20[${i}]+0x2E flags`);
      if (e30 !== false && (fl2e & 4)) {
        const g = GRP2.get(type);
        const x = e30 + 0x10n;
        if (g === "A") this.addRel(x, baseOff, p50, `${tag}.t20[${i}].s+0x10`);
        else if (g === "B") this.index(x, t58 === false ? 0n : t58, 2, `${tag}.t20[${i}].s+0x10`);
        else if (g === "C") this.index(x, p60 === false ? 0n : p60, 16, `${tag}.t20[${i}].s+0x10`);
      }
      // 0x4d2578a: entry+0x38 = [sub+0x30] + v*0x18 ; then low byte of u16[entry+0x2C] elements
      const a30 = this.r64(sub + 0x30n, `${tag}+0x30`);
      const e38 = this.index(e + 0x38n, a30 === false ? 0n : a30, 0x18, `${tag}.t20[${i}]+0x38`);
      const c2c = this.r16(e + 0x2Cn, `${tag}.t20[${i}]+0x2C`) & 0xff;
      if (e38 !== false && c2c && this.span(e38, c2c, 0x18, `${tag}.t20[${i}].t38`)) {
        for (let j = 0; j < c2c; j++) {
          const y = e38 + BigInt(j) * 0x18n;
          const d = this.r32(y + 8n, `${tag}.t20[${i}].t38[${j}]+0x08 kind`);
          if (d === 5 || d === 7) this.index(y + 0x10n, p38 === false ? 0n : p38, 16, `${tag}.t20[${i}].t38[${j}]+0x10`);
        }
      }
    }
  }
  // add a base pointer to a field (0x4d25640: add [rcx],rax)
  addRel(addr, baseOff, ptr, what) {
    const old = this.rd8(addr, what);
    if (old === false) return false;
    if (ptr === false || ptr === 0n) {
      // table pointer was 0: the game adds 0, i.e. leaves the field untouched (no store difference)
      return 0n;
    }
    return this.relocFrom(addr, old, ptr, what, false);
  }
  // =====================================================================
  // 0x4730160 / 0x47302b0 : read-only tree walk (dereferences, never writes pointers)
  // =====================================================================
  walk160(entry, tag) {
    if (this.walkStack.has(entry)) {
      this.prob("cycle", entry, `${tag}: track tree cycle at 0x${this.off(entry).toString(16)} (would stack-overflow 0x4730160)`);
      return;
    }
    if (this.depth > 10) return;
    const key = entry.toString(16) + "|" + tag.split("[").length;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.walkStack.add(entry);
    this.depth++;
    try {
      this.stats.walks++;
      const n18 = this.r16(entry, `${tag} count`);
      const t18 = this.r64(entry + 0x18n, `${tag}+0x18`);
      if (n18 && t18 !== false && t18 !== 0n && this.span(t18, n18, 0x28, `${tag} sub-entries`))
        for (let i = 0; i < n18; i++) this.walk160(t18 + BigInt(i) * 0x28n, `${tag}.${i}`);
      const n20 = this.r16(entry + 2n, `${tag}+0x02 count`);
      const t20 = this.r64(entry + 0x20n, `${tag}+0x20`);
      if (n20 && t20 !== false && t20 !== 0n && this.span(t20, n20, 0x48, `${tag} entries`))
        for (let i = 0; i < n20; i++) {
          const e = t20 + BigInt(i) * 0x48n;
          const ty = this.r8(e + 0x2Dn, `${tag}[${i}]+0x2D type`);
          if (ty === 0x11 || ty === 0x13 || ty === 0x31) {
            const c = this.r16(e + 0x28n, `${tag}[${i}]+0x28 count`);
            const a = this.r64(e + 0x20n, `${tag}[${i}]+0x20 array`);
            if (c && a !== false && a !== 0n && this.span(a, c, 0x48, `${tag}[${i}] entries`))
              for (let j = 0; j < c; j++) {
                const x = a + BigInt(j) * 0x48n;
                this.r8(x + 0x2Dn, `${tag}[${i}][${j}]+0x2D`);   // runtime traversal reads the type
                this.r32(x + 4n, `${tag}[${i}][${j}]+0x04`);
              }
            if (ty !== 0x11) {
              const p = this.r64(e + 0x18n, `${tag}[${i}]+0x18`);
              if (p !== false && p !== 0n) this.r64(p + 0x18n, `${tag}[${i}]+0x18+0x18`);
            }
          }
        }
    } finally { this.depth--; this.walkStack.delete(entry); }
  }
}

let to58; // hoisted scratch (see simSub)
function fmt(off) { return "0x" + off.toString(16); }
function hex(o) { return "0x" + o.toString(16); }

function collect(targets) {
  const out = [];
  const walk = (p, depth) => {
    let st;
    try { st = fs.statSync(p); } catch { return; }
    if (st.isDirectory()) {
      if (depth > 16) return;
      for (const d of fs.readdirSync(p, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)))
        walk(path.join(p, d.name), depth + 1);
    } else if (/\.motlist(\.\d+)?$/i.test(p)) out.push(p);
  };
  for (const t of targets) walk(t, 0);
  return out;
}

function simulate(file, opts) {
  const bytes = fs.readFileSync(file);
  const sim = new Sim(bytes, file, opts);
  let fatal = null;
  try { sim.runMotlist(0n); } catch (e) { fatal = e; }
  const double = sim.problems.filter((p) => p.kind === KIND_DOUBLE);
  const other = sim.problems.filter((p) => p.kind !== KIND_DOUBLE);
  // de-duplicate identical messages, keep counts
  const uniq = (arr) => {
    const m = new Map();
    for (const p of arr) {
      const k = `${p.kind}|${p.off.toString(16)}|${p.msg}`;
      m.set(k, (m.get(k) || 0) + 1);
    }
    return [...m.entries()].map(([k, n]) => ({ k, n }));
  };
  return { file, sim, double, other, fatal, uniqDouble: uniq(double), uniqOther: uniq(other), census: sim.census };
}

if (process.argv[1] && /motsim\.mjs$/.test(process.argv[1].replace(/\\/g, "/"))) {
  const argv = process.argv.slice(2);
  const opts = { verbose: argv.includes("--verbose") };
  const max = argv.includes("--max") ? Number(argv[argv.indexOf("--max") + 1]) : 40;
  const targets = argv.filter((a, i) => !a.startsWith("--") && argv[i - 1] !== "--max");
  const files = collect(targets);
  let ok = 0, fail = 0;
  const failures = [];
  const results = [];
  for (const f of files) {
    const r = simulate(f, opts);
    results.push(r);
    const bad = r.uniqDouble.length + r.uniqOther.length;
    if (bad === 0 && !r.fatal) { ok++; console.log(`OK    ${f}`); }
    else {
      fail++;
      console.log(`FAIL  ${f}`);
      let n = 0;
      for (const p of r.uniqDouble) { if (n++ >= max) break; console.log(`        [${p.n}x] ${p.k}`); }
      for (const p of r.uniqOther) { if (n++ >= max) break; console.log(`        [${p.n}x] ${p.k}`); }
      if (n >= max) console.log(`        ... (${bad - max} more)`);
      if (r.fatal) console.log(`        simulator exception: ${r.fatal.message}`);
      failures.push({ file: f, reasons: [...r.uniqDouble, ...r.uniqOther].map((p) => p.k) });
    }
    if (opts.verbose) for (const l of r.sim.log) console.log(l);
  }
  if (argv.includes("--census")) {
    const all = results.flatMap((r) => r.census.map((c) => ({ ...c, file: r.file })));
    const big = all.filter((c) => c.c0 > 200);
    const selfref = all.filter((c) => c.c0 !== 0 && (c.i18 === 0n || c.i18 === false));
    console.log(`census: ${all.length} t18 entries, max c0=${all.reduce((m, c) => (c.c0 > m ? c.c0 : m), 0)}, c0>200: ${big.length}, c0!=0 && idx18==0 (self-reference): ${selfref.length}`);
    for (const c of big.slice(0, 12)) console.log(`  big c0=${c.c0} c2=${c.c2} idx18=${c.i18} @0x${c.off.toString(16)} ${c.tag} ${c.file}`);
  }
  console.log(`\n${files.length} files: ${ok} OK, ${fail} FAIL`);
}
export { simulate, Sim, collect };
