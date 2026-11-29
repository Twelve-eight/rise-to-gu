// Editable model + writer for Monster Hunter Rise .motfsm2.43 files (mfs2 container + BHVT).
//
// Own code. Format facts: MHRS/docs/formats/mesh-motion.md (BHVT node table), the byte
// re-derivation in G:/tmp/NewMove/NmBhvtWriter.md (dsv-remote, 2026-10-30) and the
// main-session probes of 2026-10-30 on vanilla em001, vanilla em100 and the third-party
// Glavenus FSM (G:/tmp/NewMove/{padprobe*,structprobe*,uvarprobe,rec136}.mjs):
//
//   mfs2 head (64 B)   u32 43, "mfs2", u64@0x10 = BHVT offset (64), u64@0x18 = transition map
//                      (abs), u64@0x20 = transition data (abs), u64@0x28 = 16-B link block (abs),
//                      u32@0x30 = map entries, u32@0x34 = data entries, u32@0x38/0x3c = 0.
//   BHVT header 152 B  "BHVT", u64 152 (node table), u64 seg[12] (BHVT-relative; 0..10 RSZ
//                      blocks, 11 = name pool), u64@112/@120/@128/@136 -> tail, u64@144 = seg10+N (N observed: 64 for most FSMs, 128 for em002 - the model records it as off144).
//   node table         u32 count + records (see readNode), then u32 n0 + u32 actionEx[n0]
//                      (one per seg0 RSZ root) and u32 n6 + u32 actionEx[n6] (seg6 roots),
//                      zero pad to 16.
//   seg0..seg10        RSZ blocks, contiguous, 16-aligned lengths.
//   seg11              name pool: u32 char count + UTF-16LE; node nameOffset = char offset.
//   tail               u32 0 @+112, u32 0 @+120, root uvar header @+128, uvar list @+136
//                      (u32 N + N x u64 -> N uvar headers); every pointer BHVT-relative.
//   uvar v3 block      48 B: u32 3 + "uvar", u64 strings, u64 variables, u64 embedded headers,
//                      u64 hinfo, u32 hash, u16 nVariables, u16 nEmbedded; hinfo is four u64 pointers,
//                      a variable is 48 B {GUID16, u64 name, u64 value, u64 expression, u32 type,
//                      u32 nameHash}. Every one of those u64s is a tail offset (0 = absent).
//   variable expression  exactly one variable of one FSM in the base pak has one (em002_00 Rathalos,
//                      'LauesKickLoopEnd'; 1 of 53 FSMs, 2026-11-07). The expression offset points at a
//                      node: u64 own slot array (= node + 0x20), u64 value object, u16 slot count,
//                      u16 -, u32 -, u64 0; then `count` 32-byte slots {u64 type name, u64 property
//                      records, u64 0, u16 index, u16 kind, u32 0}, then a type descriptor: 16 B
//                      NUL-padded ASCII type name ("CallbackNode"), {u32 hash, u32 argCount} records
//                      terminated by {0,0}, then {u32 hash, u32 len} and one offset that either links to
//                      the next descriptor (whose name follows a 16-byte id) or ends the chain at the
//                      variable's UTF-16 name. The walk checks the two layout invariants (first word =
//                      own slot array, slot k carries index k) instead of assuming them.
//   container tables   16-B link block {u64 BHVT-relative self pointer, u64 0}, map
//                      {u32 transitionId, u32 dataIndex} x n sorted by id, pad 16, data 36 B x m.
//
// Reference rules (all checked on the three files above):
//   - node.actions[i]/actionsEx[i] = (v*_ID of a seg0/seg6 root, actionEx[] value of that root);
//     every reference resolves to exactly one root (em001 1992/1992, mod 5694/5694).
//   - conditions = root index in seg3, or 0x40000000 | root index in seg8; 0xFFFFFFFF = none.
//   - node.selector = root index in seg1.
//   - nameHash = murmur3_32(UTF-16LE name, seed 0xFFFFFFFF); fullNameHash = same over the
//     dot-joined path below the root node.
//   - RSZ blocks: instanceOffset = 48 + 4 * objectCount, dataOffset = alignUp(instanceOffset +
//     8 * instanceCount, 16), roots ascending, nested (non-root) instances precede their owners.

import { parseRsz, classLayout, relocateInstance } from "./rsz.mjs";
// Which field family the engine reads for an EnemyPlayMotion (_PlayType -> inline or _MotInfo chain) and
// the writes that put a pair there. One decision site for both writers (this file and port/newstate.mjs).
import { planWrites } from "./playmotion-write.mjs";

const HEADER_BYTES = 152;
const NONE = 0xffffffff;

// ---------------------------------------------------------------------------
// Hashes
// ---------------------------------------------------------------------------

export function murmur3_32(bytes, seed = 0xffffffff) {
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;
  let h = seed >>> 0;
  const n = bytes.length;
  const blocks = n & ~3;
  for (let i = 0; i < blocks; i += 4) {
    let k = (bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24)) >>> 0;
    k = Math.imul(k, c1) >>> 0;
    k = ((k << 15) | (k >>> 17)) >>> 0;
    k = Math.imul(k, c2) >>> 0;
    h = (h ^ k) >>> 0;
    h = ((h << 13) | (h >>> 19)) >>> 0;
    h = (Math.imul(h, 5) + 0xe6546b64) >>> 0;
  }
  let k = 0;
  switch (n & 3) {
    case 3:
      k ^= bytes[blocks + 2] << 16;
    // falls through
    case 2:
      k ^= bytes[blocks + 1] << 8;
    // falls through
    case 1:
      k ^= bytes[blocks];
      k = Math.imul(k >>> 0, c1) >>> 0;
      k = ((k << 15) | (k >>> 17)) >>> 0;
      k = Math.imul(k, c2) >>> 0;
      h = (h ^ k) >>> 0;
      break;
    default:
      break;
  }
  h = (h ^ n) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h;
}

export function utf16le(text) {
  const b = Buffer.alloc(text.length * 2);
  for (let i = 0; i < text.length; i++) b.writeUInt16LE(text.charCodeAt(i), i * 2);
  return b;
}

export const nameHash = (name) => murmur3_32(utf16le(name));
export const fullNameHash = (dotPath) => murmur3_32(utf16le(dotPath));

const alignUp = (v, a) => Math.ceil(v / a) * a;
const nkey = (id, ex) => `${id >>> 0}:${ex >>> 0}`;

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

function readNodes(buf, start) {
  let o = start;
  const u32 = () => {
    const v = buf.readUInt32LE(o);
    o += 4;
    return v;
  };
  const arr = (k) => {
    const a = new Array(k);
    for (let i = 0; i < k; i++) a[i] = u32();
    return a;
  };
  const lists = (k) => {
    const a = new Array(k);
    for (let i = 0; i < k; i++) a[i] = arr(u32());
    return a;
  };
  const count = u32();
  const nodes = new Array(count);
  for (let k = 0; k < count; k++) {
    const n = { index: k };
    n.id = u32();
    n.exId = u32();
    n.nameOffset = u32();
    n.parent = u32();
    n.parentEx = u32();
    const C = u32();
    n.children = arr(C);
    n.childrenEx = arr(C);
    n.childConditions = arr(C);
    n.selector = u32();
    const SC = u32();
    n.selectorCallers = arr(SC);
    n.selectorCallerCondition = u32();
    const A = u32();
    n.actions = arr(A);
    n.actionsEx = arr(A);
    n.priority = u32();
    n.attr = u32();
    if (n.attr & 0x20) {
      n.nameHash = u32();
      n.fullNameHash = u32();
      n.tags = arr(u32());
      n.isBranch = buf[o];
      n.isEnd = buf[o + 1];
      o += 2;
    }
    const S = u32();
    n.transitionEvents = lists(S);
    n.states = arr(S);
    n.stateConditions = arr(S);
    n.transitionIds = arr(S);
    n.statesEx = arr(S);
    n.transitionAttrs = arr(S);
    const T = u32();
    n.startEvents = lists(T);
    n.startStates = arr(T);
    n.startConditions = arr(T);
    n.startStatesEx = arr(T);
    if ((n.attr & 4) === 0) {
      const AS = u32();
      n.allStates = arr(AS);
      n.allTransitions = arr(AS);
      n.allTransitionIds = arr(AS);
      n.allStatesEx = arr(AS);
      n.allTransitionAttrs = arr(AS);
    }
    n.referenceTree = u32();
    nodes[k] = n;
  }
  const actionEx = [];
  for (let s = 0; s < 2; s++) actionEx.push(arr(u32()));
  return { nodes, actionEx0: actionEx[0], actionEx6: actionEx[1], end: o };
}

