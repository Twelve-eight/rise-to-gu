#!/usr/bin/env node
// Q46 acceptance harness -- does clip-graft.mjs give a BLOCKLESS slot a CLIP block that a reader accepts?
//
//   node MHRS/tools/port/clip-graft-selftest.mjs [--motlist <file>] [--corpus <dir>] [--work <dir>] [--verbose]
//
// Writes only under --work (default G:/tmp/slices/sr-q46/selftest): the produced motlists, the temp files
// the tool deletes itself, and accounting.json. Never writes a game install, a pak or MHRS/.
//
// Input: a real vanilla motlist that has BOTH a blockless slot and a donor slot whose block carries an
// EnemyHitAttackTrack with a `_hitDataId` param (the brief names em001_00_09.motlist.528). The harness
// does not hardcode an id pair: it searches a candidate list, then --corpus, and REDISCOVERS the pair.
//
// Checks (one PASS/FAIL line each, `fails` decides the exit code)
//   1 graft      the target slot decodes after the graft, and rec+0x17 == the donor block's clip count
//   2 donor      the donor block is byte-identical, and every other slot's rec+0x00 is unchanged
//   3 diff       the whole-file byte diff is confined to the target record (pointer word + count byte) plus
//                the appended region, both of those fields really changed (not a vacuous pass), the append is
//                exactly pad + block, and the copy equals the donor block outside the relocated pointers
//   4 --hit 41   changes exactly the copied block's `_hitDataId` param words and leaves the donor's originals
//   5 must-fail  (a) grafting onto a slot that already has a block is refused and names hits.mjs
//                (b) `--hit` outside 0..65535 is refused, (c) a blockless donor is refused; none writes a file
//   6 roundtrip  readMotlist on the output still parses, the slot count is unchanged, and the independent
//                reader (motlist.mjs) reports the same entry count / name / clip names and no new issue
//   E --to-slot-end  the copied hit window is rescaled from the donor clip's frame length onto the target
//                slot's own frame length, and nothing outside the copy moves  (extra: that path must be
//                exercised here, or it would ship untested)
//   F CLI        the two refusals exit 1 with the message on stderr, and `--json` reproduces the in-process
//                run byte for byte  (extra: determinism + the machine-readable accounting)

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

import * as cg from "./clip-graft.mjs";

const TOOLS = "G:/omp works/MHRS/tools";
const ce = await import(pathToFileURL(path.join(TOOLS, "clip-edit.mjs")).href);
const { parseMotlist } = await import(pathToFileURL(path.join(TOOLS, "motlist.mjs")).href);

const COUNT_OFF = 0x17;
const TOOL = path.join(TOOLS, "port", "clip-graft.mjs");

// ---------------------------------------------------------------------------------------------
// argv
// ---------------------------------------------------------------------------------------------
const argv = process.argv.slice(2);
const opt = { motlist: null, corpus: null, work: "G:/tmp/slices/sr-q46/selftest", verbose: false };
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === "--motlist" || a === "--corpus" || a === "--work") {
    const v = argv[i + 1];
    if (v === undefined) { console.error(`${a} needs a value`); process.exit(2); }
    i += 1;
    opt[a.slice(2)] = v;
  } else if (a === "--verbose") opt.verbose = true;
  else { console.error(`unknown option ${a}`); process.exit(2); }
}

