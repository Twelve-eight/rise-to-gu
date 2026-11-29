#!/usr/bin/env node
// slot-donor.mjs — append ONE motion slot to a Rise `.motlist.528`, taking the payload from a donor
// slot that lives in the SAME list or in ANOTHER list, and giving the new slot its OWN copy of the
// donor slot's CLIP block.
//
// API
//   import { appendSlotFrom } from "G:/tmp/PortStages/slot-donor.mjs";
//   const { out, info } = appendSlotFrom(targetBuf, donorBuf, donorId, newId);
//     targetBuf  Buffer of the list that gains the slot
//     donorBuf   Buffer of the list holding the donor slot (pass targetBuf for the same-list path)
//     donorId    motion id of the template slot
//     newId      motion id of the new slot (must be free; the slot table stays ascending)
//   -> { out: Buffer, info }   info carries ids/insertAt/payload/block addresses, the pointer classes that
//      were relocated, whether the donor payload was the donor list's first mot, and `problems` (the result of
//      verifyAppended over the produced bytes). The caller MUST treat a non-empty `info.problems` as a hard
//      failure: it means a pre-existing payload/block or the new slot no longer matches the input.
//   Throws on: non-ascending or duplicate ids, donor slot missing, a donor payload that is not a decodable
//   mot, a donor block holding no valid CLIP struct, and an in-block pointer candidate at a position the
//   block classifier does not understand (never a silent rewrite).
//
// newstate.mjs replaces two steps with one call (the donor may sit in any bank):
//   const { out } = appendSlotFrom(buf, fs.readFileSync(donorListPath(j.donorBank)), j.donor, j.slot);
//   buf = out;      // was: appendSlots(...) then, when the slot had a block, ce.cloneBlock via temp files
// A donor slot without a CLIP block yields a new slot with `rec+0 = 0` and no block bytes.
//
// What moves and why (every rule re-derived from bytes; numbers in G:/tmp/PortStages/SlotDonor.md):
//   * payload — copied byte for byte and stored 16-aligned like every other payload. All pointers inside a mot
//     are mot-relative (header @12/@16/@56/@88 + the post-section u64s, `scanMotPointers` in
//     MHRS/tools/motwrite.mjs; writeMot(parseMot(payload)) reproduces 1132/1132 payloads of the census lists
//     bit-exactly), and the CLIP structs stored inside a payload validate with mot-relative coordinates
//     (3001/3001), so a payload needs no pointer work. The one exception is a list's first mot, which carries
//     the list skeleton (@12 = 0, @16 = skeleton offset): it is copied as a NON-FIRST mot (@12 = @88 +
//     2*len(name) + 2, @16 = payload extent), the invariant 1105/1105 non-first payloads follow; its skeleton
//     bytes stay in the copy unreferenced.
//   * slot table — the 72 B record is inserted at its sorted position, so the clip-block region behind the table
//     moves by 72 B: every absolute tail pointer at or after the first block is shifted by +72 (the tailPtrs set
//     of parseMotlistModel), and writeMotlist then rebases the whole tail when the payload table grows. The new
//     record copies the donor record's list hash (+16) and flags (+20).
//   * CLIP block — copied out of the donor file and appended at align8(EOF), so the slot never shares it. Every
//     8-aligned u64 inside the block whose value lands inside the block is a pointer and is shifted by
//     (newStart - donorStart); each must sit at a position clip-edit.mjs's classifyBlockPointers knows (block
//     header, CLIP ptr[] slot, trailing record area, CLIP gap), otherwise the copy is refused.
//
// CLI
//   node slot-donor.mjs <target.motlist.528> <out.motlist.528> <newId> --from <donorId> [--donor-list <file>]

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TOOLS = "G:/omp works/MHRS/tools";
const { parseMotlistModel, writeMotlist, parseMot } = await import(pathToFileURL(path.join(TOOLS, "motwrite.mjs")).href);
const { parseMotlist } = await import(pathToFileURL(path.join(TOOLS, "motlist.mjs")).href);
const ce = await import(pathToFileURL(path.join(TOOLS, "clip-edit.mjs")).href);