function writeRecord(n) {
  const words = [];
  const w = (v) => words.push(v >>> 0);
  const wa = (a) => {
    for (const v of a) w(v);
  };
  const parts = [];
  const flush = () => {
    if (!words.length) return;
    const b = Buffer.alloc(words.length * 4);
    words.forEach((v, i) => b.writeUInt32LE(v, i * 4));
    parts.push(b);
    words.length = 0;
  };
  w(n.id);
  w(n.exId);
  w(n.nameOffset);
  w(n.parent);
  w(n.parentEx);
  w(n.children.length);
  wa(n.children);
  wa(n.childrenEx);
  wa(n.childConditions);
  w(n.selector);
  w(n.selectorCallers.length);
  wa(n.selectorCallers);
  w(n.selectorCallerCondition);
  w(n.actions.length);
  wa(n.actions);
  wa(n.actionsEx);
  w(n.priority);
  w(n.attr);
  if (n.attr & 0x20) {
    w(n.nameHash);
    w(n.fullNameHash);
    w(n.tags.length);
    wa(n.tags);
    flush();
    parts.push(Buffer.from([n.isBranch, n.isEnd]));
  }
  w(n.transitionEvents.length);
  for (const ev of n.transitionEvents) {
    w(ev.length);
    wa(ev);
  }
  wa(n.states);
  wa(n.stateConditions);
  wa(n.transitionIds);
  wa(n.statesEx);
  wa(n.transitionAttrs);
  w(n.startEvents.length);
  for (const ev of n.startEvents) {
    w(ev.length);
    wa(ev);
  }
  wa(n.startStates);
  wa(n.startConditions);
  wa(n.startStatesEx);
  if ((n.attr & 4) === 0) {
    w(n.allStates.length);
    wa(n.allStates);
    wa(n.allTransitions);
    wa(n.allTransitionIds);
    wa(n.allStatesEx);
    wa(n.allTransitionAttrs);
  }
  w(n.referenceTree);
  flush();
  return Buffer.concat(parts);
}

/** BHVT-relative positions (relative to the tail start) of every pointer inside the tail. */
function tailPointerCensus(buf, B, tailRel, tailEndRel) {
  const u64 = (a) => Number(buf.readBigUInt64LE(a));
  const inTail = (v) => v >= tailRel && v <= tailEndRel;
  const ptrs = [];
  const seen = new Set();
  let headers = 0;
  let variables = 0;
  const addPtr = (abs, what) => {
    const v = u64(abs);
    if (v === 0) return;
    if (!inTail(v)) throw new Error(`tail pointer ${what} at ${abs - B} = ${v} outside the tail [${tailRel}, ${tailEndRel}]`);
    ptrs.push(abs - B - tailRel);
  };
  // A 16-byte field holding a NUL-terminated printable-ASCII name ("CallbackNode", "LogicNode"): this is
  // how the expression subtree names a type, and it is what separates an ASCII name from the UTF-16 text
  // that the last link of the chain points at.
  const isAsciiName = (rel) => {
    const a = B + rel;
    if (rel < 0 || a + 16 > B + tailEndRel) return false;
    let i = 0;
    for (; i < 16 && buf[a + i] !== 0; i++) if (buf[a + i] < 0x20 || buf[a + i] > 0x7e) return false;
    if (i < 2) return false;
    for (; i < 16; i++) if (buf[a + i] !== 0) return false;
    return true;
  };
  // The type descriptor that follows a node's slot array, and the chain it links to (em002 only): a 16-byte
  // ASCII name, {u32 hash, u32 argCount} records terminated by {0, 0}, then {u32 hash, u32 len} and one tail
  // offset. That offset either continues the chain - at the next descriptor, whose name sits after a 16-byte
  // id - or points at the UTF-16 name of the variable, which ends it. Both cases are claimed before the
  // decision, so the offset is relocated whether or not the chain continues.
  const walkDescriptor = (nameRel, depth) => {
    let p = nameRel + 16;
    for (let n = 0; ; n++) {
      if (n >= 16) throw new Error(`uvar expression descriptor at BHVT+${nameRel} has no {0,0} record terminator`);
      if (p + 8 > tailEndRel) throw new Error(`uvar expression descriptor at BHVT+${nameRel} runs past the tail`);
      if (buf.readUInt32LE(B + p) === 0 && buf.readUInt32LE(B + p + 4) === 0) break;
      p += 8;
    }
    const linkRel = p + 16; // {u32 hash, u32 len} at p+8, then the offset
    if (linkRel + 8 > tailEndRel) throw new Error(`uvar expression descriptor at BHVT+${nameRel}: link field at BHVT+${linkRel} is past the tail`);
    addPtr(B + linkRel, "expr.descriptor.link");
    const link = u64(B + linkRel);
    // The chain the corpus documents is the node's own table plus exactly one linked descriptor
    // (em002: node+0xb8 -> 547472, whose table's link -> 547552). The third object that link reaches
    // (GUID + "LogicNode") has no link field of its own - its UTF-16 name starts right after its four
    // records - so a deeper scan would run into the name text and claim a word that is not a pointer.
    // Reading further tables therefore needs new evidence, not a bigger loop.
    if (!link || depth >= 1) return;
    for (const cand of [link, link + 16]) {
      if (isAsciiName(cand)) {
        walkDescriptor(cand, depth + 1);
        return;
      }
    }
    // the chain ends at a name string: the offset is claimed, there is nothing further to relocate
  };
  // The expression of an expression-valued variable. The record's +32 is a tail offset to a node:
  //   +0x00 u64  the node's own slot array (itself + 0x20)          [pointer]
  //   +0x08 u64  the variable's value object                        [pointer]
  //   +0x10 u16  slot count, u16 ?, u32 ?
  //   +0x18 u64  0
  //   +0x20 ..   `count` slots of 32 B: {u64 type name, u64 property records, u64 0, u16 index, u16 kind, u32 0}
  // followed by the descriptor that walkDescriptor consumes. Every field above is a tail offset and the two
  // structural invariants (first word = own slot array, slot k carries index k) are checked, because a node
  // that does not satisfy them is a layout this walk does not know and must not be written.
  let expressions = 0;
  const walkExpr = (rel) => {
    const a = B + rel;
    if (u64(a) !== rel + 0x20) {
      throw new Error(`uvar expression at BHVT+${rel}: first word ${u64(a)} is not the node's own slot array (${rel + 0x20})`);
    }
    const slots = buf.readUInt16LE(a + 16);
    if (slots < 1 || slots > 32) throw new Error(`uvar expression at BHVT+${rel}: slot count ${slots} out of range`);
    addPtr(a, "expr.slots");
    addPtr(a + 8, "expr.value");
    for (let k = 0; k < slots; k++) {
      const s = a + 0x20 + 32 * k;
      const idx = buf.readUInt16LE(s + 24);
      if (idx !== k) throw new Error(`uvar expression node at BHVT+${rel}: slot ${k} carries index ${idx}`);
      if (u64(s + 16) !== 0) throw new Error(`uvar expression node at BHVT+${rel}: slot ${k} word +16 is ${u64(s + 16)}, not 0`);
      addPtr(s, `expr.slot${k}.name`);
      addPtr(s + 8, `expr.slot${k}.records`);
    }
    expressions++;
    const tableRel = rel + 0x20 + 32 * slots;
    if (!isAsciiName(tableRel)) {
      throw new Error(`uvar expression node at BHVT+${rel}: no ASCII type name at BHVT+${tableRel} (the descriptor does not follow the slot array)`);
    }
    walkDescriptor(tableRel, 0);
  };
  const walkUvar = (rel, depth) => {
    if (depth > 8) throw new Error("uvar nesting deeper than 8");
    const a = B + rel;
    if (seen.has(a)) return;
    seen.add(a);
    if (buf.readUInt32LE(a) !== 3 || buf.toString("latin1", a + 4, a + 8) !== "uvar") {
      throw new Error(`no uvar v3 header at BHVT+${rel}`);
    }
    headers++;
    for (const f of [8, 16, 24, 32]) addPtr(a + f, `uvar+${f}`);
    const data = u64(a + 16);
    const embeds = u64(a + 24);
    const hinfo = u64(a + 32);
    const nv = buf.readUInt16LE(a + 44);
    const ne = buf.readUInt16LE(a + 46);
    for (let i = 0; i < nv; i++) {
      const v = B + data + 48 * i;
      variables++;
      addPtr(v + 16, "var.name");
      addPtr(v + 24, "var.value");
      addPtr(v + 32, "var.expr");
      if (u64(v + 32) !== 0) walkExpr(u64(v + 32));
    }
    if (hinfo) for (const f of [0, 8, 16, 24]) addPtr(B + hinfo + f, `hinfo+${f}`);
    for (let i = 0; i < ne; i++) {
      addPtr(B + embeds + 8 * i, "embed");
      walkUvar(u64(B + embeds + 8 * i), depth + 1);
    }
  };
  walkUvar(u64(B + 128), 0);
  const listRel = u64(B + 136);
  const N = buf.readUInt32LE(B + listRel);
  for (let i = 0; i < N; i++) {
    addPtr(B + listRel + 4 + 8 * i, "uvar list");
    walkUvar(u64(B + listRel + 4 + 8 * i), 1);
  }

  // A "completeness" audit by value scanning was tried here and removed the same day: the tail's u64 slots are not
  // 8-aligned to any global phase (the uvar header's own pointers sit at 4 mod 8 while an expression node's sit at
  // 0 mod 8 relative to the same tailRel), so a scan has to step 4 and then the 4-mod-8 phase is full of straddling
  // u64s that merely look like offsets - the corpus rate is 140-384 per file against 2 real ones in em002
  // (probe3, 2026-11-07). Only a structure walk can prove the relocation set; a value scan cannot.
  return { ptrs: [...new Set(ptrs)].sort((x, y) => x - y), headers, variables, expressions, listCount: N };
}