const WORK = path.resolve(opt.work);
if (!/^[A-Za-z]:[\\/]tmp[\\/]/i.test(WORK)) {
  console.error(`--work must be under G:/tmp/ (got ${WORK}); this harness deletes its work dir on start`);
  process.exit(2);
}
const OUT = path.join(WORK, "out");
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// ---------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------
let fails = 0;
const ok = (cond, label, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? `  -- ${detail}` : ""}`);
  if (!cond) fails += 1;
  return cond;
};
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const u64 = (b, o) => Number(b.readBigUInt64LE(o));
const bname = (p) => String(p).split(/[\\/]/).pop();
const read = (p) => fs.readFileSync(p);
const node = (args) => {
  const r = spawnSync(process.execPath, args, { encoding: "utf8", maxBuffer: 64 << 20 });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, err: r.error ? String(r.error.message) : null };
};
const walk = (d, out = []) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.motlist\.528$/.test(e.name)) out.push(p);
  }
  return out.sort();
};
const values = (clips) => cg.hitIdParams(clips).map((p) => p.param.value);
const sameSet = (a, b) => {
  const x = [...a].sort((p, q) => p - q);
  const y = [...b].sort((p, q) => p - q);
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

// What a file can offer: blockless slots to fill, and donors whose block carries a usable hit group.
function inspect(buf) {
  const names = ce.loadNames();
  const ml = ce.readMotlist(buf);
  const blockless = [];
  const donors = [];
  const bad = [];
  for (const s of ml.slots) {
    if (!s.blockPtr) { blockless.push(s); continue; }
    let clips;
    try { clips = ce.clipStructs(buf, s.blockPtr, s.extent).map((c) => ce.decodeClip(buf, names, c, s.extent)); } catch (e) { bad.push(`${s.slotId}: ${e.message}`); continue; }
    if (!clips.length) { bad.push(`${s.slotId}: no CLIP struct`); continue; }
    const ids = cg.hitIdParams(clips);
    if (!ids.length) continue;
    donors.push({ slot: s, clips, ids, lastBlock: s.extent === buf.length });
  }
  return { ml, blockless, donors, bad };
}

// deterministic choice: most _hitDataId params, then a donor that is not the file's last block, then lowest id
function pickDonor(donors) {
  return [...donors].sort((a, b) =>
    (b.ids.length - a.ids.length) || (Number(a.lastBlock) - Number(b.lastBlock)) || (a.slot.slotId - b.slot.slotId))[0];
}

// ---------------------------------------------------------------------------------------------
// input selection
// ---------------------------------------------------------------------------------------------
const CANDIDATES = [
  "G:/omp works/MHRS-private/em001/re_chunk_000.pak/natives/stm/enemy/em001/00/mot/em001_00_00.motlist.528",
  "G:/tmp/slices/sr-q42/in/vanilla-em001_00_09.motlist.528",
  "G:/tmp/slices/sr-q42/in/natives/stm/enemy/em001/00/mot/em001_00_09.motlist.528",
  "G:/tmp/motq/natives/stm/enemy/em001/00/mot/em001_00_05.motlist.528",
  "G:/tmp/pgvan2/natives/stm/enemy/em001/00/mot/em001_00_09.motlist.528",
  "G:/omp works/MHRS-private/mesh-motion-probe/natives/stm/enemy/em001/00/mot/em001_00_00.motlist.528",
];

const tried = [];
let CHOSEN = null;
const consider = (file) => {
  if (CHOSEN) return;
  if (!fs.existsSync(file)) { tried.push({ file, why: "missing" }); return; }
  let buf, info;
  try { buf = read(file); info = inspect(buf); } catch (e) { tried.push({ file, why: `unreadable: ${e.message}` }); return; }
  if (!info.blockless.length) { tried.push({ file, why: `${info.ml.count} slots, none blockless` }); return; }
  if (!info.donors.length) { tried.push({ file, why: `${info.ml.count} slots, ${info.blockless.length} blockless, no donor block with a _hitDataId param` }); return; }
  CHOSEN = { file, buf, info };
};
if (opt.motlist) consider(path.resolve(opt.motlist));
else {
  for (const c of CANDIDATES) consider(c);
  if (!CHOSEN && opt.corpus) {
    const files = walk(path.resolve(opt.corpus));
    console.log(`scanning ${files.length} motlist(s) under ${path.resolve(opt.corpus)}`);
    for (const [i, f] of files.entries()) {
      consider(f);
      if (opt.verbose && i % 25 === 0) console.log(`  ${i}/${files.length} ${bname(f)}`);
      if (CHOSEN) break;
    }
  }
}

console.log(`clip-graft selftest (work ${WORK})`);
if (!CHOSEN) {
  console.log("FAIL  no input motlist with both a blockless slot and a hit-bearing donor block");
  for (const t of tried) console.log(`      ${t.file}: ${t.why}`);
  console.log("      pass --motlist <file> or --corpus <dir>");
  console.log("\nFAIL - 1 check(s)");
  process.exitCode = 1;
} else {
const IN = CHOSEN.file;
const inBuf = CHOSEN.buf;
const inLen = inBuf.length;
const ml = CHOSEN.info.ml;
const donorPick = pickDonor(CHOSEN.info.donors);
const donorId = donorPick.slot.slotId;

// prefer a blockless target whose payload has a frame length, so check E can run
let pmIn = null;
try { pmIn = parseMotlist(inBuf); } catch { pmIn = null; }
const lenOf = (slotId) => {
  if (!pmIn) return null;
  const e = pmIn.entries.find((x) => x.slotId === slotId);
  return e && Number.isFinite(e.frameLength) && e.frameLength > 0 ? e.frameLength : null;
};
const targetSlot = CHOSEN.info.blockless.find((s) => lenOf(s.slotId) !== null) ?? CHOSEN.info.blockless[0];
const targetId = targetSlot.slotId;

console.log(`  input   ${IN}`);
console.log(`  sha256  ${sha(inBuf)}  (${inLen} B, list "${ml.name}", ${ml.count} slots)`);
console.log(`  target  slot ${targetId} (record @${targetSlot.rec}, blockless: rec+0x00=${u64(inBuf, targetSlot.rec)}, rec+0x17=${inBuf[targetSlot.rec + COUNT_OFF]}, payload frames ${lenOf(targetId) ?? "n/a"})`);
console.log(`  donor   slot ${donorId} (block ${donorPick.slot.blockPtr}..${donorPick.slot.extent}, ${donorPick.clips.length} CLIP struct, ${donorPick.ids.length} _hitDataId param(s): ${donorPick.ids.map((p) => p.param.value).join(",")}${donorPick.lastBlock ? ", last block in the file" : ""})`);
console.log(`  blockless slots ${CHOSEN.info.blockless.length}, hit-bearing donors ${CHOSEN.info.donors.length}`);

const dStart = donorPick.slot.blockPtr;
const dEnd = donorPick.slot.extent;
const donorCountByte = inBuf[donorPick.slot.rec + COUNT_OFF];
const donorClips = donorPick.clips.length;

// premise check: the target really is blockless, and the donor's count byte really is its clip count
ok(u64(inBuf, targetSlot.rec) === 0 && inBuf[targetSlot.rec + COUNT_OFF] === 0,
  "premise: the chosen target slot is blockless in the input (rec+0x00 == 0 and rec+0x17 == 0)");
ok(donorCountByte === donorClips,
  `premise: the donor's rec+0x17 equals its CLIP-struct count (${donorCountByte} == ${donorClips})`);

