#!/usr/bin/env node
// cset.mjs - reader/writer primitives for MH Rise .cset.3 (ColliderSet "field zone") files.
// Used by atlas.mjs (read-only atlas) and zone-edit.mjs (editor). No CLI.
//
// Layout (derived in the report G:/tmp/SE/ZoneEcPopAtlas.md sec.2-3):
//   header 0x40 B
//     0x00 "CSET"          0x04 u32 [U]            0x08 u32 nodeCount
//     0x0c u32 [U]         0x10 u32 rszSize        0x20 u64 firstNode (=0x40)
//     0x28/0x30/0x38 u64 nodeRegionEnd (= RSZ start)
//   nodeCount * 0x80 B group nodes, then nodeCount leaves, then the RSZ block
//     group @+0x00 GUID, +0x10 u32 index, +0x14 u32 blockCount,
//           +0x40 GUID (one constant type GUID), +0x70 u64 leafOffset
//     leaf  @+0x00 GUID, then blockCount blocks of 104 B:
//           +0 u32 type, +4 u32 0, +8 20*f32 payload, +88 16 B key (last block may
//           omit the key: leaf = 16 + 8 + (n-1)*104 + 80 + 0..16 B)
//   payload by type: 5 = box (4x4 f32 row-major, translation = row 3, + Vec3 extent)
//                    1 = sphere (center xyz, radius)
//                    3 = capsule (p0 xyz, p1 xyz, radius)
//                    9 = [U] polygon-ish, left untouched by the editor

import fs from "node:fs";

export function readCset(source) {
  const b = Buffer.isBuffer(source) ? source : fs.readFileSync(source);
  const file = Buffer.isBuffer(source) ? "<buffer>" : source;
  const rszAt = b.indexOf(Buffer.from("52535a00", "hex"));
  if (b.subarray(0, 4).toString("latin1") !== "CSET") throw new Error(`${file}: not a CSET file`);
  if (rszAt < 0) throw new Error(`${file}: no RSZ block`);
  const head = {
    u04: b.readUInt32LE(4),
    nodeCount: b.readUInt32LE(8),
    u0c: b.readUInt32LE(0x0c),
    rszSize: b.readUInt32LE(0x10),
    firstNode: Number(b.readBigUInt64LE(0x20)),
    nodeRegionEnd: Number(b.readBigUInt64LE(0x38)),
    rszAt,
    bytes: b.length,
  };
  if (head.firstNode !== 0x40) throw new Error(`${file}: firstNode ${head.firstNode} != 0x40`);
  if (head.nodeRegionEnd !== rszAt) throw new Error(`${file}: nodeRegionEnd ${head.nodeRegionEnd} != rszAt ${rszAt}`);
  if (head.rszSize !== b.length - rszAt) throw new Error(`${file}: rszSize ${head.rszSize} != ${b.length - rszAt}`);
  if (0x40 + head.nodeCount * 0x80 > rszAt) throw new Error(`${file}: nodeCount overflows the node region`);
  const groups = [];
  for (let i = 0; i < head.nodeCount; i += 1) {
    const off = 0x40 + i * 0x80;
    const leaf = Number(b.readBigUInt64LE(off + 0x70));
    const g = {
      i, off, leaf,
      guid: b.subarray(off, off + 16).toString("hex"),
      index: b.readUInt32LE(off + 0x10),
      blockCount: b.readUInt32LE(off + 0x14),
      u28: b.readUInt32LE(off + 0x28),
      u2c: b.readUInt32LE(off + 0x2c),
      typeGuid: b.subarray(off + 0x40, off + 0x50).toString("hex"),
      leafGuid: b.subarray(leaf, leaf + 16).toString("hex"),
      blocks: [],
    };
    g.leafSize = (i + 1 < head.nodeCount ? Number(b.readBigUInt64LE(0x40 + (i + 1) * 0x80 + 0x70)) : rszAt) - leaf;
    const expect = 16 + 8 + Math.max(0, g.blockCount - 1) * 104 + 80;
    if (g.blockCount > 0 && (expect > g.leafSize || g.leafSize - expect > 16)) {
      throw new Error(`${file}: group ${i} leafSize ${g.leafSize} does not match blockCount ${g.blockCount}`);
    }
    for (let k = 0; k < g.blockCount; k += 1) {
      const p = leaf + 16 + k * 104;
      const type = b.readUInt32LE(p);
      const pay = [];
      for (let o = 0; o < 20; o += 1) pay.push(b.readFloatLE(p + 8 + o * 4));
      const hasKey = p + 104 <= g.leaf + g.leafSize;
      g.blocks.push({
        k, at: p, type,
        payloadOffset: p + 8,
        payload: pay,
        keyOffset: hasKey ? p + 88 : null,
        key: hasKey ? b.subarray(p + 88, p + 104).toString("hex") : "",
      });
    }
    groups.push(g);
  }
  const end = groups.length ? groups[groups.length - 1].leaf + groups[groups.length - 1].leafSize : 0x40;
  if (end !== rszAt) throw new Error(`${file}: leaves end at ${end} != rszAt ${rszAt}`);
  return { buf: b, head, groups };
}

// Byte offsets that carry geometry for one block, as {offset, axis}. Axis = which delta
// component applies (0/1/2 = x/y/z).
//   box     -> matrix row 3 xyz (12 B)
//   sphere  -> centre xyz (12 B)
//   capsule -> segment endpoints xyz (24 B)
//   other   -> [] (not movable by this tool)
export function blockGeometryOffsets(blk) {
  const o = blk.payloadOffset;
  const xyz = (base) => [0, 1, 2].map((a) => ({ offset: base + a * 4, axis: a }));
  if (blk.type === 5) return xyz(o + 48);
  if (blk.type === 1) return xyz(o);
  if (blk.type === 3) return [...xyz(o), ...xyz(o + 16)];
  return [];
}

export function blockTranslate(blk) {
  if (blk.type === 5) return blk.payload.slice(12, 15);
  if (blk.type === 1) return blk.payload.slice(0, 3);
  if (blk.type === 3) return blk.payload.slice(0, 3);
  return null;
}
