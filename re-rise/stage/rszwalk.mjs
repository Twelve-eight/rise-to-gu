#!/usr/bin/env node
// rszwalk.mjs - field-offset walker over the RSZ block that rsz.mjs already validated.
//
// rsz.mjs parseRsz decodes every value but exposes byte offsets only for numeric scalars
// (options.scalarLocs). Editing a Vec3/Data field (a via.Transform position) needs the
// offset of any field, so this module re-walks the same instance stream with the same
// alignment rules (reflection-rsz.md sec. 2.5, restated in scn-insert.mjs:254-303) and
// keeps (field -> absolute byte offset) for every instance. Its final cursor MUST equal
// parseRsz's cursor; that equality - not the walker itself - is the acceptance test, and
// it is checked on every call.
//
// Widths: String/Resource = 4 B code-unit count + 2*count bytes (inline, no offset);
// Object/UserData/RuntimeType = 4; Guid/GameObjectRef/Uri = 16; Bool/S8 = 1; U8 = 1;
// S16/U16 = 2; S32/U32/F32 = 4; S64/U64/F64 = 8; Data and the math types = dump `size`.
// Alignment: absolute file position, aligned before every field (and before every array
// element); arrays carry a u32 count after a 4 B alignment.

import fs from "node:fs";
import { pathToFileURL } from "node:url";

const RSZ = "G:/omp works/MHRS/tools/rsz.mjs";
const { parseRsz, classLayout } = await import(pathToFileURL(RSZ).href);

const FIXED = new Map([
  ["Bool", 1], ["S8", 1], ["U8", 1], ["S16", 2], ["U16", 2], ["S32", 4], ["U32", 4], ["F32", 4],
  ["S64", 8], ["U64", 8], ["F64", 8], ["Object", 4], ["UserData", 4], ["RuntimeType", 4],
  ["Guid", 16], ["GameObjectRef", 16], ["Uri", 16],
]);

export const loadDump = (p = "G:/omp works/MHRS-private/rszmhrise.json") => JSON.parse(fs.readFileSync(p, "utf8"));
const alignUp = (p, a) => Math.ceil(p / a) * a;

export function fieldWidth(buf, pos, desc) {
  if (desc.type === "String" || desc.type === "Resource") {
    const chars = buf.readUInt32LE(pos);
    return 4 + chars * 2;
  }
  const fixed = FIXED.get(desc.type);
  if (fixed !== undefined) return fixed;
  if (Number.isInteger(desc.size) && desc.size > 0) return desc.size;
  throw new Error(`unsupported field type ${desc.type} (${desc.name})`);
}

export function walkRsz(buf, dump) {
  const parsed = parseRsz(buf, dump);
  const h = parsed.header;
  let pos = h.blockOffset + h.dataOffset;
  const instances = [];
  for (const inst of parsed.instances) {
    if (inst.index === 0) { instances.push(null); continue; }
    if (inst.inlineData === false) { instances.push(null); continue; }
    const cls = classLayout(dump, inst.typeHash >>> 0, Number.parseInt(inst.crc, 16) >>> 0);
    if (!cls) throw new Error(`instance ${inst.index}: no class layout`);
    const start = pos;
    const fields = [];
    for (const desc of cls.fields) {
      if (desc.array) {
        pos = alignUp(pos, 4);
        const count = buf.readUInt32LE(pos);
        const countOffset = pos;
        pos += 4;
        const elems = [];
        for (let k = 0; k < count; k += 1) {
          pos = alignUp(pos, desc.align);
          const o = pos;
          pos += fieldWidth(buf, pos, desc);
          elems.push(o);
        }
        fields.push({ desc, array: true, countOffset, count, elemOffsets: elems });
      } else {
        pos = alignUp(pos, desc.align);
        const o = pos;
        pos += fieldWidth(buf, pos, desc);
        fields.push({ desc, array: false, offset: o });
      }
    }
    instances.push({ index: inst.index, className: inst.className, cls, start, fields, /* end */ });
    instances[instances.length - 1].end = pos;
  }
  if (pos !== h.cursor) {
    throw new Error(`walker mismatch: walked to ${pos}, rsz.mjs cursor ${h.cursor} (cursorOk=${parsed.cursorOk})`);
  }
  return { parsed, header: h, instances };
}

// Locate one non-array field of one instance: returns {instance, desc, offset, raw}.
export function fieldOffset(walked, instIndex, name, ord = 0) {
  const inst = walked.instances[instIndex];
  if (!inst) throw new Error(`instance ${instIndex} has no inline field data`);
  const hits = inst.fields.filter((f) => f.desc.name === name);
  if (!hits.length) throw new Error(`${inst.className}: no field ${name}`);
  if (ord >= hits.length) throw new Error(`${inst.className}.${name}: ord ${ord} >= ${hits.length}`);
  const f = hits[ord];
  if (f.array) throw new Error(`${inst.className}.${name} is an array; not supported here`);
  return { instance: inst, desc: f.desc, offset: f.offset };
}

export function encodeField(desc, value) {
  const t = desc.type;
  const buf = Buffer.alloc(FIXED.get(t) ?? desc.size);
  switch (t) {
    case "Bool": case "U8": buf.writeUInt8(Number(value)); break;
    case "S8": buf.writeInt8(Number(value)); break;
    case "U16": buf.writeUInt16LE(Number(value)); break;
    case "S16": buf.writeInt16LE(Number(value)); break;
    case "U32": buf.writeUInt32LE(Number(value) >>> 0); break;
    case "S32": buf.writeInt32LE(Number(value) | 0); break;
    case "F32": buf.writeFloatLE(Number(value)); break;
    case "F64": buf.writeDoubleLE(Number(value)); break;
    case "U64": buf.writeBigUInt64LE(BigInt(value)); break;
    case "S64": buf.writeBigInt64LE(BigInt(value)); break;
    default: {
      // Data / math types: value must be a hex string of exactly the field width
      const hex = String(value);
      if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length !== buf.length * 2) {
        throw new Error(`${t} ${desc.name}: need ${buf.length * 2} hex chars, got ${hex.length}`);
      }
      Buffer.from(hex, "hex").copy(buf);
    }
  }
  return buf;
}
