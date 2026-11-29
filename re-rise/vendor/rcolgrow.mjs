// rcolgrow.mjs — add GU attacks to an existing MH Rise .rcol (v<25) attack collider.
//
// Builds on the byte-identical-gated reader/writer in ./rcol.mjs (the repository copy of the former
// G:/tmp/SD/RcolFormat769/rcol.mjs, imported read-only, never modified). Adds:
//   addAttack(model, opts, dump) -> { hitDataId, rowIndex, groupIndex, recordInstance,
//                                    shapeInstances, shapeIndices, shiftedShapes }
//   writeRcolGrow(model) -> Buffer   (plain writeRcol for untouched models)
//   growLayout(model)
//
// What one addAttack appends, and why (v<25 request-set semantics, RE-Engine-Lib RcolFile.cs
// :702-715, cross-checked against em001_00's own object table):
//   * The RSZ object table is positional: entry i is the payload of request-set row i, and shape
//     k of a row is ObjectList[shape.userDataIndex + row.ShapeOffset]. A new request set thus
//     needs its record payload INSERTED at object-table index numRequestSets, every existing
//     shape record's userDataIndex +1, and the new shape user-data instances appended after the
//     existing shape region.
//   * one new group record (0x50) whose shape block is appended to the shape table,
//   * n new shape records (0xA0) with the caller's geometry (type 1 sphere / 3 capsule / 4
//     continuous capsule; radius in p0.w for a sphere, in the 3rd body vec4 for a capsule),
//   * n new EmHitAttackShapeData user-data instances (cloned from a donor shape's, v1 = wrapper),
//   * one cloned record (EmHitAttackRSData with field overrides) + its wrapper,
//   * one request-set (T1) row 0x30 with a fresh id (default max known id + 1).
//
// Two stream rules that the appended instances must respect (both are how the engine's and the
// readers' cursor works): instances are NOT separated by explicit padding — a field is placed at
// alignUp(cursor, field.align) measured from the block start — and the block's trailing
// zero padding (if any) is not part of any instance, so it is dropped before appending.
import {
  writeRcol, RszWalker, readRecordFields,
} from "./rcol.mjs";

const alignUp = (v, a) => (a <= 1 ? v : (v + (a - 1)) & ~(a - 1));

export function murmur3(str0, seed = 0) {
  const data = Buffer.from(String(str0 ?? ""), "utf8");
  const c1 = 0xcc9e2d51, c2 = 0x1b873593;
  let h = seed >>> 0;
  const nblocks = data.length >>> 2;
  for (let i = 0; i < nblocks; i++) {
    let k = data.readUInt32LE(i * 4);
    k = Math.imul(k, c1) >>> 0; k = ((k << 15) | (k >>> 17)) >>> 0; k = Math.imul(k, c2) >>> 0;
    h ^= k; h = ((h << 13) | (h >>> 19)) >>> 0; h = (Math.imul(h, 5) + 0xe6546b64) >>> 0;
  }
  const tail = data.subarray(nblocks * 4);
  let k1 = 0;
  if (tail.length >= 3) k1 ^= tail[2] << 16;
  if (tail.length >= 2) k1 ^= tail[1] << 8;
  if (tail.length >= 1) {
    k1 ^= tail[0]; k1 = Math.imul(k1, c1) >>> 0; k1 = ((k1 << 15) | (k1 >>> 17)) >>> 0;
    k1 = Math.imul(k1, c2) >>> 0; h ^= k1;
  }
  h ^= data.length; h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0; h ^= h >>> 16;
  return h >>> 0;
}

