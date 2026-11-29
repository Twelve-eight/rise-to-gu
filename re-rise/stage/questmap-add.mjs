#!/usr/bin/env node
// questmap-add.mjs - add map folders to natives/stm/newscene/questmap/questmap.scn.20 (S-E, W6 new map).
//
//   node MHRS/tools/stage/questmap-add.mjs <in.scn.20> <out.scn.20> <srcStem>=<dstStem> [...]
//   e.g. m21_normal=m60_normal   (clone the m21_normal Folder, replace every "m21" by "m60" in its name and scene path)
//
// Why a dedicated tool: scn-insert.mjs refuses this file (no GameObjects/resources: T2=T3=T4=pool=RSZ), and the file is a
// flat list of identical-type via.Folder instances (name v0, scene path v5), so a byte-level append is exact.
// Layout (all [C], read from the 2336-byte base file 2026-10-30):
//   0x00 "SCN\0"; u32 @0x0C = folder count (14); u64 @0x18 = 0x40 folder-info table; u64 @0x20/0x28/0x30/0x38 = RSZ start;
//   folder-info table {u32 object-table index, i32 parent = -1} x count (8 B each);
//   RSZ block at a 16-byte-aligned file offset: "RSZ\0", u32 16, u32 objectCount, u32 instanceCount (= objectCount + 1),
//   u32 userdataCount 0, u32 0, u64 instanceOffset (= 48 + 4*objectCount), u64 dataOffset, u64 userdataOffset (= dataOffset);
//   object table u32 instance ids 1..N; instance table {typeHash, crc} x instanceCount (entry 0 null);
//   zero pad so that dataOffset lands on an ABSOLUTE 16-byte boundary; instance data back to back in index order.
// Equal-length rename only (m21 -> m60): the new instance is a byte copy of the source instance with its UTF-16 text
// replaced, so no field encoding is re-derived. The result is parsed back with rsz.mjs and compared field by field.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const RSZ = process.env.RSZ_MJS || "G:/omp works/MHRS/tools/rsz.mjs";
const DUMP = process.env.RSZ_DUMP || "G:/omp works/MHRS-private/rszmhrise.json";
const { parseRsz } = await import(pathToFileURL(RSZ).href);

const alignUp = (p, a) => Math.ceil(p / a) * a;