// =============================================================================================
console.log("\n=== 1/2/3/6 graft: one blockless slot gets the donor's block");
const OUT1 = path.join(OUT, "graft.motlist.528");
const info1 = cg.graft(IN, OUT1, targetId, { donorSlotId: donorId });
const out1 = read(OUT1);
const ml1 = ce.readMotlist(out1);
const t1 = ml1.slots[targetSlot.index];
const newStart = info1.append.at;
console.log(`  graft: file ${info1.bytesIn} -> ${info1.bytesOut} B (+${info1.appended} = ${info1.append.pad} pad + ${info1.append.blockLen} block at ${newStart}, delta ${info1.append.delta})`);
console.log(`         ${info1.append.candidates} in-block pointer(s) relocated: ${Object.entries(info1.append.byClass).map(([k, v]) => `${k} ${v}`).join(", ")}`);
console.log(`         changed below the append: ${info1.changedBelow.bytes} byte(s) in ${info1.changedBelow.runs.length} run(s): ${info1.changedBelow.runs.map((r) => `${r.start}..${r.end - 1}`).join(", ")}`);

// ---- 1: the slot decodes, and its count byte is the donor's clip count ----------------------
{
  let rs = null;
  try { rs = ce.readSlot(out1, ce.loadNames(), targetId); } catch (e) { rs = null; console.log(`      readSlot: ${e.message}`); }
  const decoded = rs ? rs.clips.length : -1;
  ok(rs !== null && decoded === donorClips && out1[t1.rec + COUNT_OFF] === donorClips && t1.blockPtr === newStart,
    `1  the target slot decodes after the graft and rec+0x17 equals the donor block's clip count`,
    `rec+0x00 0 -> ${t1.blockPtr}, rec+0x17 0 -> ${out1[t1.rec + COUNT_OFF]}, decoded ${decoded} CLIP struct(s), donor ${donorClips}`);
}