// RE Engine name hash (joint names, shape/group/request-set names): murmur3_32 over the UTF-16LE bytes, seed 0xFFFFFFFF.
// Verified 2026-10-31 by S-A against the vanilla em001_00 atk collider: Tail_03 2573032621, Tail_05 2691659872,
// Cog 3903073785, Head_00 2977275463, L_Leg_03 2117579620, R_Leg_03 4000363211. The UTF-8 / seed-0 variant above gave
// wrong joint hashes and the game crashed at quest load (crash 2026-10-31__02'42'23, RIP exe+0x4922995).
export function reHash(str0) {
  const data = Buffer.from(String(str0 ?? ""), "utf16le");
  const c1 = 0xcc9e2d51, c2 = 0x1b873593;
  let h = 0xffffffff;
  const nblocks = data.length >>> 2;
  for (let i = 0; i < nblocks; i++) {
    let k = data.readUInt32LE(i * 4);
    k = Math.imul(k, c1) >>> 0; k = ((k << 15) | (k >>> 17)) >>> 0; k = Math.imul(k, c2) >>> 0;
    h ^= k; h = ((h << 13) | (h >>> 19)) >>> 0; h = (Math.imul(h, 5) + 0xe6546b64) >>> 0;
  }
  const tail = data.subarray(nblocks * 4);
  let k1 = 0;
  if (tail.length >= 3) k1 ^= tail[2] << 16;
  if (tail.length >= 2) k1 ^= tail[1] << 8;
  if (tail.length >= 1) {
    k1 ^= tail[0]; k1 = Math.imul(k1, c1) >>> 0; k1 = ((k1 << 15) | (k1 >>> 17)) >>> 0;
    k1 = Math.imul(k1, c2) >>> 0; h ^= k1;
  }
  h ^= data.length; h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0; h ^= h >>> 16;
  return h >>> 0;
}

function encString(text) {
  const t = String(text ?? "");
  const b = Buffer.alloc(4 + (t.length + 1) * 2);
  b.writeUInt32LE(t.length + 1, 0);
  b.write(t, 4, "utf16le");
  return b;
}

const SCALAR_SIZE = { Bool: 1, U8: 1, S8: 1, U16: 2, S16: 2, U32: 4, S32: 4, F32: 4, U64: 8, S64: 8, F64: 8 };

function encScalar(field, value) {
  const b = Buffer.alloc(SCALAR_SIZE[field.type] ?? 4);
  switch (field.type) {
    case "Bool": case "U8": b.writeUInt8(Number(value ?? 0) & 0xff, 0); break;
    case "S8": b.writeInt8(Number(value ?? 0), 0); break;
    case "U16": b.writeUInt16LE(Number(value ?? 0) & 0xffff, 0); break;
    case "S16": b.writeInt16LE(Number(value ?? 0), 0); break;
    case "U32": b.writeUInt32LE(Number(value ?? 0) >>> 0, 0); break;
    case "S32": b.writeInt32LE(Number(value ?? 0) | 0, 0); break;
    case "F32": b.writeFloatLE(Number(value ?? 0), 0); break;
    case "U64": b.writeBigUInt64LE(BigInt(value ?? 0), 0); break;
    case "S64": b.writeBigInt64LE(BigInt(value ?? 0), 0); break;
    case "F64": b.writeDoubleLE(Number(value ?? 0), 0); break;
    default: throw new Error(`rcolgrow: unsupported scalar ${field.type}`);
  }
  return b;
}

function encValue(field, value) {
  if (field.type === "String") return encString(value);
  if (field.type === "Data") {
    const size = field.size ?? 4;
    const b = Buffer.alloc(size);
    if (typeof value === "number") b.writeUInt32LE(value >>> 0, 0);
    else if (typeof value === "string" && value.length === size * 2 && /^[0-9a-fA-F]+$/.test(value)) {
      Buffer.from(value, "hex").copy(b, 0, 0, size);
    } else b.writeUInt32LE(Number(value ?? 0) >>> 0, 0);
    return b;
  }
  if (field.type === "Object" || field.type === "UserData" || field.type === "RuntimeType") {
    const b = Buffer.alloc(4); b.writeUInt32LE(Number(value ?? 0) >>> 0, 0); return b;
  }
  return encScalar(field, value);
}

// Serialize one instance body in dump order. `pos0` is the ABSOLUTE position of the instance
// inside the RSZ block (measured from the block start, i.e. the same origin the readers use), so
// every field lands at alignUp(pos, field.align) exactly where readFields/walkSpans look for it.
// Returns the bytes only; the caller advances its cursor by the returned length. No inter-instance
// padding is emitted: alignment gaps are implicit and produced by the next field's alignUp.
function encodeFields(cls, fields, pos0) {
  const parts = [];
  let p = pos0;
  const padTo = (a) => {
    const want = a > 1 ? alignUp(p, a) : p;
    if (want > p) { parts.push(Buffer.alloc(want - p)); p = want; }
  };
  const emit = (b) => { parts.push(b); p += b.length; };
  for (const field of cls.fields) {
    if (field.array) {
      padTo(4);
      const vals = Array.isArray(fields[field.name]) ? fields[field.name] : [];
      const c = Buffer.alloc(4); c.writeUInt32LE(vals.length, 0); emit(c);
      for (const v of vals) { padTo(field.align); emit(encValue(field, v)); }
    } else {
      padTo(field.align);
      emit(encValue(field, fields[field.name]));
    }
  }
  return Buffer.concat(parts);
}