export function parseFsm(buf) {
  if (buf.readUInt32LE(0) !== 43 || buf.toString("latin1", 4, 8) !== "mfs2") throw new Error("not a .motfsm2.43 (mfs2 v43) file");
  const B = Number(buf.readBigUInt64LE(0x10));
  if (buf.toString("latin1", B, B + 4) !== "BHVT") throw new Error("no BHVT block at the mfs2 offset");
  if (Number(buf.readBigUInt64LE(B + 8)) !== HEADER_BYTES) throw new Error("BHVT node table offset is not 152");
  for (const k of [0x38, 0x3c]) if (buf.readUInt32LE(k) !== 0) throw new Error(`mfs2 head word 0x${k.toString(16)} is not 0`);
  const u64 = (a) => Number(buf.readBigUInt64LE(a));
  const segRel = [];
  for (let i = 0; i < 12; i++) segRel.push(u64(B + 16 + i * 8));

  const { nodes, actionEx0, actionEx6, end } = readNodes(buf, B + HEADER_BYTES);
  for (let p = end; p < B + segRel[0]; p++) if (buf[p] !== 0) throw new Error(`nonzero byte after the action-ex tables at BHVT+${p - B}`);
  if (alignUp(end - B, 16) !== segRel[0]) throw new Error(`segment 0 at ${segRel[0]} is not the 16-aligned end of the node region (${end - B})`);

  const segments = [];
  for (let i = 0; i < 11; i++) {
    if (segRel[i + 1] - segRel[i] < 48 || (segRel[i + 1] - segRel[i]) % 16) throw new Error(`segment ${i} length invalid`);
    segments.push(Buffer.from(buf.subarray(B + segRel[i], B + segRel[i + 1])));
  }
  const poolRel = segRel[11];
  const poolCount = buf.readUInt32LE(B + poolRel);
  const pool = Buffer.from(buf.subarray(B + poolRel + 4, B + poolRel + 4 + 2 * poolCount));
  const tailRel = poolRel + 4 + 2 * poolCount;

  const linkAbs = u64(0x28);
  const mapAbs = u64(0x18);
  const dataAbs = u64(0x20);
  const mapCount = buf.readUInt32LE(0x30);
  const dataCount = buf.readUInt32LE(0x34);
  if (linkAbs % 16 || mapAbs !== linkAbs + 16) throw new Error("mfs2 link block / map placement unexpected");
  if (u64(linkAbs) !== linkAbs - B || u64(linkAbs + 8) !== 0) throw new Error("mfs2 link block is not {self, 0}");
  if (dataAbs !== alignUp(mapAbs + 8 * mapCount, 16)) throw new Error("mfs2 data block is not the 16-aligned map end");
  if (buf.length !== dataAbs + 36 * dataCount) throw new Error("mfs2 file length != data end");
  for (const k of [112, 120]) if (buf.readUInt32LE(B + u64(B + k)) !== 0) throw new Error(`BHVT+${k} target is not an empty count`);
  for (const k of [112, 120, 128, 136]) if (u64(B + k) < tailRel || u64(B + k) >= linkAbs - B) throw new Error(`BHVT+${k} does not point into the tail`);
  // BHVT+144 points inside segment 10, but not always at +64: em002's FSM (Dreadking Rathalos, 2026-11-07) has it
  // at seg10+128 while every FSM the writer had seen before sat at +64. The writer recomputes this pointer after
  // re-serialising the segments, so what it must preserve is the OFFSET, not the constant. Record it and reject only
  // values that fall outside segment 10 or are not 16-aligned.
  const off144 = u64(B + 144) - segRel[10];
  if (off144 < 48 || off144 >= segRel[11] - segRel[10] || off144 % 16) {
    throw new Error(`BHVT+144 is seg10+${off144}, outside segment 10 (length ${segRel[11] - segRel[10]}) or not 16-aligned`);
  }

  const tail = Buffer.from(buf.subarray(B + tailRel, linkAbs));
  const census = tailPointerCensus(buf, B, tailRel, linkAbs - B);
  const map = [];
  for (let i = 0; i < mapCount; i++) map.push([buf.readUInt32LE(mapAbs + 8 * i), buf.readUInt32LE(mapAbs + 8 * i + 4)]);
  for (let i = 1; i < map.length; i++) if (map[i][0] <= map[i - 1][0]) throw new Error("transition map is not strictly ascending");
  const data = Buffer.from(buf.subarray(dataAbs, dataAbs + 36 * dataCount));

  const model = {
    bhvtOffset: B,
    head: Buffer.from(buf.subarray(0, B)),
    header: Buffer.from(buf.subarray(B, B + HEADER_BYTES)),
    nodes,
    actionEx0,
    actionEx6,
    segments,
    pool,
    tail,
    tailPtrs: census.ptrs,
    tailInfo: { headers: census.headers, variables: census.variables, expressions: census.expressions, listCount: census.listCount },
    map,
    data,
    off144,
    orig: { segRel, tailRel, length: buf.length },
    edits: new Map(),
  };
  for (const [s, ex] of [[0, actionEx0], [6, actionEx6]]) {
    const objectCount = segments[s].readInt32LE(8);
    if (objectCount !== ex.length) throw new Error(`segment ${s} has ${objectCount} roots but ${ex.length} actionEx entries`);
  }
  return model;
}

// ---------------------------------------------------------------------------
// Editable RSZ segment (append instances; existing bytes keep their meaning)
// ---------------------------------------------------------------------------

class SegEdit {
  constructor(buf, dump) {
    this.buf = buf;
    this.dump = dump;
    this.parsed = parseRsz(buf, dump);
    if (!this.parsed.cursorOk) throw new Error("segment does not parse cleanly");
    const h = this.parsed.header;
    if (h.userdataCount !== 0) throw new Error("segments with a userdata table are not editable");
    if (h.instanceOffset !== 48 + 4 * h.objectCount) throw new Error("instanceOffset rule broken");
    this.objectCount = h.objectCount;
    this.instanceCount = h.instanceCount;
    this.roots = [...h.objectRoots];
    this.rootSet = new Set(this.roots);
    this.rootOrdinal = new Map(this.roots.map((r, i) => [r, i]));
    this.dataOffset = h.dataOffset;
    this.payloadEnd = h.cursor;
    this.appended = [];
  }

  inst(i) {
    return this.parsed.instances[i];
  }

  typeEntry(i) {
    const o = this.parsed.header.instanceOffset + 8 * i;
    return Buffer.from(this.buf.subarray(o, o + 8));
  }

  /** Index of the instance a new copy of `src` gets; `root` adds it to the object table. */
  append(src, { root, remap, patch }) {
    const index = this.instanceCount + this.appended.length;
    this.appended.push({ src, root, remap: remap ?? new Map(), patch: patch ?? null, index });
    if (root) {
      this.roots.push(index);
      this.rootOrdinal.set(index, this.roots.length - 1);
    }
    return index;
  }

  /** Deep copy of instance `src`: nested non-root instances it references are copied first. */
  cloneDeep(src, { root, patch } = {}, depth = 0) {
    if (depth > 16) throw new Error("instance nesting deeper than 16");
    const inst = this.inst(src);
    if (!inst || !inst.inlineData) throw new Error(`instance ${src} has no inline data`);
    const remap = new Map();
    for (const v of Object.values(inst.fields)) {
      for (const x of Array.isArray(v) ? v : [v]) {
        if (typeof x !== "number" || x <= 0 || x >= this.instanceCount || remap.has(x)) continue;
        if (this.rootSet.has(x)) continue;
        if (this.isObjectRef(inst, x)) remap.set(x, this.cloneDeep(x, { root: false, patch }, depth + 1));
      }
    }
    return this.append(src, { root, remap, patch });
  }

  isObjectRef(inst, value) {
    const cls = classLayout(this.dump, inst.typeHash, parseInt(inst.crc, 16));
    for (const f of cls.fields) {
      if (f.type !== "Object" && f.type !== "UserData") continue;
      const v = inst.fields[f.name];
      if (v === value || (Array.isArray(v) && v.includes(value))) return true;
    }
    return false;
  }

