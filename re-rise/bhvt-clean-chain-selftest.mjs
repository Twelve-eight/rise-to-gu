#!/usr/bin/env node
// bhvt-clean-chain-selftest.mjs -- standalone regression selftest for `buildCleanMotionChain` (bhvt-write.mjs).
//
// Why: `buildCleanMotionChain` is what replaced the raw `cloneSubtree(Attack/SomerSault)` donor, and a regression in it
// ships attacker states that carry the donor's physics (EnemyPosAccelSet, EnemySafeLanding, non-zero stance, ground-check
// edges) -- green parsers, broken fights. This test pins the positive shape on the SERIALISED bytes with two independent
// readers (bhvt.mjs parseBhvt/checkTree and bhvt-write.parseFsm) plus the semantic gate, and it pins five must-fail
// controls so a "helpful" relaxation in the builder or in the gate cannot pass silently.
//
//   positive : 6-phase chain under Attack, 9 nodes, 0 structural defects, fsm-semantic-check exit 0 / 0 violations
//   negative : empty phases[]            -> builder throws
//              missing donor node       -> builder throws
//              duplicate phase names    -> builder throws
//              stance_param 1 phase     -> fsm-semantic-check exit 1 (forbidden / non-ground stance)
//              truncated serialised FSM -> rejected by the readers or by the gate (never exit 0)
//
// Input is the repository baseline FSM (pinned SHA-256); nothing is read from G:/tmp or the retail install.
// Usage: node MHRS/tools/bhvt-clean-chain-selftest.mjs
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url)).replace(/\\/g, "/");
const WS = path.resolve(HERE, "../..").replace(/\\/g, "/");
const DUMP = `${WS}/MHRS-private/rszmhrise.json`;
const INPUT = `${WS}/MHRS-private/deploy-sets/em001-dreadqueen/baseline/tree/natives/stm/enemy/em001/common/motion_fsm/em001.motfsm2.43`;
// Re-pin this after a deliberate baseline regeneration; the value is printed on mismatch.
const INPUT_SHA = "7b5f5d97ea6da2c2220f0f4e73aa7c62cd682753f4b73a3c1ff9796d648bb8c3";
const GATE = `${HERE}/fsm-semantic-check.mjs`;
const NEW_NAME = "CleanChainSelftest";
const DONOR = "Attack/SomerSault";
const SLOTS = ["2:214", "2:215", "2:216", "2:217", "2:218", "2:219"];

const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const fail = [];
const ck = (ok, msg) => { console.log(`${ok ? "PASS" : "FAIL"} ${msg}`); if (!ok) fail.push(msg); return ok; };
const mustThrow = (label, fn, re) => {
  try { fn(); return ck(false, `${label} (expected a throw, got none)`); }
  catch (e) {
    const ok = re ? re.test(e.message) : true;
    return ck(ok, `${label} (${String(e.message).split("\n")[0].slice(0, 110)})`);
  }
};

const W = await import(`file:///${HERE}/bhvt-write.mjs`);
const { parseBhvt, checkTree, indexTree } = await import(`file:///${HERE}/bhvt.mjs`);
const dump = JSON.parse(fs.readFileSync(DUMP, "utf8"));
const input = fs.readFileSync(INPUT);
ck(sha(input) === INPUT_SHA, `baseline FSM matches pin ${INPUT_SHA} (got ${sha(input)})`);
const base = parseBhvt(input);
const baseCheck = checkTree(base.nodes);
ck(baseCheck.reachable === base.nodes.length, `input tree fully reachable (${baseCheck.reachable}/${base.nodes.length})`);

