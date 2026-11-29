// ainvm.mjs — RE Engine navigation mesh (.ainvm.14) parser/writer (MH Rise).
//
// Layout reconstructed from bytes of 46 extracted samples (see AinvmRE.md /
// ainvm-format.md). Structured where understood, opaque byte-preserving where
// not, so parse->write is byte-identical for every known sample.
//
// File layout:
//   0x00 "AIMP"          magic
//   0x04 u32             version (12 / 17 observed)
//   0x08 UTF16LE name    NUL-terminated instance name, padded to 4
//   +0   u32             zero field (always 0 observed)
//   +4   16B             GUID
//   +20  u32             == 1 (observed; meaning unknown)
//   +24  7 x u64         block offset table (slot 3 = Triangle block,
//                        slot 5 = Polygon block; offsets from file start)
//   then blocks in ascending offset order, each extending to the next
//   offset / EOF.
//
// Triangle block (slot 3):
//   u32 nStrings; per string: u32 charCount (incl NUL), UTF16LE chars, pad4
//   u32 triCount
//   triCount * 28B record { u32 i0,i1,i2; u32 packed; f32 x,y,z }
//   u32 0; u32 vertexCount
//   vertexCount * 16B { f32 x,y,z; u32 0 }
//   ... adjacency / edge / link structures (opaque tail, byte-preserved)
//
// Polygon block (slot 5):
//   u32 nStrings; strings as above ("via.navigation.map.ContentGroupPolygon")
//   u32 polyCount
//   variable records + more structures (opaque tail, byte-preserved)

function align4(n) { return (n + 3) & ~3; }

function readU16String(buf, off) {
  let s = "";
  let p = off;
  while (p + 2 <= buf.length) {
    const c = buf.readUInt16LE(p);
    if (c === 0) break;
    s += String.fromCharCode(c);
    p += 2;
  }
  return s;
}

function parseContentHeader(buf, off) {
  // Block header: u32 X (1 or 2 observed; meaning unknown, preserved),
  // then exactly ONE string: u32 charCount (incl NUL) + UTF16LE chars,
  // then the u32 record count immediately after (aligned).
  let p = off;
  const x = buf.readUInt32LE(p); p += 4;
  const charCount = buf.readUInt32LE(p); p += 4;
  let s = "";
  for (let k = 0; k < charCount - 1; k++) { s += String.fromCharCode(buf.readUInt16LE(p)); p += 2; }
  p += 2; // NUL
  p = align4(p);
  return { x, string: s, dataOffset: p };
}

export function parse(input) {
  const buf = Buffer.isBuffer(input) ? Buffer.from(input) : Buffer.from(input);
  if (buf.length < 0x38 || buf.toString("latin1", 0, 4) !== "AIMP") {
    throw new Error("ainvm: bad magic (not AIMP)");
  }
  const version = buf.readUInt32LE(4);
  const name = readU16String(buf, 8);
  const nameEnd = align4(8 + 2 * (name.length + 1));
  const zeroField = buf.readUInt32LE(nameEnd);
  const guid = buf.subarray(nameEnd + 4, nameEnd + 20).toString("hex");
  const one = buf.readUInt32LE(nameEnd + 20);
  const tableOffset = nameEnd + 24;
  const slots = [];
  for (let i = 0; i < 7; i++) slots.push(Number(buf.readBigUInt64LE(tableOffset + i * 8)));

  const sorted = [...new Set(slots)].sort((a, b) => a - b);
  const bounds = sorted.map((off, i) => [off, i + 1 < sorted.length ? sorted[i + 1] : buf.length]);

  function blockRaw(off) {
    for (const [s, e] of bounds) if (s === off) return buf.subarray(s, e);
    throw new Error("ainvm: offset " + off + " not in block table");
  }

  // --- Triangle block (slot 3) ---
  const triOffset = slots[3];
  const triRaw = blockRaw(triOffset);
  const triHead = parseContentHeader(triRaw, 0);
  let p = triHead.dataOffset;
  const triCount = triRaw.readUInt32LE(p); p += 4;
  const tris = [];
  let trisOk = true;
  for (let i = 0; i < triCount; i++) {
    const q = p + i * 28;
    if (q + 28 > triRaw.length) { trisOk = false; break; }
    tris.push({
      i0: triRaw.readUInt32LE(q),
      i1: triRaw.readUInt32LE(q + 4),
      i2: triRaw.readUInt32LE(q + 8),
      packed: triRaw.readUInt32LE(q + 12),
      x: triRaw.readFloatLE(q + 16),
      y: triRaw.readFloatLE(q + 20),
      z: triRaw.readFloatLE(q + 24),
    });
  }
  p += triCount * 28;
  let vertexCount = 0;
  const verts = [];
  let restOffset = p;
  if (trisOk && p + 8 <= triRaw.length && triRaw.readUInt32LE(p) === 0) {
    const vc = triRaw.readUInt32LE(p + 4);
    if (vc > 0 && vc < 0x1000000 && p + 8 + vc * 16 <= triRaw.length) {
      let q = p + 8;
      for (let i = 0; i < vc; i++) {
        verts.push([triRaw.readFloatLE(q), triRaw.readFloatLE(q + 4), triRaw.readFloatLE(q + 8)]);
        q += 16;
      }
      vertexCount = vc;
      restOffset = q;
    }
  }
  const triBlock = {
    offset: triOffset,
    x: triHead.x,
    string: triHead.string,
    triCount,
    tris,
    vertexCount,
    verts,
    restOffset,
    rest: triRaw.subarray(restOffset),
  };

  // --- Polygon block (slot 5) ---
  const polyOffset = slots[5];
  const polyRaw = blockRaw(polyOffset);
  const polyHead = parseContentHeader(polyRaw, 0);
  const polyCount = polyRaw.readUInt32LE(polyHead.dataOffset);
  const polyBlock = {
    offset: polyOffset,
    x: polyHead.x,
    string: polyHead.string,
    polyCount,
    raw: polyRaw,
  };

  // --- Other blocks (slots 0,1,2,4,6): opaque ---
  const otherBlocks = [];
  for (let s = 0; s < 7; s++) {
    if (s === 3 || s === 5) continue;
    otherBlocks.push({ slot: s, offset: slots[s], raw: blockRaw(slots[s]) });
  }

  return {
    version, name, guid, zeroField, one, slots,
    triBlock, polyBlock, otherBlocks,
    _size: buf.length,
  };
}