  build() {
    if (!this.appended.length) return this.buf;
    const objectCount = this.roots.length;
    const instanceCount = this.instanceCount + this.appended.length;
    const instanceOffset = 48 + 4 * objectCount;
    const dataOffset = alignUp(instanceOffset + 8 * instanceCount, 16);
    const oldLen = this.payloadEnd - this.dataOffset;
    let room = 0;
    for (const a of this.appended) {
      const inst = this.inst(a.src);
      const next = this.parsed.instances.find((x) => x.index > a.src && x.inlineData);
      const end = next ? next.offset : this.payloadEnd;
      room += end - inst.offset + 16 * 64;
    }
    const out = Buffer.alloc(dataOffset + oldLen + room + 16);
    this.buf.copy(out, 0, 0, 48);
    out.writeInt32LE(objectCount, 8);
    out.writeInt32LE(instanceCount, 12);
    out.writeBigUInt64LE(BigInt(instanceOffset), 24);
    out.writeBigUInt64LE(BigInt(dataOffset), 32);
    out.writeBigUInt64LE(BigInt(dataOffset), 40);
    this.roots.forEach((r, i) => out.writeInt32LE(r, 48 + 4 * i));
    this.buf.copy(out, instanceOffset, this.parsed.header.instanceOffset, this.parsed.header.instanceOffset + 8 * this.instanceCount);
    this.appended.forEach((a, k) => this.typeEntry(a.src).copy(out, instanceOffset + 8 * (this.instanceCount + k)));
    this.buf.copy(out, dataOffset, this.dataOffset, this.payloadEnd);
    let cursor = dataOffset + oldLen;
    for (const a of this.appended) {
      const inst = this.inst(a.src);
      const cls = classLayout(this.dump, inst.typeHash, parseInt(inst.crc, 16));
      const r = relocateInstance(this.buf, inst.offset, cls, out, cursor, ({ field, index, dstPos }) => {
        if (field.type === "Object" || field.type === "UserData") {
          const v = out.readUInt32LE(dstPos);
          if (a.remap.has(v)) out.writeUInt32LE(a.remap.get(v), dstPos);
          return;
        }
        if (a.patch && index === null) {
          // `inst` is the SOURCE instance, so a patch can decide by class and by source index (the pair
          // rewrite in cloneSubtree needs it: which field the engine reads depends on _PlayType).
          const nv = a.patch(field, inst.fields, inst);
          if (nv !== undefined) writePatch(out, dstPos, field, nv);
        }
      });
      cursor = r.dstEnd;
    }
    return out.subarray(0, alignUp(cursor, 16));
  }
}

const PATCH_WRITERS = {
  Bool: (b, o, v) => b.writeUInt8(v ? 1 : 0, o),
  U8: (b, o, v) => b.writeUInt8(v, o),
  S8: (b, o, v) => b.writeInt8(v, o),
  U16: (b, o, v) => b.writeUInt16LE(v, o),
  S16: (b, o, v) => b.writeInt16LE(v, o),
  U32: (b, o, v) => b.writeUInt32LE(v >>> 0, o),
  S32: (b, o, v) => b.writeInt32LE(v | 0, o),
};

function writePatch(buf, off, field, value) {
  const w = PATCH_WRITERS[field.type];
  if (!w) throw new Error(`patch of ${field.name} (${field.type}) unsupported`);
  w(buf, off, value);
}

function seg(model, i, dump) {
  if (!model.edits.has(i)) model.edits.set(i, new SegEdit(model.segments[i], dump));
  return model.edits.get(i);
}

// ---------------------------------------------------------------------------
// Tree helpers
// ---------------------------------------------------------------------------

export function fsmTree(nodes) {
  const byKey = new Map(nodes.map((n) => [nkey(n.id, n.exId), n]));
  const parentOf = new Map();
  for (const n of nodes) {
    n.children.forEach((c, i) => {
      const t = byKey.get(nkey(c, n.childrenEx[i]));
      if (t) parentOf.set(t, n);
    });
  }
  const names = (n) => {
    const a = [];
    for (let x = n; x && x.index !== 0; x = parentOf.get(x)) a.unshift(x.name);
    return a;
  };
  return {
    byKey,
    parentOf,
    pathOf: (n) => names(n).join("/"),
    dotPathOf: (n) => names(n).join("."),
  };
}

export function nodeNames(model) {
  const B = model.pool;
  const count = B.length / 2;
  for (const n of model.nodes) {
    let s = "";
    for (let c = n.nameOffset; c < count; c++) {
      const ch = B.readUInt16LE(2 * c);
      if (ch === 0) break;
      s += String.fromCharCode(ch);
    }
    n.name = s;
  }
  return model.nodes;
}

/** Root action instance for a node's (id, ex) action reference: { seg, root (instance), ordinal }. */
export function actionIndex(model, dump) {
  const idx = new Map();
  for (const [s, ex] of [[0, model.actionEx0], [6, model.actionEx6]]) {
    const e = seg(model, s, dump);
    e.roots.forEach((r, j) => {
      if (j >= ex.length) return;
      const inst = e.inst(r);
      const k = Object.keys(inst.fields).find((f) => /^v\d+_ID$/.test(f));
      if (!k) throw new Error(`seg${s} root ${r} (${inst.className}) has no v*_ID field`);
      const key = nkey(inst.fields[k], ex[j]);
      if (idx.has(key)) throw new Error(`duplicate action key ${key}`);
      idx.set(key, { seg: s, root: r, ordinal: j, id: inst.fields[k] >>> 0, className: inst.className });
    });
  }
  return idx;
}

// ---------------------------------------------------------------------------
// Clone a subtree
// ---------------------------------------------------------------------------

/**
 * Clone the node at `srcPath` (slash-joined below root, e.g. "Attack/SomerSault") with every
 * descendant, as a new child `newName` of the same parent.
 * opts: { dump, motions: [{ from: [bank, motion], to: [bank, motion] }] }
 *   - every cloned node gets a fresh unique id (exId 0); refs inside the subtree follow,
 *     refs to nodes outside stay;
 *   - every action / condition / selector instance is deep-copied (new roots; actions keep
 *     their v*_ID and get the next free actionEx for that id);
 *   - every copied instance whose (…BankID, …MotionID) pair equals a `from` gets `to`;
 *   - when a copied action instance's `_PlayType` makes the engine read the `_MotInfo` chain (1..15, 21)
 *     and no chain MotID carries `from` while the inline v3/v4 pair does, every MotID leaf reachable
 *     from `_MotInfo` gets `to` (playmotion-write.mjs). Without that, the rewrite lands in a field the
 *     engine never reads and the clone keeps playing the host motion -- the dead write;
 *     `motions[i].chain[]` records each such decision (seg, root, playType, slots) for the caller;
 *   - transition ids are fresh (max + 1 …) and mapped to the source's transition data;
 *   - the parent gets the clone appended to its child list with a copy of the source's
 *     child condition.
 */
