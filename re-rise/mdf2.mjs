#!/usr/bin/env node
// RE Engine material file (.mdf2.23) for Monster Hunter Rise: Sunbreak (PC): list, check, patch.
//
// SPDX-License-Identifier: MIT
// Own code. Layout facts: .tmp/reports-rds/lagi-mdf2.md section 1 (7 files decoded). No game data.
//
//   node tools/mdf2.mjs list  <in.mdf2.23>                      materials, texture slots, params
//   node tools/mdf2.mjs check <in.mdf2.23>                      parse + rebuild, compare bytes
//   node tools/mdf2.mjs patch <in> <out> [--set Mat:Slot=path]... [--lagi Mat --albd p --nrrt p]...
//
// File = header 16 B | material records 80 B each | texture entries 32 B | param entries 24 B
//        | pad | UTF-16LE string pool | pad | value blocks (material order, last one ends at EOF).
// Record: +0 u64 name ptr, +8 u32 name hash, +0xC u32 value-block size, +0x10 u32 param count,
//   +0x14 u32 texture count, +0x18..0x23 zero, +0x24 u32 flags, +0x28 u64 param table,
//   +0x30 u64 texture table, +0x38 u64 pool start, +0x40 u64 value block, +0x48 u64 mmtr ptr.
// Texture entry: u64 slot ptr, u64 slot hash, u64 path ptr, u64 0. Param: u64 name ptr,
//   u64 hash, u32 value offset, u32 component count.
// Pool order: per material (name, mmtr); then per material per texture (slot, path); then per
// material per param (name). Each distinct string is stored once at its first occurrence.
// Unknown bytes (record +0x18..0x23, texture +0x18, header +8, pads) are carried through as read.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const MAGIC = 0x0046444d, HDR = 16, REC = 80, TEX = 32, PAR = 24;

// murmur3_32, used for the name hash (UTF-16LE) and slot/param hash (ASCII<<32 | UTF-16LE).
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
export const nameHash = (s) => murmur3(Buffer.from(s, "utf16le"));
export const slotHash = (s) => (BigInt(murmur3(Buffer.from(s, "latin1"))) << 32n) | BigInt(nameHash(s));

function readStr(buf, off) {
  let end = off;
  while (end + 1 < buf.length && (buf[end] | buf[end + 1]) !== 0) end += 2;
  if (end + 1 >= buf.length) throw new Error(`unterminated string at 0x${off.toString(16)}`);
  return buf.toString("utf16le", off, end);
}
const num = (v) => { if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("pointer too large"); return Number(v); };