const REC = 72; // slot record bytes in the tail table
const align = (x, a) => (x + a - 1) & ~(a - 1);
const u32 = (b, o) => b.readUInt32LE(o);
const u64 = (b, o) => Number(b.readBigUInt64LE(o));

// motion ids of a list, in slot-table order
function slotIds(model, buf) {
  return Array.from({ length: model.entries.length }, (_, i) => u32(buf, model.tailAt + i * REC + 8));
}

// distinct CLIP block pointers of a list, ascending
function blockPtrs(model, buf) {
  return [...new Set(slotIds(model, buf).map((_, i) => u64(buf, model.tailAt + i * REC)))].filter(Boolean).sort((a, b) => a - b);
}

// [blockPtr, end): structural owned extent of the slot(s) pointing at `ptr` (bounded by next blockPtr or EOF,
// matching clip-edit.mjs resolveClipRegion) so zeroed interior holes or trailing orphan bytes are never copied.
function blockExtent(model, buf, ptr) {
  const ptrs = blockPtrs(model, buf);
  const k = ptrs.indexOf(ptr);
  if (k < 0) throw new Error(`block pointer ${ptr} is not in the slot table`);
  const ceiling = ptrs[k + 1] ?? buf.length;
  let maxK = 0;
  for (let i = 0; i < model.entries.length; i += 1) {
    const rec = model.tailAt + i * REC;
    if (u64(buf, rec) === ptr) {
      const cnt = (u32(buf, rec + 20) >>> 24) & 0xff;
      if (cnt > maxK) maxK = cnt;
    }
  }
  if (maxK > 0) {
    try {
      const tailTableEnd = model.tailAt + model.entries.length * REC;
      return ce.resolveClipRegion(buf, ptr, maxK, ceiling, tailTableEnd).extent;
    } catch {
      return ceiling;
    }
  }
  return ceiling;
}

// one slot's payload bytes: its offset up to the next distinct payload offset, else the tail
function payloadOf(model, buf, entryIndex) {
  const offs = [...new Set(model.entries.map((e) => model.payloads[e].at))].sort((a, b) => a - b);
  const p = model.payloads[model.entries[entryIndex]];
  const end = offs[offs.indexOf(p.at) + 1] ?? model.tailAt;
  return { p, at: p.at, size: end - p.at, bytes: Buffer.from(buf.subarray(p.at, end)) };
}

// A list's first mot carries the skeleton (@12 = 0, @16 = skeleton offset). Copied into a list it has to look
// like every other payload: @16 = the payload extent, @12 = one past the NUL of the clip name at @88 —
// measured on 1105/1105 non-first payloads of 22 lists (G:/tmp/PortStages/SlotDonor.md).
function asNonFirst(payload, size) {
  if (u32(payload, 12) !== 0) return null;
  const nameAt = u32(payload, 88);
  if (nameAt < 128 || nameAt + 2 > size) throw new Error(`first-mot payload: clip-name offset @88 = ${nameAt} is outside the payload body (128..${size})`);
  let s = nameAt;
  while (s + 1 < size && !(payload[s] === 0 && payload[s + 1] === 0)) s += 2;
  if (s + 1 >= size) throw new Error(`first-mot payload: clip name at @88 = ${nameAt} is not NUL-terminated inside the payload`);
  const name = payload.toString("utf16le", nameAt, s);
  if (!name || [...name].some((ch) => ch.charCodeAt(0) < 0x20)) throw new Error(`first-mot payload: the bytes at @88 = ${nameAt} are not a printable clip name (${JSON.stringify(name)})`);
  const nameEnd = s + 2;
  if (nameEnd > size) throw new Error(`first-mot payload: name end ${nameEnd} past the payload end ${size}`);
  const before = { at12: u32(payload, 12), at16: u64(payload, 16), name };
  payload.writeUInt32LE(nameEnd, 12);
  payload.writeBigUInt64LE(BigInt(size), 16);
  return { ...before, at12After: nameEnd, at16After: size };
}

