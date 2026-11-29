#!/usr/bin/env node
// clip-graft.mjs -- give a BLOCKLESS motlist slot its own CLIP block by copying a donor slot's block.
//
// WHY THIS EXISTS
//   A tail-table record holds `rec+0x00` (u64) = the slot's CLIP block and `rec+0x17` (u8) = the number of
//   CLIP structs in that block. `rec+0 == 0` and `rec+0x17 == 0` mean "this slot has no block" -- a normal
//   vanilla state (11,360 of 30,842 slots over 369 lists, 36.8%; 51 lists are entirely blockless).
//   Hit windows live inside the block, as a `snow.enemy.EnemyHitAttackTrack` whose `_hitDataId` (U16) selects
//   a hit group, so a blockless slot has no hit window of its own and nothing to retime.
//   The hit-window writer MHRS/tools/port/hits.mjs handles slots that ALREADY have a block (it clones a
//   shared block with clip-edit.mjs `cloneBlock`, rewrites `_hitDataId`, retimes the window). For a
//   blockless slot it records `no clip block` and leaves the row open -- it cannot create a block.
//   This tool is that missing half. After it runs, MHRS/tools/port/hits.mjs can work on the slot.
//
// USAGE
//   node clip-graft.mjs <in.motlist.528> <out.motlist.528> <targetSlotId> --donor <donorSlotId>
//                       [--hit <id>[,<id>...]] [--to-slot-end] [--json] [--quiet]
//
//     <targetSlotId>   motion id (`u32@rec+8`) of the slot that must currently be blockless
//     --donor <id>     motion id of the slot whose block is copied; must have one
//     --hit <ids>      rewrite the copied block's `_hitDataId` params: one id applies to every such param,
//                      otherwise pass exactly one id per param, in clip/track/param order
//     --to-slot-end    retime the copied hit-track windows from the donor clip's frame length onto the
//                      TARGET SLOT's frame length (`motlist.mjs` payload `f32@+96`), i.e. the same
//                      proportional remap the hit-window writer uses
//     --json           print the accounting as one JSON object instead of prose
//
// WHAT CHANGES IN THE OUTPUT -- and nothing else
//   * target `rec+0x00` (u64): 0 -> the appended block address
//   * target `rec+0x17` (u8) : 0 -> the donor block's CLIP-struct count
//   * appended at `align8(EOF)`: P zero pad bytes, then the donor block's bytes with every in-block pointer
//     shifted by `(newStart - donorStart)` -- so the target owns a private copy and the donor keeps its own
//   * only with --hit / --to-slot-end: the words those flags name, every one inside the appended copy
//   Every other slot record, the donor's block, the payload table and the slot table stay byte-identical;
//   `verifyGraft` proves that on the produced bytes before anything is written, and `applyPatches` proves
//   the same for the --hit / --to-slot-end words.
//
// RULES RE-DERIVED FROM BYTES (each one re-checked at run time; a contradicting input is refused, not
// written around):
//   * donor `rec+0x17` must equal the number of CLIP structs its block decodes to (else: layout check failed)
//   * target `rec+0x00`/`rec+0x17` must both be 0 (any other combination is refused as a contradiction)
//   * every 8-aligned u64 inside the donor block whose value lands inside the block is a pointer candidate
//     and is relocated; a candidate at a position `clip-edit.mjs classifyBlockPointers` does not classify and
//     whose value is not a structural address of the block (block start, CLIP start, in-block `ptrs[]` entry,
//     trailing-area start) is refused -- same rule as MHRS/tools/port/slot-donor.mjs
//   * the copy must decode to the donor block's block-relative structure AND reproduce its two string pools
//     and track class names; a data word wrongly relocated inside a pool changes them and is caught here
//
// Library
//   import { graft, verifyGraft, diffRuns } from ".../clip-graft.mjs";
//   const info = graft(inPath, outPath, targetSlotId, { donorSlotId, hit: [41], toSlotEnd: false });
//   throws (and writes nothing) on every refusal above; `info` carries the byte accounting.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TOOLS = "G:/omp works/MHRS/tools";
const ce = await import(pathToFileURL(path.join(TOOLS, "clip-edit.mjs")).href);
const { parseMotlist } = await import(pathToFileURL(path.join(TOOLS, "motlist.mjs")).href);
// The two loader-side corrections a block copy owes (2026-11-09). Without them a copied word that holds exactly the
// donor's one-past-end marker keeps pointing into the donor file, and a copied trailing table can keep the donor's
// absolute `tbl+16`; `newstate.mjs` performs both after its own append, so the graft must too.
const { loaderSites, rebaseCopiedSpan } = await import(pathToFileURL(path.join(TOOLS, "motwrite.mjs")).href);
const { fixCopiedTrailingSelfPtr } = await import(pathToFileURL(path.join(TOOLS, "clip-track-add.mjs")).href);

const REC = 72;                                 // tail-table record size
const COUNT_OFF = 0x17;                         // rec+0x17 = CLIP-struct count (u8)
const HIT_TRACK = /HitAttack/;                  // snow.enemy.EnemyHitAttackTrack in the UTF-16 pool
const HIT_ID_FIELD = "_hitDataId";
// The key's field name is resolved through the RSZ dump when it is readable and otherwise from the clip's
// own ASCII pool; the murmur of the ASCII name is the one thing both paths agree on, so match on either.
const HIT_ID_MURMUR = ce.murmur3(Buffer.from(HIT_ID_FIELD, "latin1"));

const align8 = (x) => (x + 7) & ~7;
const u64 = (b, o) => Number(b.readBigUInt64LE(o));
const bname = (p) => String(p).split(/[\\/]/).pop();
const hx = (v) => `0x${(v >>> 0).toString(16)}`;
const f2 = (v) => (Number.isInteger(v) ? String(v) : Number(v).toFixed(3));