export function parseMdf2(buf) {
  if (buf.length < HDR || buf.readUInt32LE(0) !== MAGIC) throw new Error("not an MDF file");
  const version = buf.readUInt16LE(4), count = buf.readUInt16LE(6);
  const header8 = Buffer.from(buf.subarray(8, 16));
  const materials = [];
  let poolStart = -1;
  for (let i = 0; i < count; i += 1) {
    const r = HDR + i * REC;
    if (r + REC > buf.length) throw new Error(`material record ${i} runs past EOF`);
    const p = (o) => num(buf.readBigUInt64LE(r + o));
    const m = {
      name: readStr(buf, p(0)), nameHash: buf.readUInt32LE(r + 8), valueSize: buf.readUInt32LE(r + 12),
      reserved: Buffer.from(buf.subarray(r + 0x18, r + 0x24)), flags: buf.readUInt32LE(r + 0x24),
      mmtr: readStr(buf, p(0x48)), textures: [], params: [],
      _paramAt: p(0x28), _texAt: p(0x30), _valueAt: p(0x40),
    };
    const pool = p(0x38);
    if (poolStart < 0) poolStart = pool; else if (pool !== poolStart) throw new Error(`material ${i}: pool start differs`);
    const nPar = buf.readUInt32LE(r + 0x10), nTex = buf.readUInt32LE(r + 0x14);
    for (let t = 0; t < nTex; t += 1) {
      const e = m._texAt + t * TEX;
      m.textures.push({
        slot: readStr(buf, num(buf.readBigUInt64LE(e))), hash: buf.readBigUInt64LE(e + 8),
        path: readStr(buf, num(buf.readBigUInt64LE(e + 16))), tail: buf.readBigUInt64LE(e + 24),
      });
    }
    for (let q = 0; q < nPar; q += 1) {
      const e = m._paramAt + q * PAR;
      m.params.push({
        name: readStr(buf, num(buf.readBigUInt64LE(e))), hash: buf.readBigUInt64LE(e + 8),
        offset: buf.readUInt32LE(e + 16), components: buf.readUInt32LE(e + 20),
      });
    }
    materials.push(m);
  }
  // Tables must be contiguous in record order (lagi-mdf2.md 1.2 invariants).
  let at = HDR + count * REC;
  for (const m of materials) { if (m._texAt !== at) throw new Error(`${m.name}: texture table not contiguous`); at += m.textures.length * TEX; }
  for (const m of materials) { if (m._paramAt !== at) throw new Error(`${m.name}: param table not contiguous`); at += m.params.length * PAR; }
  const padParams = Buffer.from(buf.subarray(at, poolStart));
  if (poolStart < at) throw new Error("string pool overlaps tables");
  const firstValue = count ? materials[0]._valueAt : buf.length;
  materials.forEach((m, i) => {
    const next = i + 1 < count ? materials[i + 1]._valueAt : buf.length;
    if (i > 0 && m._valueAt !== materials[i - 1]._valueAt + materials[i - 1].valueSize) throw new Error(`${m.name}: value blocks not contiguous`);
    m.values = Buffer.from(buf.subarray(m._valueAt, Math.min(next, m._valueAt + m.valueSize)));
  });
  // String -> pool-relative offset exactly as the source points at it (used to reuse the pool).
  const srcOffsets = new Map();
  const note = (o) => { const s = readStr(buf, o); if (!srcOffsets.has(s)) srcOffsets.set(s, o - poolStart); };
  for (let i = 0; i < count; i += 1) { const r = HDR + i * REC; note(num(buf.readBigUInt64LE(r))); note(num(buf.readBigUInt64LE(r + 0x48))); }
  for (let e = HDR + count * REC; e < materials.reduce((a, m) => a + m.textures.length * TEX, HDR + count * REC); e += TEX) {
    note(num(buf.readBigUInt64LE(e))); note(num(buf.readBigUInt64LE(e + 16)));
  }
  for (const m of materials) for (let q = 0; q < m.params.length; q += 1) note(num(buf.readBigUInt64LE(m._paramAt + q * PAR)));
  const pool = buf.subarray(poolStart, firstValue);
  return { version, header8, padParams, poolStart, pool: Buffer.from(pool), srcOffsets, materials };
}

// Canonical pool order; returns { bytes, offsets: Map<string, relative offset> }.
function buildPool(materials) {
  const offsets = new Map(), parts = [];
  let size = 0;
  const add = (s) => {
    if (offsets.has(s)) return;
    offsets.set(s, size);
    const b = Buffer.from(s + "\0", "utf16le");
    parts.push(b); size += b.length;
  };
  for (const m of materials) { add(m.name); add(m.mmtr); }
  for (const m of materials) for (const t of m.textures) { add(t.slot); add(t.path); }
  for (const m of materials) for (const p of m.params) add(p.name);
  return { bytes: Buffer.concat(parts), offsets };
}