const TMP = fs.mkdtempSync(path.join("G:/tmp", "bhvt-clean-chain-selftest-"));  // never C:, per the workspace rule
const gateOn = (file, extra = []) => {
  const r = spawnSync(process.execPath, [GATE, file, "--subtree", `Attack/${NEW_NAME}`, "--json", ...extra], { encoding: "utf8", maxBuffer: 16 << 20 });
  let parsed = null;
  try { parsed = JSON.parse(r.stdout); } catch { /* reported by the caller */ }
  return { code: r.status ?? 1, parsed, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
};
const phaseNames = (n) => Array.from({ length: n }, (_, i) => `Phase${String(i).padStart(2, "0")}`);

try {
  // ---------------------------------------------------------------- positive -------------------------------------------------
  const model = W.parseFsm(input);
  W.nodeNames(model);
  const built = W.buildCleanMotionChain(model, DONOR, NEW_NAME, {
    dump,
    phases: SLOTS.map((s) => ({ bank: Number(s.split(":")[0]), motion: Number(s.split(":")[1]) })),
    groundStanceOnFirstAndLast: true,
  });
  ck(built.nodes.length === SLOTS.length + 3, `builder returns ${built.nodes.length} nodes (root + Init + End + ${SLOTS.length} phases)`);
  const out = W.serializeFsm(model);
  const outFile = `${TMP}/clean-chain.motfsm2.43`;
  fs.writeFileSync(outFile, out);
  ck(fs.readFileSync(outFile).equals(out), `serialised output written ${out.length} B sha ${sha(out).slice(0, 16)}`);

  // Independent reader 1: bhvt.mjs over the serialised bytes.
  const parsed = parseBhvt(out);
  const chk = checkTree(parsed.nodes);
  ck(chk.nodes === baseCheck.nodes + SLOTS.length + 3, `nodes ${baseCheck.nodes} -> ${chk.nodes} (+${SLOTS.length + 3})`);
  ck(chk.uniqueKeys === chk.nodes, `unique (id, exId) keys ${chk.uniqueKeys}/${chk.nodes}`);
  ck(chk.badChild === 0 && chk.badState === 0 && chk.badParentEx === 0, `checkTree defects child=${chk.badChild} state=${chk.badState} parentEx=${chk.badParentEx}`);
  ck(chk.reachable === chk.nodes, `every node reachable from the root ${chk.reachable}/${chk.nodes}`);

  const tree = indexTree(parsed.nodes);
  const chainRoot = parsed.nodes.find((n) => tree.path(n) === `Attack/${NEW_NAME}`);
  ck(!!chainRoot, `Attack/${NEW_NAME} exists in the serialised tree`);
  const kidNames = chainRoot ? chainRoot.children.map((c, i) => tree.byKey.get(`${c}:${chainRoot.childrenEx[i]}`)?.name) : [];
  ck(JSON.stringify(kidNames) === JSON.stringify(["Init", "End", ...phaseNames(SLOTS.length)]), `children = ${kidNames.join(",")}`);

  // Independent reader 2 + the semantic gate.
  const rt = W.serializeFsm(W.parseFsm(out));
  ck(Buffer.compare(out, rt) === 0, `round-trip byte identical (${rt.length} B)`);
  const good = gateOn(outFile, ["--expect-slots", SLOTS.join(",")]);
  ck(good.code === 0, `fsm-semantic-check exit ${good.code}`);
  ck(good.parsed?.violations?.length === 0, `semantic violations ${good.parsed?.violations?.length ?? "?"}`);
  ck(good.parsed?.counts?.phases === SLOTS.length, `gate saw ${good.parsed?.counts?.phases} phases`);
  ck(good.parsed?.phases?.every((p, i) => p.name === phaseNames(SLOTS.length)[i] && (p.motionPairs ?? []).map(([b, m]) => `${b}:${m}`).join("+") === SLOTS[i]),
    `gate read the slots in order ${good.parsed?.phases?.map((p) => (p.motionPairs ?? []).map(([b, m]) => `${b}:${m}`).join("+")).join(",") ?? "?"}`);

  // ---------------------------------------------------------------- negatives -----------------------------------------------
  mustThrow("negative: empty phases[] rejected", () => {
    const m = W.parseFsm(input);
    W.buildCleanMotionChain(m, DONOR, NEW_NAME, { dump, phases: [] });
  }, /non-empty phases/);

  mustThrow("negative: missing donor rejected", () => {
    const m = W.parseFsm(input);
    W.buildCleanMotionChain(m, "Attack/NoSuchDonor", NEW_NAME, { dump, phases: [{ bank: 2, motion: 214 }] });
  }, /no donor node/);

  mustThrow("negative: duplicate phase names rejected", () => {
    const m = W.parseFsm(input);
    W.buildCleanMotionChain(m, DONOR, NEW_NAME, { dump, phases: [{ bank: 2, motion: 214, name: "Same" }, { bank: 2, motion: 215, name: "Same" }] });
  }, /duplicate phase names/);

  {
    const m = W.parseFsm(input);
    W.buildCleanMotionChain(m, DONOR, NEW_NAME, {
      dump,
      phases: SLOTS.map((s, i) => ({ bank: Number(s.split(":")[0]), motion: Number(s.split(":")[1]), stance: i === 2 ? 1 : undefined })),
    });
    const dirty = W.serializeFsm(m);
    const dirtyFile = `${TMP}/stance1.motfsm2.43`;
    fs.writeFileSync(dirtyFile, dirty);
    const r = gateOn(dirtyFile);
    ck(r.code === 1, `negative: stance_param 1 phase rejected by the gate (exit ${r.code})`);
    ck((r.parsed?.violations ?? []).some((v) => v.fields?.stance_param === 1 && v.rule === "forbidden-action"),
      `violation names the non-ground stance (${JSON.stringify((r.parsed?.violations ?? []).map((v) => [v.rule, v.className?.split(".").pop(), v.fields]))})`);
  }

  {
    const truncated = out.subarray(0, Math.floor(out.length * 0.9));
    const truncFile = `${TMP}/truncated.motfsm2.43`;
    fs.writeFileSync(truncFile, truncated);
    let readerRejected = false, why = "";
    try { parseBhvt(truncated); } catch (e) { readerRejected = true; why = `bhvt.mjs: ${e.message}`; }
    if (!readerRejected) { try { W.parseFsm(truncated); } catch (e) { readerRejected = true; why = `bhvt-write: ${e.message}`; } }
    const r = readerRejected ? { code: 2 } : gateOn(truncFile);
    ck(readerRejected || r.code !== 0, `negative: truncated FSM rejected (${readerRejected ? why.slice(0, 90) : `gate exit ${r.code}`})`);
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${fail.length ? `${fail.length} FAILED` : "ALL PASS"}  (temp ${TMP} removed)`);
if (fail.length) process.exitCode = 1;
