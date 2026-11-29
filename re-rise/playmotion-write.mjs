#!/usr/bin/env node
// playmotion-write.mjs -- WHICH fields of an EnemyPlayMotion instance the engine actually reads, and
// the writes that put a (bank, motion) pair there.
//
// Why this exists (2026-11-08, S-E dead-write fix): the port writer (bhvt-write.cloneSubtree's pair
// rewrite and newstate.mjs 2d's repoint patches) only ever rewrote the pair it *found*. For an
// EnemyPlayMotion whose `_PlayType` is 1..21 the engine does not read the inline `v3_BankID`/
// `v4_MotionID` at all -- it walks `_MotInfo` -- so a template that carries the plan's pair ONLY
// inline (the usual shape: inline == the host clip, chain == a bank-50 motion tree) got a "dead
// write": the build reported the slot as landed while the state kept playing the tree. Six such rows
// existed fleet-wide (em027_00 plan:119/127/130/131, em046_00 plan:344/345).
//
// The rule implemented here is the engine's own selector, read off the disassembly
// (docs/analysis/re/PlayType-reports/playtype.md and DeadWrite-reports/deadwrite.md):
//   consumer = snow.enemy.fsm.action.EnemyPlayMotion._PlayType
//   _PlayType 0      inline v3_BankID/v4_MotionID; _MotInfo is never touched          -> family "inline"
//   _PlayType 1..15  the _MotInfo chain: MultiMotInfo._Id._A.._F selected by the enemy's IdleType
//   _PlayType 21     the _MotInfo chain (MureDirPush, still a chain read)             -> family "chain"
//   _PlayType 16..20 case bodies call the enemy vtable slot +0x2D0 with r8b=0..4 and fall back to
//                    the inline pair; _MotInfo is NOT read -- writing the chain there is a no-op
//                                                                                     -> family "inline"
//   _PlayType >= 22  `ja` to the epilogue, the request proceeds on the unchanged inline pair
//                                                                                     -> family "inline"
//   no _PlayType     via.motion.Fsm2ActionPlayMotion carries no such field              -> family "inline"
//   any other class  not the engine class (e.g. Em089_05PlayBlendMultiMotionBase, which has
//                    _PlayType/_MotInfo of its own but is played by another consumer): keep the old
//                    "rewrite whichever pair matched" behaviour                        -> family "any"
//
// pt 1..21 with `_MotInfo == null` is an unguarded native dereference (the engine crashes), so no
// writer may ever produce it. This module never clears `_MotInfo`; it only writes MotID leaves, and a
// chain with no reachable MotID (nothing to write) is reported through `chain.length === 0`.
//
// COMPLETENESS of the chain write, and why it is not just `_C`/`_D`:
//   getMotIdByIdleType @0xd52d40 picks a slot with a fallback chain
//     idle0: A->C->E   idle1: B->D->F   idle2: C->A->E   idle3: D->B->F   idle4: E->A->C   idle5: F->B->D
//   so writing only _C/_D is the *minimum* that covers all six IdleTypes ONLY when _A/_B/_E/_F are
//   empty. The 12 926 reachable PlayMotions of the 31-tree fleet show they often are not (PT1 with
//   A=0:1 B=0:2 C=0:3 D=0:4; PT3 with A=50:1 B=50:3), and an idle-0 lookup would then stop at the
//   stale _A before ever reaching the written _C. planWrites() therefore writes EVERY MotID reachable
//   from _MotInfo -- for a LeftRightMotInfo that is both sides (S-G: "writing one side leaves the
//   other side on the host tree"), for a SequenceMotInfo every _MotList entry (_PlaySequenceMotIndex
//   is a runtime cursor that is not in the schema), for a Damage*Direction*MotInfo every direction.
//   docs/reference/FOR-SE-REPLY.md sec.126.4/126.5 measured both variants on em027_00 (C/D only, and
//   A..F) and found the same landed/repoint-verify result with no byte change outside the four rows.
//
// This file only *plans* writes; the callers apply them (bhvt-write's SegEdit patch callback and
// newstate's `rsz.mjs set` patch list), so there is exactly one place that decides the target field.
// SPDX-License-Identifier: MIT

import { classLayout } from "./rsz.mjs";

const PLAY = /PlayMotion$/;
const MOTID = /MotID$/;
const MAX_DEPTH = 8;                 // the audited reader's bound (port/helpers/motion-pairs.mjs)

export const isPlaceholder = (b, m) => (b >>> 0) === 0 && ((m >>> 0) === 0 || (m >>> 0) === 0xffffffff);

/** Object/UserData references of one instance, honouring array fields. */
function objectRefs(parsed, dump, index) {
  const inst = parsed.instances[index];
  if (!inst) return [];
  let cls = null;
  try { cls = classLayout(dump, inst.typeHash, parseInt(inst.crc, 16)); } catch { return []; }
  const out = [];
  for (const f of cls?.fields ?? []) {
    if (f.type !== "Object" && f.type !== "UserData") continue;
    const v = inst.fields[f.name];
    if (f.array) {
      if (Array.isArray(v)) v.forEach((x, k) => { if (typeof x === "number" && x > 0 && x < parsed.instances.length) out.push([`${f.name}[${k}]`, x]); });
      continue;
    }
    if (typeof v === "number" && v > 0 && v < parsed.instances.length) out.push([f.name, v]);
  }
  return out;
}

/** Which field family the engine reads for an action instance of `className` with `playType`. */
export function familyOf(className, playType) {
  if (!PLAY.test(className ?? "")) return "any";
  if (playType === null) return "inline";
  if (playType === 0 || playType >= 22) return "inline";
  if (playType >= 16) return "inline";          // 16..20: vtable +0x2D0, inline pair is the null fallback
  return "chain";                               // 1..15 and 21
}