// deterministic, collision-checked 16-B guid (RE-Engine-Lib uses Guid.NewGuid() for a new group,
// RcolFile.cs:570 — rcol guids are free-form, not name-derived)
function makeGuid(seedText, taken) {
  for (let salt = 0; salt < 64; salt++) {
    const key = `${seedText}#${salt}`;
    const words = [0x9e3779b9, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f].map((s) => murmur3(key, s));
    const hex = words.map((v) => v.toString(16).padStart(8, "0")).join("");
    if (!taken.has(hex)) { taken.add(hex); return hex; }
  }
  throw new Error("rcolgrow: guid space exhausted");
}

// body = p0(4 f32) | p1(4) | radius-vec4(4) | 2 donor-copied vec4
function buildBody(donorBody, spec) {
  const b = Array.isArray(donorBody) && donorBody.length === 20 ? donorBody.slice() : new Array(20).fill(0);
  const p0 = spec.p0 ?? [0, 0, 0];
  const p1 = spec.p1 ?? [0, 0, 0];
  const r = Number(spec.radius ?? 0);
  if (spec.type === 1) {          // Sphere: centre p0.xyz, radius p0.w (gen.mjs radius rule, t=1)
    b[0] = p0[0]; b[1] = p0[1]; b[2] = p0[2]; b[3] = r;
    b[4] = 0; b[5] = 0; b[6] = 0; b[7] = 0;
  } else {                        // Capsule (3) / ContinuousCapsule (4): p0.xyz -> p1.xyz
    b[0] = p0[0]; b[1] = p0[1]; b[2] = p0[2]; b[3] = 0;
    b[4] = p1[0]; b[5] = p1[1]; b[6] = p1[2]; b[7] = 0;
  }
  b[8] = r; b[9] = r; b[10] = r; b[11] = r;
  return b;
}

// Rebuild the embedded RSZ block: original bytes up to the true end of the last instance (trailing
// zero padding dropped), the appended instance bodies laid out from there, `roots` as the object
// table, and the instance-info table extended by one row per appended instance. The block is
// padded to 16 B at the end, i.e. the padding stays inside header+0x20 (userDataSize), which is
// what the shipped em001_00 block does.
function rebuildRsz(walker, roots, pairs, bodies) {
  const h = walker.header;
  const spans = walker._spans ?? walker.walkSpans();
  let lastEnd = h.dataOffset;
  for (const [, sp] of spans) if (sp.end > lastEnd) lastEnd = sp.end;
  const oldData = walker.buf.subarray(h.dataOffset, lastEnd);

  const appendInfos = [];
  for (const p of pairs) appendInfos.push(p.wrapperInfo, p.payloadInfo);
  const objectCount = roots.length;
  const instanceCount = h.instanceCount + appendInfos.length;
  const instanceOffset = alignUp(48 + objectCount * 4, 8);
  const dataOffset = alignUp(instanceOffset + instanceCount * 8, 16);

  const head = Buffer.alloc(48);
  head.writeUInt32LE(0x005a5352, 0); // 'RSZ\0'
  head.writeUInt32LE(h.version, 4);
  head.writeInt32LE(objectCount, 8);
  head.writeInt32LE(instanceCount, 12);
  head.writeBigUInt64LE(BigInt(h.userdataCount), 16);
  head.writeBigUInt64LE(BigInt(instanceOffset), 24);
  head.writeBigUInt64LE(BigInt(dataOffset), 32);
  // the input keeps userdataOffset == dataOffset while userdataCount is 0 (both 5856 here):
  // preserve that relation, otherwise copy the input's value
  head.writeBigUInt64LE(BigInt(h.userdataOffset === h.dataOffset ? dataOffset : h.userdataOffset), 40);

  const rootsBuf = Buffer.alloc(objectCount * 4);
  roots.forEach((r, i) => rootsBuf.writeInt32LE(r, i * 4));
  const infosBuf = Buffer.alloc(instanceCount * 8);
  for (let i = 0; i < h.instanceCount; i++) {
    infosBuf.writeUInt32LE(walker.infos[i].typeHash, i * 8);
    infosBuf.writeUInt32LE(walker.infos[i].typeCRC, i * 8 + 4);
  }
  appendInfos.forEach((n, k) => {
    const i = h.instanceCount + k;
    infosBuf.writeUInt32LE(n.typeHash, i * 8);
    infosBuf.writeUInt32LE(n.typeCRC, i * 8 + 4);
  });

  const parts = [head, rootsBuf, Buffer.alloc(instanceOffset - 48 - objectCount * 4), infosBuf,
    Buffer.alloc(dataOffset - instanceOffset - instanceCount * 8), oldData];
  let pos = dataOffset + oldData.length;
  for (const b of bodies) {
    const buf = encodeFields(b.cls, b.fields, pos);
    parts.push(buf);
    pos += buf.length;
  }
  // Mirror the input's convention: the shipped block counts its trailing zero padding inside
  // header+0x20 (userDataSize) when it has any, so keep padding only in that case.
  const inputHadTailPadding = lastEnd < walker.buf.length;
  const pad = inputHadTailPadding ? (16 - (pos % 16)) % 16 : 0;
  if (pad) parts.push(Buffer.alloc(pad));

  const out = Buffer.concat(parts);
  if (inputHadTailPadding && out.length % 16 !== 0) {
    throw new Error(`rcolgrow: rebuilt RSZ block not 16-aligned (${out.length})`);
  }
  return out;
}