export function writeMdf2(doc) {
  const { materials } = doc;
  // If every referenced string is already in the source pool, write that pool unchanged (keeps the
  // shipped string order and any pad, so an untouched file round-trips byte for byte). Otherwise
  // rebuild the pool in canonical order; strings that are no longer referenced are dropped.
  const used = new Set();
  for (const m of materials) { used.add(m.name); used.add(m.mmtr); for (const t of m.textures) { used.add(t.slot); used.add(t.path); } for (const p of m.params) used.add(p.name); }
  const reuse = doc.pool && doc.srcOffsets && [...used].every((s) => doc.srcOffsets.has(s)) && used.size === doc.srcOffsets.size;
  const pool = reuse ? { bytes: doc.pool, offsets: doc.srcOffsets } : buildPool(materials);
  const srcPoolPad = Buffer.alloc(0);
  const tablesEnd = HDR + materials.length * REC + materials.reduce((s, m) => s + m.textures.length * TEX + m.params.length * PAR, 0);
  const poolStart = tablesEnd + doc.padParams.length;
  let valueAt = poolStart + pool.bytes.length + srcPoolPad.length;
  const total = valueAt + materials.reduce((s, m) => s + m.values.length, 0);
  const out = Buffer.alloc(total);
  out.writeUInt32LE(MAGIC, 0); out.writeUInt16LE(doc.version, 4); out.writeUInt16LE(materials.length, 6);
  doc.header8.copy(out, 8);
  const ptr = (s) => BigInt(poolStart + pool.offsets.get(s));
  let texAt = HDR + materials.length * REC;
  let parAt = texAt + materials.reduce((s, m) => s + m.textures.length * TEX, 0);
  materials.forEach((m, i) => {
    const r = HDR + i * REC;
    out.writeBigUInt64LE(ptr(m.name), r); out.writeUInt32LE(m.nameHash, r + 8); out.writeUInt32LE(m.valueSize, r + 12);
    out.writeUInt32LE(m.params.length, r + 0x10); out.writeUInt32LE(m.textures.length, r + 0x14);
    m.reserved.copy(out, r + 0x18); out.writeUInt32LE(m.flags, r + 0x24);
    out.writeBigUInt64LE(BigInt(parAt), r + 0x28); out.writeBigUInt64LE(BigInt(texAt), r + 0x30);
    out.writeBigUInt64LE(BigInt(poolStart), r + 0x38); out.writeBigUInt64LE(BigInt(valueAt), r + 0x40);
    out.writeBigUInt64LE(ptr(m.mmtr), r + 0x48);
    for (const t of m.textures) {
      out.writeBigUInt64LE(ptr(t.slot), texAt); out.writeBigUInt64LE(t.hash, texAt + 8);
      out.writeBigUInt64LE(ptr(t.path), texAt + 16); out.writeBigUInt64LE(t.tail, texAt + 24);
      texAt += TEX;
    }
    for (const p of m.params) {
      out.writeBigUInt64LE(ptr(p.name), parAt); out.writeBigUInt64LE(p.hash, parAt + 8);
      out.writeUInt32LE(p.offset, parAt + 16); out.writeUInt32LE(p.components, parAt + 20);
      parAt += PAR;
    }
    m.values.copy(out, valueAt);
    valueAt += m.values.length;
  });
  doc.padParams.copy(out, tablesEnd);
  pool.bytes.copy(out, poolStart);
  srcPoolPad.copy(out, poolStart + pool.bytes.length);
  return out;
}

export function setTexture(doc, material, slot, path) {
  const m = doc.materials.find((x) => x.name === material);
  if (!m) throw new Error(`no material ${material} (have ${doc.materials.map((x) => x.name).join(", ")})`);
  const t = m.textures.find((x) => x.slot === slot);
  if (!t) throw new Error(`${material}: no slot ${slot} (have ${m.textures.map((x) => x.slot).join(", ")})`);
  const before = t.path;
  t.path = path;
  return before;
}