// ---------------------------------------------------------------------------------------------
// append
// ---------------------------------------------------------------------------------------------
export function appendSlotFrom(targetBuf, donorBuf, donorId, newId) {
  if (!Buffer.isBuffer(targetBuf) || !Buffer.isBuffer(donorBuf)) throw new Error("appendSlotFrom: targetBuf and donorBuf must be Buffers");
  if (!Number.isInteger(donorId) || donorId < 0) throw new Error(`appendSlotFrom: donorId ${donorId} is not a motion id`);
  if (!Number.isInteger(newId) || newId <= 0) throw new Error(`appendSlotFrom: newId ${newId} is not a positive motion id`);

  const target = parseMotlistModel(targetBuf);
  const donor = donorBuf === targetBuf ? target : parseMotlistModel(donorBuf);

  // --- the target's own invariants ---------------------------------------------------------
  const ids = slotIds(target, targetBuf);
  for (let i = 1; i < ids.length; i += 1) {
    if (ids[i] <= ids[i - 1]) throw new Error(`slot ids not ascending at index ${i}: ${ids[i - 1]} then ${ids[i]}; refusing`);
  }
  if (ids.includes(newId)) throw new Error(`slot id ${newId} already exists`);
  if (newId > 0xffffffff) throw new Error(`slot id ${newId} out of range`);

  // --- donor record + payload (read before anything of the target's model is replaced) -----
  const dids = donorBuf === targetBuf ? ids : slotIds(donor, donorBuf);
  const dIdx = dids.indexOf(donorId);
  if (dIdx < 0) throw new Error(`donor slot id ${donorId} not found (${dids.length} slots)`);
  const dRec = Buffer.from(donorBuf.subarray(donor.tailAt + dIdx * REC, donor.tailAt + dIdx * REC + REC));
  const donorPtr = u64(dRec, 0);
  const donorPayloadIndex = donor.entries[dIdx];
  const dPay = payloadOf(donor, donorBuf, dIdx);
  if (dPay.p.kind !== "mot") {
    const tag = JSON.stringify(donorBuf.toString("latin1", dPay.at + 4, dPay.at + 8));
    throw new Error(`donor slot ${donorId}: payload tag ${tag} is not a mot; a motlist slot must hold a mot payload`);
  }
  const rawSrc = dPay.bytes;
  const src = Buffer.from(rawSrc);
  const skeleton = asNonFirst(src, dPay.size);
  const donorFrames = dPay.p.frames;

  // --- the donor's CLIP block, every in-block pointer classified ---------------------------
  let donorBlock = null;
  if (donorPtr) {
    const dEnd = blockExtent(donor, donorBuf, donorPtr);
    // block+0x10 is one of the words the loader's clip-block fixup relocates, but it is NOT always the block extent:
    // measured 2026-11-07, em057 donor slot 153 carries 2020432 while the extent ends at 2024296, and slot 10 carries 0.
    // The copy below shifts only [donorPtr, dEnd), so the caller must rebase the copied span with the loader's own
    // relocation sites (motwrite.rebaseCopiedSpan). An assertion "block+0x10 == dEnd" was tried and removed the same
    // hour because it is false for real donors.
    const names = ce.loadNames();
    // rec+0x17 (top byte of the flags u32) is the donor record's own CLIP-struct count. ce.clipStructs scans to the
    // block extent, so a superseded block left inside that range reads as an extra CLIP; copying the span would then
    // clone a phantom clip into the new slot. Refuse instead of silently copying one.
    const donorDeclared = (u32(dRec, 20) >>> 24) & 0xff;
    const donorScan = ce.clipStructs(donorBuf, donorPtr, dEnd);
    if (donorDeclared > 0 && donorScan.length > donorDeclared) {
      throw new Error(`donor slot ${donorId}: the extent scan finds ${donorScan.length} CLIP struct(s) but the record declares ${donorDeclared} (rec+0x17); a superseded block sits inside the extent, so copying it would clone a phantom clip -- pick a clean donor`);
    }
    const clips = donorScan.map((c) => ce.decodeClip(donorBuf, names, c, dEnd));
    if (!clips.length) throw new Error(`donor slot ${donorId}: block ${donorPtr}..${dEnd} holds no valid CLIP struct; refusing a block this decoder cannot read`);
    const cls = ce.classifyBlockPointers(donorPtr, dEnd, clips);
    // A word is an in-block pointer when its value is an in-block address; it must then sit at a position the
    // classifier knows, OR its value must be a structural address of this block (block start, a CLIP struct start,
    // an in-block CLIP ptr[] target, a trailing-area start). The second half is what clip-edit.mjs cannot express:
    // its `gap` class covers a whole clip body when the trailing area does not decode, and its record/pool skip
    // ranges make a "next CLIP" link inside them look unclassifiable (em005_00_02 slot 43 +10472 -> +10528).
    const structural = new Set([donorPtr]);
    for (const c of clips) {
      structural.add(c.at);
      for (const p of c.ptrs) if (p >= donorPtr && p < dEnd) structural.add(p);
      if (c.trailing.at) structural.add(c.trailing.at);
    }
    const cands = [];
    for (let o = donorPtr; o + 8 <= dEnd; o += 8) {
      const v = u64(donorBuf, o);
      if (v >= donorPtr && v < dEnd) cands.push({ rel: o - donorPtr, value: v, cls: cls.get(o) ?? null });
    }
    const unknown = cands.filter((c) => !c.cls && !structural.has(c.value));
    if (unknown.length) {
      throw new Error(`donor slot ${donorId}: ${unknown.length} in-block pointer candidate(s) at positions this decoder does not classify - ` +
        `${unknown.map((c) => `+${c.rel} -> +${c.value - donorPtr}`).join(", ")} (refusing; clip-edit.mjs classifyBlockPointers)`);
    }
    const byClass = {};
    for (const c of cands) byClass[c.cls ?? "structural"] = (byClass[c.cls ?? "structural"] ?? 0) + 1;
    donorBlock = {
      donorAt: donorPtr, donorEnd: dEnd, bytes: Buffer.from(donorBuf.subarray(donorPtr, dEnd)),
      clips, candidates: cands, byClass,
      signature: ce.blockSignature(donorBuf, donorPtr, clips),
      pools: clips.map((c) => [c.asciiPool, c.utf16Pool, c.tracks.map((t) => t.cls)]),
    };
  }

  // --- tail: insert the record; the clip-block region behind the table moves by REC --------
  const n = target.entries.length;
  const insertAt = ids.filter((id) => id < newId).length;
  const oldTail = target.tail;
  const contentAt = target.tailAt + n * REC; // first byte of the block region, old coordinates
  const next = Buffer.alloc(oldTail.length + REC);
  oldTail.copy(next, 0, 0, insertAt * REC);
  const nrec = Buffer.from(dRec);
  nrec.writeUInt32LE(newId, 8);
  nrec.writeUInt32LE(0, 12);
  nrec.writeBigUInt64LE(0n, 0); // patched once the block copy is placed
  nrec.copy(next, insertAt * REC);
  oldTail.copy(next, (insertAt + 1) * REC, insertAt * REC, n * REC);
  oldTail.copy(next, n * REC + REC, n * REC, oldTail.length);
  const ptrs = [];
  for (const o of target.tailPtrs) {
    const at = o < insertAt * REC ? o : o + REC;
    const v = u64(oldTail, o);
    if (v >= contentAt) next.writeBigUInt64LE(BigInt(v + REC), at);
    ptrs.push(at);
  }

  // --- payload + entry table ---------------------------------------------------------------
  // `at` only tells writeMotlist which payload a tail pointer falls into; a new payload is addressed by no tail
  // word, so it must never capture one (MAX_SAFE_INTEGER) unless the donor is the same file (appendSlots' rule).
  const payloadModel = { at: donorBuf === targetBuf ? dPay.at : Number.MAX_SAFE_INTEGER, ...parseMot(src, 0, src.length) };
  const entries = target.entries.slice();
  entries.splice(insertAt, 0, target.payloads.length);
  target.payloads = [...target.payloads, payloadModel];
  target.entries = entries;
  target.tail = next;
  target.tailPtrs = ptrs;
  const staged = writeMotlist(target); // the new record still points at block 0 here

  // --- the slot's own CLIP block, appended congruent to its donor modulo 16 ----------------------
  // The invariant is not "every block starts 16-aligned" -- that is false in this corpus (many block
  // pointers are 8 mod 16, and the header's own recordsAt at +0x10 is what the engine reads, not a value
  // recomputed from cellsEnd). The invariant is: the copy must sit at the SAME offset modulo 16 as the donor
  // did, so the donor's relative geometry -- including the relationship between block+0x10 and align16(cellsEnd)
  // -- survives the move. align8(EOF) breaks that whenever EOF is 8 mod 16. Bank100Layout 2026-11-08 measured
  // it on a deployed set: 8 of 12 appended slots had block+0x10 != align16(cellsEnd), 0 of 108 seed slots did.
  // Aligning to 16 improved it to 5 of 12; the residual is unexplained and is tracked in FOR-SE-REPLY §43.
  // The loader only checks 8, so nothing downstream complains either way.
  const outTailAt = u64(staged, 24);
  const recAt = outTailAt + insertAt * REC;
  let out = staged;
  const block = donorBlock
    ? { at: align(staged.length, 16), len: donorBlock.bytes.length, donorAt: donorBlock.donorAt, donorEnd: donorBlock.donorEnd,
        clips: donorBlock.clips, signature: donorBlock.signature, candidates: donorBlock.candidates, byClass: donorBlock.byClass,
        pools: donorBlock.pools, bytes: donorBlock.bytes }
    : null;
  if (block) {
    out = Buffer.alloc(block.at + block.len);
    staged.copy(out, 0);
    block.bytes.copy(out, block.at);
    const delta = block.at - block.donorAt;
    for (const c of block.candidates) out.writeBigUInt64LE(BigInt(c.value + delta), block.at + c.rel);
    out.writeBigUInt64LE(BigInt(block.at), recAt);
  }

  const info = {
    newId, insertAt, slots: n + 1,
    bytesIn: targetBuf.length, bytesOut: out.length, stagedLen: staged.length,
    targetTailAt: target.tailAt, outTailAt, tailShift: outTailAt - target.tailAt,
    pointerShift: outTailAt - target.tailAt + REC,
    payload: { at: u64(out, u64(out, 16) + 8 * insertAt), size: dPay.size, donorAt: dPay.at, sameList: donorBuf === targetBuf },
    skeleton,
    block: block
      ? { at: block.at, len: block.len, donorAt: block.donorAt, donorEnd: block.donorEnd, delta: block.at - block.donorAt,
          clips: block.clips.length, candidates: block.candidates.length, byClass: block.byClass }
      : null,
    donorRecord: { listHash: u32(dRec, 16), flags: u32(dRec, 20), blockPtr: donorPtr },
    donorSlot: { id: donorId, index: dIdx, payloadIndex: donorPayloadIndex, frames: donorFrames },
  };
  info.problems = verifyAppended(targetBuf, out, {
    newId, insertAt, stagedLen: staged.length, block, rawSrc, skeleton, donorFrames,
    donorRec: { listHash: u32(dRec, 16), flags: u32(dRec, 20) },
  });
  return { out, info };
}

