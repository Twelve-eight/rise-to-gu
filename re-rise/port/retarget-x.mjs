// retarget-x.mjs - cross-skeleton MHGU LMT motion -> Rise motlist slot retargeting.
//
// Generalises same-skeleton motion retargeting to a host with a
// different skeleton: a custom entity whose mesh was rebuilt with gu2mesh.mjs on a Rise host
// skeleton (e.g. GU em005_00 Gravios on the Rise em004_00 Basarios skeleton, GU em043_00 Deviljho on em100_00).
//
// Method:
//  1. Bone correspondence is the look bonemap (`bonemap-<gu>.json`, the same file
//     gu2mesh.mjs consumes): `guToRise[g]` = Rise bone name for GU bone g.
//  2. Per-bone rest frames Rg = alignRot(guDir(g), riseDir(g)) are gu2mesh's own G_k.R (mesh rebind frame,
//     gu2mesh.mjs:263-333): GU rest direction (bone -> first child; parent -> bone for leaves) rotated onto the
//     host rest direction (mapped anchor positions from the host mesh bind block; GU tail bones use the
//     arc-length anchors, bonemap tailChain). Rg is why a GU arm can drive a host wing.
//  3. Retarget = delta from bind, in world/model space:  D = dGU * inv(Rg),  dGU = Wq_gu(f) * inv(Wq_gu_rest);
//     host world rotation target  Q(h) = D * Q_bind(h)  with Q_bind from the host *mesh* bind world block
//     (hostInfo world matrices; the 3x3 is a column-vector rotation - proved by the local-offset test in the
//     report). The written local is inv(Q(parent_actual)) * Q(h), i.e. FK-exact: the payload's own FK
//     reproduces Q(h) no matter what the kept (unmapped) rows do. Bones are resolved parent-first and each
//     encoded series is decoded back before its children are quoted against it, so a bone's world error is its
//     own encoding step only (0.0002-0.011 deg with fmt 5; the em100 walk's L_Foot_00 hits the fmt-5 limit at
//     1.05 deg because its local quaternion passes through w = 0 - see RetargetX.md F4).
//  4. Chains of different length are re-sampled by arc length (gu2mesh's skinning rule, applied to motion):
//     - bonemap `tailChain`: host tail bone i at rest arc A_i takes the GU tail delta at GU arc A_i/scale,
//       slerped between the GU tail bones' own deltas (gu2mesh anchors GU tail bone j at scale*arcGU(j));
//     - any host bone inside a mapped span (mapped ancestor a, first mapped descendant d) takes
//       slerp(D(a), D(d), arc(a->h)/arc(a->d)): host neck Neck_02/Neck_04 on em100, L_Arm_03 on em004.
//     Host bones outside every mapped span keep their vanilla rows untouched.
//  5. Root motion, CONDITIONAL on GU actually moving the body: where the GU bone-0xFF usage-4 track (GapLmtX) spans
//     `rootMinTravel` (default 0.05 m) or more from its frame-0 value, it replaces the host Root translation curve,
//     t_bind(Root) + scale*(root(f)-root(0)) (cumulative; the GU loop offset L is reported, not applied). Where it does
//     not, the payload's OWN Root translation is kept - a donor's authored travel is body motion the clip has, and
//     overwriting it with a constant froze the body (em002 bank 100: six of eight slots). It is kept as a TRAVEL on top
//     of the list bind, `t_bind(Root) + (host(f) - host(0))`, exactly like the Cog base below: a donor's frame-0 body
//     position is THAT motion's stance, not a displacement (em002 100:313's donor stands at y = 2.00 m, 100:314's at
//     x = 2.44 m; keeping the absolute value would teleport the body). The excursion (largest
//     distance from frame 0), not the net end-to-start travel, is the test: an out-and-back clip has a net of 0 and a
//     real range. `r.rootSource` names the branch, `r.guRootExcursion`/`r.hostRootExcursion` the two inputs. The Root
//     rotation and every other Root block stay vanilla in both branches.
//     Opt-in case `rootPolicy: 'gu-only'` instead uses every sampled GU Root delta, even below that threshold, and
//     uses zero travel when the GU track is absent; it never substitutes the host translation. Other Root channels,
//     unmapped rows, host-plane fitting and seam/Cog donor influences remain separate content risks.
//     Case `guContact: 'ccd'` is a separate, explicit GU-only contact adaptation using the existing leg CCD,
//     with per-bone/per-frame rotation-change evidence and all original gates. It forbids donor seam ramps.
//     Cog translation = t_bind(Cog) + scale*(GU Cog T(f) - GU Cog T(0)): the host's own bind plus GU's in-place
//     body motion. NOT the donor's frame-0 Cog (case option `cogBase: "donor"` reproduces the retarget4 rule,
//     which carries the donor's stance into the retarget - RetargetX.md F3). On top of it the seam ramp puts
//     frame 0 and the last frame back on the Cog of the payload this slot REPLACED (see the SeamAlign note).
//  6. Leg IK effectors (jmap rows: Root>L_Leg_IK2 => L_Foot_00, Root>R_Leg_IK2 => R_Foot_00 for both hosts,
//     KB rise-mot-ik-all.tsv) are re-derived per frame from the retargeted feet in the Root frame, as in
//     retarget4 v4.
//  7. Frame mapping keeps the host slot's frame count: GU frame g(f) = f * (guFrames-1) / hostFrames, so the
//     slot record, the clip block and the payload frame count are never touched.
//  8. Gates per slot (overridable via case `gates`): nan = 0, bone length = local offset <= 1e-3 m, cogRms
//     <= 0.05, headRms <= 0.10, footRms <= 0.10 (mean-removed RMS of Cog/Head/foot heights normalised by leg
//     length, GU vs retargeted), yawEnd <= 5 deg, feet <= 0.05 m below the host list-bind foot plane on GU
//     planted frames, per-bone exactness <= 1.5 deg, state-boundary seam <= 0.05 m (HARD, see the SeamAlign note).
//     Ground/leg-length reference = the host *list* bind, the
//     rotation base = the host *mesh* bind (the two differ: RetargetX.md F1).
//
// Unmodified payloads are copied byte for byte from the base file (the writer below), so a rebuilt list
// differs from its base only inside the payloads of the paired slots.
//
// v6 (RetargetX.md section "v6", fixes from RetargetXX3):
//   1. LMT key codec 13 decoded from the game code (table 0x179110c row 13): delta = word >>> 28, z/w from two
//      14-bit fields at (raw-8)/16368, x/y from the bounds block, normalised. Keys are delta coded like 11/12 and the
//      `sum == frames-1` invariant is checked for every codec again.
//   2. The geometric gates FK the rows as written (driven bones, Root and the IK effector rows all replaced first),
//      in world space (the v5b Root subtraction is gone), on the WRITER's plant runs and held frames
//      (`plantRunsFor` is shared by writer and gate), slide measured on the world XZ of the held frames.
//   3. Plant runs are split where the GU foot drifts more than `ikRunDrift` (0.15 m, case option) in world XZ from
//      the run's first frame, so a held point is never further than that from a pose the foot really has (v5 held a
//      242-frame run whose target ended 15.3 m from the hip).
//   4. The host foot plane is the median over the list's own clips of each clip's lowest FK foot (fallback: the list
//      bind), reported as `hostFootPlane.source` per pair and in the case summary. It is NOT the per-list skeleton
//      bind: em005_00_07's bind is a buried pose (-3.60 m) while its clips stand at +0.23..+0.37.
//
// v7 (RetargetX7.md): N IK effectors, per-pair anchors/planes, missing bones.
//   1. Case `ik` is a list of [effector, target] or {effector, target}; the side comes from the bone NAME PREFIX
//      (L_/R_), not from the pair index. A pair whose effector or target is not in the list skeleton, or whose
//      effector is not a Root-parented leaf, is skipped and reported (`ikSkipped`), never fatal.
//   2. Per pair: GU anchor = the GU bone whose bonemap row names the target (direct), else the nearest mapped
//      descendant, else the nearest mapped ANCESTOR, else none. Plant mask, plant runs (split on GU drift), the
//      hold, blend 3 and the host plane are per pair (plane = median over the list's clips of each clip's lowest
//      FK height of that pair's target). No anchor -> the effector row follows the FK target every frame
//      (`follow-fk`, no hold). Every effector of the case is written on every frame; none stays at its base row.
//   3. Gates per pair (`ikPerPair`): devHeld, slide, reach (chain summed from the target up to the limb root on
//      the list skeleton). `ikTargets` {L,R} is kept as the first pair of each side for older reports.
//   4. Case field `head` (default Head_00): no bonemap row -> head gates SKIPped and reported, not thrown.
//   5. Bonemap rows whose host bone is not in the list skeleton are dropped and listed in `droppedBonemapRows`
//      (the mesh may still have the bone; the list skeleton just never animates it).
//
// v8 (2026-11-08): the ground reference and the contact bone, both found by the batch-2 set audit.
//   1. `guGroundFor` is computed over UPRIGHT frames only (anchor y < Cog y on the same frame) and over clips whose
//      minimum is <= CLIP_GROUND_CEIL (1.0 m) only. An upside-down clip (em071_00_0#33: the monster lies on its
//      back, feet at +3.52/+2.72 m while its Cog is at +0.16 m) used to win the reference and push it 3.2 m above
//      every real ground clip, which made 14 of 15 clips ineligible.
//   1b (GroundRefFix, 2026-11-08): the location statistic over those minima is the LOW CLUSTER, not the MAX (see
//      `groundRefOf`). The MAX is itself an extreme, so ONE hovering clip became the reference and the upper half of
//      the two-sided eligibility test was dead code (min <= max by construction): em023_00 clip 470 (foot min
//      0.601/0.665) made the reference 0.603/0.666 and turned 16 standing clips ineligible, whose feet then shipped
//      0.089/0.0898 m below the plane. A floor-band + low-percentile mean keeps the reference at the low edge of the
//      standing family, which is where the feet touch.
//   2. `contactBoneOf` returns the target itself when the target is already a `_Foot_` bone. Before, a foot target
//      walked down to its toe (L_Foot_01), and `guAnchorFor(toe)` produced a GU index that `ANCHORS` never sampled, so
//      `plantedMaskFor` was all-false and the leg IK pair held nothing at all on em032/em071/em077. `ANCHORS` now also
//      carries every pair's `maskAnchor`.
//
// v8.3 (GroundPlaneLowEdge, 2026-11-09): the HOST foot plane is the GROUND LEVEL of the plane list's per-clip minima
//   (`groundRefOf`), not their median (`sorted[floor(n/2)]`, the statistic `planeOfBone` used before) - the same
//   statistic the GU reference already used. A list whose clips
//   stand at two levels is the case that breaks the median: em012_00_04 has 33 wall/climb clips at ~17.8 m against 4
//   ground clips at ~0.26 m, the median landed on the WALL (17.799/15.946 against a 0.278 bind) and the body-plant
//   solve lifted five appended ground clips by 14.3-16.7 m (ScaleAnomaly A1; the same 17.799
//   plane had already lifted the motions stage's ground REPLACE slots 4:1/4:13/4:15). For a unimodal list this is a
//   sub-centimetre change. The old median is still reported per pair (`hostFootPlane.median`) next to the plane
//   (`hostFootPlane.groundRef`), and `MHRS/tools/port/plane-compare.mjs` prints both statistics plus the sorted minima
//   for any list. A side whose ground reference cannot be formed (empty list / NaN from a scattered list) falls back
//   to the list BIND and says so (`hostFootPlane.fallback`); it never becomes the `guGroundFor` 0. The former
//   warning-only `footShiftMax > legLenHost` test is the named gate `feetPlaneShift` (numbers in `planeShiftGate`) and
//   is SOFT: it is not in the HARD list, so no exit code and no stage `ok` depends on it - trees that ship today with
//   a large shift keep building.
//
// 2026-11-10 (SeamRampFootLift, OPT-IN, default OFF): the seam-ramp feasibility test was one-sided. `trial()`
//   measured only `below = groundHost - footY` (a planted foot UNDER its plane), so a ramp that LIFTS the body -
//   and every planted foot with it - produced `excess <= 0`, `full.w === 0`, no bisection, and the FULL ramp
//   shipped: case-3-3.json ended at seam 0 / footDeviation 1.6016 m and
//   case-dashbitemid-214.json at 0 / 1.6672 m. Case option `seamRampFootLift` (per pair or
//   per case) adds the mirror quantity `above = footY - groundHost` on the SAME planted frames (`isFootContact`)
//   and compares it in `worse()` against the same 0.05 m floor, so the ramp may lift a planted foot no further than
//   it already stood without the ramp. It is opt-in because the shipped corpora of other ports were retargeted
//   under the one-sided rule and the two-sided one turns some of their passing clips into seam failures (em014_00
//   cases 09/00/02: exit 0 -> 1) - adopting it is the owning port's decision. With the option absent the lift is
//   neither computed nor compared and the output is byte-identical to the pre-change tool.
//   With it set, `groundLockPose` (same option) can also pay the ramp with the LEGS instead of refusing it: on the
//   full-ramp pose each planted leg chain is re-solved onto its plane by CCD (hip and foot XZ preserved, support
//   bone's world orientation preserved, reach = the sum of the chain's segments), committed only when the solved
//   pose passes the feet gate's own statistic; otherwise nothing is committed. Measured: case-2-3 reaches
//   footDeviation 0.0005 / seam 0 at travel 7.547 m, at the cost of 76 deg of `angErr`/`dirErr` on R_Leg_01 (the
//   clip stops being the donor's leg motion), which is why the stage is behind the same flag.
//
// 2026-11-08 (FootGateNoSilentPass): `gateAll` is three-valued. It used to be `every(v => v !== 'FAIL')`, so a gate
//   that could not be measured (SKIP) read as a pass, and `motions/stage.json` counted a slot whose feet were never
//   scored as `written, all gates pass` (Gore Magala 100:432: footRms/feetFk SKIP, metrics.footDeviation 5.3865 m;
//   Rathian motions 09:72: 1.0791 m; both PASS). Measured feet are judged - Rathian 00:1 fails `feetFk` at 0.0777 m.
//   Verdicts are now PASS | FAIL | NOT MEASURED from tools/port/slot-verdict.mjs (`gateAll`,
//   plus `gateNotMeasured` = the foot gates that could not be evaluated). NOT MEASURED blocks nothing - the clip is
//   unjudged, not known-bad - but it no longer enters a pass count. Counts per case: `summary.slotVerdicts`.
//   Thresholds, the ground reference and the retarget maths are unchanged.
//
// 2026-11-08 (SeamAlign): the body-offset seam at the state boundary is REMOVED instead of reported, and what is left
//   of it is a HARD gate. `seam.first`/`seam.last` = |(Cog - Root)_written - (Cog - Root)_base| in world space at
//   frame 0 and at the last frame, `base` being the payload the slot replaced (a REPLACE slot's own vanilla payload,
//   an appended slot's donor). Frame 0 is the state ENTRY and the last frame its EXIT, so a non-zero seam is a body
//   pop of exactly that many metres at the join - bank 100 em057 measured 0.28..3.66 m at the entry and 0.36..2.15 m
//   at the exit ("sinks into the floor, then jumps up when the move ends"). Root's rotation is never retargeted, so the
//   seam is exactly the local Cog-translation difference: Cog - Root = qrot(RootQ, cogT), i.e. the Root TRANSLATION
//   cancels identically. That is the entity placement, a separate authoring axis (em057 does animate it: bank 02 puts
//   up to 12.9 m of Root Y in a clip), so `seam.rootY` reports the Root-Y difference at both ends but does not gate it.
//   The alignment therefore adds ONE linear ramp to the
//   Cog curve, d(f) = (cogB(0)-cogT(0)) + ((cogB(N)-cogT(N)) - (cogB(0)-cogT(0))) * f/N: exact at both ends, no
//   curvature added (a clip's own rise and fall survives - bank 100 slot 109 keeps its 0.43 m, and the applied shift is
//   one straight line to 3e-7 m), and a constant shift cannot do it (it zeroes one end and leaves |dN-d0| at the other;
//   bank 100 slot 102 = 0.93 m, slot 110 = 2.41 m). The IK effector rows are re-derived from the shifted FK, so a
//   plane-anchored contact stays on its plane and what the lift asks of the limb is what `ikReach`/`devHeld` judge.
//   HOW FAR it may go is measured, not modelled: the candidate pose is built, the writer's own target computation runs
//   on it, and the ramp is bisected down until it neither creates a reach/foot-plane violation nor deepens an existing
//   one. What is left is the seam the gate sees.
//   Knobs: `alignSeam: false` (case or pair) = no ramp, which reproduces the pre-SeamAlign bytes BIT FOR BIT;
//   `seamGain` (default 1) = a scale applied before the feasibility bisection; `seamTestOffset` = a control knob that
//   adds a fixed [x,y,z] to the shipped Cog curve so a must-fail run can prove the gate trips. `gates.seam`
//   (limit 0.05 m, overridable per case like every other threshold) is in HARD, so a residual seam makes the retarget
//   exit non-zero: newstate's bank gate fails (`retarget failed: <last line>`), the motions stage's per-bank gate fails,
//   and the failing line prints the measured values, e.g. `110:FAIL/written(seam 0.483/0.165 m > 0.05)`.
//
// Usage:
//   node retarget-x.mjs --case <case.json> [--out <dir>] [--scan]
//   --scan  write <tmpdir>/XRet/scan-<case name>.json: the host slot table (frames, Root T key counts, root
//           travel, Cog/foot height ranges) and, for case `scanLmts`, every GU motion (frames, usage-4 travel,
//           Cog/foot ranges, jaw, loop frame). Writes no motlist.
//   --foot-scan <motlist>  MASK-FREE ground clearance of every slot of an installed list (see the block after
//           `groundHost`): per side the minimum and the maximum of (support-bone Y - hostFootPlane) over every frame
//           of the clip, plus the frame of the minimum. Needs --case for the skeleton/bonemap and for the plane list
//           (`host.planeMotlist`, else `host.motlist`); writes no motlist, prints JSON. `--slots 3,92,95` restricts
//           the table to those slotIds. Every row prints `footDeviation` (the quantity the foot gate compares) and the
//           verdict `feetGate` beside it; `--foot-dev <m>` sets the limit `feetGate` compares against (default 0.05 m,
//           the bound `feetFk` uses). The clearance number is `minFootAbovePlane`, NOT `footDeviation` (`footGateNote`).
//   --fmt N force the rotation codec (3/4/5/6; default = the finest the list itself uses, i.e. 5).
// Run from anywhere; all paths come from the case file.
import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as MW from '../motwrite.mjs';
import { parseMotlist } from '../motlist.mjs';
import { hostInfo, buildMesh } from '../gu2mesh.mjs';
import { parseBones } from '../mesh.mjs';
import { nameHash } from '../mdf2.mjs';
import { readArc, inflateEntry } from '../../mtf-gu/arc.mjs';
import { readMod, vertexPosition } from '../../mtf-gu/mod.mjs';
import { readLmt, trackKeys } from '../../mtf-gu/lmt.mjs';
import { slotVerdict, notMeasuredFeet, NOT_MEASURED } from './slot-verdict.mjs';

const { parseMotlistModel, parseMot, writeMot, decodeBlock, encodeRotation, encodeF32x3, boneList } = MW;

// ---- quaternion / vector math ([x,y,z,w] Hamilton, column-vector convention) ----------------
export const qmul = (a, b) => [a[3]*b[0]+a[0]*b[3]+a[1]*b[2]-a[2]*b[1], a[3]*b[1]-a[0]*b[2]+a[1]*b[3]+a[2]*b[0], a[3]*b[2]+a[0]*b[1]-a[1]*b[0]+a[2]*b[3], a[3]*b[3]-a[0]*b[0]-a[1]*b[1]-a[2]*b[2]];
export const qinv = q => [-q[0], -q[1], -q[2], q[3]];
export const qnorm = q => { const l = Math.hypot(...q) || 1; return q.map(x => x / l); };
export const qrot = (q, v) => qmul(qmul(q, [...v, 0]), qinv(q)).slice(0, 3);
export const qang = (a, b) => 2 * Math.acos(Math.min(1, Math.abs(a[0]*b[0]+a[1]*b[1]+a[2]*b[2]+a[3]*b[3]))) * 180 / Math.PI;
export function slerp(a, b, t) {
  let d = a[0]*b[0]+a[1]*b[1]+a[2]*b[2]+a[3]*b[3]; let bb = b;
  if (d < 0) { bb = b.map(x => -x); d = -d; }
  if (d > 0.9995) return qnorm(a.map((x, i) => x + (bb[i] - x) * t));
  const th = Math.acos(Math.min(1, d)), s = Math.sin(th);
  return a.map((x, i) => (Math.sin((1 - t) * th) * x + Math.sin(t * th) * bb[i]) / s);
}
export const lerp = (a, b, t) => a.map((x, i) => x + (b[i] - x) * t);
export const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len3 = a => Math.hypot(a[0], a[1], a[2]);
export const unit3 = a => { const l = len3(a) || 1; return a.map(x => x / l); };

/**
 * Integrate per-frame local root displacement deltas into world space under a code-driven yaw curve.
 * Modes: 'local-step' (default), 'local-midpoint', 'world-unrotated'.
 */
export function integrateRootYaw(root, codeRootQ, translationScale = 0.01, yawIntMode = 'local-step') {
  if (!['local-step', 'local-midpoint', 'world-unrotated'].includes(yawIntMode)) {
    throw new Error(`unknown rootYawIntegrate ${JSON.stringify(yawIntMode)}`);
  }
  const worldRoot = [[0, 0, 0]];
  for (let f = 1; f < root.length; f += 1) {
    const prev = root[f - 1] ?? [0, 0, 0], cur = root[f] ?? prev;
    const dr = [0, 1, 2].map(c => (cur[c] - prev[c]) * translationScale);
    let wdr;
    if (yawIntMode === 'world-unrotated') {
      wdr = dr;
    } else if (yawIntMode === 'local-midpoint') {
      wdr = qrot(slerp(codeRootQ[f - 1], codeRootQ[f], 0.5), dr);
    } else {
      wdr = qrot(codeRootQ[f], dr);
    }
    const p = worldRoot[f - 1];
    worldRoot.push([p[0] + wdr[0], p[1] + wdr[1], p[2] + wdr[2]]);
  }
  return worldRoot;
}

/**
 * Bone-length-preserving 3D FK Tail Floor Clamp solver (pure reusable core).
 * Gently lifts local pitch along a parent-child tail chain so every bone stays >= Root.y + minBoneY (+ tipExtraY),
 * preserving exact segment lengths and temporal C1 smoothness via Gaussian smoothing of local rotation deltas.
 */
export function applyTailFloorClamp({
  origQ,
  origP,
  parentWorldQ,
  rootWorldP,
  cogWorldQ = null,
  hostFrames,
  minBoneY = 0.95,
  tipExtraY = 0,
  smoothFrames = 5,
  weights = null,
}) {
  const nB = origQ.length;
  const axisAngleQ = (ax, rad) => {
    const h = rad * 0.5, s = Math.sin(h);
    return qnorm([ax[0] * s, ax[1] * s, ax[2] * s, Math.cos(h)]);
  };
  const quatToRotVec = (q) => {
    const qq = q[3] < 0 ? q.map(x => -x) : q;
    const vLen = Math.hypot(qq[0], qq[1], qq[2]);
    if (vLen < 1e-9) return [0, 0, 0];
    const ang = 2 * Math.atan2(vLen, Math.min(1, Math.max(-1, qq[3])));
    const sc = ang / vLen;
    return [qq[0] * sc, qq[1] * sc, qq[2] * sc];
  };
  const rotVecToQuat = (rv) => {
    const ang = Math.hypot(rv[0], rv[1], rv[2]);
    if (ang < 1e-9) return [0, 0, 0, 1];
    return axisAngleQ([rv[0] / ang, rv[1] / ang, rv[2] / ang], ang);
  };
  const defaultWeights = Array.from({ length: nB - 1 }, (_, j) => 1.0 - 0.35 * (j / Math.max(1, nB - 2)));
  const jWeights = (Array.isArray(weights) && weights.length >= nB - 1) ? weights : defaultWeights;

  const origLocQ = Array.from({ length: nB }, (_, i) => Array.from({ length: hostFrames + 1 }, (_, f) => {
    const pq = i === 0 ? parentWorldQ[f] : origQ[i - 1][f];
    return qnorm(qmul(qinv(pq), origQ[i][f]));
  }));
  const T = Array.from({ length: nB }, () => null);
  for (let i = 1; i < nB; i += 1) {
    T[i] = [];
    for (let f = 0; f <= hostFrames; f += 1) T[i].push(qrot(qinv(origQ[i - 1][f]), sub3(origP[i][f], origP[i - 1][f])));
  }
  const fkFromLocals = (locArr) => {
    const Q = Array.from({ length: nB }, () => new Array(hostFrames + 1));
    const P = Array.from({ length: nB }, () => new Array(hostFrames + 1));
    for (let f = 0; f <= hostFrames; f += 1) {
      Q[0][f] = qnorm(qmul(parentWorldQ[f], locArr[0][f]));
      P[0][f] = origP[0][f].slice();
      for (let i = 1; i < nB; i += 1) {
        Q[i][f] = qnorm(qmul(Q[i - 1][f], locArr[i][f]));
        const o = qrot(Q[i - 1][f], T[i][f]);
        P[i][f] = [P[i - 1][f][0] + o[0], P[i - 1][f][1] + o[1], P[i - 1][f][2] + o[2]];
      }
    }
    return { Q, P };
  };
  const floorForBone = (f, k) => {
    const baseY = Math.min(rootWorldP[0][1], rootWorldP[f][1]);
    const frac = nB > 2 ? Math.max(0, (k - 1) / (nB - 2)) : 1;
    return baseY + minBoneY + tipExtraY * frac * frac;
  };
  const solveFrame = (Q, P, f, maxIter = 48) => {
    let modifiedFrame = false;
    const cogRightRaw = cogWorldQ ? qrot(cogWorldQ[f], [1, 0, 0]) : [1, 0, 0];
    const crLen = Math.hypot(cogRightRaw[0], cogRightRaw[2]);
    const fallbackAxis = crLen > 1e-4 ? [cogRightRaw[0] / crLen, 0, cogRightRaw[2] / crLen] : [1, 0, 0];
    for (let it = 0; it < maxIter; it += 1) {
      let worstK = -1, worstDef = 0;
      for (let k = 1; k < nB; k += 1) {
        const def = floorForBone(f, k) - P[k][f][1];
        if (def > worstDef) { worstDef = def; worstK = k; }
      }
      if (worstK < 0 || worstDef <= 1e-4) break;
      modifiedFrame = true;
      const axes = [], sens = [], wts = [];
      let sumWS = 0, sumW = 0;
      for (let j = 0; j < worstK; j += 1) {
        const rv = sub3(P[worstK][f], P[j][f]);
        const horiz = Math.hypot(rv[0], rv[2]);
        const ax = horiz > 0.08 ? unit3(cross3(rv, [0, 1, 0])) : fallbackAxis;
        const dYdT = cross3(ax, rv)[1];
        const w = (jWeights[j] ?? 1.0) * Math.max(0.20, horiz);
        axes.push(ax); sens.push(dYdT); wts.push(w);
        sumWS += w * Math.max(0, dYdT);
        sumW += w;
      }
      for (let j = 0; j < worstK; j += 1) {
        const dTheta = sumWS > 0.05
          ? Math.min(0.22, (worstDef * 0.85 * wts[j]) / sumWS)
          : Math.min(0.18, 0.12 * (wts[j] / Math.max(1e-6, sumW)) * worstK);
        if (!(dTheta > 1e-6)) continue;
        const qd = axisAngleQ(axes[j], dTheta);
        for (let m = j; m < nB; m += 1) Q[m][f] = qnorm(qmul(qd, Q[m][f]));
        for (let m = j + 1; m < nB; m += 1) {
          const o = qrot(Q[m - 1][f], T[m][f]);
          P[m][f] = [P[m - 1][f][0] + o[0], P[m - 1][f][1] + o[1], P[m - 1][f][2] + o[2]];
        }
      }
    }
    return modifiedFrame;
  };

  let minBeforeY = Infinity;
  for (let f = 0; f <= hostFrames; f += 1) {
    const ry = Math.min(rootWorldP[0][1], rootWorldP[f][1]);
    for (let k = 0; k < nB; k += 1) minBeforeY = Math.min(minBeforeY, origP[k][f][1] - ry);
  }
  const Q1 = origQ.map(a => a.map(q => q.slice()));
  const P1 = origP.map(a => a.map(p => p.slice()));
  let clampedFrames = 0;
  for (let f = 0; f <= hostFrames; f += 1) {
    if (solveFrame(Q1, P1, f, 48)) clampedFrames += 1;
  }
  let Qfinal = Q1, Pfinal = P1;
  if (clampedFrames > 0 && smoothFrames > 0 && hostFrames >= 2) {
    const locSolved = Array.from({ length: nB }, (_, i) => Array.from({ length: hostFrames + 1 }, (_, f) => {
      const pq = i === 0 ? parentWorldQ[f] : Q1[i - 1][f];
      return qnorm(qmul(qinv(pq), Q1[i][f]));
    }));
    const sigma = Math.max(1, smoothFrames * 0.55);
    const kernel = [];
    for (let d = -smoothFrames; d <= smoothFrames; d += 1) kernel.push(Math.exp(-(d * d) / (2 * sigma * sigma)));
    const locSmooth = Array.from({ length: nB }, (_, i) => {
      if (i === nB - 1) return locSolved[i].map(q => q.slice());
      const rvs = Array.from({ length: hostFrames + 1 }, (_, f) => quatToRotVec(qnorm(qmul(qinv(origLocQ[i][f]), locSolved[i][f]))));
      return Array.from({ length: hostFrames + 1 }, (_, f) => {
        let sx = 0, sy = 0, sz = 0, sw = 0;
        for (let d = -smoothFrames; d <= smoothFrames; d += 1) {
          const idx = Math.max(0, Math.min(hostFrames, f + d));
          const w = kernel[d + smoothFrames];
          sx += rvs[idx][0] * w; sy += rvs[idx][1] * w; sz += rvs[idx][2] * w; sw += w;
        }
        return qnorm(qmul(origLocQ[i][f], rotVecToQuat([sx / sw, sy / sw, sz / sw])));
      });
    });
    const sm = fkFromLocals(locSmooth);
    Qfinal = sm.Q; Pfinal = sm.P;
    for (let f = 0; f <= hostFrames; f += 1) solveFrame(Qfinal, Pfinal, f, 24);
  }
  let minAfterY = Infinity;
  for (let f = 0; f <= hostFrames; f += 1) {
    const ry = Math.min(rootWorldP[0][1], rootWorldP[f][1]);
    for (let k = 0; k < nB; k += 1) minAfterY = Math.min(minAfterY, Pfinal[k][f][1] - ry);
  }
  return { Q: Qfinal, P: Pfinal, T, origLocQ, clampedFrames, minBeforeY, minAfterY };
}

// ---- CLI ------------------------------------------------------------------------------------
export async function runCli(argv = process.argv.slice(2)) {
const argOf = (k, d = null) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const CASE = argOf('--case');
if (!CASE) { console.error('usage: node retarget-x.mjs --case <case.json> [--out <dir>] [--scan]'); process.exit(2); }
const SCAN = argv.includes('--scan');
// 2026-11-20: the source-bind unit validator below hard-codes GU state 7 / variants 9 and 30 / bank 4 / two entry
// lists. That is right for the family it was written for (the 7:9 + 7:30 tail chain) but blocks any further action
// family, e.g. 7:237 in bank 9 with six phases. Under this flag a unit may declare its own {state, variant, mode,
// bank, entries, frames} in `sourceUnits[i].expect`; every EVIDENCE requirement (completeGuSequence, named phases,
// enter/exitEvidence, hitJoints, real consumer fields, frameCount > 1) still applies unchanged. The default path is
// untouched, so existing cases behave exactly as before -- regression: R/artifacts/regression/check-retarget-regression.sh.
const ACCEPT_DECLARED = argv.includes('--accept-declared-units');
const MEASURE = argOf('--measure');
const FOOT_SCAN = argOf('--foot-scan');         // mask-free foot-height scan of an installed list (block after groundHost)
const digest = b => crypto.createHash('sha256').update(b).digest('hex');
const shaPattern = /^[0-9a-f]{64}$/;
const CASE_SHA = argOf('--case-sha256');
// The combined source case must be SHA-pinned; parse and report the same complete read.
const caseBytes = CASE_SHA === null ? fs.readFileSync(CASE)
  : readPinnedFile(CASE, fs.lstatSync(CASE).size, CASE_SHA, 65536, 'pinned source case');
const caseJson = JSON.parse(caseBytes.toString('utf8'));
const COG_BASE = caseJson.cogBase ?? 'bind';
if (!['bind', 'donor', 'gu-absolute'].includes(COG_BASE)) throw new Error(`unknown cogBase ${JSON.stringify(COG_BASE)}`);
if (caseJson.cogScale !== undefined && (typeof caseJson.cogScale !== 'number' || !Number.isFinite(caseJson.cogScale) || caseJson.cogScale <= 0))
  throw new Error('cogScale must be a positive finite number');
if (COG_BASE === 'gu-absolute' && Object.hasOwn(caseJson, 'rootPolicy') && caseJson.rootPolicy !== 'gu-only')
  throw new Error(`cogBase ${JSON.stringify(COG_BASE)} conflicts with rootPolicy ${JSON.stringify(caseJson.rootPolicy)}; expected gu-only`);
// F1: cogScale only means anything in gu-absolute (it feeds TRANSLATION_SCALE, which only that mode consumes).
// Accepting it elsewhere silently produced the unscaled output while the receipt echoed the bonemap scale, so a
// misplaced/mistyped cogBase looked like it had taken effect. Reject instead of ignoring (review COG-SCALE-REVIEW.md F1).
if (caseJson.cogScale !== undefined && COG_BASE !== 'gu-absolute')
  throw new Error(`cogScale only applies to cogBase "gu-absolute", but cogBase is ${JSON.stringify(COG_BASE)}; `
    + `remove cogScale or set cogBase "gu-absolute"`);
const HEAD_BONE = caseJson.head ?? 'Head_00';   // v7: head measurement bone (was hard-wired Head_00)
const OUTD = argOf('--out', path.join(os.tmpdir(), 'XRet', 'out', caseJson.name));
const DUAL_CASE = caseJson.guBind === 'source' && Object.hasOwn(caseJson, 'sourceUnits');
if (!SCAN && !FOOT_SCAN && !DUAL_CASE) fs.mkdirSync(OUTD, { recursive: true });
const I3 = () => [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const sub = (a, b) => a - b;
function m3q(M) { // rotation matrix (column-vector, v' = M v) -> quaternion
  const t = M[0][0] + M[1][1] + M[2][2]; let q;
  if (t > 0) { const s = Math.sqrt(t + 1) * 2; q = [(M[2][1] - M[1][2]) / s, (M[0][2] - M[2][0]) / s, (M[1][0] - M[0][1]) / s, s / 4]; }
  else if (M[0][0] > M[1][1] && M[0][0] > M[2][2]) { const s = Math.sqrt(1 + M[0][0] - M[1][1] - M[2][2]) * 2; q = [s / 4, (M[0][1] + M[1][0]) / s, (M[0][2] + M[2][0]) / s, (M[2][1] - M[1][2]) / s]; }
  else if (M[1][1] > M[2][2]) { const s = Math.sqrt(1 + M[1][1] - M[0][0] - M[2][2]) * 2; q = [(M[0][1] + M[1][0]) / s, s / 4, (M[1][2] + M[2][1]) / s, (M[0][2] - M[2][0]) / s]; }
  else { const s = Math.sqrt(1 + M[2][2] - M[0][0] - M[1][1]) * 2; q = [(M[0][2] + M[2][0]) / s, (M[1][2] + M[2][1]) / s, s / 4, (M[1][0] - M[0][1]) / s]; }
  return qnorm(q);
}
const perpendicular = a => { const u = unit3(a); const t = Math.abs(u[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]; return unit3(cross3(u, t)); };
function alignRot(a, b) { // gu2mesh.mjs:195-208 (minimal rotation a -> b, Rodrigues)
  const la = len3(a), lb = len3(b);
  if (la < 1e-9 || lb < 1e-9) return I3();
  const A = unit3(a), B = unit3(b);
  const c = dot3(A, B), v = cross3(A, B), s = len3(v);
  if (s < 1e-9) {
    if (c > 0) return I3();
    const n = perpendicular(A);
    return [0, 1, 2].map(r => [0, 1, 2].map(k => 2 * n[r] * n[k] - (r === k ? 1 : 0)));
  }
  const K = [[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]];
  const KK = [0, 1, 2].map(r => [0, 1, 2].map(k => K[r][0] * K[0][k] + K[r][1] * K[1][k] + K[r][2] * K[2][k]));
  const t = (1 - c) / (s * s);
  return [0, 1, 2].map(r => [0, 1, 2].map(k => (r === k ? 1 : 0) + K[r][k] + KK[r][k] * t));
}
function matToQuat(m) { // MHGU local 4x4 (row-vector) -> quaternion, retarget4/lmt-decode m3q convention
  const R = (r, c) => m[4 * r + c], t = R(0, 0) + R(1, 1) + R(2, 2); let q;
  if (t > 0) { const s = Math.sqrt(t + 1) * 2; q = [(R(1, 2) - R(2, 1)) / s, (R(2, 0) - R(0, 2)) / s, (R(0, 1) - R(1, 0)) / s, s / 4]; }
  else if (R(0, 0) > R(1, 1) && R(0, 0) > R(2, 2)) { const s = Math.sqrt(1 + R(0, 0) - R(1, 1) - R(2, 2)) * 2; q = [s / 4, (R(0, 1) + R(1, 0)) / s, (R(2, 0) + R(0, 2)) / s, (R(1, 2) - R(2, 1)) / s]; }
  else if (R(1, 1) > R(2, 2)) { const s = Math.sqrt(1 + R(1, 1) - R(0, 0) - R(2, 2)) * 2; q = [(R(0, 1) + R(1, 0)) / s, s / 4, (R(1, 2) + R(2, 1)) / s, (R(2, 0) - R(0, 2)) / s]; }
  else { const s = Math.sqrt(1 + R(2, 2) - R(0, 0) - R(1, 1)) * 2; q = [(R(2, 0) + R(0, 2)) / s, (R(1, 2) + R(2, 1)) / s, s / 4, (R(0, 1) - R(1, 0)) / s]; }
  return qnorm(q);
}
function sample(keys, f, rot) { // keys: [{frame, value}]
  if (!keys.length) return null;
  if (keys.length === 1 || f <= keys[0].frame) return keys[0].value.slice(0, rot ? 4 : 3);
  for (let i = 1; i < keys.length; i++) if (f <= keys[i].frame) {
    const a = keys[i - 1], b = keys[i], t = (f - a.frame) / (b.frame - a.frame || 1);
    return rot ? qnorm(slerp(a.value.slice(0, 4), b.value.slice(0, 4), t)) : lerp(a.value.slice(0, 3), b.value.slice(0, 3), t);
  }
  return keys.at(-1).value.slice(0, rot ? 4 : 3);
}
const headingDeg = q => { const f = qrot(q, [0, 0, 1]); return Math.atan2(f[0], f[2]) * 180 / Math.PI; };

// ---- GU side -------------------------------------------------------------------------------
// Isolated Dreadqueen source contract. The manifest pins the archive table identity and the eight already-extracted
// members; it does not pin a whole-archive hash. The companion index is separately SHA-pinned, and the archive is
// never opened in this mode. Main establishes archive-to-member equality independently before issuing the manifest.
const GUC = caseJson.gu;
const ROOT_POLICY = caseJson.rootPolicy ?? (COG_BASE === 'gu-absolute' ? 'gu-only' : 'legacy');
if (!['legacy', 'gu-only'].includes(ROOT_POLICY)) throw new Error(`unknown rootPolicy ${JSON.stringify(ROOT_POLICY)}`);
const POSE_MODE = caseJson.poseMode ?? 'legacy';
if (!['legacy', 'mesh-fit', 'unbend-rig'].includes(POSE_MODE)) throw new Error(`unknown poseMode ${JSON.stringify(POSE_MODE)}`);
const ROOT_ROT_POLICY = caseJson.rootRotPolicy ?? 'keep';
if (!['keep', 'bind'].includes(ROOT_ROT_POLICY)) throw new Error(`unknown rootRotPolicy ${JSON.stringify(ROOT_ROT_POLICY)}`);
const UNMAPPED_CHILD_POLICY = caseJson.unmappedChildPolicy ?? 'keep';
if (!['keep', 'bind'].includes(UNMAPPED_CHILD_POLICY)) throw new Error(`unknown unmappedChildPolicy ${JSON.stringify(UNMAPPED_CHILD_POLICY)}`);
// Explicit GU-only skeletal contact adaptation. It reuses CCD, never donor seam motion, and retains every quality gate.
const GU_CONTACT = caseJson.guContact ?? 'none';
if (!['none', 'ccd'].includes(GU_CONTACT)) throw new Error(`unknown guContact ${JSON.stringify(GU_CONTACT)}`);
if (GU_CONTACT === 'ccd' && (ROOT_POLICY !== 'gu-only' || (caseJson.cogBase ?? 'bind') !== 'bind'
  || caseJson.alignSeam !== false || (caseJson.seamGain ?? 0) !== 0 || caseJson.seamRampFootLift
  || caseJson.seamTestOffset || !Array.isArray(caseJson.pairs) || !caseJson.pairs.length
  || caseJson.pairs.some(p => (p.alignSeam ?? false) !== false || (p.seamGain ?? 0) !== 0 || p.seamRampFootLift || p.seamTestOffset)))
  throw new Error('guContact ccd requires gu-only, Cog bind, alignSeam:false and no seam ramp, foot-lift flag or test bias');
const GU_BIND = caseJson.guBind ?? 'host';
if (!['host', 'source'].includes(GU_BIND)) throw new Error(`unknown guBind ${JSON.stringify(GU_BIND)}`);
const SOURCE_BIND = GU_BIND === 'source';
const SOURCE_UNIT = caseJson.sourceUnit;
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const SOURCE_MULTI = DUAL_CASE;
const SOURCE_UNITS = SOURCE_MULTI ? caseJson.sourceUnits : [SOURCE_UNIT];
// Playback identity is a case pair -> (unit index, stable phase ID) join, never (LMT, entry).
const sourcePhases = new Map();
const RIG_SUPPORT = caseJson.rigSupport === undefined ? [] : caseJson.rigSupport;
if (!Array.isArray(RIG_SUPPORT) || (!SOURCE_BIND && caseJson.rigSupport !== undefined)) throw new Error('rigSupport is an explicit source-bind-only array');
if (SOURCE_BIND) {
  if (!RIG_SUPPORT.length) throw new Error('source-bind first package requires explicit real GU lifecycle support; attack-only rig is not playable closure');
  const consumerValid = c => c && typeof c.target === 'string' && /^\d+:\d+$/.test(c.target) && Number.isSafeInteger(c.nodeIndex) && c.nodeIndex >= 0
    && typeof c.actionKey === 'string' && /^\d+:\d+$/.test(c.actionKey) && Number.isSafeInteger(c.segment) && c.segment >= 0
    && ['bank', 'motion'].every(k => c[k] && Number.isSafeInteger(c[k].offset) && c[k].offset >= 0 && Number.isSafeInteger(c[k].value) && c[k].value >= 0);
  if (SOURCE_MULTI && (hasOwn(caseJson, 'sourceUnit') || !CASE_SHA || !Array.isArray(SOURCE_UNITS) || SOURCE_UNITS.length !== 2))
    throw new Error('sourceUnits requires exactly two named units in one SHA-pinned case, without sourceUnit');
  // Under --accept-declared-units a unit carries its own {state,variant,mode,bank,entries[,frames]} in `.expect`;
  // without the flag the two hard-coded families below are used exactly as before.
  const declaredSpec = (unit, fallback) => {
    if (!ACCEPT_DECLARED) return fallback;
    const e = unit?.expect;
    const bad = (what) => { throw new Error(`--accept-declared-units: expect.${what} (got ${JSON.stringify(e?.[what.split(" ")[0]])})`); };
    if (!e) throw new Error("--accept-declared-units requires sourceUnits[i].expect {state,variant,mode,handler,bank,entries[,frames][,banks]}");
    for (const f of ["state", "variant", "mode"]) if (!Number.isSafeInteger(e[f])) bad(f);
    if (typeof e.handler !== "string" || !/^0x[0-9a-f]{6}$/.test(e.handler)) bad("handler");
    if (typeof e.bank !== "string" || !e.bank.length) bad("bank");
    if (!Array.isArray(e.entries) || !e.entries.length) bad("entries");
    if (e.entries.some((x) => !Number.isSafeInteger(x))) bad("entries");
    if (e.frames !== undefined && (!Array.isArray(e.frames) || e.frames.length !== e.entries.length)) bad("frames");
    if (e.banks !== undefined && (!Array.isArray(e.banks) || e.banks.length !== e.entries.length || e.banks.some((x) => typeof x !== "string" || !x.length))) bad("banks");
    if (e.banks !== undefined && e.frames !== undefined && e.banks.length !== e.frames.length) bad("banks vs frames length");
    return { state: e.state, variant: e.variant, mode: e.mode, handler: e.handler, bank: e.bank, banks: e.banks ?? null, entries: e.entries, frames: e.frames ?? null };
  };
  const unitValid = (unit, spec) => unit?.completeGuSequence === true && unit.state === spec.state
    && unit.variant === spec.variant && unit.mode === spec.mode && unit.handler === spec.handler && unit.sourceSite
    && Array.isArray(unit.phases) && unit.phases.length === spec.entries.length
    && new Set(unit.phases.map(p => p?.stableId)).size === spec.entries.length
    && unit.phases.every((p, i) => typeof p?.stableId === 'string' && p.stableId.length && Number.isSafeInteger(p.order)
      && (i === 0 || p.order > unit.phases[i - 1].order) && String(p.gu?.bank) === (spec.banks ? spec.banks[i] : spec.bank) && p.gu.entry === spec.entries[i]
      && Number.isSafeInteger(p.gu.frameCount) && p.gu.frameCount > 1 && (!spec.frames || p.gu.frameCount === spec.frames[i])
      && consumerValid(p.consumer) && p.enterEvidence && p.exitEvidence);
  if (!unitValid(SOURCE_UNITS[0], declaredSpec(SOURCE_UNITS[0], { state: 7, variant: 9, mode: 0, handler: '0xd01444', bank: '4', entries: [5, 6, 7], frames: [109, 173, 139] })))
    throw new Error('source-bind requires the complete named natural7:9/d01444 unit; no d0a950 or candidate-source substitution');
  if (SOURCE_MULTI && !unitValid(SOURCE_UNITS[1], declaredSpec(SOURCE_UNITS[1], { state: 7, variant: 30, mode: 2, handler: '0xd01444', bank: '4', entries: [5, 6, 10, 5, 6, 7], frames: null })))
    throw new Error('source-bind requires the complete named 7:30/d01444 unit with handler argument 2');
  if (SOURCE_UNITS.some(unit => !Array.isArray(unit.hitJoints) || !unit.hitJoints.length
    || unit.hitJoints.some(j => !Number.isSafeInteger(j?.guJoint) || j.guJoint < 0 || j.guJoint > 255 || !j.sourceCallsite || typeof j.role !== 'string' || !j.role.length)))
    throw new Error('sourceUnit hitJoints must name actual source joints/callsites/roles');
  if (RIG_SUPPORT.some(p => !p || typeof p.role !== 'string' || !p.role.length || !Number.isSafeInteger(p.slotId) || p.slotId < 0
    || !Number.isSafeInteger(p.guMotion) || p.guMotion < 0 || typeof p.guLmt !== 'string' || !p.guLmt.length || !p.evidence
    || !Array.isArray(p.consumers) || !p.consumers.length || p.consumers.some(c => !consumerValid(c))
    || Object.keys(p).some(k => !['role', 'slotId', 'slotIndex', 'guLmt', 'guMotion', 'consumers', 'evidence'].includes(k))))
    throw new Error('rigSupport requires named GU pairs, exact original consumer fields and evidence; no donor/gate overrides');
}
const PAIRS = SOURCE_BIND ? [...(caseJson.pairs ?? []), ...RIG_SUPPORT] : caseJson.pairs;
if (SOURCE_BIND && (ROOT_POLICY !== 'gu-only' || GU_CONTACT !== 'none' || caseJson.cogBase !== 'bind'
  || caseJson.alignSeam !== false || caseJson.footPlant !== 'none' || !GUC?.isolatedMembers
  || caseJson.bonemapOverride || caseJson.gates || caseJson.seamWaivers || caseJson.seamGain || caseJson.seamRampFootLift || caseJson.seamTestOffset
  || SCAN || MEASURE || FOOT_SCAN || argv.includes('--informational') || process.env.RX_PLANE_TEST_OFFSET
  || !Array.isArray(caseJson.pairs) || caseJson.pairs.length !== (ACCEPT_DECLARED ? SOURCE_UNITS.reduce((n, u) => n + u.phases.length, 0) : (SOURCE_MULTI ? 9 : 3))
  || caseJson.pairs.some(p => !p || p.alignSeam || p.seamGain || p.seamRampFootLift || p.seamTestOffset)))
  throw new Error('source bind requires the named GU phase sequence plus real rigSupport: GU-only, no CCD/donor ramp and unchanged gates');
if (SOURCE_BIND && (PAIRS.some(p => !Number.isSafeInteger(p.slotId) || p.slotId < 0) || new Set(PAIRS.map(p => p.slotId)).size !== PAIRS.length))
  throw new Error('source-bind attack/support pairs must use distinct explicit private slots');
if (SOURCE_BIND) {
  const phaseOrder = SOURCE_UNITS.flatMap((unit, unitIndex) => unit.phases.map(phase => ({ unitIndex, unit, phase })));
  for (const [i, pair] of caseJson.pairs.entries()) {
    const ref = phaseOrder[i], { phase, unitIndex } = ref;
    if (SOURCE_MULTI && (pair.unitIndex !== unitIndex || pair.phaseId !== phase.stableId))
      throw new Error(`source-bind attack slot ${pair.slotId}: unitIndex/phaseId disagrees with ordered source occurrence ${unitIndex}/${phase.stableId}`);
    if (String(pair.guLmt) !== String(phase.gu.bank) || pair.guMotion !== phase.gu.entry)
      throw new Error(`source-bind attack slot ${pair.slotId}: GU entry disagrees with its source occurrence`);
    if (SOURCE_MULTI && (pair.role !== phase.stableId || phase.order !== ref.unit.phases.indexOf(phase) + 1
      || phase.consumer.bank.value !== 2 || phase.consumer.motion.value !== pair.slotId
      || typeof pair.evidence !== 'string' || !pair.evidence.length
      || Object.keys(pair).some(k => !['role', 'slotId', 'slotIndex', 'guLmt', 'guMotion', 'evidence', 'unitIndex', 'phaseId', 'cogYOffset'].includes(k))))
      throw new Error(`source-bind attack slot ${pair.slotId}: occurrence role, consumer or pair fields differ`);
    sourcePhases.set(pair, ref);
  }
  if (SOURCE_MULTI) {
    if (caseJson.bank !== 2 || !caseJson.host?.planeMotlist || RIG_SUPPORT.length !== 10)
      throw new Error('dual source-bind requires the original quality plane and ten declared bank-2 support slots');
    if (GUC.em !== 'em001_04' || caseJson.host.em !== 'em001' || argv.includes('--fmt')
      || Object.keys(caseJson).some(k => !['name', 'bank', 'rootPolicy', 'cogBase', 'alignSeam', 'gu', 'bonemap', 'host', 'ik', 'head', 'scanLmts', 'sourceUnits', 'rigSupport', 'pairs', 'guBind', 'footPlant', 'guBindInputs'].includes(k)))
      throw new Error('dual source-bind requires the producer case fields, without quality or codec overrides');
    const phases = phaseOrder.map(x => x.phase);
    const consumers = [...phases.map(p => p.consumer), ...RIG_SUPPORT.flatMap(p => p.consumers)];
    if (new Set(phases.map(p => p.stableId)).size !== 9 || new Set(phases.map(p => p.consumer.actionNo)).size !== 9
      || phases.some(p => !Number.isSafeInteger(p.consumer.actionNo) || p.consumer.actionNo < 0)
      || new Set(consumers.flatMap(c => [c.bank.offset, c.motion.offset])).size !== 2 * consumers.length
      || RIG_SUPPORT.some(p => p.consumers.some(c => c.bank.value !== 2 || c.motion.value !== p.slotId)))
      throw new Error('dual source-bind requires distinct phase/ActionNo/FSM fields bound to the declared private slots');
  }
}
if (SOURCE_MULTI) {
  const tmpBase = path.resolve(os.tmpdir());
  const relOut = path.relative(tmpBase, path.resolve(OUTD));
  if (!argOf('--out') || !path.isAbsolute(OUTD) || relOut.startsWith('..') || path.isAbsolute(relOut) || fs.existsSync(OUTD))
    throw new Error(`dual source-bind output requires a fresh explicit directory under ${tmpBase}`);
} else if (SOURCE_BIND && fs.readdirSync(OUTD).length) throw new Error('source-bind output directory must be fresh and empty');
const ISOLATED = GUC?.isolatedMembers;
if (ISOLATED !== undefined && hasOwn(GUC, 'arc')) throw new Error('gu.arc and gu.isolatedMembers are mutually exclusive');
function readPinnedFile(file, bytes, sha256, limit, label) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > limit || !shaPattern.test(sha256))
    throw new Error(`${label}: invalid absolute path, byte size, or SHA256`);
  if (!fs.lstatSync(file).isFile()) throw new Error(`${label}: not a regular file`);
  const fd = fs.openSync(file, 'r');
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size !== bytes) throw new Error(`${label}: regular-file size mismatch`);
    const listed = fs.lstatSync(file);
    if (!listed.isFile() || before.dev !== listed.dev || before.ino !== listed.ino) throw new Error(`${label}: file changed while opening`);
    const buf = Buffer.allocUnsafe(bytes);
    let n = 0;
    while (n < bytes) { const count = fs.readSync(fd, buf, n, bytes - n, null); if (!count) throw new Error(`${label}: truncated read`); n += count; }
    const extra = Buffer.allocUnsafe(1);
    if (fs.readSync(fd, extra, 0, 1, null) || fs.fstatSync(fd).size !== bytes || digest(buf) !== sha256)
      throw new Error(`${label}: size or SHA256 mismatch`);
    return buf;
  } finally { fs.closeSync(fd); }
}
function readIsolatedGu(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec) || Object.keys(spec).sort().join(',') !== 'manifest,sha256'
    || typeof spec.manifest !== 'string' || !path.isAbsolute(spec.manifest) || !shaPattern.test(spec.sha256))
    throw new Error('gu.isolatedMembers requires only absolute manifest and sha256');
  const manifestStat = fs.lstatSync(spec.manifest);
  const manifestBytes = readPinnedFile(spec.manifest, manifestStat.size, spec.sha256, 2 * 1024 * 1024, 'GU manifest');
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const a = manifest.archive;
  if (manifest.schema !== 'dq-gu-motion-member-pins/1' || !a || typeof a.path !== 'string' || !path.isAbsolute(a.path)
    || !Number.isSafeInteger(a.bytes) || a.bytes < 1 || !Number.isSafeInteger(a.version) || !Number.isSafeInteger(a.count)
    || !Number.isSafeInteger(a.tableBytes) || a.tableBytes !== 12 + a.count * 80 || !shaPattern.test(a.tableSha256)
    || !a.stat || String(a.stat.size) !== String(a.bytes)
    || !['mtimeNs', 'ctimeNs', 'dev', 'ino'].every(k => typeof a.stat[k] === 'string' && /^\d+$/.test(a.stat[k])))
    throw new Error('invalid GU archive identity');
  const indexPath = path.join(path.dirname(spec.manifest), 'arc-index.json');
  const indexHash = 'c0fd1455f33a627eb80a526289a20dc2190b0bca29d7f282aa5ce3a12c762189';
  const indexBytes = readPinnedFile(indexPath, 140104, indexHash, 2 * 1024 * 1024, 'GU archive index');
  const index = JSON.parse(indexBytes.toString('utf8'));
  if (index.schema !== 'dq-gu-arc-index/1' || index.path !== a.path || index.archiveBytes !== a.bytes
    || index.version !== a.version || index.count !== a.count || !Array.isArray(index.entries) || index.entries.length !== a.count)
    throw new Error('GU archive index identity mismatch');
  const required = new Map([[4, 'mod'], [6, 'tailMod'], [8, 'lmt:0'], [9, 'lmt:1'], [10, 'lmt:2'], [11, 'lmt:3'], [12, 'lmt:4'], [13, 'lmt:9']]);
  if (!Array.isArray(manifest.members) || manifest.members.length !== required.size) throw new Error('GU manifest must name eight members');
  const members = new Map(), paths = new Set(); let total = 0;
  for (const member of manifest.members) {
    const e = member?.entry, key = required.get(e?.index), original = index.entries[e?.index];
    if (!key || members.has(key) || !original || ['index', 'name', 'typeHash', 'csize', 'size', 'flags', 'offset'].some(k => e[k] !== original[k])
      || e.typeHash !== (key.startsWith('lmt:') ? 1988234625 : 1486968918)
      || !Number.isSafeInteger(e.csize) || e.csize < 1 || !Number.isSafeInteger(e.offset) || e.offset < a.tableBytes
      || e.offset + e.csize > a.bytes || member.bytes !== e.size || !shaPattern.test(member.compressedSha256))
      throw new Error(`invalid or duplicate GU archive member ${JSON.stringify(e?.index)}`);
    if (typeof member.path !== 'string' || !path.isAbsolute(member.path)) throw new Error(`${key}: invalid member path`);
    const identity = path.resolve(member.path).toLowerCase();
    if (paths.has(identity)) throw new Error(`${key}: duplicate member path`);
    paths.add(identity); total += member.bytes;
    if (total > 6 * 1024 * 1024) throw new Error('GU member aggregate exceeds 6 MiB');
    const buf = readPinnedFile(member.path, member.bytes, member.sha256, 2 * 1024 * 1024, key);
    members.set(key, { buf, source: { key, index: e.index, name: e.name, typeHash: e.typeHash,
      path: member.path, bytes: buf.length, sha256: digest(buf), compressedBytes: e.csize,
      compressedSha256Pin: member.compressedSha256, archiveOffset: e.offset } });
  }
  for (const key of required.values()) if (!members.has(key)) throw new Error(`missing GU member ${key}`);
  const source = { mode: 'isolated-members', policy: ROOT_POLICY,
    manifest: { path: spec.manifest, bytes: manifestBytes.length, sha256: digest(manifestBytes) },
    archive: { path: a.path, bytes: a.bytes, version: a.version, count: a.count, tableBytes: a.tableBytes,
      tableSha256: a.tableSha256, stat: a.stat, wholeArchiveSha256: null, opened: false },
    index: { path: indexPath, bytes: indexBytes.length, sha256: digest(indexBytes) },
    verifiedMembers: [...members.values()].map(m => m.source), consumed: [] };
  return { members, source };
}
const isolated = ISOLATED !== undefined ? readIsolatedGu(ISOLATED) : null;
if (isolated) {
  const modSource = isolated.members.get('mod').source;
  if ((GUC.modEntry !== undefined && GUC.modEntry !== modSource.name)
    || (GUC.modHash !== undefined && GUC.modHash !== modSource.typeHash)
    || (GUC.lmtHash !== undefined && GUC.lmtHash !== 1988234625)) throw new Error('isolated GU case metadata contradicts pinned members');
  for (const key of [...(PAIRS ?? []).map(p => p.guLmt), ...(caseJson.scanLmts ?? [])])
    if (!isolated.members.has(`lmt:${String(key)}`)) throw new Error(`unknown isolated GU LMT key ${String(key)}`);
}
const abuf = isolated ? null : fs.readFileSync(GUC.arc);
const arc = isolated ? null : readArc(abuf, GUC.arc);
const modEnt = isolated ? null : arc.entries.find(e => e.name === GUC.modEntry && e.typeHash === GUC.modHash);
if (!isolated && !modEnt) throw new Error(`${GUC.arc}: mod entry ${GUC.modEntry}@${GUC.modHash} not found`);
const guSource = isolated?.source ?? { mode: 'arc', policy: ROOT_POLICY, archive: { path: GUC.arc, opened: true }, consumed: [] };
const modB = isolated ? isolated.members.get('mod').buf : inflateEntry(abuf, modEnt);
const mod = readMod(modB), gn = mod.header.boneCount;
guSource.consumed.push(isolated ? { ...isolated.members.get('mod').source, reader: 'readMod' }
  : { key: 'mod', index: arc.entries.indexOf(modEnt), name: modEnt.name, typeHash: modEnt.typeHash,
    bytes: modB.length, sha256: digest(modB), reader: 'readMod' });
const locBase = mod.header.boneOffset + gn * 24, remapBase = locBase + gn * 128;
const remap = Array.from({ length: 256 }, (_, k) => modB[remapBase + k]);
for (let k = 0; k < 256; k += 1) if (remap[k] !== 255 && remap[k] >= gn) throw new Error(`remap[${k}] = ${remap[k]} >= ${gn}`);
{ // the remap is a permutation of 0..gn-1 with 255 padding (checked on both port mods)
  const used = remap.filter(v => v !== 255);
  if (used.length !== gn || new Set(used).size !== gn) throw new Error(`remap is not a permutation of 0..${gn - 1} (${used.length} used)`);
}
const guRestL = Array.from({ length: gn }, (_, i) => matToQuat(Array.from({ length: 16 }, (_, k) => modB.readFloatLE(locBase + i * 64 + 4 * k))));
const guRestT = mod.bones.map(b => b.offset);
{ // the mod's own translation field must be the 4x4's translation column
  for (let i = 0; i < gn; i += 1) for (let k = 0; k < 3; k += 1) {
    const m = modB.readFloatLE(locBase + i * 64 + 48 + 4 * k);
    if (Math.abs(m - guRestT[i][k]) > 1e-3) throw new Error(`GU bone ${i}: offset ${guRestT[i][k]} != matrix ${m}`);
  }
}
const guParent = mod.bones.map(b => (b.parent === 255 ? -1 : b.parent));
const guChild = Array(gn).fill(-1);
mod.bones.forEach((b, i) => { if (b.parent !== 255 && guChild[b.parent] < 0) guChild[b.parent] = i; });
const guRestW = [], guRestP = [];
for (let i = 0; i < gn; i += 1) {
  const p = guParent[i];
  guRestW[i] = p < 0 ? guRestL[i] : qnorm(qmul(guRestW[p], guRestL[i]));
  guRestP[i] = p < 0 ? guRestT[i] : qrot(guRestW[p], guRestT[i]).map((x, c) => x + guRestP[p][c]);
}
// LMT table: entry pointers at u32@8, count u16@6; entry+0x0C = signed loop frame (GapLmtX a1/a2)
function lmtInfo(buf) {
  const n = buf.readUInt16LE(6), out = [];
  for (let i = 0; i < n; i += 1) { const e = buf.readUInt32LE(8 + 4 * i); out.push(e ? { loop: buf.readInt32LE(e + 12), frames: buf.readUInt32LE(e + 8) } : null); }
  return out;
}
const lmtCache = new Map();
// The case may name every lmt explicitly (`gu.lmtNames`: {"0":"em001_00_0"}, written by motions-cases.mjs), and for a GU
// variant it must: a variant arc ships the base monster's lmts under THEIR OWN names (arc em001_02 = em001_00_0..3 +
// em001_02_4), so `<motPrefix><number>` names an entry the arc does not contain. Without the map the old derivation is
// kept, which is what every base-monster case relies on.
function lmtName(key) {
  return GUC.lmtNames?.[String(key)] ?? GUC.motPrefix + String(key);
}
function getLmt(key) {
  const KK = String(key);
  if (lmtCache.has(KK)) return lmtCache.get(KK);
  if (isolated) {
    const member = isolated.members.get(`lmt:${KK}`);
    if (!member) throw new Error(`unknown isolated GU LMT key ${KK}`);
    const v = { buf: member.buf, lmt: readLmt(member.buf, member.source.name), info: lmtInfo(member.buf) };
    guSource.consumed.push({ ...member.source, reader: 'readLmt' });
    lmtCache.set(KK, v); return v;
  }
  const name = lmtName(KK);   // e.g. enemy\em005\em005_00\mot\em005_00_0, or a bare "em001_00_0" from gu.lmtNames
  // exact path first, then a bare lmt name anywhere in the arc: arc em002_00 keeps its Rathian lmts at
  // enemy\em001\em001_00\mot\em001_00_0..3, i.e. under another monster's directory
  const e = arc.entries.find(x => x.name === name && x.typeHash === GUC.lmtHash)
    ?? (/\\/.test(name) ? null : arc.entries.find(x => x.name.endsWith('\\' + name) && x.typeHash === GUC.lmtHash));
  if (!e) throw new Error(`${GUC.arc}: no LMT entry ${name}@${GUC.lmtHash}`);
  const buf = inflateEntry(abuf, e);
  const v = { buf, lmt: readLmt(buf, e.name), info: lmtInfo(buf) };
  guSource.consumed.push({ key: `lmt:${KK}`, index: arc.entries.indexOf(e), name: e.name, typeHash: e.typeHash,
    bytes: buf.length, sha256: digest(buf), reader: 'readLmt' });
  lmtCache.set(KK, v); return v;
}
function guPose(G, m, f) { // one frame: local + world rotations/positions and the usage-4 root translation
  const L = guRestL.slice(), T = guRestT.map(t => t.slice());
  let rootT = null;
  for (const t of m.tracks) {
    const keys = t.byteSize ? guTrackKeys(G.buf, t, m.frameCount) : [{ frame: 0, value: t.ref }];
    if (!keys) continue;
    if (t.bone === 255) { if (t.usage === 4) rootT = sample(keys, f, false); continue; }
    const bi = remap[t.bone]; if (bi < 0 || bi >= gn) continue;
    if (t.usage === 0) L[bi] = qnorm(sample(keys, f, true));
    else if (t.usage === 1) T[bi] = sample(keys, f, false);
  }
  const Wq = [], Wp = [];
  for (let i = 0; i < gn; i += 1) {
    const p = guParent[i];
    Wq[i] = p < 0 ? L[i] : qnorm(qmul(Wq[p], L[i]));
    Wp[i] = p < 0 ? T[i] : qrot(Wq[p], T[i]).map((x, c) => x + Wp[p][c]);
  }
  return { L, T, Wq, Wp, rootT };
}

// ---- host side -----------------------------------------------------------------------------
const HOST = caseJson.host;
const src = SOURCE_BIND ? readPinnedFile(HOST.motlist, caseJson.guBindInputs?.motlist?.bytes, caseJson.guBindInputs?.motlist?.sha256, 3 * 1024 * 1024, 'source-bind seed list') : fs.readFileSync(HOST.motlist);
const model = parseMotlistModel(src);
const baseModel = parseMotlistModel(src);   // pristine copy: row diffs and "before" curves
const pb = parseMotlist(src);
let hostMesh = SOURCE_BIND ? readPinnedFile(HOST.mesh, caseJson.guBindInputs?.mesh?.bytes, caseJson.guBindInputs?.mesh?.sha256, 2 * 1024 * 1024, 'source-bind mesh') : fs.readFileSync(HOST.mesh);
let H = hostInfo(hostMesh);
let SKL = boneList(model.payloads[0]);
if (!SKL) throw new Error(`${HOST.motlist}: payload 0 carries no bone list`);
const sourceSkeletonCount = SKL.count;
const originalMeshBones = SOURCE_BIND ? parseBones(hostMesh) : null;
const sourceAddedListBones = [];
if (SOURCE_BIND) {
  // Resolve a mesh-only seed row by both its recorded mesh index and actual name hash.
  // Keep the proven seed row identity; the shared list's appended record has its own index domain.
  for (const pair of PAIRS) {
    const entry = pair.slotIndex !== undefined ? pb.entries[pair.slotIndex] : pb.entries.find(e => e.slotId === pair.slotId);
    const mot = entry ? model.payloads[model.entries[entry.index]] : null;
    if (!mot || mot.kind !== 'mot') continue; // the existing per-pair incomplete guard still rejects this selection
    for (const row of mot.rows) {
      if (SKL.bones.some(b => b.hash === row.hash)) continue;
      const matches = originalMeshBones.bones.filter(b => b.index === row.bone && nameHash(b.name) === row.hash);
      if (matches.length !== 1) throw new Error('source-bind unknown row has no unique actual mesh index/hash identity');
      const bone = matches[0], parent = originalMeshBones.bones[bone.parent];
      const roots = SKL.bones.filter(b => b.name === parent?.name && b.hash === nameHash(parent.name));
      if (parent?.name !== 'Root' || roots.length !== 1 || roots[0].parent !== 0 || SKL.bones.some(b => b.name === bone.name)
        || originalMeshBones.bones.some(b => b.parent === bone.index) || !bone.local?.every(Number.isFinite))
        throw new Error('source-bind missing mesh bone is not a measured unique Root-child technical leaf');
      const t = bone.local.slice(12, 15), q = matToQuat(bone.local);
      if (!q.every(Number.isFinite)) throw new Error('source-bind missing mesh helper has invalid local rotation');
      const added = MW.appendBone(model, 0, { name: bone.name, hash: row.hash, parentHash: roots[0].hash, t, q });
      if (!added.added) throw new Error('source-bind missing helper was not appended');
      sourceAddedListBones.push({ bone: bone.name, boneHash: row.hash, meshIndex: bone.index, listIndex: added.index, parent: parent.name, t, q });
      SKL = boneList(model.payloads[0]);
    }
  }
}
const listBone = new Map(SKL.bones.map(b => [b.name, b]));
const originalListBone = SOURCE_BIND ? new Map(SKL.bones.map(b => [b.name, { ...b, t: b.t.slice(), q: b.q.slice() }])) : listBone;
const listByRec = new Map(SKL.bones.map(b => [b.rec, b]));
const parentOf = new Map(SKL.bones.map(b => [b.name, b.parent ? listByRec.get(b.parent).name : null]));
const childOrder = (() => { // authored child order via the record child/sibling links
  const kids = new Map();
  for (const b of SKL.bones) if (b.parent) { const p = listByRec.get(b.parent).name; if (!kids.has(p)) kids.set(p, []); kids.get(p).push(b.name); }
  for (const [p, l] of kids) { // sort by the sibling chain
    const byName = new Map(SKL.bones.map(x => [x.name, x]));
    const order = []; let rec = byName.get(p).child;
    while (rec && listByRec.has(rec)) { order.push(listByRec.get(rec).name); rec = listByRec.get(rec).sibling; }
    if (order.length === l.length) kids.set(p, order);
  }
  return kids;
})();
const order = []; { // parents before children
  const seen = new Set();
  const visit = n => { if (seen.has(n)) return; const p = parentOf.get(n); if (p) visit(p); seen.add(n); order.push(n); };
  SKL.bones.forEach(b => visit(b.name));
}
const meshBind = (() => { // mesh bind world rotations (column-vector) + positions
  const u64 = o => Number(hostMesh.readBigUInt64LE(o)), world = u64(u64(48) + 32);
  const q = new Map(), p = new Map();
  for (const [n, i] of H.riseIndex) {
    const r = k => [0, 1, 2].map(c => hostMesh.readFloatLE(world + 64 * i + 16 * c + 4 * k));
    q.set(n, m3q([r(0), r(1), r(2)])); p.set(n, H.boneT(i));
  }
  return { q, p };
})();
const hostDir = n => { // gu2mesh risePairDir: first authored child, else parent -> bone (mesh bind positions)
  const kids = childOrder.get(n);
  if (kids && kids.length) { const c = kids[0]; if (meshBind.p.has(c)) return sub3(meshBind.p.get(c), meshBind.p.get(n)); }
  const p = parentOf.get(n);
  if (p && meshBind.p.has(p)) return sub3(meshBind.p.get(n), meshBind.p.get(p));
  return null;
};

// ---- mapping: bonemap -> drive table --------------------------------------------------------
const notes = [];
const bonemapBytes = SOURCE_BIND ? readPinnedFile(caseJson.bonemap, caseJson.guBindInputs?.bonemap?.bytes, caseJson.guBindInputs?.bonemap?.sha256, 32768, 'source-bind bonemap') : fs.readFileSync(caseJson.bonemap);
const bonemap = JSON.parse(bonemapBytes);
const guToRise = bonemap.guToRise.slice();
// C2 (v7c): `bonemapOverride` re-targets single GU rows INSIDE the retarget only (the look bonemap file stays as is).
// em009: guToRise[0] duplicates GU 1 (both Spine_00), which leaves Cog vanilla -> { "0": "Cog" }.
if (caseJson.bonemapOverride) for (const [k, v] of Object.entries(caseJson.bonemapOverride)) {
  const i = Number(k);
  if (!(Number.isInteger(i) && i >= 0 && i < guToRise.length)) throw new Error(`bonemapOverride key ${k} is not a GU bone index in 0..${guToRise.length - 1}`);
  if (typeof v !== 'string') throw new Error(`bonemapOverride[${k}] must be a host bone name`);
  guToRise[i] = v;
  notes.push(`bonemapOverride: GU ${i} -> ${v} (bonemap had ${bonemap.guToRise[i] ?? 'null'})`);
}
if (guToRise.length !== gn) throw new Error(`bonemap rows ${guToRise.length} != GU bones ${gn}`);
const SCALE = bonemap.scale;
if (!(SCALE > 0)) throw new Error('bonemap has no numeric `scale`');
// Only the source Cog and GU Root translation change scale; the host rig/bonemap geometry retains SCALE.
const TRANSLATION_SCALE = COG_BASE === 'gu-absolute' ? (caseJson.cogScale ?? 0.01) : SCALE;
const sourceBind = SOURCE_BIND ? { policy: 'source', deployable: false, qualification: 'pinned GU source-bind motion-rig experiment; old payloads and appearance closure are not certified',
  inputs: { case: { path: CASE, ...(SOURCE_MULTI ? { bytes: caseBytes.length } : {}), sha256: digest(caseBytes) }, list: { path: HOST.motlist, bytes: src.length, sha256: digest(src) },
    mesh: { path: HOST.mesh, bytes: hostMesh.length, sha256: digest(hostMesh) }, bonemap: { path: caseJson.bonemap, bytes: bonemapBytes.length, sha256: digest(bonemapBytes) }, mod: guSource.consumed[0] },
  rootContract: 'Hamilton column-vector FK / row-affine mesh; actual list Root translation and quaternion, validated against mesh Root axes; GU usage4 is separate as in main Root-byte controls', mapped: [], helpers: [], addedListBones: sourceAddedListBones } : null;
if (SOURCE_BIND) {
  sourceBind.localCoordinates = { lengthScaleMetres: SCALE, rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1], source: 'GU MOD bone-local axes; positions and radii use the same scale as source mesh/rest/motion',
    dynamicScale: 'not included; actor/request scale is applied once by its actual runtime consumer, never inferred from this bind' };
  sourceBind.lifecycle = { status: 'DECLARED_SUPPORT_NOT_REACHABILITY_OR_RUNTIME_PROOF', attackSlots: caseJson.pairs.map(p => p.slotId),
    support: RIG_SUPPORT.map(p => ({ role: p.role, slotId: p.slotId, guLmt: p.guLmt, guMotion: p.guMotion, consumers: p.consumers, evidence: p.evidence })),
    unconvertedPayloads: 'byte preservation only; not safe to play on this rig without explicit source conversion or independent compatibility evidence' };
  if (SOURCE_MULTI) sourceBind.sourceUnits = SOURCE_UNITS;
  else sourceBind.sourceUnit = SOURCE_UNIT;
}
if (SOURCE_BIND) sourceBind.writer = { path: 'MHRS/tools/port/retarget-x.mjs', sha256: digest(fs.readFileSync(new URL(import.meta.url))), canonical: ['motwrite.writeMot', 'mesh.parseBones', 'gu2mesh.buildMesh'] };
let sourceMeshBuffer = null;
if (SOURCE_BIND) {
  const parsed = originalMeshBones, oldByName = new Map(parsed.bones.map(b => [b.name, b]));
  if (!parsed.present || new Set(guToRise).size !== gn || guToRise.some(n => !listBone.has(n) || !oldByName.has(n))) throw new Error('source bind requires all GU bones uniquely mapped in both list and mesh');
  const root = listBone.get('Root'), mr = oldByName.get('Root');
  if (!root || !mr || !mr.world || parentOf.get('Root') || mr.parent !== -1 || qang(qnorm(root.q), meshBind.q.get('Root')) > 1e-6
    || root.q.some((x, i) => x !== [0, 0, 0, 1][i]) || guRestW.some(q => qang(qnorm(q), [0, 0, 0, 1]) > 1e-6))
    throw new Error('source bind requires measured Root axes and GU MOD rest rotations; no direction-derived identity fallback');
  const mapped = new Map(guToRise.map((n, g) => [n, g])), wp = new Map([['Root', root.t.slice()]]), wq = new Map([['Root', root.q.slice()]]), helperSpan = new Map();
  for (let g = 0; g < gn; g += 1) {
    const n = guToRise[g]; wp.set(n, guRestP[g].map((x, k) => root.t[k] + x * SCALE)); wq.set(n, guRestW[g].slice());
    let p = parentOf.get(n), chain = [];
    while (p && p !== 'Root' && !mapped.has(p)) { chain.unshift(p); p = parentOf.get(p); }
    const gp = guParent[g] < 0 ? 'Root' : guToRise[guParent[g]];
    if (p !== gp) throw new Error(`source bind parent mismatch GU${g}/${n}: ${p} versus ${gp}`);
    if (chain.length) {
      for (const h of chain) {
        const previous = helperSpan.get(h);
        if (previous && previous.ancestor !== p) throw new Error(`source helper has incompatible mapped ancestors: ${h}`);
        helperSpan.set(h, { ancestor: p, descendants: [...new Set([...(previous?.descendants ?? []), n])], fraction: 0,
          source: 'technical-only coincident transform at the actual mapped source ancestor; no GU vertex is weighted to this helper' });
      }
    }
  }
  for (const [n, s] of helperSpan) { wp.set(n, wp.get(s.ancestor).slice()); wq.set(n, wq.get(s.ancestor).slice()); }
  // Unmapped branches retain technical mesh-local bind only; no donor clip keys enter the new rig.
  const meshWorld = new Map();
  const visitMesh = (b, seen = new Set()) => {
    if (meshWorld.has(b.name)) return meshWorld.get(b.name);
    if (seen.has(b.index) || !b.local || !b.world || !b.inverseWorld) throw new Error(`invalid source mesh technical bone ${b.name}`);
    seen.add(b.index); const par = b.parent < 0 ? null : visitMesh(parsed.bones[b.parent], seen);
    let t = wp.get(b.name), q = wq.get(b.name);
    if (!t) { const lq = matToQuat(b.local), lt = b.local.slice(12, 15); t = par ? qrot(par.q, lt).map((x, k) => x + par.t[k]) : lt; q = par ? qnorm(qmul(par.q, lq)) : lq; }
    const v = { t, q }; meshWorld.set(b.name, v); return v;
  };
  parsed.bones.forEach(b => visitMesh(b));
  const matrix = (q, t) => { const cols = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map(v => qrot(q, v)); return [...cols[0], 0, ...cols[1], 0, ...cols[2], 0, ...t, 1]; };
  const patched = Buffer.from(hostMesh);
  for (const b of parsed.bones) {
    const v = meshWorld.get(b.name), p = b.parent < 0 ? null : meshWorld.get(parsed.bones[b.parent].name);
    const lq = p ? qnorm(qmul(qinv(p.q), v.q)) : v.q, lt = p ? qrot(qinv(p.q), sub3(v.t, p.t)) : v.t;
    const inverseQ = qinv(v.q), inverseT = qrot(inverseQ, v.t.map(x => -x));
    for (const [key, m] of [['local', matrix(lq, lt)], ['world', matrix(v.q, v.t)], ['inverseWorld', matrix(inverseQ, inverseT)]]) {
      const at = parsed.offsets[key]; if (!Number.isSafeInteger(at)) throw new Error(`source mesh missing ${key} matrices`);
      m.forEach((x, k) => patched.writeFloatLE(x, at + 64 * b.index + 4 * k));
    }
  }
  for (const n of order) {
    const b = listBone.get(n), p = parentOf.get(n); let v = meshWorld.get(n);
    if (!v) {
      const pv = wp.has(p) ? { t: wp.get(p), q: wq.get(p) } : meshWorld.get(p);
      if (!pv) throw new Error(`source list helper has no parent transform ${n}`);
      const ob = originalListBone.get(n); v = { t: qrot(pv.q, ob.t).map((x, k) => x + pv.t[k]), q: qnorm(qmul(pv.q, ob.q)) };
    }
    wp.set(n, v.t); wq.set(n, v.q);
    const pv = p ? { t: wp.get(p), q: wq.get(p) } : null;
    b.t = pv ? qrot(qinv(pv.q), sub3(v.t, pv.t)) : v.t.slice(); b.q = pv ? qnorm(qmul(qinv(pv.q), v.q)) : v.q.slice();
    const post = model.payloads[0].post, at = b.rec - model.payloads[0].postStart;
    b.t.forEach((x, k) => post.writeFloatLE(x, at + 0x20 + 4 * k)); b.q.forEach((x, k) => post.writeFloatLE(x, at + 0x30 + 4 * k));
    b.t = b.t.map(Math.fround); b.q = b.q.map(Math.fround);
    if (mapped.has(n)) sourceBind.mapped.push({ bone: n, boneHash: b.hash, meshIndex: oldByName.get(n).index, guBone: mapped.get(n), guJoint: mod.bones[mapped.get(n)].id, parent: p, t: b.t, q: b.q, worldT: v.t, worldQ: v.q });
    else sourceBind.helpers.push({ bone: n, parent: p, policy: helperSpan.has(n) ? 'technical span; follows source ancestor rotation' : 'technical bind only; donor animation removed', ...helperSpan.get(n), t: b.t, q: b.q });
  }
  if (parsed.paletteSize < gn || parsed.paletteSize > 256 || parsed.offsets.palette === null) throw new Error('source mesh palette cannot carry every GU bone');
  const palette = [...guToRise.map(n => oldByName.get(n).index)];
  for (const i of parsed.palette) if (!palette.includes(i)) palette.push(i);
  for (let i = 0; i < parsed.paletteSize; i += 1) patched.writeUInt16LE(palette[i], parsed.offsets.palette + 2 * i);
  H = hostInfo(patched);
  const sourceMap = { ...bonemap, tailChain: null, mode: 'bone', skin: 'bonemap', mesh: { ...bonemap.mesh } };
  const rebuilt = buildMesh(modB, patched, sourceMap, { scale: SCALE, mode: 'bone', skin: 'bonemap' });
  let vertexMax = 0, weightMax = 0, vertices = 0;
  for (const piece of rebuilt.gather.pieces) for (const v of piece.verts) {
    const want = v.src.map((x, k) => x * SCALE + root.t[k]); vertexMax = Math.max(vertexMax, len3(sub3(v.pos, want))); vertices += 1;
    const weights = new Map(); v.s.bones.forEach((g, k) => { if (v.s.weights[k] > 0) weights.set(guToRise[g], (weights.get(guToRise[g]) ?? 0) + v.s.weights[k]); });
    if (weights.size > 4) throw new Error('canonical source skin would discard a GU influence');
    const sum = [...weights.values()].reduce((a, b) => a + b, 0);
    const actual = new Map(v.slots.map((slot, k) => [H.boneNames[H.palette[slot]], v.q[k] / 255]));
    for (const [name, w] of weights) { if (!actual.has(name)) throw new Error(`source skin changes GU bone ${name} to a palette ancestor`); weightMax = Math.max(weightMax, Math.abs(actual.get(name) - w / sum)); }
  }
  if (!vertices || vertexMax > 1e-3 || weightMax > 1 / 255) throw new Error('source bind altered source vertices or canonical u8 skin');
  sourceBind.meshBuild = { vertices, vertexMaxMetres: vertexMax, skinMaxQuantization: weightMax, sourceMaterials: mod.materials, groups: rebuilt.groups, dropped: rebuilt.dropped,
    materialTextureBoundary: 'existing body/wing host slot mapping is not a GU material/texture closure; no MDF/TEX source is asserted', sourceSkin: 'original GU bone influences; u8 quantization only, no host skin/tail resampling' };
  sourceMeshBuffer = rebuilt.buf; hostMesh = sourceMeshBuffer; H = hostInfo(hostMesh);
  meshBind.p.clear(); meshBind.q.clear();
  for (const b of parseBones(hostMesh).bones) { meshBind.p.set(b.name, b.world.slice(12, 15)); meshBind.q.set(b.name, matToQuat(b.world)); }
  sourceBind.meshSha256 = digest(hostMesh); sourceBind.helperSpans = Object.fromEntries(helperSpan);
  sourceBind.localSources = {};
  for (const n of order) {
    const g = mapped.get(n), s = helperSpan.get(n);
    if (s) sourceBind.localSources[n] = { policy: 'technical helper coincident with actual source ancestor', guBone: null };
    else if (g !== undefined) sourceBind.localSources[n] = { guBone: g, factor: 1, policy: g === 0 ? 'GU absolute Cog usage1' : 'GU authored local translation; absent track uses MOD bind' };
  }
}
// gu2mesh anchors: mesh bind position of every mapped host bone; tail chain bones move to arc positions
const anchor = new Map();          // GU bone index -> host rest position (metres)
const droppedBonemapRows = [];     // v7: row names a host bone the LIST skeleton does not carry (mesh-only bone)
for (let g = 0; g < gn; g += 1) {
  const n = guToRise[g];
  if (!n) continue;
  if (!listBone.has(n)) {
    // em033_00 on em032_00: bonemap row 8 -> Head_01 exists in the host MESH but not in the list skeleton. The list
    // never animates it, so it cannot be driven; keep its rest frame (it is a neighbour's reference direction) and
    // report the drop instead of aborting the case.
    droppedBonemapRows.push({ row: g, bone: n, inMesh: meshBind.p.has(n) });
    if (meshBind.p.has(n)) anchor.set(g, meshBind.p.get(n).slice());
    continue;
  }
  if (meshBind.p.has(n)) anchor.set(g, meshBind.p.get(n).slice());   // gu2mesh anchors: mesh bind positions
}
const tail = !SOURCE_BIND && bonemap.tailChain ? (() => {
  const tc = bonemap.tailChain;
  for (const g of tc.gu) if (!anchor.has(g)) throw new Error(`tailChain GU bone ${g} unmapped`);
  for (const n of tc.rise) if (!meshBind.p.has(n)) throw new Error(`tailChain Rise bone ${n} not in the host mesh`);
  const A = []; let acc = 0;
  tc.gu.forEach((g, j) => { if (j) acc += len3(sub3(guRestP[g], guRestP[tc.gu[j - 1]])); A.push(acc); });
  const poly = tc.rise.map(n => meshBind.p.get(n)), PA = [0];
  for (let i = 1; i < poly.length; i += 1) PA.push(PA[i - 1] + len3(sub3(poly[i], poly[i - 1])));
  const at = a => { // point at host arc a on the polyline, last segment extended (gu2mesh code:290-300)
    let i = 0; while (i < poly.length - 2 && a > PA[i + 1]) i += 1;
    const d = sub3(poly[i + 1], poly[i]), f = (a - PA[i]) / ((PA[i + 1] - PA[i]) || 1);
    return poly[i].map((x, k) => x + d[k] * f);
  };
  tc.gu.forEach((g, j) => anchor.set(g, at(SCALE * A[j])));
  return { gu: tc.gu, rise: tc.rise, guArc: A, hostArc: PA, anchors: tc.gu.map(g => anchor.get(g)), hostOf: new Map(tc.rise.map((n, i) => [n, i])) };
})() : null;
const guDir = g => (guChild[g] >= 0 ? sub3(guRestP[guChild[g]], guRestP[g]) : (guParent[g] >= 0 ? sub3(guRestP[g], guRestP[guParent[g]]) : null));
const riseDir = g => { // gu2mesh risePairDir on the anchor array
  const c = guChild[g];
  if (c >= 0 && anchor.has(c) && anchor.has(g)) return sub3(anchor.get(c), anchor.get(g));
  const p = guParent[g];
  if (p >= 0 && anchor.has(p) && anchor.has(g)) return sub3(anchor.get(g), anchor.get(p));
  return null;
};
const Rg = new Array(gn).fill(null), RgDeg = new Array(gn).fill(0);
for (let g = 0; g < gn; g += 1) {
  if (!anchor.has(g)) continue;
  const a = guDir(g), b = riseDir(g);
  Rg[g] = SOURCE_BIND ? listBone.get('Root').q.slice() : m3q(a && b ? alignRot(a, b) : I3());
  RgDeg[g] = a && b ? qang(m3q(alignRot(a, b)), [0, 0, 0, 1]) : 0;
}
// Effective per-bone mesh alignment Reff[g]: in 'mesh-fit' mode, measure the actual angle between GU vertex offsets
// and Rise skinned vertex offsets per bone (e.g. em001 Head_00 has Rg=73.3 deg from Chin_00, but 1.6 deg on vertices;
// L_Wing_04 has Rg=32.5 deg vs 13.3 deg on vertices), and emit D = dGU * inv(Reff) directly so GPU skinning
// D * v_bind reproduces dGU * v_gu without injecting an outer Rg twist (Dconj = Rg * dGU * inv(Rg)).
const GU_SKIN_LAYOUT = {
  0x14d40022: { bo: 16, kind: 'u8', n: 4, w: 'w0' }, 0x64593025: { bo: 16, kind: 'u8', n: 4, w: 'w0' },
  0xc31f201d: { bo: 20, kind: 'f16', n: 2, w: 'w0' }, 0xb3921020: { bo: 16, kind: 'f16', n: 2, w: 'w0' },
  0xa8fab018: { bo: 6, kind: 'u8', n: 1, w: 'one' }, 0xd877801b: { bo: 6, kind: 'u8', n: 1, w: 'one' },
  0xdb7da014: { bo: 12, kind: 'u16', n: 2, w: 'w0' }, 0x0cb68015: { bo: 8, kind: 'u8', n: 4, w: 'u8@12' },
  0xcc510026: { bo: 16, kind: 'u8', n: 4, w: 'w0' }, 0x1b9a2021: { bo: 16, kind: 'f16', n: 2, w: 'w0' },
  0x707fb01c: { bo: 6, kind: 'u8', n: 1, w: 'one' }, 0xb0983013: { bo: 6, kind: 'u16', n: 1, w: 'one' },
  0xa013501f: { bo: 20, kind: 'f16', n: 2, w: 'w0' }, 0x77d87024: { bo: 16, kind: 'u8', n: 4, w: 'w0' },
  0xda55a023: { bo: 16, kind: 'u8', n: 4, w: 'w0' }, 0xbb424027: { bo: 16, kind: 'u8', n: 5, w: 'w0' },
  0xcbf6c01a: { bo: 6, kind: 'u16', n: 1, w: 'one' }, 0x0d9e801e: { bo: 20, kind: 'f16', n: 2, w: 'w0' },
  0x667b1019: { bo: 6, kind: 'u16', n: 1, w: 'one' }, 0xa320c016: { bo: 8, kind: 'u8', n: 8, w: 'u8@16' },
};
const halfF16 = h => { const e = (h >> 10) & 31, m = h & 1023, s = h >> 15 ? -1 : 1; return s * (e ? 2 ** (e - 15) * (1 + m / 1024) : m / 16777216); };
const Reff = Rg.map(q => q?.slice() ?? null), ReffDeg = RgDeg.slice();
if (POSE_MODE === 'mesh-fit') {
  const guMeanOff = Array.from({ length: gn }, () => [0, 0, 0]), guCnt = new Array(gn).fill(0);
  for (const msh of mod.meshes) {
    if (!(msh.lod & 1)) continue;
    const L = GU_SKIN_LAYOUT[msh.format]; if (!L) continue;
    for (let v = msh.minIndex; v <= msh.maxIndex; v += 1) {
      const o = mod.header.vertexOffset + msh.vertexBase + v * msh.stride;
      let b0;
      if (L.w === 'u8@12' || L.w === 'u8@16') {
        const wOff = L.w === 'u8@12' ? 12 : 16;
        let bk = 0, bw = -1;
        for (let k = 0; k < L.n; k += 1) if (modB[o + wOff + k] > bw) { bw = modB[o + wOff + k]; bk = k; }
        b0 = modB[o + L.bo + bk];
      } else {
        b0 = L.kind === 'u8' ? modB[o + L.bo] : L.kind === 'u16' ? modB.readUInt16LE(o + L.bo) : Math.round(halfF16(modB.readUInt16LE(o + L.bo)));
      }
      if (!Number.isInteger(b0) || b0 < 0 || b0 >= gn) continue;
      const p = vertexPosition(modB, mod, msh, v);
      for (let c = 0; c < 3; c += 1) guMeanOff[b0][c] += p[c] - guRestP[b0][c];
      guCnt[b0] += 1;
    }
  }
  const rsMeanOff = new Map(), rsCnt = new Map();
  for (const grp of H.groups) {
    const posArr = H.positions(grp);
    for (let i = 0; i < grp.vertexCount; i += 1) {
      const sk = H.skinAt(grp.vertexBase + i);
      const prim = sk.reduce((a, b) => (b[1] > a[1] ? b : a), [0, 0]);
      const bn = H.boneNames[H.palette[prim[0]]];
      const bp = meshBind.p.get(bn); if (!bp) continue;
      const a = rsMeanOff.get(bn) ?? [0, 0, 0];
      for (let c = 0; c < 3; c += 1) a[c] += posArr[i][c] - bp[c];
      rsMeanOff.set(bn, a); rsCnt.set(bn, (rsCnt.get(bn) ?? 0) + 1);
    }
  }
  for (let g = 0; g < gn; g += 1) {
    const n = guToRise[g];
    if (!n || guCnt[g] < 5 || (rsCnt.get(n) ?? 0) < 5) continue;
    const go = guMeanOff[g], ro = rsMeanOff.get(n);
    if (len3(go) > 1e-3 && len3(ro) > 1e-3) {
      Reff[g] = m3q(alignRot(go, ro));
      ReffDeg[g] = +qang(Reff[g], [0, 0, 0, 1]).toFixed(2);
    }
  }
}
if (POSE_MODE === 'unbend-rig') {
  for (let g = 0; g < gn; g += 1) {
    if (RgDeg[g] > 60) { Reff[g] = [0, 0, 0, 1]; ReffDeg[g] = 0; }
  }
}
// D = Rg * dGU * inv(Rg) in legacy mode; D = dGU * inv(Reff) in mesh-fit / unbend-rig mode.
const Dconj = (dGU, g) => ((POSE_MODE === 'mesh-fit' || POSE_MODE === 'unbend-rig')
  ? qmul(dGU, qinv(Reff[g] ?? [0, 0, 0, 1]))
  : qmul(qmul(Rg[g] ?? [0, 0, 0, 1], dGU), qinv(Rg[g] ?? [0, 0, 0, 1])));
// drive table
const drive = new Map();   // host bone name -> {kind:'bone'|'tail'|'interp', ...}
for (let g = 0; g < gn; g += 1) {
  const n = guToRise[g]; if (!n) continue;
  if (!listBone.has(n)) continue;                           // v7: dropped above (mesh-only bone)
  if (tail && tail.hostOf.has(n)) continue;                 // tail chain wins (gu2mesh semantics)
  if (drive.has(n)) { notes.push(`dup target ${n}: GU ${drive.get(n).g} kept, GU ${g} dropped`); continue; }
  drive.set(n, { kind: 'bone', g });
}
if (tail) tail.rise.forEach((n, i) => drive.set(n, { kind: 'tail', i }));
{ // chain interpolation inside a mapped span
  const nearestAncestor = n => { for (let p = parentOf.get(n); p; p = parentOf.get(p)) if (drive.has(p)) return p; return null; };
  const firstDescendant = n => { // DFS in authored child order
    const stack = [...(childOrder.get(n) ?? [])];
    const seen = new Set();
    while (stack.length) { const c = stack.shift(); if (seen.has(c)) continue; seen.add(c); if (drive.has(c)) return c; stack.push(...(childOrder.get(c) ?? [])); }
    return null;
  };
  const arcUp = n => { let s = 0; for (let c = n; c; c = parentOf.get(c)) { if (drive.has(c)) break; s += len3(listBone.get(c).t); } return s; };
  const arcDown = (a, d) => { let s = 0; for (let c = d; c && c !== a; c = parentOf.get(c)) s += len3(listBone.get(c).t); return s; };
  for (const n of order) {
    if (drive.has(n) || n === 'Root') continue;
    const a = nearestAncestor(n), d = firstDescendant(n);
    if (!a || !d) continue;
    const up = arcUp(n), tot = arcDown(a, d);
    if (!(tot > 1e-6)) continue;
    drive.set(n, { kind: 'interp', a, d, u: Math.min(1, Math.max(0, up / tot)) });
  }
}
if (!SOURCE_BIND && UNMAPPED_CHILD_POLICY === 'bind') {
  const ikEffs = new Set((caseJson.ik ?? []).map(x => Array.isArray(x) ? x[0] : x.effector));
  for (const n of order) {
    if (drive.has(n) || n === 'Root' || ikEffs.has(n)) continue;
    let a = parentOf.get(n);
    while (a && a !== 'Root' && !drive.has(a)) a = parentOf.get(a);
    if (a && a !== 'Root') drive.set(n, { kind: 'bind-child', a });
  }
}
if (SOURCE_BIND) for (const n of order) {
  if (n === 'Root' || drive.get(n)?.kind === 'bone') continue;
  let a = parentOf.get(n); while (a && a !== 'Root' && drive.get(a)?.kind !== 'bone') a = parentOf.get(a);
  if (!a) throw new Error(`source technical helper has no technical Root ancestor: ${n}`);
  drive.set(n, { kind: 'technical', a });
}
const drivenNames = order.filter(n => drive.has(n));
if (COG_BASE === 'gu-absolute' && (drive.get('Cog')?.kind !== 'bone' || drive.get('Cog').g !== 0 || parentOf.get('Cog') !== 'Root' || guParent[0] >= 0))
  throw new Error('cogBase gu-absolute requires GU bone 0 mapped directly to Cog under Root');
// v7d: yawEnd must be measured on a bone the retarget actually drives. The bonemap need not map anything onto Cog
// (em068: GU 0 -> Spine_00, Cog stays vanilla), and then the written Cog keeps the BASE clip's turn while the GU donor
// has none - yawEnd 349.61 deg on a clip the retarget moved correctly (angErr 0.31-0.45 deg).
const yawBone = (() => {
  if (drive.has('Cog')) return 'Cog';
  const underCog = n => { for (let q2 = parentOf.get(n); q2; q2 = parentOf.get(q2)) if (q2 === 'Cog') return true; return false; };
  return order.find(n => drive.has(n) && underCog(n)) ?? null;
})();

// ---- base-row machinery (kept rows / bind fallback) ----------------------------------------
function curveOf(b) {
  const v = decodeBlockX(b); if (!v) return null;
  const tw = (b.type >>> 20) & 15;
  const ts = b.times ? Array.from({ length: b.keys }, (_, i) => (tw === 2 ? b.times.readUInt8(i) : b.times.readUInt16LE(2 * i))) : [0];
  return { v, ts };
}
function keyAt(c, f, rot) {
  const take = v => v.slice(0, rot ? 4 : 3), { v: keys, ts } = c;
  if (!keys.length) return null;
  if (keys.length === 1 || f <= ts[0]) return take(keys[0]);
  for (let i = 1; i < keys.length; i += 1) if (f <= ts[i]) {
    const a = keys[i - 1], b = keys[i], t = (f - ts[i - 1]) / (ts[i] - ts[i - 1] || 1);
    return rot ? qnorm(slerp(a.slice(0, 4), b.slice(0, 4), t)) : lerp(a.slice(0, 3), b.slice(0, 3), t);
  }
  return take(keys.at(-1));
}
// FK over the list skeleton: rows override bind t/q, missing rows stay at the record (retarget4 / scan3.mjs)
// Rise rotation codecs with comp 1..3: ONE quaternion component (index comp-1) is stored, the others stay 0 and w
// is derived; fmt 2 = u16 + (span, low) at the block's coefficient offset, fmt 4 = a raw f32 per key. Evidence:
// MHRS/docs/formats/mesh-motion.md P6 ("fmt2 comp1-4 单分量: 1 u16 + (span, low)"; "fmt4 comp1-3: 1 raw f32"),
// plus the em100 bank-00 Root rotation blocks (fmt2 comp2, 24/30 keys, coef span 2.0 low -1.0, a 360 deg yaw sweep
// in the y component). This is what made those slots undecodable.
function decodeBlockX(b) {
  const fmt = (b.type >>> 16) & 15, comp = (b.type >>> 12) & 15;
  if (b.ch !== 1 || comp < 1 || comp > 3) return decodeBlock(b);
  const idx = comp - 1, out = [];
  const span = b.coef ? b.coef.readFloatLE(0) : 0, low = b.coef ? b.coef.readFloatLE(4) : 0;
  for (let i = 0; i < b.keys; i += 1) {
    let v;
    if (fmt === 2) v = low + (b.values.readUInt16LE(2 * i) / 65535) * span;
    else if (fmt === 4) v = b.values.readFloatLE(4 * i);
    else return null;
    const q = [0, 0, 0, 0];
    q[idx] = v; q[3] = Math.sqrt(Math.max(0, 1 - v * v));
    out.push(q);
  }
  return out;
}
const curveCache = new WeakMap();
const curveCached = b => { if (!curveCache.has(b)) curveCache.set(b, curveOf(b)); return curveCache.get(b); };
function makeFK(rowsByName, locals, skeleton = listBone) {
  return function worldAt(f) {
    const WQ = new Map(), WP = new Map();
    const one = n => {
      if (WQ.has(n)) return [WQ.get(n), WP.get(n)];
      const b = skeleton.get(n);
      let lq = b.q, lt = b.t;
      if (locals && locals.has(n)) { const L = locals.get(n); lq = typeof L === 'function' ? L(f).q : L.q; lt = typeof L === 'function' ? L(f).t : L.t; }
      else {
        const row = rowsByName.get(n);
        if (row) {
          const rb = row.blocks.find(x => x.ch === 1), tb = row.blocks.find(x => x.ch === 0);
          const c1 = rb ? curveCached(rb) : null; if (c1) lq = keyAt(c1, f, true) ?? lq;
          const c0 = tb ? curveCached(tb) : null; if (c0) lt = keyAt(c0, f, false) ?? lt;
        }
      }
      const p = parentOf.get(n);
      const [pq, pp] = p ? one(p) : [[0, 0, 0, 1], [0, 0, 0]];
      WQ.set(n, qnorm(qmul(pq, lq)));
      WP.set(n, qrot(pq, lt).map((x, i) => x + pp[i]));
      return [WQ.get(n), WP.get(n)];
    };
    for (const n of order) one(n);
    return { q: n => WQ.get(n), p: n => WP.get(n), all: () => [WQ, WP] };
  };
}
// Bind bases. Rotations come from the host *mesh* bind world block (the undeformed skinning pose, exactly as
// retarget4 v3); *positions* come from the list skeleton's own bind, because that is the chain the payload's FK
// uses and the ground/leg-length reference has to live in the same space (em100's mesh bind sits ~4.6 m below its
// list bind - a model placement offset, see RetargetX.md "Findings").
const listRest = makeFK(new Map());
const bindP = n => listRest(0).p(n);
const bindQ = n => (meshBind.q.has(n) ? meshBind.q.get(n) : listRest(0).q(n));
const bindPMesh = n => (meshBind.p.has(n) ? meshBind.p.get(n) : listRest(0).p(n));
const metricBones = ['Cog', HEAD_BONE, 'L_Foot_00', 'R_Foot_00'].filter(n => listBone.has(n));
// ---- ground level of a set of per-clip minima (v8 GroundPlaneLowEdge) -------------------------
// ONE statistic for every "where does this standing family stand" question. Before v8 it was the GU reference only
// (`guGroundFor`, further down) while the HOST foot plane took the lower median of the same kind of list
// (`planeOfBone`); a list whose clips stand at two levels then put the median on the wrong level (em012_00_04:
// 37 host clips, 33 of them the wall/climb family at ~17.8 m and 4 ground clips at ~0.26 m, so the median IS the
// wall and the body-plant solve lifted five ground clips by 14.3-16.7 m - ScaleAnomaly A1).
// Both sides call the function below now, and `planeOfBone` reports the old median next to the plane so a two-level
// list stays visible in `result.json` instead of having to be re-derived.
// Domain - `mins` is the list of per-clip minima of ONE bone, in the space of the clips (metres):
//   * empty list       -> null. No measurement: the caller must fall back to the list BIND (never to 0, and never to
//                         the median this function exists to reject) and record that it did.
//   * scattered list   -> NaN. `members` (every minimum within CLUSTER_RADIUS of the 20th percentile) can be EMPTY
//                         when that percentile interpolation lands between two far-apart values; there is then no
//                         standing family to average. Recorded symptom: em021_00's 100x minima produced exactly this
//                         and `guGroundFor` maps it to 0 (a silent zero plane). A new caller must test
//                         Number.isFinite and fall back to the bind; it must NOT copy that 0.
//   * no clip on the floor (every minimum > CLIP_GROUND_CEIL) -> `Math.min(...mins)`, the LOWEST clip's own minimum.
//                         That is an extreme, but it is the lowest standing level the list has, which is the best
//                         available answer for a list authored entirely in the air.
//   * otherwise        -> the mean of `members`: the LOW EDGE of the standing family, smoothed over the clips that
//                         share it. Not an extreme in either direction - `Math.min` would adopt ONE hovering clip's
//                         own lowest point, the median adopts whichever level holds the majority.
// The family is chosen FIRST (CLIP_GROUND_CEIL drops hovering/upside-down clips, CLIP_GROUND_TOL drops clips far
// below the authored floor), then the percentile is taken INSIDE it; the full rationale, with the measured lists,
// is at the GU call site below ("case-level GU ground REFERENCE per anchor").
const CLIP_GROUND_TOL = caseJson.clipGroundTol ?? 0.50;    // metres, case option (grounded cluster spans up to 0.423 m on em032_00; aerial cluster is >= 3.4 m lower)
const CLIP_GROUND_CEIL = caseJson.clipGroundCeil ?? 1.00;  // metres above the authored floor (Y=0): an upright clip whose foot min exceeds this is hovering in the air, not standing on the floor
const CLUSTER_RADIUS = 0.15;   // metres: per-clip minima further than this from the family's low percentile are other clips
const groundRefOf = mins => {
  if (!mins.length) return null;
  const grounded = mins.filter(m => m <= CLIP_GROUND_CEIL);
  if (!grounded.length) return Math.min(...mins);
  const band = grounded.filter(m => m >= -CLIP_GROUND_TOL);
  const src = band.length ? band : grounded;
  const sorted = src.slice().sort((x, y) => x - y);
  const at = (src.length - 1) * 0.2, lo = Math.floor(at), hi = Math.ceil(at);
  const p20 = sorted[lo] + (sorted[hi] - sorted[lo]) * (at - lo);
  const members = src.filter(v => Math.abs(v - p20) <= CLUSTER_RADIUS);
  if (!members.length) return NaN;   // scattered list: no standing family. The caller falls back to the bind; 0 would be a lie.
  return members.reduce((a, b) => a + b, 0) / members.length;
};
// legLenHost / hostFootPlane / groundHost are built after the IK table: they need the support bones (see v7d).
// Foot plane, PER BONE (v7: one per IK pair target; the two-leg hosts read exactly the v6 numbers). The per-list
// skeleton bind is NOT a reliable ground: em005_00_07's bind is a low pose (Cog.t -0.570, foot plane -3.603 m) while
// its clips stand at +0.23..+0.37. Take the standing plane from the list's own clips: per slot the lowest FK height
// of that bone, then the GROUND LEVEL of those per-clip minima (`groundRefOf`, v8; a lower median before v8).
// v7: the foot plane may come from a DIFFERENT list (`host.planeMotlist`). The newstate stage appends new slots to
// the list the motions stage already retargeted, so the plane must be measured on the vanilla clone (the retargeted
// list's own clips are partly GU). Everything else still reads/writes `host.motlist`.
const PLANE = (() => {
  const p0 = HOST.planeMotlist ?? null;
  if (!p0) return { model, pb, skl: SKL, path: HOST.motlist, list: path.basename(HOST.motlist), field: 'host.motlist' };
  const buf = SOURCE_BIND ? readPinnedFile(p0, 1784816, '7512ca99e5b86ec21ac449797304ec117c049a8f56bb11d23fff795fbc7d899f', 2 * 1024 * 1024, 'unchanged source-bind quality plane list') : fs.readFileSync(p0);
  const pm = parseMotlistModel(buf), pp = parseMotlist(buf);
  const skl = boneList(pm.payloads[0]);
  if (!skl) throw new Error(`${p0}: payload 0 carries no bone list`);
  if (skl.count !== sourceSkeletonCount) throw new Error(`${p0}: plane list has ${skl.count} bones, original host list ${sourceSkeletonCount}`);
  if (SOURCE_BIND) sourceBind.inputs.planeMotlist = { path: p0, bytes: buf.length, sha256: digest(buf) };
  return { model: pm, pb: pp, skl, path: p0, list: path.basename(p0), field: 'host.planeMotlist' };
})();
const planeOfBone = (() => {
  const cache = new Map();
  const med = a => { if (!a.length) return null; const b = a.slice().sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; };
  return bone => {
    if (!bone) return { plane: null, clips: 0, median: null, groundRef: null, fallback: 'no support bone' };
    if (!cache.has(bone)) {
      const mins = [];
      if (listBone.has(bone)) for (let i = 0; i < PLANE.pb.entries.length; i += 1) {
        const k = PLANE.model.entries[i], mot = PLANE.model.payloads[k];
        if (!mot || mot.kind !== 'mot') continue;
        const rn = new Map();
        for (const row of mot.rows) { const b = PLANE.skl.bones.find(x => x.hash === row.hash); if (b) rn.set(b.name, row); }
        const at = makeFK(rn, null, SOURCE_BIND ? originalListBone : listBone), frames = Math.round(mot.frames);
        let mn = Infinity;
        for (let f = 0; f <= frames; f += 1) mn = Math.min(mn, at(f).p(bone)[1]);   // v7e E1: every frame (the 4th-frame sample put the plane 2-70 mm too high)
        if (Number.isFinite(mn)) mins.push(mn);
      }
      // v8 GroundPlaneLowEdge: the plane is the GROUND LEVEL of the per-clip minima (`groundRefOf`), not their
      // median (`sorted[floor(n/2)]`, still computed above); the median is REPORTED next to it so a two-level list -
      // where the two disagree by metres - is visible per pair in result.json instead of being re-derived from the
      // file. `fallback` records why a side has no plane (empty list, or NaN from a scattered list); the caller then
      // uses the list bind - never 0 (the `guGroundFor` fallback) and never this median.
      const ground = mins.length ? groundRefOf(mins) : null;
      cache.set(bone, { mins, median: med(mins), groundRef: Number.isFinite(ground) ? ground : null });
    }
    const c = cache.get(bone);
    return { plane: c.groundRef, clips: c.mins.length, median: c.median, groundRef: c.groundRef,
      fallback: c.groundRef !== null ? null
        : c.mins.length
          ? 'groundRefOf returned NaN: no per-clip minimum within CLUSTER_RADIUS of the list\'s 20th percentile (scattered minima, no standing family)'
          : 'no clip of the plane list yielded a finite minimum of this bone' };
  };
})();


// ---- IK effectors (v7: N pairs, side from the bone name prefix) -----------------------------
// Case `ik` = [[effector, target], ...] or [{effector, target}, ...]. The side is `L`/`R` from the effector's name
// prefix (v6 derived it from the pair index, which misattributes a 3rd/4th effector to R). A pair that cannot be
// written (missing bone, effector not a Root leaf) is skipped and reported; the case still runs.
const ikSpec = (caseJson.ik ?? [['L_Leg_IK2', 'L_Foot_00'], ['R_Leg_IK2', 'R_Foot_00']])
  .map(e => (Array.isArray(e) ? { effector: e[0], target: e[1] } : { effector: e?.effector, target: e?.target }));
const sideOfName = n => (typeof n === 'string' ? (n.startsWith('L_') ? 'L' : n.startsWith('R_') ? 'R' : null) : null);
// the limb root of a target: climb while the parent shares the side prefix (L_Foot_00 -> .. -> L_Leg_00;
// L_Finger_00 -> L_Hand_00 -> L_Arm_03 -> .. -> L_Arm_00). The reach gate sums the chain up to it.
const limbRootOf = n => {
  const side = sideOfName(n);
  let cur = n;
  for (let i = 0; i < 64; i += 1) {
    const p = parentOf.get(cur);
    if (!p || sideOfName(p) !== side) return cur;
    cur = p;
  }
  return cur;
};
const chainReachOf = n => { // sum of every segment from the bone up to (excluding) its limb root, list skeleton
  const root = limbRootOf(n);
  let s = 0, cur = n, guard = 0;
  while (cur && cur !== root && guard < 64) { const b = listBone.get(cur); if (!b) return null; s += len3(b.t); cur = parentOf.get(cur); guard += 1; }
  return cur === root ? s : null;
};
const ikSkipped = [];
const IK = [];                     // [{effector, target, side, root, reach, anchor, guBone, followFk, plane}]
for (const s of ikSpec) {
  const t = s.effector, tg = s.target;
  if (!t || !tg) { ikSkipped.push({ effector: t ?? null, target: tg ?? null, reason: 'malformed ik entry' }); continue; }
  if (!listBone.has(t)) { ikSkipped.push({ effector: t, target: tg, reason: `${t} not in the list skeleton` }); continue; }
  if (!listBone.has(tg)) { ikSkipped.push({ effector: t, target: tg, reason: `${tg} not in the list skeleton` }); continue; }
  const par = parentOf.get(t), kids = childOrder.get(t) ?? [];
  if (par !== 'Root') { ikSkipped.push({ effector: t, target: tg, reason: `effector parent is ${par}, not Root` }); continue; }
  if (kids.length) { ikSkipped.push({ effector: t, target: tg, reason: `effector has children ${kids.join(',')}` }); continue; }
  IK.push({ effector: t, target: tg, side: sideOfName(t) ?? sideOfName(tg), root: limbRootOf(tg), reach: chainReachOf(tg), guBone: -1, anchor: null, followFk: false, plane: null });
}
if (!IK.length) {
  // v7d: nothing to write (em066_00_22: the list skeleton has none of the four effectors) - the case still runs, the
  // skipped pairs are reported, the file is re-written only where a pair is written.
  const msg = `${HOST.motlist}: no usable IK effector pair in the case (${ikSkipped.length} skipped) - running with 0 pairs`;
  console.error(msg); notes.push(msg);
}
const IK_PAIRS = IK.map(p => [p.effector, p.target]);
// v7d: the body-plant solve and the foot metrics need a support bone per side. Every v6 host has L/R_Foot_00; em060_00's
// 36-bone skeleton has none (its foot IK targets L/R_Leg_03), which used to crash on bindP(undefined). Fall back to the
// leg pair's own target, then to L/R_Leg_03.
const supportBoneOf = side => {
  if (listBone.has(`${side}_Foot_00`)) return `${side}_Foot_00`;
  const q = IK.find(x => x.side === side && /_(?:Foot|Leg)_/.test(x.target));
  if (q) return q.target;
  return listBone.has(`${side}_Leg_03`) ? `${side}_Leg_03` : null;
};
const supBone = { L: supportBoneOf('L'), R: supportBoneOf('R') };
const legLenHost = (() => {
  const b = supBone.L ?? supBone.R;
  return b && bindP(b) ? Math.hypot(...sub3(bindP('Cog'), bindP(b))) : Math.max(1e-3, Math.abs(bindP('Cog')?.[1] ?? 1));
})();
const hostFootPlane = (() => {
  // The reference and the measured height are the SAME bone: both sides of every foot comparison - the body-plant
  // solve (`groundHost[side] - build.worldP.get(supBone[side])`), the gate (`geomGates`), the metrics loop and the
  // reported `series.host.footL/footR` - read `supBone[side]`, and the plane is `planeOfBone(supBone[side])`, never
  // `planeOfBone('<side>_Foot_00')`. That matters exactly when `supportBoneOf` takes its fallback and the support
  // bone is the ANKLE (`L/R_Leg_03`, em060_00's 36-bone skeleton) instead of the foot: the other option - building
  // the plane on `Foot_00` and subtracting the ankle's bind offset - is only exact in the bind pose, because the
  // ankle-to-sole vector rotates with the foot every frame while these numbers are per-clip MINIMA of a moving FK
  // height (the offset that would have to be subtracted is different at each clip's minimum). So the plane is
  // measured on the support bone itself; `bone: supBone` below records which bone that was, and the fallback cases
  // are visible per pair in `hostFootPlane.bone`.
  // v8 GroundPlaneLowEdge: the host plane is the GROUND LEVEL of this list's own per-clip minima (`groundRefOf`) -
  // the same statistic the GU reference uses, because both answer "where does the standing family stand". Until v8
  // it was this list's lower median, which is right only when the list has ONE standing level: em012_00_04 has 33
  // wall/climb clips at ~17.8 m against 4 ground clips at ~0.26 m, the median landed on the wall and the body-plant
  // solve lifted five appended ground clips by 14.3-16.7 m (ScaleAnomaly A1; the same 17.799
  // plane already lifted the motions stage's own ground REPLACE slots 4:1/4:13/4:15).
  // The old median is still REPORTED beside the plane (`median`), and a shift beyond one leg length is a named soft
  // gate (`feetPlaneShift`, `planeShiftGate`), so a two-level list is visible in result.json rather than silent.
  // A side whose ground reference cannot be formed - empty list, or a scattered list where no minimum is within
  // CLUSTER_RADIUS of the 20th percentile (groundRefOf returns NaN) - falls back to the list BIND (`bind`), exactly
  // as the old `plane ?? bind` did, and `fallback` records which side and why. It must never become 0 (the
  // `guGroundFor` fallback) and must not silently reuse the median this change rejected.
  const L = planeOfBone(supBone.L), R = planeOfBone(supBone.R);
  const bind = { L: supBone.L ? bindP(supBone.L)?.[1] ?? 0 : 0, R: supBone.R ? bindP(supBone.R)?.[1] ?? 0 : 0 };
  const sideOf = (p, s) => ({ plane: p.plane ?? bind[s], groundRef: p.groundRef, median: p.median, clips: p.clips,
    bind: bind[s], bone: supBone[s], fallback: p.plane === null ? p.fallback : null });
  const sides = { L: sideOf(L, 'L'), R: sideOf(R, 'R') };
  const fallback = { L: sides.L.fallback, R: sides.R.fallback };
  for (const s of ['L', 'R']) if (fallback[s]) {
    const msg = `host foot plane ${s} (${sides[s].bone ?? 'no support bone'}, ${sides[s].clips} clip(s) of ${PLANE.path}) `
      + `falls back to the list bind ${bind[s].toFixed(3)} m: ${fallback[s]}`;
    console.error(msg); notes.push(msg);
  }
  // RX_PLANE_TEST_OFFSET: the must-fail control for `feetPlaneShiftHard`, the same idea as `seamTestOffset`. It moves
  // the measured plane, so the body-plant solve has to move the body by that much; a value above three leg lengths must
  // print feetPlaneShiftHard FAIL. Without this the HARD tier could never be exercised on the current corpus (today's
  // solve stays under 0.4x on every tree measured), and an untested gate is not a gate.
  const planeTest = Number(process.env.RX_PLANE_TEST_OFFSET ?? 0);
  if (Number.isFinite(planeTest) && planeTest !== 0) {
    for (const s of ['L', 'R']) sides[s].plane += planeTest;
    console.error(`[plane-test] host foot plane shifted by ${planeTest} m (must-fail control for feetPlaneShiftHard)`);
  }
  return { L: sides.L.plane, R: sides.R.plane, bind, clips: L.clips || R.clips, bone: supBone,
    median: { L: sides.L.median, R: sides.R.median }, groundRef: { L: sides.L.groundRef, R: sides.R.groundRef },
    fallback: fallback.L || fallback.R ? fallback : null,
    source: 'ground level of the SUPPORT bone over this list\'s clips: groundRefOf = mean of the per-clip minima within CLUSTER_RADIUS of their 20th percentile (low edge of the standing family), same bone as the measurement; falls back to the list bind when no standing family exists' };
})();
const groundHost = { L: hostFootPlane.L, R: hostFootPlane.R };

// ---- foot scan: mask-free ground clearance of a list's slots (FootScan, 2026-11-10) ------------
// `--foot-scan <motlist>` answers, for ANY slot of an installed list, how far its foot bones stay above the ground with
// NO GU source motion - which is exactly what `--measure` cannot do, because its gates need the donor's contact mask
// (`plantedMaskOf` -> `plantRunsFor`) and a retail or already-converted slot has neither a donor nor a mask.
//   * The reported number is `minFootAbovePlane` = the MINIMUM over EVERY frame (0..frames inclusive, the range
//     `planeOfBone` samples) of `supBone[side] Y - groundHost[side]`, with that side's maximum and the frame of the
//     minimum beside it. It is NOT the `footDeviation` gate: the gate asks "on the frames the donor PLANTS this foot,
//     is the foot within `gates.footDev` of the plane", so a clip can hover a metre and still pass. `minFootAbovePlane`
//     is a lower bound on how far the clip floats and must never be quoted as `footDeviation` or as a pass.
//   * So a row also prints the gate's own quantity beside its verdict: `footDeviation` = max |support-bone Y -
//     hostFootPlane[side]| over the frames THIS clip plants that foot, and `feetGate` = PASS/FAIL against
//     `--foot-dev` (default 0.05 m = `feetFk`'s `gates.footDev`). The mask cannot be the donor's - there is no donor
//     here - so a frame counts as self-planted when its height is within `FOOT_SCAN_PLANT_BAND` (0.02 m, the band
//     `geomGates` uses for its own plant test) of that side's own minimum. Read `footGateNote`: this number is a LOWER
//     bound on a retarget run's `metrics.footDeviation`, because the donor plants the foot on frames this clip may hold
//     high (a clip that hovers 1.2 m and touches the plane on one frame reads near 0.04 here and 1.2 at the gate).
//   * The plane is `hostFootPlane`/`groundHost` - the very numbers the writer, the body-plant solve and the gates read -
//     derived by `planeOfBone` on the case's plane list (`host.planeMotlist`, else `host.motlist`): per clip of that
//     list the lowest FK height of the SAME support bone (`supBone[side]` = `L/R_Foot_00` wherever the skeleton has
//     it), then `groundRefOf` over those per-clip minima (low edge of the standing family). Mask-free by construction
//     - it is one bone's own minima, no donor and no contact test - which is why the scan needs no GU pairing.
//     `plane.detail` carries the per-side statistic, the clip count and the bind fallback reason, so the reported
//     height is reproducible without re-deriving the plane.
//   * The pose is `makeFK` on the scanned payload's own rows: the same FK `planeOfBone` and `geomGates` use, so a scan
//     and a gate can never disagree about the same clip (one FK implementation, one `decodeBlockX`).
//   * The scanned list must carry the CASE list's skeleton, because `makeFK` closes over the case's
//     `listBone`/`parentOf`/`order`: a foreign skeleton would make every bone read its bind and every height the rest
//     pose. Checked on bone name/hash/parent of every bone, not just the count.
//   * `makeFK` silently falls back to the bind for a row whose curve does not decode, which would FAKE a measurement,
//     so each slot reports `undecodedChainRows` (bones of the foot chain whose ch0/ch1 row did not decode) and
//     `scaleRowsChain` (ch2 scale, ignored by this FK exactly as by the gates).
// `--slots 3,92,95` restricts the table to those slotIds and is STRICT: a requested id that is not in the scanned file
// (or is not a number) is an error - stderr names every missing id and the exit code is 2 - instead of the empty table
// with exit 0 that an unknown id used to produce. `--frames` adds per-frame series to each side (`series` = the
// height above the plane, `seriesXZ` = world X/Z, `seriesFootHorizBody` = the world-horizontal foot-to-Cog offset
// decomposed in the Cog's own axes, a diagnostic - see the note at the push site); all three are frame-aligned
// (length `samples`, `null` on a frame whose FK height is not finite).
// Nothing is written: the JSON goes to stdout, as `--measure`.
if (FOOT_SCAN) {
  const sbuf = fs.readFileSync(FOOT_SCAN);
  const sha256 = crypto.createHash('sha256').update(sbuf).digest('hex');
  const sModel = parseMotlistModel(sbuf), sList = parseMotlist(sbuf);
  const sSkl = boneList(sModel.payloads[0]);
  if (!sSkl) throw new Error(`${FOOT_SCAN}: payload 0 carries no bone list`);
  if (sSkl.count !== SKL.count) throw new Error(`${FOOT_SCAN}: ${sSkl.count} bones, the case list ${HOST.motlist} has ${SKL.count} - the scan FK is built on the case list's skeleton`);
  // Identity of the skeleton = name, hash and PARENT NAME per position. `parent`/`rec`/`child`/`sibling` are FILE
  // OFFSETS (they legitimately differ between two files of the same skeleton - measured: the deployed 83-slot list and
  // its 78-slot vanilla carry the same 144 names/hashes and 143 differing record offsets), so comparing them would
  // reject every legitimately re-written list.
  const parName = (skl, b) => (b.parent ? (skl.bones.find(x => x.rec === b.parent)?.name ?? '?') : null);
  const sklDiff = SKL.bones.filter((b, i) => {
    const c = sSkl.bones[i];
    return !c || c.name !== b.name || c.hash !== b.hash || parName(sSkl, c) !== parName(SKL, b);
  }).map(b => b.name);
  if (sklDiff.length) throw new Error(`${FOOT_SCAN}: skeleton differs from ${HOST.motlist} on ${sklDiff.length} bone(s) (${sklDiff.slice(0, 8).join(',')}) - wrong list for this case`);
  const onlySlotsFlag = argv.includes('--slots');   // `argOf` returns undefined for a flag with no value, so presence is checked separately
  const onlySlotsArg = argOf('--slots');
  const FRAMES_OUT = argv.includes('--frames');   // opt-in: add a per-frame series to each side's result
  // `--slots` is a REQUEST, so it is validated against the file rather than silently intersected with it: an id the
  // file does not carry (or a token that is not a number) used to leave an empty table and exit 0, which reads like
  // "this slot is clean". Every bad id is named on stderr and the run stops before any measurement.
  const onlySlotsReq = !onlySlotsFlag ? null : String(onlySlotsArg ?? '').split(',').map(x => x.trim()).filter(x => x !== '');
  const onlySlots = onlySlotsReq ? new Set(onlySlotsReq.map(Number)) : null;
  if (onlySlotsReq) {
    const inFile = new Set(sList.entries.map(e => e.slotId));
    const bad = onlySlotsReq.filter(x => !Number.isFinite(Number(x)) || !inFile.has(Number(x)));
    if (!onlySlotsReq.length) {
      console.error(`${FOOT_SCAN}: --slots was given no slotId - nothing to scan (omit --slots to scan the whole list)`);
      process.exit(2);
    }
    if (bad.length) {
      console.error(`${FOOT_SCAN}: --slots asked for ${onlySlotsReq.length} slotId(s); ${bad.length} not in this file: ${bad.join(',')}`);
      console.error(`  slotIds present (${inFile.size}): ${[...inFile].join(',')}`);
      process.exit(2);
    }
  }
  const chain = new Set();   // Root..foot for both sides: the bones whose rows this measurement depends on
  for (const side of ['L', 'R']) for (let n = supBone[side]; n; n = parentOf.get(n)) chain.add(n);
  const rd4 = x => (Number.isFinite(x) ? +x.toFixed(4) : null);
  // The limit `feetGate` compares against and the band of its self-plant mask (see the block comment above). The
  // default 0.05 m is the same bound `feetFk` uses (`const T = { ... footDev: 0.05 ... }` further down); `--foot-dev`
  // exists so the verdict can be shown to be a FUNCTION of the measurement and the threshold - the same file with a
  // limit under its own deviation flips to FAIL - without rebuilding or editing a case. A flag with no value is an
  // error, not a silent default: `argOf` returns `undefined` when the flag is the last argument.
  const FOOT_DEV_LIMIT = (() => {
    const a = argOf('--foot-dev');
    if (a === null) return 0.05;
    const v = Number(a);
    if (a === undefined || !Number.isFinite(v) || v < 0) {
      console.error(`${FOOT_SCAN}: --foot-dev needs a non-negative number of metres, got "${a}"`);
      process.exit(2);
    }
    return v;
  })();
  const FOOT_SCAN_PLANT_BAND = 0.02;   // metres; `geomGates` judges planted frames with this same 0.02 band
  // The verdict token carries the mask it was measured on, so a ROW-LEVEL consumer (a `--slots` pipe, another agent,
  // a live-plan criterion) cannot read an unqualified PASS and mistake it for a retarget run's `metrics.feetGate`,
  // which is scored on the GU DONOR's planted frames. Same conflation as `minFootAbovePlane` vs `footDeviation`,
  // one level down. `summary.feetGate` counts by prefix, so the tag is additive.
  const FOOT_GATE_TAG = '(selfMask)';
  const slots = [];
  for (let si = 0; si < sList.entries.length; si += 1) {
    const ent = sList.entries[si];
    if (onlySlots && !onlySlots.has(ent.slotId)) continue;
    const k = sModel.entries[si], mot = sModel.payloads[k];
    const base = { slotId: ent.slotId, slotIndex: si, payload: k };
    if (!mot || mot.kind !== 'mot') { slots.push({ ...base, status: `payload ${k} is not a mot` }); continue; }
    const frames = Math.round(mot.frames);
    const rn = new Map();
    for (const row of mot.rows) { const b = sSkl.bones.find(x => x.hash === row.hash); if (b) rn.set(b.name, row); }
    const undecoded = [], scaleRows = [];
    for (const [n, row] of rn) {
      if (!chain.has(n)) continue;
      for (const blk of row.blocks) {
        if (blk.ch === 2) { if (!scaleRows.includes(n)) scaleRows.push(n); continue; }
        if (blk.ch !== 0 && blk.ch !== 1) continue;
        if (decodeBlockX(blk) === null && !undecoded.includes(n)) undecoded.push(n);
      }
    }
    const at = makeFK(rn);
    const st = { L: { min: Infinity, max: -Infinity, atFrame: null, minY: null, vals: [] }, R: { min: Infinity, max: -Infinity, atFrame: null, minY: null, vals: [] } };
    let nan = 0;
    for (let f = 0; f <= frames; f += 1) {
      const w = at(f);
      for (const side of ['L', 'R']) {
        const nm = supBone[side];
        if (!nm) continue;
        const y = w.p(nm)[1];
        if (!Number.isFinite(y)) {
          // Frame alignment: `series[f]` must be frame `f` and every series must be `samples` long, so a frame with no
          // finite FK height pushes `null` instead of being skipped - skipping shifted every later entry by one frame.
          // `null` is not a measurement, so it never reaches min/max/atFrame (the `continue` runs before `v`).
          nan += 1;
          st[side].vals.push(null);   // same alignment as the series: `vals[f]` is frame `f`, null = not measured
          if (FRAMES_OUT) {
            (st[side].series || (st[side].series = [])).push(null);
            (st[side].seriesXZ || (st[side].seriesXZ = [])).push(null);
            (st[side].seriesFootHorizBody || (st[side].seriesFootHorizBody = [])).push(null);
          }
          continue;
        }
        const v = y - groundHost[side];            // > 0 above the plane, < 0 through it
        st[side].vals.push(v);                     // frame-aligned raw height: the foot gate's only input
        if (FRAMES_OUT) {
          (st[side].series || (st[side].series = [])).push(rd4(v));
          const pt = w.p(nm);
          (st[side].seriesXZ || (st[side].seriesXZ = [])).push([rd4(pt[0]), rd4(pt[2])]);
          const cg = w.p('Cog');
          const d = [pt[0] - cg[0], 0, pt[2] - cg[2]];   // world offset, world Y zeroed
          // `seriesFootHorizBody` = that WORLD-HORIZONTAL offset decomposed in the Cog's (possibly pitched/rolled) three
          // axes, with the body-frame Y then dropped. It is NOT the foot offset in the body frame and NOT a 3-D relative
          // position - the true body-frame offset is `qrot(qinv(q), pt-cg)` - and the two differ by the world vertical
          // this projection throws away: on this skeleton 1.15-1.38 m on upright clips, 3.52-3.88 m on pitched clips,
          // where the 2-D pair's norm also collapses to 0.05 of the true horizontal offset so its DIRECTION is noise.
          // Invariant only under a yaw-ONLY turn in which the foot is carried with the body (a planted foot under a
          // turning body does rotate by -yaw in these axes); any pitch or roll breaks it. Diagnostic only.
          // (AUDIT-TOOLS Q3b, 2026-11-10.)
          const local = qrot(qinv(w.q('Cog')), d);
          (st[side].seriesFootHorizBody || (st[side].seriesFootHorizBody = [])).push([rd4(local[0]), rd4(local[2])]);
        }
        if (v < st[side].min) { st[side].min = v; st[side].atFrame = f; st[side].minY = y; }
        if (v > st[side].max) st[side].max = v;
      }
    }
    // `--frames` must not change the SHAPE of a side's record: a side with no support bone, or with no finite height
    // over the clip, still carries the three series keys (empty arrays when nothing was sampled) so a consumer can
    // index them unconditionally instead of crashing on `undefined`.
    const seriesKeys = s => (FRAMES_OUT ? { series: s.series ?? [], seriesXZ: s.seriesXZ ?? [], seriesFootHorizBody: s.seriesFootHorizBody ?? [] } : {});
    // The foot gate's own quantity, `footDeviation` = max |height| over the frames this foot is PLANTED, on the SELF
    // mask described in the block comment (no donor here, so `plantedMaskOf` cannot be used). The verdict is computed
    // from that measured number and `FOOT_DEV_LIMIT`; a `null` frame is not a measurement and never a planted frame
    // (`Number.isFinite` first - `null <= x` coerces to 0, which would read as a perfect plant), and a side with no
    // plant at all is NOT MEASURED, never PASS (`slot-verdict.mjs`'s three-valued rule).
    const footGateOf = s => {
      let dev = -Infinity, at = null, planted = 0;
      for (let f = 0; f < s.vals.length; f += 1) {
        const v = s.vals[f];
        if (!Number.isFinite(v) || !(v <= s.min + FOOT_SCAN_PLANT_BAND)) continue;
        planted += 1;
        const a = Math.abs(v);
        if (a > dev) { dev = a; at = f; }
      }
      return at === null
        ? { footDeviation: null, footDeviationFrame: null, footPlantedFrames: 0, feetGate: NOT_MEASURED }
        : { footDeviation: rd4(dev), footDeviationFrame: at, footPlantedFrames: planted, feetGate: (dev <= FOOT_DEV_LIMIT ? 'PASS' : 'FAIL') + FOOT_GATE_TAG };
    };
    const fin = side => {
      const s = st[side], nm = supBone[side];
      if (!nm) return { bone: null, minAbovePlane: null, maxAbovePlane: null, atFrame: null, minFootY: null, plane: null, note: 'no support bone for this side', ...footGateOf(s), ...seriesKeys(s) };
      if (!Number.isFinite(s.min)) return { bone: nm, minAbovePlane: null, maxAbovePlane: null, atFrame: null, minFootY: null, plane: rd4(groundHost[side]), note: 'no finite FK height over the clip', ...footGateOf(s), ...seriesKeys(s) };
      return { bone: nm, minAbovePlane: rd4(s.min), maxAbovePlane: rd4(s.max), atFrame: s.atFrame, minFootY: rd4(s.minY), plane: rd4(groundHost[side]), ...footGateOf(s), ...seriesKeys(s) };
    };
    const L = fin('L'), R = fin('R');
    const bySide = [['L', L], ['R', R]].filter(([, x]) => x.minAbovePlane !== null)
      .sort((a, b) => a[1].minAbovePlane - b[1].minAbovePlane);
    const win = bySide[0] ?? null;
    // Slot verdict = the worse foot (one bad foot fails the clip; the limit is the same for both sides, so the larger
    // deviation decides). NOT MEASURED only when neither side could be measured.
    const gated = [['L', L], ['R', R]].filter(([, x]) => x.feetGate !== NOT_MEASURED);
    const gWorst = gated.slice().sort((a, b) => b[1].footDeviation - a[1].footDeviation)[0] ?? null;
    slots.push({ ...base, frames, samples: frames + 1, framesRaw: mot.frames,
      sharedWithSlots: sList.entries.filter((x, j) => sModel.entries[j] === k && x.slotId !== ent.slotId).map(x => x.slotId),
      L, R,
      minFootAbovePlane: win ? win[1].minAbovePlane : null, minSide: win ? win[0] : null, minAtFrame: win ? win[1].atFrame : null,
      // the gate, at the slot level: the quantity `feetFk` compares and the worst side's verdict. NOT `minFootAbovePlane`
      // (all frames, minimum) and NOT a retarget run's `metrics.footDeviation` (donor mask) - see `footGateNote`.
      footDeviation: gWorst ? gWorst[1].footDeviation : null,
      footDeviationAt: gWorst ? { side: gWorst[0], frame: gWorst[1].footDeviationFrame } : null,
      footPlantedFrames: { L: L.footPlantedFrames, R: R.footPlantedFrames },
      feetGate: gated.length ? (gated.some(([, x]) => x.feetGate.startsWith('FAIL')) ? 'FAIL' : 'PASS') + FOOT_GATE_TAG : NOT_MEASURED,
      undecodedChainRows: undecoded.sort(), scaleRowsChain: scaleRows.slice().sort(), nan });
  }
  const measured = slots.filter(s => s.minFootAbovePlane !== null && s.minFootAbovePlane !== undefined);
  const ranked = measured.slice().sort((a, b) => a.minFootAbovePlane - b.minFootAbovePlane);
  const HOVER_BAND = 0.10;   // reporting band only ("the lowest foot never comes within 10 cm of the plane"), not a gate
  const others = sList.entries.filter(e => !onlySlots || onlySlots.has(e.slotId));
  const out = {
    mode: 'foot-scan', file: FOOT_SCAN, sha256,
    guSource,
    case: CASE, caseName: caseJson.name,
    skeleton: { source: HOST.motlist, bones: SKL.count, checkedAgainst: FOOT_SCAN },
    plane: {
      L: rd4(hostFootPlane.L), R: rd4(hostFootPlane.R), bone: hostFootPlane.bone,
      list: PLANE.path, field: PLANE.field, listSlots: PLANE.pb.entries.length,
      detail: { L: planeOfBone(supBone.L), R: planeOfBone(supBone.R) },
      median: hostFootPlane.median, groundRef: hostFootPlane.groundRef, bind: hostFootPlane.bind,
      fallback: hostFootPlane.fallback, derivation: hostFootPlane.source,
    },
    summary: {
      slotsListed: others.length, slotsMeasured: measured.length,
      slotsNotMeasured: slots.length - measured.length,
      slotsInFile: sList.entries.length,
      lowestMinFootAbovePlane: ranked.length ? ranked[0].minFootAbovePlane : null,
      lowestAt: ranked.length ? { slotId: ranked[0].slotId, side: ranked[0].minSide, frame: ranked[0].minAtFrame } : null,
      highestMinFootAbovePlane: ranked.length ? ranked.at(-1).minFootAbovePlane : null,
      highestAt: ranked.length ? ranked.at(-1).slotId : null,
      hoverBand: HOVER_BAND,
      hoveringSlots: measured.filter(s => s.minFootAbovePlane > HOVER_BAND).map(s => `${s.slotId}:${s.minFootAbovePlane}`),
      // the gate verdict per slot (worst foot), so a reader never has to infer a pass from a clearance minimum.
      // Counted by PREFIX because each token names its mask (`PASS(selfMask)`); see `FOOT_GATE_TAG`.
      feetGate: {
        pass: slots.filter(s => s.feetGate.startsWith('PASS')).length,
        fail: slots.filter(s => s.feetGate.startsWith('FAIL')).length,
        notMeasured: slots.filter(s => s.feetGate === NOT_MEASURED).length,
        mask: 'self',
        tag: FOOT_GATE_TAG,
        caution: 'PASS(selfMask) is a LOWER bound on a retarget run metrics.feetGate: this mask plants a foot when it is within plantBand of its own per-clip minimum, while a retarget run plants it where the GU DONOR plants it. Never compare the two tokens directly.',
      },
    },
    footGate: {
      rule: 'feetGate = footDeviation <= limit; footDeviation = max |support-bone Y - hostFootPlane[side]| over the frames this clip plants that foot, worst side',
      limit: FOOT_DEV_LIMIT, limitDefault: 0.05, limitFrom: argOf('--foot-dev') === null ? 'default' : '--foot-dev',
      plantBand: FOOT_SCAN_PLANT_BAND, mask: 'self',
    },
    metricNote: 'minFootAbovePlane = min over EVERY frame of (support-bone Y - hostFootPlane[side]); the frame range is 0..frames like planeOfBone. NOT the footDeviation gate (which is scored on the frames the donor PLANTS the foot, 0.05 m limit) and NOT a pass/fail.',
    footGateNote: 'feetGate/footDeviation are measured here on a SELF plant mask: a frame counts as planted when that foot is within plantBand of its own minimum over this clip (the 0.02 m band geomGates uses). It is the same statistic feetFk compares, on a mask a donorless clip can supply - and it is a LOWER bound on a retarget run metrics.footDeviation, which takes the same max over the frames the GU DONOR plants (plantedMaskOf): a clip that hovers 1.2 m and touches the plane on one frame reads near 0.04 here and 1.2 there. Neither number is minFootAbovePlane (minimum over every frame). NOT MEASURED means no frame could be planted or no finite FK height: it is not a pass.',
    slots,
  };
  console.log(JSON.stringify(out, null, 1));
  process.exit(0);
}
const ikBindInfo = [];
for (const p of IK) {
  // Vanilla hosts do NOT put the effector on the foot (the IK is a correction term there); the port writes
  // goal = FK foot (retarget4 v4 / FootPinScan), so the bind distance is reported, not enforced.
  ikBindInfo.push({ effector: p.effector, foot: p.target, side: p.side, root: p.root, reach: p.reach === null ? null : +p.reach.toFixed(4),
    effectorInMesh: H.riseIndex.has(p.effector), footInMesh: H.riseIndex.has(p.target),
    bindDistList: +len3(sub3(bindP(p.effector), bindP(p.target))).toFixed(4) });
}
function ikGap(worldAt, frames) {
  let max = 0, frame = -1;
  for (let f = 0; f < frames; f += 1) {
    const w = worldAt(f); let g = 0;
    for (const [t, s] of IK_PAIRS) g = Math.max(g, len3(sub3(w.p(t), w.p(s))));
    if (g > max) { max = g; frame = f; }
  }
  return { max, frame };
}

// ---- GU source series for one motion --------------------------------------------------------
const guFootIdx = n => guToRise.indexOf(n);
// The GU-side anchor of a target is the GU bone that drives the host target bone (for a foot: L_Foot_00 =
// the jmap IK chain target, rise-mot-ik-all.tsv). Rules, in order (v7):
//   1. direct - a bonemap row names the target;
//   2. nearest mapped DESCENDANT of the target in the host hierarchy (a bonemap that routes the GU foot to a host
//      TOE: em008_00 on em107_00 has GU 80/81 -> L_Foot_04 / L_Foot_08 and no row names L_Foot_00);
//   3. nearest mapped ANCESTOR of the target (em022_00 on em023_00: the legs map to L_Leg_00..L_Leg_03, the leg IK
//      target L_Leg_03 IS mapped but nothing below it is);
//   4. none - the pair has no GU source and its target follows the FK every frame (`follow-fk`).
function guAnchorFor(hostBone) {
  if (!hostBone) return null;
  const direct = guFootIdx(hostBone);
  if (direct >= 0) return { idx: direct, how: 'direct' };
  const cands = [];
  guToRise.forEach((n, i) => {
    if (!n || !listBone.has(n)) return;
    let p = parentOf.get(n), steps = 0;
    while (p && steps < 64) { steps += 1; if (p === hostBone) { cands.push({ idx: i, name: n, steps }); break; } p = parentOf.get(p); }
  });
  cands.sort((a, b) => a.steps - b.steps || a.idx - b.idx);
  if (cands.length) return { idx: cands[0].idx, how: `descendant ${cands[0].name} (${cands[0].steps} below ${hostBone})` };
  let anc = parentOf.get(hostBone), steps = 0;
  while (anc && steps < 64) {
    steps += 1;
    const i = guFootIdx(anc);
    if (i >= 0) return { idx: i, how: `ancestor ${anc} (${steps} above ${hostBone})` };
    anc = parentOf.get(anc);
  }
  return null;
}
const guCog = 0;
// v7: the head measurement bone is a case field (default Head_00) and uses a DIRECT bonemap row only - no row for
// it means the head gates are SKIPped and reported, not thrown and not approximated through a neighbour bone.
const headAnchor = guFootIdx(HEAD_BONE) >= 0 ? { idx: guFootIdx(HEAD_BONE), how: 'direct' } : null;
const guHead = headAnchor?.idx ?? -1;
// per-pair GU anchor and contact bone (for a Foot target the contact is the target itself; for an ankle/Leg target
// like L_Leg_03 it is the first driven _Foot_ child below it)
const contactBoneOf = target => {
  if (/_Foot_\d+$/.test(target)) return target;
  const feet = [];
  const walk = (n, d) => { for (const c of (childOrder.get(n) ?? [])) { if (!drive.has(c)) continue; if (/_Foot_\d+$/.test(c)) feet.push({ c, d: d + 1 }); walk(c, d + 1); } };
  walk(target, 0);
  if (!feet.length) return target;
  feet.sort((a, b) => a.d - b.d || a.c.localeCompare(b.c));
  return feet[0].c;
};
for (const p of IK) {
  p.anchor = guAnchorFor(p.target);
  p.guBone = p.anchor?.idx ?? -1;
  p.followFk = !p.anchor;
  p.contact = contactBoneOf(p.target);
  const anchorC = p.contact && p.contact !== p.target ? guAnchorFor(p.contact) : null;
  p.maskAnchor = anchorC ? anchorC.idx : p.guBone;
}
// The two support feet (the body-plant solve and the foot metrics) keep the v6 rule - L_Foot_00 / R_Foot_00 - with
// one fallback: a bonemap that maps the legs only to L_Leg_03 (em022_00 on em023_00) has no row naming a foot bone,
// so the leg pair's own anchor stands in for it.
const footAnchorOf = side => {
  const a = guAnchorFor(`${side}_Foot_00`);
  if (a) return a;
  const p = IK.find(q => q.side === side && /_(?:Foot|Leg)_/.test(q.target) && q.guBone >= 0);
  return p ? { idx: p.guBone, how: `${p.anchor.how} (leg pair ${p.effector}=>${p.target}; no ${side}_Foot_00 row)` } : null;
};
const anchorL = footAnchorOf('L'), anchorR = footAnchorOf('R');
const guFootL = anchorL?.idx ?? -1, guFootR = anchorR?.idx ?? -1;
const ANCHORS = [...new Set([...IK.flatMap(p => [p.guBone, p.maskAnchor]), guFootL, guFootR, guHead].filter(i => i >= 0))];
console.error(`IK pairs: ${IK.map(p => `${p.effector}=>${p.target} [${p.side ?? '-'}] ${p.anchor ? 'anchor guToRise[' + p.anchor.idx + ']=' + guToRise[p.anchor.idx] + ' (' + p.anchor.how + ')' : 'NO ANCHOR -> follow-fk'}`).join(' | ')}`);
console.error(`head ${HEAD_BONE}: ${guHead >= 0 ? `guToRise[${guHead}]=${guToRise[guHead]} (${headAnchor.how})` : 'no bonemap row -> head gates skipped'};`,
  `feet: L ${guFootL >= 0 ? `guToRise[${guFootL}]=${guToRise[guFootL]} (${anchorL.how})` : 'none'} R ${guFootR >= 0 ? `guToRise[${guFootR}]=${guToRise[guFootR]} (${anchorR.how})` : 'none'}`);
if (ikSkipped.length) console.error(`IK pairs skipped: ${ikSkipped.map(x => `${x.effector}=>${x.target} (${x.reason})`).join(' | ')}`);
const guLegLen = (guFootL >= 0 || guFootR >= 0)
  ? len3(sub3(guRestP[guCog], guRestP[guFootL >= 0 ? guFootL : guFootR])) * SCALE
  : Math.max(1e-3, Math.abs(guRestP[guCog][1]) * SCALE);

const guChin = guFootIdx('Chin_00');
const qAngleDeg = q => 2 * Math.acos(Math.min(1, Math.abs(q[3]))) * 180 / Math.PI;
function guChinDeg(P) {  // jaw opening = angle of the GU Chin_00 world delta from its rest
  if (guChin < 0) return 0;
  return qAngleDeg(qnorm(qmul(P.Wq[guChin], qinv(guRestW[guChin]))));
}
// LMT key codec 13 (missing from MHGU/tools/mhgu/lmt.mjs), decoded from the game code: codec table 0x179110c row
// 13 = {keyLen 4, frameFn 0xb001b8, valueFn 0xaff69c}. frameFn: `ldr r0,[r0]; mov r0,r0,lsr #28` -> the key u32's
// top 4 bits are the frame delta (delta-coded keys, the same frameFn as types 11/12). valueFn: `bfc r0,#14,#18` keeps
// the low 14 bits, `ubfx r2,r0,#14,#14` takes bits 14-27; z = B[2] + A[2]*(low-8)/16368, w = B[3] + A[3]*(high-8)/16368
// (the constant at 0xaff880 is 1/16368 = 0x38802008); x = B[0], y = B[1] come straight from the bounds block, and the
// result is normalised by 1/|q|. v5 had this wrong (12-bit fields, /4095, evenly spaced keys) - see RetargetX.md v6.
function guTrackKeys(buf, t, frameCount) {
  if (t.type !== 13) return trackKeys(buf, t);
  if (!t.byteSize || t.byteSize % 4) return null;
  const A = [0, 1, 2, 3].map(k => buf.readFloatLE(t.boundsOffset + 4 * k));
  const B = [0, 1, 2, 3].map(k => buf.readFloatLE(t.boundsOffset + 16 + 4 * k));
  // Key k sits at the running sum of the deltas of keys 0..k-1 (the last key's own delta is 0), so the delta sum
  // equals frames-1: that invariant is checked in checkGuTracks for every codec, type 13 included.
  const nk = t.byteSize / 4;
  const keys = [];
  let frame = 0;
  for (let k = 0; k < nk; k += 1) {
    const w = buf.readUInt32LE(t.keyOffset + 4 * k);
    const zr = w & 0x3fff, wr = (w >>> 14) & 0x3fff, delta = w >>> 28;
    const q = [B[0], B[1], B[2] + A[2] * (zr - 8) / 16368, B[3] + A[3] * (wr - 8) / 16368];
    const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
    keys.push({ frame, value: q.map(x => x / l) });
    frame += delta;
  }
  return keys;
}
function checkGuTracks(G, m, label) { // hard checks: unsupported codecs / unknown usages are errors, not skips
  let rootRotation = false; const scale = [], rootScale = [];
  for (const t of m.tracks) {
    if (t.bone === 255) {
      if (t.usage === 3) { rootRotation = true; continue; }
      // v7h (LmtUsage5.md): usage 5 = ROOT SCALE (game 0x724e8: usage mod 3 = channel, >= 3 = root). All 212 such tracks
      // in the GU romfs are keyless (byteSize 0) with ref (1,1,1,0) = identity, i.e. inert; accept exactly that and
      // keep refusing a keyed or non-identity root scale (it would need the Rise Root scale channel).
      if (t.usage === 5) {
        const r = t.ref ?? [];
        const ident = [1, 1, 1, 0].every((v, i) => Math.abs((r[i] ?? NaN) - v) < 1e-6);
        if (!t.byteSize && ident) { rootScale.push("identity"); continue; }
        throw new Error(`${label}: bone-0xFF usage 5 (root scale) carries ${t.byteSize ? "keys" : `ref ${JSON.stringify(r)}`}; only the empty identity track is supported`);
      }
      if (t.usage !== 4) throw new Error(`${label}: bone-0xFF track with usage ${t.usage} (3 = root rotation, 4 = root translation, 5 = root scale are known)`);
    } else if (t.usage === 2) { scale.push(t.bone); continue; }         // scale track: ignored, reported
    else if (t.usage !== 0 && t.usage !== 1) throw new Error(`${label}: bone ${t.bone} track with usage ${t.usage} (0/1 rotation/translation, 2 scale expected)`);
    if (!t.byteSize) continue;
    const keys = guTrackKeys(G.buf, t, m.frameCount);
    if (keys === null) throw new Error(`${label}: unsupported LMT codec type ${t.type} on bone ${t.bone} usage ${t.usage}`);
    if (m.frameCount > 1 && keys.at(-1).frame !== m.frameCount - 1) {
      throw new Error(`${label}: codec ${t.type} on bone ${t.bone} key deltas sum to ${keys.at(-1).frame}, expected ${m.frameCount - 1}`);
    }
  }
  return { rootRotation, scale, rootScale };
}
function guFramesFor(pair) {
  const G = getLmt(pair.guLmt);
  const m = G.lmt.motions[pair.guMotion];
  if (!m || !m.tracks.length) throw new Error(`GU lmt ${pair.guLmt} motion ${pair.guMotion} empty`);
  const info = G.info[pair.guMotion] ?? { loop: 0, frames: m.frameCount };
  const chk = checkGuTracks(G, m, `GU lmt ${pair.guLmt} motion ${pair.guMotion}`);
  return { G, m, loop: info.loop, guFrames: m.frameCount, rootRotation: chk.rootRotation, scaleTracks: chk.scale };
}
function guSeries(pair, hostFrames) {
  const { G, m, loop, guFrames, rootRotation, scaleTracks } = guFramesFor(pair);
  let prG = null, prM = null, prTrack = null, prKeys = null, prBase = null;
  if (pair.guRootMotion) {
    prG = getLmt(pair.guRootMotion.guLmt);
    prM = prG.lmt.motions[pair.guRootMotion.guMotion];
    if (!prM) throw new Error(`missing guRootMotion ${pair.guRootMotion.guLmt}:${pair.guRootMotion.guMotion}`);
    prTrack = prM.tracks.find(t => t.bone === 255 && t.usage === 4);
    if (!prTrack) throw new Error(`guRootMotion ${pair.guRootMotion.guLmt}:${pair.guRootMotion.guMotion} has no usage=4 bone=255 track`);
    prKeys = prTrack.byteSize ? guTrackKeys(prG.buf, prTrack, prM.frameCount) : [{ frame: 0, value: prTrack.ref }];
    prBase = sample(prKeys, 0, false).slice(0, 3);
  }
  const yawSegs = Array.isArray(pair.guCodeYaw) && pair.guCodeYaw.length ? pair.guCodeYaw : null;
  const poses = [];
  let yaw = null;
  const out = { guFrames, loop, frames: [], cogY: [], headY: [], footL: [], footR: [], yaw: [], root: [], rootAbs: [], chin: [],
    codeRootQ: [], codeYawRad: [], hasCodeYaw: !!yawSegs,
    anchorY: new Map(ANCHORS.map(i => [i, []])) };
  for (let f = 0; f <= hostFrames; f += 1) {
    const gf = guFrames > 1 ? Math.min(guFrames - 1, (f * (guFrames - 1)) / hostFrames) : 0;
    const P = guPose(G, m, gf);
    if (prKeys) {
      const rf = prM.frameCount > 1 ? Math.min(prM.frameCount - 1, (f * (prM.frameCount - 1)) / Math.max(1, hostFrames)) : 0;
      const prT = sample(prKeys, rf, false);
      const sx = pair.guRootMotion.mirrorX ? -1 : 1;
      P.rootT = P.rootT ? [0, 1, 2].map(c => P.rootT[c] + (c === 0 ? sx : 1) * (prT[c] - prBase[c])) : [sx * prT[0], prT[1], prT[2]];
    }
    let cyaw = 0;
    if (yawSegs) {
      for (const s of yawSegs) {
        const span = Math.max(1e-9, s.f1 - s.f0);
        const frac = gf <= s.f0 ? 0 : gf >= s.f1 ? 1 : (gf - s.f0) / span;
        cyaw += (s.bam / 65536) * 2 * Math.PI * frac;
      }
    }
    out.codeYawRad.push(cyaw);
    out.codeRootQ.push(yawSegs ? [0, Math.sin(cyaw / 2), 0, Math.cos(cyaw / 2)] : [0, 0, 0, 1]);
    poses.push(P);
    const dCog = qmul(P.Wq[guCog], qinv(guRestW[guCog]));
    let h = headingDeg(dCog);
    if (yaw === null) yaw = h; else { while (h - yaw > 180) h -= 360; while (h - yaw < -180) h += 360; }
    yaw = h;
    out.frames.push(gf);
    out.cogY.push(P.Wp[guCog][1] * SCALE);
    out.headY.push(guHead >= 0 ? P.Wp[guHead][1] * SCALE : null);
    out.footL.push(guFootL >= 0 ? P.Wp[guFootL][1] * SCALE : null);
    out.footR.push(guFootR >= 0 ? P.Wp[guFootR][1] * SCALE : null);
    for (const [i, arr] of out.anchorY) arr.push(P.Wp[i][1] * SCALE);
    out.yaw.push(h);
    out.root.push(P.rootT ? P.rootT.slice(0, 3) : null);
    out.chin.push(guChinDeg(P));
    out.rootAbs.push(P.Wp[guCog].slice());
  }
  out.poses = poses; out.G = G; out.m = m; out.rootRotation = rootRotation; out.scaleTracks = scaleTracks;
  out.rootAtLoop = (loop > 0 && loop < guFrames - 1) ? (guPose(G, m, loop).rootT ?? out.root[0])?.slice(0, 3) ?? null : null;
  if (yawSegs) {
    const yawIntMode = pair.rootYawIntegrate ?? caseJson.rootYawIntegrate ?? 'local-step';
    out.rootDelta = integrateRootYaw(out.root, out.codeRootQ, TRANSLATION_SCALE, yawIntMode);
    out.rootYawIntegrate = yawIntMode;
  } else {
    out.rootDelta = out.root.map(r => (r ? r.map((x, i) => (x - (out.root[0]?.[i] ?? 0)) * TRANSLATION_SCALE) : [0, 0, 0]));
    out.rootYawIntegrate = null;
  }
  return out;
}

// ---- the writer: only modified payloads are re-serialised -----------------------------------
function writeList(model, srcBuf, modified) {
  const nameBytes = Buffer.from(model.name + '\0', 'utf16le');
  const table = (52 + nameBytes.length + 15) & ~15;
  let cur = (table + 8 * model.entries.length + 15) & ~15;
  const placed = model.payloads.map((p, k) => {
    const bytes = modified.has(k) ? writeMot(p, { fresh: true }) : srcBuf.subarray(p.at, p.at + p.size);
    const at = cur; cur = (cur + bytes.length + 15) & ~15;
    return { at, bytes };
  });
  const out = Buffer.alloc(cur + model.tail.length);
  model.header.copy(out, 0);
  out.writeBigUInt64LE(BigInt(table), 16);
  out.writeBigUInt64LE(BigInt(cur), 24);
  out.writeBigUInt64LE(52n, 32);
  out.writeUInt32LE(model.entries.length, 48);
  nameBytes.copy(out, 52);
  model.entries.forEach((k, i) => out.writeBigUInt64LE(BigInt(placed[k].at), table + 8 * i));
  placed.forEach(b => b.bytes.copy(out, b.at));
  model.tail.copy(out, cur);
  const map = v => {
    if (v >= model.tailAt) return v - model.tailAt + cur;
    for (let k = model.payloads.length - 1; k >= 0; k -= 1) {
      const p = model.payloads[k];
      if (v < p.at) continue;
      let rel = v - p.at;
      if (p.kind === 'mot') for (const s of p.shifts) if (rel >= s.at) rel += s.len;
      const d = modified.has(k) && rel >= p.postStart ? p.written.d : 0;
      return placed[k].at + rel + d;
    }
    return v;
  };
  for (const o of model.tailPtrs) {
    const at = cur + o, v = Number(out.readBigUInt64LE(at));
    out.writeBigUInt64LE(BigInt(map(v)), at);
  }
  return out;
}

// ---- slot scan ------------------------------------------------------------------------------
function scanSlots() {
  const rows = [];
  const fk0 = makeFK(new Map());
  for (let i = 0; i < pb.entries.length; i += 1) {
    const e = pb.entries[i], k = model.entries[i], mot = model.payloads[k];
    if (!mot || mot.kind !== 'mot') continue;
    const rn = new Map();
    for (const r of mot.rows) { const b = SKL.bones.find(x => x.hash === r.hash); if (b) rn.set(b.name, r); }
    const frames = Math.round(mot.frames);
    const at = makeFK(rn);
    let rootPath = 0, cogMin = Infinity, cogMax = -Infinity, headMin = Infinity, headMax = -Infinity;
    let footMinL = Infinity, footMaxL = -Infinity, chinMax = 0;
    const p0 = at(0);
    for (let f = 0; f <= frames; f += 1) {
      const w = at(f);
      const cr = w.p('Root'), cy = w.p('Cog')[1];
      cogMin = Math.min(cogMin, cy); cogMax = Math.max(cogMax, cy);
      const hy = w.p('Head_00')[1]; headMin = Math.min(headMin, hy); headMax = Math.max(headMax, hy);
      const fy = w.p('L_Foot_00')[1]; footMinL = Math.min(footMinL, fy); footMaxL = Math.max(footMaxL, fy);
      if (listBone.has('Chin_00')) { // mouth opening: angle between Head_00->Chin_00 now and at bind
        const d = sub3(w.p('Chin_00'), w.p('Head_00')), d0 = sub3(p0.p('Chin_00'), p0.p('Head_00'));
        chinMax = Math.max(chinMax, Math.acos(Math.max(-1, Math.min(1, dot3(unit3(d), unit3(d0))))) * 180 / Math.PI);
      }
    }
    rootPath = len3(sub3(at(frames).p('Root'), at(0).p('Root')));
    const rk = n => rn.get(n)?.blocks.find(b => b.ch === 0)?.keys ?? 0;
    rows.push({ slotIndex: i, slotId: e.slotId, payload: k, frames, rows: mot.rows.length,
      rootTKeys: rk('Root'), cogTKeys: rk('Cog'), ikTKeys: rk('L_Leg_IK2'), sharedWith: pb.entries.filter((x, j) => model.entries[j] === k && j !== i).map(x => x.slotId),
      rootPath: +rootPath.toFixed(2), cogRange: [+cogMin.toFixed(2), +cogMax.toFixed(2)], headRange: [+headMin.toFixed(2), +headMax.toFixed(2)],
      footLRange: [+footMinL.toFixed(2), +footMaxL.toFixed(2)], chinMaxDeg: +chinMax.toFixed(1), loop: pb.entries[i].frameLength });
  }
  return rows;
}
if (SCAN) {
  const rows = scanSlots();
  const hostDoc = { case: caseJson.name, host: HOST.em, scale: SCALE, legLenHost: +legLenHost.toFixed(3), ground: { L: +groundHost.L.toFixed(3), R: +groundHost.R.toFixed(3) }, slots: rows };
  const G = new Map();
  for (const key of caseJson.scanLmts ?? []) {
    const L = getLmt(key).lmt, inf = getLmt(key).info;
    for (const m of L.motions) if (m) {
      const KK = getLmt(key);
      const P = guPose(KK, m, 0);
      const rt = m.tracks.find(t => t.bone === 255 && t.usage === 4);
      let travel = 0;
      if (rt) { const k = rt.byteSize ? trackKeys(KK.buf, rt) : [{ frame: 0, value: rt.ref }]; if (k) travel = len3(sub3(k.at(-1).value.slice(0, 3), k[0].value.slice(0, 3))) * SCALE; }
      let chin = 0, cogY0 = 0, cogY1 = 0;
      for (let f = 0; f < m.frameCount; f += Math.max(1, Math.floor(m.frameCount / 12))) { const Q = guPose(KK, m, f); chin = Math.max(chin, guChinDeg(Q)); }
      const Q1 = guPose(KK, m, m.frameCount - 1);
      cogY0 = P.Wp[0][1] * SCALE; cogY1 = Q1.Wp[0][1] * SCALE;
      let cogMin = Infinity, cogMax = -Infinity, footMin = Infinity, footMax = -Infinity;
      for (let f = 0; f < m.frameCount; f += 1) {
        const Q = guPose(KK, m, f), cy = Q.Wp[guCog][1] * SCALE, fy = Q.Wp[guFootL][1] * SCALE;
        cogMin = Math.min(cogMin, cy); cogMax = Math.max(cogMax, cy); footMin = Math.min(footMin, fy); footMax = Math.max(footMax, fy);
      }
      G.set(`${key}/${m.index}`, { frames: m.frameCount, tracks: m.tracks.length, loop: inf[m.index]?.loop ?? null,
        travel: +travel.toFixed(2), chinMax: +chin.toFixed(1), cogY: [+cogY0.toFixed(2), +cogY1.toFixed(2)],
        cogRange: [+cogMin.toFixed(2), +cogMax.toFixed(2)], footRange: [+footMin.toFixed(2), +footMax.toFixed(2)],
        hasRootTrack: m.tracks.some(t => t.bone === 255 && t.usage === 4) });
    }
  }
  const guDoc = { guLmts: Object.fromEntries(G) };
  const scanPath = path.join(os.tmpdir(), 'XRet', 'scan-' + caseJson.name + '.json');
  fs.mkdirSync(path.dirname(scanPath), { recursive: true });
  fs.writeFileSync(scanPath, JSON.stringify({ host: hostDoc, gu: guDoc, guSource }, null, 1));
  console.log(scanPath);
  process.exit(0);
}

// geometric gates on any resolved pose: (a) the host bone DIRECTIONS must equal Rg * (GU posed direction),
// (b) a change of basis preserves the rotation angle, so |D_written| must equal |dGU|, (c) planted feet must sit on
// the host foot plane. Independent of how the locals were derived, so it catches a wrong basis (RetargetXX 3).
// A direction reference is only meaningful where the host child's list offset equals its mesh local offset: then the
// list bind and the mesh bind (the base Rg was built on) describe the same offset, and the test has no bind-split
// residue. Every other bone is counted, not gated (the angle invariant still covers it).
const localOffsetMatches = (parent, child) => {
  if (!meshBind.p.has(parent) || !meshBind.p.has(child)) return false;
  const ml = qrot(qinv(bindQ(parent)), sub3(meshBind.p.get(child), meshBind.p.get(parent)));
  const t = listBone.get(child)?.t; if (!t) return false;
  return len3(sub3(ml, t)) <= 1e-3;
};
const dirRefOk = new Set();
for (const n of order) for (const c of (childOrder.get(n) ?? [])) if (localOffsetMatches(n, c)) { dirRefOk.add(n); break; }
// Planted frames of the GU series, per CLIP and per foot (v7j). A frame is a plant only when BOTH hold:
//   (1) the GU foot is within CLIP_PLANT_BAND of THIS CLIP's own foot minimum - a ground contact is the clip's own
//       lowest point, not the case's standing plane;
//   (2) that clip minimum is within `clipGroundTol` of the case reference (`guGroundFor`: the low cluster of the
//       per-clip minima, `groundRefOf`), i.e. this clip stands on the case ground and not on another level.
// Either condition alone is one of the two reverted variants. (1) alone is the gates' own `min + 0.02` test: every
// clip reaches its own lowest point, airborne ones included, so it cannot tell standing from falling (bank 100:
// C1 is non-empty on all 6 airborne clips). (2) alone is the old case-plane mask: it plants every frame of a clip
// whose own ground lies below the reference, so the body solve holds a foot that is 4-5 m off the ground (bank 100:
// footShift max 3.596/3.729/3.876/3.059 m and cogRms 0.2966/0.2599/0.3313/0.2791 on 142/143/145/146, while the
// grounded 137/139/140/141/144 sat 0.16-0.76 m off the host plane because the solve tracked whichever foot of the
// clip happened to be lower).
// Note (1) is a SUBSET of the frames condition (2) leaves, because the band is measured from the clip's own minimum:
// the two conditions together can only remove frames, never add one. Condition (2) is two-sided on purpose - a clip
// whose own ground sits far BELOW the reference is airborne/downed, one far ABOVE it is hovering - and both sides are
// live now that the reference is a low-cluster statistic: under the old MAX the upper half could never fire.
// The tolerance is read off the data. Bank 100's 11 per-clip minima are bimodal with an empty 4.400 m gap (6 clips
// at -5.41..-4.28, 5 at +0.12..+0.32) and the largest legitimate deficit inside a family is 0.169 m (L) / 0.070 m
// (R), so 0.30 m is 1.8x the largest real deficit and 7% of the gap; it is also the threshold the ancestor-anchor
// guard below already uses for "this standing height is a different level".
// Both the writer (to build the IK targets) and the gates (to judge the written rows) call this, so "held" means the
// same frames on both sides.
const CLIP_PLANT_BAND = 0.03;                              // metres
// CLIP_GROUND_TOL / CLIP_GROUND_CEIL / CLUSTER_RADIUS / groundRefOf are DEFINED above the foot-plane code
// (v8 GroundPlaneLowEdge, `:532-584`): the host foot plane and this GU reference read the same statistic, so the
// definition sits before the first of its two users. `CLIP_PLANT_BAND` has one user family (the plant mask) and
// stays here.
// One entry per (GU series, anchor bone): the clip's own upright foot minimum (frames where y < cogY) at THIS slot's
// sampling, the case reference for that bone, and the two-sided eligibility verdict. Cached per series object.
const clipGroundCache = new WeakMap();
const clipGroundFor = (S, guBone) => {
  let per = clipGroundCache.get(S);
  if (!per) { per = new Map(); clipGroundCache.set(S, per); }
  if (per.has(guBone)) return per.get(guBone);
  const arr = guBone >= 0 ? S.anchorY.get(guBone) : null;
  let min = Infinity;
  if (arr) for (let f = 0; f < arr.length; f += 1) {
    const y = arr[f], cy = S.cogY?.[f] ?? Infinity;
    if (Number.isFinite(y) && y < cy && y < min) min = y;
  }
  const ref = guBone >= 0 ? guGroundFor(guBone) : 0;
  const ok = !!arr && Number.isFinite(min);
  const g = { min: ok ? min : null, ok, ref, tol: CLIP_GROUND_TOL, eligible: ok && min >= ref - CLIP_GROUND_TOL && min <= ref + CLIP_GROUND_TOL };
  per.set(guBone, g);
  return g;
};
// ONE definition of "this frame is a foot contact of this clip", used by the writer (plantedMaskFor: body solve + IK
// hold), by the gate (geomGates) and by the metrics loop, so the three can never disagree about which frames are
// judged. `band` is CLIP_PLANT_BAND for the mask (0.03) and the gate's own tighter 0.02 elsewhere.
// NO upright term here: `y < Cog y` belongs to the per-clip GROUND ESTIMATE (`clipGroundFor`, `guGroundMins`), where
// it keeps an inverted clip's feet from becoming the ground. As a per-frame plant test it made the writer refuse
// frames the gate was already judging, and that is unpassable by construction: em025_00 slot 390 plants f=68..70 only
// as a contact there, the GU body is BELOW its own foot on those three frames (Cog -0.167/-0.323/-0.486 while the R
// foot holds -0.134), so the writer pinned 62..67, held that value over the tail and the clip ended 0.4857 m under its
// plane while the gate scored the frames it was never allowed to pin. The mask now plants them (body +0.4 m over
// those 3 frames, IK targets invariant) and the gate's frame set stays exactly the one it always had.
const isFootContact = (arr, f, min, band) => {
  const y = arr?.[f];
  return Number.isFinite(y) && y <= min + band;
};
const plantedMaskFor = (S, hostFrames, guBone) => {
  const arr = guBone >= 0 ? S.anchorY.get(guBone) : null;
  const g = clipGroundFor(S, guBone);
  const m = [];
  for (let f = 0; f <= hostFrames; f += 1) m.push(!!(arr && g.eligible && isFootContact(arr, f, g.min, CLIP_PLANT_BAND)));
  return m;
};
const plantedMaskOf = (S, hostFrames) => ({ L: plantedMaskFor(S, hostFrames, guFootL), R: plantedMaskFor(S, hostFrames, guFootR) });
// Plant runs, split where the GU foot itself drifts more than `drift` metres (XZ, world scale) from the run's first
// planted frame. A run whose foot travels further than that cannot be held to one point without pulling the target
// out of the host leg's reach (RetargetXX3 E7: one 242-frame run on a travelling clip put a target 15.3 m from the
// hip). Splitting keeps every held point inside `drift` of a pose the foot actually has.
// The mask is the ONLY source of the plant decision (`plantedMaskFor`: the clip's own ground, two conditions). This
// function must never re-admit a frame on its own: an AIRBORNE clip (mask all false) yields no runs, therefore no
// held frames and no IK hold, and the body solve treats it with one constant clip alignment instead of a per-frame
// track (see the solve below). A clip that passed (2) keeps its runs here, drift-split as before.
const plantRunsFor = (mask, S, guBone, hostFrames, drift) => {
  const gf = guBone, runs = [];
  if (!mask.some(Boolean)) return runs;   // no eligible ground on any frame: nothing may be held
  let a = -1;
  for (let f = 0; f <= hostFrames; f += 1) {
    if (!mask[f]) { if (a >= 0) { runs.push([a, f - 1]); a = -1; } continue; }
    if (a < 0) { a = f; continue; }
    if (gf < 0) continue;
    const p0Raw = S.poses[a].Wp[gf], p1Raw = S.poses[f].Wp[gf];
    const p0 = S.hasCodeYaw && ROOT_POLICY === 'gu-only' ? qrot(S.codeRootQ[a], p0Raw) : p0Raw;
    const p1 = S.hasCodeYaw && ROOT_POLICY === 'gu-only' ? qrot(S.codeRootQ[f], p1Raw) : p1Raw;
    // guPose keeps usage-4 travel outside bone Wp. gu-only writes it to Root, so IK run drift must include it too;
    // otherwise an in-place foot path and a travelling foot path are split against different spaces than the hold.
    // The legacy policy keeps its original split rule because its static-GU branch may use a host travel curve.
    const dx = p1[0] - p0[0], dz = p1[2] - p0[2];
    const cog0Raw = S.poses[a].T[guCog], cog1Raw = S.poses[f].T[guCog];
    const cog0 = S.hasCodeYaw && ROOT_POLICY === 'gu-only' ? qrot(S.codeRootQ[a], cog0Raw) : cog0Raw;
    const cog1 = S.hasCodeYaw && ROOT_POLICY === 'gu-only' ? qrot(S.codeRootQ[f], cog1Raw) : cog1Raw;
    const cogDx = COG_BASE === 'gu-absolute' ? cog1[0] - cog0[0] : 0;
    const cogDz = COG_BASE === 'gu-absolute' ? cog1[2] - cog0[2] : 0;
    const distance = ROOT_POLICY === 'gu-only'
      ? Math.hypot((COG_BASE === 'gu-absolute' ? (dx - cogDx) * SCALE + cogDx * TRANSLATION_SCALE : dx * SCALE) + S.rootDelta[f][0] - S.rootDelta[a][0],
        (COG_BASE === 'gu-absolute' ? (dz - cogDz) * SCALE + cogDz * TRANSLATION_SCALE : dz * SCALE) + S.rootDelta[f][2] - S.rootDelta[a][2])
      : Math.hypot(p1[0] - p0[0], p1[2] - p0[2]) * SCALE;
    if (distance > drift) { runs.push([a, f - 1]); a = f; }
  }
  if (a >= 0) runs.push([a, hostFrames]);
  return runs;
};
let tgtAll = null;
function geomGates(worldAt, S, hostFrames, pt) {
  let dMax = 0, dMean = 0, dN = 0, dBone = null, aMax = 0, aMean = 0, aN = 0, aBone = null, skipped = 0;
  let footDev = 0, footDevSide = null, footDevFrame = -1, plantedL = 0, plantedR = 0, supDev = 0, supFrame = -1;
  let below = 0, above = 0;
  // (d) the shipped IK TARGETS: on the held frames of the WRITER's own plant runs they must sit on the pair's host
  // plane exactly and must not slide in world XZ; (e) reachability: |limb root - target| <= the free reach of the
  // chain the payload's own FK moves. `pt` = { per: [pair], blend } and each pair carries its own mask, runs,
  // plane, anchor and reach, so the gate judges exactly what was written (v7).
  const tgt = pt.per.map(() => ({ devAll: 0, devHeld: 0, slide: 0, dist: 0, unreach: 0, frames: 0, held: 0, belowAll: 0, below05: 0, contactBelow: 0, belowAllRaw: 0, devHeldRaw: 0 }));
  { const blend = pt.blend;
    pt.per.forEach((pp, i) => {
      const t = tgt[i], mask = pp.mask, plane = pp.plane;
      // v7f F1: with contact != target the engine's IK puts the CONTACT on the target, so the quantity that must not
      // sink is the predicted contact point = target + (fkContact - fkTarget) (E3's own rigid model, not the engine's
      // two-bone solve). contact == target keeps every v7b/v7e number bit for bit.
      const predY = f => {
        const e = worldAt(f).p(pp.effector);
        if (!e) return null;
        if (!pp.contact || pp.contact === pp.target) return e[1];
        const c = worldAt(f).p(pp.contact), tg = worldAt(f).p(pp.target);
        return c && tg ? e[1] + (c[1] - tg[1]) : e[1];
      };
      for (let f = 0; f <= hostFrames; f += 1) {
        const wp0 = worldAt(f).p(pp.effector); if (!wp0) continue;
        // F1 (v7b, XRetV6X fix 1): the target is judged on EVERY frame, not only on GU-planted ones. The GU-planted
        // half (devAll) cannot see a foot the retarget drives through the floor on swing frames.
        if (plane != null) {
          if (pp.contact && pp.contact !== pp.target) t.belowAllRaw = Math.max(t.belowAllRaw, plane - wp0[1]);
          const yj = predY(f);
          const dy = plane - yj;
          if (dy > t.belowAll) t.belowAll = dy;
          if (dy > 0.05) t.below05 += 1;
          const wc = pp.contact && pp.contact !== pp.effector ? worldAt(f).p(pp.contact) : null;
          if (wc) t.contactBelow = Math.max(t.contactBelow, plane - wc[1]);
        }
        // world space: the row is Root-relative, the gate judges where the engine will put the effector
        if (pp.root && pp.reach != null) {
          const d = len3(sub3(wp0, worldAt(f).p(pp.root)));
          if (d > t.dist) t.dist = d;
          if (d > pp.reach + 1e-6) t.unreach += 1;
        }
        if (!mask || !mask[f] || plane == null) continue;
        t.frames += 1;
        const dev = Math.abs(wp0[1] - plane);
        if (dev > t.devAll) t.devAll = dev;
      }
      for (const [a2, b2] of pp.runs) {
        // held frames only: the writer leaves the first/last `blend` frames of every run interpolating toward the
        // FK target, so those are not held points (a run shorter than 2*blend is pure ramp and holds nothing)
        const held = [];
        for (let f = a2; f <= b2; f += 1) if (f - a2 >= blend && b2 - f >= blend) held.push(f);
        if (!held.length) continue;
        t.held += held.length;
        let mx = 0, mz = 0;
        for (const f of held) { const w2 = worldAt(f).p(pp.effector); mx += w2[0]; mz += w2[2]; }
        mx /= held.length; mz /= held.length;
        for (const f of held) {
          const w2 = worldAt(f).p(pp.effector);
          const s2 = Math.hypot(w2[0] - mx, w2[2] - mz);
          if (s2 > t.slide) t.slide = s2;
          if (plane != null) {
            const yj = predY(f);                       // v7f F1: held deviation on the predicted contact
            t.devHeld = Math.max(t.devHeld, Math.abs(yj - plane));
            if (pp.contact && pp.contact !== pp.target) t.devHeldRaw = Math.max(t.devHeldRaw, Math.abs(w2[1] - plane));
          }
        }
      }
    });
  }
  const tgtOut = tgt.map((t, i) => {
    const pp = pt.per[i];
    return { effector: pp.effector, target: pp.target, side: pp.side, anchor: pp.anchor ? pp.anchor.how : null, followFk: !!pp.followFk,
      plane: pp.plane == null ? null : +pp.plane.toFixed(4), plantRuns: pp.runs.length, heldFrames: t.held,
      targetBelowAll: +t.belowAll.toFixed(4), framesBelow05: t.below05, contactBelowAll: +t.contactBelow.toFixed(4),
      targetBelowAllRaw: +t.belowAllRaw.toFixed(4), devHeldRaw: +t.devHeldRaw.toFixed(4),
      devAll: +t.devAll.toFixed(4), devHeld: +t.devHeld.toFixed(4), slide: +t.slide.toFixed(4),
      reachDist: +t.dist.toFixed(4), unreachable: t.unreach, planted: t.frames, reach: pp.reach == null ? null : +pp.reach.toFixed(3) };
  });
  const legacyOf = side => {
    const i = pt.per.findIndex(x => x.side === side);
    if (i < 0) return undefined;
    const o = tgtOut[i];
    return { devAll: o.devAll, devHeld: o.devHeld, slide: o.slide, reachDist: o.reachDist, unreachable: o.unreachable, planted: o.planted, reach: o.reach };
  };
  const tgtLegacy = { L: legacyOf('L'), R: legacyOf('R') };
  tgtAll = tgtLegacy;
  const grS = a => { const v = a.filter(x => x !== null); return v.length ? Math.min(...v) : Infinity; };
  const minL = grS(S.footL), minR = grS(S.footR);
  // direction reference: a host CHILD of the bone (its offset direction is the bone's own world direction, so the
  // test sees this bone's delta) with the matching GU child; else the host parent (the test then sees the parent's
  // delta, still a valid mapped correspondence). Bones with neither are skipped and counted.
  const refOf = n => {
    const d = drive.get(n); if (!d || d.kind !== 'bone') return null;
    const g = d.g, gc = guChild[g];
    // only single-offset references: the GU child and the host child must be the *same* pair the Rg frame was built
    // from (gu2mesh risePairDir = anchor(child) - anchor(bone)); a reference that crosses an interpolated host bone
    // is structurally inexact, so it is counted but not gated.
    if (gc >= 0) { const hc = guToRise[gc]; if (hc && listBone.has(hc) && parentOf.get(hc) === n) return { kind: 'child', host: hc, gu: gc }; }
    return { kind: 'skip' };
    // the parent reference is structurally inexact (Bust_00 23.1 deg, feet 10-12 deg in the v2 cross-check): dropped
    return { kind: 'skip' };
  };
  const hostDir = (n, ref, f) => sub3(worldAt(f).p(ref.host), worldAt(f).p(n));
  for (let f = 0; f <= hostFrames; f += 1) {
    const w = worldAt(f);
    const cqInv = S.hasCodeYaw ? qinv(S.codeRootQ[f]) : null;
    for (const n of drivenNames) {
      const d = drive.get(n);
      if (d.kind !== 'bone') continue;
      const g = d.g, ref = refOf(n);
      const wqn = cqInv ? qnorm(qmul(cqInv, w.q(n))) : w.q(n);
      if (!ref || ref.kind === 'skip' || !dirRefOk.has(n) || !localOffsetMatches(n, ref.host)) {
        skipped += 1;
        const dw = qnorm(qmul(wqn, qinv(bindQ(n))));
        const dEff = (POSE_MODE === 'mesh-fit' || POSE_MODE === 'unbend-rig') ? qnorm(qmul(dw, Reff[g] ?? [0, 0, 0, 1])) : dw;
        const ai2 = Math.abs(qAngleDeg(dEff) - qAngleDeg(qmul(S.poses[f].Wq[g], qinv(guRestW[g]))));
        aMean += ai2; aN += 1; if (ai2 > aMax) { aMax = ai2; aBone = n; }
        continue;
      }
      const hdRaw = hostDir(n, ref, f);
      if (!hdRaw) continue;
      const hd = cqInv ? qrot(cqInv, hdRaw) : hdRaw;
      const gd = ref.kind === 'child' ? sub3(S.poses[f].Wp[ref.gu], S.poses[f].Wp[g]) : sub3(S.poses[f].Wp[g], S.poses[f].Wp[ref.gu]);
      if (len3(gd) < 1e-6 || len3(hd) < 1e-6) continue;
      const dw = qnorm(qmul(wqn, qinv(bindQ(n))));
      let e, dEff;
      if (POSE_MODE === 'mesh-fit' || POSE_MODE === 'unbend-rig') {
        dEff = qnorm(qmul(dw, Reff[g] ?? [0, 0, 0, 1]));
        const guRestDir = ref.kind === 'child' ? sub3(guRestP[ref.gu], guRestP[g]) : sub3(guRestP[g], guRestP[ref.gu]);
        const gotGuDir = qrot(dEff, guRestDir);
        e = Math.acos(Math.max(-1, Math.min(1, dot3(unit3(gotGuDir), unit3(gd))))) * 180 / Math.PI;
      } else {
        dEff = dw;
        const want = qrot(Rg[g] ?? [0, 0, 0, 1], gd);   // the mesh rebind maps the GU direction onto the host direction
        e = Math.acos(Math.max(-1, Math.min(1, dot3(unit3(hd), unit3(want))))) * 180 / Math.PI;
      }
      dMean += e; dN += 1; if (e > dMax) { dMax = e; dBone = n; }
      // basis invariance: in legacy |Rg*dGU*inv(Rg)| == |dGU|; in mesh-fit |Dw*Reff| == |dGU|
      const ai = Math.abs(qAngleDeg(dEff) - qAngleDeg(qmul(S.poses[f].Wq[g], qinv(guRestW[g]))));
      aMean += ai; aN += 1; if (ai > aMax) { aMax = ai; aBone = n; }
    }
    for (const [side, nm] of [['L', supBone.L], ['R', supBone.R]]) {
      if (!nm) continue;
      const arr = side === 'L' ? S.footL : S.footR;
      // the gate judges the frames the writer may plant: same predicate (`isFootContact`), only the band is tighter
      // (0.02 vs CLIP_PLANT_BAND 0.03), so every judged frame is a frame the solve pins to the plane.
      const plantedNow = isFootContact(arr, f, side === 'L' ? minL : minR, 0.02);
      if (!plantedNow) continue;
      if (side === 'L') plantedL += 1; else plantedR += 1;
      const signed = w.p(nm)[1] - groundHost[side];     // > 0 = above the plane, < 0 = below it
      const dev = Math.abs(signed);
      if (dev > footDev) { footDev = dev; footDevSide = side; footDevFrame = f; }
      if (-signed > below) below = -signed;
      if (signed > above) above = signed;
      if (dev < supDev || supFrame < 0) { supDev = dev; supFrame = f; }   // the supporting (deepest) foot
    }
  }
  return { dirSkipped: skipped, dirTested: dN, dirErrDeg: dN ? +dMax.toFixed(4) : null, dirErrMeanDeg: dN ? +(dMean / dN).toFixed(4) : null, dirErrBone: dBone,
    angleInvDeg: aN ? +aMax.toFixed(4) : null, angleInvMeanDeg: aN ? +(aMean / aN).toFixed(4) : null, angleInvBone: aBone,
    footDeviation: +footDev.toFixed(4), footDeviationAt: { side: footDevSide, frame: footDevFrame },
    footDeviationSupporting: +supDev.toFixed(4), footBelowPlane: +below.toFixed(4), footAbovePlane: +above.toFixed(4), plantedFrames: { L: plantedL, R: plantedR }, ikTargets: tgtAll, ikPerPair: tgtOut };
}
// case-level GU ground REFERENCE per anchor: for each GU anchor bone, the FLOOR of the standing family of per-clip
// minima of its world height over the case's motions. A single clip's own minimum is not the case's ground (a clip
// can be authored below or above its stand height), so the reference has to be a location statistic over the case's
// clips - and it has to sit where the feet TOUCH, i.e. at the LOW edge of the standing family, because every clip's
// own ground is then compared against it with a two-sided window (`clipGroundFor`: min within +-CLIP_GROUND_TOL).
// MAX (until 2026-11-08) is the wrong estimator in one direction: it is itself an extreme, so ONE hovering clip
// BECOMES the reference instead of being rejected by the window, and `min <= ref` holds by construction, which made
// the upper half of the two-sided test dead code. em023_00, 18 clips: L minima -2.591 -0.009 0.014 0.023 0.048
// 0.061 0.065 0.067 0.070 0.076 0.091 0.092 0.097 0.097 0.116 0.128 0.143 and 0.601 (slot 470 = em023_00/0/33, R up
// to 0.665) gave ref 0.603/0.666 while 16 clips stand in 0.014..0.149; R's deficit 0.576/0.582 > CLIP_GROUND_TOL 0.50
// made them ineligible, so R never planted and slots 461/467 shipped the R foot 0.089/0.0898 m below the plane.
// A MEDIAN was tried here and reverted (v7i 2f5554e / 1c4ce24) because it fell INSIDE an aerial family (bank 100 was
// bimodal when it was tried: 6 aerial minima around -5.4..-4.3, 5 standing around +0.12..+0.32), so the family is
// chosen FIRST and the percentile is taken INSIDE it:
//   1. the CLIP_GROUND_CEIL filter keeps the hovering/upside-down clips out (an upright clip whose foot min is above
//      1 m is in the air, not on the floor) - kept unchanged;
//   2. the minima more than CLIP_GROUND_TOL BELOW the floor (GU Y=0, the plane the clips are authored on - the same
//      anchor CLIP_GROUND_CEIL already uses) are not floor candidates either: a foot 2.4..7.3 m under Y=0 is an
//      airborne/downed clip or a clip whose root motion the GU series excludes, not a stand. Measured over every
//      retarget result on disk: a standing family sits at +0.09..+0.42 (the largest documented intra-family span is
//      0.423 m on em032_00) and an aerial/downed family at -2.4..-7.3 m, so the band never has to guess which is
//      which. With a median the aerial family won whenever it was the larger one (em024_00 motions/run-00: 6 minima
//      -5.416 -5.356 -3.952 -2.748 0.176 0.207, median inside the aerial family - the exact regression that reverted
//      v7i; the band drops those four and returns 0.192).
//   3. the reference is the MEAN of the candidates within CLUSTER_RADIUS of their 20th percentile: the low edge of
//      the standing family, smoothed over the clips that share it. A clip hovering more than CLUSTER_RADIUS above
//      that percentile (em023 470: +0.53) cannot move the mean, and a clip far below the band cannot either.
// `Math.min(...mins)` stays the fallback when no clip is grounded, as before.
// This value is only the REFERENCE for the per-clip test (`plantedMaskFor`, cond. 2: "not far below/above the
// reference"); the plant itself is decided per clip from the clip's own minimum. A single case-level plane cannot be
// right for a case whose clips do not share one ground.
// `groundRefOf` and `CLUSTER_RADIUS` are DEFINED ABOVE the foot-plane code (v8 GroundPlaneLowEdge, `:532-584`):
// the host plane calls the same function, so it sits before the first of its two users. This comment block stays
// here because it documents the GU-side rule (and the two estimators that were tried and reverted before it).
const guGroundMins = new Map();
for (const pair of PAIRS) {
  try {
    const S = guSeries(pair, 128);
    for (const [i, ys] of S.anchorY) {
      let mn = Infinity;
      for (let f = 0; f < ys.length; f += 1) {
        const y = ys[f], cy = S.cogY?.[f] ?? Infinity;
        if (Number.isFinite(y) && y < cy && y < mn) mn = y;
      }
      if (Number.isFinite(mn)) {
        if (!guGroundMins.has(i)) guGroundMins.set(i, []);
        guGroundMins.get(i).push(mn);
      }
    }
  } catch (e) { console.error('guGround pre-pass skipped ' + pair.role + ': ' + e.message); }
}
const guGroundAcc = new Map();
const guGroundNoFamily = [];
for (const [i, mins] of guGroundMins) {
  const g = groundRefOf(mins);
  guGroundAcc.set(i, g);
  // v8 GroundPlaneLowEdge: a non-finite reference is a MEASUREMENT FAILURE, not a ground of 0. The GU side keeps its
  // historical 0 here (changing it would move every tree's plant eligibility, out of this ticket's scope), but it is
  // no longer silent: bone, clip count and reason go to the log and to `summary.guGroundNoFamily`. The HOST plane
  // does NOT copy this 0 - it falls back to the list bind and records why (`hostFootPlane.fallback`).
  if (!Number.isFinite(g)) guGroundNoFamily.push({ guBone: i, bone: guToRise[i] ?? null, clips: mins.length,
    why: mins.length
      ? 'no per-clip minimum within CLUSTER_RADIUS of the 20th percentile (scattered minima, no standing family)'
      : 'no per-clip minimum could be formed' });
}
for (const f of guGroundNoFamily) {
  const msg = `guGround reference for GU bone ${f.guBone} (${f.bone ?? 'unmapped'}) has no standing family over `
    + `${f.clips} clip(s): ${f.why} - the GU reference reads 0 (behaviour unchanged); each clip's own minimum still decides its plant`;
  console.error(msg); notes.push(msg);
}
const guGroundFor = i => (Number.isFinite(guGroundAcc.get(i)) ? guGroundAcc.get(i) : 0);
const guGround = { L: guGroundFor(guFootL), R: guGroundFor(guFootR) };
if (SOURCE_BIND) {
  if (guGroundNoFamily.length) throw new Error('source-bind ground has no canonical standing family');
  sourceBind.sourceGroundDiagnostic = Object.fromEntries(guGroundAcc);
  sourceBind.qualityReferences = 'original host.planeMotlist and original donor seam remain unchanged; GU ground is diagnostic, never substituted to make gates pass';
}

if (MEASURE) { // gates only, on an existing file: node retarget-x.mjs --case <case> --measure <motlist>
  const mbuf = fs.readFileSync(MEASURE), mm = parseMotlistModel(mbuf), mpb = parseMotlist(mbuf);
  const mSKL = boneList(mm.payloads[0]);
  const out = [];
  for (const pair of PAIRS) {
    const slot = mpb.entries.find(e => e.slotId === pair.slotId);
    const k = mm.entries[slot.index], mot = mm.payloads[k];
    const hostFrames = Math.round(mot.frames);
    const S = guSeries(pair, hostFrames);
    const rn = new Map();
    for (const row of mot.rows) { const b = mSKL.bones.find(x => x.hash === row.hash); if (b) rn.set(b.name, row); }
    const at = makeFK(rn);
    const drift = caseJson.ikRunDrift ?? 0.15;
    const plantedMask = plantedMaskOf(S, hostFrames);
    const clipGround = { L: clipGroundFor(S, guFootL), R: clipGroundFor(S, guFootR) };
    const plantRuns = { L: plantRunsFor(plantedMask.L, S, guFootL, hostFrames, drift), R: plantRunsFor(plantedMask.R, S, guFootR, hostFrames, drift) };
    const per = IK.map(p => {
      const plane = planeOfBone(p.target);
      const mask = p.followFk ? null : plantedMaskFor(S, hostFrames, p.guBone);
      return { effector: p.effector, target: p.target, side: p.side, anchor: p.anchor, followFk: p.followFk,
        plane: plane.plane ?? bindP(p.target)?.[1] ?? 0, mask,
        runs: mask ? plantRunsFor(mask, S, p.guBone, hostFrames, drift) : [], reach: p.reach, root: p.root };
    });
    const pt = { per, blend: caseJson.ikBlend ?? 3 };
    out.push({ role: pair.role, slotId: pair.slotId, payload: k, hostFrames,
      guGroundPlane: { L: +guGround.L.toFixed(3), R: +guGround.R.toFixed(3) },
      guGroundClip: { L: clipGround.L.min == null ? null : +clipGround.L.min.toFixed(3), R: clipGround.R.min == null ? null : +clipGround.R.min.toFixed(3), tol: CLIP_GROUND_TOL, band: CLIP_PLANT_BAND, eligible: { L: clipGround.L.eligible, R: clipGround.R.eligible }, plantFrames: { L: plantedMask.L.filter(Boolean).length, R: plantedMask.R.filter(Boolean).length } },
      plantRuns,
      ...geomGates(at, S, hostFrames, pt) });
  }
  console.log(JSON.stringify({ file: MEASURE, pairs: out, guSource }, null, 1));
  process.exit(0);
}
// ---- retarget one pairing into the model ----------------------------------------------------
const results = [];
const byFile = new Map();
for (const p of PAIRS) { const f = path.basename(HOST.motlist); if (!byFile.has(f)) byFile.set(f, []); byFile.get(f).push(p); }
const modified = new Set(SOURCE_BIND ? [0] : []);
const donePayloads = new Map();
const listFile = path.basename(HOST.motlist);
for (const pair of PAIRS) {
  const phaseRef = sourcePhases.get(pair);
  const pairRootPolicy = pair.rootPolicy ?? ROOT_POLICY;
  const pairRootOriginZero = pair.rootOriginZero ?? caseJson.rootOriginZero;
  const pairSig = JSON.stringify({
    guLmt: pair.guLmt, guMotion: pair.guMotion,
    guRootMotion: pair.guRootMotion ?? null,
    guCodeYaw: pair.guCodeYaw ?? null,
    rootYawIntegrate: pair.rootYawIntegrate ?? caseJson.rootYawIntegrate ?? null,
    cogYOffset: pair.cogYOffset ?? null,
    rootPolicy: pairRootPolicy,
    rootOriginZero: !!pairRootOriginZero,
    noFloorClamp: !!pair.noFloorClamp,
    tailFloorClamp: pair.tailFloorClamp !== undefined ? pair.tailFloorClamp : (caseJson.tailFloorClamp ?? null),
  });
  const r = { role: pair.role, host: HOST.em, file: listFile, slotId: pair.slotId, gu: `${GUC.em}/${pair.guLmt}/${pair.guMotion}`,
    ...(pair.guRootMotion ? { guRootMotion: `${pair.guRootMotion.guLmt}:${pair.guRootMotion.guMotion}` } : {}),
    evidence: pair.evidence ?? null, rootPolicy: pairRootPolicy,
    ...(SOURCE_BIND ? { sourceRole: !phaseRef ? 'lifecycle-support' : phaseRef.unitIndex === 0 ? 'first-unit-phase' : 'next-unit-phase',
      phaseId: phaseRef?.phase.stableId ?? null, consumers: phaseRef ? [phaseRef.phase.consumer] : pair.consumers,
      ...(SOURCE_MULTI && phaseRef ? { unitIndex: phaseRef.unitIndex } : {}) } : {}) };
  results.push(r);
  try {
  // a pair may pin the entry by index (slotIds are unique in both lists); slotId stays a cross-check.
  const slotRec = pair.slotIndex !== undefined ? pb.entries[pair.slotIndex] : pb.entries.find(e => e.slotId === pair.slotId);
  if (!slotRec) { r.status = `slot ${pair.slotIndex ?? pair.slotId} not in the list`; continue; }
  if (pair.slotId !== undefined && slotRec.slotId !== pair.slotId) throw new Error(`slotIndex ${pair.slotIndex} is slotId ${slotRec.slotId}, case says ${pair.slotId}`);
  if (SOURCE_MULTI && pb.entries.filter(e => e.slotId === pair.slotId).length !== 1)
    throw new Error(`source-bind slot ${pair.slotId} is not a unique list entry`);
  let k = model.entries[slotRec.index], mot = model.payloads[k];
  if (!mot || mot.kind !== 'mot') { r.status = `payload ${k} is not a mot`; continue; }
  const kBase = k;
  if (SOURCE_MULTI && k === 0) throw new Error('dual source-bind slot cannot be the shared skeleton payload');
  r.sharedWithSlots = pb.entries.filter((e, j) => model.entries[j] === k && e.slotId !== pair.slotId).map(e => e.slotId);
  if (SOURCE_BIND && r.sharedWithSlots.length) throw new Error('source-bind lifecycle slots must have isolated private payloads; old aliases cannot inherit new rig motion');
  if (donePayloads.has(k)) {
    const prev = donePayloads.get(k);
    if (String(prev.slotId) === String(pair.slotId)) { r.status = `slot ${pair.slotId} appears twice for payload ${k}`; continue; }
    // Two vanilla slots share one payload. If they also carry the same GU motion (the common case: the case builder
    // pairs both slots with one source), the bytes the first pair wrote ARE this slot's result - the same payload
    // frames drive the same GU clip - so keep the share and write nothing. Only different GU sources need a copy.
    if (prev.pairSig === pairSig) {
      r.status = 'shared';
      r.sharedWith = prev.slotId;
      r.sharedPayload = k;
      r.rootSource = prev.rootSource;
      r.rootTranslationUsesHostCurve = prev.rootTranslationUsesHostCurve;
      continue;
    }
    // Different GU sources onto one host payload: this slot gets its own copy, cloned through a fresh list-level parse
    // (a bare parseMot has no loader-model pointer set, and writeMot refuses to grow such a mot).
    const PM = parseMotlistModel(src);
    const base = PM.payloads[kBase];
    if (!base || base.kind !== 'mot') throw new Error(`clone source payload ${kBase} is not a mot`);
    const clone = { ...base };
    k = model.payloads.length;
    model.payloads.push(clone);
    model.entries[slotRec.index] = k;
    mot = clone;
    r.clonedPayload = { from: kBase, to: k, previousSlot: prev.slotId, bytes: clone.size };
  }
  const hostFrames = Math.round(mot.frames);
  r.payload = k; r.hostFrames = hostFrames; r.keys = hostFrames + 1;
  if (SOURCE_MULTI) {
    const m = getLmt(pair.guLmt).lmt.motions[pair.guMotion];
    if (mot.frames !== hostFrames || hostFrames < 1 || hostFrames + 1 !== m?.frameCount
      || m.tracks.some(t => t.bone === 255 && t.usage === 5))
      throw new Error('dual source-bind seed frame extent or GU Root scale differs from the producer contract');
  }
  const S = guSeries(pair, hostFrames);
  if (SOURCE_BIND && (S.rootRotation || S.scaleTracks?.length || hostFrames + 1 !== S.guFrames)) throw new Error('source bind requires 1:1 GU frames and no unsupported source Root rotation/scale');
  if (phaseRef && S.guFrames !== phaseRef.phase.gu.frameCount)
    throw new Error('sourceUnit frame count disagrees with actual pinned GU motion');
  r.guFrames = S.guFrames; r.guLoop = S.loop; r.stretch = +(S.guFrames / (hostFrames + 1)).toFixed(3);
  r.stretchWarn = (r.stretch < 0.8 || r.stretch > 1.25) ? `time-warp k=${r.stretch.toFixed(3)} outside 0.80..1.25` : null;
  r.guRootTrack = S.root.some(x => x !== null);
  if (ROOT_POLICY === 'gu-only' && (!listBone.has('Root') || drive.has('Root')))
    throw new Error('gu-only requires an undriven Root bind bone');
  // base rows of this payload -> kept values
  const rowsByName = new Map();
  for (const row of mot.rows) { const b = SKL.bones.find(x => x.hash === row.hash); if (b) rowsByName.set(b.name, row); }
  if (SOURCE_BIND && mot.rows.some(row => !SKL.bones.some(b => b.hash === row.hash))) throw new Error('source-bind selected payload contains an unknown bone row');
  if (SOURCE_BIND) {
    const originalRoot = rowsByName.get('Root')?.blocks.find(b => b.ch === 1), rc = originalRoot ? curveCached(originalRoot) : null;
    if (originalRoot && !rc) throw new Error('source-bind Root is undecodable');
    for (let f = 0; f <= hostFrames; f += 1) if (qang(qnorm(rc ? keyAt(rc, f, true) : listBone.get('Root').q), qnorm(listBone.get('Root').q)) > 1e-6) throw new Error('source-bind seed Root rotation is not measured bind');
    for (const row of mot.rows) row.blocks = row.blocks.filter(b => b.ch !== 2);
    if (mot.rows.some(row => row.blocks.some(b => b.ch > 2))) throw new Error('source-bind selected bone row contains an unknown retained channel');
  }
  if (ROOT_POLICY === 'gu-only') {
    // Channels listed here survive the writer; >1 keys are candidates, not proof of animation.
    const ikNames = new Set(IK_PAIRS.map(([eff]) => eff));
    r.hostRetainedChannels = mot.rows.flatMap(row => {
      const bone = SKL.bones.find(b => b.hash === row.hash)?.name ?? `hash:${row.hash.toString(16)}`;
      return row.blocks.filter(b => {
        if (bone === 'Root' && b.ch === 0) return false;
        if (drive.has(bone) && (b.ch === 0 || b.ch === 1)) return false;
        if (ikNames.has(bone) && (b.ch === 0 || b.ch === 1)) return false;
        return true;
      }).map(b => ({ bone, rowIndex: row.bone, boneHash: row.hash, channel: b.ch, keys: b.keys, type: b.type }));
    });
    r.hostRetainedChannelCounts = r.hostRetainedChannels.reduce((a, b) => {
      a.total += 1;
      if (b.bone === 'Root' && b.channel === 1) a.rootRotation += 1;
      if (b.bone === 'Root' && b.channel === 2) a.rootScale += 1;
      if (b.keys > 1) {
        a.multiKeyCandidates += 1;
        if (b.bone !== 'Root' && (b.channel === 0 || b.channel === 1)) a.unmappedMultiKeyCandidates += 1;
      }
      return a;
    }, { total: 0, rootRotation: 0, rootScale: 0, multiKeyCandidates: 0, unmappedMultiKeyCandidates: 0 });
    if (!rowsByName.has('Root')) {
      const b = listBone.get('Root'), row = { bone: b.index, flags: 0, hash: b.hash, blockOff: 0, blocks: [] };
      const at = mot.rows.findIndex(x => x.bone > b.index);
      mot.rows.splice(at < 0 ? mot.rows.length : at, 0, row);
      rowsByName.set('Root', row); r.rootRowCreated = true;
    }
  }
  if (SOURCE_BIND) { r.hostRetainedChannels = []; r.hostRetainedChannelCounts = { total: 0, rootRotation: 0, rootScale: 0, multiKeyCandidates: 0, unmappedMultiKeyCandidates: 0 }; r.rootRotationSource = 'explicit measured list Root bind; actual GU usage3 absent, no donor rotation retained'; }
  // C1 (v7c): the payload need not animate every bone the bonemap drives (em008_00_07 never animates L/R_Foot_07/08 or
  // Feather_01 on payloads 41/74/75/76 - 121..124 deg of pose error; em009_00_00 never animates Throat_00). Create the
  // missing rows here so setRow writes them; without this the bone keeps its vanilla bind local.
  for (const n of drivenNames) {
    if (rowsByName.has(n)) continue;
    const bb = listBone.get(n);
    if (!bb) continue;
    const row = { bone: bb.index, flags: 0, hash: bb.hash, blockOff: 0, blocks: [] };
    const at3 = mot.rows.findIndex(x => x.bone > bb.index);
    mot.rows.splice(at3 < 0 ? mot.rows.length : at3, 0, row);
    rowsByName.set(n, row);
    r.rowsAdded = [...(r.rowsAdded ?? []), n];
  }
  // Baseline-only Root translation can be undecodable even when gu-only replaces it. It cancels from Cog-Root seam;
  // omit it from baseline FK in that case, and mark absolute baseline diagnostics unavailable rather than inventing it.
  const originalRootRow = rowsByName.get('Root');
  const rootBaselineUndecodable = pairRootPolicy === 'gu-only' && !!originalRootRow?.blocks.some(b => b.ch === 0 && decodeBlockX(b) === null);
  const baselineRows = rootBaselineUndecodable ? new Map(rowsByName) : rowsByName;
  if (rootBaselineUndecodable) baselineRows.set('Root', { ...originalRootRow, blocks: originalRootRow.blocks.filter(b => b.ch !== 0) });
  const baseFK = makeFK(baselineRows, null, SOURCE_BIND ? originalListBone : listBone);
  r.gapBefore = +ikGap(f => baseFK(f), hostFrames + 1).max.toFixed(4);
  if (pairRootPolicy === 'gu-only') r.hostRootBaseline = rootBaselineUndecodable ? 'undecodable; omitted from baseline FK' : 'baseline FK only';
  // How far the GU clip moves the body = the largest distance of the GU root curve (usage-4 GapLmtX, frame-0 relative,
  // `S.rootDelta`) from its origin. NOT the net |delta(N)-delta(0)| that `rootTravel`/`rootPathGu` report:
  // em002_00_4#41 runs z -6.06 -> +13.49 (a 19.55 m range on a 13.49 m net), and a loop clip that walks out and comes
  // back has a net of 0 with a real excursion. Measured HERE because it decides whether the payload's own Root
  // translation is used at all (see the Root section below and the decodability check just below).
  // 0.05 m is retarget4's rule (`guRootTravel >= 0.05`). A GU GapLmtX track
  // that is present but static measures EXACTLY 0 on every frame (six of the eight em002 bank-100 slots), so any
  // positive threshold separates the two families; 0.05 m is 5 cm on a 1.5-2 m tall monster, i.e. under one bone
  // length, and two orders of magnitude below the smallest authoured travel in the cases ported so far (7.18 m here).
  const guRootExcursion = +Math.max(0, ...S.rootDelta.map(d => len3(d))).toFixed(4);
  const rootMinTravel = pair.rootMinTravel ?? caseJson.rootMinTravel ?? 0.05;
  const guRootMoves = guRootExcursion >= rootMinTravel;
  const rootFromGu = pairRootPolicy === 'host-absolute' ? false : (pairRootPolicy === 'gu-only' || guRootMoves);
  { // hard check: a row I do not rewrite must be decodable, otherwise the pose I resolve (and every metric on it)
    // would silently use the bind instead. ch2 (scale) rows are reported separately: the FK here ignores scale.
    const undec = new Set(), scaleRows = [];
    for (const row of mot.rows) {
      const b = SKL.bones.find(x => x.hash === row.hash); if (!b) continue;
      if (drive.has(b.name)) continue;                       // rewritten rows are re-encoded, never read
      for (const blk of row.blocks) {
        if (blk.ch === 2) { scaleRows.push(b.name); continue; }
        // The chosen output does not depend on the host Root T when it is replaced with GU travel or zero.
        if (blk.ch === 0 && b.name === 'Root' && rootFromGu) continue;
        if (decodeBlockX(blk) === null) { undec.add(b.name); break; }
      }
    }
    const need = new Set([...drivenNames, ...metricBones]);
    const depends = new Set();
    for (const n of need) for (let p = parentOf.get(n); p; p = parentOf.get(p)) depends.add(p);
    const blocking = [...undec].filter(n => depends.has(n) || need.has(n));
    r.undecodedKeptRows = [...undec].sort();
    r.scaleRowsKept = [...new Set(scaleRows)].sort();
    if (blocking.length) throw new Error(`${listFile} slot ${pair.slotId}: kept rows with an undecodable codec on bones the pose depends on: ${blocking.join(',')}`);
  }
  // Cog translation base: the host's own bind (list record) - the donor's frame-0 body position belongs to the
  // donor motion, and anchoring on it would inject the donor's stance (em004 slot 24 starts 0.9 m lower than the
  // bind and the retargeted feet then sink). Root T = the list bind + the GU usage-4 travel when GU moves the body,
  // else the payload's own Root translation (the Root section below).
  const cogRow = rowsByName.get('Cog');
  // 'bind' and 'donor' use host stance plus GU delta; 'gu-absolute' uses source Cog translation.
  const cogCurveD = cogRow?.blocks.find(b => b.ch === 0) ? curveCached(cogRow.blocks.find(b => b.ch === 0)) : null;
  const cogBase = COG_BASE === 'donor'
    ? (f => (cogCurveD ? keyAt(cogCurveD, f, false) : listBone.get('Cog').t.slice()))
    : (f => listBone.get('Cog').t.slice());
  // GU Cog T world-space-in-model translation (the in-place body offset, GU cm)
  const guCogT0 = S.poses[0].T[guCog].slice();
  const guCogT = S.poses.map(P => P.T[guCog]);
  const cogConst = guCogT.every(t => t.every((x, i) => Math.abs(x - guCogT0[i]) < 1e-3));
  r.cogMode = COG_BASE === 'donor' ? (cogConst ? 'donor curve' : 'donor start + GU delta')
    : (cogConst ? 'host bind (GU Cog T constant)' : 'host bind + GU delta');
  const cogT0 = SOURCE_BIND || COG_BASE === 'gu-absolute' ? guCogT.map(t => t.map(x => x * TRANSLATION_SCALE))
    : Array.from({ length: hostFrames + 1 }, (_, f) => cogBase(f).map((x, c) => x + (guCogT[f][c] - guCogT0[c]) * SCALE));
  // Controlled aerial altitude offset bridge (2026-11-21 P0-2): GU air-origin clips author CogY near 0 with dangling
  // feet down to -4.4 m; adding an explicit, auditable per-pair vertical bridge lifts CogY onto the grounded-root
  // flight envelope so takeoff/aerial/landing stay continuous and above the cogFloor hard gate.
  let cogYOffsetCurve = null;
  if (pair.cogYOffset !== undefined && pair.cogYOffset !== null) {
    const spec = pair.cogYOffset;
    if (typeof spec === 'number') {
      if (!Number.isFinite(spec) || Math.abs(spec) > 20) throw new Error(`slot ${pair.slotId}: invalid numeric cogYOffset ${spec}`);
      cogYOffsetCurve = Array.from({ length: hostFrames + 1 }, () => spec);
    } else if (spec && typeof spec === 'object' && Array.isArray(spec.knots) && spec.knots.length >= 2) {
      const curve = spec.curve ?? 'smoothstep';
      if (curve !== 'smoothstep' && curve !== 'linear') throw new Error(`slot ${pair.slotId}: unknown cogYOffset curve ${curve}`);
      const knots = spec.knots;
      for (let i = 0; i < knots.length; i += 1) {
        const kn = knots[i];
        if (!Array.isArray(kn) || kn.length !== 2 || !Number.isFinite(kn[0]) || !Number.isFinite(kn[1]) || kn[0] < 0 || kn[0] > 1 || Math.abs(kn[1]) > 20) {
          throw new Error(`slot ${pair.slotId}: invalid cogYOffset knot[${i}]`);
        }
        if (i > 0 && kn[0] <= knots[i - 1][0]) throw new Error(`slot ${pair.slotId}: cogYOffset knots must have strictly ascending frac`);
      }
      if (knots[0][0] !== 0 || knots[knots.length - 1][0] !== 1) throw new Error(`slot ${pair.slotId}: cogYOffset knots must span [0, 1]`);
      cogYOffsetCurve = Array.from({ length: hostFrames + 1 }, (_, f) => {
        const u = hostFrames > 0 ? f / hostFrames : 0;
        let seg = knots.length - 2;
        for (let i = 0; i < knots.length - 1; i += 1) { if (u <= knots[i + 1][0]) { seg = i; break; } }
        const [f0, y0] = knots[seg], [f1, y1] = knots[seg + 1];
        const t = f1 > f0 ? Math.max(0, Math.min(1, (u - f0) / (f1 - f0))) : 0;
        const w = curve === 'linear' ? t : t * t * (3 - 2 * t);
        return y0 + (y1 - y0) * w;
      });
    } else {
      throw new Error(`slot ${pair.slotId}: invalid cogYOffset spec`);
    }
    for (let f = 0; f <= hostFrames; f += 1) cogT0[f][1] += cogYOffsetCurve[f];
    Object.defineProperty(r, '_cogYOffsetCurve', { value: cogYOffsetCurve, enumerable: false });
    r.cogYOffset = {
      spec,
      first: +cogYOffsetCurve[0].toFixed(4),
      last: +cogYOffsetCurve.at(-1).toFixed(4),
      min: +Math.min(...cogYOffsetCurve).toFixed(4),
      max: +Math.max(...cogYOffsetCurve).toFixed(4),
    };
  }
  if (SOURCE_BIND) r.cogMode = cogYOffsetCurve
    ? 'GU absolute usage1 Cog + explicit cogYOffset aerial bridge in shared source-bind Root coordinates'
    : 'GU absolute usage1 Cog in shared source-bind Root coordinates; no host stance subtraction';
  if (COG_BASE === 'gu-absolute') r.cogMode = `GU absolute x ${TRANSLATION_SCALE}`;
  r.cogScale = TRANSLATION_SCALE;
  r.rootScale = rootFromGu ? TRANSLATION_SCALE : null; // null means host Root travel, not a scaled GU curve
  // Legacy retains host Root travel for GU-static clips; gu-only always writes bind plus the GU delta (or zero).
  // Opt-in `rootOriginZero: true` starts Root at [0,0,0] instead of listBone.Root.t (critical for flight banks like
  // em001_00_01 where skeleton bind Root.t is [0,4,0] while every vanilla motion writes Root.t.y = [0..0]).
  const rootBaseT = pairRootOriginZero ? [0, 0, 0] : listBone.get('Root').t.slice();
  const hostRootRow = rowsByName.get('Root');
  const hostRootBlock = hostRootRow ? hostRootRow.blocks.find(b => b.ch === 0) : null;
  const hostRootCurve = pairRootPolicy === 'gu-only' ? null : (hostRootBlock ? curveCached(hostRootBlock) : null);
  const hostRootAt = f => (hostRootCurve ? keyAt(hostRootCurve, f, false) : null);
  const hostRoot0 = hostRootAt(0) ?? (pairRootPolicy === 'host-absolute' ? listBone.get('Root').t.slice() : rootBaseT);
  const hostRootT = pairRootPolicy === 'gu-only' ? null : Array.from({ length: hostFrames + 1 }, (_, f) => {
    const v = hostRootAt(f) ?? hostRoot0;
    if (pairRootPolicy === 'host-absolute') {
      return [
        rootBaseT[0] + v[0] - hostRoot0[0],
        v[1],
        rootBaseT[2] + v[2] - hostRoot0[2],
      ];
    }
    return rootBaseT.map((b, c) => b + v[c] - hostRoot0[c]);
  });
  const excursionOf = ts => +Math.max(...ts.map(t => Math.max(...t.map((x, i) => Math.abs(x - ts[0][i]))))).toFixed(4);
  const rootT = rootFromGu ? S.rootDelta.map(d => rootBaseT.map((x, c) => x + d[c])) : hostRootT;
  r.rootSource = pairRootPolicy === 'host-absolute'
    ? (hostRootCurve ? 'host absolute Y curve (takeoff/landing/aerial altitude preserved)' : 'list bind (host-absolute)')
    : pairRootPolicy === 'gu-only'
      ? (!r.guRootTrack ? 'GU track absent (list bind)' : S.rootDelta.some(d => d.some(x => x !== 0)) ? 'GU travel' : 'GU static (list bind)')
      : (guRootMoves ? 'GU travel' : (hostRootCurve ? 'host curve (GU Root static)' : 'list bind (host Root has no decodable translation)'));
  r.rootTranslationUsesHostCurve = !rootFromGu && !!hostRootCurve;
  r.rootBind = rootBaseT.map(x => +x.toFixed(4));
  r.hostRoot0 = pairRootPolicy === 'gu-only' ? null : hostRoot0.map(x => +x.toFixed(4));
  r.rootMinTravel = rootMinTravel;
  r.guRootExcursion = guRootExcursion;
  r.guRootNet = +(S.rootDelta.length ? len3(sub3(S.rootDelta.at(-1), S.rootDelta[0])) : 0).toFixed(4);
  r.hostRootExcursion = pairRootPolicy === 'gu-only' ? null : excursionOf(hostRootT);
  r.rootTravel = +len3(sub3(rootT.at(-1), rootT[0])).toFixed(3);
  r.rootExcursion = excursionOf(rootT);
  // seam at the GU loop frame (the GU track's own frame, not a host-frame index)
  r.rootLoopSeam = S.rootAtLoop && S.root[0]
    ? +(len3(sub3(S.rootAtLoop.map(x => x * TRANSLATION_SCALE), S.root[0].map(x => x * TRANSLATION_SCALE)))).toFixed(3) : 0;
  r.guLoopFrame = S.loop; r.guRootRotation = S.hasCodeYaw ? 'GU codeRootYaw (0x76e8c/0x770a0) written to Root ch1' : (S.rootRotation ? 'ignored (Root rotation stays vanilla)' : 'absent');
  r.guScaleTracks = S.scaleTracks ?? [];   // usage-2 (scale) GU tracks: ignored by design
  // per-frame deltas D and target world rotations
  // D must be the *conjugated* delta: applying D on the right of Q_bind makes the host bone's world direction
  // Rg * (GU posed direction), which is what the gu2mesh mesh rebind does (R_k maps the GU rest direction onto
  // the host rest direction, vertices :348 and normals :356). With D = Rg*dGU*inv(Rg) the bone direction becomes
  // Rg*dGU*d_rest; with the earlier D = dGU*inv(Rg) it became dGU*d_rest, i.e. the GU pose in GU axes (the v1
  // defect measured in RetargetXX section 3).
  const Ds = new Map();   // host bone -> per-frame quaternion
  for (const n of drivenNames) {
    const d = drive.get(n);
    if (d.kind === 'bone') {
      const g = d.g;
      Ds.set(n, S.poses.map(P => qnorm(Dconj(qmul(P.Wq[g], qinv(guRestW[g])), g))));
    } else if (d.kind === 'tail') {
      const i = d.i;
      const knots = tail.gu.map((g, j) => ({ w: tail.guArc[j] / (tail.guArc.at(-1) || 1), D: S.poses.map(P => qnorm(Dconj(qmul(P.Wq[g], qinv(guRestW[g])), g))) }));
      // arc resampling by *normalised* arc fraction, so every host tail bone gets its own delta (v1 mapped the
      // host arc to the GU arc through SCALE, which left 3 of the 7 em004 tail bones holding one delta beyond the
      // GU chain end). tailMode 'world' restores the v1 rule.
      const v = tail.hostArc[i] / (tail.hostArc.at(-1) || 1);
      const wv = (caseJson.tailMode ?? 'norm') === 'world' ? (tail.hostArc[i] / SCALE) / (tail.guArc.at(-1) || 1) : v;
      let lo = 0; while (lo < knots.length - 1 && knots[lo + 1].w <= wv) lo += 1;
      const hi = Math.min(lo + 1, knots.length - 1);
      const u = hi === lo ? 0 : Math.min(1, Math.max(0, (wv - knots[lo].w) / Math.max(1e-9, knots[hi].w - knots[lo].w)));
      Ds.set(n, S.poses.map((_, f2) => slerp(knots[lo].D[f2], knots[hi].D[f2], u)));
      d.u = +u.toFixed(4); d.arcFrac = +v.toFixed(4); d.knot = lo;
    }
  }
  if (SOURCE_BIND) for (const n of drivenNames) {
    const d = drive.get(n);
    if (d.kind === 'technical') Ds.set(n, d.a === 'Root' ? S.poses.map(() => qnorm(qmul(listBone.get('Root').q, qinv(listBone.get('Root').q)))) : Ds.get(d.a).map(q => q.slice()));
  }
  for (const n of drivenNames) {  // interpolation pass (bounds are base-driven by construction)
    const d = drive.get(n);
    if (d.kind !== 'interp') continue;
    const A = Ds.get(d.a), Bq = Ds.get(d.d);
    Ds.set(n, A.map((q, f) => slerp(q, Bq[f], d.u)));
  }
  for (const n of drivenNames) {  // unmapped descendants locked to local bind under nearest driven ancestor
    const d = drive.get(n);
    if (d.kind === 'bind-child') Ds.set(n, Ds.get(d.a));
  }
  const rootQSeries = S.hasCodeYaw ? S.codeRootQ.map(q => qnorm(qmul(q, listBone.get('Root').q))) : null;
  const targetQ = new Map(drivenNames.map(n => [n, Array.from({ length: hostFrames + 1 }, (_, f) => {
    const base = qnorm(qmul(Ds.get(n)[f], bindQ(n)));
    return S.hasCodeYaw ? qnorm(qmul(S.codeRootQ[f], base)) : base;
  })]));
  const sourceTranslations = SOURCE_BIND ? new Map(drivenNames.map(n => {
    const spec = sourceBind.localSources[n], values = Number.isInteger(spec?.guBone) ? S.poses.map(P => P.T[spec.guBone].slice(0, 3).map(x => x * SCALE * spec.factor)) : S.poses.map(() => listBone.get(n).t.slice());
    if (n !== 'Cog' && Number.isInteger(spec?.guBone) && values.some(t => Math.abs(len3(t) - len3(listBone.get(n).t)) > 1e-3)) r.sourceAuthoredLengthChannels = [...(r.sourceAuthoredLengthChannels ?? []), { bone: n, guBone: spec.guBone, policy: 'real source usage1 written unchanged; original curve exclusion remains explicit' }];
    return [n, values];
  })) : null;
  // ---- locals + convergence ------------------------------------------------------------------
  // The written locals are exact against the *ideal* parent world on pass 0; the encoder then
  // quantises them, so pass >= 1 recomputes every driven local against the *decoded* parent world of
  // the bytes just written. That stops quantisation error accumulating down a chain (tail, neck).
  const timesFor = (frames, tw2) => { const b = Buffer.alloc((frames + 1) * (tw2 === 2 ? 1 : 2)); for (let f = 0; f <= frames; f += 1) { if (tw2 === 2) b.writeUInt8(f, f); else b.writeUInt16LE(f, 2 * f); } return b; };
  const tw = hostFrames + 1 < 256 ? 2 : 4;
  const times = timesFor(hostFrames, tw);
  const sampleType = (ch, fmt) => { for (const p of model.payloads) if (p.kind === 'mot') for (const row of p.rows) for (const b of row.blocks) if (b.ch === ch && ((b.type >>> 16) & 15) === fmt && ((b.type >>> 12) & 15) === 0 && b.times) return b.type; return null; };
  // Bits 0-11 of a rotation block type are the sample flags: 0x112 on every ch1 block of em001_03_00 (5722
  // blocks), em004_00_00 (3162) and em100_00_00 (4429), so a format the list itself never uses (--fmt 6) can
  // still be synthesised from the same flags. No shipped list uses fmt 6; fmt 5 (13 bit) is the finest present.
  // sample flags (type bits 0-11): derived from the list itself, one value or a hard error
  const low12s = new Set();
  for (const p of model.payloads) if (p.kind === 'mot') for (const row of p.rows) for (const b of row.blocks) if (b.ch === 1) low12s.add(b.type & 0xfff);
  if (low12s.size !== 1) throw new Error(`rotation sample flags are not uniform: ${[...low12s].map(v => '0x' + v.toString(16)).join(',')}`);
  const LOW12 = [...low12s][0];
  const sampleRot = sampleType(1, caseJson.rotFmt ?? 6) ?? sampleType(1, 5) ?? sampleType(1, 4);
  const fmtArg = argOf('--fmt') ? Number(argOf('--fmt')) : null;
  const rotFmt = fmtArg ?? (sampleRot === null ? null : (sampleRot >>> 16) & 15);
  if (!rotFmt) throw new Error('no rotation format available');
  const rotType = ((rotFmt << 16) | LOW12);
  const typeOf = (s2, fmt) => ((tw << 20) | (fmt << 16) | (s2 & 0xfff));
  const trType = sampleType(0, 0) ?? 0x0f2;
  const rotBlockOf = quats => { const e = encodeRotation(quats, rotFmt); return { ch: 1, type: typeOf(rotType, rotFmt), keys: hostFrames + 1, times: Buffer.from(times), values: e.values, coef: e.coef }; };
  const trBlockDense = vecs => ({ ch: 0, type: (tw << 20) | 0x0f2, keys: hostFrames + 1, times: Buffer.from(times), values: encodeF32x3(vecs), coef: null });
  const trBlockBind = name => ({ ch: 0, type: (tw << 20) | 0x0f2, keys: 1, times: null, values: encodeF32x3([listBone.get(name).t]), coef: null });
  const translationBlock = (name, locals) => {
    if (!SOURCE_BIND) return name === 'Cog' ? trBlockDense(cogT) : trBlockBind(name);
    const values = locals.map(L => L.t), constant = values.every(v => v.every((x, k) => x === values[0][k]));
    return constant ? { ch: 0, type: (tw << 20) | 0x0f2, keys: 1, times: null, values: encodeF32x3([values[0]]), coef: null } : trBlockDense(values);
  };
  const setRow = (row, name, locals) => {
    const blocks = [];
    let placedRot = false, placedTr = false;
    for (const b of row.blocks) {
      if (b.ch === 1) { blocks.push(rotBlockOf(locals.map(L => L.q))); placedRot = true; }
      else if (b.ch === 0) { blocks.push(translationBlock(name, locals)); placedTr = true; }
      else blocks.push(b);
    }
    if (!placedTr) blocks.unshift(SOURCE_BIND || (COG_BASE === 'gu-absolute' && name === 'Cog') ? translationBlock(name, locals) : trBlockBind(name));
    if (!placedRot) blocks.push(rotBlockOf(locals.map(L => L.q)));
    blocks.sort((a, b) => a.ch - b.ch);
    let flags = 0; for (const b of blocks) flags |= 1 << b.ch;
    row.flags = flags; row.blocks = blocks;
  };
  // ---- locals, quantised top-down ------------------------------------------------------------
  // Each bone's local is derived from the parent world that will actually play (already quantised), so a
  // bone's world error is its own encoding step and never accumulates along a chain (a 5-bone leg or a
  // 7-bone tail written with fmt 5 would otherwise drift by up to the sum of the steps).
  const ID = [0, 0, 0, 1];
  const decodeQuatSeries = (enc, count) => decodeBlock({ ch: 1, type: (tw << 20) | (rotFmt << 16) | LOW12, keys: count, times: null, values: enc.values, coef: enc.coef });
  // ---- pose build (called once, or twice when the planted-feet anchor shifts the body) ----------------
  const buildAll = (cogTv, contactWorldQ = null) => {
    const worldQ = new Map(order.map(n => [n, []])), worldP = new Map(order.map(n => [n, []]));
    const localsQ = new Map();
    let encMax = 0, encBone = null;
    for (const n of order) {
      const p = parentOf.get(n), row = rowsByName.get(n);
      const WQn = worldQ.get(n), WPn = worldP.get(n);
      const raw = [];
      for (let f = 0; f <= hostFrames; f += 1) {
        const pq = p ? worldQ.get(p)[f] : ID, pp = p ? worldP.get(p)[f] : [0, 0, 0];
        let lq, lt;
        const d = drive.get(n);
        if (d) {
          lq = (d.kind === 'bind-child' && !meshBind.q.has(n))
            ? listBone.get(n).q.slice()
            : qnorm(qmul(qinv(pq), contactWorldQ?.get(n)?.[f] ?? targetQ.get(n)[f]));
          lt = SOURCE_BIND
            ? (n === 'Cog' && cogYOffsetCurve
              ? [sourceTranslations.get(n)[f][0], sourceTranslations.get(n)[f][1] + cogYOffsetCurve[f], sourceTranslations.get(n)[f][2]]
              : sourceTranslations.get(n)[f].slice())
            : n === 'Cog' ? cogTv[f].slice() : listBone.get(n).t.slice();
        } else if (n === 'Root') {
          if (rootQSeries) {
            lq = rootQSeries[f].slice();
          } else {
            const rb = row?.blocks.find(x => x.ch === 1);
            const c1 = (ROOT_ROT_POLICY === 'bind' || !rb) ? null : curveCached(rb);
            lq = (c1 ? keyAt(c1, f, true) : null) ?? listBone.get(n).q;
          }
          lt = rootT[f].slice();               // GU usage-4 travel replaces the Root translation
        } else {
          lq = listBone.get(n).q; lt = listBone.get(n).t.slice();
          if (row) {
            const rb = row.blocks.find(x => x.ch === 1), tb = row.blocks.find(x => x.ch === 0);
            const c1 = rb ? curveCached(rb) : null; if (c1) lq = keyAt(c1, f, true) ?? lq;
            const c0 = tb ? curveCached(tb) : null; if (c0) lt = keyAt(c0, f, false) ?? lt;
          }
        }
        raw.push({ q: lq, t: lt, pq, pp });
      }
      // quantise exactly the way the file will carry it, then quote the children against the decoded parent
      let enc = raw;
      if (drive.has(n) || (n === 'Root' && rootQSeries)) {
        const e = encodeRotation(raw.map(x => x.q), rotFmt), dq = decodeQuatSeries(e, hostFrames + 1);
        let qe = 0; for (let f = 0; f <= hostFrames; f += 1) qe = Math.max(qe, qang(raw[f].q, dq[f]));
        if (qe > encMax) { encMax = qe; encBone = n; }
        enc = raw.map((x, f) => ({ ...x, q: dq[f] }));
      }
      for (const x of enc) { WQn.push(qnorm(qmul(x.pq, x.q))); WPn.push(qrot(x.pq, x.t).map((y, i) => y + x.pp[i])); }
      localsQ.set(n, enc.map(x => ({ q: x.q, t: x.t })));
    }
    // IK rows from the resolved feet (Root frame), then their own locals
    const ikT = IK_PAIRS.map(() => []), ikQ = IK_PAIRS.map(() => []);
    for (let f = 0; f <= hostFrames; f += 1) {
      const rq = worldQ.get('Root')[f], rp = worldP.get('Root')[f];
      IK_PAIRS.forEach(([, foot], i) => {
        ikT[i].push(qrot(qinv(rq), sub3(worldP.get(foot)[f], rp)));
        ikQ[i].push(qnorm(qmul(qinv(rq), worldQ.get(foot)[f])));
      });
    }
    IK_PAIRS.forEach(([eff], i) => {
      const e = encodeRotation(ikQ[i], rotFmt), dq = decodeQuatSeries(e, hostFrames + 1);
      const ser = [];
      for (let f = 0; f <= hostFrames; f += 1) ser.push({ q: dq[f], t: ikT[i][f] });
      localsQ.set(eff, ser);
    });
    return { worldQ, worldP, localsQ, ikT, ikQ, encMax, encBone };
  };
  // ---- SeamRampLegs (2026-11-10): pay a body ramp with the LEGS, not with the ground ----------------
  // The seam ramp raises the body so the state boundary has no pop; a raised body carries every planted foot up with
  // it, which is what the two-sided predicate in `worse()` now refuses (s -> 0, seam left broken). Both are real
  // requirements: the body has to sit where the boundary puts it AND the support foot has to stand on its plane.
  // This stage pays the difference with the leg chain instead of the body. With the body held at the ramped height,
  // each planted foot is re-solved onto its plane by a two-link IK on (hip = <side>_Leg_00, knee = <side>_Leg_01,
  // support bone = `supBone[side]`), preserving the hip position, the foot's horizontal position, and the support
  // bone's own world ORIENTATION (the sole keeps the attitude the clip authored, so the contact patch is not
  // rolled). Only rotations change, so every bone length survives by construction; the reach
  // |hip-knee| + |knee-support| is the hard bound - a frame that wants more is CLAMPED and COUNTED (`shortMax`),
  // never stretched. The result is committed only when the solved pose passes the same statistic the feet gate
  // uses (`isFootContact` on the GU mask + `groundHost`), so the stage is inert wherever it cannot satisfy both.
  // Not a second contact rule and not a second FK: the mask and the plane are the ones the gates already use, and
  // the solved pose goes through the writer's own `setRow`/`encodeRotation` path like every other driven bone.
  const quatFromTo = (a, b) => {                                   // minimal rotation taking unit a to unit b
    const d = dot3(a, b);
    if (d > 1 - 1e-12) return [0, 0, 0, 1];
    if (d < -1 + 1e-12) { const n = perpendicular(a); return [n[0], n[1], n[2], 0]; }
    const c = cross3(a, b);
    return qnorm([c[0], c[1], c[2], 1 + d]);
  };
  const groundLockPose = (bld, contactMasks = null) => {
    const stats = { devMax: 0, devAt: null, clamped: 0, shortMax: 0, shortAt: null, frames: 0, sides: {}, bones: [], skipped: [], posErr: 0 };
    const wq = new Map(bld.worldQ), wp = new Map(bld.worldP), lq = new Map(bld.localsQ);
    const contactWorldQ = contactMasks ? new Map() : null;
    for (const side of ['L', 'R']) {
      const sup = supBone[side];
      if (!sup) { stats.skipped.push(`${side}: no support bone`); continue; }
      const root = `${side}_Leg_00`;
      const chain = [];
      for (let n = sup; n; n = parentOf.get(n)) { chain.unshift(n); if (n === root) break; }
      if (chain[0] !== root || chain.length < 3) { stats.skipped.push(`${side}: chain ${chain.join('>')} (need ${root}..${sup})`); continue; }
      const notDriven = chain.filter(n => !drive.has(n));
      if (notDriven.length) { stats.skipped.push(`${side}: not driven: ${notDriven.join(',')}`); continue; }
      if (contactMasks && chain.some(n => drive.get(n)?.kind !== 'bone')) throw new Error(`guContact ccd requires direct GU leg correspondences: ${chain.join(',')}`);
      const arr = side === 'L' ? S.footL : S.footR;
      const vals = arr.filter(x => x !== null);
      if (!vals.length) { stats.skipped.push(`${side}: no GU foot series`); continue; }
      const guMin = Math.min(...vals);
      const nB = chain.length, plane = groundHost[side];
      const Q = chain.map(n => bld.worldQ.get(n).slice());
      const P = chain.map(n => bld.worldP.get(n).map(v => v.slice()));
      // the local translation each segment really carries in this pose (the writer puts the bind back for a
      // driven bone, so this equals `listBone.t`; it is READ rather than assumed)
      const T = chain.map(() => null);
      for (let i = 1; i < nB; i += 1) {
        T[i] = [];
        for (let f = 0; f <= hostFrames; f += 1) T[i].push(qrot(qinv(Q[i - 1][f]), sub3(P[i][f], P[i - 1][f])));
      }
      const target = new Array(hostFrames + 1).fill(null);
      let fr = 0, clamped = 0, shortMax = 0, shortAt = null;
      for (let f = 0; f <= hostFrames; f += 1) {
        if (contactMasks && !contactMasks[side]?.[f]) continue;
        if (!isFootContact(arr, f, guMin, 0.02)) continue;            // the frames the feet gate scores
        fr += 1;
        const H = P[0][f], Pb = P[nB - 1][f];
        // reach limit = the SUM of the chain's own segment lengths (the leg straightened), not the straight-line
        // knee->support span of the current pose: everything below the knee is BENT right now, and straightening it
        // is part of what the solve may spend. Past that sum the foot cannot reach its plane and the frame is
        // CLAMPED along the target direction and counted - never stretched.
        let reach = 0;
        for (let i = 1; i < nB; i += 1) reach += len3(T[i][f]);
        const dv = sub3([Pb[0], plane, Pb[2]], H);
        let d = len3(dv);
        if (!(d > 1e-6)) continue;
        const u = unit3(dv);
        const put = dd => [H[0] + u[0] * dd, H[1] + u[1] * dd, H[2] + u[2] * dd];
        let tgt = [Pb[0], plane, Pb[2]];
        if (d > reach) {                                               // clamp: never past the measured chain
          d = reach; tgt = put(d); clamped += 1;
          const short = Math.abs(tgt[1] - plane);
          if (short > shortMax) { shortMax = short; shortAt = { side, frame: f, want: +Math.abs(plane - Pb[1]).toFixed(4) }; }
        }
        target[f] = tgt;
        // CCD down the chain (the hip .. the last bone BEFORE the support bone): each joint is rotated about its own
        // head by the minimal world-space arc that points the SUPPORT bone's head at the target. A minimal arc adds no
        // twist, so the authored bend plane survives as far as the target allows and no joint moves more than the
        // reach needs. The support bone's own world ORIENTATION is never touched (`k2 < nB - 1`), so the sole keeps
        // the attitude the clip authored and the contact patch is not rolled.
        for (let it = 0; it < 32; it += 1) {
          for (let i = nB - 2; i >= 0; i -= 1) {
            const J = P[i][f];
            const va = sub3(P[nB - 1][f], J), vb = sub3(tgt, J);
            if (len3(va) < 1e-9 || len3(vb) < 1e-9) continue;
            const qd = quatFromTo(unit3(va), unit3(vb));
            for (let k2 = i; k2 < nB - 1; k2 += 1) Q[k2][f] = qnorm(qmul(qd, Q[k2][f]));
            for (let k2 = i + 1; k2 < nB; k2 += 1) {                    // positions follow, top-down
              const o = qrot(Q[k2 - 1][f], T[k2][f]);
              P[k2][f] = [P[k2 - 1][f][0] + o[0], P[k2 - 1][f][1] + o[1], P[k2 - 1][f][2] + o[2]];
            }
          }
          if (len3(sub3(P[nB - 1][f], tgt)) < 5e-4) break;
        }
      }
      if (contactWorldQ) chain.forEach((n, i) => contactWorldQ.set(n, Q[i]));
      // quantise exactly the way the row will carry it, then re-derive the world pose from the DECODED quats - so the
      // number this stage judges is the pose the bytes play, not an ideal one (same rule as buildAll's pass)
      const Qq = chain.map(() => new Array(hostFrames + 1));
      for (let i = 0; i < nB; i += 1) {
        const parentQ = i === 0 ? bld.worldQ.get(parentOf.get(chain[0])) : Qq[i - 1];
        const loc = [];
        for (let f = 0; f <= hostFrames; f += 1) loc.push(qnorm(qmul(qinv(parentQ[f]), Q[i][f])));
        const e = encodeRotation(loc, rotFmt), dq = decodeQuatSeries(e, hostFrames + 1);
        for (let f = 0; f <= hostFrames; f += 1) Qq[i][f] = qnorm(qmul(parentQ[f], dq[f]));
      }
      const Pq = chain.map(() => new Array(hostFrames + 1));
      for (let f = 0; f <= hostFrames; f += 1) Pq[0][f] = P[0][f].slice();
      for (let i = 1; i < nB; i += 1) for (let f = 0; f <= hostFrames; f += 1) {
        const o = qrot(Qq[i - 1][f], T[i][f]);
        Pq[i][f] = [Pq[i - 1][f][0] + o[0], Pq[i - 1][f][1] + o[1], Pq[i - 1][f][2] + o[2]];
      }
      let sDev = 0, sDevAt = null;
      for (let f = 0; f <= hostFrames; f += 1) {
        if (contactMasks && !contactMasks[side]?.[f]) continue;
        if (!isFootContact(arr, f, guMin, 0.02)) continue;
        const dev = Math.abs(Pq[nB - 1][f][1] - plane);
        if (dev > sDev) { sDev = dev; sDevAt = { side, frame: f }; }
        if (target[f]) stats.posErr = Math.max(stats.posErr, len3(sub3(Pq[nB - 1][f], target[f])));
      }
      for (let i = 0; i < nB; i += 1) {
        wq.set(chain[i], Qq[i]); wp.set(chain[i], Pq[i]);
        const old = bld.localsQ.get(chain[i]);
        const parentQ = i === 0 ? bld.worldQ.get(parentOf.get(chain[0])) : Qq[i - 1];
        lq.set(chain[i], Qq[i].map((q, f) => ({ q: qnorm(qmul(qinv(parentQ[f]), q)), t: old[f].t })));
        stats.bones.push(chain[i]);
      }
      stats.sides[side] = { frames: fr, clamped, shortMax: +shortMax.toFixed(4), shortAt, devMax: +sDev.toFixed(4), devAt: sDevAt };
      if (contactMasks) stats.sides[side].bones = chain.slice();
      stats.frames += fr;
      if (sDev > stats.devMax) { stats.devMax = sDev; stats.devAt = sDevAt; }
      if (shortMax > stats.shortMax) { stats.shortMax = shortMax; stats.shortAt = shortAt; }
      stats.clamped += clamped;
    }
    stats.devMax = +stats.devMax.toFixed(4);
    stats.shortMax = +stats.shortMax.toFixed(4);
    stats.posErr = +stats.posErr.toFixed(6);
    return { build: { ...bld, worldQ: wq, worldP: wp, localsQ: lq }, stats, ...(contactWorldQ ? { contactWorldQ } : {}) };
  };
  // planted-frame mask on the GU series, per clip and per foot (`plantedMaskFor`: within CLIP_PLANT_BAND of THIS
  // clip's own foot minimum AND that minimum within CLIP_GROUND_TOL of the case reference). The body solve below and
  // every IK pair read this same mask, so a clip with no eligible ground gets no body shift and no hold at all.
  const plantedMask = plantedMaskOf(S, hostFrames);
  const clipGround = { L: clipGroundFor(S, guFootL), R: clipGroundFor(S, guFootR) };
  r.guGroundPlane = { L: +guGround.L.toFixed(3), R: +guGround.R.toFixed(3) };   // the case REFERENCE, not a plant plane
  r.guGroundClip = { L: clipGround.L.min == null ? null : +clipGround.L.min.toFixed(3),
    R: clipGround.R.min == null ? null : +clipGround.R.min.toFixed(3),
    tol: CLIP_GROUND_TOL, band: CLIP_PLANT_BAND, eligible: { L: clipGround.L.eligible, R: clipGround.R.eligible },
    plantFrames: { L: plantedMask.L.filter(Boolean).length, R: plantedMask.R.filter(Boolean).length } };
  r.hostFootPlane = { L: +hostFootPlane.L.toFixed(3), R: +hostFootPlane.R.toFixed(3), bind: { L: +hostFootPlane.bind.L.toFixed(3), R: +hostFootPlane.bind.R.toFixed(3) }, clips: hostFootPlane.clips, bone: hostFootPlane.bone,
    // v8 GroundPlaneLowEdge: the plane is `groundRef` (ground level); `median` is what the plane used to be, kept so a
    // two-level list is visible here instead of re-derived; `fallback` names a side that had to use `bind`.
    median: hostFootPlane.median, groundRef: hostFootPlane.groundRef, fallback: hostFootPlane.fallback, source: hostFootPlane.source };
  let cogT = cogT0;
  let build = buildAll(cogT);
  // ---- planted-feet anchor (runs BEFORE legIkMatchGu so footPlant never wipes CCD leg solve!) ----
  let footShift = 0, footShiftMax = 0;
  const footPlantMode = caseJson.footPlant ?? 'frame';
  {
    const anyPlant = plantedMask.L.some(Boolean) || plantedMask.R.some(Boolean);
    let dyConst = 0;
    if (!anyPlant && (clipGround.L.ok || clipGround.R.ok)) {
      const cand = [];
      for (const [side, nm] of [['L', supBone.L], ['R', supBone.R]]) {
        if (!nm || !clipGround[side].ok) continue;
        let y = Infinity;
        for (const p of build.worldP.get(nm) ?? []) if (Number.isFinite(p[1]) && p[1] < y) y = p[1];
        if (Number.isFinite(y)) cand.push(groundHost[side] - y);
      }
      if (cand.length) dyConst = Math.max(...cand);
    }
    const raw = [];
    for (let f = 0; f <= hostFrames; f += 1) {
      const cand = [];
      if (plantedMask.L[f] && supBone.L) cand.push(groundHost.L - build.worldP.get(supBone.L)[f][1]);
      if (plantedMask.R[f] && supBone.R) cand.push(groundHost.R - build.worldP.get(supBone.R)[f][1]);
      raw.push(cand.length ? Math.max(...cand) : null);
    }
    const filled = anyPlant ? raw.slice() : raw.map(() => (footPlantMode === 'none' ? 0 : dyConst));
    if (anyPlant) {
      const anchors = [];
      for (let f = 0; f <= hostFrames; f += 1) if (raw[f] !== null) anchors.push(f);
      if (anchors.length) {
        const f0 = anchors[0], fN = anchors[anchors.length - 1];
        for (let f = 0; f < f0; f += 1) filled[f] = filled[f0];
        for (let f = fN + 1; f <= hostFrames; f += 1) filled[f] = filled[fN];
        for (let i = 0; i + 1 < anchors.length; i += 1) {
          const a = anchors[i], b = anchors[i + 1];
          for (let f = a + 1; f < b; f += 1) filled[f] = filled[a] + (filled[b] - filled[a]) * ((f - a) / (b - a));
        }
      } else for (let f = 0; f <= hostFrames; f += 1) filled[f] = 0;
    }
    let dy;
    if (footPlantMode === 'none') dy = filled.map(() => 0);
    else if (footPlantMode === 'mean') { const m = filled.reduce((a, b) => a + b, 0) / filled.length; dy = filled.map(() => m); }
    else dy = filled.slice();
    footShift = dy.reduce((a, b) => a + b, 0) / dy.length;
    footShiftMax = Math.max(...dy.map(Math.abs));
    let stepMax = 0; for (let f = 1; f < dy.length; f += 1) stepMax = Math.max(stepMax, Math.abs(dy[f] - dy[f - 1]));
    const moved = dy.some(x => Math.abs(x) > 1e-4);
    if (moved) {
      cogT = cogT.map((t, f) => {
        const off = qrot(qinv(build.worldQ.get('Root')[f]), [0, dy[f], 0]);
        return t.map((x, i) => x + off[i]);
      });
      build = buildAll(cogT);
    }
    r.footShiftCurve = { mode: footPlantMode, mean: +footShift.toFixed(3), max: +footShiftMax.toFixed(3),
      frames: raw.filter(x => x !== null).length,
      fill: anyPlant ? 'ramp' : 'const', stepMax: +stepMax.toFixed(4),
      align: anyPlant || footPlantMode === 'none' ? null : +dyConst.toFixed(3) };
  }
  r.footShift = +footShift.toFixed(4);
  // Optional 3D leg CCD match (`legIkMatchGu: true`): runs AFTER footPlant so grounded hip H solves cleanly
  // onto the exact scaled GU 3D foot position and is never wiped by a subsequent buildAll(cogT).
  if (caseJson.legIkMatchGu) {
    const wq = new Map(build.worldQ), wp = new Map(build.worldP), lq = new Map(build.localsQ);
    const legMatchStats = {};
    for (const [side, guFoot] of [['L', guFootL], ['R', guFootR]]) {
      const sup = supBone[side];
      if (!sup || guFoot < 0) continue;
      const root = `${side}_Leg_00`;
      const chain = [];
      for (let n = sup; n; n = parentOf.get(n)) { chain.unshift(n); if (n === root) break; }
      if (chain[0] !== root || chain.length < 3 || chain.some(n => !drive.has(n))) continue;
      const nB = chain.length;
      const Q = chain.map(n => build.worldQ.get(n).slice());
      const P = chain.map(n => build.worldP.get(n).map(v => v.slice()));
      const T = chain.map(() => null);
      for (let i = 1; i < nB; i += 1) {
        T[i] = [];
        for (let f = 0; f <= hostFrames; f += 1) T[i].push(qrot(qinv(Q[i - 1][f]), sub3(P[i][f], P[i - 1][f])));
      }
      let maxErr = 0, clamped = 0;
      for (let f = 0; f <= hostFrames; f += 1) {
        const H = P[0][f];
        const guW = S.hasCodeYaw ? qrot(S.codeRootQ[f], S.poses[f].Wp[guFoot]) : S.poses[f].Wp[guFoot];
        const cogShiftY = cogYOffsetCurve ? cogYOffsetCurve[f] : 0;
        let tgt = [
          rootT[f][0] + guW[0] * TRANSLATION_SCALE,
          rootT[f][1] + guW[1] * TRANSLATION_SCALE + cogShiftY,
          rootT[f][2] + guW[2] * TRANSLATION_SCALE,
        ];
        let reach = 0;
        for (let i = 1; i < nB; i += 1) reach += len3(T[i][f]);
        const dv = sub3(tgt, H), d = len3(dv);
        if (d > reach && d > 1e-6) {
          const u = unit3(dv);
          tgt = [H[0] + u[0] * reach, H[1] + u[1] * reach, H[2] + u[2] * reach];
          clamped += 1;
        }
        for (let it = 0; it < 28; it += 1) {
          for (let i = nB - 2; i >= 0; i -= 1) {
            const J = P[i][f];
            const va = sub3(P[nB - 1][f], J), vb = sub3(tgt, J);
            if (len3(va) < 1e-9 || len3(vb) < 1e-9) continue;
            const qd = quatFromTo(unit3(va), unit3(vb));
            for (let k2 = i; k2 < nB - 1; k2 += 1) Q[k2][f] = qnorm(qmul(qd, Q[k2][f]));
            for (let k2 = i + 1; k2 < nB; k2 += 1) {
              const o = qrot(Q[k2 - 1][f], T[k2][f]);
              P[k2][f] = [P[k2 - 1][f][0] + o[0], P[k2 - 1][f][1] + o[1], P[k2 - 1][f][2] + o[2]];
            }
          }
          if (len3(sub3(P[nB - 1][f], tgt)) < 5e-4) break;
        }
      }
      const Qq = chain.map(() => new Array(hostFrames + 1));
      for (let i = 0; i < nB; i += 1) {
        const parentQ = i === 0 ? build.worldQ.get(parentOf.get(chain[0])) : Qq[i - 1];
        const loc = [];
        for (let f = 0; f <= hostFrames; f += 1) loc.push(qnorm(qmul(qinv(parentQ[f]), Q[i][f])));
        const e = encodeRotation(loc, rotFmt), dq = decodeQuatSeries(e, hostFrames + 1);
        for (let f = 0; f <= hostFrames; f += 1) Qq[i][f] = qnorm(qmul(parentQ[f], dq[f]));
      }
      const Pq = chain.map(() => new Array(hostFrames + 1));
      for (let f = 0; f <= hostFrames; f += 1) Pq[0][f] = P[0][f].slice();
      for (let i = 1; i < nB; i += 1) for (let f = 0; f <= hostFrames; f += 1) {
        const o = qrot(Qq[i - 1][f], T[i][f]);
        Pq[i][f] = [Pq[i - 1][f][0] + o[0], Pq[i - 1][f][1] + o[1], Pq[i - 1][f][2] + o[2]];
      }
      for (let f = 0; f <= hostFrames; f += 1) {
        const guW = S.hasCodeYaw ? qrot(S.codeRootQ[f], S.poses[f].Wp[guFoot]) : S.poses[f].Wp[guFoot];
        const cogShiftY = cogYOffsetCurve ? cogYOffsetCurve[f] : 0;
        const tgt = [
          rootT[f][0] + guW[0] * TRANSLATION_SCALE,
          rootT[f][1] + guW[1] * TRANSLATION_SCALE + cogShiftY,
          rootT[f][2] + guW[2] * TRANSLATION_SCALE,
        ];
        maxErr = Math.max(maxErr, len3(sub3(Pq[nB - 1][f], tgt)));
      }
      for (let i = 0; i < nB; i += 1) {
        wq.set(chain[i], Qq[i]); wp.set(chain[i], Pq[i]);
        const old = build.localsQ.get(chain[i]);
        const parentQ = i === 0 ? build.worldQ.get(parentOf.get(chain[0])) : Qq[i - 1];
        lq.set(chain[i], Qq[i].map((q, f) => ({ q: qnorm(qmul(qinv(parentQ[f]), q)), t: old[f].t })));
      }
      const chainSet = new Set(chain);
      for (const n of order) {
        if (chainSet.has(n)) continue;
        const p = parentOf.get(n);
        if (!p || !wq.has(p)) continue;
        let anc = p, inSub = false;
        while (anc) { if (chainSet.has(anc)) { inSub = true; break; } anc = parentOf.get(anc); }
        if (!inSub) continue;
        const loc = lq.get(n);
        const pqArr = wq.get(p), ppArr = wp.get(p);
        const nq = [], np = [];
        for (let f = 0; f <= hostFrames; f += 1) {
          nq.push(qnorm(qmul(pqArr[f], loc[f].q)));
          np.push(qrot(pqArr[f], loc[f].t).map((x, c) => x + ppArr[f][c]));
        }
        wq.set(n, nq); wp.set(n, np);
      }
      legMatchStats[side] = { maxErrM: +maxErr.toFixed(4), clamped };
    }
    build = { ...build, worldQ: wq, worldP: wp, localsQ: lq };
    r.legIkMatchGu = legMatchStats;
  }
  // A body-height solve that moves the body further than a whole leg is not a plant correction: it is the
  // signature of a wrong foot plane / plant mask (bank 100, em001_00: a plane at +0.321/+0.187 over per-clip
  // minima of -5.41..+0.32 planted 86..147 frames of aerial clips and shifted the body 2-4 m onto the floor;
  // em012_00 bank 4: the 17.8 m wall plane lifted five ground clips by 14.3-16.7 m).
  // v8 GroundPlaneLowEdge: recorded as a NAMED gate, `feetPlaneShift`, with its two numbers in `planeShiftGate`
  // (slot, shift, leg length) instead of as free text in `footShiftWarning`. It is SOFT: the name is not in the HARD
  // list (`:HARD` below), so no exit code and no stage `ok` depends on it -
  //   * retarget-x `hardFail` reads the HARD list only (a non-HARD FAIL is `softFail`: QUALITY line, exit 0 unless
  //     `--strict-quality`);
  //   * port-monster's motions `ok` is built from its `gates` table, never from `slotGates` (B23, unchanged);
  //   * newstate's `rtOk` reads the HARD list and records quality as the SOFT gate `motion.retarget.quality.bankN`.
  // So trees that ship today with a large shift keep building (em005_00_03/07 measured 3.40-4.82 m against
  // 3.17-3.66 m legs); what changes is that the stage record names the slot and carries the values.
  const planeShiftOk = !(footShiftMax > legLenHost);
  const planeShiftGate = { gate: 'feetPlaneShift', soft: true, ok: planeShiftOk, slot: r.slotId ?? slotRec.slotId,
    shift: +footShiftMax.toFixed(3), legLen: +legLenHost.toFixed(3), limit: 'legLenHost',
    ratio: +(footShiftMax / (legLenHost || 1)).toFixed(2),
    detail: planeShiftOk
      ? `body shift ${footShiftMax.toFixed(3)} m <= leg length ${legLenHost.toFixed(3)} m`
      : `body shift ${footShiftMax.toFixed(3)} m > leg length ${legLenHost.toFixed(3)} m `
        + `(${(footShiftMax / (legLenHost || 1)).toFixed(2)}x): suspect the foot plane (hostFootPlane) or the plant mask` };
  r.planeShiftGate = planeShiftGate;
  if (!planeShiftOk) {
    const msg = `${HOST.motlist}: SOFT feetPlaneShift slot ${planeShiftGate.slot} - ${planeShiftGate.detail}`;
    console.error(msg); notes.push(msg);
    r.footShiftWarning = planeShiftGate.detail;   // kept: trees and readers already carry this key
  }
  r.cogMode = (r.cogMode ?? '') + (footShiftMax > 1e-4 ? ` + foot-plant Y solve (mean ${footShift.toFixed(3)} m, max |${footShiftMax.toFixed(3)}| m)` : '');
  let { worldQ, worldP, localsQ, ikT, ikQ } = build;
  // ---- v4: the IK effector rows are the TARGETS the engine solves the legs toward (FootPinScan: frozen effector
  // rows pin the feet in game), not a copy of the FK feet. On a plant run the target holds the run's mean XZ (no
  // sliding) with Y on the host foot plane; on swing frames it is the FK foot; the first/last `ikBlend` frames of
  // each run interpolate between the two. This is how the non-supporting foot is pulled down without touching the
  // bone tracks (the engine's own leg IK does the solve).
  // plant runs (plantRunsFor above: split when the GU foot drifts more than ikRunDrift, 0.15 m, in XZ from the
  // run's first planted frame - a long run of a moving foot cannot be held to one point without pulling the target
  // out of reach). The gates below receive these exact runs, so they judge the held frames that were written.
  const runDrift = caseJson.ikRunDrift ?? 0.15;
  const plantRuns = { L: plantRunsFor(plantedMask.L, S, guFootL, hostFrames, runDrift), R: plantRunsFor(plantedMask.R, S, guFootR, hostFrames, runDrift) };
  r.ikRunDrift = runDrift;
  r.ikRunSpace = ROOT_POLICY === 'gu-only' ? 'GU bone Wp * scale + usage-4 Root delta (XZ metres)' : 'legacy GU bone Wp * scale (XZ metres)';
  r.plantRuns = plantRuns;
  const ikBlend = caseJson.ikBlend ?? 3;
  // v7: per pair - its own host plane (median of the list's per-clip minima of the pair's TARGET), its own GU plant
  // mask/runs (drift split), its own hold. A pair without a GU anchor has no mask and no runs: its row follows the
  // FK target on every frame (`follow-fk`), which is the fix for the "frozen IK effector" defect.
  // v7e E3: the EFFECTOR keeps aiming at its jmap target (that is what the engine solves for; em023/em024/em027 legs
  // target L/R_Leg_03 = the ankle), but the PLANT and the PLANE belong to the pair's CONTACT bone = the deepest Foot bone
  // below the target that this list animates (L/R_Foot_00 under L/R_Leg_03). For a Foot target the contact is the target, so
  // em004/em100 keep their v6 numbers exactly.
  for (const p of IK) {
    p.contact = contactBoneOf(p.target);
    const plT = planeOfBone(p.target), plC = planeOfBone(p.contact);
    p.targetPlane = plT.plane ?? (bindP(p.target) ? bindP(p.target)[1] : 0);
    p.plane = plC.plane ?? p.targetPlane;
    p.planeClips = plC.clips;
    // v7e E2: an ANCESTOR anchor is not a contact point when its case-level standing height sits far above the pair plane
    // (em023 arms: the GU wrist stands 2.6-2.7 m above its own lowest point while the hand plane is 0.18-0.22 m -> the mask
    // is true on every frame). Such a pair follows the FK target instead (no hold) and says so.
    p.anchorGuard = null;
    if (p.anchor && p.anchor.how.startsWith('ancestor') && p.guBone >= 0) {
      const g = guGroundFor(p.guBone), dy = g - p.plane;
      if (dy > 0.30) {
        p.anchorGuard = 'ancestor anchor (' + p.anchor.how + ') stands ' + dy.toFixed(2) + ' m above the pair plane ' + p.plane.toFixed(3) + ' -> mask meaningless, follow-fk';
        p.followFk = true;
      }
    }
    const maskAnchor = p.maskAnchor ?? p.guBone;
    p.mask = p.followFk ? null : plantedMaskFor(S, hostFrames, maskAnchor);
    p.runs = p.mask ? plantRunsFor(p.mask, S, maskAnchor, hostFrames, runDrift) : [];
  }
  if (ROOT_POLICY === 'gu-only') {
    // Exact, unrounded coordinates and masks consumed by run splitting; independent controls can re-partition them.
    // Separate Root travel from bone coordinates so an omitted/double-scaled Root term can be falsified.
    r.ikRunRootXZ = S.rootDelta.map(d => [d[0], d[2]]);
    r.ikRunInputs = IK.map(p => {
      const g = p.maskAnchor ?? p.guBone;
      return { effector: p.effector, guBone: g, followFk: p.followFk, mask: p.mask,
        boneXZMetres: g >= 0 ? S.poses.map(P => [0, 2].map(c => COG_BASE === 'gu-absolute'
          ? (P.Wp[g][c] - P.T[guCog][c]) * SCALE + P.T[guCog][c] * TRANSLATION_SCALE : P.Wp[g][c] * SCALE)) : null };
    });
  }
  // The writer's IK target rows for a given pose, in world space (their Root-relative form is built after the seam
  // alignment). A function because the alignment has to evaluate candidate body heights with the very same target
  // computation the gates score - see the SeamAlign note.
  const pairNoFloorClamp = !!(pair.noFloorClamp || (caseJson.ikAllowAirborneNegative && !(plantRuns.L.length || plantRuns.R.length)));
  Object.defineProperty(r, '_noFloorClamp', { value: pairNoFloorClamp, enumerable: false });
  Object.defineProperty(r, '_pairRootPolicy', { value: pairRootPolicy, enumerable: false });
  const ikTargetsOf = wp => {
    const out = IK.map(() => []);
    IK.forEach((p, i) => {
      const fk = wp.get(p.target);
      // F2 (v7b, XRetV6X fix 2): swing-frame target clamped up to host plane on grounded clips.
      // Exception (`pair.noFloorClamp` or `ikAllowAirborneNegative` on `noPlant` airborne/flip clips):
      // air-origin clips legitimately dangle/flip feet below Root; clamping to +0.16m yanks airborne feet upward.
      const fkC = p.contact === p.target ? fk : wp.get(p.contact);
      let clamped = 0;
      for (let f = 0; f <= hostFrames; f += 1) {
        const lift = pairNoFloorClamp ? 0 : Math.max(0, p.plane - fkC[f][1]);
        if (lift > 0) clamped += 1;
        out[i].push([fk[f][0], fk[f][1] + lift, fk[f][2]]);
      }
      p.clampedFrames = clamped;
      if (!pairNoFloorClamp) for (const [a, b] of p.runs) {
        let cx = 0, cz = 0;
        for (let f = a; f <= b; f += 1) { cx += fk[f][0]; cz += fk[f][2]; }
        cx /= (b - a + 1); cz /= (b - a + 1);
        for (let f = a; f <= b; f += 1) {
          // v7e E3: on a held frame the target moves with the FK target and is shifted so the CONTACT bone sits exactly on its
          // plane (XZ is the run's held mean). Contact == target reduces to the old constant [cx, plane, cz].
          const held = [cx, fk[f][1] + (p.plane - fkC[f][1]), cz];
          // 0 at the first/last planted frame (pure FK target), 1 from `ikBlend` frames inside the run onward
          const w = Math.min(1, Math.min(f - a, b - f) / Math.max(1, ikBlend));
          out[i][f] = out[i][f].map((v, k) => v + (held[k] - v) * w);
        }
      }
    });
    return out;
  };
  // ---- the state-boundary seam, removed as far as the pose can absorb it (2026-11-08 SeamAlign) ----
  // `seam` (measured on the bytes that ship, in the verification loop below) is how far the body offset Cog-Root sits
  // from the offset of the payload this slot REPLACED, at frame 0 (state entry) and at the last frame (state exit). The
  // state machine plays this clip from frame 0 and hands over to the next state's clip at the end, so that difference
  // is played as a body pop. Remove it by moving the body-height curve - the Cog translation, which is where the
  // height lives: Cog - Root is qrot(RootQ, cogT) exactly, so the Root TRANSLATION cancels and a Root-Y shift would only
  // translate the whole rig (planted feet included) without changing Cog-Root at all.
  // Shape: ONE linear ramp through both residuals,
  //   d(f) = d0 + (dN - d0) * f / hostFrames,   d0 = cogBase(0) - cogT(0), dN = cogBase(N) - cogT(N)
  // exact at both ends by construction, and linear, so it adds no curvature: the clip's own rise and fall survives
  // (bank 100 slot 109 travels 0.43 m of Cog Y and keeps every metre of it). A constant shift cannot do the job - it
  // zeroes one end and leaves |dN - d0| popping at the other (bank 100 slot 106: 1.24 m in, 2.15 m out -> 0.91 m) -
  // and a per-frame curve fitted over the whole clip would overwrite the GU body motion with the replaced clip's.
  // HOW FAR IT MAY GO: a body lift is only free while the shipped geometry still closes. The IK targets that are held
  // on their plane do NOT move with the body (their Y is plane-anchored and their XZ is the run's mean FK XZ), while
  // the limb roots do, so the limb has to span the extra height; and a planted FK foot must not be pushed under its
  // plane. Both are MEASURED on the candidate pose (below) and the ramp is scaled to the largest fraction that fits, so
  // the seam that survives is reported - and FAILS the gate. That is what "this clip cannot be made to fit" means
  // here, instead of shipping a pose whose held contacts are out of the limb's reach.
  // `seamGain` (case or pair, default 1) scales the request; `alignSeam: false` = no ramp, which reproduces the
  // pre-SeamAlign bytes bit for bit.
  let seamAlign = null;
  {
    const gain = pair.seamGain ?? caseJson.seamGain ?? ((pair.alignSeam ?? caseJson.alignSeam) === false ? 0 : 1);
    // OPT-IN, default OFF (`seamRampFootLift`, per pair or per case). It turns on TWO things that belong together:
    // the two-sided foot term of the ramp feasibility test below, and the leg re-solve (`groundLockPose`) that can
    // pay a ramp with the leg chains. Absent = the pre-2026-11-10 behaviour, byte for byte: `trial()` does not
    // compute the lift and `worse()` never compares it. It is opt-in because the shipped corpora of other ports were
    // retargeted under the one-sided rule, and adopting the two-sided one turns some of their passing clips into
    // seam failures - that decision belongs to the port that owns the case, not to this tool.
    const footLift = pair.seamRampFootLift ?? caseJson.seamRampFootLift ?? false;
    const cBlk = baseModel.payloads[kBase]?.rows.find(row => SKL.bones.find(b => b.hash === row.hash)?.name === 'Cog')?.blocks.find(b => b.ch === 0);
    const cB = cBlk ? curveCached(cBlk) : null;
    const cogB = f => (cB && keyAt(cB, f, false)) || listBone.get('Cog').t.slice();
    const d0 = sub3(cogB(0), cogT[0]), dN = sub3(cogB(hostFrames), cogT[hostFrames]);
    const l0 = len3(d0), lN = len3(dN), n = Math.max(1, hostFrames);
    // RX_SEAM_DEBUG: a seam that the bisection cannot remove is either the base clip's own entry/exit mismatch or a
    // pose the ramp cannot pay for. Which one is only visible from the numbers at both ends, so print them on demand.
    if (process.env.RX_SEAM_DEBUG) {
      const fr = cB ? cB.ts : null;
      console.error(`[seamdbg] slot=${r.slotId} hostFrames=${hostFrames} baseKeys=${fr ? fr.length : 0} baseRange=${fr ? `${fr[0]}..${fr[fr.length - 1]}` : "none"}`
        + ` |d0|=${l0.toFixed(3)} |dN|=${lN.toFixed(3)}`
        + ` cogB0=[${cogB(0).map((x) => x.toFixed(3))}] cogT0=[${cogT[0].map((x) => x.toFixed(3))}]`
        + ` cogBN=[${cogB(hostFrames).map((x) => x.toFixed(3))}] cogTN=[${cogT[hostFrames].map((x) => x.toFixed(3))}]`);
    }
    // HOW FAR IT MAY GO, measured instead of modelled: build the candidate pose, run the writer's own target
    // computation on it, and score the two quantities ikReach and footBelowPlane are computed from - the distance from
    // each shipped target to its limb root, and how deep each planted FK foot sits under its plane. The bar is the
    // pose WITHOUT the ramp, per frame and per foot, so a ramp may neither create a violation nor deepen an existing
    // one (em057 slot 108 already has 49 unreachable arm frames; those must not block the join, and the join must not
    // make them worse). Bisection because "the largest fraction that fits" is then exactly what the gates will see.
    // TWO-SIDED since 2026-11-10 (SeamRampLift): the foot term used to be `below` only - `groundHost - fkf[f][1]`,
    // positive only when a planted foot sits UNDER its plane. A ramp that LIFTS the body lifts every planted foot with
    // it, which is the far more common failure (a donor clip retargeted onto a host whose bind stance is lower asks
    // for a 1.4 m body lift), and `below` stayed 0 for it: `above` is that missing quantity, measured on the same
    // frames with the same `isFootContact`, and compared against the same 0.05 m floor (`feetFk`'s limit) with the
    // same "may not create a violation nor deepen an existing one" bar. Without it the bisection was skipped for every
    // upward ramp (`full.w === 0` by construction) and the FULL ramp shipped: case-3-3.json ended at
    // seam 0 / footDeviation 1.6016 m, case-dashbitemid-214.json at 0 / 1.6672 m.
    const trial = sc => {
      const t2 = cogT.map((t, f) => { const u = f / n; return t.map((x, c) => x + (d0[c] + (dN[c] - d0[c]) * u) * gain * sc); });
      const b2 = buildAll(t2), tg = ikTargetsOf(b2.worldP);
      const dist = IK.map((p, i) => {
        const rw = p.root ? b2.worldP.get(p.root) : null;
        const d = new Float64Array(hostFrames + 1);
        if (rw) for (let f = 0; f <= hostFrames; f += 1) d[f] = len3(sub3(tg[i][f], rw[f]));
        return d;
      });
      const below = { L: 0, R: 0 }, above = { L: 0, R: 0 }, aboveAt = { L: -1, R: -1 };
      for (const [side, nm] of [['L', supBone.L], ['R', supBone.R]]) {
        if (!nm) continue;
        const arr = side === 'L' ? S.footL : S.footR;
        const guMin = Math.min(...arr.filter(x => x !== null));
        const fkf = b2.worldP.get(nm);
        if (!Number.isFinite(guMin) || !fkf) continue;
        for (let f = 0; f <= hostFrames; f += 1) {
          if (!isFootContact(arr, f, guMin, 0.02)) continue;       // the frames footBelowPlane is scored on
          below[side] = Math.max(below[side], groundHost[side] - fkf[f][1]);
          // the other side of the same measurement: how far this planted foot is LIFTED off its plane. Only with
          // `seamRampFootLift` - the default path must stay exactly what it was.
          if (footLift) {
            const lifted = fkf[f][1] - groundHost[side];
            if (lifted > above[side]) { above[side] = lifted; aboveAt[side] = f; }
          }
        }
      }
      return { cogT: t2, build: b2, dist, below, above, aboveAt };
    };
    const worse = (a, b0) => {                                     // > 0: this ramp broke or deepened something
      let w = 0, at = null;
      IK.forEach((p, i) => {
        if (p.reach == null) return;
        for (let f = 0; f <= hostFrames; f += 1) {
          const excess = a.dist[i][f] - Math.max(p.reach, b0.dist[i][f]);
          if (excess > w) { w = excess; at = { frame: f, why: `reach ${p.effector}`, over: +excess.toFixed(4) }; }
        }
      });
      for (const side of ['L', 'R']) {
        const excess = a.below[side] - Math.max(0.05, b0.below[side]);
        if (excess > w) { w = excess; at = { frame: -1, why: `foot ${side} plane`, over: +excess.toFixed(4) }; }
        // the mirror term, only with `seamRampFootLift`: a ramp may lift a planted foot no further than it already
        // stood without the ramp, and never above `feetFk`'s 0.05 m limit - the same bar the `below` term uses
        if (footLift) {
          const lift = a.above[side] - Math.max(0.05, b0.above[side]);
          if (lift > w) { w = lift; at = { frame: a.aboveAt[side] ?? -1, why: `foot ${side} above plane`, over: +lift.toFixed(4) }; }
        }
      }
      return { w, at };
    };
    let s = 0, acc = null, bind = null;
    if (gain !== 0 && (l0 > 1e-5 || lN > 1e-5)) {
      const b0 = trial(0);
      let lo = 0, hi = 1;
      acc = trial(1);
      const full = worse(acc, b0);
      if (full.w > 1e-9) {
        bind = full.at;
        for (let it = 0; it < 10; it += 1) {
          const mid = (lo + hi) / 2, tr2 = trial(mid);
          if (worse(tr2, b0).w > 1e-9) hi = mid; else { lo = mid; acc = tr2; }
        }
        if (lo <= 1e-6) acc = null;                                // nothing fits: leave the pose untouched
        s = acc ? lo : 0;
      } else s = 1;
    }
    // `seamTestOffset` ([x,y,z], metres) is a CONTROL KNOB, not a content option: it is added to the Cog curve after the
    // feasibility solve, so the shipped pose is deliberately off by that much and the seam gate has to catch it. It is
    // kept out of `trial()` on purpose - the point of a must-fail control is a wrong pose, not a feasible one.
    const bias = pair.seamTestOffset ?? caseJson.seamTestOffset ?? null;
    // ---- SeamRampLegs (opt-in with `seamRampFootLift`): pay the ramp with the leg chains -----------------
    // When the LIFT term is what stopped the ramp, the body height the state boundary asks for IS available and only
    // the planted feet disagree with it. Re-solve those legs onto their planes on the FULL-ramp pose (`trial(1)`),
    // i.e. move the feet down to the ground instead of moving the body down off the boundary, and commit it only
    // when the solved pose passes the same statistic the feet gate uses (`groundLockPose` returns it). Otherwise
    // nothing is committed and the clamped ramp above ships - the stage is inert wherever it cannot satisfy both.
    let legLock = null;
    if (footLift && !bias && bind && /above plane$/.test(String(bind.why))
      && gain !== 0 && (l0 > 1e-5 || lN > 1e-5)) {
      const cand = trial(1);
      const solved = groundLockPose(cand.build);
      if (solved && solved.stats.devMax <= 0.05 && solved.stats.posErr <= 1e-3) { legLock = solved; s = 1; }
      else r.legSolveRejected = solved ? solved.stats : 'no side solvable';
    }
    // what the two rejected shapes would have left: the best a CONSTANT shift can do is zero the larger end, and
    // shifting by d0 leaves |dN - d0| at the exit
    const yRange = a => { const v = a.map(x => x[1]); return [+Math.min(...v).toFixed(3), +Math.max(...v).toFixed(3)]; };
    const ownBefore = yRange(cogT);
    const a0 = d0.map(x => x * gain * s), aN = dN.map(x => x * gain * s);
    const moved = gain !== 0 && s > 1e-6 && (l0 > 1e-5 || lN > 1e-5);
    if (moved || bias) {
      cogT = cogT.map((t, f) => {
        const u = f / n;
        return t.map((x, c) => x + (moved ? a0[c] + (aN[c] - a0[c]) * u : 0) + (bias ? bias[c] : 0));
      });
      build = buildAll(cogT);
      ({ worldQ, worldP, localsQ, ikT, ikQ } = build);
      if (moved) r.cogMode = (r.cogMode ?? '') + ` + seam alignment (Cog Y ${a0[1] >= 0 ? '+' : ''}${a0[1].toFixed(3)}`
        + ` -> ${aN[1] >= 0 ? '+' : ''}${aN[1].toFixed(3)} m, linear${s < 1 ? `, ${(s * 100).toFixed(0)}% of the request (${bind?.why} @${bind?.frame})` : ''})`;
    }
    if (legLock) {                       // the same `cogT` as `trial(1)`, with the leg chains solved onto their planes
      build = legLock.build;
      ({ worldQ, worldP, localsQ, ikT, ikQ } = build);
      r.cogMode = (r.cogMode ?? '') + ' + leg solve (seam ramp paid by the legs)';
    }
    seamAlign = { gain, scale: +s.toFixed(4), first: +l0.toFixed(4), last: +lN.toFixed(4),
      dy: [+d0[1].toFixed(4), +dN[1].toFixed(4)],                 // the readable part: the body was below/above by this
      dxz: [+Math.hypot(d0[0], d0[2]).toFixed(4), +Math.hypot(dN[0], dN[2]).toFixed(4)],
      appliedY: [+(d0[1] * gain * s).toFixed(4), +(dN[1] * gain * s).toFixed(4)], slopeY: +((dN[1] - d0[1]) * gain * s / n).toFixed(5),
      constBest: +Math.max(l0, lN).toFixed(4), constTail: +len3(sub3(dN, d0)).toFixed(4),
      ownCogY: { before: ownBefore, after: yRange(cogT) },        // the clip's own rise/fall, before and after the ramp
      binding: bind,                                              // which bound stopped the ramp, if any
      ...(legLock ? { legSolve: legLock.stats } : {}),
      ...(bias ? { testBias: bias } : {}) };
    if (moved && Math.max(...a0.map(Math.abs), ...aN.map(Math.abs)) > legLenHost) {
      const msg = `${listFile} slot ${pair.slotId}: the seam alignment moves the body `
        + `${Math.max(...a0.map(Math.abs), ...aN.map(Math.abs)).toFixed(3)} m, more than the leg (${legLenHost.toFixed(3)} m) - `
        + `the pose it has to join is further from this clip's ground than a leg can bridge`;
      notes.push(msg); seamAlign.overLeg = true;
    }
  }
  r.seamAlign = seamAlign;
  if (GU_CONTACT === 'ccd') {
    if (S.rootRotation) throw new Error('guContact ccd requires GU Root rotation absence and a Root-bind-normalized seed');
    const rb = rowsByName.get('Root')?.blocks.find(b => b.ch === 1), rootCurve = rb ? curveCached(rb) : null;
    if (rb && !rootCurve) throw new Error('guContact ccd cannot decode seed Root rotation');
    const bindRootQ = qnorm(listBone.get('Root').q);
    for (let f = 0; f <= hostFrames; f += 1) {
      const q = rootCurve ? keyAt(rootCurve, f, true) : bindRootQ;
      if (!q || !q.every(Number.isFinite) || Math.abs(Math.abs(qnorm(q).reduce((s, x, k) => s + x * bindRootQ[k], 0)) - 1) >= 1e-6)
        throw new Error('guContact ccd refuses non-bind Root rotation (existing Root-bind identity contract)');
    }
    const contactMasks = {};
    for (const [side, anchor] of [['L', guFootL], ['R', guFootR]]) {
      const p = IK.find(p => p.side === side && p.target === supBone[side]);
      if (!p || p.followFk || p.contact !== p.target || p.guBone !== anchor || !clipGround[side].eligible)
        throw new Error(`guContact ccd lacks an eligible canonical ${side} foot target`);
      const arr = side === 'L' ? S.footL : S.footR;
      const min = Math.min(...arr.filter(Number.isFinite));
      contactMasks[side] = arr.map((_, f) => plantedMask[side][f] && isFootContact(arr, f, min, 0.02));
      if (!contactMasks[side].some(Boolean)) throw new Error(`guContact ccd has no ${side} canonical contact frames`);
    }
    const before = build, solved = groundLockPose(before, contactMasks);
    if (solved.stats.skipped.length || !solved.stats.bones.length) throw new Error(`guContact ccd cannot solve required chains: ${solved.stats.skipped.join('; ')}`);
    const boneMasks = new Map(Object.entries(solved.stats.sides).flatMap(([side, s]) => s.bones.map(n => [n, contactMasks[side]])));
    const corrected = new Map(solved.stats.bones.map(n => [n, solved.contactWorldQ.get(n).map((q, f) => boneMasks.get(n)[f] ? q : targetQ.get(n)[f])]));
    // Rebuild all descendants through the original quantised writer path, not only the CCD chain maps.
    build = buildAll(cogT, corrected);
    ({ worldQ, worldP, localsQ, ikT, ikQ } = build);
    const roundQ = q => q.map(x => +x.toFixed(9));
    r.guContact = { policy: 'ccd', rotationIdentity: 'GU-derived contact-adapted, not identical to GU source rotations',
      mask: 'canonical eligible GU foot contacts, unchanged 0.02 m gate band', contactFrames: Object.fromEntries(Object.entries(contactMasks).map(([s, m]) => [s, m.filter(Boolean).length])),
      solver: solved.stats, quaternionDecimalPlaces: 9, angleDecimalPlaces: 4,
      rotations: solved.stats.bones.map(n => ({ bone: n, guBone: drive.get(n).g, contactMask: boneMasks.get(n),
        beforeWorldQ: before.worldQ.get(n).map(roundQ), targetWorldQ: targetQ.get(n).map(roundQ) })) };
    r.cogMode += ' + explicit GU contact CCD (no donor ramp; original rotation gates retained)';
  }
  // Optional 3D FK Tail Floor Clamp (`tailFloorClamp`, default OFF for 100% backward compatibility):
  // Gently lifts local pitch along `Tail_00..Tail_05` so every bone in `bones` stays >= Root.y + minBoneY,
  // preserving exact bone lengths, temporal smoothness (`smoothFrames`), and never touching Cog or legs.
  const tfcSpec = pair.tailFloorClamp !== undefined ? pair.tailFloorClamp : (caseJson.tailFloorClamp ?? null);
  if (tfcSpec) {
    const minBoneY = typeof tfcSpec === 'object' && Number.isFinite(tfcSpec.minBoneY) ? tfcSpec.minBoneY : 0.95;
    const tipExtraY = typeof tfcSpec === 'object' && Number.isFinite(tfcSpec.tipExtraY) ? tfcSpec.tipExtraY : 0;
    const smoothFrames = typeof tfcSpec === 'object' && Number.isInteger(tfcSpec.smoothFrames) && tfcSpec.smoothFrames >= 0 ? tfcSpec.smoothFrames : 5;
    const reqBones = (typeof tfcSpec === 'object' && Array.isArray(tfcSpec.bones) && tfcSpec.bones.length >= 2)
      ? tfcSpec.bones
      : (tail?.rise?.length >= 2 ? tail.rise : ['Tail_00', 'Tail_01', 'Tail_02', 'Tail_03', 'Tail_04', 'Tail_05', 'Tail_06']);
    const chain = reqBones.filter(n => listBone.has(n) && drive.has(n));
    let chainValid = chain.length >= 2;
    for (let i = 1; i < chain.length; i += 1) {
      if (parentOf.get(chain[i]) !== chain[i - 1]) { chainValid = false; break; }
    }
    if (chainValid) {
      const nB = chain.length;
      const jWeights = (typeof tfcSpec === 'object' && Array.isArray(tfcSpec.weights) && tfcSpec.weights.length >= nB - 1)
        ? tfcSpec.weights
        : null;
      const parentOfRootName = parentOf.get(chain[0]);
      const parentWorldQ = parentOfRootName ? worldQ.get(parentOfRootName) : Array.from({ length: hostFrames + 1 }, () => [0, 0, 0, 1]);
      const rootWorldP = worldP.get('Root');
      const cogWorldQ = worldQ.get('Cog');
      const origQ = chain.map(n => worldQ.get(n).map(q => q.slice()));
      const origP = chain.map(n => worldP.get(n).map(p => p.slice()));
      const { Q: Qfinal, T, origLocQ, clampedFrames, minBeforeY } = applyTailFloorClamp({
        origQ,
        origP,
        parentWorldQ,
        rootWorldP,
        cogWorldQ,
        hostFrames,
        minBoneY,
        tipExtraY,
        smoothFrames,
        weights: jWeights,
      });
      if (clampedFrames > 0) {
        // Pass 4: top-down quantisation matching file codec + descendant propagation
        const wq = new Map(worldQ), wp = new Map(worldP), lq = new Map(localsQ);
        const Qq = chain.map(() => new Array(hostFrames + 1));
        let maxLiftDeg = 0;
        for (let i = 0; i < nB; i += 1) {
          const pQ = i === 0 ? parentWorldQ : Qq[i - 1];
          const loc = [];
          for (let f = 0; f <= hostFrames; f += 1) {
            const l = qnorm(qmul(qinv(pQ[f]), Qfinal[i][f]));
            loc.push(l);
            maxLiftDeg = Math.max(maxLiftDeg, qang(origLocQ[i][f], l));
          }
          const e = encodeRotation(loc, rotFmt), dq = decodeQuatSeries(e, hostFrames + 1);
          for (let f = 0; f <= hostFrames; f += 1) Qq[i][f] = qnorm(qmul(pQ[f], dq[f]));
        }
        const Pq = chain.map(() => new Array(hostFrames + 1));
        for (let f = 0; f <= hostFrames; f += 1) Pq[0][f] = origP[0][f].slice();
        for (let i = 1; i < nB; i += 1) for (let f = 0; f <= hostFrames; f += 1) {
          const o = qrot(Qq[i - 1][f], T[i][f]);
          Pq[i][f] = [Pq[i - 1][f][0] + o[0], Pq[i - 1][f][1] + o[1], Pq[i - 1][f][2] + o[2]];
        }
        for (let i = 0; i < nB; i += 1) {
          wq.set(chain[i], Qq[i]); wp.set(chain[i], Pq[i]);
          const old = localsQ.get(chain[i]);
          const pQ = i === 0 ? parentWorldQ : Qq[i - 1];
          lq.set(chain[i], Qq[i].map((q, f) => ({ q: qnorm(qmul(qinv(pQ[f]), q)), t: old[f].t })));
        }
        const chainSet = new Set(chain);
        for (const n of order) {
          if (chainSet.has(n)) continue;
          const p = parentOf.get(n);
          if (!p || !wq.has(p)) continue;
          let anc = p, inSub = false;
          while (anc) { if (chainSet.has(anc)) { inSub = true; break; } anc = parentOf.get(anc); }
          if (!inSub) continue;
          const loc = lq.get(n);
          const pqArr = wq.get(p), ppArr = wp.get(p);
          const nq = [], np = [];
          for (let f = 0; f <= hostFrames; f += 1) {
            nq.push(qnorm(qmul(pqArr[f], loc[f].q)));
            np.push(qrot(pqArr[f], loc[f].t).map((x, c) => x + ppArr[f][c]));
          }
          wq.set(n, nq); wp.set(n, np);
        }
        build = { ...build, worldQ: wq, worldP: wp, localsQ: lq };
        ({ worldQ, worldP, localsQ, ikT, ikQ } = build);
        let minAfterY = Infinity;
        for (let f = 0; f <= hostFrames; f += 1) {
          const ry = Math.min(rootWorldP[0][1], rootWorldP[f][1]);
          for (let k = 0; k < nB; k += 1) minAfterY = Math.min(minAfterY, Pq[k][f][1] - ry);
        }
        r.tailFloorClamp = { minBoneY, tipExtraY, smoothFrames, bones: chain, clampedFrames, minBeforeY: +minBeforeY.toFixed(4), minAfterY: +minAfterY.toFixed(4), maxLiftDeg: +maxLiftDeg.toFixed(2) };
      } else {
        r.tailFloorClamp = { minBoneY, tipExtraY, smoothFrames, bones: chain, clampedFrames: 0, minBeforeY: +minBeforeY.toFixed(4), minAfterY: +minBeforeY.toFixed(4), maxLiftDeg: 0 };
      }
    }
  }
  const ikTargets = ikTargetsOf(worldP);
  IK.forEach((p, i) => {
    const rq = worldQ.get('Root'), rp = worldP.get('Root');
    build.ikT[i] = ikTargets[i].map((p2, f) => qrot(qinv(rq[f]), sub3(p2, rp[f])));
    build.ikQ[i] = worldQ.get(p.target).map((q, f) => qnorm(qmul(qinv(rq[f]), q)));
    r[`plantRuns${p.effector}`] = p.runs;
  });
  r.ikPairs = IK.map(p => ({ effector: p.effector, target: p.target, side: p.side, root: p.root,
    anchor: p.anchor ? { guBone: p.guBone, bone: guToRise[p.guBone], how: p.anchor.how } : null, followFk: p.followFk,
    plane: +p.plane.toFixed(4), planeClips: p.planeClips, planeSource: PLANE.field,
    guGround: p.guBone >= 0 ? +guGroundFor(p.guBone).toFixed(4) : null,
    reach: p.reach == null ? null : +p.reach.toFixed(3), plantRuns: p.runs.length,
    contactBone: p.contact, targetPlane: p.targetPlane == null ? null : +p.targetPlane.toFixed(4),
    anchorGuard: p.anchorGuard,
    clampedFrames: p.clampedFrames ?? 0 }));
  r.ikBlend = ikBlend;
  r.encodeErrDeg = +build.encMax.toFixed(4); r.encodeErrBone = build.encBone;
  // ---- exactness (self-check of the write path) and the two independent geometric gates ------------
  const exactness = (() => {
    let max = 0, bone = null;
    for (let f = 0; f <= hostFrames; f += 1) for (const n of drivenNames) {
      const d = drive.get(n);
      if (d.kind !== 'bone') continue;
      const target = qnorm(Dconj(qmul(S.poses[f].Wq[d.g], qinv(guRestW[d.g])), d.g));
      const wqn = S.hasCodeYaw ? qnorm(qmul(qinv(S.codeRootQ[f]), worldQ.get(n)[f])) : worldQ.get(n)[f];
      const e = qang(qnorm(qmul(wqn, qinv(bindQ(n)))), target);
      if (e > max) { max = e; bone = n; }
    }
    return { max, bone };
  })();
  r.passMaxAngErrDeg = +exactness.max.toFixed(4); r.passMaxAngErrBone = exactness.bone;
  // ---- write the rows ------------------------------------------------------------------------
  // v7: a payload may carry MORE THAN ONE row for the same bone hash (the em050_00/em011_00 ports have two rows for
  // L_Arm_IK and R_Arm_IK in most payloads, e.g. em050_00_02 payload 6 bone ids 150 and 157 with different values).
  // The FK/`rowsByName` map resolves last-wins, but which row the engine resolves is unknown, so write EVERY row of a
  // written bone - otherwise one of them would stay at its base keys, i.e. the frozen-effector defect.
  const allRowsOf = name => { const b = listBone.get(name); return b ? mot.rows.filter(r => r.hash === b.hash) : []; };
  let dupRowsWritten = 0;
  for (const n of drivenNames) {
    let rows = allRowsOf(n);
    if (!rows.length) {
      // v7: a DRIVEN bone with no row in this payload keeps its record pose in the shipped clip (the em033_00 lists
      // never animate Neck_04/Head_01, measured 116 deg of pose error). Create the row, exactly like the effector case.
      const b = listBone.get(n);
      const row = { bone: b.index, flags: 0, hash: b.hash, blocks: [] };
      const at2 = mot.rows.findIndex(x => x.bone > b.index);
      mot.rows.splice(at2 < 0 ? mot.rows.length : at2, 0, row);
      rowsByName.set(n, row);
      r.createdRows = [...(r.createdRows ?? []), n];
      rows = [row];
    }
    for (const row of rows) { setRow(row, n, localsQ.get(n)); if (row !== rowsByName.get(n)) dupRowsWritten += 1; }
  }
  { // GU source-bind / rootRotPolicy:'bind' writes explicit measured Root bind rotation; legacy retains its other Root channels.
    const row = rowsByName.get('Root');
    if (!row) { r.rootRow = 'absent'; } else {
      for (const rr of allRowsOf('Root')) {
        const blocks = rootQSeries
          ? [rotBlockOf(rootQSeries), ...rr.blocks.filter(b => b.ch !== 0 && b.ch !== 1)]
          : (SOURCE_BIND || ROOT_ROT_POLICY === 'bind')
            ? [rotBlockOf(S.poses.map(() => listBone.get('Root').q.slice()))]
            : rr.blocks.filter(b => b.ch !== 0);
        blocks.push(trBlockDense(rootT));
        blocks.sort((a, b) => a.ch - b.ch);
        let flags = 0; for (const b of blocks) flags |= 1 << b.ch;
        rr.flags = flags; rr.blocks = blocks;
      }
      r.rootRow = r.rootRowCreated ? 'created' : 'replaced';
    }
  }
  for (let i = 0; i < IK_PAIRS.length; i += 1) {
    const [eff] = IK_PAIRS[i];
    if (!rowsByName.get(eff)) {
      // v7: an effector row missing from this payload is created (skeleton order) instead of skipping the pair - the
      // case's effectors must never stay at a base row.
      const b = listBone.get(eff);
      const row = { bone: b.index, flags: 0, hash: b.hash, blocks: [] };
      const at2 = mot.rows.findIndex(x => x.bone > b.index);
      mot.rows.splice(at2 < 0 ? mot.rows.length : at2, 0, row);
      rowsByName.set(eff, row);
      r.ikCreatedRows = [...(r.ikCreatedRows ?? []), eff];
    }
    for (const row of allRowsOf(eff)) {
      const extra = row.blocks.filter(b => b.ch > 1);
      row.flags |= 3;
      row.blocks = [{ ch: 0, type: (tw << 20) | 0x0f2, keys: hostFrames + 1, times: Buffer.from(times), values: encodeF32x3(ikT[i]), coef: null }, rotBlockOf(ikQ[i]), ...extra];
    }
    const nEff = allRowsOf(eff).length;
    if (nEff > 1) { r.duplicateRowsWritten = (r.duplicateRowsWritten ?? 0) + nEff - 1; r.duplicateEffectorRows = [...(r.duplicateEffectorRows ?? []), `${eff}x${nEff}`]; }
  }
  if (dupRowsWritten) r.duplicateRowsWritten = (r.duplicateRowsWritten ?? 0) + dupRowsWritten;
  const writtenRows = new Map();
  for (const n of drivenNames) { const row = rowsByName.get(n); if (row) writtenRows.set(n, row); }
  // Gate on the bytes that will ship: FK over the rows as just written (driven bones, Root and the IK effector
  // rows are all replaced above), judged against the writer's own per-pair plant runs and held frames.
  Object.assign(r, geomGates(makeFK(rowsByName), S, hostFrames, {
    per: IK.map(p => ({ effector: p.effector, target: p.target, side: p.side, anchor: p.anchor, followFk: p.followFk,
      plane: p.plane, contact: p.contact, mask: p.mask, runs: p.runs, reach: p.reach, root: p.root })),
    blend: ikBlend }));
  if (r.ikPairs) r.ikPairs.forEach((p, i) => { p.heldFrames = r.ikPerPair?.[i]?.heldFrames ?? 0; p.devHeld = r.ikPerPair?.[i]?.devHeld ?? null; p.slide = r.ikPerPair?.[i]?.slide ?? null; p.reachDist = r.ikPerPair?.[i]?.reachDist ?? null; p.unreachable = r.ikPerPair?.[i]?.unreachable ?? null; p.targetBelowAll = r.ikPerPair?.[i]?.targetBelowAll ?? null; p.framesBelow05 = r.ikPerPair?.[i]?.framesBelow05 ?? null; });
  // The body-offset seam (`r.seam`) is NOT measured here any more: it is measured in the verification loop below on
  // the payload AS WRITTEN (`fkOf(k)`), so the number the gate judges is the one the shipped bytes carry, and it
  // reports `r.seamAlign` (what the alignment had to remove) next to what is left.
  r.rowsWritten = drivenNames.filter(n => writtenRows.has(n)).length;
  r.drivenUnrowed = drivenNames.filter(n => !writtenRows.has(n));
  r.ikKeys = IK_PAIRS.length;
  r.rotFmt = rotFmt;
  r.status = 'written';
  modified.add(k); donePayloads.set(k, { slotId: pair.slotId, guLmt: pair.guLmt, guMotion: pair.guMotion, pairSig,
    rootSource: r.rootSource, rootTranslationUsesHostCurve: r.rootTranslationUsesHostCurve });
  r._gu = S; r._targetQ = targetQ;
  // ---- verification on the written bytes happens after writeList (below)
  } catch (e) {   // a failing pair is skipped with its reason; the other pairs of the case are still written
    r.status = 'skipped: ' + (e && e.message ? e.message : String(e));
    if (r.payload !== undefined && !donePayloads.has(r.payload)) modified.delete(r.payload);
  }
}
if (SOURCE_BIND && results.some(r => r.status !== 'written' && r.status !== 'shared')) {
  const incomplete = results.filter(r => r.status !== 'written' && r.status !== 'shared');
  const fullRows = incomplete.map(r => {
    const status = String(r.status ?? '(missing)');
    return { slot: r.slotId, gu: r.gu, status, reason: status.startsWith('skipped: ') ? status.slice(9) : status };
  });
  let diagnostic = { count: incomplete.length, rows: fullRows, omitted: 0, truncated: false };
  let detail = JSON.stringify(diagnostic);
  if (Buffer.byteLength(detail) > 6 * 1024) {
    const rows = [];
    const preview = (value, limit) => {
      const text = String(value ?? '(missing)'), prefix = Array.from(text).slice(0, limit).join('');
      return prefix + (prefix.length < text.length ? '[truncated]' : '');
    };
    for (const r of fullRows) {
      const row = { slot: r.slot, gu: preview(r.gu, 64), status: preview(r.status, 128), reason: preview(r.reason, 128) };
      const candidate = { count: incomplete.length, rows: [...rows, row], omitted: incomplete.length - rows.length - 1, truncated: true };
      if (Buffer.byteLength(JSON.stringify(candidate)) > 6 * 1024) break;
      rows.push(row);
    }
    diagnostic = { count: incomplete.length, rows, omitted: incomplete.length - rows.length, truncated: true };
    detail = JSON.stringify(diagnostic);
  }
  throw new Error('source-bind candidate incomplete; no paired output is emitted; incomplete=' + detail);
}

// ---- write file + verify --------------------------------------------------------------------
if (SOURCE_BIND) {
  const bones = parseBones(sourceMeshBuffer), info = hostInfo(sourceMeshBuffer); let max = 0, count = 0;
  const apply = (m, v) => [0, 1, 2].map(k => v[0] * m[k] + v[1] * m[4 + k] + v[2] * m[8 + k] + m[12 + k]);
  for (const group of info.groups) {
    const positions = info.positions(group);
    for (let i = 0; i < positions.length; i += 1) {
      const p = positions[i], got = [0, 0, 0], skin = info.skinAt(group.vertexBase + i); let total = 0;
      for (const [slot, weight] of skin) {
        const b = bones.bones[info.palette[slot]]; if (!b?.inverseWorld || !b.world) throw new Error('source skin has missing actual bind matrices');
        const v = apply(b.world, apply(b.inverseWorld, p)); v.forEach((x, k) => { got[k] += x * weight; }); total += weight;
      }
      if (!skin.length || Math.abs(total - 1) > Number.EPSILON * 8) throw new Error('source skin has empty or unnormalized weights');
      max = Math.max(max, len3(sub3(got, p))); count += 1;
    }
  }
  if (!count || max > 1e-3) throw new Error('source bind skinned vertex moves in its actual rest pose');
  sourceBind.bindSkinCheck = { vertices: count, maxMetres: max, limitMetres: 1e-3, reference: 'source-authored written mesh positions; same existing bone-length precision bound' };
}
const outBuf = writeList(model, src, modified);
const outPath = path.join(OUTD, 'natives', 'stm', 'enemy', HOST.em, '00', 'mot', listFile);
let sourceMeshPath = null;
if (SOURCE_BIND) {
  if (!SOURCE_MULTI && sourceMeshBuffer.length + outBuf.length > 4 * 1024 * 1024) throw new Error('source-bind mesh/list exceed reserved output budget');
  sourceMeshPath = path.join(OUTD, 'natives', 'stm', 'enemy', HOST.em, '00', 'mod', path.basename(HOST.mesh));
  sourceBind.outputs = { list: { path: outPath, bytes: outBuf.length, sha256: digest(outBuf) }, mesh: { path: sourceMeshPath, bytes: sourceMeshBuffer.length, sha256: digest(sourceMeshBuffer) } };
  if (!SOURCE_MULTI) { fs.mkdirSync(path.dirname(sourceMeshPath), { recursive: true }); fs.writeFileSync(sourceMeshPath, sourceMeshBuffer, { flag: 'wx' }); }
}
if (!SOURCE_MULTI) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, outBuf);
}
const back = parseMotlistModel(outBuf);
const pOut = parseMotlist(outBuf);
const fkCache = new Map();
function fkOf(k) {
  if (fkCache.has(k)) return fkCache.get(k);
  const rn = new Map();
  for (const row of back.payloads[k].rows) { const b = SKL.bones.find(x => x.hash === row.hash); if (b) rn.set(b.name, row); }
  const f = makeFK(rn);
  fkCache.set(k, f); return f;
}
for (const r of results) {
  if (r.status !== 'written') continue;
  const k = r.payload, mot = back.payloads[k], frames = Math.round(mot.frames);
  const kBase = r.clonedPayload ? r.clonedPayload.from : k;   // a clone compares against the payload it was copied from
  r.framesBack = frames; r.keysBack = mot.rows.length ? Math.max(...mot.rows.map(x => Math.max(0, ...x.blocks.filter(b => b.ch === 1).map(b => b.keys)))) : 0;
  const at = fkOf(k);
  const S = r._gu;
  if (SOURCE_BIND && r.phaseId !== null) {
    const unit = SOURCE_UNITS[r.unitIndex ?? 0];
    const joints = [...new Set(unit.hitJoints.map(j => j.guJoint))].map(id => {
      const matches = sourceBind.mapped.filter(x => x.guJoint === id);
      if (matches.length !== 1) throw new Error(`source-bind hit joint ${id} is missing or ambiguous`);
      return matches[0];
    });
    r.hitJointSamples = { frameSpace: 'integer GU sample = host sample; mesh-local model metres before actor/request dynamic scale',
      frames: [...new Set([0, Math.floor(frames / 2), frames])].map(frame => {
        const w = at(frame), P = S.poses[frame], root = listBone.get('Root').t.map((x, k) => x + S.rootDelta[frame][k]);
        return { frame, joints: joints.map(j => ({ guJoint: j.guJoint, guBone: j.guBone, bone: j.bone, meshIndex: j.meshIndex,
          sourceWorldT: P.Wp[j.guBone].map((x, k) => root[k] + x * SCALE), sourceWorldQ: P.Wq[j.guBone],
          writtenWorldT: w.p(j.bone), writtenWorldQ: w.q(j.bone) })) };
      }) };
  }
  if (r.guContact) {
    r.guContact.rotations.forEach(b => {
      let maxBefore = 0, maxAfter = 0, maxChange = 0;
      b.frames = [];
      for (let f = 0; f <= frames; f += 1) {
        const got = at(f).q(b.bone), before = qnorm(b.beforeWorldQ[f]), target = qnorm(b.targetWorldQ[f]);
        const be = qang(before, target), ae = qang(got, target), change = qang(before, got);
        maxBefore = Math.max(maxBefore, be); maxAfter = Math.max(maxAfter, ae); maxChange = Math.max(maxChange, change);
        b.frames.push([f, +be.toFixed(4), +ae.toFixed(4), +change.toFixed(4)]);
      }
      b.maxBeforeErrorDeg = +maxBefore.toFixed(4); b.maxAfterErrorDeg = +maxAfter.toFixed(4); b.maxChangeDeg = +maxChange.toFixed(4);
    });
    r.guContact.frameFields = ['frame', 'beforeErrorDeg', 'writtenErrorDeg', 'correctionDeg'];
    r.guContact.maxCorrectionDeg = Math.max(...r.guContact.rotations.map(b => b.maxChangeDeg));
    r.guContact.maxWrittenErrorDeg = Math.max(...r.guContact.rotations.map(b => b.maxAfterErrorDeg));
  }
  const lenExcluded = new Set(['Cog', ...IK_PAIRS.map(([t]) => t)]);
  // v7g (RtExactness FIX-1): a locator bone (EM_Laser, PL_Catch*, Ride_Cam) whose vanilla clip offset is not the list
  // bind is not a rigid-offset invariant of the retarget when its row was copied from the base payload unchanged
  // (em012 EM_Laser 9.0 m, em050 PL_Catch 1.87 m, em066 PL_Catch_01 0.086 m: all byte-identical to the base rows)
  const baseRowOf = new Map();
  for (const row of baseModel.payloads[kBase]?.rows ?? []) { const b = SKL.bones.find(x => x.hash === row.hash); if (b) baseRowOf.set(b.name, row); }
  const sameTr = (r1, r2) => { const t1 = r1?.blocks.find(x => x.ch === 0), t2 = r2?.blocks.find(x => x.ch === 0);
    if (!t1 || !t2 || t1.keys !== t2.keys || !t1.values.equals(t2.values)) return false;
    return t1.times ? (!!t2.times && t1.times.equals(t2.times)) : !t2.times; };
  for (const row of mot.rows) {
    const b = SKL.bones.find(x => x.hash === row.hash); if (!b) continue;
    for (const blk of row.blocks) if ((blk.ch === 0 || blk.ch === 2) && blk.keys > 1) lenExcluded.add(b.name);
    if (!drive.has(b.name) && sameTr(row, baseRowOf.get(b.name))) lenExcluded.add(b.name);
  }
  r.lenGateExcluded = [...lenExcluded].sort();
  { // SeamAlign (moved here from the write path): the BODY-OFFSET SEAM at the state boundary, measured on the payload
    // AS WRITTEN. `off` = Cog - Root in world space; Root carries the horizontal travel and Cog the body height, so
    // `off` is the pose-relative body position this clip hands to the next state. Judged against the payload this slot
    // REPLACED (`kBase`: a REPLACE slot's own vanilla payload, an appended slot's donor) at the SAME frame indices:
    // frame 0 is the state entry, the last frame its exit. `midMax` is the largest residual INSIDE the clip - the part
    // of the body-height difference that the linear ramp cannot remove because the two clips' shapes genuinely differ.
    // It is reported, never gated: it is a property of the source material, not of the join.
    const baseRowForSeam = new Map(baseRowOf);
    if (ROOT_ROT_POLICY === 'bind') {
      const rRow = baseRowForSeam.get('Root');
      if (rRow) baseRowForSeam.set('Root', { ...rRow, blocks: rRow.blocks.filter(b => b.ch !== 1) });
    }
    if (r.hostRootBaseline === 'undecodable; omitted from baseline FK') {
      const rRow = baseRowForSeam.get('Root');
      if (rRow) baseRowForSeam.set('Root', { ...rRow, blocks: rRow.blocks.filter(b => b.ch !== 0) });
    }
    const atB = makeFK(baseRowForSeam, null, SOURCE_BIND ? originalListBone : listBone);
    if (SOURCE_BIND) r.seamReference = 'original donor payload and original list skeleton; real GU predecessor/successor UNKNOWN; no donor seam ramp';
    const off = w => sub3(w.p('Cog'), w.p('Root'));
    const d0 = sub3(off(at(0)), off(atB(0))), dN = sub3(off(at(frames)), off(atB(frames)));
    let mid = 0, midF = -1;
    for (let f = 0; f <= frames; f += 1) { const d = len3(sub3(off(at(f)), off(atB(f)))); if (d > mid) { mid = d; midF = f; } }
    // The Root track is the ENTITY placement and cancels out of `off`, so it is not part of the seam; its own
    // frame-0 / last-frame difference is reported here so that gap is visible instead of implicit (the state machine
    // re-bases the entity at a transition, and on bank 100 both sides are 0 at both ends - measured).
    const rY0 = r.hostRootBaseline === 'undecodable; omitted from baseline FK' ? null : at(0).p('Root')[1] - atB(0).p('Root')[1];
    const rYN = r.hostRootBaseline === 'undecodable; omitted from baseline FK' ? null : at(frames).p('Root')[1] - atB(frames).p('Root')[1];
    // `off` is Cog-Root, and at frame 0 BOTH Root branches are the bind pose, so `off` cancels the authored stance
    // and `first` cannot see it. The body's world position at frame 0 does see it: that is where a clip's entry
    // visibly pops on screen even though `off` reads clean. Measured here and REPORTED, not gated -- switching the
    // bound onto this number changes the outcome of every slot in every bank, so that is a decision for the case
    // files, not a silent edit to the threshold. `firstWorld` is what the corrected criterion would gate.
    const c0 = at(0).p('Cog'), cb0 = atB(0).p('Cog');
    const firstWorld = r.hostRootBaseline === 'undecodable; omitted from baseline FK' ? null : len3(sub3(c0, cb0));
    // Cog orientation at the two boundary frames, recorded RAW and LOSSLESS (4 components each) - no derived angle.
    // Why raw: the only rotation gap anyone has measured for this state is candidate-vs-NEIGHBOUR (9:97 last frame
    // 21.4 deg, 9:209 frame 0 17.7 deg), and this tool has no successor/predecessor input, so it cannot reproduce
    // that comparison. Deriving an angle here would necessarily use a THIRD baseline (candidate vs the donor
    // `atB()`), and a number under the same kind of name would later be read as "the rotation gap changed". Store
    // the quaternions; whoever knows the neighbour computes the angle exactly, outside the tool.
    // NOT gated, and no threshold: a gate here would have to invent a neighbour the tool does not have.
    const qOf = (w, n) => (typeof w.q === 'function' ? w.q(n) : null);
    const rawQ = w => { const q = qOf(w, 'Cog'); return q ? Array.from(q, x => +x.toFixed(6)) : null; };
    r.seam = { first: +len3(d0).toFixed(4), last: +len3(dN).toFixed(4),
      cogQ0: rawQ(at(0)), cogQEnd: rawQ(at(frames)),
      firstWorld: firstWorld === null ? null : +firstWorld.toFixed(4),
      frame0MagnitudeGap: firstWorld === null ? null : +(firstWorld - len3(d0)).toFixed(4),
      firstXZ: +Math.hypot(d0[0], d0[2]).toFixed(4), lastXZ: +Math.hypot(dN[0], dN[2]).toFixed(4),
      dy: [+d0[1].toFixed(4), +dN[1].toFixed(4)], midMax: +mid.toFixed(4), midFrame: midF,
      rootY: [rY0 === null ? null : +rY0.toFixed(4), rYN === null ? null : +rYN.toFixed(4)],
      align: r.seamAlign ?? null };
  }
  // v7: the head measurement bone is the case's `head` (default Head_00). No GU anchor or no such host bone -> the
  // head metrics and gate are reported as skipped, not thrown.
  const headMeas = guHead >= 0 && listBone.has(HEAD_BONE) ? HEAD_BONE : null;
  if (!headMeas) r.headGateSkipped = `no ${HEAD_BONE} measurement (GU anchor ${guHead >= 0 ? 'yes' : 'none'}, host bone ${listBone.has(HEAD_BONE) ? 'yes' : 'no'})`;
  // metrics from the written payload
  const m = { cogY: [], headY: [], footL: [], footR: [], yaw: [], rootP: [], chin: [] };
  let nan = 0, maxBoneErr = 0, maxBoneErrBone = null, belowGround = { L: 0, R: 0 }, belowFrame = { L: -1, R: -1 };
  const planted = { L: 0, R: 0 }, aboveGround = { L: 0, R: 0 };
  let footDev = 0, footDevSide = null, footDevFrame = -1;
  let yaw0 = null;
  for (let f = 0; f <= frames; f += 1) {
    const w = at(f);
    const vals = [w.p('Cog'), headMeas ? w.p(headMeas) : null, supBone.L ? w.p(supBone.L) : null, supBone.R ? w.p(supBone.R) : null, w.p('Root')].filter(Boolean);
    for (const v of vals) for (const x of v) if (!Number.isFinite(x)) nan += 1;
    m.cogY.push(w.p('Cog')[1]); m.headY.push(headMeas ? w.p(headMeas)[1] : null);
    m.footL.push(supBone.L ? w.p(supBone.L)[1] : null); m.footR.push(supBone.R ? w.p(supBone.R)[1] : null);
    if (yawBone) {
      // v7g (RtExactness FIX-2): invert Dconj back to GU delta: legacy dGU = inv(Rg)*D*Rg; mesh-fit dGU = D*Reff
      const dyv = drive.get(yawBone);
      const wqy = S.hasCodeYaw ? qnorm(qmul(qinv(S.codeRootQ[f]), w.q(yawBone))) : w.q(yawBone);
      const rawD = qmul(wqy, qinv(bindQ(yawBone)));
      const dq = (POSE_MODE === 'mesh-fit' || POSE_MODE === 'unbend-rig')
        ? qmul(rawD, dyv && dyv.g != null ? (Reff[dyv.g] ?? [0, 0, 0, 1]) : [0, 0, 0, 1])
        : (() => { const rgY = dyv && dyv.g != null ? (Rg[dyv.g] ?? [0, 0, 0, 1]) : [0, 0, 0, 1]; return qmul(qmul(qinv(rgY), rawD), rgY); })();
      let h = headingDeg(dq); if (yaw0 === null) yaw0 = h; else { while (h - yaw0 > 180) h -= 360; while (h - yaw0 < -180) h += 360; } yaw0 = h;
      m.yaw.push(h);
    } else m.yaw.push(null); m.rootP.push(w.p('Root').slice());
    if (listBone.has('Chin_00') && drive.has('Chin_00')) m.chin.push(qAngleDeg(qnorm(qmul(w.q('Chin_00'), qinv(bindQ('Chin_00'))))));
    // bone lengths: every *rigid* offset must survive. A bone whose written translation or scale is a
    // curve is excluded (Root/Cog/IK carry positions in the Root frame; a vanilla scale row scales its
    // children); those are reported separately.
    for (const n of order) {
      const p = parentOf.get(n); if (!p) continue;
      if (lenExcluded.has(n)) continue;
      const e = Math.abs(len3(sub3(w.p(n), w.p(p))) - len3(listBone.get(n).t));
      if (e > maxBoneErr) { maxBoneErr = e; maxBoneErrBone = n; }
    }
    for (const [side, nm] of [['L', supBone.L], ['R', supBone.R]]) {
      if (!nm) continue;
      const arr = S[side === 'L' ? 'footL' : 'footR'];
      const guMin = Math.min(...arr);
      const guPlanted = isFootContact(arr, f, guMin, 0.02);   // same frames the writer plants (isFootContact)
      if (!guPlanted) continue;
      planted[side] += 1;
      const below = groundHost[side] - w.p(nm)[1];
      if (below > belowGround[side]) { belowGround[side] = below; belowFrame[side] = f; }
      if (-below > aboveGround[side]) aboveGround[side] = -below;
      if (Math.abs(below) > footDev) { footDev = Math.abs(below); footDevSide = side; footDevFrame = f; }
    }
  }
  const rms = (a, b, meanRemoved) => {
    const ma = meanRemoved ? a.reduce((x, y) => x + y, 0) / a.length : 0, mb = meanRemoved ? b.reduce((x, y) => x + y, 0) / b.length : 0;
    let s = 0; for (let i = 0; i < a.length; i += 1) s += (a[i] - ma - (b[i] - mb)) ** 2; return Math.sqrt(s / a.length);
  };
  const nG = S.frames.length, nH = frames + 1;
  const guAt = (arr, i) => arr[Math.min(arr.length - 1, Math.round((i * (arr.length - 1)) / Math.max(1, nH - 1)))];
  const norm = (arr, leg) => arr.filter(x => x !== null).map(x => x / leg);
  const bridgeCurve = r._cogYOffsetCurve ?? null;
  const addBridgeY = (arr) => bridgeCurve
    ? arr.map((v, i) => (v === null ? null : v + bridgeCurve[Math.min(bridgeCurve.length - 1, Math.round((i * (bridgeCurve.length - 1)) / Math.max(1, arr.length - 1)))]))
    : arr;
  const relRootY = (arr) => (r._pairRootPolicy === 'host-absolute'
    ? arr.map((v, i) => (v === null ? null : v - m.rootP[i][1]))
    : arr);
  const gCog = norm(addBridgeY(S.cogY), guLegLen), hCog = norm(relRootY(m.cogY), legLenHost);
  const gHead = headMeas ? norm(addBridgeY(S.headY), guLegLen) : null, hHead = headMeas ? norm(relRootY(m.headY), legLenHost) : null;
  const gFL = norm(addBridgeY(S.footL), guLegLen), hFL = norm(relRootY(m.footL), legLenHost);
  const gFR = norm(addBridgeY(S.footR), guLegLen), hFR = norm(relRootY(m.footR), legLenHost);
  const pick = (arr, n) => Array.from({ length: n }, (_, i) => arr[Math.round((i * (arr.length - 1)) / (n - 1))]);
  const NN = Math.min(nG, nH);
  const rmsOf = (a, b) => (a.length && b.length && a.every(Number.isFinite) && b.every(Number.isFinite)
    ? +rms(pick(a, Math.min(NN, a.length, b.length)), pick(b, Math.min(NN, a.length, b.length)), true).toFixed(4) : null);
  const meanOf = a => (a.length && a.every(Number.isFinite) ? a.reduce((x, y) => x + y, 0) / a.length : null);
  { // exactness: the written pose's world delta must equal D(f) (retarget4's maxAngErrDeg, per mapped bone)
    const err = {};
    for (let f = 0; f <= frames; f += 1) {
      const w = at(f);
      for (const n of drivenNames) {
        const d = drive.get(n);
        if (d.kind !== 'bone') continue;
        const target = qnorm(Dconj(qmul(S.poses[f].Wq[d.g], qinv(guRestW[d.g])), d.g));
        const got = qnorm(qmul(w.q(n), qinv(bindQ(n))));
        const e = qang(got, target);
        if (!(err[n] >= e)) err[n] = e;
      }
    }
    const vals = Object.entries(err).sort((a, b) => b[1] - a[1]);
    r.maxAngErrDeg = vals.length ? +vals[0][1].toFixed(4) : null; r.maxAngErrBone = vals[0]?.[0] ?? null;
  }
  const minCogY = m.cogY.length ? +Math.min(...m.cogY).toFixed(4) : null;
  const maxCogY = m.cogY.length ? +Math.max(...m.cogY).toFixed(4) : null;
  const minFootY = (m.footL.length || m.footR.length) ? +Math.min(...m.footL, ...m.footR).toFixed(4) : null;
  r.metrics = {
    nan, maxBoneLenErr: +maxBoneErr.toFixed(5), maxBoneLenErrBone: maxBoneErrBone,
    legLenHost: +legLenHost.toFixed(3), legLenGu: +guLegLen.toFixed(3),
    minCogY, maxCogY, minFootY,
    cogRms: rmsOf(gCog, hCog),
    cogOffset: +(meanOf(pick(hCog, NN)) - meanOf(pick(gCog, NN))).toFixed(4),
    headRms: headMeas ? rmsOf(gHead, hHead) : null,
    headOffset: headMeas ? +(meanOf(pick(hHead, NN)) - meanOf(pick(gHead, NN))).toFixed(4) : null,
    footLRms: rmsOf(gFL, hFL),
    footRRms: rmsOf(gFR, hFR),
    yawEnd: yawBone ? +Math.abs(S.yaw.at(-1) - m.yaw.at(-1)).toFixed(2) : null,
    yawRangeGu: [+Math.min(...S.yaw).toFixed(1), +Math.max(...S.yaw).toFixed(1)],
    rootPathGu: +len3(sub3(S.rootDelta.at(-1), [0, 0, 0])).toFixed(3),
    rootPathHost: +len3(sub3(m.rootP.at(-1), m.rootP[0])).toFixed(3),
    chinMaxGu: +Math.max(...S.chin).toFixed(1), chinMaxHost: m.chin.length ? +Math.max(...m.chin).toFixed(1) : null,
    footBelowGround: { L: +belowGround.L.toFixed(4), R: +belowGround.R.toFixed(4) }, footBelowFrame: belowFrame,
    plantedFrames: planted, footDeviation: +footDev.toFixed(4), footDeviationAt: { side: footDevSide, frame: footDevFrame },
    footAboveGroundWhenPlanted: { L: +aboveGround.L.toFixed(4), R: +aboveGround.R.toFixed(4) },
    guFootMin: { L: S.footL.some(x => x !== null) ? +Math.min(...S.footL.filter(x => x !== null)).toFixed(3) : null, R: S.footR.some(x => x !== null) ? +Math.min(...S.footR.filter(x => x !== null)).toFixed(3) : null },
  };
  r.metrics.footBelowGate = (belowGround.L <= 0.05 && belowGround.R <= 0.05) ? 'PASS' : 'FAIL';
  r.metrics.feetGate = `|deviation| <= 0.05 m on planted frames: ${footDev <= 0.05 ? 'PASS' : 'FAIL'}`;
  { // gates (thresholds: caseJson.gates, else the defaults below; same shape as DreadMotPair's per-axis tags)
    const G = caseJson.gates ?? {};
    // Gate thresholds (documented in RetargetX.md, identical in both places): cogRms 0.12 because the foot-planting
    // solve legitimately moves the body height; headRms/footRms 0.10 leg lengths; yawEnd 5 deg; feet |dev| <= 0.05 m;
    // bone length 1e-3 m; angErr 2.5 deg = the fmt-5 rotation-codec bound (the codec's own step, F4; fmt-6 control
    // 0.04 deg); dirErr/angleInv 1.5 deg; seam 0.05 m = the state-boundary body offset (5 cm is below the visible
    // pop on a 4 m monster and is the same bound the foot plane uses).
    const T = { cogRms: 0.12, headRms: 0.10, footRms: 0.10, yawEnd: 5, footBelow: 0.05, footDev: 0.05, boneLen: 1e-3, angErr: 2.5, dirErr: 1.5, angleInv: 1.5, targetBelow: 0.05, seam: 0.05, cogFloor: 0.25, ...G };
    const bad = {
      nan: m_ => m_.nan !== 0,
      boneLen: m_ => m_.maxBoneLenErr > T.boneLen,
      // 2026-11-21 P0-2: hard gate against underground Cog sink (never SKIPped when feetFk=SKIP on aerial clips).
      cogFloor: m_ => m_.minCogY === null || !Number.isFinite(m_.minCogY) || m_.minCogY < T.cogFloor,
      cogRms: m_ => m_.cogRms > T.cogRms,
      headRms: m_ => m_.headRms > T.headRms,
      footRms: m_ => Math.max(m_.footLRms, m_.footRRms) > T.footRms,
      yawEnd: m_ => m_.yawEnd > T.yawEnd,
      // two-sided: the planted feet must sit on the host foot plane, not float and not sink
      // v4: gate the shipped IK TARGETS (held frames on the plane, no slide inside a plant, reachable), the FK
      // foot deviation stays as information (it is what the engine's IK is asked to correct)
      feetFk: m_ => m_.footDeviation > T.footDev,
      ikTargetHeld: () => !r.ikPerPair || r.ikPerPair.some(x => x.devHeld > T.footDev),
      ikTargetSlide: () => !r.ikPerPair || r.ikPerPair.some(x => x.slide > T.footDev),
      ikReach: () => !r.ikPerPair || r.ikPerPair.some(x => x.unreachable > 0),
      // v7b F1: the written target on EVERY frame (not only the GU-planted ones), per pair
      ikTargetBelow: () => !r.ikPerPair || r.ikPerPair.some(x => x.targetBelowAll > T.targetBelow),
      // SeamAlign: the body offset at the state entry (frame 0) and exit (last frame) against the payload this slot
      // replaced. This is the metre-scale pop a player sees at the boundary ("sinks into the floor, then jumps up
      // when the move ends"), so it is HARD like nan/boneLen; the measured values are printed with the failure line.
      //
      // A slot whose clip provably cannot be aligned (the ramp would lift the feet off their plane) can carry a
      // RECORDED waiver in the case's `seamWaivers` map: the gate then uses that slot's own bound instead of 0.05, so
      // the build is not blocked by a limit the data cannot meet, while a result WORSE than the recorded number still
      // fails. The bound is reported per pair (`seamWaiver`) so the exception is auditable rather than invisible.
      seam: () => {
        if (!r.seam) return false;
        // Slot ids repeat across banks (em001 slot 3 is Wait/NoCombatMode in bank 0 and Attack/SomerSault in bank 9), so
        // the bank-qualified key wins and the bare slot id stays as the legacy fallback. The case carries the bank as the
        // plan writes it ("00"), while the waiver file uses the number (0), so both sides normalise through Number().
        const b = Number(caseJson.bank);
        const w = (Number.isFinite(b) ? caseJson.seamWaivers?.[`${b}:${r.slotId}`] : undefined) ?? caseJson.seamWaivers?.[String(r.slotId)];
        const lim = Number.isFinite(w) ? Math.max(T.seam, w) : T.seam;
        if (Number.isFinite(w)) r.seamWaiver = lim;   // stamped so result.json carries the exception next to the number
        return r.seam.first > lim || r.seam.last > lim;
      },
      angErr: () => r.maxAngErrDeg > T.angErr,
      dirErr: () => r.dirErrDeg === null || r.dirErrDeg > T.dirErr,
      angleInv: () => r.angleInvDeg === null || r.angleInvDeg > T.angleInv,
    };
    r.gates = Object.fromEntries(Object.entries(bad).map(([k, fn]) => [k, fn(r.metrics) ? 'FAIL' : 'PASS']));
    // v7: a gate that has no measurement is SKIP, not FAIL (head without a bonemap row; foot RMS without a leg pair)
    if (!headMeas) r.gates.headRms = 'SKIP';
    if (!yawBone) r.gates.yawEnd = 'SKIP';
    if (!gFL.length || !gFR.length) r.gates.footRms = 'SKIP';
    // A clip with no plant run never stands on the ground plane (the per-clip rule rejects its frames as airborne), so
    // scoring its foot height against that plane measures where it happens to float: 143 passes at 0.0290 and 145 fails
    // at 0.1252 for the same structural reason. Report them as N/A instead of red, and keep the guard that does work
    // there (no foot below the plane).
    const noPlant = !(r.plantRuns?.L?.length || r.plantRuns?.R?.length);
    if (noPlant) {
      r.gates.footRms = 'SKIP';
      r.gates.feetFk = 'SKIP';
      if (r._noFloorClamp || caseJson.ikAllowAirborneNegative) r.gates.ikTargetBelow = 'SKIP';
    } else if (r._noFloorClamp) {
      r.gates.ikTargetBelow = 'SKIP';
    }
    // v8 GroundPlaneLowEdge: the body-height solve staying inside one leg length is a gate, recorded by name with its
    // two numbers in `r.planeShiftGate` (slot, shift, leg length; computed by the foot-plant solve above). It is SOFT
    // because `feetPlaneShift` is not in the HARD list below: no exit code and no stage `ok` reads it, so a tree that
    // ships today with a large shift still builds. It is NOT SKIP on a written pair: the solve always produces the two
    // numbers (`planeShiftGate`), and 'FAIL' here means "the gate did not meet its threshold", which is what the
    // motions stage's `slotGates` and newstate's `motion.retargetQuality` report.
    r.gates.feetPlaneShift = r.planeShiftGate ? (r.planeShiftGate.ok ? 'PASS' : 'FAIL') : 'SKIP';
    // The 1x tier above is soft because em005_00_03/07 legitimately run at 1.07-1.32x. A shift beyond THREE leg
    // lengths is a different animal: the body would sit three legs below the points the feet are held on, which no
    // pose can be. That tier is HARD - it is the defect em021_00 shipped (its solve reached 638 m against a 2.74 m
    // leg, a single-frame 173 m body spike in the deployed list, measured by tools/port/deployed-clips.mjs).
    if (r.planeShiftGate && Number.isFinite(r.planeShiftGate.ratio)) {
      r.gates.feetPlaneShiftHard = r.planeShiftGate.ratio > 3 ? 'FAIL' : 'PASS';
    }
    // Three-valued (2026-11-08, slot-verdict.mjs): SKIP used to read as a pass, so a slot whose feet were never
    // scored counted as `written, all gates pass`. A failure still wins; otherwise unmeasured feet are their own
    // verdict (NOT MEASURED), never PASS. `gateNotMeasured` names the foot gates that could not be evaluated.
    r.gateAll = slotVerdict(r.gates);
    r.gateSkipped = Object.keys(r.gates).filter(k => r.gates[k] === 'SKIP');
    r.gateNotMeasured = notMeasuredFeet(r.gates);
    r.gateThresholds = T;
  }
  // GU source series (host metres / degrees) so the report and verify.mjs can re-derive the gate
  const rd = x => +x.toFixed(4);
  const rdN = a => a.map(x => (x === null || x === undefined ? null : rd(x)));
  r.series = {
    guFrames: S.guFrames, hostFrames: frames,
    guFramePerHost: S.frames.map(x => +x.toFixed(3)),
    cogY: S.cogY.map(rd), headY: headMeas ? S.headY.map(rd) : null, footL: rdN(S.footL), footR: rdN(S.footR),
    yaw: S.yaw.map(x => +x.toFixed(2)), chin: S.chin.map(x => +x.toFixed(2)),
    legLenGu: +guLegLen.toFixed(4),
    host: { cogY: m.cogY.map(rd), headY: headMeas ? m.headY.map(rd) : null, footL: m.footL.map(rd), footR: m.footR.map(rd), yaw: m.yaw.map(x => +x.toFixed(2)), chin: m.chin.map(x => +x.toFixed(2)) },
    legLenHost: +legLenHost.toFixed(4), groundHost: { L: +groundHost.L.toFixed(4), R: +groundHost.R.toFixed(4) },
    // The GU bone-255 usage-4 root translation over the frames, in host metres and relative to frame 0. It is NOT part
    // of the GU series above (guPose keeps it out of the bone locals), so a reader comparing `cogY` with `host.cogY`
    // cannot attribute a height difference without it - dumping it here removes that algebraic recovery step from any
    // later audit. Under gu-only the writer adds this delta (including sub-threshold travel) to bind; under legacy it
    // adds it only when GU crosses the movement threshold and otherwise uses host travel. See rootPolicy/rootSource.
    root: S.rootDelta.map(t => t.map(rd)),
  };
  // IK gate
  const rq = new Map();
  for (const row of mot.rows) { const b = SKL.bones.find(x => x.hash === row.hash); if (b) rq.set(b.name, row); }
  const g = ikGap(f => at(f), frames + 1);
  r.gapAfter = +g.max.toFixed(4); r.gapAfterFrame = g.frame;
  // row-level diff against the base payload
  const sig = row => JSON.stringify({ h: row.hash, fl: row.flags, b: row.blocks.map(x => [x.ch, x.type, x.keys, x.times ? x.times.toString('hex') : '', x.values.toString('hex'), x.coef ? x.coef.toString('hex') : '']) });
  const A = baseModel.payloads[kBase].rows, B = mot.rows, diffs = [];
  const nameOfRow = r => SKL.bones.find(x => x.hash === r.hash)?.name ?? r.hash.toString(16);
  if (A.length !== B.length) {
    // rows were created (v7): compare by bone hash, report names
    const group = rows2 => { const m = new Map(); for (const r of rows2) { if (!m.has(r.hash)) m.set(r.hash, []); m.get(r.hash).push(r); } return m; };
    const a = group(A), b = group(B);
    for (const [h, brs] of b) {
      const ars = a.get(h) ?? [];
      if (ars.length !== brs.length || ars.some((r, i) => sig(r) !== sig(brs[i]))) diffs.push(nameOfRow(brs[0]));
    }
    for (const [h, ars] of a) if (!b.has(h)) diffs.push(`${nameOfRow(ars[0])} (row removed)`);
    r.rowCountDelta = B.length - A.length;
  } else for (let i = 0; i < A.length; i += 1) if (sig(A[i]) !== sig(B[i])) diffs.push(nameOfRow(A[i]));
  r.rowsChanged = diffs;
  r.rowsUnexpected = diffs.filter(n => !(drive.has(n) || n === 'Root' || IK_PAIRS.some(([t]) => t === n)));
  r.out = outPath;
  r.headerFrames = [model.payloads[k].frames, mot.frames];
  r.yawBone = yawBone;
  delete r._gu; delete r._targetQ;
}
// per-file summary: unchanged payloads, entry table, tail
{
  const samePayloads = [], diffPayloads = [];
  model.payloads.forEach((p, k) => {
    const a = src.subarray(p.at, p.at + p.size);
    const b = outBuf.subarray(back.payloads[k].at, back.payloads[k].at + back.payloads[k].size);
    const same = back.payloads[k].size === p.size && a.equals(b);
    (same ? samePayloads : diffPayloads).push(k);
  });
  const tableSame = pb.entries.length === pOut.entries.length
    && JSON.stringify(pOut.entries.map(e => [e.index, e.slotId])) === JSON.stringify(pb.entries.map(e => [e.index, e.slotId]))
    && JSON.stringify(back.entries) === JSON.stringify(model.entries);
  const tailSame = back.tail.length === model.tail.length;
  if (SOURCE_BIND) {
    const intended = new Set([0, ...results.map(r => r.payload ?? r.sharedPayload)]);
    if (!tableSame || diffPayloads.some(k => !intended.has(k))) throw new Error('source-bind changes an unassigned payload or alias');
    if (SOURCE_MULTI && (!tailSame || back.loader !== 'ok' || pOut.issues.length || pOut.summary.unparsedPayloads !== 0
      || intended.size !== PAIRS.length + 1 || diffPayloads.length !== intended.size))
      throw new Error('dual source-bind readback did not preserve the list and write each independent payload');
    sourceBind.payloadScope = { skeletonPayload: 0, writtenMotionSlots: results.map(r => r.slotId), oldPayloadsByteIdentical: samePayloads,
      oldPayloadsNotCertifiedForNewRig: samePayloads, entryAliasesUnchanged: tableSame, lifecycleSourceSlots: RIG_SUPPORT.map(p => p.slotId),
      byteEqualityIsGeometryProof: false };
  }
  const summary = { case: caseJson.name, file: listFile, out: outPath, bytes: [src.length, outBuf.length],
    guContactPolicy: GU_CONTACT,
    guBindPolicy: GU_BIND,
    poseMode: POSE_MODE,
    rootRotPolicy: ROOT_ROT_POLICY,
    unmappedChildPolicy: UNMAPPED_CHILD_POLICY,
    ...(COG_BASE === 'gu-absolute' ? { rootPolicyRequested: caseJson.rootPolicy ?? null, rootPolicyEffective: ROOT_POLICY,
      ...(caseJson.rootPolicy === undefined ? { rootPolicyNote: 'rootPolicy omitted; gu-absolute uses gu-only' } : {}) } : {}),
    ...(sourceBind ? { sourceBind } : {}),
    guSource,
    issues: pOut.issues?.length ?? null, baseIssues: pb.issues?.length ?? null, entryTableSame: tableSame,
    payloadsTotal: model.payloads.length, payloadsChanged: diffPayloads, payloadsIdentical: samePayloads.length,
    tailSameLength: tailSame, modified: [...modified], hostBones: SKL.count, mappedPairs: [...drive.entries()].filter(([, d]) => d.kind === 'bone').length,
    tailChainBones: tail ? tail.rise.length : 0, interpBones: [...drive.entries()].filter(([, d]) => d.kind === 'interp').map(([n, d]) => `${n}=${(d.u * 100).toFixed(0)}%(${d.a}->${d.d})`),
    drivenBones: drivenNames.length, droppedUnrowed: [...drive.keys()].filter(n => !SKL.bones.some(b => b.name === n)),
    droppedBonemapRows,
    ikPairs: IK.map(p => ({ effector: p.effector, target: p.target, side: p.side, root: p.root,
      anchor: p.anchor ? { guBone: p.guBone, bone: guToRise[p.guBone], how: p.anchor.how } : null, followFk: p.followFk })),
    ikSkipped, headBone: HEAD_BONE, headAnchor: headAnchor ? { guBone: guHead, bone: guToRise[guHead], how: headAnchor.how } : null,
    ikBind: ikBindInfo,
    planeSource: { field: PLANE.field, path: PLANE.path, list: PLANE.list, clips: hostFootPlane.clips,
      note: PLANE.field === 'host.planeMotlist' ? 'foot plane measured on host.planeMotlist, everything else on host.motlist' : 'foot plane measured on host.motlist' },
    hostFootPlane: { L: +hostFootPlane.L.toFixed(3), R: +hostFootPlane.R.toFixed(3), bind: { L: +hostFootPlane.bind.L.toFixed(3), R: +hostFootPlane.bind.R.toFixed(3) },
      clips: hostFootPlane.clips, median: hostFootPlane.median, groundRef: hostFootPlane.groundRef,
      fallback: hostFootPlane.fallback, source: hostFootPlane.source },
    // v8 GroundPlaneLowEdge: the body-shift gate of every written pair, with its numbers (see `r.planeShiftGate`).
    // Empty = every pair's solve stayed inside one leg length. Soft: nothing in this list blocks a build.
    planeShiftGates: results.filter((r) => r.status === 'written' && r.planeShiftGate).map((r) => ({ ...r.planeShiftGate })),
    // GU anchor bones whose reference had no standing family (the GU side reads 0 for them - unchanged - but is no
    // longer silent; see the guGround pre-pass above).
    guGroundNoFamily,
    // PASS | FAIL | NOT MEASURED over the pairs of this case; 'not run' = a pair that wrote nothing (shared payload,
    // skipped). `motions/stage.json` slotGates is derived from the same verdict, so a case-level count here and the
    // per-slot text there cannot disagree.
    slotVerdicts: results.reduce((a, r) => { const v = r.gateAll ?? 'not run'; a[v] = (a[v] ?? 0) + 1; return a; }, {}),
    notes };
  const resultText = JSON.stringify({ summary, pairs: results }, (key, v) => (key === 'poses' || key === 'G' || key === 'm' ? undefined : v), GU_CONTACT === 'ccd' || SOURCE_BIND ? undefined : 1);
  if (SOURCE_BIND && !SOURCE_MULTI && Buffer.byteLength(resultText) + 2 * sourceMeshBuffer.length + outBuf.length + 128 * 1024 > 5 * 1024 * 1024) throw new Error('source-bind candidate plus one mesh negative exceeds5MiB');
  let consumerSetText = null;
  if (SOURCE_BIND) {
    const unitIdentity = ({ state, variant, mode, sourceSite, handler }) => ({ state, variant, mode, sourceSite, handler });
    const project = values => SOURCE_MULTI ? values.map(x => {
      if (!Number.isFinite(x)) throw new Error('dual source-bind contains a nonfinite hit transform');
      return +x.toFixed(4);
    }) : values;
    const consumerSet = { schema: 'dq-gu-source-bind-set/1', deployable: false, sourceCaseSha256: sourceBind.inputs.case.sha256,
      inputs: sourceBind.inputs, ...sourceBind.outputs, result: { path: path.join(OUTD, 'result.json'), bytes: Buffer.byteLength(resultText), sha256: digest(Buffer.from(resultText)) },
      summary: { sourceBind: { policy: sourceBind.policy, localCoordinates: sourceBind.localCoordinates,
        ...(SOURCE_MULTI ? { units: SOURCE_UNITS.map(unitIdentity) } : { unit: unitIdentity(SOURCE_UNIT) }),
        mapped: sourceBind.mapped.map(({ bone, boneHash, meshIndex, guBone, guJoint }) => ({ bone, boneHash, meshIndex, guBone, guJoint })) } },
      hitJointSamples: { frameSpace: 'integer GU sample = host sample; model metres before actor/request dynamic scale',
        jointFields: ['guJoint', 'sourceWorldT', 'sourceWorldQ', 'writtenWorldT', 'writtenWorldQ'],
        ...(SOURCE_MULTI ? { projection: { decimalPlaces: 4, fullPrecision: 'pinned result.pairs[].hitJointSamples', use: 'diagnostic only; not hit-local coordinates' } } : {}),
        phases: results.filter(r => r.phaseId !== null).map(r => ({ phaseId: r.phaseId, slotId: r.slotId, gu: r.gu,
          ...(SOURCE_MULTI ? { unitIndex: r.unitIndex } : {}),
          frames: r.hitJointSamples.frames.map(f => ({ frame: f.frame, joints: f.joints.map(j => [j.guJoint, ...[j.sourceWorldT, j.sourceWorldQ, j.writtenWorldT, j.writtenWorldQ].map(project)]) })) })) } };
    const text = JSON.stringify(consumerSet);
    const setBytes = Buffer.byteLength(text);
    if (!SOURCE_MULTI && setBytes > 32768) throw new Error(`source-bind direct consumer set ${setBytes}B exceeds32KiB; no truncated projection`);
    consumerSetText = text;
  }
  if (SOURCE_MULTI) {
    // Keep all generated buffers in memory until scope/readback and each size guard agree.
    const bytes = { list: outBuf.length, mesh: sourceMeshBuffer.length, result: Buffer.byteLength(resultText),
      set: Buffer.byteLength(consumerSetText), case: caseBytes.length };
    const pairedBytes = bytes.list + bytes.mesh;
    // Actual paired files and three case files (positive plus the two small one-field controls).
    const generationBytes = pairedBytes + bytes.result + bytes.set + 3 * bytes.case;
    if (bytes.list > 5242880 || pairedBytes > 5663344 || bytes.result > 1048576 || bytes.set > 32768 || generationBytes > 7340032)
      throw new Error(`dual source-bind output budget exceeded: ${JSON.stringify({ ...bytes, pairedBytes, generationBytes })}`);
    fs.mkdirSync(OUTD); // this directory, not just its current contents, must be new
    for (const [file, data] of [[sourceMeshPath, sourceMeshBuffer], [outPath, outBuf],
      [path.join(OUTD, 'result.json'), resultText], [path.join(OUTD, 'source-bind-set.json'), consumerSetText]]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, data, { flag: 'wx' });
    }
  } else {
    fs.writeFileSync(path.join(OUTD, 'result.json'), resultText);
    if (SOURCE_BIND) fs.writeFileSync(path.join(OUTD, 'source-bind-set.json'), consumerSetText, { flag: 'wx' });
  }
  console.log(JSON.stringify(summary, null, 1));
  console.log(JSON.stringify(results.map(r => ({ role: r.role, slot: r.slotId, gu: r.gu, guF: r.guFrames, hostF: r.hostFrames, stretch: r.stretch, status: r.status, all: r.gateAll, nm: r.gateNotMeasured, fmt: r.rotFmt, rows: r.rowsWritten, changed: r.rowsChanged?.length, unexpected: r.rowsUnexpected, gapB: r.gapBefore, gapA: r.gapAfter, angErr: r.maxAngErrDeg, bone: r.maxAngErrBone, encErr: r.encodeErrDeg, encBone: r.encodeErrBone,
    dirErr: r.dirErrDeg, dirBone: r.dirErrBone, dirMean: r.dirErrMeanDeg, angleInv: r.angleInvDeg, angleInvBone: r.angleInvBone, ikTargets: r.ikTargets, ikPerPair: r.ikPerPair,
    footShift: r.footShiftCurve, undecoded: r.undecodedKeptRows, scaleKept: r.scaleRowsKept, seam: r.rootLoopSeam, bodySeam: r.seam ? `${r.seam.first}/${r.seam.last}` : null, seamWaiver: Number.isFinite(caseJson.seamWaivers?.[String(r.slotId)]) ? caseJson.seamWaivers[String(r.slotId)] : null, stretchWarn: r.stretchWarn, m: r.metrics })), null, 1));
  // A case whose gates FAIL used to leave the process at exit 0: the caller could not tell a good conversion
  // from a bad one (2026-11-01 audit row). --informational keeps the old always-0 behaviour and says so.
  // Split the two kinds. HARD gates describe correctness (NaN, bone length, yaw, angle inversion, IK below floor):
  // a fail there means the output is wrong, so the exit code must be nonzero. The quality gates (cogRms/headRms/
  // footRms) measure how close the GU and host skeletons can be brought together; the skeletons genuinely differ,
  // so a quality fail is reported loudly but does not block (--strict-quality makes it block).
  // NOTE the asymmetry, deliberately: newstate.mjs:859 keeps its own HARD list WITHOUT seam/feetPlaneShiftHard and
  // :860-861 records them as quality, so a new state can ship with a recorded boundary offset while this module exits 1 on it.
  // The stage records both facts (motion.retarget.bankN vs .exit.bankN); the policy call lives in the DEVLOG, not here.
  // 2026-11-22 route-B decision (user chose B; policy recorded in the session DEVLOG):
  // under SOURCE_BIND the `seam` value is measured against the payload this slot REPLACED (:3286-3299), not against
  // a real predecessor, and SOURCE_BIND forces alignSeam:false so the feasibility bisection at :2947 never runs.
  // Keeping `seam` hard there made the mode unable to exit 0 by construction. The sibling tool newstate.mjs:858
  // already keeps its list WITHOUT seam and :859-861 records it as a quality metric; this makes the two agree.
  // The measured value is still reported on every pair - it is demoted to a quality metric, not removed.
  const HARD = SOURCE_BIND
    ? ['nan', 'boneLen', 'cogFloor', 'yawEnd', 'angErr', 'dirErr', 'angleInv', 'ikTargetBelow', 'feetPlaneShiftHard']
    : ['nan', 'boneLen', 'cogFloor', 'yawEnd', 'angErr', 'dirErr', 'angleInv', 'ikTargetBelow', 'seam', 'feetPlaneShiftHard'];
  const hardFail = (r) => (r.status !== 'written' && r.status !== 'shared') || HARD.some((k) => r.gates && r.gates[k] && r.gates[k] !== 'PASS');
  const softFail = (r) => !hardFail(r) && (r.gateAll !== 'PASS' || Object.values(r.gates || {}).some((v) => v !== 'PASS'));
  const bad = results.filter(hardFail), soft = results.filter(softFail);
  // A NOT MEASURED slot is not a quality shortfall: nothing was measured, so nothing failed. Print it on its own line
  // with the gates that could not be evaluated, and keep it out of the QUALITY list (which would otherwise repeat it).
  // It still counts as `soft` for --strict-quality: shipping a clip whose feet were never scored is not "clean".
  const nonPass = (r) => Object.entries(r.gates || {}).filter(([, v]) => v !== 'PASS').map(([k]) => k).join(',');
  const unmeasured = results.filter((r) => r.gateAll === NOT_MEASURED);
  const softMeasured = soft.filter((r) => r.gateAll !== NOT_MEASURED);
  if (softMeasured.length) console.log('  QUALITY (not blocking): ' + softMeasured.map((r) => r.slotId + '[' + nonPass(r) + ']').join(' '));
  if (unmeasured.length) console.log(`  NOT MEASURED (feet never scored: not a pass, not a defect): ${unmeasured.length}/${results.length} ` + unmeasured.map((r) => `${r.slotId}[${nonPass(r)}]`).join(' '));
  if (bad.length) {
    // SeamAlign: a gate whose limit is meaningless without the measurement prints its value here. This line is the
    // LAST line of stdout, which is what `newstate.mjs` copies into its stage detail (`retarget failed: <line>`), so
    // the number shows up in the binding gate's text instead of having to be re-derived from result.json.
    const val = (r) => {
      const parts = [];
      if (r.gates?.cogFloor === 'FAIL') parts.push(`minCogY ${r.metrics?.minCogY} m < ${r.gateThresholds?.cogFloor ?? 0.25}`);
      if (r.gates?.seam === 'FAIL' && r.seam) parts.push(`seam ${r.seam.first.toFixed(3)}/${r.seam.last.toFixed(3)} m > ${r.gateThresholds?.seam ?? 0.05}`);
      return parts.length ? `(${parts.join('; ')})` : '';
    };
    const why = bad.map((r) => r.slotId + ':' + r.gateAll + '/' + r.status + val(r)).join(' ');
    if (argv.includes('--informational')) console.log('  INFORMATIONAL: ' + why);
    else { console.log('  GATE FAILURES: ' + why + (SOURCE_MULTI ? '' : ' (re-run with --informational to accept)')); process.exitCode = 1; }
  } else if (soft.length && argv.includes('--strict-quality')) {
    console.log('  GATE FAILURES (--strict-quality): ' + soft.map((r) => r.slotId).join(' '));
    process.exitCode = 1;
  }
}
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  await runCli();
}
