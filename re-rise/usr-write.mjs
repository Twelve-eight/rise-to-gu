// Editable model + writer for RE Engine .user.2 (USR) files of Monster Hunter Rise.
//
// Own code. Layout facts (main session 2026-10-30, probes G:/tmp/UsrW/probe.mjs on em001 act_tbl files,
// verified by byte-identical round trip over the corpus in G:/tmp/UsrW/):
//   USR head 48 B   "USR\0", u32 resourceCount @4, u32 userdataCount @8, u32 infoCount @12 (0),
//                   u64 resourceTable @16, u64 userdataTable @24, u64 rszOffset @32, u64 0 @40.
//   resource table  u64 string offset per entry.
//   userdata table  {u32 typeHash, u32 crc, u64 string offset} per entry (the same paths as the RSZ userdata
//                   table below: every userdata path is stored twice).
//   strings         UTF-16LE, NUL-terminated, resources first, then userdata.
//   RSZ block       at rszOffset: "RSZ\0", u32 version, u32 objectCount, u32 instanceCount, u32 userdataCount,
//                   u32 0, u64 instanceOffset, u64 dataOffset, u64 userdataOffset (all relative to the block);
//                   object table u32[objectCount] (root instance ids) at +48, instance table {u32 typeHash,
//                   u32 crc}[instanceCount] (entry 0 = null), userdata table {u32 instanceId, u32 typeHash,
//                   u64 string offset (block-relative)}[userdataCount] at the next ABSOLUTE 16-byte boundary,
//                   its strings, then instance data at the next absolute 16-byte boundary. Instances are stored
//                   back to back in index order (each field aligns itself); referenced (nested) instances come
//                   before the instance that references them.
//
// API: readUsr(buf, dump) -> model; cloneTree(model, node) -> new nodes (children first, clone last);
// insertBefore(model, anchor, nodes); setField(node, name, value); setArray(node, name, elements);
// writeUsr(model) -> Buffer. Object/UserData values given to setField/setArray are nodes (or null for 0).
//
// TRAP: mutating `node.fields[name]` directly is INERT. writeUsr serialises through the node's
// override map, so a direct assignment is silently discarded and the written file keeps the old
// value. Verified 2026-11-08: setting `_TransitionRate = 0` on a fields object and writing back
// produced a file that still read [30,40,30]. Always use setField/setArray; if a check says the
// edit "did not take", this is the first thing to rule out.

import { parseRsz, classLayout, rewriteInstance } from "./rsz.mjs";

const alignAbs = (pos, a) => Math.ceil(pos / a) * a;