/**
 * What one action instance plays and, when it reads the chain, every MotID leaf it can reach.
 * Returns:
 *   { instance, className, playType, family, motInfo,
 *     inline: { instance, bankField, motField, bank, mot, has },
 *     chain:  [{ instance, label, bank, mot, real }] }   // pre-order, real = not a (0,0)/0xffffffff placeholder
 */
export function engineSlots(parsed, dump, root) {
  const inst = parsed?.instances?.[root];
  if (!inst) throw new Error(`instance ${root} is not in this segment`);
  const F = inst.fields ?? {};
  const playType = typeof F._PlayType === "number" ? F._PlayType : null;
  const chain = [];
  const seen = new Set([root]);
  const walk = (i, label, depth) => {
    if (depth > MAX_DEPTH || !Number.isInteger(i) || i <= 0 || i >= parsed.instances.length || seen.has(i)) return;
    seen.add(i);
    const x = parsed.instances[i];
    if (!x) return;
    const XF = x.fields ?? {};
    if (MOTID.test(x.className ?? "") && "_BankID" in XF) {
      chain.push({
        instance: i, label,
        bank: (XF._BankID ?? 0) >>> 0, mot: (XF._MotionID ?? 0) >>> 0,
        real: !isPlaceholder(XF._BankID, XF._MotionID),
      });
      return;
    }
    for (const [k, v] of objectRefs(parsed, dump, i)) walk(v, label ? `${label}.${k}` : k, depth + 1);
  };
  if (Number.isInteger(F._MotInfo)) walk(F._MotInfo, "_MotInfo", 0);
  return {
    instance: root,
    className: inst.className ?? "",
    playType,
    family: familyOf(inst.className, playType),
    motInfo: Number.isInteger(F._MotInfo) ? F._MotInfo : null,
    inline: {
      instance: root,
      bankField: "v3_BankID",
      motField: "v4_MotionID",
      bank: (F.v3_BankID ?? 0) >>> 0,
      mot: (F.v4_MotionID ?? 0) >>> 0,
      has: "v3_BankID" in F && "v4_MotionID" in F,
    },
    chain,
  };
}

/**
 * The writes that make one action instance carry `to` instead of the pairs in `pairs`.
 *
 * `pairs` are the (bank, motion) pairs the caller decided to rewrite (one per plan row, or one per
 * distinct template reference for a clone). Returns
 *   { ...engineSlots, inlineHit, chainHits, writes: [{ instance, field, value, label }], why }
 * where `why` names the branch taken ("inline", "chain-match", "chain-complete", "none") so callers
 * can log the decision instead of guessing.
 *
 * Semantics:
 *  - family "inline"/"any": write the inline pair and every chain leaf whose pair is one of `pairs` --
 *    exactly what the pre-2026-11-08 writer did. The chain leaves are not read for these types, but
 *    rewriting the ones that carried the old pair keeps the bytes of an already-landing build
 *    unchanged (and keeps newstate's "a no-motion repoint leaves no other ref of the source bank"
 *    gate passing); writing them is not what made a row dead.
 *  - family "chain": write the chain leaves whose pair is one of `pairs` (again the pre-existing
 *    behaviour); when NONE does but the inline pair is one of them, the pair the plan names sits in a
 *    field this instance does not read, so write the COMPLETE reachable leaf set instead (above).
 *    A pair that matches neither is left alone (the caller decides whether that is an error).
 */
/**
 * `to` is either one [bank, mot] target for every matched slot, or a function (bank, mot) => [bank, mot] | null that
 * decides the target per source slot (null = leave that slot alone). The function form exists because a partial rebind
 * cannot be expressed with a single target: the fatal em002 builds spread 109 action instances over 7-8 different
 * bank-100 slots, so an experiment that rebinds only the first N of them needs one target per source pair.
 */
export function planWrites(parsed, dump, root, { pairs, to }) {
  const info = engineSlots(parsed, dump, root);
  const want = pairs.map((p) => [p[0] >>> 0, p[1] >>> 0]);
  const match = (b, m) => want.some(([pb, pm]) => pb === (b >>> 0) && pm === (m >>> 0));
  const targetOf = typeof to === "function" ? to : () => to;
  const writes = [];
  let refused = 0;
  const push = (slot, bankField, motField) => {
    const t = targetOf(slot.bank >>> 0, slot.mot >>> 0);
    if (!t) { refused++; return; }
    writes.push({ instance: slot.instance, field: bankField, value: t[0] >>> 0, label: slot.label ?? "" });
    writes.push({ instance: slot.instance, field: motField, value: t[1] >>> 0, label: slot.label ?? "" });
  };
  const inlineHit = info.inline.has && match(info.inline.bank, info.inline.mot);
  const chainHits = info.chain.filter((s) => match(s.bank, s.mot));
  let why = "none";
  if (inlineHit) push(info.inline, info.inline.bankField, info.inline.motField);
  if (info.family === "chain") {
    if (chainHits.length) { for (const s of chainHits) push(s, "_BankID", "_MotionID"); why = "chain-match"; }
    else if (inlineHit && info.chain.length) { for (const s of info.chain) push(s, "_BankID", "_MotionID"); why = "chain-complete"; }
    else if (inlineHit) why = "inline-no-chain";       // nothing to write into: the chain has no MotID leaf
  } else {
    for (const s of chainHits) push(s, "_BankID", "_MotionID");
    why = chainHits.length ? (inlineHit ? "inline+chain-match" : "chain-match") : (inlineHit ? "inline" : "none");
  }
  return { ...info, inlineHit, chainHits, writes, why, refused };
}