export function cloneSubtree(model, srcPath, newName, opts) {
  const { dump } = opts;
  // `path` (optional) restricts a motion entry to the actions of that one source node. Without it an entry
  // applies to every copied action whose (BankID, MotionID) pair equals `from` -- which silently merges two
  // phases whose donor states happen to play the same motion (Attack/SomerSault/Phase03 and /Phase04 both
  // carry [100,138]), so a six-phase chain could not give them different slots.
  const motions = (opts.motions ?? []).map((m) => ({ from: m.from.map((v) => v >>> 0), to: m.to.map((v) => v >>> 0), hits: 0, path: m.path }));
  nodeNames(model);
  const nodes = model.nodes;
  const { byKey, parentOf, pathOf, dotPathOf } = fsmTree(nodes);
  const src = nodes.find((n) => pathOf(n) === srcPath);
  if (!src) throw new Error(`no node at ${srcPath}`);
  const parent = parentOf.get(src);
  if (!parent) throw new Error("cannot clone the root");
  if (parent.children.some((c, i) => byKey.get(nkey(c, parent.childrenEx[i]))?.name === newName)) {
    throw new Error(`${pathOf(parent)} already has a child named ${newName}`);
  }

  const order = [];
  (function walk(n) {
    order.push(n);
    n.children.forEach((c, i) => {
      const t = byKey.get(nkey(c, n.childrenEx[i]));
      if (!t) throw new Error(`dangling child of ${pathOf(n)}`);
      walk(t);
    });
  })(src);
  const inSub = new Set(order);
  for (const n of order) {
    if (n.selectorCallers.length) throw new Error(`${pathOf(n)} has selector callers; unsupported`);
    for (const ev of [...n.transitionEvents, ...n.startEvents]) if (ev.length) throw new Error(`${pathOf(n)} has transition events; unsupported`);
  }

  // fresh node ids, deterministic per new path
  const usedIds = new Set(nodes.map((n) => n.id >>> 0));
  const newDot = new Map();
  const parentDot = dotPathOf(parent);
  for (const n of order) {
    const rel = n === src ? [] : dotPathOf(n).slice(dotPathOf(src).length + 1).split(".");
    newDot.set(n, [parentDot, newName, ...rel].filter((x) => x !== "").join("."));
  }
  const freshId = (dot) => {
    let h = murmur3_32(utf16le("gu-port-clone:" + dot));
    while (usedIds.has(h) || h === 0 || h === NONE) h = (h + 1) >>> 0;
    usedIds.add(h);
    return h;
  };
  const copyOf = new Map();
  for (const n of order) {
    copyOf.set(n, {
      ...structuredClone({ ...n, name: undefined }),
      name: n === src ? newName : n.name,
      id: freshId(newDot.get(n)),
      exId: 0,
    });
  }
  // State/start/all-state edges name their target by id among the siblings (stored exId is 0), the children list is exact
  // (id, exId). A donor whose phases carry exId != 0 (e.g. Move/DashCombat, exId 2; its (id,0) belongs to
  // Attack/TripleDashAttackFirstNoEnd) therefore made the exact-key remap miss and left the clone's edges pointing at the
  // foreign same-named node (S-D T4Fsm audit 2026-10-31, 8 refs for Move/GuRathRun). `scope` = the nodes an edge may name.
  const refRemap = (ids, exs, scope) => {
    for (let i = 0; i < ids.length; i++) {
      const t = byKey.get(nkey(ids[i], exs[i]));
      if (t && inSub.has(t)) {
        ids[i] = copyOf.get(t).id;
        exs[i] = 0;
        continue;
      }
      if (!scope) continue;
      const hit = scope.filter((x) => x && (x.id >>> 0) === (ids[i] >>> 0));
      if (hit.length === 1 && inSub.has(hit[0])) {
        ids[i] = copyOf.get(hit[0]).id;
        exs[i] = 0;
      }
    }
  };
  const childrenOf = (p) => p.children.map((cid, i) => byKey.get(nkey(cid, p.childrenEx[i])));
  for (const n of order) {
    const c = copyOf.get(n);
    const p = n === src ? parent : parentOf.get(n);
    const pc = copyOf.get(p) ?? p;
    c.parent = pc.id;
    c.parentEx = pc.exId;
    refRemap(c.children, c.childrenEx);
    const sibs = childrenOf(p);                         // targets of state/allState edges
    const own = childrenOf(n);                          // targets of startStates
    refRemap(c.states, c.statesEx, sibs);
    refRemap(c.startStates, c.startStatesEx, own);
    if (c.allStates) refRemap(c.allStates, c.allStatesEx, sibs);
    if (c.attr & 0x20) {
      c.nameHash = nameHash(c.name);
      c.fullNameHash = fullNameHash(newDot.get(n));
    }
  }

  // name pool: append the new name, pad so the pool grows by a multiple of 8 chars
  // (keeps every tail structure on its original 16-byte residue)
  const before = model.pool.length / 2;
  const add = Buffer.concat([utf16le(newName), Buffer.alloc(2)]);
  const grow = alignUp(add.length / 2, 8);
  model.pool = Buffer.concat([model.pool, add, Buffer.alloc(2 * grow - add.length)]);
  copyOf.get(src).nameOffset = before;

  // RSZ copies.
  // The pair rewrite has two halves. The first is the original rule and stays byte-identical: every
  // copied instance whose (…BankID, …MotionID) pair equals a `from` gets `to`. The second half is the
  // dead-write repair (2026-11-08): when the cloned action instance reads the _MotInfo chain
  // (_PlayType 1..15/21) and the plan's pair sits only in the inline v3_BankID/v4_MotionID that the
  // engine never reads for those types, the first rule rewrites an invisible field and the clone keeps
  // playing the host motion (em046_00 plan:344/345 did exactly that). playmotion-write.mjs decides the
  // engine-visible field family; when the chain has to be completed, EVERY MotID leaf reachable from
  // _MotInfo gets `to` -- both LeftRight sides, every IdleType slot, every sequence entry.
  // `hitCounted` keeps `motions[i].hits` a per-instance count (as the old per-field counter did) and
  // `motions[i].chain[]` records the chain decisions for the caller's log.
  const hitCounted = new Set();
  const countHit = (mi, inst) => {
    const k = `${mi}:${inst.index}`;
    if (hitCounted.has(k)) return;
    hitCounted.add(k);
    motions[mi].hits++;
  };
  const patchFor = (segEdit, root, segIdx, nodePath) => {
    const chainExtra = new Map();          // `${srcInstance}:${field}` -> { value, mi }
    for (let mi = 0; mi < motions.length; mi++) {
      const m = motions[mi];
      if (m.path !== undefined && m.path !== nodePath) continue;
      const plan = planWrites(segEdit.parsed, dump, root, { pairs: [m.from], to: m.to });
      if (plan.why !== "chain-complete" && plan.why !== "inline-no-chain") continue;
      if (plan.why === "chain-complete") {
        for (const w of plan.writes) {
          const k = `${w.instance}:${w.field}`;
          if (!chainExtra.has(k)) chainExtra.set(k, { value: w.value, mi });
        }
      }
      // `inline-no-chain` = the engine reads a chain that HAS no MotID leaf, so there is nothing to write into;
      // recorded so the caller can warn instead of shipping a silent dead write (0 such instance in the fleet).
      m.chain = [...(m.chain ?? []), {
        seg: segIdx, root, playType: plan.playType, motInfo: plan.motInfo,
        from: m.from.join(":"), to: m.to.join(":"), why: plan.why,
        slots: plan.chain.map((s) => `${s.label}=${s.bank}:${s.mot}`),
      }];
    }
    return (field, fields, inst) => {
      const name = field.name;
      const bankKey = Object.keys(fields).find((k) => /BankID$/.test(k));
      const motKey = Object.keys(fields).find((k) => /MotionID$/.test(k));
      if (bankKey && motKey) {
        const pair = [fields[bankKey] >>> 0, fields[motKey] >>> 0];
        const mi = motions.findIndex((x) => (x.path === undefined || x.path === nodePath) && x.from[0] === pair[0] && x.from[1] === pair[1]);
        if (mi >= 0) {
          if (name === bankKey) { countHit(mi, inst); return motions[mi].to[0]; }
          if (name === motKey) { countHit(mi, inst); return motions[mi].to[1]; }
        }
      }
      const extra = chainExtra.get(`${inst.index}:${name}`);
      if (extra) { countHit(extra.mi, inst); return extra.value; }
      return undefined;
    };
  };
  const aidx = actionIndex(model, dump);
  const maxEx = new Map();
  for (const v of aidx.values()) maxEx.set(v.id, Math.max(maxEx.get(v.id) ?? -1, exOf(model, v)));
  const actionsOut = [];
  for (const n of order) {
    const c = copyOf.get(n);
    for (let i = 0; i < c.actions.length; i++) {
      const ref = aidx.get(nkey(c.actions[i], c.actionsEx[i]));
      if (!ref) throw new Error(`${pathOf(n)} action ${c.actions[i]}:${c.actionsEx[i]} does not resolve`);
      const e = seg(model, ref.seg, dump);
      const newRoot = e.cloneDeep(ref.root, { root: true, patch: patchFor(e, ref.root, ref.seg, pathOf(n)) });
      const ex = (maxEx.get(ref.id) ?? -1) + 1;
      maxEx.set(ref.id, ex);
      (ref.seg === 0 ? model.actionEx0 : model.actionEx6).push(ex);
      c.actionsEx[i] = ex;
      actionsOut.push({ node: newDot.get(n), className: ref.className, seg: ref.seg, srcRoot: ref.root, newRoot, id: ref.id, ex });
    }
  }
  const condOut = [];
  const copyCond = (v) => {
    if ((v >>> 0) === NONE) return v;
    const shared = (v & 0x40000000) !== 0;
    const s = shared ? 8 : 3;
    const e = seg(model, s, dump);
    const ord = v & 0x3fffffff;
    if (ord >= e.objectCount) throw new Error(`condition ${v} beyond seg${s} roots`);
    const r = e.cloneDeep(e.roots[ord], { root: true });
    const nord = e.rootOrdinal.get(r);
    condOut.push({ seg: s, from: ord, to: nord, className: e.inst(e.roots[ord]).className });
    return ((shared ? 0x40000000 : 0) | nord) >>> 0;
  };
  for (const n of order) {
    const c = copyOf.get(n);
    c.childConditions = c.childConditions.map(copyCond);
    c.stateConditions = c.stateConditions.map(copyCond);
    c.startConditions = c.startConditions.map(copyCond);
    c.selectorCallerCondition = copyCond(c.selectorCallerCondition);
    if (c.allTransitions) c.allTransitions = c.allTransitions.map(copyCond);
    if ((c.selector >>> 0) !== NONE) {
      const e = seg(model, 1, dump);
      if (c.selector >= e.objectCount) throw new Error(`selector ${c.selector} beyond seg1 roots`);
      c.selector = e.rootOrdinal.get(e.cloneDeep(e.roots[c.selector], { root: true }));
    }
  }

  // transition ids
  const mapIdx = new Map(model.map);
  let maxTid = Math.max(...model.map.map((m) => m[0]));
  const tidOut = [];
  const freshTid = (t) => {
    if ((t >>> 0) === NONE || t === 0) return t;
    if (!mapIdx.has(t >>> 0)) throw new Error(`transition id ${t} is not in the mfs2 map`);
    const nt = ++maxTid;
    model.map.push([nt, mapIdx.get(t >>> 0)]);
    tidOut.push([t >>> 0, nt]);
    return nt;
  };
  for (const n of order) {
    const c = copyOf.get(n);
    c.transitionIds = c.transitionIds.map(freshTid);
    if (c.allTransitionIds) c.allTransitionIds = c.allTransitionIds.map(freshTid);
  }

  // parent entry + commit
  const at = parent.children.findIndex((cid, i) => byKey.get(nkey(cid, parent.childrenEx[i])) === src);
  parent.children.push(copyOf.get(src).id);
  parent.childrenEx.push(0);
  parent.childConditions.push(copyCond(parent.childConditions[at]));
  for (const n of order) {
    const c = copyOf.get(n);
    c.index = nodes.length;
    nodes.push(c);
  }
  return {
    src: srcPath,
    newPath: `${pathOf(parent)}/${newName}`,
    nodes: order.map((n) => ({ path: newDot.get(n), id: copyOf.get(n).id, from: `${n.id}:${n.exId}` })),
    actions: actionsOut,
    conditions: condOut,
    transitions: tidOut,
    // `hits` (bank fields rewritten) is filled in when serializeFsm builds the segments
    motions,
  };
}