function readStr(buf, off) {
  let s = "";
  for (let o = off; o + 1 < buf.length; o += 2) {
    const c = buf.readUInt16LE(o);
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}

export function readUsr(buf, dump) {
  if (buf.toString("latin1", 0, 4) !== "USR\0") throw new Error("not a USR file");
  const resCount = buf.readUInt32LE(4);
  const udCount = buf.readUInt32LE(8);
  const infoCount = buf.readUInt32LE(12);
  if (infoCount !== 0) throw new Error(`USR infoCount ${infoCount} unsupported`);
  const resTbl = Number(buf.readBigUInt64LE(16));
  const udTbl = Number(buf.readBigUInt64LE(24));
  const rszOff = Number(buf.readBigUInt64LE(32));
  if (buf.readBigUInt64LE(40) !== 0n) throw new Error("USR head word @40 is not 0");
  const outerRes = [];
  for (let i = 0; i < resCount; i++) outerRes.push(readStr(buf, Number(buf.readBigUInt64LE(resTbl + 8 * i))));
  const outerUd = [];
  for (let i = 0; i < udCount; i++) {
    const o = udTbl + 16 * i;
    outerUd.push({ typeHash: buf.readUInt32LE(o), crc: buf.readUInt32LE(o + 4), path: readStr(buf, Number(buf.readBigUInt64LE(o + 8))) });
  }
  const r = parseRsz(buf, dump);
  const h = r.header;
  if (h.blockOffset !== rszOff) throw new Error(`RSZ block at ${h.blockOffset}, USR head says ${rszOff}`);
  if (!r.cursorOk && !h.cursorOk) throw new Error("RSZ data does not parse cleanly");
  if (h.tail && h.tail.bytes) throw new Error(`${h.tail.bytes} trailing bytes after the RSZ data`);
  const nodes = r.instances.map((inst, i) => ({
    oldIndex: i,
    typeHash: inst.typeHash >>> 0,
    crc: parseInt(inst.crc, 16) >>> 0,
    className: inst.className,
    inline: !!inst.inlineData,
    offset: inst.offset,
    fields: inst.fields,
    cls: inst.inlineData ? classLayout(dump, inst.typeHash, parseInt(inst.crc, 16)) : null,
    src: buf,
    overrides: new Map(),
    refMap: null,
    userdata: null,
  }));
  for (const u of r.userdata) nodes[u.instanceId].userdata = { typeHash: u.typeId >>> 0, path: u.path };
  return {
    buf,
    dump,
    version: h.version,
    outerRes,
    outerUd,
    nodes,
    byOld: nodes.slice(),
    roots: h.objectRoots.map((i) => nodes[i]),
  };
}

const REF_TYPES = new Set(["Object", "UserData"]);

/** Deep copy of `node` and every inline, non-root, non-userdata instance it references (children first). */
export function cloneTree(model, node) {
  const rootSet = new Set(model.roots);
  const out = [];
  const copy = (n, depth) => {
    if (depth > 32) throw new Error("instance nesting deeper than 32");
    if (!n.inline) throw new Error(`cannot clone non-inline instance ${n.oldIndex}`);
    const refMap = new Map(n.refMap ?? []);
    for (const f of n.cls.fields) {
      if (!REF_TYPES.has(f.type)) continue;
      const vals = [].concat(n.fields[f.name] ?? []);
      for (const v of vals) {
        if (typeof v !== "number" || v === 0 || refMap.has(v)) continue;
        const t = (n.refMap && n.refMap.get(v)) || model.byOld[v];
        if (!t || !t.inline || t.userdata || rootSet.has(t)) continue;
        refMap.set(v, copy(t, depth + 1));
      }
    }
    const c = { ...n, overrides: new Map(n.overrides), refMap, clonedFrom: n };
    out.push(c);
    return c;
  };
  copy(node, 0);
  return out;
}

export function insertBefore(model, anchor, newNodes) {
  const at = model.nodes.indexOf(anchor);
  if (at < 1) throw new Error("anchor not in the model (or the null instance)");
  model.nodes.splice(at, 0, ...newNodes);
}

const fieldOf = (node, name) => {
  const f = node.cls?.fields.find((x) => x.name === name);
  if (!f) throw new Error(`${node.className} has no field ${name}`);
  return f;
};
export function setField(node, name, value) {
  const f = fieldOf(node, name);
  if (f.array) throw new Error(`${name} is an array; use setArray`);
  node.overrides.set(name, { value });
}
export function setArray(node, name, elements) {
  const f = fieldOf(node, name);
  if (!f.array) throw new Error(`${name} is not an array`);
  node.overrides.set(name, { elements });
}
/** Current value of a field as the model would write it: refs are returned as nodes. */
export function getField(model, node, name) {
  const f = fieldOf(node, name);
  const ov = node.overrides.get(name);
  const resolve = (v) => (typeof v === "number" ? (v === 0 ? null : (node.refMap && node.refMap.get(v)) || model.byOld[v]) : v);
  if (ov) return f.array ? ov.elements : ov.value;
  const v = node.fields[name];
  if (!REF_TYPES.has(f.type)) return v;
  return Array.isArray(v) ? v.map(resolve) : resolve(v);
}

function utf16z(s) {
  const b = Buffer.alloc(2 * s.length + 2);
  for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), 2 * i);
  return b;
}