export function addAttack(model, opts, dump) {
  if (!opts || !Array.isArray(opts.shapes) || opts.shapes.length === 0) {
    throw new Error("addAttack: opts.shapes[] (non-empty) required");
  }
  const walker = new RszWalker(model.rszBytes, dump);
  walker.walkSpans();
  const nRows = model.t1.length;

  // --- donor record: request-set row i owns object-table entry i (v<25 rule) ---
  const recRow = opts.cloneFromRecord;
  if (!Number.isInteger(recRow) || recRow < 0 || recRow >= nRows) {
    throw new Error(`addAttack: cloneFromRecord ${recRow} out of range 0..${nRows - 1}`);
  }
  const recInstance = walker.roots[recRow];
  const recCls = walker.classFor(walker.infos[recInstance].typeHash);
  if (!recCls) throw new Error(`addAttack: no class for record instance ${recInstance}`);
  const recFields = readRecordFields(walker, recInstance);
  const donorWrapperInst = recInstance - 1;

  const donorGroupIdx = model.t1[recRow].group;
  const donorGroup = model.groups[donorGroupIdx];
  if (!donorGroup) throw new Error(`addAttack: row ${recRow} points at missing group ${donorGroupIdx}`);
  let donorShapeIdx = 0;
  for (let gi = 0; gi < donorGroupIdx; gi++) donorShapeIdx += model.groups[gi].numShapes;
  if (donorGroup.numShapes === 0 || donorShapeIdx >= model.shapes.length) {
    throw new Error(`addAttack: donor group ${donorGroupIdx} has no shape record to clone`);
  }
  const donorShape = model.shapes[donorShapeIdx];

  // --- instance allocation (wrapper + payload per instance) ---
  const nNew = opts.shapes.length;
  let nextInst = walker.header.instanceCount;
  const recPair = { wrapper: nextInst, payload: nextInst + 1 }; nextInst += 2;
  const shapePairs = opts.shapes.map(() => {
    const w = nextInst; nextInst += 2; return { wrapper: w, payload: w + 1 };
  });

  // --- names / id ---
  const baseName = String(opts.name ?? `${recFields.v0 ?? "GU"}_GU`);
  const idBase = Math.max(model.header.maxRequestSetId, ...model.t1.map((r) => r.id));
  const newId = opts.id ?? idBase + 1;
  if (model.t1.some((r) => r.id === newId)) throw new Error(`addAttack: request-set id ${newId} already in use`);

  // --- record body ---
  const recBody = { cls: recCls, fields: { ...recFields, ...(opts.fields ?? {}), v0: baseName, v1: recPair.wrapper } };

  // --- shape user-data bodies + records ---
  if (model._origGroupCount === undefined) model._origGroupCount = model.groups.length;
  const shapeBodies = opts.shapes.map((s, k) => {
    const name = String(s.name ?? `${baseName}_s${k}`);
    const donorIdx = s.udFromShape != null ? s.udFromShape : donorShapeIdx;
    const donorRec = model.shapes[donorIdx];
    if (!donorRec) throw new Error(`addAttack: udFromShape ${donorIdx} missing`);
    const udInst = walker.roots[donorRec.userDataIndex];
    if (udInst === undefined) throw new Error(`addAttack: shape ${donorIdx} userDataIndex ${donorRec.userDataIndex} outside the object table`);
    const udCls = walker.classFor(walker.infos[udInst].typeHash);
    if (!udCls) throw new Error(`addAttack: no class for shape user data ${udInst}`);
    return {
      name,
      cls: udCls,
      fields: { ...readRecordFields(walker, udInst), ...(s.userData ?? {}), v0: name, v1: shapePairs[k].wrapper },
      donorWrapperInst: udInst - 1,
      donorPayloadInst: udInst,
    };
  });

  // --- object table: insert the new record payload at index numRequestSets ---
  const oldRoots = walker.roots.slice();
  const shapeRoots = oldRoots.slice(nRows);
  const newRoots = [...oldRoots.slice(0, nRows), recPair.payload, ...shapeRoots, ...shapePairs.map((p) => p.payload)];
  const firstNewShapeRoot = nRows + 1 + shapeRoots.length;

  // --- shift every existing shape's userDataIndex (its base entry moved +1) ---
  let shiftedShapes = 0;
  for (const s of model.shapes) {
    if (s.userDataIndex >= nRows) { s.userDataIndex += 1; shiftedShapes += 1; }
  }

  // --- new shape records ---
  const taken = new Set();
  for (const g of model.groups) taken.add(g.guid);
  for (const s of model.shapes) taken.add(s.guid);
  const firstNewShapeIdx = model.shapes.length;
  const newShapeRecs = opts.shapes.map((s, k) => {
    const name = shapeBodies[k].name;
    const type = s.type ?? donorShape.shapeType;
    if (![0, 1, 2, 3, 4, 5].includes(type)) throw new Error(`addAttack: unsupported shape type ${type}`);
    const jointA = String(s.jointA ?? donorShape.jointA ?? "");
    const jointB = String(s.jointB ?? s.jointA ?? donorShape.jointB ?? jointA);
    const rec = {
      guid: makeGuid(`GU_shape_${baseName}_${k}`, taken),
      nameOff: null,
      name,
      nameHash: reHash(name),
      userDataIndex: firstNewShapeRoot + k,
      layer: donorShape.layer,
      attribute: s.attribute ?? donorShape.attribute,
      skipIdBits: donorShape.skipIdBits,
      ignoreTagBits: donorShape.ignoreTagBits,
      jointAOff: null,
      jointA,
      jointBOff: null,
      jointB,
      hashA: reHash(jointA),
      hashB: reHash(jointB),
      shapeType: type,
      pad0: donorShape.pad0,
      body: buildBody(s.body ?? donorShape.body, { ...s, type }),
    };
    model.shapes.push(rec);
    return rec;
  });
  model.header.numShapes = model.shapes.length;

  // --- new group record (donor mask/layer configuration, fresh guid) ---
  const groupName = String(opts.groupName ?? `GU_${baseName}`);
  const newGroupIdx = model.groups.length;
  model.groups.push({
    guid: makeGuid(`GU_group_${baseName}`, taken),
    nameOff: null,
    name: groupName,
    nameHash: reHash(groupName),
    pad0: 0,
    numShapes: nNew,
    numMaskGuids: donorGroup.numMaskGuids,
    // delta-writer view of the chain value; the grow layout recomputes the written value
    shapesOffset: model._oldShapesStart + firstNewShapeIdx * 0xa0,
    layer: donorGroup.layer,
    maskBits: donorGroup.maskBits,
    maskGuidsOffset: donorGroup.maskGuidsOffset,
    layerGuid: donorGroup.layerGuid,
  });

  // --- request-set row ---
  const last = model.t1[nRows - 1];
  const rowName = String(opts.rowName ?? groupName);
  model.t1.push({
    id: newId,
    group: newGroupIdx,
    copyOffset: 0,
    pad0: last ? last.pad0 : 0,
    nameOff: null,
    name: rowName,
    nameHash: reHash(rowName),
    ownIdx: nRows,
    emptyOff: last ? last.emptyOff : 0,
    emptyHash: last ? last.emptyHash : 0x81f16f39,
    pad0b: 0,
  });
  model.header.numRequestSets = model.t1.length;
  if (newId > model.header.maxRequestSetId) model.header.maxRequestSetId = newId;

  // --- commit RSZ ---
  const pairs = [
    { wrapperInfo: walker.infos[donorWrapperInst], payloadInfo: walker.infos[recInstance] },
    ...shapeBodies.map((b) => ({ wrapperInfo: walker.infos[b.donorWrapperInst], payloadInfo: walker.infos[b.donorPayloadInst] })),
  ];
  model.rszBytes = rebuildRsz(walker, newRoots, pairs, [recBody, ...shapeBodies.map((b) => ({ cls: b.cls, fields: b.fields }))]);
  model._grow = true;

  return {
    hitDataId: newId,
    rowIndex: nRows,
    groupIndex: newGroupIdx,
    recordInstance: recPair.payload,
    shapeInstances: shapePairs.map((p) => p.payload),
    shapeIndices: newShapeRecs.map((_, k) => firstNewShapeIdx + k),
    shiftedShapes,
  };
}