// ---- 1b: the copied block's trailing tables satisfy u64@tbl+8 == tbl+16 ---------------------
// This is the invariant `fixCopiedTrailingSelfPtr` exists for: a table's selfPtr is not in the value-range scan's
// reach when it holds the block's one-past-end address, so a plain copy can carry the DONOR's absolute value into the
// new file. `verifyGraft` sees it for a table that decodes, and motsim skips the word when the count is 0, so this
// assertion is the only one that covers the count-0 shape (em057_00 2:309 was exactly that).
{
  const names = ce.loadNames();
  const tables = [];
  let bad = null;
  for (const cs of ce.clipStructs(out1, t1.blockPtr, t1.extent)) {
    let c;
    try { c = ce.decodeClip(out1, names, cs, t1.extent); } catch (e) { bad = bad ?? e.message; continue; }
    const tr = c.trailing;
    if (!tr || tr.at === undefined || tr.at === null) continue;
    if (tr.at < newStart) continue;                       // a table the copy did not come with
    tables.push(tr);
    if (tr.pointerMismatch) bad = bad ?? `table ${tr.at}: u64@tbl+8 = ${tr.entriesAt} != tbl+16 (${tr.at + 16})`;
  }
  ok(tables.length > 0 && bad === null,
    `1b every trailing table inside the copied block keeps u64@tbl+8 == tbl+16`,
    bad ?? (tables.length ? `${tables.length} table(s) inside the copy: ${tables.map((t) => `${t.at}(count ${t.count})`).join(", ")}` : "no trailing table inside the copied block: the control would be vacuous"));
}

// ---- 2: donor untouched, every other record untouched --------------------------------------
{
  const donorSame = out1.subarray(dStart, dEnd).equals(inBuf.subarray(dStart, dEnd));
  const movedPtr = [];
  const movedCount = [];
  for (const s of ml.slots) {
    const s1 = ml1.slots[s.index];
    if (!s1 || s1.rec !== s.rec) { movedPtr.push(`${s.slotId}: record @${s.rec} -> @${s1 ? s1.rec : "missing"}`); continue; }
    if (s.rec === targetSlot.rec) continue;
    if (u64(out1, s1.rec) !== u64(inBuf, s.rec)) movedPtr.push(`${s.slotId}: ${u64(inBuf, s.rec)} -> ${u64(out1, s1.rec)}`);
    if (out1[s1.rec + COUNT_OFF] !== inBuf[s.rec + COUNT_OFF]) movedCount.push(`${s.slotId}: ${inBuf[s.rec + COUNT_OFF]} -> ${out1[s1.rec + COUNT_OFF]}`);
  }
  ok(donorSame, "2a the donor slot's block is byte-identical before and after", `${dStart}..${dEnd} (${dEnd - dStart} B)`);
  ok(movedPtr.length === 0 && movedCount.length === 0,
    `2b every other slot's rec+0x00 (and rec+0x17) is unchanged, and their records did not move`,
    `${ml.count - 1} other slot(s)${movedPtr.length ? `; moved: ${movedPtr.slice(0, 4).join("; ")}` : ""}${movedCount.length ? `; count bytes: ${movedCount.slice(0, 4).join("; ")}` : ""}`);
}