export function writeUsr(model) {
  const nodes = model.nodes;
  if (nodes[0].oldIndex !== 0 || nodes[0].inline) throw new Error("instance 0 must stay the null instance");
  const index = new Map(nodes.map((n, i) => [n, i]));
  const idx = (n) => {
    if (n === null || n === 0) return 0;
    const i = index.get(n);
    if (i === undefined) throw new Error(`reference to an instance that is not in the model (${n?.className})`);
    return i;
  };
  // referenced-before-referencer check
  for (let i = 1; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n.inline) continue;
    for (const f of n.cls.fields) {
      if (!REF_TYPES.has(f.type)) continue;
      const ov = n.overrides.get(f.name);
      const vals = ov ? [].concat(f.array ? ov.elements : [ov.value]) : [].concat(n.fields[f.name] ?? []);
      for (const v of vals) {
        const t = typeof v === "number" ? (v === 0 ? null : (n.refMap && n.refMap.get(v)) || model.byOld[v]) : v;
        if (t && idx(t) >= i) throw new Error(`${n.className} #${i} references #${idx(t)} which does not precede it`);
      }
    }
  }
  const udNodes = nodes.filter((n) => n.userdata);
  // outer head + tables + strings
  const resStr = model.outerRes.map(utf16z);
  // TRAP: the userdata path list is written TWICE from two independent sources --
  //   the USR container table from `model.outerUd` (udStr below), and
  //   the RSZ table from `nodes.filter(n => n.userdata)` (rszUdStr further down).
  // Nothing here asserts that they agree, so a writer that only touches one side leaves the
  // other stale; vanilla keeps them identical (991/991 files, 0 single-sided paths) while our
  // trees carry 1047 RSZ-only and 333 container-only paths over 179 pools. The engine's load
  // walk reads the RSZ table only, so a container-only path is inert.
  // Verify any writer with: node MHRS/tools/port/check-userdata-halves.mjs <tree>
  // (countsEqual AND ordinalsEqual must both be 100%; run the vanilla tree first as a control).
  const udStr = model.outerUd.map((u) => utf16z(u.path));
  const resTbl = 48;
  // the userdata table starts on a 16-byte boundary (seen when resourceCount is odd)
  const udTbl = alignAbs(resTbl + 8 * resStr.length, 16);
  let p = udTbl + 16 * udStr.length;
  const resOff = resStr.map((b) => { const o = p; p += b.length; return o; });
  const udOff = udStr.map((b) => { const o = p; p += b.length; return o; });
  const rszStart = p;
  // RSZ header geometry
  const objectCount = model.roots.length;
  const instanceCount = nodes.length;
  const instRel = 48 + 4 * objectCount;
  const udRel = alignAbs(rszStart + instRel + 8 * instanceCount, 16) - rszStart;
  const rszUdStr = udNodes.map((n) => utf16z(n.userdata.path));
  let q = udRel + 16 * udNodes.length;
  const rszUdOff = rszUdStr.map((b) => { const o = q; q += b.length; return o; });
  const dataRel = alignAbs(rszStart + q, 16) - rszStart;
  // capacity: original size + every inline node's source span with slack
  let cap = rszStart + dataRel + 64;
  for (const n of nodes) if (n.inline) cap += (n.cls.fields.length + 1) * 16 + 256;
  cap += model.buf.length;
  const out = Buffer.alloc(cap);
  out.write("USR\0", 0, "latin1");
  out.writeUInt32LE(resStr.length, 4);
  out.writeUInt32LE(udStr.length, 8);
  out.writeUInt32LE(0, 12);
  out.writeBigUInt64LE(BigInt(resTbl), 16);
  out.writeBigUInt64LE(BigInt(udTbl), 24);
  out.writeBigUInt64LE(BigInt(rszStart), 32);
  resStr.forEach((b, i) => { out.writeBigUInt64LE(BigInt(resOff[i]), resTbl + 8 * i); b.copy(out, resOff[i]); });
  model.outerUd.forEach((u, i) => {
    const o = udTbl + 16 * i;
    out.writeUInt32LE(u.typeHash >>> 0, o);
    out.writeUInt32LE(u.crc >>> 0, o + 4);
    out.writeBigUInt64LE(BigInt(udOff[i]), o + 8);
    udStr[i].copy(out, udOff[i]);
  });
  const R = rszStart;
  out.write("RSZ\0", R, "latin1");
  out.writeUInt32LE(model.version, R + 4);
  out.writeUInt32LE(objectCount, R + 8);
  out.writeUInt32LE(instanceCount, R + 12);
  out.writeUInt32LE(udNodes.length, R + 16);
  out.writeUInt32LE(0, R + 20);
  out.writeBigUInt64LE(BigInt(instRel), R + 24);
  out.writeBigUInt64LE(BigInt(dataRel), R + 32);
  out.writeBigUInt64LE(BigInt(udRel), R + 40);
  model.roots.forEach((n, i) => out.writeUInt32LE(idx(n), R + 48 + 4 * i));
  nodes.forEach((n, i) => {
    out.writeUInt32LE(n.typeHash >>> 0, R + instRel + 8 * i);
    out.writeUInt32LE(n.crc >>> 0, R + instRel + 8 * i + 4);
  });
  udNodes.forEach((n, i) => {
    const o = R + udRel + 16 * i;
    out.writeUInt32LE(idx(n), o);
    out.writeUInt32LE(n.userdata.typeHash >>> 0, o + 4);
    out.writeBigUInt64LE(BigInt(rszUdOff[i]), o + 8);
    rszUdStr[i].copy(out, R + rszUdOff[i]);
  });
  let d = R + dataRel;
  for (const n of nodes) {
    if (!n.inline) continue;
    const remap = (v) => {
      if (v === 0) return 0;
      const t = (n.refMap && n.refMap.get(v)) || model.byOld[v];
      if (!t) throw new Error(`${n.className}: dangling reference ${v}`);
      return idx(t);
    };
    const override = (f) => {
      const ov = n.overrides.get(f.name);
      if (!ov) return undefined;
      if (!REF_TYPES.has(f.type)) return ov;
      return f.array ? { elements: ov.elements.map(idx) } : { value: idx(ov.value) };
    };
    d = rewriteInstance(n.src, n.offset, n.cls, out, d, { remap, override }).dstEnd;
  }
  return out.subarray(0, d);
}