// Shape-table base for the grow layout: the original base plus one 0x50 group record per added
// group (the group->shape gap follows the table, so it moves with it).
export function growLayout(model) {
  const added = model.groups.length - (model._origGroupCount ?? model.groups.length);
  return model._oldShapesStart + 0x50 * added;
}

// Writer. Untouched models go through the base writer unchanged (byte-identical by construction).
// A grown model re-derives the shape-table base and every group's shapesOffset from cumulative
// shape counts — the only layout fact a group/shape append changes — and rebases the two unknown
// header pointers when (and only when) they duplicated agjOffset in the input, the one relation
// the base writer deliberately leaves alone (rcol.mjs header comment: "unknPtr0/1 point at
// agjOffset in the samples").
export function writeRcolGrow(model) {
  if (!model._grow) return writeRcol(model);
  const base = growLayout(model);
  const groups = model.groups.map((g) => ({ ...g }));
  let cum = 0;
  for (const g of groups) {
    g.shapesOffset = base + cum * 0xa0;
    cum += g.numShapes;
  }
  if (cum !== model.shapes.length) {
    throw new Error(`writeRcolGrow: group shape counts ${cum} != shape records ${model.shapes.length}`);
  }
  const out = writeRcol({ ...model, groups, _oldShapesStart: base });
  // Header +4 is the GROUP COUNT, not a version (S-A 2026-10-31: 1174 of 1183 readable corpus files have +4 == groups,
  // the other 9 differ by one only because the reader's chain walk undercounts). The loader's relocation loop runs to
  // [file+4] groups; the grown file kept 24 while it had 26, groups 24/25 kept raw file offsets (0x6150) and the game
  // crashed at quest load (exe+0x4922995, Rdi=0x6150). rcol.mjs writes the input's +4 unchanged.
  // original +4 (stored in header.version by rcol.mjs) plus the groups added; the reader's chain walk undercounts by one
  // in 9 corpus files (+4=16, walk=15), so never derive the field from groups.length alone.
  out.writeUInt32LE(model.header.version + (groups.length - (model._origGroupCount ?? groups.length)), 4);
  const newAgj = Number(out.readBigUInt64LE(0x50));
  if (Number(model.header.unknPtr0) === model.header.agjOffset) out.writeBigUInt64LE(BigInt(newAgj), 0x58);
  if (Number(model.header.unknPtr1) === model.header.agjOffset) out.writeBigUInt64LE(BigInt(newAgj), 0x60);
  return out;
}

export { writeRcol, RszWalker, readRecordFields };