// ---- 3: the diff is exactly the target record plus the append ------------------------------
{
  const runs = cg.diffRuns(inBuf, out1);
  const allowed = (i) => (i >= targetSlot.rec && i < targetSlot.rec + 8) || i === targetSlot.rec + COUNT_OFF || i >= inLen;
  const bad = [];
  for (const r of runs) for (let i = r.start; i < r.end; i += 1) if (!allowed(i)) bad.push(i);
  const ptrChanged = runs.some((r) => r.start < targetSlot.rec + 8 && r.end > targetSlot.rec);
  const countChanged = runs.some((r) => r.start <= targetSlot.rec + COUNT_OFF && r.end > targetSlot.rec + COUNT_OFF);
  const padZero = out1.subarray(inLen, newStart).every((x) => x === 0);
  const appended = info1.bytesOut - info1.bytesIn;
  ok(bad.length === 0, `3a every changed byte is inside the target record (pointer word / count byte) or the appended region`,
    `${runs.length} run(s), ${runs.reduce((n, r) => n + (r.end - r.start), 0)} byte(s) changed, outside: ${bad.length ? bad.slice(0, 8).join(",") : "none"}`);
  ok(ptrChanged && countChanged, "3b the two record fields really did change (the diff test is not vacuous)",
    `pointer word @${targetSlot.rec}: ${u64(inBuf, targetSlot.rec)} -> ${u64(out1, targetSlot.rec)}; count byte @${targetSlot.rec + COUNT_OFF}: ${inBuf[targetSlot.rec + COUNT_OFF]} -> ${out1[targetSlot.rec + COUNT_OFF]}`);
  ok(appended === info1.append.pad + info1.append.blockLen && padZero,
    "3c exactly pad + block bytes were appended and the pad is zero",
    `+${appended} B = ${info1.append.pad} pad + ${info1.append.blockLen} block; pad zero ${padZero}`);
  // the copy itself must be the donor's block, byte for byte, at every offset no pointer candidate covers
  const covered = new Set();
  for (let o = dStart; o + 8 <= dEnd; o += 8) {
    const v = u64(inBuf, o);
    if (v < dStart || v >= dEnd) continue;
    for (let k = 0; k < 8; k += 1) covered.add(o - dStart + k);
  }
  let differ = 0;
  for (let r = 0; r < dEnd - dStart; r += 1) if (!covered.has(r) && out1[newStart + r] !== inBuf[dStart + r]) differ += 1;
  ok(differ === 0, "3d the appended copy equals the donor block byte for byte outside the relocated pointer words",
    `${covered.size} byte(s) inside ${info1.append.candidates} pointer candidate word(s) skipped, ${differ} other byte(s) differ`);
}

// ---- 6: the container still parses, twice, independently ----------------------------------
{
  let mlR = null;
  try { mlR = ce.readMotlist(out1); } catch (e) { mlR = null; console.log(`      readMotlist: ${e.message}`); }
  ok(mlR !== null && mlR.count === ml.count, "6a readMotlist on the output parses and the slot count is unchanged", `slots ${ml.count} -> ${mlR ? mlR.count : "parse failed"}`);
  let p1 = null, p0 = null;
  try { p1 = parseMotlist(out1); } catch (e) { console.log(`      parseMotlist(out): ${e.message}`); }
  try { p0 = parseMotlist(inBuf); } catch (e) { console.log(`      parseMotlist(in): ${e.message}`); }
  const sameShapes = p1 && p0
    && p1.summary.entryCount === p0.summary.entryCount
    && p1.header.name === p0.header.name
    && p1.issues.length === p0.issues.length
    && p1.summary.unparsedPayloads === p0.summary.unparsedPayloads
    && JSON.stringify(p1.entries.map((e) => e.clipName ?? null)) === JSON.stringify(p0.entries.map((e) => e.clipName ?? null));
  ok(sameShapes, "6b the independent reader (motlist.mjs) reports the same entry count / name / clip names and no new issue",
    p1 && p0 ? `entries ${p0.summary.entryCount} -> ${p1.summary.entryCount}, issues ${p0.issues.length} -> ${p1.issues.length}, unparsed ${p0.summary.unparsedPayloads} -> ${p1.summary.unparsedPayloads}` : "parse failed");
}