// Consecutive runs of differing bytes in [from, to). The accounting and the selftest both use this so that
// "which offsets changed" is one definition, not two.
export function diffRuns(a, b, from = 0, to = Math.min(a.length, b.length)) {
  const runs = [];
  let cur = null;
  for (let i = from; i < to; i += 1) {
    if (a[i] !== b[i]) {
      if (cur && cur.end === i) cur.end = i + 1;
      else { cur = { start: i, end: i + 1 }; runs.push(cur); }
    }
  }
  return runs;
}

function slotOf(ml, id, what) {
  const hits = ml.slots.filter((s) => s.slotId === id);
  if (!hits.length) {
    const ids = ml.slots.map((s) => s.slotId);
    const shown = ids.length > 24 ? `${ids.slice(0, 24).join(",")} … (${ids.length} total)` : ids.join(",");
    throw new Error(`${what}: no slot with motion id ${id} (this list has ${ml.slots.length}: ${shown})`);
  }
  if (hits.length > 1) {
    throw new Error(`${what}: motion id ${id} appears ${hits.length} times in the slot table (records @${hits.map((s) => s.rec).join(",")}); refusing to guess which record is meant`);
  }
  return hits[0];
}

// Every `_hitDataId` param in a decoded block, in clip/track/param order, with the indices `applyPatches`
// addresses a param by (track index, key index inside that track's key span, param index inside that key).
export function hitIdParams(clips) {
  const out = [];
  for (const [ci, c] of clips.entries()) {
    for (const t of c.tracks) {
      if (!HIT_TRACK.test(t.cls)) continue;
      for (const [ki, e] of t.keys.entries()) {
        const k = e.key;
        if (k.isContainer) continue;
        if (k.field !== HIT_ID_FIELD && k.murmur !== HIT_ID_MURMUR) continue;
        for (const [pi, p] of e.params.entries()) {
          out.push({ ci, clip: c, track: t, ti: t.index, keyInTrack: ki, paramInKey: pi, param: p.param, key: k, text: p.text });
        }
      }
    }
  }
  return out;
}

export function hitTracks(clips) {
  const out = [];
  for (const [ci, c] of clips.entries()) for (const t of c.tracks) if (HIT_TRACK.test(t.cls)) out.push({ ci, clip: c, track: t });
  return out;
}