function u32(v) { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b; }

function writeContentHeader(x, s) {
  const charCount = s.length + 1; // incl NUL
  const chars = Buffer.alloc(charCount * 2);
  for (let i = 0; i < s.length; i++) chars.writeUInt16LE(s.charCodeAt(i), i * 2);
  // NUL byte pair stays zero
  const padded = Buffer.alloc(align4(chars.length));
  chars.copy(padded, 0);
  return Buffer.concat([u32(x), u32(charCount), padded]);
}

export function write(model) {
  const nameChars = Buffer.alloc((model.name.length + 1) * 2);
  for (let i = 0; i < model.name.length; i++) nameChars.writeUInt16LE(model.name.charCodeAt(i), i * 2);
  const nameRegionEnd = align4(8 + nameChars.length);
  const namePadded = Buffer.concat([nameChars], nameRegionEnd - 8);
  const zero = u32(model.zeroField ?? 0);
  const guid = Buffer.from(model.guid, "hex");
  const one = u32(model.one ?? 1);
  const table = Buffer.alloc(56);
  for (let i = 0; i < 7; i++) table.writeBigUInt64LE(BigInt(model.slots[i]), i * 8);

  const head = Buffer.concat([
    Buffer.from("AIMP", "latin1"),
    u32(model.version),
    namePadded,
    zero,
    guid,
    one,
    table,
  ]);

  // Triangle block
  const tb = model.triBlock;
  const triRecs = Buffer.alloc(tb.tris.length * 28);
  tb.tris.forEach((t, i) => {
    const q = i * 28;
    triRecs.writeUInt32LE(t.i0, q);
    triRecs.writeUInt32LE(t.i1, q + 4);
    triRecs.writeUInt32LE(t.i2, q + 8);
    triRecs.writeUInt32LE(t.packed, q + 12);
    triRecs.writeFloatLE(t.x, q + 16);
    triRecs.writeFloatLE(t.y, q + 20);
    triRecs.writeFloatLE(t.z, q + 24);
  });
  const triHead = Buffer.concat([
    writeContentHeader(tb.x, tb.string),
    u32(tb.tris.length),
    triRecs,
  ]);
  let triMid = Buffer.alloc(0);
  if (tb.verts.length > 0) {
    const vc = Buffer.alloc(8);
    vc.writeUInt32LE(0, 0);
    vc.writeUInt32LE(tb.verts.length, 4);
    const vs = Buffer.alloc(tb.verts.length * 16);
    tb.verts.forEach((v, i) => {
      vs.writeFloatLE(v[0], i * 16);
      vs.writeFloatLE(v[1], i * 16 + 4);
      vs.writeFloatLE(v[2], i * 16 + 8);
    });
    triMid = Buffer.concat([vc, vs]);
  }
  const triBlockBuf = Buffer.concat([triHead, triMid, tb.rest]);

  const polyBlockBuf = model.polyBlock.raw;

  const parts = [head, triBlockBuf, polyBlockBuf];
  const others = [...model.otherBlocks].sort((a, b) => a.offset - b.offset);
  for (const ob of others) parts.push(ob.raw);
  return Buffer.concat(parts);
}