/**
 * Build a clean N-phase linear motion chain under the same parent as `donorPath` (e.g. "Attack/SomerSault"),
 * stripping all donor physics/ground-check/stance side effects (`EnemyGroundCheck`, `EnemyPosAccelSet`,
 * `EnemySafeLanding`, `EnemyOffStanceStageCollisionSetting`, `EnemyCalcBlendRatioFromAngle`, stray stance).
 *
 * Each phase plays one inline `_PlayType === 0` `EnemyPlayMotion` (syncing both `v3_BankID`/`v4_MotionID`
 * and nested `_MotInfo` `MotID` leaves) and transitions solely on `EnemyMotionEnd` (`Phase00 -> ... -> End`).
 *
 * opts: {
 *   dump,
 *   phases: [{ bank, motion, name?, stance? }, ...],
 *   groundStanceOnFirstAndLast?: boolean (default true: adds EnemyStanceSet(stance_param=0) on first & last phase)
 * }
 */
export function buildCleanMotionChain(model, donorPath, newName, opts) {
  const { dump, phases, groundStanceOnFirstAndLast = true, turnPhaseDonor = null } = opts ?? {};
  if (!dump) throw new Error("buildCleanMotionChain requires RSZ dump");
  if (!Array.isArray(phases) || phases.length === 0) throw new Error("buildCleanMotionChain requires non-empty phases[]");
  for (let i = 0; i < phases.length; i++) {
    const p = phases[i];
    if (!p || !Number.isSafeInteger(p.bank) || p.bank < 0 || !Number.isSafeInteger(p.motion) || p.motion < 0) {
      throw new Error(`phase[${i}] requires non-negative integer bank and motion`);
    }
  }
  nodeNames(model);
  const nodes = model.nodes;
  const { byKey, parentOf, pathOf, dotPathOf } = fsmTree(nodes);
  const src = nodes.find((n) => pathOf(n) === donorPath);
  if (!src) throw new Error(`no donor node at ${donorPath}`);
  const parent = parentOf.get(src);
  if (!parent) throw new Error("cannot build sibling of the root");
  if (parent.children.some((c, i) => byKey.get(nkey(c, parent.childrenEx[i]))?.name === newName)) {
    throw new Error(`${pathOf(parent)} already has a child named ${newName}`);
  }

  const srcKids = src.children.map((cid, i) => byKey.get(nkey(cid, src.childrenEx[i]))).filter(Boolean);
  const tplInit = srcKids.find((k) => k.name === "Init");
  const tplEnd = srcKids.find((k) => k.name === "End");
  if (!tplInit || !tplEnd) throw new Error(`${donorPath} must have Init and End children`);

  const aidx = actionIndex(model, dump);
  const condClassOf = (v) => {
    const u = v >>> 0;
    if (u === NONE) return null;
    const s = (u & 0x40000000) !== 0 ? 8 : 3;
    const e = seg(model, s, dump);
    const ord = u & 0x3fffffff;
    if (ord >= e.objectCount) throw new Error(`condition ${u} beyond seg${s} roots`);
    return e.inst(e.roots[ord]).className;
  };

  // Discover clean inline (_PlayType === 0) EnemyPlayMotion action, EnemyMotionEnd condition, and EnemyStanceSet action.
  let tplPhaseNode = null;
  let tplMotionRef = null;
  let tplMotionEndCond = null;
  let tplMotionEndTid = null;
  let tplMotionEndAttr = 0;
  let tplStanceRef = null;
  for (const k of srcKids) {
    if (!/^Phase/.test(k.name)) continue;
    for (let i = 0; i < k.actions.length; i++) {
      const ref = aidx.get(nkey(k.actions[i], k.actionsEx[i]));
      if (!ref) continue;
      const e = seg(model, ref.seg, dump);
      const inst = e.inst(ref.root);
      if (!tplStanceRef && inst.className === "snow.enemy.fsm.action.EnemyStanceSet") {
        tplStanceRef = ref;
      }
      if (!tplMotionRef && inst.className === "snow.enemy.fsm.action.EnemyPlayMotion" && inst.fields._PlayType === 0) {
        const edgeIdx = k.stateConditions.findIndex((c) => condClassOf(c) === "snow.enemy.fsm.condition.EnemyMotionEnd");
        if (edgeIdx >= 0) {
          tplPhaseNode = k;
          tplMotionRef = ref;
          tplMotionEndCond = k.stateConditions[edgeIdx] >>> 0;
          tplMotionEndTid = k.transitionIds[edgeIdx] >>> 0;
          tplMotionEndAttr = k.transitionAttrs[edgeIdx] >>> 0;
        }
      }
    }
  }
  if (!tplPhaseNode || !tplMotionRef || tplMotionEndCond === null) {
    throw new Error(`${donorPath} has no Phase with _PlayType===0 EnemyPlayMotion and EnemyMotionEnd transition`);
  }

  const turnOffset = turnPhaseDonor ? 1 : 0;
  const resolvedPhases = phases.map((p, i) => {
    const defaultStance = groundStanceOnFirstAndLast && (i === 0 || i === phases.length - 1) ? 0 : null;
    const stance = p.stance !== undefined ? p.stance : defaultStance;
    const name = p.name ?? `Phase${String(i + turnOffset).padStart(2, "0")}`;
    return { bank: p.bank >>> 0, motion: p.motion >>> 0, stance, name };
  });
  if (new Set(resolvedPhases.map((p) => p.name)).size !== resolvedPhases.length) {
    throw new Error("duplicate phase names in buildCleanMotionChain");
  }
  if (resolvedPhases.some((p) => p.stance !== null) && !tplStanceRef) {
    throw new Error(`${donorPath} has no EnemyStanceSet template action`);
  }

  // Name pool helper: reuse existing pool offset if an identical name already exists, else append 16B-aligned.
  const existingNameOff = new Map();
  for (const n of nodes) {
    if (n.name && !existingNameOff.has(n.name)) existingNameOff.set(n.name, n.nameOffset);
  }
  const ensurePoolName = (name) => {
    if (existingNameOff.has(name)) return existingNameOff.get(name);
    const off = model.pool.length / 2;
    const add = Buffer.concat([utf16le(name), Buffer.alloc(2)]);
    const grow = alignUp(add.length / 2, 8);
    model.pool = Buffer.concat([model.pool, add, Buffer.alloc(2 * grow - add.length)]);
    existingNameOff.set(name, off);
    return off;
  };

  const usedIds = new Set(nodes.map((n) => n.id >>> 0));
  const freshId = (dot) => {
    let h = murmur3_32(utf16le("gu-port-clean:" + dot));
    while (usedIds.has(h) || h === 0 || h === NONE) h = (h + 1) >>> 0;
    usedIds.add(h);
    return h;
  };

  const parentDot = dotPathOf(parent);
  const rootDot = [parentDot, newName].filter((x) => x !== "").join(".");
  const maxEx = new Map();
  for (const v of aidx.values()) maxEx.set(v.id, Math.max(maxEx.get(v.id) ?? -1, exOf(model, v)));
  const actionsOut = [];
  const cloneAction = (ref, nodeDot, patch) => {
    const e = seg(model, ref.seg, dump);
    const newRoot = e.cloneDeep(ref.root, { root: true, patch });
    const ex = (maxEx.get(ref.id) ?? -1) + 1;
    maxEx.set(ref.id, ex);
    (ref.seg === 0 ? model.actionEx0 : model.actionEx6).push(ex);
    actionsOut.push({ node: nodeDot, className: ref.className, seg: ref.seg, srcRoot: ref.root, newRoot, id: ref.id, ex });
    return { id: ref.id, ex };
  };

  const condOut = [];
  const copyCond = (v) => {
    const u = v >>> 0;
    if (u === NONE) return u;
    const shared = (u & 0x40000000) !== 0;
    const s = shared ? 8 : 3;
    const e = seg(model, s, dump);
    const ord = u & 0x3fffffff;
    if (ord >= e.objectCount) throw new Error(`condition ${u} beyond seg${s} roots`);
    const r = e.cloneDeep(e.roots[ord], { root: true });
    const nord = e.rootOrdinal.get(r);
    condOut.push({ seg: s, from: ord, to: nord, className: e.inst(e.roots[ord]).className });
    return ((shared ? 0x40000000 : 0) | nord) >>> 0;
  };

  const mapIdx = new Map(model.map);
  let maxTid = Math.max(...model.map.map((m) => m[0]));
  const tidOut = [];
  const freshTid = (t) => {
    const u = t >>> 0;
    if (u === NONE || u === 0) return u;
    if (!mapIdx.has(u)) throw new Error(`transition id ${u} is not in the mfs2 map`);
    const nt = ++maxTid;
    model.map.push([nt, mapIdx.get(u)]);
    tidOut.push([u, nt]);
    return nt;
  };

  const makeNode = (base, name, dot, parentNode) => {
    const c = structuredClone({ ...base, name: undefined });
    c.name = name;
    c.id = freshId(dot);
    c.exId = 0;
    c.nameOffset = ensurePoolName(name);
    c.parent = parentNode.id;
    c.parentEx = parentNode.exId;
    c.children = [];
    c.childrenEx = [];
    c.childConditions = [];
    c.selector = NONE;
    c.selectorCallers = [];
    c.selectorCallerCondition = NONE;
    c.actions = [];
    c.actionsEx = [];
    c.transitionEvents = [];
    c.states = [];
    c.stateConditions = [];
    c.transitionIds = [];
    c.transitionAttrs = [];
    c.statesEx = [];
    c.startEvents = [];
    c.startStates = [];
    c.startConditions = [];
    c.startStatesEx = [];
    if ((c.attr & 4) === 0) {
      c.allStates = [];
      c.allTransitions = [];
      c.allTransitionIds = [];
      c.allStatesEx = [];
      c.allTransitionAttrs = [];
    }
    if (c.attr & 0x20) {
      c.nameHash = nameHash(name);
      c.fullNameHash = fullNameHash(dot);
    }
    return c;
  };

  const root = makeNode(src, newName, rootDot, parent);
  if ((src.selector >>> 0) !== NONE) {
    const e = seg(model, 1, dump);
    if (src.selector >= e.objectCount) throw new Error(`selector ${src.selector} beyond seg1 roots`);
    root.selector = e.rootOrdinal.get(e.cloneDeep(e.roots[src.selector], { root: true }));
  }

  const initDot = `${rootDot}.Init`;
  const endDot = `${rootDot}.End`;
  const initNode = makeNode(tplInit, "Init", initDot, root);
  const endNode = makeNode(tplEnd, "End", endDot, root);

  for (let i = 0; i < tplInit.actions.length; i++) {
    const ref = aidx.get(nkey(tplInit.actions[i], tplInit.actionsEx[i]));
    if (!ref) throw new Error(`${pathOf(tplInit)} action ${tplInit.actions[i]}:${tplInit.actionsEx[i]} unresolved`);
    const cloned = cloneAction(ref, initDot);
    initNode.actions.push(cloned.id);
    initNode.actionsEx.push(cloned.ex);
  }
  for (let i = 0; i < tplEnd.actions.length; i++) {
    const ref = aidx.get(nkey(tplEnd.actions[i], tplEnd.actionsEx[i]));
    if (!ref) throw new Error(`${pathOf(tplEnd)} action ${tplEnd.actions[i]}:${tplEnd.actionsEx[i]} unresolved`);
    const patch = /EnemyActionEndNotify$/.test(ref.className)
      ? (field) => (field.name === "_NoFwFlag" || field.name === "_MotionStopFlag" ? false : undefined)
      : undefined;
    const cloned = cloneAction(ref, endDot, patch);
    endNode.actions.push(cloned.id);
    endNode.actionsEx.push(cloned.ex);
  }

  const phaseNodes = resolvedPhases.map((p) => makeNode(tplPhaseNode, p.name, `${rootDot}.${p.name}`, root));

  let turnNode = null;
  if (turnPhaseDonor) {
    const tplTurn = nodes.find((n) => pathOf(n) === turnPhaseDonor);
    if (!tplTurn) throw new Error(`turnPhaseDonor not found: ${turnPhaseDonor}`);
    const FORBIDDEN_TURN = new Set([
      "snow.enemy.fsm.action.EnemyOffStanceStageCollisionSetting",
      "snow.enemy.fsm.action.EnemySafeLanding",
      "snow.enemy.fsm.action.EnemyPosAccelSet",
    ]);
    const turnDot = `${rootDot}.Phase00`;
    turnNode = makeNode(tplTurn, "Phase00", turnDot, root);
    for (let i = 0; i < tplTurn.actions.length; i++) {
      const ref = aidx.get(nkey(tplTurn.actions[i], tplTurn.actionsEx[i]));
      if (!ref) throw new Error(`${turnPhaseDonor} action ${tplTurn.actions[i]}:${tplTurn.actionsEx[i]} unresolved`);
      if (FORBIDDEN_TURN.has(ref.className)) throw new Error(`${turnPhaseDonor} contains forbidden action ${ref.className}`);
      const cloned = cloneAction(ref, turnDot);
      turnNode.actions.push(cloned.id);
      turnNode.actionsEx.push(cloned.ex);
    }
    turnNode.transitionEvents = [[]];
    turnNode.states = [phaseNodes[0].id];
    turnNode.stateConditions = [copyCond(tplMotionEndCond)];
    turnNode.transitionIds = [freshTid(tplMotionEndTid)];
    turnNode.transitionAttrs = [tplMotionEndAttr];
    turnNode.statesEx = [0];
  }

  // Wire Init -> first phase (turnNode if present, else phaseNodes[0])
  const initTid = tplInit.transitionIds[0] ?? 0;
  const initAttr = tplInit.transitionAttrs[0] ?? 0;
  initNode.transitionEvents = [[]];
  initNode.states = [(turnNode ?? phaseNodes[0]).id];
  initNode.stateConditions = [NONE];
  initNode.transitionIds = [freshTid(initTid)];
  initNode.transitionAttrs = [initAttr];
  initNode.statesEx = [0];

  // Populate actions and linear EnemyMotionEnd transitions on every Phase
  for (let i = 0; i < resolvedPhases.length; i++) {
    const p = resolvedPhases[i];
    const pn = phaseNodes[i];
    const pdot = `${rootDot}.${p.name}`;
    if (p.stance !== null) {
      const st = cloneAction(tplStanceRef, pdot, (field) => (field.name === "stance_param" ? p.stance : undefined));
      pn.actions.push(st.id);
      pn.actionsEx.push(st.ex);
    }
    const mot = cloneAction(tplMotionRef, pdot, (field) => {
      if (/BankID$/.test(field.name)) return p.bank;
      if (/MotionID$/.test(field.name)) return p.motion;
      return undefined;
    });
    pn.actions.push(mot.id);
    pn.actionsEx.push(mot.ex);

    const nextNode = i + 1 < phaseNodes.length ? phaseNodes[i + 1] : endNode;
    pn.transitionEvents = [[]];
    pn.states = [nextNode.id];
    pn.stateConditions = [copyCond(tplMotionEndCond)];
    pn.transitionIds = [freshTid(tplMotionEndTid)];
    pn.transitionAttrs = [tplMotionEndAttr];
    pn.statesEx = [0];
  }

  // Wire root children + startStates
  const allKids = turnNode ? [initNode, endNode, turnNode, ...phaseNodes] : [initNode, endNode, ...phaseNodes];
  root.children = allKids.map((k) => k.id);
  root.childrenEx = allKids.map(() => 0);
  root.childConditions = allKids.map(() => NONE);
  root.startEvents = [[]];
  root.startStates = [initNode.id];
  root.startConditions = [NONE];
  root.startStatesEx = [0];

  const at = parent.children.findIndex((cid, i) => byKey.get(nkey(cid, parent.childrenEx[i])) === src);
  parent.children.push(root.id);
  parent.childrenEx.push(0);
  parent.childConditions.push(copyCond(parent.childConditions[at]));

  const created = [root, ...allKids];
  for (const c of created) {
    c.index = nodes.length;
    nodes.push(c);
  }
  return {
    donor: donorPath,
    newPath: `${pathOf(parent)}/${newName}`,
    nodes: created.map((c) => ({ path: c === root ? rootDot : `${rootDot}.${c.name}`, id: c.id, name: c.name })),
    phases: resolvedPhases,
    actions: actionsOut,
    conditions: condOut,
    transitions: tidOut,
  };
}