// ---------------------------------------------------------------------------------------------
// verification: every claim is re-read from the produced bytes
//   1. below the append, only the target record's pointer word and count byte differ
//   2. the pad is zero
//   3. every copied byte no pointer candidate covers equals the donor's
//   4. every relocated pointer equals donor value + delta
//   5. the record: same slot id / record address / list hash / flags below the count byte, pointer = newStart,
//      count byte = donor clip count, extent = file length, and nothing else points at the new block
//   6. the copy decodes to the donor block's block-relative structure, string pools and track class names
//   7. every other slot keeps its pointer, count byte, list hash, block bytes and decoded structure
// ---------------------------------------------------------------------------------------------
export function verifyGraft(inBuf, out, ctx) {
  const { target, dStart, dEnd, newStart, blockLen, pad, cands, dClips, ml, rebaseFixed = [], sp = null } = ctx;
  const names = ce.loadNames();
  const problems = [];
  const add = (msg) => { if (problems.length < 24) problems.push(msg); };
  const inLen = inBuf.length;
  const rec = target.rec;

  // 1
  for (let i = 0; i < inLen; i += 1) {
    if ((i >= rec && i < rec + 8) || i === rec + COUNT_OFF) continue;
    if (out[i] !== inBuf[i]) add(`byte ${i} below the append changed (outside the target record)`);
  }
  // 2
  for (let i = inLen; i < newStart; i += 1) if (out[i] !== 0) add(`pad byte ${i - inLen} is not zero`);
  // 3
  const delta = newStart - dStart;
  const covered = new Set();
  for (const c of cands) for (let k = 0; k < 8; k += 1) covered.add(c.rel + k);
  // The words the loader replay and the selfPtr restore corrected are the only other bytes allowed to differ: cover
  // them, and require the value the correction OWES, computed here from the donor bytes and the invariant rather than
  // read back from the transformer's own bookkeeping (a check that compares f.to to itself proves nothing).
  for (const f of rebaseFixed) {
    const rel = f.at - newStart;
    for (let k = 0; k < 8; k += 1) covered.add(rel + k);
    const donorVal = f.at - delta >= dStart && f.at - delta < dEnd ? u64(inBuf, f.at - delta) : null;
    if (donorVal === null) add(`rebased word +${rel}: its donor address ${f.at - delta} is outside the copied span`);
    else if (u64(out, f.at) !== donorVal + delta) add(`rebased word +${rel}: ${u64(out, f.at)} != donor ${donorVal} + delta ${delta}`);
  }
  for (const f of sp ? sp.fixed : []) {
    const rel = f.tbl + 8 - newStart;
    for (let k = 0; k < 8; k += 1) covered.add(rel + k);
    const want = f.tbl + 16;                      // the invariant the loader relies on: u64@tbl+8 == tbl+16
    if (u64(out, f.tbl + 8) !== want) add(`trailing selfPtr +${rel}: ${u64(out, f.tbl + 8)} != tbl+16 (${want})`);
  }
  for (let r = 0; r < blockLen; r += 1) {
    if (!covered.has(r) && out[newStart + r] !== inBuf[dStart + r]) add(`copied block byte +${r} differs from the donor's`);
  }
  // 4
  for (const c of cands) {
    const got = u64(out, newStart + c.rel);
    if (got !== c.value + delta) add(`pointer +${c.rel}: ${c.value} -> ${got} (expected ${c.value + delta})`);
  }
  // 5
  const ml2 = ce.readMotlist(out);
  if (ml2.count !== ml.count) add(`slot count ${ml.count} -> ${ml2.count}`);
  if (ml2.name !== ml.name) add(`list name ${JSON.stringify(ml.name)} -> ${JSON.stringify(ml2.name)}`);
  if (ml2.tailOffset !== ml.tailOffset) add(`slot table moved ${ml.tailOffset} -> ${ml2.tailOffset}`);
  const t2 = ml2.slots[target.index];
  if (!t2) add(`target index ${target.index} missing from the output slot table`);
  else {
    if (t2.slotId !== target.slotId) add(`target slot id ${target.slotId} -> ${t2.slotId}`);
    if (t2.rec !== rec) add(`target record moved ${rec} -> ${t2.rec}`);
    if (t2.blockPtr !== newStart) add(`target rec+0x00 = ${t2.blockPtr}, expected ${newStart}`);
    if (out[t2.rec + COUNT_OFF] !== dClips.length) add(`target rec+0x17 = ${out[t2.rec + COUNT_OFF]}, expected ${dClips.length}`);
    if (t2.extent !== out.length) add(`target block extent ${t2.extent} != file length ${out.length}`);
    if (t2.sharedWith.length) add(`the appended block is shared with slot(s) ${t2.sharedWith.join(",")}; nothing else may point at ${newStart}`);
    if (t2.listHash !== target.listHash) add(`target list hash changed ${hx(target.listHash)} -> ${hx(t2.listHash)}`);
    if ((t2.flags & 0x00ffffff) !== (target.flags & 0x00ffffff)) add(`target flags below the count byte changed ${hx(target.flags)} -> ${hx(t2.flags)}`);
  }
  // 6
  const c2 = ce.clipStructs(out, newStart, out.length).map((c) => ce.decodeClip(out, names, c, out.length));
  const dSig = ce.blockSignature(inBuf, dStart, dClips);
  const pools = (cs) => JSON.stringify(cs.map((c) => [c.asciiPool, c.utf16Pool, c.tracks.map((t) => t.cls)]));
  if (c2.length !== dClips.length) add(`copy holds ${c2.length} CLIP struct(s), donor ${dClips.length}`);
  else {
    if (ce.blockSignature(out, newStart, c2) !== dSig) add("the copy does not decode to the donor block's block-relative structure");
    if (pools(c2) !== pools(dClips)) add("the copy's string pools / track class names differ from the donor's (a data word was relocated as if it were a pointer)");
  }
  // 7
  for (const s of ml.slots) {
    if (s.rec === rec) continue;
    const s2 = ml2.slots[s.index];
    if (!s2) { add(`slot record ${s.index} missing from the output`); continue; }
    if (s2.slotId !== s.slotId) { add(`slot record ${s.index} changed id ${s.slotId} -> ${s2.slotId}`); continue; }
    if (s2.blockPtr !== s.blockPtr) add(`slot ${s.slotId}: rec+0x00 ${s.blockPtr} -> ${s2.blockPtr}`);
    if (out[s2.rec + COUNT_OFF] !== inBuf[s.rec + COUNT_OFF]) add(`slot ${s.slotId}: rec+0x17 ${inBuf[s.rec + COUNT_OFF]} -> ${out[s2.rec + COUNT_OFF]}`);
    if (s2.listHash !== s.listHash) add(`slot ${s.slotId}: list hash ${hx(s.listHash)} -> ${hx(s2.listHash)}`);
    if (!s.blockPtr) continue;
    const lenA = s.extent - s.blockPtr;
    const cmpEnd = s2.blockPtr + lenA;
    if (s2.extent - cmpEnd > pad) add(`slot ${s.slotId}: block region grew ${s2.extent - cmpEnd} B, more than the ${pad} B pad`);
    else if (out.subarray(cmpEnd, s2.extent).some((x) => x !== 0)) add(`slot ${s.slotId}: bytes past its block are not the zero pad`);
    if (cmpEnd <= out.length && out.subarray(s2.blockPtr, cmpEnd).compare(inBuf.subarray(s.blockPtr, s.extent)) !== 0) {
      add(`slot ${s.slotId}: block bytes changed`);
    }
    const a = ce.clipStructs(inBuf, s.blockPtr, s.extent).map((c) => ce.decodeClip(inBuf, names, c, s.extent));
    const b = ce.clipStructs(out, s2.blockPtr, cmpEnd).map((c) => ce.decodeClip(out, names, c, cmpEnd));
    if (a.length !== b.length) add(`slot ${s.slotId}: CLIP struct count ${a.length} -> ${b.length}`);
    else if (ce.blockSignature(inBuf, s.blockPtr, a) !== ce.blockSignature(out, s2.blockPtr, b)) add(`slot ${s.slotId}: decoded CLIP block differs`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------
// the --hit / --to-slot-end patch list, addressed the way clip-edit.mjs `applyPatches` addresses a param
// ---------------------------------------------------------------------------------------------
function buildPatches(buf, { targetSlotId, newStart, hit, hitAdd, allowCollapse, toSlotEnd, targetLen }) {
  const names = ce.loadNames();
  const clips = ce.clipStructs(buf, newStart, buf.length).map((c) => ce.decodeClip(buf, names, c, buf.length));
  const patches = [];
  const notes = [];
  const ids = hitIdParams(clips);
  const tracks = hitTracks(clips);

  // --hit-add renumbers every distinct id by the same offset, which preserves the 1:1 structure a port needs
  // (each window keeps its own attack record). Resolve it here into the same per-param list --hit builds.
  if (hitAdd !== null && hitAdd !== undefined) {
    if (!Number.isInteger(hitAdd)) throw new Error(`--hit-add: ${hitAdd} is not an integer`);
    if (!ids.length) throw new Error(`--hit-add: the copied block carries no ${HIT_ID_FIELD} param, so there is nothing to renumber`);
    const distinct = [...new Set(ids.map((p) => p.param.value))].sort((a, b) => a - b);
    const shifted = distinct.map((v) => v + hitAdd);
    const bad = shifted.filter((v) => v < 0 || v > 0xffff);
    if (bad.length) throw new Error(`--hit-add ${hitAdd}: maps ${distinct.join(",")} to ${shifted.join(",")}, and ${bad.join(",")} is outside 0..65535`);
    const map = new Map(distinct.map((v, i) => [v, shifted[i]]));
    hit = ids.map((p) => map.get(p.param.value));
    notes.push(`hit-add ${hitAdd}: ${distinct.length} distinct id(s) ${distinct.join(",")} -> ${shifted.join(",")}`);
  }

  if (hit) {
    for (const id of hit) {
      if (!Number.isInteger(id) || id < 0 || id > 0xffff) {
        throw new Error(`--hit: id ${id} is outside 0..65535 (the ${HIT_ID_FIELD} field is U16); a larger value would be truncated by the field, so it is refused`);
      }
    }
    if (!ids.length) {
      throw new Error(`--hit: the copied block carries no ${HIT_ID_FIELD} param, so there is no hit group to renumber; ` +
        `drop --hit, or pick a donor whose block has a ${HIT_TRACK} track (node MHRS/tools/clip-edit.mjs list <file> <donorSlot>)`);
    }
    if (hit.length !== 1 && hit.length !== ids.length) {
      throw new Error(`--hit ${hit.join(",")}: ${hit.length} id(s) but the copied block has ${ids.length} ${HIT_ID_FIELD} param(s); ` +
        `pass one id (applied to all of them) or exactly ${ids.length} (one per param, in clip/track/param order)`);
    }
    // Collapsing several distinct ids onto one value is almost never what a port wants: it makes every
    // hit window of the move share a single attack record (damage, reaction and status all become one).
    // Renumbering is the common case, so --hit-add exists; a collapse now has to be asked for.
    const distinct = [...new Set(ids.map((p) => p.param.value))].sort((a, b) => a - b);
    if (hit.length === 1 && distinct.length > 1 && !allowCollapse) {
      throw new Error(`--hit ${hit[0]}: the copied block carries ${distinct.length} distinct ${HIT_ID_FIELD} values (${distinct.join(",")}) — this would collapse them onto one attack record. ` +
        `Use --hit-add <offset> to renumber and keep the 1:1 structure, or pass ${ids.length} ids, or repeat with --allow-collapse if a single record is really wanted`);
    }
    ids.forEach((p, i) => {
      const id = hit.length === 1 ? hit[0] : hit[i];
      if (p.key.typeId !== 5) {
        throw new Error(`--hit: ${HIT_ID_FIELD} key k${p.key.index} @${p.key.at} has RSZ type ${p.key.typeId}, not U16 (5); ` +
          `the 0..65535 bound belongs to the U16 field, so writing ${id} into it would be a guess -- refusing`);
      }
      if (p.param.value > 0xffff) {
        throw new Error(`--hit: the ${HIT_ID_FIELD} word @${p.param.at} holds ${p.param.value} (${hx(p.param.value)}), which does not fit U16; ` +
          `the word carries data this tool would clobber -- refusing`);
      }
      patches.push({ slot: targetSlotId, clip: p.ci, track: p.ti, key: p.keyInTrack, field: "value", param: p.paramInKey, value: id });
      notes.push(`hit: clip ${p.ci} track t${p.ti} ${HIT_ID_FIELD} p${p.paramInKey} @${p.param.at}: ${p.param.value} -> ${id}`);
    });
  }

  if (toSlotEnd) {
    if (!tracks.length) throw new Error(`--to-slot-end: the copied block carries no ${HIT_TRACK} track, so there is no hit window to retime`);
    // The window is scaled onto the target slot's frame length, so the CLIP's own `frames` must move with it.
    // 2026-11-07: it did not. A 12-frame donor grafted onto a 108-frame slot came out with windows 0..108 and
    // clip frames still 12, i.e. every key past the clip's own end - exactly the invariant hits.mjs gates on
    // (vanilla holds window_end <= clip.frames in 186/186 tracks). The retime moved the keys, this moves the
    // length they are measured against.
    const framesDone = new Set();
    for (const { ci, clip: c, track: t } of tracks) {
      const F = c.frames;
      if (!Number.isFinite(F) || F <= 0) throw new Error(`--to-slot-end: clip ${ci} reports frames = ${F}; cannot scale a window by it`);
      if (!t.window) { notes.push(`to-slot-end: clip ${ci} track t${t.index} has no keyed window, left as it is`); continue; }
      const s = targetLen / F;
      if (Math.abs(s - 1) < 1e-9) {
        notes.push(`to-slot-end: clip ${ci} track t${t.index}: the target slot is already ${f2(targetLen)} frames = the donor clip's ${f2(F)}, window left as it is`);
        continue;
      }
      let start = Math.round(t.window.start * s);
      let end = Math.round(t.window.end * s);
      if (start < 0) start = 0;
      if (end < start) end = start;
      if (end > targetLen) end = targetLen;
      if (start > end) start = end;
      patches.push({ slot: targetSlotId, clip: ci, track: t.index, field: "retime", start, end });
      if (!framesDone.has(ci) && Math.abs(Number(F) - targetLen) > 1e-9) {
        patches.push({ slot: targetSlotId, clip: ci, field: "frames", value: targetLen });
        framesDone.add(ci);
        notes.push(`to-slot-end: clip ${ci} frames ${f2(F)} -> ${f2(targetLen)} (the retimed keys are measured against it)`);
      }
      notes.push(`to-slot-end: clip ${ci} track t${t.index} window [${f2(t.window.start)},${f2(t.window.end)}] of a ${f2(F)}-frame clip -> [${start},${end}] of the target slot's ${f2(targetLen)} frames (x${s.toFixed(6)})`);
    }
  }
  return { patches, notes, clips, ids, tracks };
}

// ---------------------------------------------------------------------------------------------
// graft
// ---------------------------------------------------------------------------------------------
export function graft(inPath, outPath, targetSlotId, opts = {}) {
  const { donorSlotId, hit = null, hitAdd = null, allowCollapse = false, toSlotEnd = false } = opts;
  if (hit && hitAdd !== null && hitAdd !== undefined) throw new Error("give --hit or --hit-add, not both");
  if (!Number.isInteger(targetSlotId) || targetSlotId < 0) throw new Error(`target slot id ${targetSlotId} is not a non-negative integer`);
  if (donorSlotId === undefined || donorSlotId === null) {
    throw new Error("--donor <donorSlotId> is required (node MHRS/tools/clip-edit.mjs slots <file> lists every slot with its block and clip count)");
  }
  if (path.resolve(inPath) === path.resolve(outPath)) throw new Error("the output path equals the input path; this tool writes a copy (pass a different <out.motlist>)");

  const names = ce.loadNames();
  const inBuf = fs.readFileSync(inPath);
  const inLen = inBuf.length;
  const ml = ce.readMotlist(inBuf);
  const warnings = [];

  // ---- target: must be blockless, and must not contradict the layout this tool was built on --------
  const target = slotOf(ml, targetSlotId, "target");
  const targetCount = inBuf[target.rec + COUNT_OFF];
  if (!target.blockPtr && targetCount !== 0) {
    throw new Error(`layout check failed: target slot ${targetSlotId} (record @${target.rec}) has rec+0x00 = 0 but rec+0x17 = ${targetCount}; ` +
      `the recorded rule is "rec+0x17 == 0 exactly when rec+0x00 == 0", so this record is not the shape this tool was built on -- stopping instead of guessing`);
  }
  if (target.blockPtr && targetCount === 0) {
    throw new Error(`layout check failed: target slot ${targetSlotId} (record @${target.rec}) has rec+0x00 = ${target.blockPtr} but rec+0x17 = 0; ` +
      `the recorded rule is "rec+0x17 == the CLIP-struct count", so this record contradicts the layout -- stopping instead of guessing`);
  }
  if (target.blockPtr) {
    throw new Error(`target slot ${targetSlotId} (record @${target.rec}) already has a CLIP block: rec+0x00 = ${target.blockPtr}, rec+0x17 = ${targetCount} CLIP struct(s). ` +
      `clip-graft only fills a BLOCKLESS slot; to change the hit windows of a slot that already has a block use the modify path ` +
      `MHRS/tools/port/hits.mjs (it clones a shared block with clip-edit.mjs cloneBlock first, then rewrites _hitDataId / the window)`);
  }

  // ---- donor: must have a block this decoder reads ------------------------------------------------
  const donor = slotOf(ml, donorSlotId, "donor");
  if (!donor.blockPtr) {
    throw new Error(`donor slot ${donorSlotId} (record @${donor.rec}) has no CLIP block either (rec+0x00 = 0), so there is nothing to copy; ` +
      `node MHRS/tools/clip-edit.mjs slots ${bname(inPath)} lists every slot with its block pointer and clip count`);
  }
  const dStart = donor.blockPtr;
  const dEnd = donor.extent;
  const blockLen = dEnd - dStart;
  const donorCount = inBuf[donor.rec + COUNT_OFF];
  const dClips = ce.clipStructs(inBuf, dStart, dEnd).map((c) => ce.decodeClip(inBuf, names, c, dEnd));
  if (!dClips.length) throw new Error(`donor slot ${donorSlotId}: block ${dStart}..${dEnd} (${blockLen} B) holds no valid CLIP struct; refusing a block this decoder cannot read`);
  if (donorCount !== dClips.length) {
    throw new Error(`layout check failed: donor slot ${donorSlotId} (record @${donor.rec}) has rec+0x17 = ${donorCount} but its block decodes to ${dClips.length} CLIP struct(s); ` +
      `writing that byte would be a guess -- stopping (this contradicts the rec+0x17 == CLIP-count rule and must be reported)`);
  }
  if (dClips.length > 0xff) throw new Error(`donor block holds ${dClips.length} CLIP structs; rec+0x17 is one byte (0..255)`);

  // ---- every in-block pointer candidate, classified BEFORE anything is copied ----------------------
  const classified = ce.classifyBlockPointers(dStart, dEnd, dClips);
  const structural = new Set([dStart]);
  for (const c of dClips) {
    structural.add(c.at);
    for (const p of c.ptrs) if (p >= dStart && p < dEnd) structural.add(p);
    if (c.trailing.at) structural.add(c.trailing.at);
  }
  const cands = [];
  for (let o = dStart; o + 8 <= dEnd; o += 8) {
    const v = u64(inBuf, o);
    if (v >= dStart && v < dEnd) cands.push({ at: o, rel: o - dStart, value: v, cls: classified.get(o) ?? null });
  }
  const unknown = cands.filter((c) => !c.cls && !structural.has(c.value));
  if (unknown.length) {
    throw new Error(`donor slot ${donorSlotId}: ${unknown.length} in-block pointer candidate(s) at positions this decoder does not classify - ` +
      `${unknown.map((c) => `+${c.rel} -> +${c.value - dStart}`).join(", ")} (refusing; clip-edit.mjs classifyBlockPointers)`);
  }
  const byClass = {};
  for (const c of cands) byClass[c.cls ?? "structural"] = (byClass[c.cls ?? "structural"] ?? 0) + 1;

  // ---- copy, relocate, repoint --------------------------------------------------------------------
  // The copy must sit CONGRUENT TO ITS DONOR modulo 16, not "at a 16-byte boundary": the donor's trailer
  // relationship to its own base (in particular block+0x10, which the engine reads) only survives if the
  // move is a multiple of 16. That is what align8(EOF) breaks whenever EOF is 8 mod 16. The absolute claim
  // "every block starts 16-aligned" is false in this corpus and was withdrawn on 2026-11-08 (bank-100 seed
  // blocks carry several 8-mod-16 bases); the congruence rule is the one that holds and it is what the
  // delta%16 assertion below enforces. The loader only checks 8, which is why motsim stays green
  // (ClipGraft 2026-11-08: 11 injected corruptions, 11 motsim OK) -- so it has to be enforced here.
  const newStart = (inLen + 15) & ~15;
  const pad = newStart - inLen;
  const delta = newStart - dStart;
  if (delta % 16 !== 0) throw new Error(`graft delta ${delta} is not a multiple of 16: the copy would carry the block header, the cell arrays and the 28 B records off their absolute 16-byte alignment`);
  const out = Buffer.alloc(newStart + blockLen);
  inBuf.copy(out, 0);
  inBuf.copy(out, newStart, dStart, dEnd);
  for (const c of cands) out.writeBigUInt64LE(BigInt(c.value + delta), newStart + c.rel);
  out.writeBigUInt64LE(BigInt(newStart), target.rec);
  out[target.rec + COUNT_OFF] = dClips.length;

  // The value-range scan above cannot see a loader relocation whose donor value is exactly `dEnd` (the block's
  // one-past-end marker): it lies outside the half-open span, is copied verbatim and keeps pointing into the donor
  // file. Replay the loader's own set instead of widening the range (what newstate.mjs does after its append).
  const sites = loaderSites(inBuf);
  if (!sites.ok) throw new Error(`donor slot ${donorSlotId}: the loader-site scan refused (${sites.why ?? "no reason recorded"}); without it a copied one-past-end marker keeps pointing into the donor file`);
  const rep = rebaseCopiedSpan(out, inBuf, { srcAt: dStart, srcEnd: dEnd, dstAt: newStart, sites });
  const rebaseFixed = rep.fixed;
  const rebaseOutside = rep.outside ?? [];
  if (rebaseOutside.length) {
    // A relocation inside the copied block whose donor value leaves the copied span cannot be reproduced by a byte
    // copy: it is left as the copy carried it. newstate.mjs takes the same position after its own append, and a vanilla
    // donor block can ship that way, so it is reported (and counted) rather than refused.
    warnings.push(`${rebaseOutside.length} loader relocation(s) inside the copied span point outside it (${rebaseOutside.slice(0, 3).map((o) => `+${o.at - newStart} -> 0x${o.src.toString(16)}`).join(", ")}); left as copied`);
  }
  // The trailing table's `u64@tbl+8 == tbl+16`: for a table that DECODES, clip-edit's own signature already carries the
  // word (decodeClip starts its event loop at tbl+8), so verifyGraft would refuse a stale one. The gap is the table that
  // does not decode (count 0, or the plausibility gate fails): there motsim skips the word (newem/motsim.mjs relocates
  // tbl+8 only when the count is non-zero) and the signature never sees it, so it is restored structurally here. A table
  // outside the copied span is reported, never rewritten.
  const sp = fixCopiedTrailingSelfPtr(out, { spanAt: newStart, spanLen: blockLen });

  const problems = verifyGraft(inBuf, out, { target, dStart, dEnd, newStart, blockLen, pad, cands, dClips, ml, rebaseFixed, sp });
  if (problems.length) throw new Error(`graft verification failed (${problems.length}):\n  ${problems.join("\n  ")}`);

  // ---- optional: --hit / --to-slot-end, applied through clip-edit.mjs so its own word-level diff gate runs --
  let targetLen = null;
  if (toSlotEnd) {
    let pm;
    try { pm = parseMotlist(inBuf); } catch (e) {
      throw new Error(`--to-slot-end needs the target slot's frame length, but motlist.mjs cannot parse ${bname(inPath)}: ${e.message}`);
    }
    const e = pm.entries.find((x) => x.slotId === targetSlotId) ?? pm.entries[target.index];
    if (!e || !Number.isFinite(e.frameLength) || e.frameLength <= 0) {
      throw new Error(`--to-slot-end: target slot ${targetSlotId} has no usable payload frame length in ${bname(inPath)} ` +
        `(entry ${target.index}, frameLength ${e ? String(e.frameLength) : "missing"}); omit the flag to copy the donor's window verbatim`);
    }
    targetLen = e.frameLength;
  }

  let finalBuf = out;
  let patchInfo = null;
  if (hit || hitAdd !== null || toSlotEnd) {
    const built = buildPatches(out, { targetSlotId, newStart, hit, hitAdd, allowCollapse, toSlotEnd, targetLen });
    patchInfo = { ops: built.patches.length, words: [], resolved: [], notes: built.notes };
    if (built.patches.length) {
      const dir = path.dirname(outPath);
      fs.mkdirSync(dir, { recursive: true });
      const s1 = `${outPath}.graft1.tmp`;
      const s2 = `${outPath}.graft2.tmp`;
      try {
        fs.writeFileSync(s1, out);
        // applyPatches re-reads the file, re-decodes it, refuses anything that would move a count/pointer, and
        // fails unless the changed 4-byte words are exactly the ones the patch names.
        const res = ce.applyPatches(s1, s2, { patches: built.patches });
        finalBuf = fs.readFileSync(s2);
        const outside = res.changed.filter((o) => o < newStart || o >= newStart + blockLen);
        if (outside.length) throw new Error(`patched word(s) outside the appended copy: ${outside.join(",")} (the donor's block must stay untouched)`);
        // independent of applyPatches' own gate: nothing below the append and nothing past the block may move
        const below = diffRuns(out, finalBuf, 0, newStart);
        if (below.length) throw new Error(`patching changed ${below.length} byte run(s) below the appended copy (first @${below[0].start}); refusing`);
        const above = diffRuns(out, finalBuf, newStart + blockLen, Math.max(out.length, finalBuf.length));
        if (above.length) throw new Error(`patching changed ${above.length} byte run(s) past the appended copy (first @${above[0].start}); refusing`);
        patchInfo.words = res.changed.slice();
        patchInfo.resolved = res.resolved.map((r) => ({ kind: r.kind, path: r.path, label: r.label, at: r.at, before: r.before, after: r.after, unchanged: r.unchanged }));
      } finally {
        fs.rmSync(s1, { force: true });
        fs.rmSync(s2, { force: true });
      }
    }
    // the patched file must still be the same container with the same slot count, and the target must decode
    const ml3 = ce.readMotlist(finalBuf);
    if (ml3.count !== ml.count) throw new Error(`after patching the slot count is ${ml3.count}, expected ${ml.count}`);
    if (ml3.name !== ml.name) throw new Error("after patching the list name changed");
    ce.readSlot(finalBuf, names, targetSlotId);
  }

  const below = diffRuns(inBuf, finalBuf, 0, inLen);
  const info = {
    inPath, outPath,
    bytesIn: inLen, bytesOut: finalBuf.length, appended: finalBuf.length - inLen,
    list: { name: ml.name, slots: ml.count },
    target: { slotId: target.slotId, index: target.index, rec: target.rec, blockPtrBefore: 0, blockPtrAfter: newStart, countBefore: 0, countAfter: dClips.length },
    donor: { slotId: donor.slotId, index: donor.index, rec: donor.rec, blockPtr: dStart, extent: dEnd, len: blockLen, clips: dClips.length, countByte: donorCount, lastBlock: dEnd === inLen, sharedWith: donor.sharedWith },
    append: { at: newStart, pad, blockLen, delta, candidates: cands.length, byClass },
    changedBelow: { bytes: below.reduce((n, r) => n + (r.end - r.start), 0), runs: below },
    corrections: { rebased: rebaseFixed.length, selfPtr: (sp?.fixed ?? []).length, outside: rebaseOutside.length },
    warnings,
    patches: patchInfo,
    targetLen,
  };
  // measured on the bytes that are about to be written, not asserted from intent
  let targetDecodes = false;
  try { targetDecodes = ce.readSlot(finalBuf, names, targetSlotId).clips.length === dClips.length; } catch { targetDecodes = false; }
  const ml4 = ce.readMotlist(finalBuf);
  const otherSlotsUnchanged = ml4.count === ml.count && ml.slots.every((s) => {
    if (s.rec === target.rec) return true;
    const s4 = ml4.slots[s.index];
    if (!s4 || s4.slotId !== s.slotId || s4.blockPtr !== s.blockPtr) return false;
    if ((finalBuf.readUInt32LE(s4.rec + 20) >>> 24) !== (inBuf.readUInt32LE(s.rec + 20) >>> 24)) return false;
    if (!s.blockPtr) return true;
    const lenA = s.extent - s.blockPtr;
    return finalBuf.subarray(s4.blockPtr, s4.blockPtr + lenA).compare(inBuf.subarray(s.blockPtr, s.extent)) === 0;
  });
  info.verify = {
    donorBlockByteIdentical: finalBuf.subarray(dStart, dEnd).compare(inBuf.subarray(dStart, dEnd)) === 0,
    targetDecodes,
    otherSlotsUnchanged,
  };
  if (!info.verify.donorBlockByteIdentical || !targetDecodes || !otherSlotsUnchanged) {
    throw new Error(`post-build verification failed: ${JSON.stringify(info.verify)} (nothing was written)`);
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, finalBuf);
  return info;
}

// ---------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------
function parseHit(v) {
  const parts = String(v).split(",");
  if (!parts.length || parts.some((s) => !/^\d+$/.test(s.trim()))) throw new Error(`--hit ${JSON.stringify(v)}: ids must be decimal integers separated by commas`);
  return parts.map((s) => {
    const n = Number(s.trim());
    if (!Number.isSafeInteger(n) || n < 0 || n > 0xffff) {
      throw new Error(`--hit ${v}: id ${s.trim()} is outside 0..65535 (the ${HIT_ID_FIELD} field is U16)`);
    }
    return n;
  });
}

export function main(argv, out = console.log) {
  const pos = [];
  const opt = { donor: null, hit: null, hitAdd: null, allowCollapse: false, toSlotEnd: false, json: false, quiet: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") { out(HELP); return null; }
    else if (a === "--donor" || a === "--hit" || a === "--hit-add") {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} needs a value`);
      i += 1;
      if (a === "--donor") { if (!/^\d+$/.test(v)) throw new Error(`--donor needs a decimal motion id, got ${v}`); opt.donor = Number(v); }
      else if (a === "--hit-add") {
        if (!/^-?\d+$/.test(v)) throw new Error(`--hit-add needs an integer offset, got ${v}`);
        opt.hitAdd = Number(v);
      } else opt.hit = parseHit(v);
    } else if (a === "--allow-collapse") opt.allowCollapse = true;
    else if (a === "--to-slot-end") opt.toSlotEnd = true;
    else if (a === "--json") opt.json = true;
    else if (a === "--quiet") opt.quiet = true;
    else if (a.startsWith("-")) throw new Error(`unknown option ${a} (try --help)`);
    else pos.push(a);
  }
  if (pos.length !== 3 || opt.donor === null) throw new Error("usage: node clip-graft.mjs <in.motlist> <out.motlist> <targetSlotId> --donor <donorSlotId> [--hit <id>[,<id>...]] [--to-slot-end] [--json]");

  if (opt.hit && opt.hitAdd !== null) throw new Error("give --hit or --hit-add, not both");
  const info = graft(pos[0], pos[1], Number(pos[2]), { donorSlotId: opt.donor, hit: opt.hit, hitAdd: opt.hitAdd, allowCollapse: opt.allowCollapse, toSlotEnd: opt.toSlotEnd });
  if (opt.json) { out(JSON.stringify(info)); return info; }
  if (opt.quiet) return info;

  const t = info.target, d = info.donor, a = info.append;
  out(`clip-graft: ${bname(info.inPath)} -> ${bname(info.outPath)} (list "${info.list.name}", ${info.list.slots} slots)`);
  out(`  target slot ${t.slotId} (record @${t.rec}): rec+0x00 0 -> ${t.blockPtrAfter}, rec+0x17 0 -> ${t.countAfter}`);
  out(`  donor  slot ${d.slotId} (record @${d.rec}): block ${d.blockPtr}..${d.extent} (${d.len} B, ${d.clips} CLIP struct, count byte ${d.countByte}${d.lastBlock ? ", last block in the file" : ""})`);
  out(`  appended ${a.at}..${a.at + a.blockLen}: ${a.pad} B zero pad + ${a.blockLen} B block copy (delta ${a.delta}); ${a.candidates} in-block pointer(s) relocated: ${Object.entries(a.byClass).map(([k, v]) => `${k} ${v}`).join(", ")}`);
  out(`  bytes ${info.bytesIn} -> ${info.bytesOut} B (+${info.appended} = ${a.pad} pad + ${a.blockLen} block)`);
  out(`  changed below the append: ${info.changedBelow.bytes} byte(s) in ${info.changedBelow.runs.length} run(s) - ${info.changedBelow.runs.map((r) => `${r.start}..${r.end - 1}`).join(", ")}`);
  // Do not print "copy decodes like the donor" once patches have been applied - after a --hit/--hit-add/
  // --to-slot-end run the copy deliberately decodes DIFFERENTLY, and a hardcoded claim that reads like a
  // verification result is worse than none (2026-11-07: a run printed "copy decodes like the donor" and then
  // listed "clip 0 frames 12 -> 108" three lines below it).
  const patched = info.patches && info.patches.ops > 0;
  const fields = patched ? [...new Set(info.patches.resolved.filter((r) => !r.unchanged).map((r) => r.label || r.path || r.kind))] : [];
  out(`  verify: donor block byte-identical (${info.verify.donorBlockByteIdentical}), target decodes (readSlot), every other slot unchanged, `
    + (patched
      ? `copy then patched in ${fields.length} field(s): ${fields.slice(0, 8).join(", ")}${fields.length > 8 ? ` (+${fields.length - 8})` : ""} - the copy is expected to differ from the donor in exactly those`
      : "copy decodes like the donor (no patches requested)"));
  if (info.patches) {
    out(`  patches: ${info.patches.ops} op(s), ${info.patches.words.length} 4-byte word(s) changed, all inside the appended copy`);
    for (const n of info.patches.notes) out(`    ${n}`);
    for (const r of info.patches.resolved) out(`    ${r.label} @${r.at}: ${r.before} -> ${r.after}${r.unchanged ? "  (already equal, no-op)" : ""}`);
  } else if (info.targetLen !== null) {
    out(`  (target slot frame length ${f2(info.targetLen)}; no window to retime)`);
  }
  return info;
}

const HELP = `clip-graft.mjs - give a blockless slot its own CLIP block by copying a donor slot's block

  node clip-graft.mjs <in.motlist> <out.motlist> <targetSlotId> --donor <donorSlotId> [options]

The target slot must be blockless (rec+0x00 == 0 and rec+0x17 == 0). The donor's whole CLIP block is
copied byte for byte (with its in-block pointers relocated) to align8(EOF) and the target record is
repointed at it, so the slot owns a private block and can then carry hit windows.

options
  --donor <id>        donor slot (required); must have a CLIP block
  --hit <id>[,<id>..] rewrite the copied block's _hitDataId params (U16, 0..65535). One id -> all of them,
                      otherwise pass exactly one id per param in clip/track/param order
  --to-slot-end       retime the copied hit-track windows from the donor clip's frame length onto the
                      target slot's own frame length (payload f32@+96), keeping each window's relative
                      position: the same proportional remap the hit-window writer uses
  --json              print the accounting as one JSON object (nothing else)
  --quiet             write the file, print nothing

refusals (nothing is written): target not blockless -> use MHRS/tools/port/hits.mjs; donor without a
block; donor rec+0x17 != its CLIP-struct count; an unclassified in-block pointer candidate; --hit outside
0..65535; --hit on a block without a _hitDataId param; --to-slot-end without a payload frame length.`;

if (process.argv[1] && /clip-graft\.mjs$/.test(process.argv[1].replace(/\\/g, "/"))) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`ERROR: ${e.message}`); process.exitCode = 1; }
}