// =============================================================================================
// A single --hit on a donor with several distinct ids is REFUSED since 2026-11-07: it would flatten
// every window of the move onto one attack record. Check the refusal, then do the real renumbering with
// --hit-add, which preserves the 1:1 structure.
console.log("\n=== 4 --hit refusal, then --hit-add: the copied block's _hitDataId params move, the donor's do not");
{
  let refused = null;
  try { cg.graft(IN, path.join(OUT, "never-collapse.motlist.528"), targetId, { donorSlotId: donorId, hit: [41] }); } catch (e) { refused = e.message; }
  ok(refused !== null && /collapse them onto one attack record/.test(refused),
    "4a0 a single --hit on a donor with several distinct ids is refused", refused ? refused.slice(0, 90) : "NOT refused");
  ok(!fs.existsSync(path.join(OUT, "never-collapse.motlist.528")), "4a0b the refused run wrote no file");
}
const OUT2 = path.join(OUT, "graft-hit41.motlist.528");
const ADD = 100;
const info2 = cg.graft(IN, OUT2, targetId, { donorSlotId: donorId, hitAdd: ADD });
{
  const out2 = read(OUT2);
  const newStart2 = info2.append.at;
  const names = ce.loadNames();
  const clips2 = ce.clipStructs(out2, newStart2, out2.length).map((c) => ce.decodeClip(out2, names, c, out2.length));
  const ids2 = cg.hitIdParams(clips2);
  // a param whose original value already is 41 does not change, so it may not appear in the changed set
  const expect = ids2.filter((p, i) => (donorPick.ids[i] ? donorPick.ids[i].param.value + ADD !== donorPick.ids[i].param.value : true)).map((p) => p.param.at + 16);
  const aligned = expect.every((o) => o % 4 === 0);
  const changedWords = [];
  for (let o = 0; o + 4 <= Math.min(out1.length, out2.length); o += 4) if (out1.readUInt32LE(o) !== out2.readUInt32LE(o)) changedWords.push(o);
  ok(out1.length === out2.length, "4a the two runs produced the same file length", `${out1.length} vs ${out2.length}`);
  ok(ids2.length === donorPick.ids.length && ids2.length > 0 && aligned && sameSet(changedWords, expect),
    "4b --hit-add changed exactly the copied block's _hitDataId param words (and nothing else)",
    `${changedWords.length} word(s) changed: ${changedWords.join(",")}; expected the ${expect.length} _hitDataId word(s) ${expect.join(",")}${aligned ? "" : " (NOT 4-aligned)"}`);
  const donorVals = donorPick.ids.map((p) => p.param.value);
  ok(JSON.stringify([...new Set(values(clips2))].sort((a, b) => a - b)) === JSON.stringify([...new Set(donorVals.map((v) => v + ADD))].sort((a, b) => a - b)),
    "4c every copied _hitDataId is its donor value + 100 (distinct ids stay distinct)",
    `values ${values(clips2).join(",")} vs donor ${donorVals.join(",")}`);
  let donorClipsAfter = null;
  try { donorClipsAfter = ce.readSlot(out2, names, donorId).clips; } catch (e) { console.log(`      readSlot(donor): ${e.message}`); }
  ok(donorClipsAfter !== null && JSON.stringify(values(donorClipsAfter)) === JSON.stringify(values(donorPick.clips)),
    "4d the donor slot's own _hitDataId values are untouched",
    `donor values ${values(donorPick.clips).join(",")} -> ${donorClipsAfter ? values(donorClipsAfter).join(",") : "unreadable"}`);
  ok(out2.subarray(dStart, dEnd).equals(inBuf.subarray(dStart, dEnd)) && out2.subarray(dStart, dEnd).equals(out1.subarray(dStart, dEnd)),
    "4e the donor block bytes are identical in the input and in both outputs", `${dStart}..${dEnd}`);
}

// =============================================================================================
console.log("\n=== 5 must-fail: each refusal fires and none writes a file");
{
  const f1 = path.join(OUT, "mustfail-target-has-block.motlist.528");
  let e1 = null;
  try { cg.graft(IN, f1, donorId, { donorSlotId: donorId }); } catch (e) { e1 = e.message; }
  ok(e1 !== null && /already has a CLIP block/.test(e1) && /hits\.mjs/.test(e1) && !fs.existsSync(f1),
    "5a grafting onto a slot that already has a block is refused, points at hits.mjs, and writes nothing",
    e1 ? e1.slice(0, 160) : "NOT REFUSED");

  const f2 = path.join(OUT, "mustfail-hit-range.motlist.528");
  let e2 = null;
  try { cg.graft(IN, f2, targetId, { donorSlotId: donorId, hit: [65536] }); } catch (e) { e2 = e.message; }
  ok(e2 !== null && /0\.\.65535/.test(e2) && !fs.existsSync(f2),
    "5b a --hit value outside 0..65535 is refused and writes nothing",
    e2 ? e2.slice(0, 160) : "NOT REFUSED");

  const f3 = path.join(OUT, "mustfail-donor-blockless.motlist.528");
  let e3 = null;
  try { cg.graft(IN, f3, targetId, { donorSlotId: targetId }); } catch (e) { e3 = e.message; }
  ok(e3 !== null && /has no CLIP block/.test(e3) && !fs.existsSync(f3),
    "5c a blockless donor (the target cannot be its own donor) is refused and writes nothing", e3 ? e3.slice(0, 160) : "NOT REFUSED");
}