function exOf(model, v) {
  return (v.seg === 0 ? model.actionEx0 : model.actionEx6)[v.ordinal];
}

/** Make `nodePath`'s state transitions that go to sibling `fromName` go to sibling `toName` instead. */
export function retargetState(model, nodePath, fromName, toName) {
  nodeNames(model);
  const { byKey, parentOf, pathOf } = fsmTree(model.nodes);
  const n = model.nodes.find((x) => pathOf(x) === nodePath);
  if (!n) throw new Error(`no node at ${nodePath}`);
  const p = parentOf.get(n);
  const sib = (name) => {
    const hit = p.children.map((c, i) => byKey.get(nkey(c, p.childrenEx[i]))).filter((x) => x && x.name === name);
    if (hit.length !== 1) throw new Error(`${pathOf(p)} has ${hit.length} children named ${name}`);
    return hit[0];
  };
  const from = sib(fromName);
  const to = sib(toName);
  let changed = 0;
  for (let i = 0; i < n.states.length; i++) {
    if ((n.states[i] >>> 0) === (from.id >>> 0) && (n.statesEx[i] >>> 0) === (from.exId >>> 0)) {
      n.states[i] = to.id;
      n.statesEx[i] = to.exId;
      changed++;
    }
  }
  if (!changed) throw new Error(`${nodePath} has no transition to ${fromName}`);
  return changed;
}