export function addFolders(buf, pairs, dump) {
  if (buf.toString("latin1", 0, 4) !== "SCN\0") throw new Error("not an SCN file");
  const folderCount = buf.readUInt32LE(0x0c);
  const infoOff = Number(buf.readBigUInt64LE(0x18));
  const rszAt = Number(buf.readBigUInt64LE(0x38));
  for (const o of [0x20, 0x28, 0x30]) if (Number(buf.readBigUInt64LE(o)) !== rszAt) throw new Error(`table @${o.toString(16)} is not at the RSZ start`);
  if (buf.readUInt32LE(4) !== 0 || buf.readUInt32LE(8) !== 0 || buf.readUInt32LE(0x10) !== 0 || buf.readUInt32LE(0x14) !== 0) {
    throw new Error("file has GameObjects/resources/prefabs/userdata: use scn-insert.mjs");
  }
  if (infoOff + 8 * folderCount > rszAt) throw new Error("folder-info table overlaps the RSZ block");
  const r = parseRsz(buf, dump);
  if (!r.cursorOk) throw new Error("RSZ does not parse cleanly");
  const objCount = buf.readUInt32LE(rszAt + 8), instCount = buf.readUInt32LE(rszAt + 12);
  if (objCount !== folderCount || instCount !== objCount + 1) throw new Error("object/instance counts do not match the folder list");
  const instOff = Number(buf.readBigUInt64LE(rszAt + 24)), dataOff = Number(buf.readBigUInt64LE(rszAt + 32));
  if (instOff !== 48 + 4 * objCount) throw new Error("instance table not right after the object table");
  const objIds = [];
  for (let i = 0; i < objCount; i++) objIds.push(buf.readUInt32LE(rszAt + 48 + 4 * i));
  const instInfo = [];
  for (let i = 0; i < instCount; i++) instInfo.push(buf.subarray(rszAt + instOff + 8 * i, rszAt + instOff + 8 * i + 8));
  // instance data spans (absolute offsets from rsz.mjs; the last one ends at EOF)
  const starts = r.instances.map((x) => x.offset);
  const spanOf = (id) => [starts[id], id + 1 < starts.length ? starts[id + 1] : buf.length];
  if (starts[1] !== rszAt + dataOff) throw new Error(`first instance at ${starts[1]}, expected ${rszAt + dataOff}`);
  const nameOf = (id) => r.instances[id].fields.v0;
  const idByName = new Map(objIds.map((id) => [nameOf(id), id]));

  const newInst = [];
  for (const [src, dst] of pairs) {
    const sid = idByName.get(src);
    if (sid === undefined) throw new Error(`source folder ${src} not found; have ${[...idByName.keys()].join(", ")}`);
    if (idByName.has(dst)) throw new Error(`folder ${dst} already exists`);
    const srcId = src.slice(0, 3), dstId = dst.slice(0, 3);
    if (src.length !== dst.length) throw new Error(`${src} -> ${dst}: unequal length`);
    const [s, e] = spanOf(sid);
    const a = Buffer.from(src.slice(0, 3), "utf16le"), b = Buffer.from(dst.slice(0, 3), "utf16le");
    const bytes = Buffer.from(buf.subarray(s, e));
    let n = 0;
    for (let p = 0; p + a.length <= bytes.length; p += 2) {
      if (bytes.compare(a, 0, a.length, p, p + a.length) === 0) { b.copy(bytes, p); n += 1; p += a.length - 2; }
    }
    if (n < 2) throw new Error(`${src}: expected the id in both the name and the scene path, replaced ${n}`);
    newInst.push({ src, dst, bytes, n });
    idByName.set(dst, instCount + newInst.length - 1);
  }

  const add = newInst.length;
  const newObj = objCount + add, newInstCount = instCount + add;
  const infoEnd = infoOff + 8 * newObj;
  const newRszAt = alignUp(infoEnd, 16);
  const newInstOff = 48 + 4 * newObj;
  const newDataOff = alignUp(newRszAt + newInstOff + 8 * newInstCount, 16) - newRszAt;
  const dataBytes = buf.subarray(rszAt + dataOff);
  const out = Buffer.alloc(newRszAt + newDataOff + dataBytes.length + newInst.reduce((t, x) => t + x.bytes.length, 0));
  buf.copy(out, 0, 0, infoOff + 8 * folderCount);                 // header + old folder-info rows
  for (let i = 0; i < add; i++) { out.writeUInt32LE(objCount + i, infoOff + 8 * (folderCount + i)); out.writeInt32LE(-1, infoOff + 8 * (folderCount + i) + 4); }
  out.writeUInt32LE(newObj, 0x0c);
  for (const o of [0x20, 0x28, 0x30, 0x38]) out.writeBigUInt64LE(BigInt(newRszAt), o);
  // RSZ header
  buf.copy(out, newRszAt, rszAt, rszAt + 48);
  out.writeUInt32LE(newObj, newRszAt + 8); out.writeUInt32LE(newInstCount, newRszAt + 12);
  out.writeBigUInt64LE(BigInt(newInstOff), newRszAt + 24); out.writeBigUInt64LE(BigInt(newDataOff), newRszAt + 32);
  out.writeBigUInt64LE(BigInt(newDataOff), newRszAt + 40);
  for (let i = 0; i < newObj; i++) out.writeUInt32LE(i < objCount ? objIds[i] : instCount + (i - objCount), newRszAt + 48 + 4 * i);
  for (let i = 0; i < newInstCount; i++) (i < instCount ? instInfo[i] : instInfo[1]).copy(out, newRszAt + newInstOff + 8 * i);
  dataBytes.copy(out, newRszAt + newDataOff);
  let p = newRszAt + newDataOff + dataBytes.length;
  for (const x of newInst) { x.bytes.copy(out, p); p += x.bytes.length; }
  return { out, added: newInst.map((x) => ({ from: x.src, to: x.dst, replaced: x.n, bytes: x.bytes.length })) };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inp, outp, ...specs] = process.argv.slice(2);
  if (!inp || !outp || !specs.length) { console.error("usage: questmap-add.mjs <in.scn.20> <out.scn.20> <srcStem>=<dstStem> [...]"); process.exit(2); }
  const dump = JSON.parse(fs.readFileSync(DUMP, "utf8"));
  const buf = fs.readFileSync(inp);
  const pairs = specs.map((s) => s.split("="));
  const { out, added } = addFolders(buf, pairs, dump);
  fs.writeFileSync(outp, out);
  // verify: parse back, folders = old + new, old rows unchanged, new rows = copy with replaced ids
  const a = parseRsz(buf, dump), b = parseRsz(out, dump);
  if (!b.cursorOk) throw new Error("output RSZ does not parse cleanly");
  const rows = (r) => r.instances.slice(1).map((x) => [x.fields.v0, x.fields.v5]);
  const ra = rows(a), rb = rows(b);
  if (rb.length !== ra.length + pairs.length) throw new Error("folder count mismatch");
  for (let i = 0; i < ra.length; i++) if (ra[i][0] !== rb[i][0] || ra[i][1] !== rb[i][1]) throw new Error(`old row ${i} changed`);
  for (let i = 0; i < pairs.length; i++) {
    const [s, d] = pairs[i];
    const src = ra.find((x) => x[0] === s), got = rb[ra.length + i];
    const want = [d, src[1].split(s.slice(0, 3)).join(d.slice(0, 3)).replace(/\/M21\//i, (m) => m)];
    if (got[0] !== d || got[1] !== src[1].split(s.slice(0, 3)).join(d.slice(0, 3))) throw new Error(`new row ${i}: ${got} != ${want}`);
  }
  console.log(JSON.stringify({ out: outp, bytes: out.length, added, folders: rb.map((x) => x[0]) }, null, 1));
}