// ---------------------------------------------------------------------------------------------
// verification: every claim is re-read from the produced bytes (item 4 of the brief)
//   1. MHRS/tools/motlist.mjs on the output: 0 issues, 0 unparsed payloads, entry count +1, same name
//   2. slot table ascending, new id at its sorted index
//   3. every pre-existing slot: payload bytes identical; its CLIP block decodes identically (block-relative)
//      over the same byte count, every 8-aligned word inside it either untouched or moved by exactly the
//      pointer shift, and every pointer position (in-block candidate or writeMotlist tail pointer) moved.
//      A block that is last in the file may grow by the ≤7 B zero pad that precedes an appended block.
//   4. the new slot: donor record list hash/flags, reserved words zero, own unshared block that decodes to
//      the donor block's structure, payload equal to the donor payload except the first-mot @12/@16 answer,
//      frame length equal to the donor's.
// ---------------------------------------------------------------------------------------------
export function verifyAppended(targetBuf, out, { newId, insertAt, stagedLen, block, rawSrc, skeleton, donorFrames, donorRec }) {
  const problems = [];
  const A = parseMotlistModel(targetBuf);
  const B = parseMotlistModel(out);
  const idsA = slotIds(A, targetBuf);
  const idsB = slotIds(B, out);
  const names = ce.loadNames();

  // 1. independent reader on the output
  const P = parseMotlist(out);
  if (P.issues.length) problems.push(`motlist.mjs issues: ${JSON.stringify(P.issues.slice(0, 3))}`);
  if (P.summary.unparsedPayloads !== 0) problems.push(`motlist.mjs unparsedPayloads ${P.summary.unparsedPayloads}`);
  if (P.summary.entryCount !== idsA.length + 1) problems.push(`motlist.mjs entryCount ${P.summary.entryCount} != ${idsA.length}+1`);
  if (P.header.name !== A.name) problems.push(`list name changed (${A.name} -> ${P.header.name})`);

  // 2. slot table shape
  if (idsB.length !== idsA.length + 1) problems.push(`slot count ${idsB.length} != ${idsA.length}+1`);
  for (let i = 1; i < idsB.length; i += 1) if (idsB[i] <= idsB[i - 1]) problems.push(`slot ids not ascending at index ${i}: ${idsB[i - 1]} then ${idsB[i]}`);
  if (idsB[insertAt] !== newId) problems.push(`new id ${newId} not at index ${insertAt} (found ${idsB[insertAt]})`);

  // 3. every pre-existing slot
  const shift = B.tailAt - A.tailAt + REC;
  const contentAtOld = A.tailAt + idsA.length * REC; // first byte of the old block region
  const movedPos = new Set(A.tailPtrs.map((o) => A.tailAt + o)); // positions writeMotlist relocates
  const expectShift = (v) => (v >= contentAtOld ? shift : shift - REC); // +REC only for block-region targets
  const pad = block ? block.at - stagedLen : 0;
  for (let k = 0; k < idsA.length; k += 1) {
    const id = idsA[k];
    const i = idsB.indexOf(id);
    const recA = A.tailAt + k * REC;
    const recB = B.tailAt + i * REC;
    const pa = payloadOf(A, targetBuf, k);
    const pb = payloadOf(B, out, i);
    if (pa.size !== pb.size || !pa.bytes.equals(pb.bytes)) problems.push(`slot ${id}: payload bytes differ (${pa.size} vs ${pb.size})`);
    if (out.subarray(recB + 24, recB + REC).some((x) => x !== 0)) problems.push(`slot ${id}: reserved record area not zero`);
    const bA = u64(targetBuf, recA);
    const bB = u64(out, recB);
    if (!bA !== !bB) { problems.push(`slot ${id}: block presence changed`); continue; }
    if (!bA) continue;
    if (bB !== bA + shift) problems.push(`slot ${id}: block pointer ${bA} -> ${bB} (expected ${bA + shift})`);
    const lenA = blockExtent(A, targetBuf, bA) - bA;
    const endB = blockExtent(B, out, bB);
    const extra = endB - bB - lenA;
    if (extra < 0 || extra > pad) problems.push(`slot ${id}: block length ${lenA} -> ${endB - bB} (allowed ${lenA}..${lenA + pad})`);
    else if (out.subarray(bB + lenA, bB + lenA + extra).some((x) => x !== 0)) problems.push(`slot ${id}: bytes past the block are not zero`);
    const cmpB = bB + lenA; // same byte count as before, so the decode is comparable
    const cA = ce.clipStructs(targetBuf, bA, bA + lenA).map((c) => ce.decodeClip(targetBuf, names, c, bA + lenA));
    const cB = ce.clipStructs(out, bB, cmpB).map((c) => ce.decodeClip(out, names, c, cmpB));
    if (cA.length !== cB.length) { problems.push(`slot ${id}: CLIP struct count ${cA.length} -> ${cB.length}`); continue; }
    if (ce.blockSignature(targetBuf, bA, cA) !== ce.blockSignature(out, bB, cB)) problems.push(`slot ${id}: decoded CLIP block differs`);
    // Addresses whose presence in a word marks a genuine in-block pointer. The position classifier is not used
    // here: for a block whose trailing area does not decode, classifyBlockPointers degenerates to "everything
    // after the CLIP header is a gap" (em005_00_02 slot 183: the whole 4632 B clip body is `gap`), so the string
    // pool word at +4552 ("21" of "500-21", u64 0x00310032 = 3211314) numerically lands inside the block and
    // would read as a pointer. Only a structural address counts there.
    const structAt = new Set([bA]);
    for (const c of cA) {
      structAt.add(c.at);
      for (const p of c.ptrs) if (p >= bA && p < bA + lenA) structAt.add(p);
      if (c.trailing.at) structAt.add(c.trailing.at);
    }
    for (let o = bA; o + 8 <= bA + lenA; o += 8) {
      const before = u64(targetBuf, o);
      const after = u64(out, bB + (o - bA));
      const inBlock = before >= bA && before < bA + lenA; // the value is an in-block address
      // a word moves because writeMotlist relocates its position, or because it holds a structural in-block address
      const must = movedPos.has(o) || (inBlock && structAt.has(before));
      if (must) {
        const want = before + expectShift(before);
        if (after !== want) problems.push(`slot ${id}: pointer +${o - bA} ${before} -> ${after} (expected ${want})`);
      } else if (after !== before) {
        problems.push(`slot ${id}: non-pointer word +${o - bA} changed ${before} -> ${after}`);
      }
    }
  }

  // 4. the new slot
  const recNew = B.tailAt + insertAt * REC;
  if (u32(out, recNew + 16) !== donorRec.listHash) problems.push(`new slot list hash ${u32(out, recNew + 16)} != donor ${donorRec.listHash}`);
  if (u32(out, recNew + 20) !== donorRec.flags) problems.push(`new slot flags ${u32(out, recNew + 20)} != donor ${donorRec.flags}`);
  if (out.subarray(recNew + 24, recNew + REC).some((x) => x !== 0)) problems.push("new slot: reserved record area not zero");
  const payNew = payloadOf(B, out, insertAt);
  if (payNew.bytes.length !== rawSrc.length) problems.push(`new slot payload size ${payNew.bytes.length} != donor ${rawSrc.length}`);
  else if (!payNew.bytes.equals(rawSrc)) {
    const diff = [];
    for (let o = 0; o < rawSrc.length; o += 1) if (payNew.bytes[o] !== rawSrc[o]) diff.push(o);
    const onlyHeader = skeleton && diff.every((o) => o >= 12 && o < 24);
    if (!onlyHeader) problems.push(`new slot payload differs from the donor payload at ${diff.length} byte(s): ${diff.slice(0, 8).join(",")}`);
    else if (payNew.bytes.readUInt32LE(12) !== skeleton.at12After || Number(payNew.bytes.readBigUInt64LE(16)) !== skeleton.at16After) {
      problems.push("new slot payload: first-mot conversion wrote unexpected values");
    }
  } else if (skeleton) problems.push("new slot payload is byte-identical to a first-mot donor (skeleton not converted)");
  if (payNew.p.kind !== "mot") problems.push("new slot payload does not parse as a mot");
  else {
    if (payNew.p.first) problems.push("new slot payload is marked as a list's first mot (header @12 = 0)");
    if (payNew.p.frames !== donorFrames) problems.push(`new slot frame length ${payNew.p.frames} != donor ${donorFrames}`);
  }
  const newBlock = u64(out, recNew);
  if (block) {
    if (!newBlock) problems.push("new slot lost its CLIP block pointer");
    else {
      if (newBlock !== block.at) problems.push(`new slot block pointer ${newBlock} != appended block ${block.at}`);
      const end = blockExtent(B, out, newBlock);
      if (end !== out.length) problems.push(`new block extent ${end} != file length ${out.length}`);
      const others = idsB.filter((id) => id !== newId && u64(out, B.tailAt + idsB.indexOf(id) * REC) === newBlock);
      if (others.length) problems.push(`new slot shares its block with slot(s) ${others.join(",")}`);
      const cN = ce.clipStructs(out, newBlock, end).map((c) => ce.decodeClip(out, names, c, end));
      if (cN.length !== block.clips.length) problems.push(`new block holds ${cN.length} CLIP struct(s), donor ${block.clips.length}`);
      else if (ce.blockSignature(out, newBlock, cN) !== block.signature) problems.push("new block does not decode to the donor block's structure");
      else if (JSON.stringify(cN.map((c) => [c.asciiPool, c.utf16Pool, c.tracks.map((t) => t.cls)])) !== JSON.stringify(block.pools)) {
        problems.push("new block's string pools / track class names differ from the donor's (a relocated data word, see the report's gap-degeneration note)");
      }
      if (out.length !== block.at + block.len) problems.push(`file length ${out.length} != block end ${block.at + block.len}`);
    }
  } else if (newBlock) problems.push("new slot has a CLIP block the donor does not");
  return problems;
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------
function main(argv) {
  const pos = [];
  const opt = { from: null, donorList: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--from" || a === "--donor-list") {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} needs a value`);
      i += 1;
      if (a === "--from") { if (!/^\d+$/.test(v)) throw new Error(`--from needs a decimal integer, got ${v}`); opt.from = Number(v); }
      else opt.donorList = v;
    } else if (a.startsWith("-")) throw new Error(`unknown option ${a}`);
    else pos.push(a);
  }
  if (pos.length !== 3 || opt.from === null) throw new Error("usage: node slot-donor.mjs <target.motlist.528> <out.motlist.528> <newId> --from <donorId> [--donor-list <file>]");
  const newId = Number(pos[2]);
  const targetBuf = fs.readFileSync(pos[0]);
  const donorBuf = opt.donorList ? fs.readFileSync(opt.donorList) : targetBuf;
  const { out, info } = appendSlotFrom(targetBuf, donorBuf, opt.from, newId);
  if (info.problems.length) {
    console.error(`verify FAILED (${info.problems.length}):`);
    for (const p of info.problems.slice(0, 20)) console.error(`  ${p}`);
    process.exitCode = 1;
    return;
  }
  fs.writeFileSync(pos[1], out);
  const b = info.block;
  console.log(`in  ${pos[0]} (${info.bytesIn} B, ${info.slots - 1} slots)`);
  console.log(`out ${pos[1]} (${info.bytesOut} B, ${info.slots} slots); slot ${newId} at index ${info.insertAt} <- donor ${info.donorSlot.id} (payload ${info.donorSlot.payloadIndex})`);
  console.log(`  payload ${info.payload.size} B at ${info.payload.at}${info.skeleton
    ? ` (donor was the list's first mot: @12 ${info.skeleton.at12} -> ${info.skeleton.at12After}, @16 skeleton ${info.skeleton.at16} -> extent ${info.skeleton.at16After}, name ${JSON.stringify(info.skeleton.name)})`
    : ""}`);
  console.log(b
    ? `  CLIP block ${b.at}..${b.at + b.len} (${b.len} B, ${b.clips} CLIP struct) from ${b.donorAt}..${b.donorEnd}; ${b.candidates} pointer(s) relocated by ${b.delta}: ${Object.entries(b.byClass).map(([k, v]) => `${k} ${v}`).join(", ")}`
    : "  no CLIP block (donor slot has none)");
  console.log(`  verify: motlist.mjs 0 issues, ${info.slots} entries, pre-existing payloads and CLIP blocks identical (pointer shift ${info.pointerShift} B), new slot decodes like the donor and shares nothing`);
}

if (path.basename(process.argv[1] ?? "") === "slot-donor.mjs") {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`ERROR: ${e.message}`); process.exitCode = 1; }
}