/**
 * Add a state to a dispatcher node (e.g. "Attack/ActNoSwitchState"): copy the state that leads
 * to `likePath` — its gate condition is deep-copied with `fields` overridden (name -> u32 value;
 * `freshId: true` gives the copy a new unique v*_ID), it gets a fresh transition id mapped to the
 * same transition data — and point the copy at `newPath`.
 */
export function addGatedState(model, switchPath, likePath, newPath, { dump, fields = {}, freshId = true }) {
  nodeNames(model);
  const { pathOf } = fsmTree(model.nodes);
  const sw = model.nodes.find((x) => pathOf(x) === switchPath);
  const like = model.nodes.find((x) => pathOf(x) === likePath);
  const target = model.nodes.find((x) => pathOf(x) === newPath);
  if (!sw || !like || !target) throw new Error(`missing node: ${!sw ? switchPath : !like ? likePath : newPath}`);
  const at = sw.states.findIndex((s, i) => (s >>> 0) === (like.id >>> 0) && (sw.statesEx[i] >>> 0) === (like.exId >>> 0));
  if (at < 0) throw new Error(`${switchPath} has no state for ${likePath}`);
  if (sw.states.some((s, i) => (s >>> 0) === (target.id >>> 0) && (sw.statesEx[i] >>> 0) === (target.exId >>> 0))) {
    throw new Error(`${switchPath} already leads to ${newPath}`);
  }
  const cond = sw.stateConditions[at] >>> 0;
  if (cond === NONE) throw new Error("source state is unconditional");
  const shared = (cond & 0x40000000) !== 0;
  const s = shared ? 8 : 3;
  const e = seg(model, s, dump);
  const srcRoot = e.roots[cond & 0x3fffffff];
  const srcFields = e.inst(srcRoot).fields;
  let newId = null;
  if (freshId) {
    const ids = new Set();
    for (let k = 0; k < 11; k++) {
      for (const inst of seg(model, k, dump).parsed.instances) {
        for (const [f, v] of Object.entries(inst.fields ?? {})) if (/^v\d+_ID$/.test(f) && typeof v === "number") ids.add(v >>> 0);
      }
    }
    newId = murmur3_32(utf16le(`gu-port-gate:${switchPath}:${newPath}`));
    while (ids.has(newId) || newId === 0 || newId === NONE) newId = (newId + 1) >>> 0;
  }
  for (const k of Object.keys(fields)) if (!(k in srcFields)) throw new Error(`gate class ${e.inst(srcRoot).className} has no field ${k}`);
  const r = e.cloneDeep(srcRoot, {
    root: true,
    patch: (field) => {
      if (field.name in fields) return fields[field.name];
      if (freshId && /^v\d+_ID$/.test(field.name)) return newId;
      return undefined;
    },
  });
  const ord = e.rootOrdinal.get(r);
  const tid = sw.transitionIds[at] >>> 0;
  const di = new Map(model.map).get(tid);
  if (di === undefined) throw new Error(`transition id ${tid} not in the mfs2 map`);
  const newTid = Math.max(...model.map.map((m) => m[0])) + 1;
  model.map.push([newTid, di]);
  sw.transitionEvents.push([...sw.transitionEvents[at]]);
  sw.states.push(target.id);
  sw.stateConditions.push(((shared ? 0x40000000 : 0) | ord) >>> 0);
  sw.transitionIds.push(newTid);
  sw.transitionAttrs.push(sw.transitionAttrs[at]);
  sw.statesEx.push(target.exId);
  return { switchPath, stateIndex: sw.states.length - 1, condition: { seg: s, from: cond & 0x3fffffff, to: ord, className: e.inst(srcRoot).className, fields, id: newId }, transition: [newTid, di] };
}

// ---------------------------------------------------------------------------
// Serialize (vanilla layout order)
// ---------------------------------------------------------------------------

export function serializeFsm(model) {
  const B = model.bhvtOffset;
  const segs = model.segments.map((b, i) => (model.edits.has(i) ? model.edits.get(i).build() : b));
  for (const [s, ex] of [[0, model.actionEx0], [6, model.actionEx6]]) {
    if (segs[s].readInt32LE(8) !== ex.length) throw new Error(`seg${s} roots ${segs[s].readInt32LE(8)} != actionEx ${ex.length}`);
  }
  const recs = model.nodes.map(writeRecord);
  const exBytes = 8 + 4 * (model.actionEx0.length + model.actionEx6.length);
  const nodeEnd = HEADER_BYTES + 4 + recs.reduce((a, r) => a + r.length, 0) + exBytes;
  const segStart = [];
  let p = alignUp(nodeEnd, 16);
  for (const sb of segs) {
    if (sb.length % 16) throw new Error("segment length not 16-aligned");
    segStart.push(p);
    p += sb.length;
  }
  const poolRel = p;
  const tailRel = poolRel + 4 + model.pool.length;
  const delta = tailRel - model.orig.tailRel;
  if (delta % 16) throw new Error(`tail would move by ${delta} (not a multiple of 16)`);
  const linkAbs = B + tailRel + model.tail.length;
  const map = [...model.map].sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < map.length; i++) if (map[i][0] === map[i - 1][0]) throw new Error(`duplicate transition id ${map[i][0]}`);
  const mapAbs = linkAbs + 16;
  const dataAbs = alignUp(mapAbs + 8 * map.length, 16);
  const total = dataAbs + model.data.length;

  const out = Buffer.alloc(total);
  model.head.copy(out, 0);
  model.header.copy(out, B);
  let o = B + HEADER_BYTES;
  out.writeUInt32LE(model.nodes.length, o);
  o += 4;
  for (const r of recs) {
    r.copy(out, o);
    o += r.length;
  }
  for (const ex of [model.actionEx0, model.actionEx6]) {
    out.writeUInt32LE(ex.length, o);
    o += 4;
    for (const v of ex) {
      out.writeUInt32LE(v >>> 0, o);
      o += 4;
    }
  }
  segs.forEach((sb, i) => sb.copy(out, B + segStart[i]));
  out.writeUInt32LE(model.pool.length / 2, B + poolRel);
  model.pool.copy(out, B + poolRel + 4);
  model.tail.copy(out, B + tailRel);
  for (const rel of model.tailPtrs) {
    const a = B + tailRel + rel;
    out.writeBigUInt64LE(out.readBigUInt64LE(a) + BigInt(delta), a);
  }
  for (let i = 0; i < 11; i++) out.writeBigUInt64LE(BigInt(segStart[i]), B + 16 + 8 * i);
  out.writeBigUInt64LE(BigInt(poolRel), B + 16 + 8 * 11);
  for (const k of [112, 120, 128, 136]) out.writeBigUInt64LE(model.header.readBigUInt64LE(k) + BigInt(delta), B + k);
  out.writeBigUInt64LE(BigInt(segStart[10] + model.off144), B + 144);
  out.writeBigUInt64LE(BigInt(linkAbs - B), linkAbs);
  map.forEach(([id, di], i) => {
    out.writeUInt32LE(id >>> 0, mapAbs + 8 * i);
    out.writeUInt32LE(di >>> 0, mapAbs + 8 * i + 4);
  });
  model.data.copy(out, dataAbs);
  out.writeBigUInt64LE(BigInt(mapAbs), 0x18);
  out.writeBigUInt64LE(BigInt(dataAbs), 0x20);
  out.writeBigUInt64LE(BigInt(linkAbs), 0x28);
  out.writeUInt32LE(map.length, 0x30);
  out.writeUInt32LE(model.data.length / 36, 0x34);
  return out;
}