// Lagiacrus rule (lagi-mdf2.md section 7, items 4-6). Slots outside the rule are left as they are.
export const NULL_MSK1 = "MasterMaterial/Textures/NullMSK1.tex";
export const MYSTERY = "MasterMaterial/Textures/mysteryMask1_MSK4.tex";
export function lagiRule(doc, material, albd, nrrt) {
  const m = doc.materials.find((x) => x.name === material);
  if (!m) throw new Error(`no material ${material}`);
  const changes = [];
  for (const t of m.textures) {
    let to;
    if (t.slot === "BaseDielectricMap") to = albd;
    else if (t.slot === "NRMR_NRRTMap") to = nrrt;
    else if (t.slot === "AlphaMap" || t.slot.startsWith("Damage_")) to = NULL_MSK1;
    else if (t.slot === "mysteryMaskMap") to = MYSTERY;
    changes.push({ material, slot: t.slot, from: t.path, to: to ?? t.path, rule: to ? "lagi" : "kept" });
    if (to) t.path = to;
  }
  return changes;
}

function hex(v, w) { return "0x" + v.toString(16).toUpperCase().padStart(w, "0"); }

export function listText(doc) {
  const lines = [];
  for (const m of doc.materials) {
    const hOk = nameHash(m.name) === m.nameHash ? "ok" : "MISMATCH";
    lines.push(`material ${m.name} hash ${hex(m.nameHash, 8)} (${hOk}) flags ${hex(m.flags, 8)} values ${m.values.length}/${m.valueSize} B`);
    lines.push(`  mmtr ${m.mmtr}`);
    for (const t of m.textures) lines.push(`  tex ${t.slot} ${hex(t.hash, 16)}${slotHash(t.slot) === t.hash ? "" : " HASH-MISMATCH"} -> ${t.path}`);
    lines.push(`  params ${m.params.length}: ${m.params.map((p) => `${p.name}@${p.offset}x${p.components}`).join(" ")}`);
  }
  return lines.join("\n");
}

function firstDiff(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, ...args] = process.argv.slice(2);
  const usage = "usage: mdf2.mjs list|check <in> | patch <in> <out> [--set Mat:Slot=path]... [--lagi Mat --albd path --nrrt path]...";
  try {
    if (cmd === "list" && args[0]) {
      console.log(listText(parseMdf2(fs.readFileSync(args[0]))));
    } else if (cmd === "check" && args[0]) {
      const src = fs.readFileSync(args[0]), out = writeMdf2(parseMdf2(src));
      const d = firstDiff(src, out);
      console.log(d < 0 ? `round-trip identical (${src.length} B)` : `round-trip DIFFERS at 0x${d.toString(16)} (src ${src.length} B, out ${out.length} B)`);
      if (d >= 0) process.exit(1);
    } else if (cmd === "patch" && args[0] && args[1]) {
      const doc = parseMdf2(fs.readFileSync(args[0]));
      const changes = [], lagi = [];
      let albd, nrrt;
      for (let i = 2; i < args.length; i += 1) {
        const a = args[i], v = args[++i];
        if (v === undefined) throw new Error(`${a} needs a value`);
        if (a === "--set") {
          const m = /^([^:]+):([^=]+)=(.*)$/.exec(v);
          if (!m) throw new Error(`bad --set ${v}`);
          changes.push({ material: m[1], slot: m[2], from: setTexture(doc, m[1], m[2], m[3]), to: m[3], rule: "set" });
        } else if (a === "--lagi") lagi.push(v);
        else if (a === "--albd") albd = v;
        else if (a === "--nrrt") nrrt = v;
        else throw new Error(`unknown option ${a}`);
      }
      if (lagi.length && (!albd || !nrrt)) throw new Error("--lagi needs --albd and --nrrt");
      for (const mat of lagi) changes.push(...lagiRule(doc, mat, albd, nrrt));
      const out = writeMdf2(doc);
      const back = parseMdf2(out);
      if (!writeMdf2(back).equals(out)) throw new Error("patched file does not re-parse to the same bytes");
      fs.writeFileSync(args[1], out);
      for (const c of changes) console.log(`${c.rule}\t${c.material}\t${c.slot}\t${c.from}\t->\t${c.to}`);
      console.log(`wrote ${args[1]} (${out.length} B, re-parse ok)`);
    } else { console.error(usage); process.exit(2); }
  } catch (e) { console.error(e.message); process.exit(1); }
}