// =============================================================================================
console.log("\n=== E --to-slot-end: the windows are rescaled onto the target slot's own length");
const OUT3 = path.join(OUT, "graft-toslotend.motlist.528");
{
  let info3 = null, e4 = null;
  try { info3 = cg.graft(IN, OUT3, targetId, { donorSlotId: donorId, toSlotEnd: true }); } catch (e) { e4 = e.message; }
  ok(info3 !== null && Number.isFinite(info3.targetLen),
    "E1 --to-slot-end runs and resolves the target slot's frame length",
    info3 ? `target slot ${targetId} = ${info3.targetLen} frames; donor clip frames ${donorPick.clips.map((c) => c.frames).join(",")}` : String(e4));
  if (info3) {
    const out3 = read(OUT3);
    const names = ce.loadNames();
    const before = cg.hitTracks(donorPick.clips);
    const after = cg.hitTracks(ce.clipStructs(out3, info3.append.at, out3.length).map((c) => ce.decodeClip(out3, names, c, out3.length)));
    const want = [];
    for (const { ci, clip: c, track: t } of before) {
      if (!t.window) continue;
      const s = info3.targetLen / c.frames;
      let start = Math.round(t.window.start * s);
      let end = Math.round(t.window.end * s);
      if (start < 0) start = 0;
      if (end < start) end = start;
      if (end > info3.targetLen) end = info3.targetLen;
      if (start > end) start = end;
      want.push({ ci, ti: t.index, start, end });
    }
    const got = after.filter((x) => x.track.window).map((x) => ({ ci: x.ci, ti: x.track.index, start: x.track.window.start, end: x.track.window.end }));
    const same = want.length > 0 && want.length === got.length
      && want.every((w, i) => w.ci === got[i].ci && w.ti === got[i].ti && Math.abs(w.start - got[i].start) < 1e-3 && Math.abs(w.end - got[i].end) < 1e-3);
    ok(same, "E2 every copied hit-track window equals the proportional remap onto the target length",
      `want ${want.map((w) => `c${w.ci}t${w.ti}[${w.start},${w.end}]`).join(" ")}; got ${got.map((w) => `c${w.ci}t${w.ti}[${w.start},${w.end}]`).join(" ")}`);
    const outside = cg.diffRuns(out1, out3, 0, info3.append.at).length === 0
      && cg.diffRuns(out1, out3, info3.append.at + info3.append.blockLen, Math.max(out1.length, out3.length)).length === 0;
    ok(outside, "E3 the retime changes nothing below the append and nothing past the block",
      `file ${info1.bytesOut} vs ${info3.bytesOut} B`);
    // E4 pins the 2026-11-07 defect: the keys were rescaled onto the target length but the clip's own
    // `frames` stayed at the donor's, so a short donor on a long slot produced windows past the clip end
    // (observed: 12-frame donor, 108-frame slot, windows 0..108, clip frames 12). hits.mjs gates on
    // window_end <= clip.frames and vanilla holds it in 186/186 tracks, so the length must move with the keys.
    const framesAfter = ce.clipStructs(out3, info3.append.at, out3.length)
      .map((c) => ce.decodeClip(out3, names, c, out3.length));
    const framesOk = framesAfter.every((c) => Math.abs(Number(c.frames) - info3.targetLen) < 1e-3);
    ok(framesOk, "E4 after --to-slot-end the clip's own frames equals the target slot's length",
      `targetLen ${info3.targetLen}; clip frames ${framesAfter.map((c) => c.frames).join(",")}`);
    const inRange = framesAfter.every((c) => (c.tracks || []).every((t) => !t.window || t.window.end <= Number(c.frames) + 1e-3));
    ok(inRange, "E5 no hit window extends past its own clip's frame count",
      `${framesAfter.map((c) => `clip ${c.frames}f: ` + (c.tracks || []).filter((t) => t.window).map((t) => `[${t.window.start},${t.window.end}]`).join(" ")).join(" | ")}`);
  } else {
    ok(false, "E2 every copied hit-track window equals the proportional remap onto the target length", "no output to compare, see E1");
    ok(false, "E3 the retime changes nothing below the append and nothing past the block", "no output to compare, see E1");
  }
}

// =============================================================================================
console.log("\n=== F CLI: refusals exit 1 on stderr, and --json reproduces the in-process run");
{
  const c1 = path.join(OUT, "cli-mustfail-block.motlist.528");
  const r1 = node([TOOL, IN, c1, String(donorId), "--donor", String(donorId)]);
  ok(r1.code === 1 && /already has a CLIP block/.test(r1.out) && !fs.existsSync(c1),
    "F1 the CLI exits 1 and prints the refusal for a target that already has a block",
    r1.err ? `spawn error: ${r1.err}` : `exit ${r1.code}; ${(r1.out.split(/\r?\n/).find((l) => /ERROR/.test(l)) ?? "").slice(0, 140)}`);

  const c2 = path.join(OUT, "cli-mustfail-hit.motlist.528");
  const r2 = node([TOOL, IN, c2, String(targetId), "--donor", String(donorId), "--hit", "65536"]);
  ok(r2.code === 1 && /0\.\.65535/.test(r2.out) && !fs.existsSync(c2),
    "F2 the CLI exits 1 and prints the range check for --hit 65536",
    r2.err ? `spawn error: ${r2.err}` : `exit ${r2.code}; ${(r2.out.split(/\r?\n/).find((l) => /ERROR/.test(l)) ?? "").slice(0, 140)}`);

  const c3 = path.join(OUT, "cli-json.motlist.528");
  const r3 = node([TOOL, IN, c3, String(targetId), "--donor", String(donorId), "--json"]);
  let parsed = null;
  try { parsed = JSON.parse(r3.out.trim()); } catch { parsed = null; }
  ok(r3.code === 0 && parsed !== null && parsed.target && parsed.target.countAfter === donorClips && fs.existsSync(c3),
    "F3 `--json` prints one parseable accounting object and writes the file",
    r3.err ? `spawn error: ${r3.err}` : `exit ${r3.code}; countAfter ${parsed && parsed.target ? parsed.target.countAfter : "unparsed"}`);
  ok(fs.existsSync(c3) && read(c3).equals(out1), "F4 the CLI run is byte-identical to the in-process run", fs.existsSync(c3) ? sha(read(c3)).slice(0, 16) : "missing");
}

// =============================================================================================
// accounting + summary
const accounting = {
  when: new Date().toISOString(),
  node: process.version,
  input: { file: IN, sha256: sha(inBuf), bytes: inLen, list: ml.name, slots: ml.count },
  choice: { targetId, donorId, blocklessSlots: CHOSEN.info.blockless.length, hitBearingDonors: CHOSEN.info.donors.length, donorLastBlock: donorPick.lastBlock },
  graft: info1,
  hit41: { ops: info2.patches.ops, words: info2.patches.words, notes: info2.patches.notes },
  outputs: {
    graft: { file: OUT1, sha256: sha(read(OUT1)), bytes: info1.bytesOut },
    hit41: { file: OUT2, sha256: sha(read(OUT2)), bytes: info2.bytesOut },
  },
  checks: { fails },
};
if (fs.existsSync(OUT3)) accounting.outputs.toslotend = { file: OUT3, sha256: sha(read(OUT3)), bytes: read(OUT3).length };
fs.writeFileSync(path.join(WORK, "accounting.json"), `${JSON.stringify(accounting, null, 1)}\n`);

console.log(`\naccounting -> ${path.join(WORK, "accounting.json")}`);
console.log(`${fails ? `FAIL - ${fails} check(s)` : "PASS - every check"}`);
process.exitCode = fails ? 1 : 0;
}
