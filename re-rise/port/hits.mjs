#!/usr/bin/env node
// ===========================================================================
// hits.mjs -- the `hits` stage of the GU -> Rise port pipeline (S-C, 2026-10-31)
//
// WHY. Session S-A found that every ported monster plays GU animations with Rise hit data: the clip's
// `snow.enemy.EnemyHitAttackTrack` keys keep the donor's windows and `_hitDataId`s, so shape, damage,
// reaction and status are Rise's and the timing does not match the GU animation. This stage replaces
// both halves of that data for every slot the motion plan turned into a GU animation:
//   * one new rcol attack record per GU attackdata row (shape group from the GU hitsize table, damage /
//     reaction / status / element from the GU row, everything unmapped kept from the clone source), and
//   * the slot's clip hit windows retimed to the GU row's [A, A+B) and pointed at the new record.
//
// USAGE
//   node hits.mjs <port.json> <plan.tsv> <stage-dir> <out-dir> [options]
//     port.json    G:/tmp/Port/<gu>/port.json               (gu, host, entity)
//     plan.tsv     G:/tmp/Port/<gu>/mplan/plan.tsv          (REPLACE + NEW rows; parsed with plan-rows.mjs only)
//     stage-dir    G:/tmp/NewEmMulti/wex32                  (the entity's newem-pak work dir: rt/natives/stm/...)
//     out-dir      e.g. G:/tmp/Port/<gu>/hits               (everything this stage writes goes here)
//   options (all optional; the defaults are what the pipeline uses)
//     --atk <atk.tsv|dir> GU rows per motion (a directory is read as <dir>/atk.tsv). Default: $HITS_ATK_DIR,
//                         then <port.json dir>/atk-all/atk.tsv, then atk/atk.tsv, then <out>/atk.tsv
//     --gu-hit <json>     GU attackdata + hitsize dump (default G:/tmp/SA/hit/all/<gu>.json)
//     --rcol <file>       entity attack collider (default <stage-dir>/rt/natives/stm/enemy/<em>/<sub>/
//                         collision/<gu>_atk_colliders.rcol.20)
//     --mesh <file>       host mesh for the bind rotations (default: `host.mesh` of the motions stage's
//                         <port.json dir>/motions/cases/case-*.json)
//     --dry               compute and print, write nothing
//     --verbose           per-slot detail on stdout
//     --legacy-shape-offset  read the type 4/6 axial pair one float later (dump p1[1]/p1[2] = entry +0x24/+0x28)
//                         instead of the verified p1[0]/p1[1] (+0x20/+0x24); for A/B runs only, see rule 2
//     --legacy-variant-key  REGRESSION ONLY: resolve rows >= 1000 with the pre-2026-11-01 selection (the queried
//                         individual's own arc excluded from the variant candidates), so an old run can be reproduced
//     --legacy-species-only  REGRESSION ONLY: resolve rows < 1000 against the species table only (no ALL.tsv
//                         `variantarc:` arc), i.e. the pre-2026-11-01 lookup, so an old run can be reproduced
//     --allow-missing-hand  run without ALL.tsv (variant rows then come from the sibling dumps only)
//
// INPUTS (read only)
//   <port.json dir>/newstate/stage.json   the preceding stage's produced lists (`outputs[].src/dst`) and its
//                                         appended slots (`motion.slots[]`: slot "b:s", gu "lmt#mi")
//   <stage-dir>/rt/...                    the entity tree: motbank (bank -> list), the attack collider
//   <port.json dir>/motions/cases/*.json  the host mesh path (bind world matrices, `mesh.mjs parseBones`)
//   MHRS-private/kb/gu-mod-bones-all.tsv  GU joint id -> GU MOD bone index
//   MHRS-private/port-<em>/bonemap-*.json `guToRise` (MOD bone index -> Rise bone name) and `scale`
//   MHRS-private/rszmhrise.json           RSZ class layouts (rcol.mjs / rsz.mjs)
//   G:/tmp/SA/re/attr/final/ALL.tsv       hand attribution; its `table` column names the arc a row came from
//                                         (`variant:<arc>` = the table a row >= 1000 is read from, `variantarc:<arc>` =
//                                         the table a row < 1000 is read from). Of its 3443 data rows `table` is
//                                         `variant:<arc>` on 444, `variantarc:<arc>` on 59, a species name on 2905 and
//                                         `none` on 35, and every variant arc is a `_04` table, so the 503 variant
//                                         rows are what decide rule 6
//   <dir of --gu-hit>/<em>_<nn>.json      the other arc dumps of the same monster (rule 6); GU_HIT_DIR is the
//                                         fallback directory when the --gu-hit file sits elsewhere
//
// CONVERSION RULES (brief "Rules of the conversion"; mapping.tsv decides every field it covers)
//  1. One GU row -> one rcol attack, cloned from the T1 row the slot's track currently names, with
//     `_BaseDamage` = dmg, `_DamageType` = the GU reaction lookup (`REACT`, transcribed from
//     MHRS-private/kb/gu-rise-react-map.tsv; the ids that table leaves without a candidate keep the clone
//     source's value and are listed - gate `react.coverage` fails on any other gap),
//     `_BaseDebuffType/Value` = the ailment bits + ailv,
//     `_BaseAttackElement` = the attr element bits; every field mapping.tsv leaves [U] keeps the clone source's
//     value. An id is reused for a byte-identical request (same GU row, same shape set, same clone source).
//  2. Shapes: GU hitsize item `joint` is a GU joint id -> MOD bone index -> Rise bone (`guToRise`), 255 -> Root.
//     Geometry in the Rise bone's local frame: p = R_bind^T * (S * p_gu), r = S * r_gu, S = bonemap `scale`
//     (the same cm -> Rise-metre factor gu2mesh.mjs uses: "Positions are GU centimetres times scale",
//     MHRS/tools/gu2mesh.mjs:39-40; the brief's "0.01 * S" would shrink every shape 100x because the bonemap's
//     scale ALREADY carries the 0.01 -- numeric check in HitsStage.md). GU type 0 -> Rise 1 (sphere, radius in
//     p0.w), 1 -> 3 (capsule, joint_b = joint_a), 2 -> 3 (joint_b = second joint), 3/5 -> no shape (the GU builder
//     skips them), 4 and 6 -> 3 (two-point shape) with the cylinder's two endpoints on the anchor frame's Y:
//       4 (world-vertical cylinder)  -> `_CustomShapeType` 0 (capsule): kept byte-identical to the pre-2026-11-01
//          output on purpose, that output is this stage's regression baseline (a world-vertical segment is not
//          always the anchor bone's local Y, so the flat-cap variant is a separate change with its own A/B run);
//       6 (owner-up cylinder)        -> `_CustomShapeType` 1 = the Rise cylinder (em024_00 g19, em092_00 g2/g5,
//          em131_00 g2/g3 in MHRS-private/kb/rise-atk-shapes-all.tsv: shape_type 3 + custom 1, p0/p1 on local Y,
//          radius in body[8]), i.e. the faithful mapping of GU's flat-bottom cylinder instead of a capsule whose
//          two hemispherical caps overstate the volume by (1 + 4r/3L): 3.2x for 紫毒姬's poison disc (r 3.25 m,
//          L 2 m). The axial scalars are the GU entry's +0x20 (endpoint 1) and +0x24 (endpoint 2): the item copy
//          function 0x16dddc loads them from those two offsets into the builder's +0x20/+0x24 (0x16de2c/0x16de34),
//          and the type-6 path reads exactly those two words (0x16f120/0x16f124) and scales them by the anchor
//          joint matrix's Y column (0x16f1dc.., matrix +0x10/+0x14/+0x18). The dump's `p1` is that same entry vec3
//          (+0x20..+0x2c), so A = p1[0] and B = p1[1] -- verified byte-for-byte against the raw hitsize files
//          (G:/tmp/review/shape6/axis-check.mjs section 1). `--legacy-shape-offset` reads the pair one float later
//          (p1[1]/p1[2]) for A/B runs; it reproduces the 2026-11-01 review's table, not the conversion.
//     Items with `cond != 0` are omitted for slots whose plan state path contains `TailCut`, kept otherwise.
//  3. Windows. A GU row is live in GU motion frames [A, A+B) when the arm happens at motion start, but the arm
//     only runs once the GU motion has played `arm_frame` frames (F, empty = 0 = ungated), so:
//       A < 1  -> [F, F+B)          live from the arm instant (0x7dc2c: A < 1 takes the immediate path)
//       A >= 1 -> [max(A, F), A+B)  motion-relative, linearised at the arm (A' = A + base - em[0x500] clamped at 0,
//                                   end untouched: a window the arm misses is cut at the arm instant)
//     Those are mapped through the retargeter's own frame map: the motions stage keeps the HOST slot's payload length
//     and writes GU frame g at host frame g * hostFrames/(guFrames-1) (retarget-x.mjs:37-38), so the first and the
//     last live GU frame (start, end-1) become round((start-1)*s) and round((end-2)*s) with s =
//     payloadFrames/(guFrames-1) - mapping.tsv's [A-1, A+B-2] shape, which is what an F = 0 row writes today.
//     s = 1 for every 1:1 slot (all NEW slots: newstate writes frames = guFrames-1), and s != 1 for a REPLACE slot
//     whose host clip is not the GU length (e.g. em005 2:29: 313 host frames for 279 GU frames -> s = 1.126). The
//     slot's GU rows, sorted by A, go to its hit tracks in track order (clip order, then track order); when it arms
//     MORE rows than the slot has hit tracks, the rows with damage or a mapped ailment are wired first and an inert
//     twin (dmg 0, no ailment) is the one left out (em005 2#3: rows 59 dmg 30 and 14 dmg 20 + poison over row 58
//     dmg 0). The "motion end" is the .mot payload's f32@+96 (`motlist.mjs` frameLength), NOT the CLIP's own `frames`
//     (only the last keyed frame of that clip's event timeline, stale after a retarget). A window whose end passes
//     the motion end is clamped and listed; a row starting past it is `open` (listed, not written) with reason
//     `arm after clip end (F=..)`. A row whose
//     `arm_bound` is 0 (flags bit0 set: not bound to the motion id) keeps counting down after the motion ends, so its
//     clip window is clamped to the motion end AND the remainder is listed (`unbound, continues after the motion`).
//     Windows additionally stay inside the clip's keyed range by raising `clip.frames` to the window end (the
//     "extend, never shrink" rule the newstate stage uses; vanilla holds window_end <= clip.frames in 186/186 hit
//     tracks of four lists). A track without a GU row (surplus) is parked at max(motion end, clip.frames)+1 so it
//     cannot fire for any consumer, and listed. Rows without a track are `open`. A slot whose list record has no
//     CLIP block cannot be written at all: its armed rows are listed as `open` with reason `slot has no clip block`
//     (they would otherwise vanish from the summary as `rows: []`). `alt_row` (the powered/enraged twin) is not
//     used, the twin is listed. A row is keyed to the motion it is ARMED under: atk.tsv's `lmt mi` already carries
//     the execution-order motion, and a row still keyed by `code_motion` only goes to `arm_motion` when that column
//     names a different motion.
//  4. A slot whose CLIP block is shared with another slot gets its own copy first (`clip-edit cloneBlock`).
//  5. A GU row whose hitsize group index is outside the arc's hitsize table cannot give shapes (em069_00 rows 57-68
//     reference groups 26..30 of a 26-group table, gu-hit-port.md:9): its window is retimed to GU's and the clone
//     source's record (with its shapes and payload) is kept, listed in `open` with `keptDonor: true`.
//     A monster whose GU side arms no row at all (em012_00: 27 surveyed motions, 0 rows) is a valid input - the stage
//     has nothing to wire and only disarms / lists; the collider is then not part of its output.
//  6. Row numbers are resolved in two tables (gu-hit-port.md:19, "row < 1000 species table, >= 1000 variant table"):
//     `row` < 1000 is index `row` of `enemy\hit_data\<gu>_attackdata`; `row` >= 1000 is index `row - 1000` of the
//     VARIANT arc's attackdata table, which is where GU resolves a variant monster's own rows (atk-rows.mjs:1043
//     resolves exactly this way through GUARC.loadAttackdata). The variant arc is read from data, never assumed: the
//     arc named by ALL.tsv's `table=variant:<arc>` for this em first, then the sibling arc dumps `<em>_<nn>.json`
//     beside `--gu-hit`. It is a property of the EM, not of the queried individual: the 1000+ namespace belongs to
//     the non-species arc, so the queried individual is NOT excluded from the candidates. For a species port the
//     variant arc is the sibling (em066_00 row 1012 = em066_04_attackdata[12]); for a variant individual its own
//     table IS the variant table (em066_04 row 1012 = the same record), because the entity loads its own arc and the
//     shared FSM arms `1000 + i` for the same slot (em019_04 row 1058 = index 58 of its 59 records, a row the
//     58-record species table cannot hold). The species arc `<em>_00` never stands in for the variant table (0 of the
//     503 `variant`/`variantarc` rows name one), so a monster whose variant ships no attackdata of its own keeps the historical
//     rejection instead of reading the base table under a variant label. `--legacy-variant-key` restores the
//     pre-2026-11-01 selection (self excluded) for regression comparison only. A variant record brings ITS OWN
//     hitsize table with it (the `hts` index of a variant row
//     belongs to the variant arc: em066_04 group 10 is an 8-shape body set while em066_00 group 10 is two root
//     spheres), so `keptDonor` is decided against the hitsize table the record came from. A row that resolves in no
//     variant table, in more than one unnamed table, or beyond a table's record count, is listed in `open` with the
//     tables and the index that were tried - the species behaviour is unchanged when nothing else is known (a row
//     < 1000 that no ALL.tsv cell labels stays `attackdata row N missing in <gu>.json`), and GU's 0xFFFFFFFF "no row"
//     sentinel keeps that same message because it is not a table index at all.
//     The `row < 1000 species` half has ONE exception, and ALL.tsv states it: a `table=variantarc:<arc>` cell means
//     the row is record `row` of THAT arc's attackdata table - the same table `variant:<arc>` names for rows >= 1000,
//     read at `row` instead of `row - 1000`. 59 of its 3444 rows say so, in four ems, and every one of them is past
//     the species table's record count, so the species lookup can only fail for it: em018 row 63 (species 55),
//     em037 rows 33-39 (32), em060 rows 24/25/27/29/30/32/34 (24), em063 rows 57/59/61/62/69/70 (52). Such a row is
//     resolved in the named arc's table FIRST (`lowVariantArcRows`), with the species table kept as the fallback, and
//     is noted as "a variant-arc row below 1000"; its record brings that arc's hitsize table with it, so rule 5's
//     `keptDonor` decision is taken against the arc the record came from. A labelled row that resolves nowhere names
//     the labelled arcs, their record counts and the species table in its `open` reason. `--legacy-species-only`
//     restores the species-only lookup for regression comparison only.
//
// GATES (each is an independent re-read, never the writer's own numbers)
//   (a) window.inClip     every written window: 0 <= start <= end <= clip.frames (and the requested end was in turn
//                         clamped to the motion length)
//   (b) hitId.resolves    every `_hitDataId` in every edited slot's clips is a T1 id of the OUTPUT rcol. An id that
//                         did not resolve in the INPUT either is a vanilla defect (em021_00's clips reference 207/208,
//                         which the em090_00 collider has not): listed as a warning, not a failure. Only an id this
//                         stage wrote, or one that resolved before and not now, fails the gate.
//       ids.referenced    a new id is referenced only by the tracks this stage wrote, and every new id is used
//                         (the check.mjs E analogue)
//       payload.own       no edited slot shares its .mot payload with a slot playing a different GU motion (that
//                         would make the retarget frame map, and so the window scale, belong to someone else)
//   (c) rcol.roundTrip    readRcol(out) -> writeRcol is byte identical
//       rcol.originals    every pre-existing group / shape / T1 row decodes as before (shapes: same resolved RSZ
//                         instance, only `userDataIndex` may shift by the number of added rows)
//       rcol.rsz          `rsz.mjs parseRsz` parses the output as cleanly as the input (same issues/unsupported)
//                         (this is the check.mjs A/B/C/E suite re-implemented with independent readers; its corpus
//                          gate D is the separate G:/tmp/SD/RcolFormat769/gate-corpus.mjs run in HitsStage.md)
//       hash.convention   the group name hashes and shape joint hashes written for the new attacks are RE Engine
//                         murmur3 over the UTF-16LE bytes (seed 0xFFFFFFFF), re-derived with clip-edit's murmur3 -
//                         the convention the file's own vanilla groups/joints use (em005_00 17/17 and 55/55)
//   (d) motlist.motsim    `newem/motsim.mjs` simulate() reports no problem on every output list
//       motlist.issues    `motlist.mjs parseMotlist` reports 0 issues on every output list
//   (e) untouched         every output list: same length as the post-clone base, every unedited slot's block and
//                         every byte outside an edited slot's block identical, and inside an edited block only the
//                         hit windows, `_hitDataId` values and `clip.frames` differ; the trailing per-track
//                         {frame, window length} pairs that move with a retimed window are named in the detail (a
//                         pair that moves on a clip with no retimed hit track fails the gate)
//   (f) sample.records    five sampled GU rows: the output record fields and its shape group equal the mapping
//
// OUTPUTS
//   <out>/natives/stm/enemy/<em>/<sub>/mot/<gu>_<bank>.motlist.528   edited lists (same relative paths as their
//                                                                    newstate inputs)
//   <out>/natives/stm/enemy/<em>/<sub>/collision/<gu>_atk_colliders.rcol.20   grown collider
//   <out>/stage.json   { stage, gu, at, ok, gates, outputs: [{src, dst}], hits: [per slot ...], summary }
//                      (the same shape newstate.mjs / ai.mjs write, so port-monster.mjs wraps it as `hits`).
//                      A monster with nothing to edit at all yields `outputs: []` and `summary.outputsEmpty: true`
//                      (port-monster's `outputs` gate wants a non-empty list today; the wrapper must accept the empty
//                      case when this flag is set, otherwise the stage cannot pass that monster).
//
// DETERMINISM: every output is rebuilt from the inputs on every run; nothing is cached between runs.
// ===========================================================================
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { readPlan, guPointer } from "./plan-rows.mjs";
import { resolveAtk } from "./atk-resolve.mjs";
import { newstateStageEvidence } from "./retarget-result.mjs";
import * as ce from "../clip-edit.mjs";
import { parseMotlist } from "../motlist.mjs";
import { parseBones } from "../mesh.mjs";
import { parseRsz } from "../rsz.mjs";
import { simulate as motsimSimulate } from "../newem/motsim.mjs";
// rcol reader/writer (S-D) and record growth (S-A) are those sessions own tools, imported where they live
import { readRcol, writeRcol, RszWalker, readRecordFields } from "../vendor/rcol.mjs";
import { addAttack, writeRcolGrow } from "../vendor/rcolgrow.mjs";

const WS = "G:/omp works";
// Directory of this file, for helper scripts (fsm-states.mjs). Built from the URL because the workspace path has a space.
const HERE = path.dirname(new URL(import.meta.url).pathname.replace(new RegExp("^/"), "").replace(/%20/g, " "));
const DUMP_PATH = `${WS}/MHRS-private/rszmhrise.json`;
let DUMP = null; // parsed once in main()
const MOD_BONES_TSV = `${WS}/MHRS-private/kb/gu-mod-bones-all.tsv`;
const GU_HIT_DIR = "G:/tmp/SA/hit/all";
// hand attribution of GU rows to actions (S-A): its `table` column names the arc a row came from (`species`,
// `variant:<arc>`, `variantarc:<arc>`) - the data this tool reads a variant arc name from
const ALL_HAND_TSV = "G:/tmp/SA/re/attr/final/ALL.tsv";

// GU reaction id -> `snow.hit.DamageType`, transcribed from MHRS-private/kb/gu-rise-react-map.tsv (`rise_type`
// column; the enum value is the one that table's own basis text states, e.g. "rise=KnockBack=2:81139").
// 70 of its 75 rows carry a candidate, in 13 groups below (the comment names the table's `gu_name` family).
const reactIds = (dt, ids) => ids.map((r) => [r, dt]);
const REACT = new Map([
  ...reactIds(1, [0]),                                                       // none
  ...reactIds(2, [1, 8, 9, 14, 15, 16, 17, 20, 23, 25, 26, 27, 28, 29, 32, 33, 34, 35, 36,
    50, 51, 52, 53, 54, 55, 58, 59, 62, 63, 64, 65, 66, 67, 68, 69, 70, 72, 73]), // default_flinch
  ...reactIds(3, [10, 31]),                                                  // knockback_far
  ...reactIds(4, [2, 13, 74]),                                               // knockback
  ...reactIds(9, [3, 30]),                                                   // heavy_knockback_variant
  ...reactIds(10, [4, 5]),                                                   // wind_small
  ...reactIds(11, [6]),                                                      // wind_large (middle tier)
  ...reactIds(12, [7]),                                                      // wind_large (strongest tier)
  ...reactIds(13, [18]),                                                     // posture31 (small tremor)
  ...reactIds(14, [19]),                                                     // posture31 (large tremor)
  ...reactIds(15, [37, 38, 39, 40, 41]),                                     // status_80/12/13/14/15 small roar
  ...reactIds(16, [42, 43, 44, 45, 46, 47]),                                 // status_80/12/13/14/15 large roar
  ...reactIds(18, [21, 22, 48, 56, 57, 60, 61]),                             // the bind / grab sub-table
  ...reactIds(6, [49]),                                                      // ButtobiSp: GU react 49 is player damage reaction 67 (React49 2026-11-08, Enums_Internal.hpp:81143)
]);
/** The four gu-rise-react-map.tsv rows whose `rise_type` is `-`: the table finds no Rise DamageType for them
 *  (gu_react 11/12/71 = the three action-state-128 writes, 24 = reaction_38), so `_DamageType`
 *  keeps the clone source's value and the record is listed. Any OTHER react id missing from REACT is a table gap,
 *  and gate `react.coverage` fails on it instead of letting the host value through silently.
 *  React 49 left this set on 2026-11-08: it maps to snow::hit::DamageType.ButtobiSp = 6 (React49 report, tag [B];
 *  the evidence is a reproduced positive control on react 44, the dispatcher whitelist at 0x2f2424, and 134 GU
 *  rows of which 111 sit interleaved with react 1/2/3/31 in the same combo strings). */
const REACT_NO_CANDIDATE = new Set([11, 12, 24, 71]);
// mapping.tsv element bits -> snow.hit.AttackElement (0 None, 1 Fire, 2 Thunder, 3 Water, 4 Ice, 5 Dragon)
const ELEMENTS = [[0x04, 1], [0x10, 3], [0x40, 2], [0x80, 4], [0x20, 5]];
// `snow.hit.userdata.EmHitAttackShapeData._CustomShapeType` (rszmhrise.json class cbf6f554, original_type
// snow.hit.CustomShapeType): 0 = the default shape (sphere / capsule, read as one or two points), 1 = cylinder.
// 1 is what every cylinder in the corpus carries (MHRS-private/kb/rise-atk-shapes-all.tsv, shape_type 3 +
// custom_shape_type 1: em024_00 g19 デスサイクロン, em092_00 g2 シリンダー / g5 百貫落とし岩, em131_00 g2/g3).
const CUSTOM_SHAPE_CYLINDER = 1;

const f3 = (v) => Math.round(v * 1e6) / 1e6;
const json = (v) => JSON.stringify(v);
const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
/** UTF-16LE NUL-terminated string at a raw file offset (null outside the file). */
function strAt(buf, off) {
  if (!(off > 0 && off + 1 < buf.length)) return null;
  let s = "";
  for (let i = off; i + 1 < buf.length; i += 2) { const c = buf.readUInt16LE(i); if (!c) break; s += String.fromCharCode(c); }
  return s;
}

function parseTsv(text) {
  const L = text.split(/\r?\n/);
  const hi = L.findIndex((l) => l && !l.startsWith("#"));
  if (hi < 0) throw new Error("no table header");
  const header = L[hi].split("\t");
  const rows = [];
  for (let i = hi + 1; i < L.length; i += 1) {
    if (!L[i] || L[i].startsWith("#")) continue;
    const c = L[i].split("\t");
    rows.push(Object.fromEntries(header.map((k, j) => [k, c[j] ?? ""])));
  }
  return { header, rows };
}

// ---------------------------------------------------------------------------
// GU side
// ---------------------------------------------------------------------------
/** atk.tsv -> { surveyed, byMotion, stats }. A motion has a line even when it arms nothing (empty `row`), so
 *  "surveyed but no row" (the GU motion has no hitbox) is distinguishable from "not surveyed" (unknown).
 *  Per row: `F` = arm_frame (the motion position at which the arm runs; 0 when the column is empty, i.e. no gate),
 *  `bound` = arm_bound (1 motion-bound, 0 flags bit0 set = survives a motion change, null unresolved), and
 *  `armMotion` = arm_motion. A row belongs to the motion it is ARMED under: when `arm_motion` names a different
 *  motion the row is keyed there, not under `lmt mi` (atk-rows.mjs execution-order attribution). */
function loadAtk(p) {
  const { rows } = parseTsv(fs.readFileSync(p, "utf8"));
  const surveyed = new Set();
  const byMotion = new Map();
  const stats = { rowLines: 0, armFrames: 0, bound: 0, unbound: 0, boundUnknown: 0, rekeyed: [], codeMotionDiffers: 0 };
  for (const r of rows) {
    const own = String(r.lmt ?? "").includes("#") ? String(r.lmt) : `${r.lmt}#${r.mi}`;
    if (!own) continue;
    surveyed.add(own);
    const am = String(r.arm_motion ?? "").trim();
    const armKey = am && am !== own ? (am.includes("#") ? am : `${am}#${r.mi}`) : null;
    if (armKey) surveyed.add(armKey);
    if (!r.row) continue;
    const key = armKey ?? own;
    const rawF = String(r.arm_frame ?? "").trim();
    const f = rawF === "" ? 0 : Number(rawF);
    const rawB = String(r.arm_bound ?? "").trim();
    const b = rawB === "" ? null : Number(rawB);
    const row = {
      row: +r.row, A: +r.A, B: +r.B, alt: r.alt_row ? +r.alt_row : null, tag: r.tag ?? "",
      F: Number.isFinite(f) ? Math.max(0, Math.round(f)) : 0,
      bound: b === 0 || b === 1 ? b : null,
      armMotion: armKey, codeMotion: r.code_motion ?? "",
    };
    if (!byMotion.has(key)) byMotion.set(key, []);
    byMotion.get(key).push(row);
    stats.rowLines += 1;
    if (row.F > 0) stats.armFrames += 1;
    if (row.bound === 0) stats.unbound += 1;
    else if (row.bound === null) stats.boundUnknown += 1;
    else stats.bound += 1;
    if (armKey) stats.rekeyed.push({ row: row.row, from: own, to: armKey });
    if (row.codeMotion && row.codeMotion !== own) stats.codeMotionDiffers += 1;
  }
  for (const v of byMotion.values()) v.sort((a, b) => a.A - b.A || a.B - b.B || a.row - b.row);
  return { path: p, surveyed, byMotion, stats };
}

/** The attackdata + hitsize pair one arc dump carries (`enemy\hit_data\<arc>_attackdata` and `_hitsize`). The pair
 *  travels with the record: a row's `hts` is an index into the hitsize table of the SAME arc its record comes from
 *  (em066_04 group 10 is an 8-shape body set, em066_00 group 10 is two root spheres - a variant row read out of the
 *  species hitsize would silently get somebody else's shapes). */
function loadArcTables(arc, p) {
  const j = readJson(p);
  const keys = Object.keys(j.tables ?? {});
  const atkKey = keys.find((k) => k === `enemy\\hit_data\\${arc}_attackdata`) ?? keys.find((k) => /_attackdata$/.test(k) && /^enemy\\hit_data/.test(k));
  const hsKey = keys.find((k) => k === `enemy\\hit_data\\${arc}_hitsize`) ?? keys.find((k) => /_hitsize$/.test(k) && /^enemy\\hit_data/.test(k));
  if (!atkKey || !hsKey) throw new Error(`${p}: no enemy\\hit_data attackdata/hitsize table (has ${keys.join(", ")})`);
  return { path: p, atk: j.tables[atkKey], hs: j.tables[hsKey], atkKey, hsKey, label: atkKey.split("\\").pop() };
}

/** A variant arc's dump must carry an attackdata/hitsize pair OF ITS OWN: some variant dumps only repeat the species
 *  tables (em043_05.json has em043_00_attackdata and no em043_05_attackdata), and reading those through the loose
 *  fallback above would hand back the species table under a variant label - a silently wrong record. */
function loadVariantArcTables(arc, p) {
  const j = readJson(p);
  const keys = Object.keys(j.tables ?? {});
  const atkKey = `enemy\\hit_data\\${arc}_attackdata`;
  const hsKey = `enemy\\hit_data\\${arc}_hitsize`;
  const missing = [atkKey, hsKey].filter((k) => !keys.includes(k));
  if (missing.length) {
    throw new Error(`${path.basename(p)} ships no ${missing.join(" / ")} table of its own (hit_data tables in it: ${keys.filter((k) => k.startsWith("enemy\\hit_data\\")).join(", ") || "none"})`);
  }
  return { path: p, atk: j.tables[atkKey], hs: j.tables[hsKey], atkKey, hsKey, label: atkKey.split("\\").pop() };
}

/** Variant-arc candidates of one GU entity, read from data only (never a hardcoded arc name):
 *  * the hand attribution's own answer: every ALL.tsv `table` cell that names an arc (`variant:<arc>` is the table
 *    row numbers >= 1000 are read from, `variantarc:<arc>` the same table read at a row < 1000), for this em;
 *  * every sibling arc dump of the same monster (`<dir of --gu-hit>/<em>_<nn>.json`, then GU_HIT_DIR - the dumps
 *    carry one file per shipped arc, so a monster the hand table never surveyed still has its arcs listed).
 *  What is excluded is the SPECIES arc `<em>_00`, never the queried individual: the 1000+ namespace is a property of
 *  the em (its non-species arc), so a variant individual's own table is a candidate like any other
 *  (em019_04 row 1058 = index 58 of its own 59-record table). `legacyVariantKey` restores the pre-2026-11-01
 *  selection, which excluded the individual and so hid its own table.
 *  ALL.tsv-named arcs come first; that order is the tie-break when two tables hold the same index. */
function variantArcCandidates(gu, p, opts = {}) {
  const em = gu.slice(0, 5);
  const speciesArc = `${em}_00`;
  const legacy = opts.legacyVariantKey ?? process.argv.includes("--legacy-variant-key");
  // the arc that must not stand in for the variant table: the queried individual before 2026-11-01, the species arc
  // now (ALL.tsv names a `<em>_00` table as `variant:<arc>` in 0 of its 3444 rows, and reading the base table under a
  // variant label would hand back the record the fix exists to stop using)
  const excludedArc = legacy ? gu : speciesArc;
  const named = [];
  // The hand attribution table names which arc holds a variant row. A missing file used to degrade silently to the
  // sibling-dump search (2026-11-01 harness finding N5): rows >= 1000 then resolve from the wrong arc or not at all
  // while the run still looks clean. Default is now fatal; --allow-missing-hand opts into the old behaviour.
  if (!fs.existsSync(ALL_HAND_TSV)) {
    const msg = `hand attribution table missing: ${ALL_HAND_TSV}`;
    if (process.argv.includes("--allow-missing-hand")) console.error(`WARN ${msg} (variant-arc rows will resolve from sibling dumps only)`);
    else throw new Error(`${msg} (pass --allow-missing-hand to run without it)`); // was `fail(...)`: never defined, so this path threw ReferenceError
  }
  if (fs.existsSync(ALL_HAND_TSV)) {
    const { header, rows } = parseTsv(fs.readFileSync(ALL_HAND_TSV, "utf8"));
    const ti = header.indexOf("table");
    if (ti >= 0) {
      for (const r of rows) {
        if (r.em !== em) continue;
        const m = /^variant(?:arc)?:(.+)$/.exec(String(r.table ?? "").trim());
        if (m && m[1] !== excludedArc && !named.includes(m[1])) named.push(m[1]);
      }
    }
  }
  const seen = [];
  for (const d of [...new Set([path.dirname(p), GU_HIT_DIR])]) {
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) continue;
    for (const f of fs.readdirSync(d).sort()) {
      const m = /^(em\d{3}_\d{2})\.json$/.exec(f);
      if (!m || m[1] === excludedArc || m[1].slice(0, 5) !== em || seen.includes(m[1])) continue;
      seen.push(m[1]);
    }
  }
  return [
    ...named.map((arc) => ({ arc, from: path.basename(ALL_HAND_TSV) })),
    ...seen.filter((a) => !named.includes(a)).map((arc) => ({ arc, from: "sibling dump" })),
  ];
}

/** ALL.tsv rows of one em whose `table` cell is `variantarc:<arc>`: row value -> the arcs named for that row, in file
 *  order (a Map, so a row nobody named costs no lookup). This is the second half of rule 6: the hand attribution
 *  writes `variantarc:<arc>` for a row BELOW 1000 that is not species data but record `row` of a
 *  variant arc's attackdata table - the same table `variant:<arc>` names for rows >= 1000, read at `row` instead of
 *  `row - 1000`. It is 59 lines in four ems today (em018 row 63, em037 rows 33-39, em060 rows 24/25/27/29/30/32/34,
 *  em063 rows 57/59/61/62/69/70), and every one of those rows is past the species table's record count (55/32/24/52
 *  records), so the species lookup could only ever fail for them. Rows >= 1000 are not collected here: they already
 *  resolve through the variant table by construction, and their ALL.tsv label is `variant:`. */
function lowVariantArcRows(em) {
  const map = new Map();
  if (!fs.existsSync(ALL_HAND_TSV)) return map; // loadGuHit has already decided whether a missing file is fatal
  const { header, rows } = parseTsv(fs.readFileSync(ALL_HAND_TSV, "utf8"));
  const ti = header.indexOf("table");
  const ri = header.indexOf("row");
  if (ti < 0 || ri < 0) return map;
  for (const r of rows) {
    if (r.em !== em) continue;
    const m = /^variantarc:(.+)$/.exec(String(r.table ?? "").trim());
    if (!m) continue;
    const row = Number(r.row);
    if (!Number.isInteger(row) || row < 0 || row >= 1000) continue;
    const arcs = map.get(row) ?? [];
    if (!arcs.includes(m[1])) arcs.push(m[1]);
    map.set(row, arcs);
  }
  return map;
}

function loadGuHit(gu, p, opts = {}) {
  const legacyVariantKey = opts.legacyVariantKey ?? process.argv.includes("--legacy-variant-key");
  const legacySpeciesOnly = opts.legacySpeciesOnly ?? process.argv.includes("--legacy-species-only");
  const base = loadArcTables(gu, p);
  const variants = [];
  const tried = [];
  const dir = path.dirname(p);
  for (const c of variantArcCandidates(gu, p, { legacyVariantKey })) {
    const local = `${dir}/${c.arc}.json`;
    const src = fs.existsSync(local) ? local : (fs.existsSync(`${GU_HIT_DIR}/${c.arc}.json`) ? `${GU_HIT_DIR}/${c.arc}.json` : null);
    if (!src) { tried.push(`${c.arc} (${c.from}: no dump at ${local})`); continue; }
    try {
      const t = loadVariantArcTables(c.arc, src);
      variants.push({ arc: c.arc, from: c.from, ...t });
      tried.push(`${c.arc} (${c.from}: ${t.label}, ${t.atk.rows?.length ?? 0} records)`);
    } catch (e) { tried.push(`${c.arc} (${c.from}: ${e.message})`); }
  }
  return { ...base, gu, em: gu.slice(0, 5), variants, variantTried: tried, legacyVariantKey, legacySpeciesOnly, lowVariant: legacySpeciesOnly ? new Map() : lowVariantArcRows(gu.slice(0, 5)) };
}

/** One GU attackdata row number -> its record. Row < 1000 is an index into the species table; a row >= 1000 is a
 *  VARIANT row: value `1000 + i` is record `i` of the variant arc's attackdata table (gu-hit-port.md:19 "row < 1000
 *  species table, >= 1000 variant table"; atk-rows.mjs:1043 resolves it exactly this way through
 *  GUARC.loadAttackdata, and the hand table records every such row as `variant:<arc>`). Returns
 *  { rec, src, variant, index } when it resolves - `src` is the arc pair the record and its hitsize group belong to -
 *  and { reason } when it does not; a reason is copied into `open` verbatim, so each rejection names what was looked
 *  for and where. Nothing is guessed: several tables holding the index and no named arc for it is a rejection, not a
 *  pick. When the queried individual IS one of those arcs its own table wins, because that is the table the entity
 *  loads (for a variant individual the variant table and its own table are the same file).
 *  The `row < 1000 means species` half has the same exception the `>= 1000` half does: ALL.tsv's `variantarc:<arc>`
 *  cell says the row is record `row` of that variant arc's attackdata table (59 lines in em018/em037/em060/em063, all
 *  of them past the species table's record count - em018 row 63 of 55, em037 rows 33-39 of 32, em060 rows 24-34 of 24,
 *  em063 rows 57-70 of 52). That arc is asked first and the species table stays the fallback, so such a row resolves
 *  to { rec, src, variant: true, index: row, belowThousand: true, arc } instead of the historical
 *  `attackdata row N missing in <gu>.json`. `--legacy-species-only` restores the species-only branch for A/B runs. */
function guAttackRow(guHit, row) {
  // Anything that is not a positive table index keeps the historical message: GU's "no row" sentinel (mvn r2,#0 arms
  // 0xFFFFFFFF and it shows up as a row column), negative rows and non-numeric ones are not table indices at all.
  if (!Number.isInteger(row) || row < 0 || row >= 0xffffffff) return { reason: `attackdata row ${row} missing in ${path.basename(guHit.path)}` };
  const species = { path: guHit.path, atk: guHit.atk, hs: guHit.hs, label: guHit.label };
  if (row < 1000) {
    // ALL.tsv's `variantarc:<arc>` rows (loadGuHit's lowVariant map); empty under --legacy-species-only, which is how
    // the pre-2026-11-01 resolution is reproduced for a comparison run
    const named = guHit.lowVariant?.get(row) ?? [];
    const tried = [];
    for (const arc of named) {
      const v = guHit.variants.find((x) => x.arc === arc);
      if (!v) { tried.push(`${arc} (named in ${path.basename(ALL_HAND_TSV)}, no attackdata table of its own loaded)`); continue; }
      const rec = v.atk.rows?.[row];
      if (rec) return { rec, src: { path: v.path, atk: v.atk, hs: v.hs, label: v.label }, variant: true, index: row, belowThousand: true, arc };
      tried.push(`${arc} (${v.label} has ${v.atk.rows?.length ?? 0} record(s))`);
    }
    const rec = guHit.atk.rows?.[row];
    if (rec) return { rec, src: species, variant: false };
    if (named.length) {
      return { reason: `attackdata row ${row} is a variant-arc row below 1000 (${path.basename(ALL_HAND_TSV)} table=variantarc:${named.join("/")}) and neither that arc nor the species table holds index ${row} (tried ${tried.join("; ")}; ${guHit.label} has ${guHit.atk.rows?.length ?? 0} record(s))` };
    }
    return { reason: `attackdata row ${row} missing in ${path.basename(guHit.path)}` };
  }
  const index = row - 1000;
  if (!guHit.variants.length) {
    return { reason: `attackdata row ${row} is a variant-arc row (>= 1000) but ${guHit.em} has no variant arc attackdata table (tried ${guHit.variantTried.length ? guHit.variantTried.join("; ") : `no arc named in ${path.basename(ALL_HAND_TSV)} and no sibling arc dump`})` };
  }
  const holds = guHit.variants.filter((v) => v.atk.rows?.[index]);
  const named = holds.filter((v) => v.from !== "sibling dump");
  // the queried individual's own arc, when it is a candidate at all (never in the legacy selection, which excludes it)
  const own = guHit.legacyVariantKey ? [] : holds.filter((v) => v.arc === guHit.gu);
  if (!holds.length) {
    // "rows 1000..N" is the highest row the table can name: 1000 + records - 1 (a 5-record table ends at 1004)
    const tables = guHit.variants.map((v) => {
      const n = v.atk.rows?.length ?? 0;
      return `${v.label} has ${n} record(s)${n ? `, rows 1000..${1000 + n - 1}` : ""}`;
    }).join("; ");
    return { reason: `attackdata row ${row} is beyond every variant arc attackdata table of ${guHit.em} (index ${index}: ${tables})` };
  }
  if (own.length === 1) {
    const v = own[0];
    return { rec: v.atk.rows[index], src: { path: v.path, atk: v.atk, hs: v.hs, label: v.label }, variant: true, index };
  }
  if (holds.length > 1 && named.length !== 1) {
    return { reason: `attackdata row ${row} (variant index ${index}) resolves in ${holds.length} variant arc tables (${holds.map((v) => v.label).join(", ")}) and no single one is named for it` };
  }
  const v = named.length === 1 ? named[0] : holds[0];
  return { rec: v.atk.rows[index], src: { path: v.path, atk: v.atk, hs: v.hs, label: v.label }, variant: true, index };
}

/** kb/gu-mod-bones-all.tsv rows of one GU entity: joint id (`bone_id`) -> MOD bone index. */
function loadModBones(gu) {
  const { rows } = parseTsv(fs.readFileSync(MOD_BONES_TSV, "utf8"));
  const map = new Map();
  for (const r of rows) if (r.em === gu) map.set(+r.bone_id, +r.bone_index);
  if (!map.size) throw new Error(`gu-mod-bones-all.tsv has no rows for ${gu}`);
  return map;
}

/** bonemap: port-<em>/bonemap-<em>.json, then port-variants/bonemap-<gu>.json, then any MHRS-private/*\/bonemap-<gu>.json. */
function findBonemap(gu) {
  const base = `${WS}/MHRS-private`;
  const short = gu.slice(0, 5);
  for (const c of [`${base}/port-${short}/bonemap-${gu}.json`, `${base}/port-${short}/bonemap-${short}.json`, `${base}/port-variants/bonemap-${gu}.json`]) {
    if (fs.existsSync(c)) return c;
  }
  for (const d of fs.readdirSync(base)) {
    const p = `${base}/${d}/bonemap-${gu}.json`;
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`no bonemap-${gu}.json under ${base}`);
}

// ---------------------------------------------------------------------------
// host mesh bind rotations
// ---------------------------------------------------------------------------
/** name -> { rotT: number[9] } from the host mesh bone block; rotT maps a bind-world vector into the bone's local
 *  frame (transpose of the 3x3 rotation of the column-major 4x4 `world`). */
function loadMeshBones(meshPath) {
  const b = parseBones(fs.readFileSync(meshPath));
  const map = new Map();
  map.set("Root", { rotT: [1, 0, 0, 0, 1, 0, 0, 0, 1] });
  for (const bone of b.bones) {
    const w = bone.world;
    map.set(bone.name, { rotT: [w[0], w[1], w[2], w[4], w[5], w[6], w[8], w[9], w[10]] });
  }
  return { path: meshPath, map, boneCount: b.boneCount };
}

const applyRT = (rotT, v) => [
  rotT[0] * v[0] + rotT[1] * v[1] + rotT[2] * v[2],
  rotT[3] * v[0] + rotT[4] * v[1] + rotT[5] * v[2],
  rotT[6] * v[0] + rotT[7] * v[1] + rotT[8] * v[2],
];

// ---------------------------------------------------------------------------
// entity / slot plumbing
// ---------------------------------------------------------------------------
/** bank -> "natives/stm/.../<list>.motlist.528" from the entity's motbank (`<gu>_bank.motbank.3`). */
function bankTable(entityRoot) {
  const motDir = `${entityRoot}/mot`;
  const files = fs.readdirSync(motDir).filter((f) => /\.motbank\.3$/.test(f));
  if (!files.length) throw new Error(`no motbank in ${motDir}`);
  const buf = fs.readFileSync(`${motDir}/${files[0]}`);
  const table = Number(buf.readBigUInt64LE(0x10));
  const count = buf.readUInt32LE(0x28);
  const u16s = (o) => { let s = ""; for (let c; o + 1 < buf.length && (c = buf.readUInt16LE(o)) !== 0; o += 2) s += String.fromCharCode(c); return s; };
  const map = new Map();
  for (let i = 0; i < count; i += 1) {
    const o = table + 24 * i;
    let p = u16s(Number(buf.readBigUInt64LE(o)));
    if (!/\.motlist(\.528)?$/.test(p)) p += ".motlist";
    map.set(buf.readUInt32LE(o + 8), `natives/stm/${p}${/\.528$/.test(p) ? "" : ".528"}`);
  }
  return { file: files[0], map };
}

/** key "bank:slot" -> { bank, slot, gu:Set, guFrames, states:Set, sources[] } from the plan's REPLACE/NEW rows plus
 *  the newstate stage's appended slots (authoritative for what the lists really hold). `guFrames` is the GU motion's
 *  frame count: the retargeter keeps the host slot's payload length and maps GU frame g -> host frame
 *  g * hostFrames/(guFrames-1) (retarget-x.mjs:37-38), so the hit windows need the same factor. */
function collectSlots(planRows, gu, nsSlots) {
  const map = new Map();
  const rejected = [];
  const unresolved = []; // NEW rows in an appended bank whose real slot could not be named
  const add = (bank, slot, guKey, frames, state, source, slotSource = "newstate") => {
    const key = `${bank}:${slot}`;
    if (!map.has(key)) map.set(key, { key, bank, slot, gu: new Set(), guFrames: Number.isFinite(frames) ? frames : null, states: new Set(), sources: [], slotSource });
    const s = map.get(key);
    if (!s.slotSource || s.slotSource === "newstate") s.slotSource = slotSource;
    if (guKey) s.gu.add(guKey);
    if (Number.isFinite(frames)) {
      if (s.guFrames !== null && s.guFrames !== frames) s.framesConflict = [s.guFrames, frames];
      else s.guFrames = frames;
    }
    if (state) s.states.add(state);
    s.sources.push(source);
  };
  // A NEW row's `new_slot` is a RELATIVE index inside the appended bank, not a motlist slot id: on 2026-11-08 the
  // Teostra plan said 100:1..7 while newstate appended 100:134..140 (the donor bank already held 1..133) and its FSM
  // plays 134..140, so hits wrote hit data into a donor slot nobody plays (34 words on 100:1). Resolve through the
  // newstate slot table, joined on the CLIP NAME (the plan's `new_clip`, which newstate echoes as `clip`), never on
  // ordinal position - a missing or reordered row would then silently mis-pair.
  //
  // Review 2026-11-08 (HitsSlotResolveReview M1-M4) found four ways this could still pick a wrong slot, all fixed here:
  //  - M1 the resolved id's BANK was dropped and the plan's bank kept, so a plan whose new_bank disagrees with newstate
  //       edited a donor slot of the plan's bank and the gate still passed (em005: donor 7:110 written, 5 tracks);
  //  - M2 `byClip` was global and last-wins, so the same clip in two banks cross-matched (em057 phantom key 101:112);
  //  - M3 `byGu` was first-wins, so two slots carrying one GU motion silently picked one;
  //  - M4 a clip hit was never cross-checked against the row's GU motion.
  // The resolved *pair* now wins, an ambiguous or disagreeing resolution fails the gate instead of guessing, and the
  // provenance is per slot (not just an aggregate) so the answers are auditable in stage.json.
  const keyOf = (s) => String(s?.slot ?? "");
  const byClip = new Map();   // `${bank}|${clip}` -> Set of slot ids
  const byGu = new Map();     // `${bank}|${gu}`    -> Set of slot ids
  const addIdx = (m, k, v) => { if (!m.has(k)) m.set(k, new Set()); m.get(k).add(v); };
  const nsBySlot = new Map(); // "bank:slot" -> nsSlot record, for the GU cross-check
  for (const s of nsSlots) {
    if (!/^\d+:\d+$/.test(keyOf(s))) continue;
    nsBySlot.set(keyOf(s), s);
    const b = keyOf(s).split(":")[0];
    if (s.clip) addIdx(byClip, `${b}|${String(s.clip)}`, keyOf(s));
    if (s.gu) addIdx(byGu, `${b}|${String(s.gu)}`, keyOf(s));
  }
  const nsBanks = new Set(nsSlots.map((s) => keyOf(s).split(":")[0]));
  const pick = (set) => (set && set.size === 1 ? [...set][0] : null); // ambiguous set -> null, never a guess
  for (const r of planRows) {
    const c = r.cols;
    if (c.action !== "REPLACE" && c.action !== "NEW") continue;
    let bank = +(c.action === "NEW" ? c.new_bank : c.host_bank);
    let slot = +(c.action === "NEW" ? c.new_slot : c.host_slot);
    if (!Number.isInteger(bank) || !Number.isInteger(slot)) { rejected.push({ line: r.line, why: "no bank/slot" }); continue; }
    // An IN-PLACE repoint (newstate's grammar: "root/<state> (repoint B:S -> B:S2)" with no gu_motion) only rewrites a
    // motion REFERENCE; it appends no slot and therefore has no hit window of its own to compute. newstate.mjs gives
    // such a row no motion job at all, so rejecting it here (which is what happened: "unparsed gu_motion ''" on the
    // em001 row that points Phase01 back at 9:2) made a plan newstate accepts unbuildable downstream. Skip it, say so,
    // and keep rejecting every NEW row that names a clip or a GU motion yet has no parseable GU pointer.
    if (c.action === "NEW" && /\(repoint\s+\d+:\d+\s*->\s*\d+:\d+\)/.test(String(c.new_state ?? ""))
        && !String(c.gu_motion ?? "").trim() && !String(c.new_clip ?? "").trim()) {
      console.log(`hits ${gu}: plan:${r.line} is an in-place repoint (${bank}:${slot}, no clip append, no GU motion); no hit work`);
      continue;
    }
    const p = guPointer(c, gu);
    if (!p.ok) { rejected.push({ line: r.line, why: p.why }); continue; }
    const guKey = `${p.lmt}#${p.index}`;
    let slotSource = c.action === "NEW" ? "plan (relative)" : "plan";
    if (c.action === "NEW" && nsBanks.has(String(bank))) {
      const byClipHit = c.new_clip ? pick(byClip.get(`${bank}|${String(c.new_clip)}`)) : null;
      const byClipAll = c.new_clip ? byClip.get(`${bank}|${String(c.new_clip)}`) : null;
      const byGuHit = pick(byGu.get(`${bank}|${guKey}`));
      const byGuAll = byGu.get(`${bank}|${guKey}`);
      const route = byClipHit ? "clip name" : byGuHit ? "GU motion" : null;
      const resolved = byClipHit ?? byGuHit ?? null;
      // two routes that disagree is a plan/newstate mismatch, not something to pick a winner for
      if (byClipHit && byGuHit && byClipHit !== byGuHit) {
        unresolved.push({ line: r.line, bank, slot, clip: c.new_clip ?? "", gu: guKey, why: `clip resolves to ${byClipHit} but GU motion to ${byGuHit}` });
        slotSource = "plan (conflicting routes)";
      } else if (byClipAll && byClipAll.size > 1) {
        unresolved.push({ line: r.line, bank, slot, clip: c.new_clip ?? "", gu: guKey, why: `clip name is ambiguous: ${[...byClipAll].join(" / ")}` });
        slotSource = "plan (ambiguous clip)";
      } else if (byGuAll && byGuAll.size > 1) {
        unresolved.push({ line: r.line, bank, slot, clip: c.new_clip ?? "", gu: guKey, why: `GU motion is carried by several slots: ${[...byGuAll].join(" / ")}` });
        slotSource = "plan (ambiguous GU motion)";
      } else if (!resolved) {
        // Say WHERE the clip actually lives: a plan whose new_bank is stale otherwise reads as "this clip vanished".
        const elsewhere = c.new_clip ? [...byClip.entries()].filter(([k, v]) => k.endsWith(`|${c.new_clip}`) && v.size === 1).map(([k]) => k.split("|")[0]) : [];
        unresolved.push({ line: r.line, bank, slot, clip: c.new_clip ?? "", gu: guKey, why: elsewhere.length ? `plan says bank ${bank}, newstate names this clip in bank ${elsewhere.join(",")}` : "no newstate slot names this clip or GU motion" });
        slotSource = "plan (unresolved)";
      } else {
        const [rb, rs] = resolved.split(":").map(Number);
        // The bank comes from newstate, never from the plan: they disagree exactly when the plan's new_bank is stale.
        if (rb !== bank) {
          unresolved.push({ line: r.line, bank, slot, clip: c.new_clip ?? "", gu: guKey, why: `plan says bank ${bank}, newstate says ${rb}` });
          slotSource = "plan (bank disagrees)";
        } else {
          const nsGu = nsBySlot.get(resolved)?.gu;
          if (nsGu && String(nsGu) !== guKey) {
            unresolved.push({ line: r.line, bank, slot, clip: c.new_clip ?? "", gu: guKey, why: `slot ${resolved} carries ${nsGu}, the row says ${guKey}` });
            slotSource = "plan (GU disagrees)";
          } else {
            bank = rb; slot = rs;
            slotSource = `newstate (${route})`;
          }
        }
      }
    }
    add(bank, slot, guKey, p.frames, (c.action === "NEW" ? (c.new_state || c.host_state) : c.host_state) ?? "", `${c.action}@plan:${r.line}`, slotSource);
  }
  for (const s of nsSlots) {
    const [b, sl] = String(s.slot).split(":").map(Number);
    if (!Number.isInteger(b) || !Number.isInteger(sl)) continue;
    add(b, sl, s.gu ?? null, s.guFrames, "", "newstate");
  }
  return { map, rejected, unresolved };
}

// ---------------------------------------------------------------------------
// shapes
// ---------------------------------------------------------------------------
/** GU hitsize type 4/6: the two axial scalars in GU centimetres, in the order the GU builder consumes them
 *  (endpoint 1 = A, endpoint 2 = B). MHGU 1.4.0: the item copy function 0x16dddc loads them from the 48 B entry's
 *  +0x20 and +0x24 (0x16de2c / 0x16de34) into the builder's +0x20 / +0x24, and the type-6 path multiplies exactly
 *  those two words by the anchor matrix's Y column (0x16f120 / 0x16f124 -> 0x16f1dc.. and 0x16f2a4..). The dump's
 *  `p1` is that same entry vec3 (+0x20..+0x2c, proven item by item against the raw hitsize files by
 *  G:/tmp/review/shape6/axis-check.mjs), so the pair is p1[0] / p1[1]. `legacy` reads one float later
 *  (p1[1] / p1[2] = entry +0x24/+0x28, the pairing of the 2026-11-01 review table) and exists only for A/B runs. */
function axialPair(it, legacy) {
  const p1 = it.p1 ?? [];
  return legacy ? [p1[1] ?? 0, p1[2] ?? 0] : [p1[0] ?? 0, p1[1] ?? 0];
}

/** GU hitsize group -> rcolgrow shape specs.
 *  ctx: { mod, guToRise, bones:Map(name->{rotT}), scale, gu, notes[], legacyShapeOffset } */
function guShapeSpecs(group, ctx, tailCut) {
  const out = [];
  const bone = (id) => {
    if (id === 255) return { name: "Root", rotT: ctx.bones.get("Root").rotT };
    const idx = ctx.mod.get(id);
    if (idx === undefined) return { name: null, why: `GU joint ${id} is not in the MOD bone table of ${ctx.gu}` };
    const name = ctx.guToRise[idx];
    if (!name) return { name: null, why: `GU joint ${id} (MOD index ${idx}) has no guToRise mapping` };
    const b = ctx.bones.get(name);
    if (!b) return { name: null, why: `Rise bone ${name} is not in the host mesh` };
    return { name, rotT: b.rotT };
  };
  const S = ctx.scale;
  for (const it of group.items ?? []) {
    const where = `hts item joint ${it.joint} type ${it.type}`;
    if (it.cond !== 0 && tailCut) { ctx.notes.push(`${where}: conditional (tail-cut) shape omitted`); continue; }
    if (it.type === 3 || it.type === 5) { ctx.notes.push(`${where}: GU type ${it.type} builds no shape (gu-hit-shape-types-4-6.md:1)`); continue; }
    const a = bone(it.joint);
    if (!a.name) { ctx.notes.push(`${where}: ${a.why}`); continue; }
    const p0g = (it.p0 ?? [0, 0, 0]).map((v) => v * S);
    const p1g = (it.p1 ?? [0, 0, 0]).map((v) => v * S);
    if (it.type === 0) {
      out.push({ type: 1, jointA: a.name, jointB: a.name, p0: applyRT(a.rotT, p0g), radius: it.r * S, where });
    } else if (it.type === 1) {
      out.push({ type: 3, jointA: a.name, jointB: a.name, p0: applyRT(a.rotT, p0g), p1: applyRT(a.rotT, p1g), radius: it.r * S, where });
    } else if (it.type === 2) {
      const b = bone(it.j2 || it.joint);
      if (!b.name) { ctx.notes.push(`${where}: second joint: ${b.why}`); continue; }
      out.push({ type: 3, jointA: a.name, jointB: b.name, p0: applyRT(a.rotT, p0g), p1: applyRT(b.rotT, p1g), radius: it.r * S, where });
    } else if (it.type === 4 || it.type === 6) {
      // GU cylinder: anchor = S*p0 in the anchor frame; endpoint 1 = anchor + S*A*Y, endpoint 2 = anchor + S*B*Y,
      // Y = the anchor frame's Y basis. Both offsets are rotated into the anchor bone's local frame like every
      // other point, so the axis stays the frame's own Y (a bone's local Y, Root's = world up).
      const [aCm, bCm] = axialPair(it, ctx.legacyShapeOffset);
      const anchor = applyRT(a.rotT, p0g);
      const lo = applyRT(a.rotT, [0, S * aCm, 0]);
      const hi = applyRT(a.rotT, [0, S * bCm, 0]);
      const spec = {
        type: 3, jointA: a.name, jointB: a.name,
        p0: [anchor[0] + lo[0], anchor[1] + lo[1], anchor[2] + lo[2]],
        p1: [anchor[0] + hi[0], anchor[1] + hi[1], anchor[2] + hi[2]],
        radius: it.r * S, where, cylinder: true,
      };
      if (it.type === 6) {
        // the fair mapping: a Rise two-point shape with flat caps. `_CustomShapeType` 1 is the corpus' cylinder;
        // the radius stays in body[8], and `_RingRadius` (only read by the ring shape) is zeroed so a ring-shaped
        // clone source cannot leak its ring radius into this shape.
        // UNCONFIRMED: `_RingRadius` of the corpus' cylinders is not harvested by rise-atk-shapes-all.tsv; 0 is
        // what a non-ring shape is expected to carry (all of them are custom 1, none of them is a ring).
        spec.customShapeType = CUSTOM_SHAPE_CYLINDER;
        spec.userData = { _CustomShapeType: CUSTOM_SHAPE_CYLINDER, _RingRadius: 0 };
        ctx.notes.push(`${where}: GU type 6 cylinder -> Rise shapeType 3 + _CustomShapeType ${CUSTOM_SHAPE_CYLINDER}, A ${aCm} B ${bCm} cm`);
      } else {
        // type 4 (world-vertical cylinder) stays a capsule: its rcol output is this stage's regression baseline and
        // has to stay byte-identical (a bone-anchored world-Y segment is not the bone's local Y, so the flat-cap
        // variant needs its own A/B run -- HitsStage.md)
        ctx.notes.push(`${where}: GU type 4 (world-vertical) cylinder -> Rise capsule (custom 0), A ${aCm} B ${bCm} cm`);
      }
      out.push(spec);
    } else {
      ctx.notes.push(`${where}: unknown GU shape type ${it.type}, dropped`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// record fields (mapping.tsv)
// ---------------------------------------------------------------------------
/** GU ailment bits -> Rise `_BaseDebuffType` (8 = poison, 9 = the second stage; ail0 bit1 / bit16, ail1 bit3). */
function ailmentType(a) {
  return (a.ail0 & 0x2) ? 8 : (a.ail0 & 0x10000) ? 9 : (a.ail1 & 0x8) ? 9 : 0;
}

function recordFields(atkRow, cloneFields, notes) {
  const fields = { _BaseDamage: atkRow.dmg };
  const dt = REACT.get(atkRow.react);
  if (dt !== undefined) fields._DamageType = dt;
  else notes.push(`GU reaction ${atkRow.react} ${REACT_NO_CANDIDATE.has(atkRow.react) ? "has no Rise DamageType (gu-rise-react-map.tsv)" : "is not in gu-rise-react-map.tsv"}; _DamageType kept from the clone source (${cloneFields._DamageType})`);
  const type = ailmentType(atkRow);
  fields._BaseDebuffType = type;
  fields._BaseDebuffValue = type ? atkRow.ailv : 0;
  if (!type) fields._BaseDebuffSec = 0;
  if (atkRow.ail0 & 0x40000000) notes.push(`GU ailment bit30 set (ailv ${atkRow.ailv}): no verified Rise field; _BasePiyoValue kept from the clone source (${cloneFields._BasePiyoValue})`);
  const els = ELEMENTS.filter(([bit]) => atkRow.attr & bit).map(([, e]) => e);
  const el = els.length ? els[0] : 0;
  fields._BaseAttackElement = el;
  if (!el) fields._BaseAttackElementValue = 0;
  if (els.length > 1) notes.push(`GU attr 0x${atkRow.attr.toString(16)} sets ${els.length} element bits ${json(els)}; using ${el}`);
  return fields;
}

// ---------------------------------------------------------------------------
// row selection when a slot has fewer hit tracks than its motion arms rows
// ---------------------------------------------------------------------------
/** An inert row: no damage and no ailment the port can express. Such a row is a "twin" that carries nothing
 *  (em005 2#3 row 58: dmg 0, react 1) and must not take a track from a row that hurts (rows 59 dmg 30, 14
 *  dmg 20 + poison). Unknown rows are not inert (they are listed, never silently preferred). */
function inertRow(r, guHit) {
  const a = guAttackRow(guHit, r.row).rec;
  if (!a) return false;
  return !(a.dmg > 0) && !ailmentType(a);
}

/** The rows to wire when `tracks.length < rows.length`: the non-inert ones first, then the rest, each group in the
 *  normal (A, B, row) order; the result is returned in that order so track order still follows hit order. */
function pickRows(rows, n, guHit) {
  const rank = (r) => (inertRow(r, guHit) ? 1 : 0);
  const byAB = (a, b) => a.A - b.A || a.B - b.B || a.row - b.row;
  return rows.slice().sort((a, b) => rank(a) - rank(b) || byAB(a, b)).slice(0, n).sort(byAB);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      flags[k] = i + 1 < argv.length && !argv[i + 1].startsWith("--") ? argv[(i += 1)] : true;
    } else pos.push(a);
  }
  return { pos, flags };
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  const [portPath, planPath, stageDir, outDir] = pos;
  if (!portPath || !planPath || !stageDir || !outDir) {
    console.error("usage: node hits.mjs <port.json> <plan.tsv> <stage-dir> <out-dir> [--atk x] [--gu-hit x] [--rcol x] [--mesh x] [--dry] [--verbose] [--legacy-shape-offset] [--legacy-variant-key] [--legacy-species-only] [--allow-missing-hand]");
    process.exitCode = 2;
    return;
  }
  const dry = !!flags.dry;
  // A/B switch for the GU type 4/6 axial pair (see rule 2 of the header): the verified reading is dump p1[0]/p1[1]
  // (entry +0x20/+0x24), `--legacy-shape-offset` selects p1[1]/p1[2] (entry +0x24/+0x28).
  const legacyShapeOffset = !!flags["legacy-shape-offset"];
  // Proceed past a newstate stage that only failed soft gates (see the guard below). Off by default.
  const allowSoft = !!flags["allow-soft"];
  DUMP = readJson(DUMP_PATH);
  const log = (...a) => console.log(...a);
  const port = readJson(portPath);
  const gu = port.gu;
  const portDir = path.dirname(portPath);
  const em = gu.slice(0, 5);
  const sub = gu.slice(6);
  const entityRoot = `${stageDir}/rt/natives/stm/enemy/${em}/${sub}`;
  const gates = {};
  const warnings = [];
  if (legacyShapeOffset) warnings.push("--legacy-shape-offset: the GU type 4/6 axial pair is read one float later (dump p1[1]/p1[2] = entry +0x24/+0x28) instead of the verified p1[0]/p1[1] (+0x20/+0x24) -- comparison run, not the conversion");
  // ok === null means NOT EVALUATED (dry run, or nothing to check). It is neither a pass nor a fail, and
  // finish() must not report PASS for it: on 2026-11-01 a --dry run printed PASS while 14 gates were
  // literally set to true and never computed.
  const gate = (name, ok, detail = "") => { gates[name] = { ok: ok === null ? null : !!ok, detail: String(detail ?? "") }; };
  const hits = [];
  const outputs = [];
  const written = { lists: [], rcol: null };
  const stage = { stage: "hits", gu, at: new Date().toISOString(), ok: false, gates, outputs, hits, warnings, summary: null };
  const finish = () => {
    const na = Object.entries(gates).filter(([, g]) => g.ok === null);
    stage.ok = Object.keys(gates).length > 0 && Object.values(gates).every((g) => g.ok === true);
    if (!dry) fs.writeFileSync(`${outDir}/stage.json`, JSON.stringify(stage, null, 1));
    const bad = Object.entries(gates).filter(([, g]) => !g.ok);
    log(`hits ${gu}: ${stage.ok ? "PASS" : bad.length ? "FAIL" : "UNCHECKED"} (${Object.keys(gates).length} gates, ${bad.length} failing, ${na.length} not evaluated)`);
    for (const [k, g] of bad) log(`  FAIL ${k}: ${g.detail}`);
    for (const [k, g] of na) log(`  UNCHECKED ${k}: ${g.detail}`);
    process.exitCode = stage.ok ? 0 : bad.length ? 1 : 2;
  };

  try {
    // ---------------- inputs ----------------
    const nsPath = `${portDir}/newstate/stage.json`;
    if (!fs.existsSync(nsPath)) throw new Error(`no newstate stage.json at ${nsPath} (run the newstate stage first)`);
    const ns = readJson(nsPath);
    // clip-track-add stamps every insert beside the stage it edited (.tracks-applied.json, with that stage's
    // `at`). A newstate run rebuilds its outputs from the plan, so a stamp whose `at` no longer matches means
    // the inserted hit tracks are GONE -- and nothing else notices: the driver compares stage timestamps, and a
    // manual edit never moves them. Warn rather than fail: most species legitimately have no insert at all.
    const stampPath = `${portDir}/newstate/.tracks-applied.json`;
    if (fs.existsSync(stampPath)) {
      try {
        const st = readJson(stampPath);
        const applied = st.applied ?? [];
        if (applied.length && st.stageAt !== (ns.at ?? null)) {
          console.log(`WARN hits: newstate was rebuilt after ${applied.length} clip-track-add insert(s) (${applied.map((x) => `${x.slot}`).join(",")}); those tracks are no longer in the stage output, so the rows they covered are open again -- re-apply the inserts and re-run hits`);
        } else if (applied.length) {
          console.log(`hits: ${applied.length} inserted track(s) from clip-track-add are part of this newstate build (slots ${applied.map((x) => `${x.slot}`).join(",")})`);
        }
      } catch { /* an unreadable stamp must not block the stage */ }
    }
    // A newstate run that only met soft gates still wrote every output, but this gate refused to continue, which
    // blocked the whole downstream chain for 8 species after the GU-attack-row fix made previously unevaluated
    // per-slot gates evaluate (and fail) for the first time. `--allow-soft` proceeds while printing the soft list;
    // the strict default is unchanged, so nothing becomes permissive by accident.
    const stageEvidence = newstateStageEvidence(ns);
    if (stageEvidence.errors.length) throw new Error(`the newstate stage for ${gu} has invalid or missing evidence: ${stageEvidence.errors.join("; ")}`);
    const { hard, soft } = stageEvidence;
    if (hard.length) throw new Error(`the newstate stage for ${gu} has ${hard.length} HARD gate(s) failing, --allow-soft cannot excuse them: ${hard.slice(0, 6).join(" | ")}`);
    if (!ns.ok) {
      if (!allowSoft) throw new Error(`the newstate stage for ${gu} did not pass (${soft.length} soft gate(s)); pass --allow-soft to proceed past soft-only failures`);
      console.log(`hits: proceeding past ${soft.length} soft newstate gate(s) (--allow-soft): ${soft.slice(0, 4).join(" | ")}${soft.length > 4 ? ` ... +${soft.length - 4}` : ""}`);
    }
    const nsOut = new Map((ns.outputs ?? []).map((o) => [o.dst, o.src]));
    // --atk accepts a file or a directory holding atk.tsv; HITS_ATK_DIR does the same from the environment, so a
    // regenerated table can be used without writing into the (read only) port dir.
    // The default search is atk-resolve.mjs, the same function newstate.mjs calls, so the two stages cannot drift
    // apart: both list <port>/atk-all, <port>/atk, <planDir> and their own out, newest first, and both warn when
    // the newest candidate is narrower than another one.
    const atkSel = resolveAtk({ portDir, planDir: path.dirname(planPath), outDir, explicit: flags.atk ?? process.env.HITS_ATK_DIR ?? null, stage: "hits", log: (m) => console.log(m) });
    const atkPath = atkSel.path;
    if (!atkPath) throw new Error(`no atk.tsv (looked in --atk, HITS_ATK_DIR, ${portDir}/atk-all, ${portDir}/atk, ${path.dirname(planPath)}, ${outDir}); run "node MHRS/tools/port/atk-rows.mjs ${gu} --all --out <dir>"`);
    if (!fs.existsSync(atkPath)) throw new Error(`atk.tsv not found: ${atkPath}`);
    const atk = loadAtk(atkPath);
    const guHitPath = flags.guHit ?? `${GU_HIT_DIR}/${gu}.json`;
    // --legacy-variant-key reproduces the pre-2026-11-01 variant-table selection, for regression comparison only
    const legacyVariantKey = !!flags["legacy-variant-key"];
    // --legacy-species-only reproduces the pre-2026-11-01 lookup for rows BELOW 1000 (species table only, no
    // ALL.tsv `variantarc:` arcs), for regression comparison only
    const legacySpeciesOnly = !!flags["legacy-species-only"];
    const guHit = loadGuHit(gu, guHitPath, { legacyVariantKey, legacySpeciesOnly });
    if (legacyVariantKey) log(`  legacy variant-key selection: rows >= 1000 ignore ${gu}'s own attackdata table`);
    if (legacySpeciesOnly) log(`  legacy species-only lookup: rows < 1000 ignore the variantarc: arcs of ${path.basename(ALL_HAND_TSV)}`);
    const mod = loadModBones(gu);
    const bonemapPath = findBonemap(gu);
    const bonemap = readJson(bonemapPath);
    const guToRise = bonemap.guToRise;
    const scale = bonemap.scale;
    if (!(scale > 0)) throw new Error(`${bonemapPath}: no numeric scale`);
    const caseDir = `${portDir}/motions/cases`;
    const caseFiles = fs.existsSync(caseDir) ? fs.readdirSync(caseDir).filter((f) => /^case-.*\.json$/.test(f)) : [];
    const caseMesh = caseFiles.map((f) => readJson(`${caseDir}/${f}`).host?.mesh).filter(Boolean);
    const meshPath = flags.mesh ?? caseMesh[0];
    if (!meshPath) throw new Error(`no host mesh: no host.mesh in ${caseDir}/case-*.json and no --mesh`);
    if (new Set(caseMesh).size > 1) warnings.push(`motions cases name ${new Set(caseMesh).size} different host meshes; using ${meshPath}`);
    const bones = loadMeshBones(meshPath);
    const { file: motbankFile, map: bankMap } = bankTable(entityRoot);
    const rcolPath = flags.rcol ?? `${entityRoot}/collision/${gu}_atk_colliders.rcol.20`;
    if (!fs.existsSync(rcolPath)) throw new Error(`no attack collider at ${rcolPath}`);
    const { rows: planRows } = readPlan(planPath);
    const { map: slots, rejected, unresolved } = collectSlots(planRows, gu, ns.motion?.slots ?? []);
    const names = ce.loadNames();
    {
      // Slot provenance: a NEW row's slot must have been named by newstate (its clip name or its GU motion), never
      // taken from the plan's relative index, or the edits land in a donor slot no state plays.
      const fromNewstate = [...slots.values()].filter((s) => String(s.slotSource).startsWith("newstate")).length;
      // Only NEW rows in an appended bank need resolving - a REPLACE row names a HOST bank slot, which is absolute and
      // legitimately comes from the plan. Counting both together made the detail read as if 10 slots were unresolved.
      const planOnly = [...slots.values()].filter((s) => !String(s.slotSource).startsWith("newstate") && s.sources.some((x) => /^NEW@/.test(x)));
      gate("slot.provenance", unresolved.length === 0 && planOnly.length === 0,
        unresolved.length
          ? `${unresolved.length} NEW row(s) could not be mapped to a newstate slot: ${unresolved.slice(0, 4).map((u) => `plan:${u.line} ${u.bank}:${u.slot} clip=${u.clip || "(none)"} gu=${u.gu} - ${u.why}`).join(" | ")}`
          : planOnly.length
            ? `${planOnly.length} NEW row(s) kept the plan's relative number: ${planOnly.slice(0, 4).map((s) => `${s.key} ${s.slotSource}`).join(", ")}`
            : `${fromNewstate} slot(s) named by newstate (the appended bank), every NEW row resolved, ${[...slots.values()].length - fromNewstate} host slot(s) from the plan`);
    }

    // slot.reachable: an appended slot is worth editing only if the game can arrive at it. There are TWO arrival
    // paths and a first version of this check knew only one, which produced false orphans:
    //   (a) the FSM: some node's PlayMotion(bank:slot);
    //   (b) the act table: the slot's state carries an action number (newstate's stage.act, e.g. Move/GuTurn47 ->
    //       20003), which is how the AI and our force-action harness enter a state. Tigrex's 100:231/232 were called
    //       "played by no state" while their states hold action numbers 20003/20002.
    // newstate's own motion.noDispatcher list (state cloned but not wired into a transition yet) is a KNOWN category:
    // listed, never a failure. Anything else that is unreachable on both paths is reported and fails unless
    // --allow-orphan-slots is passed.
    // Caveat kept honest: the per-state view of fsm-states.mjs prints a state's own phases, so a state that plays a slot
    // in a LATER phase looks empty when truncated; the gate therefore uses the helper's whole-output PlayMotion scan,
    // not one line.
    {
      const fsmDir = `${portDir}/newstate/natives/stm/enemy/${em}/common/motion_fsm`;
      const fsmFile = fs.existsSync(fsmDir) ? fs.readdirSync(fsmDir).find((f) => /\.motfsm2\./.test(f)) : null;
      if (!fsmFile) {
        gate("slot.reachable", true, "no built FSM in the newstate output; reachability not checked (nothing inferred)");
      } else {
        const r = spawnSync(process.execPath, [`${HERE}/helpers/fsm-states.mjs`, `${fsmDir}/${fsmFile}`, "."], { encoding: "utf8", windowsHide: true, maxBuffer: 64 << 20 });
        if (r.status !== 0) {
          gate("slot.reachable", true, `FSM helper failed (${(r.stderr || "").split("\n")[0].slice(0, 100)}); reachability not checked`);
        } else {
          const played = new Set([...String(r.stdout).matchAll(/PlayMotion\((\d+):(\d+)\)/g)].map((m) => `${m[1]}:${m[2]}`));
          // act-table path: state name -> action number, then state -> clip -> slot
          const actStates = new Set(Object.values(ns.act ?? {}).flat().map((x) => String(x.state ?? "").replace(/^root\//, "")));
          const clipOfActState = new Map();
          for (const row of planRows) {
            const c = row.cols;
            const st = String(c.new_state ?? "").replace(/\s*\(repoint[^)]*\)\s*$/, "").replace(/^root\//, "");
            if (st && c.new_clip && actStates.has(st)) clipOfActState.set(String(c.new_clip), st);
          }
          const slotClip = new Map((ns.motion?.slots ?? []).map((x) => [String(x.slot), String(x.clip ?? "")]));
          const known = new Set((ns.motion?.noDispatcher ?? []).map((x) => String(x.slot)));
          const orphans = [], knownGap = [];
          for (const v of slots.values()) {
            if (!String(v.slotSource).startsWith("newstate")) continue;
            const key = `${v.bank}:${v.slot}`;
            if (played.has(key)) continue;
            const clip = slotClip.get(key) ?? "";
            if (clip && clipOfActState.has(clip)) continue;      // reachable through the act table
            (known.has(key) ? knownGap : orphans).push(key);
          }
          const detail = `${played.size} PlayMotion target(s) + ${actStates.size} act-table state(s) in ${fsmFile}`;
          if (orphans.length) warnings.push(`${orphans.length} appended slot(s) unreachable on BOTH paths (no PlayMotion, no action number): ${orphans.slice(0, 8).join(", ")}`);
          // Hard gate again since 2026-11-08 05:1x: the 30/17 orphans this check reported were false positives caused by the
      // SAME blind read S-G fixed in motion-pairs.mjs (a _PlayType 1..20 state plays through a CHAIN, and reading only the
      // inline BankID/MotionID misses every chained pair). After the helper began following chains the PlayMotion target
      // count rose (e.g. 132 -> 545 for em071) and every appended slot of all six species became reachable.
      gate("slot.reachable", orphans.length === 0 || flags["allow-orphan-slots"],
            orphans.length
              ? `${detail}; ${orphans.length} slot(s) unreachable on both paths: ${orphans.slice(0, 6).join(", ")}${orphans.length > 6 ? ` ... +${orphans.length - 6}` : ""}${knownGap.length ? `; ${knownGap.length} more listed in newstate's own noDispatcher: ${knownGap.slice(0, 4).join(", ")}` : ""} - pass --allow-orphan-slots to build anyway`
              : `${detail}; every appended slot is reachable${knownGap.length ? ` (${knownGap.length} via noDispatcher, known category: ${knownGap.slice(0, 4).join(", ")})` : ""}`);
        }
      }
    }
    log(`hits ${gu}: ${slots.size} plan slot(s) (${rejected.length} unusable plan row(s)), ${atk.byMotion.size} GU motion(s) with rows of ${atk.surveyed.size} surveyed; scale ${scale}, mesh ${path.basename(meshPath)}, rcol ${path.basename(rcolPath)}, motbank ${motbankFile}`);
    // A monster whose atk.tsv arms no row at all carries no GU hit information anywhere (em012_00: 27 surveyed
    // motions, 0 rows, while S-A's own census lists 109 arm sites for it whose motion is unresolved, so the per-motion
    // "no arm" verdicts are a global attribution gap, not evidence that every GU move is hitbox-free). Such a monster
    // is left entirely untouched: no retime, no disarm, zero outputs (summary.outputsEmpty).
    const noAttribution = atk.byMotion.size === 0;
    if (noAttribution) warnings.push(`atk.tsv has ${atk.surveyed.size} surveyed motion(s) and 0 armed row(s): GU hit data unknown for the whole monster, every clip is left as it is (summary.outputsEmpty)`);
    gate("attribution.rows", noAttribution ? null : true, noAttribution
      ? `atk.tsv has ${atk.surveyed.size} surveyed motion(s) and 0 armed row(s): no GU hit data, nothing retimed or disarmed, outputs empty`
      : `${atk.byMotion.size} GU motion(s) with rows of ${atk.surveyed.size} surveyed`);
    gate("inputs", slots.size > 0 && bones.map.size > 0,
      `slots ${slots.size}, GU motions with rows ${atk.byMotion.size}/${atk.surveyed.size}, mesh bones ${bones.map.size}, scale ${scale}, atk ${path.basename(atkPath)}, gu-hit ${path.basename(guHitPath)}, bonemap ${path.basename(bonemapPath)}`);
    gate("plan.rows", rejected.length === 0, rejected.length ? `${rejected.length} row(s) unusable: ${json(rejected.slice(0, 4))}` : `${planRows.length} plan rows parsed into ${slots.size} slot(s)`);

    // ---------------- rcol model ----------------
    const rcolIn = fs.readFileSync(rcolPath);
    const model = readRcol(rcolIn);
    const inIds = new Set(model.t1.map((r) => r.id)); // before addAttack grows the table
    const t1IndexById = new Map(model.t1.map((r, i) => [r.id, i]));
    const inRsz = parseRsz(model.rszBytes, DUMP);
    const inInstCount = inRsz.instances.length;
    const addedRequests = [];
    const sigToRequest = new Map();
    const work = `${outDir}/_work`;
    if (!dry) { fs.rmSync(work, { recursive: true, force: true }); fs.mkdirSync(work, { recursive: true }); }
    const put = (rel, buf) => {
      const dst = `${outDir}/${rel}`;
      if (!dry) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.writeFileSync(dst, buf); }
      outputs.push({ src: dst, dst: rel });
      return dst;
    };

    // ---------------- per bank ----------------
    const banks = [...new Set([...slots.values()].map((s) => s.bank))].sort((a, b) => a - b);
    const editedByBank = new Map();
    for (const bank of banks) {
      const rel = bankMap.get(bank);
      const bankSlots = [...slots.values()].filter((s) => s.bank === bank).sort((a, b) => a.slot - b.slot);
      // A bank that the entity motbank does not list is not automatically unreachable: the newstate stage appends
      // its own list under the conventional name <em>_<sub>_<bank3>.motlist.528, which is where the new states play
      // from. Without this fallback every appended attack kept the donor clip's windows and, worse, its VANILLA
      // request-set ids, so a new-state attack dealt the donor's damage instead of the GU row's.
      let table = rel;
      if (!table) {
        // Prefer the newstate OUTPUT tree: the appended list exists there (nsOut maps in-game path -> staged file),
        // not in rt/. Matching on the bank number keeps this independent of the em/sub spelling.
        const re = new RegExp(`_${String(bank).padStart(3, "0")}\\.motlist\\.528$`);
        const hit = [...nsOut.keys()].find((k) => re.test(k));
        if (hit) {
          table = hit;
          warnings.push(`bank ${bank}: not in the motbank, using the appended list ${hit.split("/").pop()} from the newstate output`);
        }
      }
      if (!table) { warnings.push(`bank ${bank}: no motbank entry and no appended ${String(bank).padStart(3, "0")}.motlist; slot(s) ${bankSlots.map((s) => s.slot).join(",")} skipped`); bankSlots.forEach((s) => { s.skip = "no motbank entry for this bank"; }); continue; }
      const src = nsOut.get(table) ?? `${stageDir}/rt/${table}`;
      if (!fs.existsSync(src)) { warnings.push(`bank ${bank}: list ${src} missing; skipped`); bankSlots.forEach((s) => { s.skip = `list ${src} missing`; }); continue; }
      let cur = fs.readFileSync(src);
      const payloadFrames = new Map();
      for (const e of parseMotlist(cur).entries) if (e.parsed && Number.isFinite(e.frameLength)) payloadFrames.set(e.slotId, e.frameLength);
      const rec = { bank, src, dst: table, base: null, out: null, editedSlots: new Set() };
      // rule 4: a slot whose CLIP block is shared gets its own copy first
      for (const S of bankSlots) {
        let sr;
        try { sr = ce.readSlot(cur, names, S.slot); } catch (e) { S.skip = `no clip block (${e.message})`; continue; }
        if (!sr.slot.sharedWith.length) continue;
        S.skip = `CLIP block shared with slot(s) ${sr.slot.sharedWith.join(",")} (cloneBlock)`;
        if (dry) continue;
        const tin = `${work}/clone-${bank}-${S.slot}.motlist.528`;
        const tout = `${work}/clone-${bank}-${S.slot}.out.motlist.528`;
        fs.writeFileSync(tin, cur);
        const info = ce.cloneBlock(tin, tout, S.slot);
        cur = fs.readFileSync(tout);
        S.clonedFrom = info.oldStart;
        delete S.skip;
        warnings.push(`slot ${S.key}: CLIP block shared with [${info.sharedWith.join(",")}] -> own copy at ${info.newStart} (cloneBlock)`);
      }
      rec.base = cur;
      for (const S of bankSlots) {
        const entry = { slot: S.key, gu: [...S.gu], state: [...S.states][0] ?? "", rows: [], windows: [], ids: [], open: [], disabled: [], notes: [] };
        hits.push(entry);
        const guKey = S.gu.size === 1 ? [...S.gu][0] : null;
        // GU"s "no row" sentinel (mvn r2,#0 arms 0xFFFFFFFF) sorts FIRST on (A,B,row) because its A and B are 0, so it
        // used to take a slot"s only hit track and then be rejected by guAttackRow - leaving the real rows with no
        // window at all (HitChannelCensus 2026-11-08: em057 100:111, three rows lost that way). Keep sentinels out of
        // the selection and record them, so nothing disappears silently.
        const allArmed = guKey ? (atk.byMotion.get(guKey) ?? []).filter((r, i, arr) => arr.findIndex((x) => x.row === r.row) === i) : [];
        const sentinelRows = allArmed.filter((r) => !Number.isInteger(r.row) || r.row < 0 || r.row >= 0xffffffff);
        const armRows = allArmed.filter((r) => !sentinelRows.includes(r));
        if (sentinelRows.length) entry.notes.push(`${sentinelRows.length} GU sentinel arm(s) ignored (row ${sentinelRows.map((r) => r.row).join(",")}: GU's "no row" value, not a table index)`);
        // a slot with no clip block cannot be written, but its GU rows are still part of the answer (they are
        // listed as open instead of vanishing from the summary)
        const openAllRows = (why) => {
          entry.rows = armRows.map((r) => r.row);
          for (const r of armRows) entry.open.push({ row: r.row, A: r.A, B: r.B, alt: r.alt, armFrame: r.F, armBound: r.bound, reason: why });
        };
        if (S.skip) {
          entry.notes.push(S.skip);
          if (/no clip block/.test(S.skip) && armRows.length) openAllRows("slot has no clip block");
          continue;
        }
        if (S.gu.size !== 1) { entry.notes.push(`slot has ${S.gu.size} GU motions (${[...S.gu].join(",")}); not converted`); continue; }
        const tailCut = [...S.states].some((p) => /TailCut/i.test(p));
        if (noAttribution) { entry.notes.push("atk.tsv arms no row for this monster at all: GU hit data unknown, clip left untouched"); continue; }
        if (!atk.surveyed.has(guKey)) { entry.notes.push(`${guKey} is not in ${path.basename(atk.path)} (not a motion of the GU arc's motions.tsv): hit rows unknown, clip left untouched`); continue; }
        let sr;
        try { sr = ce.readSlot(cur, names, S.slot); }
        catch (e) { entry.notes.push(`no clip block (${e.message})`); if (armRows.length) openAllRows("slot has no clip block"); continue; }
        if (!sr.clips.length) { entry.notes.push("slot has no CLIP struct"); continue; }
        const tracks = sr.clips.flatMap((c, ci) => c.tracks.filter((t) => /HitAttack/.test(t.cls)).map((t) => ({ ci, clip: c, track: t }))).filter((t) => t.track.keys.length > 0);
        const rows = armRows;
        entry.rows = rows.map((r) => r.row);
        if (!tracks.length) entry.notes.push(`GU motion ${guKey} arms ${rows.length} row(s) but the slot has no hit track: every row is open`);
        // fewer hit tracks than armed rows: wire the rows that can hurt first (an inert twin keeps its sort order
        // only when a track is left over for it); the rows that do not fit are listed below
        const chosen = rows.length > tracks.length && tracks.length ? pickRows(rows, tracks.length, guHit) : rows;
        const lastOf = (clip) => {
          const pf = payloadFrames.get(S.slot);
          if (Number.isFinite(pf)) return pf;
          const ends = clip.keys.map((k) => k.end).filter((v) => Number.isFinite(v));
          return ends.length ? Math.max(...ends, clip.frames) : clip.frames;
        };
        const patches = [];
        const live = [];
        let cursor = 0;
        for (const T of tracks) {
          const row = cursor < chosen.length ? chosen[cursor] : null;
          const last = lastOf(T.clip);
          const before = T.track.window ? [T.track.window.start, T.track.window.end] : null;
          const idKeys = T.track.keys.map((e, k) => ({ e, k })).filter((x) => x.e.key.field === "_hitDataId");
          const oldId = idKeys.length ? idKeys[0].e.params[0]?.param.value : null;
          if (!row) {
            // surplus track: park it past BOTH the motion and the clip's own keyed range, so no consumer that
            // limits by `clip.frames` can fire the donor window (22:52: payload 82, clip.frames 138)
            // EXPERIMENT (S-C 2026-10-31, em005 heap-corruption bisect): HITS_PARK=inside parks the track on the clip's last
            // frame instead of past the clip end and zeroes its _hitDataId params (vanilla clips carry id 0 tracks), so that
            // no key frame lies outside the clip.  Default (unset) is the documented convention below.
            const inside = process.env.HITS_PARK === "inside";
            const dead = inside ? Math.max(0, Math.floor(T.clip.frames) - 1) : Math.ceil(Math.max(last, T.clip.frames)) + 1;
            patches.push({ slot: S.slot, clip: T.ci, field: "retime", track: T.track.index, start: dead, end: dead });
            if (inside) for (const { e, k } of idKeys) for (let pi = 0; pi < e.params.length; pi += 1) patches.push({ slot: S.slot, clip: T.ci, track: T.track.index, key: k, field: "value", param: pi, value: 0 });
            entry.disabled.push({ clip: T.ci, track: T.track.index, before, id: oldId, movedTo: [dead, dead], inside });
            continue;
          }
          cursor += 1;
          const hit = guAttackRow(guHit, row.row);
          if (!hit.rec) { entry.open.push({ row: row.row, A: row.A, B: row.B, reason: hit.reason }); continue; }
          const atkRow = hit.rec;
          if (hit.variant) entry.notes.push(hit.belowThousand
            ? `GU row ${row.row} is a variant-arc row below 1000: ${hit.src.label} index ${hit.index} (${path.basename(ALL_HAND_TSV)} table=variantarc:${hit.arc})`
            : `GU row ${row.row} is a variant-arc row: ${hit.src.label} index ${hit.index} (gu-hit-port.md:19)`);
          if (row.alt) entry.notes.push(`GU row ${row.row} has the powered twin ${row.alt} (alt_row); the default row is used`);
          // GU frame -> this payload's frame: the retargeter keeps the payload length and maps GU frame g to
          // host frame g * hostFrames/(guFrames-1) (retarget-x.mjs:37-38); mapping.tsv's [A-1, A+B-2] is that
          // formula at s = 1 (a 1:1 slot, e.g. every NEW slot: newstate writes frames = guFrames-1)
          const guFrames = S.guFrames;
          const warp = guFrames !== null && guFrames > 1 ? last / (guFrames - 1) : 1;
          if (guFrames === null) entry.notes.push("GU frame count unknown (no plan/newstate frames): 1:1 frame mapping assumed");
          // Arm time (`arm_frame` in atk.tsv): the arm only runs once the GU motion has played F frames, so a row is
          // live in GU motion frames as
          //   A < 1  -> [F, F+B)          live from the arm instant (GuHitAttribution §1: 0x7dc2c takes the immediate
          //                               path for A < 1, nothing to linearise)
          //   A >= 1 -> [max(A, F), A+B)  motion-relative and linearised at the arm: A' = A + base - em[0x500]
          //                               clamped at 0 (0x7dd88..0x7ddd4), the end A+B untouched - a window the arm
          //                               misses is cut at the arm instant and keeps its end
          const armF = row.F ?? 0;
          const startGu = row.A < 1 ? armF : Math.max(row.A, armF);
          const endGu = row.A < 1 ? armF + row.B : row.A + row.B; // exclusive: the row is live for B frames
          if (endGu <= startGu) {
            entry.open.push({ row: row.row, A: row.A, B: row.B, alt: row.alt, armFrame: armF, armBound: row.bound,
              reason: `arm after the window has closed (F=${armF})` });
            continue;
          }
          // mapping.tsv's [A-1, A+B-2] shape, applied to the armed bounds: the first and the last live GU frame are
          // startGu and endGu-1, so they map to round((startGu-1)s) and round((endGu-2)s) (s = 1 for a 1:1 slot,
          // which reproduces mapping.tsv exactly and keeps every ungated row's window where it was)
          let start = Math.round((startGu - 1) * warp);
          let end = Math.round((endGu - 2) * warp);
          if (start < 0) start = 0;
          if (end < start) end = start;
          if (start > last) {
            // An UNBOUND row (flags bit0 clear) is not driven by the clip at all: its countdown runs in real time
            // and the clip merely contributes whatever frames it can. A window that lies entirely past the clip's
            // last frame therefore means "this clip contributes no hit frames", NOT "the row is lost" — dropping
            // it here silently deletes a live attack (em014 2:103 is one: GU fires it 18 frames after the motion
            // ends). Bound rows keep the old behaviour, because for them the clip IS the clock and a window past
            // its end genuinely never fires.
            if (row.bound === 0) {
              entry.open.push({ row: row.row, A: row.A, B: row.B, alt: row.alt, armFrame: armF, armBound: 0,
                reason: "unbound, entire window past the motion end (fires on real time, no clip frames)",
                requested: [start, end], motionEnd: last });
              continue;
            }
            entry.open.push({ row: row.row, A: row.A, B: row.B, alt: row.alt, armFrame: armF, armBound: row.bound, start, motionEnd: last,
              reason: armF > 0 ? `arm after clip end (F=${armF})` : `window starts past the motion end (${start} > ${last})` });
            continue;
          }
          const endReq = end;
          let clamped = null;
          if (end > last) { clamped = last; end = last; }
          // flags bit0 set (arm_bound 0): the body is not bound to the motion id, so its real-time countdown keeps
          // running after this motion ends. The clip gets the part it can play; the remainder is reported.
          if (clamped != null && row.bound === 0) {
            entry.open.push({ row: row.row, A: row.A, B: row.B, alt: row.alt, armFrame: armF, armBound: 0,
              reason: "unbound, continues after the motion", requested: [start, endReq], motionEnd: last });
          }
          if (Math.abs(warp - 1) > 0.002 && !entry.notes.some((n) => /^time warp/.test(n))) {
            entry.notes.push(`time warp x${warp.toFixed(3)} (payload ${last} frames for GU ${guFrames - 1} (guFrames ${guFrames}), retarget-x frame map)`);
          }
          // a GU attackdata row whose hitsize group index is outside the arc's hitsize table cannot give shapes
          // (em069_00 rows 57-68 reference groups 26..30 of a 26-group table, gu-hit-port.md:9): the window is retimed
          // to GU's, the clone source's record (and so its shapes and payload) is kept, and the row is listed
          const guGroup = Array.isArray(hit.src.hs.groups) ? hit.src.hs.groups[atkRow.hts] : undefined;
          if (!guGroup) {
            entry.open.push({ row: row.row, A: row.A, B: row.B, alt: row.alt, keptDonor: true,
              reason: `GU hitsize group ${atkRow.hts} is outside the hitsize table (${hit.src.hs.groups?.length ?? 0} groups): window retimed to [${start},${end}], the clone source's record and shapes are kept` });
            entry.windows.push({ clip: T.ci, track: T.track.index, row: row.row, gu: [row.A, row.A + row.B], guWindow: [startGu, endGu], armFrame: armF, armBound: row.bound, before, after: [start, end], clamped, alt: row.alt, hts: atkRow.hts, motionEnd: last, guFrames, warp: +warp.toFixed(4), keptDonor: true, written: null, writtenId: null });
            live.push({ T, row, start, end, atkRow, idKeys, req: null, idEntry: null, keepId: true, win: entry.windows[entry.windows.length - 1] });
            continue;
          }
          const cloneId = oldId;
          const cloneIndex = t1IndexById.get(cloneId);
          if (cloneIndex === undefined) { entry.open.push({ row: row.row, reason: `track ${T.track.index} names _hitDataId ${cloneId}, not a T1 row of the rcol` }); continue; }
          const ctxNotes = [];
          const shapes = guShapeSpecs(hit.src.hs.groups[atkRow.hts], { mod, guToRise, bones: bones.map, scale, gu, notes: ctxNotes, legacyShapeOffset }, tailCut);
          for (const n of ctxNotes) if (!entry.notes.includes(n)) entry.notes.push(n);
          if (!shapes.length) { entry.open.push({ row: row.row, reason: `GU hitsize group ${atkRow.hts} has no convertible shape` }); continue; }
          // the signature covers the shape's RSZ user data too: a cylinder (custom 1) and a capsule (custom 0) with
          // the same numbers are different requests
          const reqKey = json({ cloneId, row: row.row, hts: atkRow.hts, tailCut,
            shapes: shapes.map((s) => [s.type, s.jointA, s.jointB, s.p0, s.p1 ?? null, f3(s.radius), s.userData ?? null]) });
          let req = sigToRequest.get(reqKey);
          if (!req) {
            const label = `GU_${gu}_r${row.row}_h${atkRow.hts}${tailCut ? "_tc" : ""}`;
            const walker = new RszWalker(model.rszBytes, DUMP);
            walker.walkSpans();
            const cloneFields = readRecordFields(walker, walker.roots[cloneIndex]);
            req = { key: reqKey, id: null, label, cloneId, cloneIndex, row: row.row, react: atkRow.react, hts: atkRow.hts, tailCut, shapes, fields: recordFields(atkRow, cloneFields, ctxNotes), notes: ctxNotes, uses: 0 };
            sigToRequest.set(reqKey, req);
            addedRequests.push(req);
            for (const n of ctxNotes) if (!entry.notes.includes(n)) entry.notes.push(n);
          }
          req.uses += 1;
          const idEntry = { clip: T.ci, track: T.track.index, old: oldId, request: req.label, new: null, written: null };
          entry.ids.push(idEntry);
          entry.windows.push({ clip: T.ci, track: T.track.index, row: row.row, gu: [row.A, row.A + row.B], guWindow: [startGu, endGu], armFrame: armF, armBound: row.bound, before, after: [start, end], clamped, alt: row.alt, hts: atkRow.hts, motionEnd: last, guFrames, warp: +warp.toFixed(4), written: null, writtenId: null });
          live.push({ T, row, start, end, atkRow, idKeys, req, idEntry, win: entry.windows[entry.windows.length - 1] });
        }
        // rows a track actually took (in assignment order); everything else is listed as open - a slot with no hit
        // track at all lists every row, a slot with fewer tracks than rows lists the ones that did not fit
        const consumed = new Set(chosen.slice(0, cursor).map((r) => r.row));
        for (const r of rows) {
          if (consumed.has(r.row)) continue;
          entry.open.push({ row: r.row, A: r.A, B: r.B, alt: r.alt, armFrame: r.F, armBound: r.bound,
            reason: `${tracks.length} hit track(s) but ${rows.length} GU row(s): this row has no track${inertRow(r, guHit) ? " (inert: no damage, no mapped ailment)" : ""}` });
        }
        if (!live.length && !patches.length) { if (!entry.notes.length) entry.notes.push("nothing to write"); continue; }
        // allocate the new rcol attacks (in track order, deduplicated by request signature)
        for (const c of live) {
          if (c.keepId || !c.req || c.req.id !== null) continue;
          if (dry) { c.req.id = -1; continue; }
          const res = addAttack(model, {
            name: c.req.label, groupName: c.req.label, cloneFromRecord: c.req.cloneIndex,
            fields: c.req.fields,
            shapes: c.req.shapes.map((s) => ({ type: s.type, jointA: s.jointA, jointB: s.jointB, p0: s.p0, p1: s.p1, radius: s.radius, userData: s.userData })),
          }, DUMP);
          c.req.id = res.hitDataId;
          c.req.groupIndex = res.groupIndex;
          c.req.shapeIndices = res.shapeIndices;
          c.req.rowIndex = res.rowIndex;
        }
        for (const c of live) {
          patches.push({ slot: S.slot, clip: c.T.ci, field: "retime", track: c.T.track.index, start: c.start, end: c.end });
          if (c.keepId) continue;
          for (const { e, k } of c.idKeys) {
            for (let pi = 0; pi < e.params.length; pi += 1) patches.push({ slot: S.slot, clip: c.T.ci, track: c.T.track.index, key: k, field: "value", param: pi, value: c.req.id });
          }
          c.idEntry.new = c.req.id;
        }
        // clip.frames must cover the window (vanilla invariant; newstate extends the same way)
        const bump = new Map();
        for (const c of live) {
          const f = sr.clips[c.T.ci].frames;
          if (c.end > f) bump.set(c.T.ci, Math.max(bump.get(c.T.ci) ?? f, c.end));
        }
        for (const [ci, v] of bump) patches.push({ slot: S.slot, clip: ci, field: "frames", value: v });
        if (dry) { entry.notes.push(`dry: ${patches.length} patch(es) computed, nothing written`); continue; }
        const tin = `${work}/in-${bank}-${S.slot}.motlist.528`;
        const tout = `${work}/out-${bank}-${S.slot}.motlist.528`;
        fs.writeFileSync(tin, cur);
        let applied;
        try {
          applied = ce.applyPatches(tin, tout, patches);
        } catch (e) {
          entry.notes.push(`applyPatches refused: ${e.message}`);
          gate(`write.b${bank}.s${S.slot}`, false, `slot ${S.key}: applyPatches refused: ${e.message}`);
          continue;
        }
        cur = fs.readFileSync(tout);
        rec.editedSlots.add(S.slot);
        const back = ce.readSlot(cur, names, S.slot);
        for (const c of live) {
          const t = back.clips[c.T.ci].tracks.find((x) => x.index === c.T.track.index);
          c.win.written = t?.window ? [t.window.start, t.window.end] : null;
          const idv = t?.keys.map((e) => (e.key.field === "_hitDataId" ? e.params.map((p) => p.param.value) : null)).filter(Boolean)[0];
          c.win.writtenId = idv ? idv.join("/") : null;
          if (c.idEntry) c.idEntry.written = c.win.writtenId;
        }
        entry.notes.push(`${patches.length} patch(es) applied (${applied.changed.length} word(s) changed); clip frames ${back.clips.map((c2) => c2.frames).join("/")}`);
      }
      rec.out = cur;
      editedByBank.set(bank, rec);
      if (!dry && rec.editedSlots.size) {
        put(table, cur);
        written.lists.push(table);
        log(`  bank ${bank}: ${path.basename(table)} ${rec.editedSlots.size} slot(s) edited, ${rec.base.length} -> ${cur.length} B`);
      }
    }

    // ---------------- rcol write ----------------
    const rcolRel = `natives/stm/enemy/${em}/${sub}/collision/${path.basename(rcolPath)}`;
    let rcolOut = null;
    if (!dry) {
      if (addedRequests.length) {
        rcolOut = writeRcolGrow(model);
        written.rcol = rcolRel;
        put(rcolRel, rcolOut);
        log(`  rcol: ${addedRequests.length} new attack(s) (ids ${addedRequests.map((a) => a.id).join(",")}), ${rcolIn.length} -> ${rcolOut.length} B`);
      } else {
        warnings.push("no new rcol attack was needed; the collider is not part of this stage's output");
      }
    }
    gate("rcol.requests", addedRequests.length > 0 || hits.every((h) => h.windows.length === 0),
      `${addedRequests.length} new rcol attack(s) from ${addedRequests.reduce((a, r) => a + r.uses, 0)} wired track(s), ${hits.reduce((a, h) => a + h.windows.length, 0)} GU row(s) in a track`);

    // (r) reaction coverage: a record whose GU react id is in neither REACT nor REACT_NO_CANDIDATE would inherit the
    // clone source's (the host's) `_DamageType` without any id to point at. That is the failure this gate exists for
    // (2026-11-01: REACT held 7 of the table's 75 ids, so 29 of 190 written records across 20 individuals kept the
    // host value). Runs in --dry too, it needs no written file.
    {
      const unmapped = addedRequests.filter((a) => a.fields._DamageType === undefined);
      const leak = unmapped.filter((a) => !REACT_NO_CANDIDATE.has(a.react));
      gate("react.coverage", leak.length === 0,
        leak.length
          ? `${leak.length} new record(s) whose GU reaction is not in gu-rise-react-map.tsv: ${[...new Set(leak.map((a) => `react ${a.react} (row ${a.row})`))].slice(0, 6).join(" | ")}`
          : `${addedRequests.length} new record(s): ${addedRequests.length - unmapped.length} _DamageType from the react table${unmapped.length ? `, ${unmapped.length} from the clone source (reaction ${[...new Set(unmapped.map((a) => a.react))].join(",")}: no Rise candidate in the table)` : ""}`);
    }

    // ---------------- gates ----------------
    const allSlots = (bank) => [...slots.values()].filter((x) => x.bank === bank);
    if (!dry) {
      // (a) + (b)
      const winBad = [];
      const idBad = [];
      const idPre = [];
      const parkedFound = new Set(), parkedListed = new Set();
      const outRcol = readRcol(rcolOut ?? rcolIn);
      const outIds = new Set(outRcol.t1.map((r) => r.id));
      for (const [bank, rec] of editedByBank) {
        for (const sid of rec.editedSlots) {
          const S = allSlots(bank).find((x) => x.slot === sid);
          const sr = ce.readSlot(rec.out, names, sid);
          const entry = hits.find((h) => h.slot === S.key);
          for (const w of entry.windows.filter((x) => x.written)) {
            const clipFrames = sr.clips[w.clip]?.frames;
            const ok = w.written[0] >= 0 && w.written[1] >= w.written[0]
              && w.written[1] <= w.after[1] + 1e-6
              && w.written[1] <= clipFrames + 1e-6
              && w.written[1] <= w.motionEnd + 1e-6;
            if (!ok) winBad.push(`${S.key} clip${w.clip} track${w.track}: written [${w.written}] outside [0, ${clipFrames}] (motion end ${w.motionEnd}, asked [${w.after}])`);
          }
          // (a2) parked tracks: every hit track the FILE has past its clip end must be one this stage parked (listed in
          // entry.disabled) and vice versa; S-B's verify-sets flags them as out-of-clip and needs an exact list
          sr.clips.forEach((c, ci) => c.tracks.forEach((t) => {
            if (/HitAttack/.test(t.cls) && t.window && t.window.start > c.frames) parkedFound.add(`${S.key} clip${ci} track${t.index}`);
          }));
          for (const d of entry.disabled) if (!d.inside) parkedListed.add(`${S.key} clip${d.clip} track${d.track}`);
          for (const c of sr.clips) for (const t of c.tracks) {
            if (!/HitAttack/.test(t.cls)) continue;
            for (const e of t.keys) if (e.key.field === "_hitDataId") for (const p of e.params) {
              const v = p.param.value;
              if (outIds.has(v)) continue;
              // an id that did not resolve in the INPUT either is a vanilla defect (em021_00: its clips reference
              // 207/208, which the em090_00 collider it was cloned from does not have) - listed, not a failure; only
              // an id this stage wrote, or one that resolved before and not now, is a defect of this stage
              if (inIds.has(v)) idBad.push(`${S.key} clip${c.clipId} track${t.index} id ${v} (resolved in the input, not in the output)`);
              else idPre.push(`${S.key} clip${c.clipId} track${t.index} id ${v}`);
            }
          }
        }
      }
      for (const w of idPre) {
        const m = `pre-existing unresolved _hitDataId: ${w} (vanilla input defect, kept as is)`;
        if (!warnings.includes(m)) warnings.push(m);
      }
      // track.addedWindow: a track that clip-track-add inserted must fire where the GU row says, not where the donor
      // fired. "The file grew and motsim survives" is not the property we need - on 2026-11-08 the inserted track still
      // carried the donor window [11,110] until hits retimed it, and a slot can look wired while firing at the wrong
      // time. So for every slot named in newstate/.tracks-applied.json: at least one window was written, each written
      // window equals the retargeted GU window, and it is not still the donor's window.
      {
        let appliedSlots = [];
        try { appliedSlots = (JSON.parse(fs.readFileSync(`${portDir}/newstate/.tracks-applied.json`, "utf8")).applied ?? []).map((x) => String(x.slot)); } catch { /* no stamp: no inserts */ }
        const bad = [];
        for (const slot of new Set(appliedSlots)) {
          const h = hits.find((x) => x.slot.endsWith(`:${slot}`));
          const win = (h?.windows ?? []).filter((w) => w.written);
          if (!win.length) { bad.push(`${slot}: no window written on an inserted track (its GU rows are still unwired)`); continue; }
          for (const w of win) {
            if (!w.after || String(w.written) !== String(w.after)) bad.push(`${slot} row ${w.row}: written [${w.written}] != retargeted GU window [${w.after}]`);
            else if (w.before && String(w.before) === String(w.after)) bad.push(`${slot} row ${w.row}: window [${w.after}] equals the donor's, so it was never retimed to the GU row`);
          }
        }
        gate("track.addedWindow", bad.length === 0,
          bad.length ? `${bad.length} problem(s): ${bad.slice(0, 4).join(" | ")}`
            : appliedSlots.length ? `${new Set(appliedSlots).size} inserted track(s): every written window equals the retargeted GU window and differs from the donor's`
            : "no clip-track-add insert in this build");
      }
      gate("window.inClip", winBad.length === 0, winBad.length ? `${winBad.length} violation(s): ${winBad.slice(0, 4).join(" | ")}` : `${hits.reduce((a, h) => a + h.windows.filter((w) => w.written).length, 0)} written window(s) inside their clip and the motion length`);
      gate("hitId.resolves", idBad.length === 0, idBad.length ? `${idBad.length} unresolved: ${[...new Set(idBad)].slice(0, 4).join(" | ")}` : `every _hitDataId of every edited clip is a T1 id of the output rcol (${outIds.size} ids)${idPre.length ? `; ${[...new Set(idPre)].length} pre-existing miss(es) tolerated (${[...new Set(idPre)].slice(0, 3).join(" | ")})` : ""}`);
      {
        const pkUnlisted = [...parkedFound].filter((k) => !parkedListed.has(k)), pkStale = [...parkedListed].filter((k) => !parkedFound.has(k));
        gate("parked.consistent", pkUnlisted.length === 0 && pkStale.length === 0,
          pkUnlisted.length || pkStale.length ? `${pkUnlisted.length} track(s) past the clip end that this stage did not park: ${pkUnlisted.slice(0, 3).join(" | ")}; ${pkStale.length} listed as parked but not past the clip end: ${pkStale.slice(0, 3).join(" | ")}`
            : `${parkedFound.size} parked track(s) in the files == ${parkedListed.size} listed in disabled[] (convention: start=end=ceil(max(motion end, clip.frames))+1)`);
      }

      // (b2) the check.mjs E analogue: a new id is referenced only by the tracks this stage wrote, and every new
      // id is referenced at least once
      const refCount = new Map(addedRequests.map((a) => [a.id, 0]));
      const wantRef = new Map(addedRequests.map((a) => [a.id, 0]));
      for (const h of hits) for (const w of h.windows) if (w.writtenId) for (const v of String(w.writtenId).split("/")) if (wantRef.has(+v)) wantRef.set(+v, wantRef.get(+v) + 1);
      const listSrc = new Map();
      for (const o of ns.outputs) if (/\.motlist\.528$/.test(o.dst)) listSrc.set(o.dst, o.src);
      for (const [bank, rec] of editedByBank) if (rec.editedSlots.size) listSrc.set(rec.dst, `${outDir}/${rec.dst}`);
      let refSlots = 0;
      for (const [, p] of listSrc) {
        const buf = fs.readFileSync(p);
        for (const s of ce.readMotlist(buf).slots) {
          if (!s.blockPtr) continue;
          let sr2;
          try { sr2 = ce.readSlot(buf, names, s.slotId); } catch { continue; }
          for (const c of sr2.clips) for (const t of c.tracks) {
            if (!/HitAttack/.test(t.cls)) continue;
            for (const e of t.keys) if (e.key.field === "_hitDataId") for (const p2 of e.params) if (refCount.has(p2.param.value)) refCount.set(p2.param.value, refCount.get(p2.param.value) + 1);
          }
          refSlots += 1;
        }
      }
      const refBad = [...refCount].filter(([id, n]) => n !== wantRef.get(id)).map(([id, n]) => `id ${id} referenced ${n}x but written ${wantRef.get(id)}x`);
      gate("ids.referenced", refBad.length === 0, refBad.length ? `${refBad.length} mismatch(es): ${refBad.slice(0, 4).join(" | ")}` : `${addedRequests.length} new id(s) referenced exactly where written, across ${listSrc.size} shipped list(s) (${refSlots} slot(s) decoded)`);

      // (b3) the retarget frame map (and so every window scale) only holds when a slot's payload plays ITS OWN GU
      // motion; a payload shared with a slot of a different GU motion would make the window scale wrong
      const sharedBad = [];
      let payloadChecked = 0;
      for (const [bank, rec] of editedByBank) {
        if (!rec.editedSlots.size) continue;
        const byOff = new Map();
        const ml = parseMotlist(rec.out);
        for (const e of ml.entries) {
          if (!e.parsed) continue;
          if (!byOff.has(e.offset)) byOff.set(e.offset, []);
          byOff.get(e.offset).push(e.slotId);
        }
        for (const e of ml.entries) {
          if (!rec.editedSlots.has(e.slotId)) continue;
          payloadChecked += 1;
          const mine = slots.get(`${bank}:${e.slotId}`);
          const mineGu = mine && mine.gu.size === 1 ? [...mine.gu][0] : null;
          for (const other of byOff.get(e.offset) ?? []) {
            if (other === e.slotId) continue;
            const o = slots.get(`${bank}:${other}`);
            const oGu = o && o.gu.size === 1 ? [...o.gu][0] : null;
            if (mineGu && oGu && oGu !== mineGu) sharedBad.push(`${bank}:${e.slotId} (${mineGu}) shares its payload with slot ${other} (${oGu})`);
          }
        }
      }
      gate("payload.own", sharedBad.length === 0, sharedBad.length ? sharedBad.slice(0, 4).join(" | ") : `${payloadChecked} edited slot(s): no payload is shared with a slot of another GU motion, so the retarget frame map belongs to this slot`);

      // (c) rcol. With no new attack the collider is not part of the output (em012_00: no GU row at all): then the
      // same comparisons run against the untouched input, which proves the file left in place round-trips and that
      // nothing moved. `rcolOut` is only non-null when addAttack ran.
      const rcolBytesOut = rcolOut ?? rcolIn;
      const rt = writeRcol(readRcol(rcolBytesOut));
      gate("rcol.roundTrip", Buffer.compare(rt, rcolBytesOut) === 0, `readRcol -> writeRcol ${Buffer.compare(rt, rcolBytesOut) === 0 ? "byte identical" : "DIFFERS"} (${rcolBytesOut.length} B${rcolOut ? "" : "; collider unchanged, not in the output"})`);
      // (b2) loader invariants (S-A RcolLoadCrash 2026-10-31; verified on the 1300-file rcol corpus): header +4 is the
      // GROUP COUNT (the loader's pointer fix-up loop runs to it: a grown file that kept the old count crashed the game
      // at quest load, exe+0x4922995), the shape table follows the group table (0x70 + groups*0x50 + shapes*0xa0 == the
      // u64 at +0x38), and each group's shape range continues the previous one inside the file. The round trip above only
      // compares the writer with itself; these are facts of the loader. Computed from the file bytes.
      {
        const lg = readRcol(rcolBytesOut);
        const f4 = rcolBytesOut.readUInt32LE(4), f8 = rcolBytesOut.readUInt32LE(8), off38 = Number(rcolBytesOut.readBigUInt64LE(0x38));
        const inv = 0x70 + f4 * 0x50 + f8 * 0xa0;
        let pos = Number(lg.groups[0]?.shapesOffset ?? 0), ranges = true;
        for (const g of lg.groups) { if (Number(g.shapesOffset) !== pos) ranges = false; pos += g.numShapes * 0xa0; if (pos > rcolBytesOut.length) ranges = false; }
        const countOk = f4 === lg.groups.length || f4 === lg.groups.length + 1;
        gate("rcol.loadgate", inv === off38 && countOk && ranges,
          `header +4 = ${f4} (reader ${lg.groups.length}), +8 = ${f8}, 0x70+g*0x50+s*0xa0 = 0x${inv.toString(16)} vs +0x38 = 0x${off38.toString(16)} ${inv === off38 ? "OK" : "FAIL"}; count ${countOk ? "OK" : "FAIL"}; shape ranges ${ranges ? "OK" : "FAIL"}`);
      }
      const orig = readRcol(rcolIn);
      const back = readRcol(rcolBytesOut);
      const outRsz = parseRsz(back.rszBytes, DUMP);
      const bad = [];
      const dGroups = back.groups.length - orig.groups.length;
      const dShape = back.groups[0].shapesOffset - orig.groups[0].shapesOffset;
      if (dShape !== 0x50 * dGroups) bad.push(`group shapesOffset base +0x${dShape.toString(16)} != 0x50*${dGroups}`);
      for (let i = 0; i < orig.groups.length; i += 1) {
        const a = orig.groups[i];
        const b = back.groups[i];
        for (const k of ["guid", "name", "nameHash", "pad0", "numShapes", "numMaskGuids", "layer", "maskBits", "layerGuid"]) if (json(a[k]) !== json(b[k])) bad.push(`group ${i}.${k} ${json(a[k])} != ${json(b[k])}`);
        if (b.shapesOffset - a.shapesOffset !== dShape) bad.push(`group ${i}.shapesOffset delta`);
        if (b.maskGuidsOffset - a.maskGuidsOffset !== back.groups[0].maskGuidsOffset - orig.groups[0].maskGuidsOffset) bad.push(`group ${i}.maskGuidsOffset delta`);
      }
      if (Buffer.compare(orig.maskGuidBytes, back.maskGuidBytes) !== 0) bad.push("mask guid region changed");
      const shiftRows = back.t1.length - orig.t1.length;
      for (let i = 0; i < orig.shapes.length; i += 1) {
        const a = orig.shapes[i];
        const b = back.shapes[i];
        for (const k of ["guid", "name", "nameHash", "layer", "attribute", "skipIdBits", "ignoreTagBits", "jointA", "jointB", "hashA", "hashB", "shapeType", "pad0"]) if (json(a[k]) !== json(b[k])) bad.push(`shape ${i}.${k}`);
        if (json(a.body.map(f3)) !== json(b.body.map(f3))) bad.push(`shape ${i}.body`);
        if (b.userDataIndex !== a.userDataIndex + shiftRows) bad.push(`shape ${i}.userDataIndex ${a.userDataIndex} -> ${b.userDataIndex} (expected +${shiftRows})`);
        if (inRsz.header.objectRoots[a.userDataIndex] !== outRsz.header.objectRoots[b.userDataIndex]) bad.push(`shape ${i} resolves to a different RSZ instance`);
      }
      let emptyDelta = null;
      for (let i = 0; i < orig.t1.length; i += 1) {
        const a = orig.t1[i];
        const b = back.t1[i];
        for (const k of ["id", "group", "copyOffset", "pad0", "name", "nameHash", "ownIdx", "emptyHash", "pad0b"]) if (json(a[k]) !== json(b[k])) bad.push(`T1 ${i}.${k} ${json(a[k])} != ${json(b[k])}`);
        if (emptyDelta === null) emptyDelta = b.emptyOff - a.emptyOff;
        if (b.emptyOff - a.emptyOff !== emptyDelta) bad.push(`T1 ${i}.emptyOff shift ${b.emptyOff - a.emptyOff} != ${emptyDelta}`);
        if (strAt(rcolIn, a.emptyOff) !== strAt(rcolBytesOut, b.emptyOff)) bad.push(`T1 ${i}.emptyOff string ${json(strAt(rcolIn, a.emptyOff))} -> ${json(strAt(rcolBytesOut, b.emptyOff))}`);
        if (inRsz.header.objectRoots[i] !== outRsz.header.objectRoots[i]) bad.push(`T1 ${i} payload instance moved`);
      }
      for (let i = 0; i < inInstCount; i += 1) {
        const a = inRsz.instances[i];
        const b = outRsz.instances[i];
        if (!b || a.className !== b.className || json(a.fields) !== json(b.fields)) { bad.push(`RSZ instance ${i} (${a.className}) differs`); break; }
      }
      gate("rcol.originals", bad.length === 0, bad.length ? `${bad.length} change(s): ${bad.slice(0, 4).join(" | ")}` : `groups ${orig.groups.length}, shapes ${orig.shapes.length}, T1 rows ${orig.t1.length}, ${inInstCount} RSZ instances unchanged`);
      gate("rcol.rsz", json([outRsz.issues, outRsz.unsupported]) === json([inRsz.issues, inRsz.unsupported]) && outRsz.header.tail.mode !== "unexplained",
        `parseRsz issues ${inRsz.issues.length}->${outRsz.issues.length}, unsupported ${inRsz.unsupported}->${outRsz.unsupported}, tail ${inRsz.header.tail.mode}->${outRsz.header.tail.mode}`);

      // (c2) the name/joint hashes the grower writes for the NEW groups and shapes must follow the convention the
      // file's own vanilla entries use (RE Engine: murmur3_32 over the UTF-16LE bytes, seed 0xFFFFFFFF - measured on
      // em005_00's 17 vanilla groups 17/17 and 55 jointA hashes 55/55). Verified with clip-edit's murmur3, i.e. a
      // different implementation than the grower's.
      const utf16Hash = (s) => ce.murmur3(Buffer.from(String(s ?? ""), "utf16le"));
      const hashBad = [];
      let hashGroups = 0;
      let hashShapes = 0;
      for (const a of addedRequests) {
        const t1i = back.t1.findIndex((r) => r.id === a.id);
        if (t1i < 0) continue;
        const g = back.groups[back.t1[t1i].group];
        if (!g) continue;
        if (g.nameHash !== utf16Hash(g.name)) hashBad.push(`group ${back.t1[t1i].group} "${g.name}" nameHash ${g.nameHash} != ${utf16Hash(g.name)}`);
        hashGroups += 1;
        const first = back.groups.slice(0, back.t1[t1i].group).reduce((x, y) => x + y.numShapes, 0);
        for (let k = 0; k < g.numShapes; k += 1) {
          const s = back.shapes[first + k];
          if (!s) continue;
          if (s.hashA !== utf16Hash(s.jointA)) hashBad.push(`shape ${first + k} "${s.jointA}" hashA ${s.hashA} != ${utf16Hash(s.jointA)}`);
          if (s.hashB !== utf16Hash(s.jointB)) hashBad.push(`shape ${first + k} "${s.jointB}" hashB ${s.hashB} != ${utf16Hash(s.jointB)}`);
          hashShapes += 1;
        }
      }
      gate("hash.convention", hashBad.length === 0,
        hashBad.length ? `${hashBad.length} mismatch(es): ${hashBad.slice(0, 3).join(" | ")}`
          : `${hashGroups} new group name hash(es) and ${hashShapes} new shape joint hash(es) follow the vanilla convention (murmur3 over the UTF-16LE bytes, seed 0xFFFFFFFF, re-derived with clip-edit's murmur3)`);

      // (d) motsim + motlist issues
      const simBad = [];
      const issBad = [];
      for (const [bank, rec] of editedByBank) {
        if (!rec.editedSlots.size) continue;
        const dst = `${outDir}/${rec.dst}`;
        try {
          const r = motsimSimulate(dst, {});
          const n = r.uniqDouble.length + r.uniqOther.length;
          if (n || r.fatal) simBad.push(`${path.basename(dst)}: ${n} problem(s)${r.fatal ? ` + ${r.fatal.message}` : ""}`);
        } catch (e) { simBad.push(`${path.basename(dst)}: ${e.message}`); }
        const ml = parseMotlist(fs.readFileSync(dst));
        if (ml.issues.length) issBad.push(`${path.basename(dst)}: ${ml.issues.length} issue(s) ${json(ml.issues.slice(0, 2))}`);
      }
      gate("motlist.motsim", simBad.length === 0, simBad.length ? simBad.join(" | ") : `${written.lists.length} list(s) simulate clean`);
      gate("motlist.issues", issBad.length === 0, issBad.length ? issBad.join(" | ") : `${written.lists.length} list(s), 0 issues`);

      // (e) untouched bytes
      const badE = [];
      const pairMoved = [];
      const entryBySlot = new Map(hits.map((h) => [h.slot, h]));
      const numSame = (x, y) => x === y || (typeof x === "number" && typeof y === "number" && Number.isNaN(x) && Number.isNaN(y));
      for (const [bank, rec] of editedByBank) {
        if (!rec.editedSlots.size) continue;
        const base = rec.base;
        const out = rec.out;
        if (out.length !== base.length) badE.push(`bank ${bank}: length ${base.length} -> ${out.length}`);
        const baseSlots = ce.readMotlist(base).slots;
        const outSlots = ce.readMotlist(out).slots;
        for (const s of baseSlots) {
          if (!s.blockPtr) continue;
          const o = outSlots.find((x) => x.slotId === s.slotId);
          if (!o) { badE.push(`bank ${bank}: slot ${s.slotId} disappeared`); continue; }
          if (o.blockPtr !== s.blockPtr) { badE.push(`bank ${bank}: slot ${s.slotId} block moved ${s.blockPtr}->${o.blockPtr}`); continue; }
          if (!rec.editedSlots.has(s.slotId) && Buffer.compare(base.subarray(s.blockPtr, s.extent), out.subarray(o.blockPtr, o.extent)) !== 0) {
            badE.push(`bank ${bank}: unedited slot ${s.slotId} block bytes changed`);
          }
        }
        const ranges = [...rec.editedSlots].map((sid) => { const s = outSlots.find((x) => x.slotId === sid); return [s.blockPtr, s.extent]; });
        for (let i = 0; i + 4 <= base.length; i += 4) {
          if (ranges.some(([a, b]) => i >= a && i < b)) continue;
          if (base.readUInt32LE(i) !== out.readUInt32LE(i)) { badE.push(`bank ${bank}: word 0x${i.toString(16)} outside the edited blocks changed`); break; }
        }
        for (const sid of rec.editedSlots) {
          const a = ce.readSlot(base, names, sid);
          const b = ce.readSlot(out, names, sid);
          if (a.clips.length !== b.clips.length) { badE.push(`slot ${sid}: clip count changed`); continue; }
          for (let ci = 0; ci < a.clips.length; ci += 1) {
            const ca = a.clips[ci];
            const cb = b.clips[ci];
            if (ca.nTracks !== cb.nTracks || ca.nKeys !== cb.nKeys || ca.nParams !== cb.nParams) { badE.push(`slot ${sid} clip ${ci}: structure changed`); continue; }
            // the trailing per-track pair {first frame, window length} moves with every retimed window (clip-edit
            // `retime` keeps it in step): name the pairs instead of leaving them out of the gate's account
            const pa = ca.trailing?.pairs ?? [];
            const pb = cb.trailing?.pairs ?? [];
            const ent = entryBySlot.get(`${bank}:${sid}`);
            const retimed = (ci2) => !!ent && (ent.windows.some((w) => w.clip === ci2) || ent.disabled.some((d) => d.clip === ci2));
            if (pa.length !== pb.length) badE.push(`slot ${sid} clip ${ci}: trailing pair count ${pa.length} -> ${pb.length}`);
            for (let i = 0; i < Math.min(pa.length, pb.length); i += 1) {
              if (numSame(pa[i].frame, pb[i].frame) && numSame(pa[i].value, pb[i].value)) continue;
              pairMoved.push(`slot ${sid} c${ci} pair${i} {${pa[i].frame},${pa[i].value}}->{${pb[i].frame},${pb[i].value}}`);
              if (!retimed(ci)) badE.push(`slot ${sid} clip ${ci} pair${i}: trailing pair moved but no hit track of that clip was retimed`);
            }
            for (let ti = 0; ti < ca.nTracks; ti += 1) {
              const ta = ca.tracks[ti];
              const tb = cb.tracks[ti];
              const hit = /HitAttack/.test(ta.cls);
              if (!hit && json(ta.window) !== json(tb.window)) badE.push(`slot ${sid} clip ${ci} track ${ti}: non-hit window changed`);
              if (ta.keys.length !== tb.keys.length) { badE.push(`slot ${sid} clip ${ci} track ${ti}: key count changed`); continue; }
              for (let ki = 0; ki < ta.keys.length; ki += 1) {
                const ea = ta.keys[ki];
                const eb = tb.keys[ki];
                if (ea.key.field !== eb.key.field) { badE.push(`slot ${sid} c${ci} t${ti} k${ki}: field changed`); continue; }
                if (!hit && (ea.key.start !== eb.key.start || ea.key.end !== eb.key.end)) badE.push(`slot ${sid} c${ci} t${ti} k${ki}: non-hit key window changed`);
                if (ea.params.length !== eb.params.length) { badE.push(`slot ${sid} c${ci} t${ti} k${ki}: param count changed`); continue; }
                const isId = ea.key.field === "_hitDataId";
                for (let pi = 0; pi < ea.params.length; pi += 1) {
                  const pa = ea.params[pi].param;
                  const pb = eb.params[pi].param;
                  if (!isId && pa.value !== pb.value) badE.push(`slot ${sid} c${ci} t${ti} k${ki}: param value ${pa.value}->${pb.value} (${ea.key.field})`);
                  if (!hit && pa.frame !== pb.frame) badE.push(`slot ${sid} c${ci} t${ti} k${ki}: non-hit param frame moved`);
                }
              }
            }
          }
        }
      }
      gate("untouched", badE.length === 0, badE.length ? `${badE.length} change(s): ${badE.slice(0, 4).join(" | ")}` : `every unedited block and every byte outside the edited blocks identical; inside them only hit windows, _hitDataId and clip.frames differ${pairMoved.length ? `; ${pairMoved.length} trailing {frame,length} pair(s) moved with their retimed window (${pairMoved.slice(0, 4).join(" | ")}${pairMoved.length > 4 ? " ..." : ""})` : ""}`);

      // (f) sampled records
      if (addedRequests.length) {
        const idx = [...new Set([0, Math.floor((addedRequests.length - 1) / 4), Math.floor((addedRequests.length - 1) / 2), Math.floor((3 * (addedRequests.length - 1)) / 4), addedRequests.length - 1])];
        const walker = new RszWalker(back.rszBytes, DUMP);
        walker.walkSpans();
        const badF = [];
        const sampled = [];
        for (const i of idx) {
          const a = addedRequests[i];
          const t1i = back.t1.findIndex((r) => r.id === a.id);
          if (t1i < 0) { badF.push(`id ${a.id} missing`); continue; }
          const fields = readRecordFields(walker, walker.roots[t1i]);
          const hit = guAttackRow(guHit, a.row);
          if (!hit.rec) { badF.push(`id ${a.id} GU row ${a.row} does not resolve any more: ${hit.reason}`); continue; }
          const atkRow = hit.rec;
          const want = { _BaseDamage: atkRow.dmg };
          const dt = REACT.get(atkRow.react);
          if (dt !== undefined) want._DamageType = dt;
          const deb = (atkRow.ail0 & 0x2) ? 8 : (atkRow.ail0 & 0x10000) ? 9 : (atkRow.ail1 & 0x8) ? 9 : 0;
          want._BaseDebuffType = deb;
          want._BaseDebuffValue = deb ? atkRow.ailv : 0;
          for (const [k, v] of Object.entries(want)) if (fields[k] !== v) badF.push(`id ${a.id} ${k} ${fields[k]} != ${v}`);
          const el = (ELEMENTS.filter(([bit]) => atkRow.attr & bit).map(([, e]) => e)[0]) ?? 0;
          if (fields._BaseAttackElement !== el) badF.push(`id ${a.id} _BaseAttackElement ${fields._BaseAttackElement} != ${el}`);
          const g = back.groups[back.t1[t1i].group];
          if (!g) { badF.push(`id ${a.id} group ${back.t1[t1i].group} missing`); continue; }
          const first = back.groups.slice(0, back.t1[t1i].group).reduce((x, y) => x + y.numShapes, 0);
          if (g.numShapes !== a.shapes.length) badF.push(`id ${a.id} group ${g.numShapes} shapes != ${a.shapes.length}`);
          a.shapes.forEach((s, k) => {
            const sh = back.shapes[first + k];
            if (!sh) { badF.push(`id ${a.id} shape ${k} missing`); return; }
            if (sh.shapeType !== s.type) badF.push(`id ${a.id} s${k} type ${sh.shapeType} != ${s.type}`);
            if (sh.jointA !== s.jointA || sh.jointB !== (s.jointB ?? s.jointA)) badF.push(`id ${a.id} s${k} joints ${sh.jointA}->${sh.jointB} != ${s.jointA}->${s.jointB}`);
            const rad = s.type === 1 ? sh.body[3] : sh.body[8];
            if (Math.abs(rad - s.radius) > 1e-4 * Math.max(1, Math.abs(s.radius))) badF.push(`id ${a.id} s${k} radius ${rad} != ${s.radius}`);
            for (let c = 0; c < 3; c += 1) if (Math.abs(sh.body[c] - s.p0[c]) > 1e-4) badF.push(`id ${a.id} s${k} p0.${c} ${sh.body[c]} != ${s.p0[c]}`);
            if (s.type !== 1) for (let c = 0; c < 3; c += 1) if (Math.abs(sh.body[4 + c] - s.p1[c]) > 1e-4) badF.push(`id ${a.id} s${k} p1.${c} ${sh.body[4 + c]} != ${s.p1[c]}`);
            // a requested `_CustomShapeType` (the cylinder) must be what the shape's RSZ instance really carries
            // after the rebuild -- the rcol body alone cannot express "cylinder" vs "capsule"
            if (s.userData) {
              const ud = readRecordFields(walker, walker.roots[sh.userDataIndex]);
              for (const [f, v] of Object.entries(s.userData)) if (ud[f] !== v) badF.push(`id ${a.id} s${k} ${f} ${json(ud[f])} != ${v}`);
            }
          });
          sampled.push(`id ${a.id} (GU row ${a.row}, hts ${a.hts}): dmg ${fields._BaseDamage}, type ${fields._DamageType}, debuff ${fields._BaseDebuffType}/${fields._BaseDebuffValue}, element ${fields._BaseAttackElement}/${fields._BaseAttackElementValue}, ${g.numShapes} shape(s)${a.shapes.some((s) => s.userData) ? ` of which ${a.shapes.filter((s) => s.userData).length} cylinder (_CustomShapeType ${CUSTOM_SHAPE_CYLINDER})` : ""}`);
        }
        gate("sample.records", badF.length === 0, badF.length ? `${badF.length} mismatch(es): ${badF.slice(0, 4).join(" | ")}` : `${sampled.length} sampled GU rows re-read from the output rcol: ${sampled.join(" ;; ")}`);
        log("  sample:");
        for (const s of sampled) log(`    ${s}`);
      } else {
        gate("sample.records", null, "no new record to sample: nothing was written, so nothing can be sampled");
      }
    } else {
      for (const g of ["window.inClip", "hitId.resolves", "parked.consistent", "ids.referenced", "payload.own", "rcol.roundTrip", "rcol.loadgate", "rcol.originals", "rcol.rsz", "hash.convention", "motlist.motsim", "motlist.issues", "untouched", "sample.records"]) gate(g, null, "dry run: not checked");
    }

    // ---------------- report ----------------
    for (const h of hits) {
      if (!h.windows.length && !h.disabled.length && !h.open.length) continue;
      const w = h.windows.map((x) => `${x.row}[${x.gu[0]},${x.gu[1]})${(x.armFrame ?? 0) > 0 ? `@F${x.armFrame}` : ""}${Math.abs((x.warp ?? 1) - 1) > 0.002 ? `x${x.warp}` : ""} ${x.before ? `[${x.before}]` : "-"}->[${x.after}]${x.clamped != null ? ` clamp ${x.clamped}` : ""} id ${x.writtenId ?? "-"}`).join(" ");
      const d = h.disabled.length ? ` disarm ${h.disabled.map((x) => `t${x.track}(${x.before ? `[${x.before}]` : "-"}->[${x.movedTo}])`).join(",")}` : "";
      const o = h.open.length ? ` open ${h.open.map((x) => x.row).join(",")}` : "";
      log(`  ${h.slot.padEnd(8)} ${h.gu.join(",").padEnd(18)} ${w}${d}${o}`);
    }
    for (const w of warnings) log(`  warn: ${w}`);
    stage.summary = {
      slots: hits.length,
      slotsEdited: [...editedByBank.values()].reduce((a, r) => a + r.editedSlots.size, 0),
      slotsCloned: [...slots.values()].filter((s) => s.clonedFrom !== undefined).length,
      windows: hits.reduce((a, h) => a + h.windows.length, 0),
      warped: [...new Set(hits.flatMap((h) => h.windows.filter((w) => Math.abs((w.warp ?? 1) - 1) > 0.002).map((w) => h.slot)))],
      clamped: hits.reduce((a, h) => a + h.windows.filter((w) => w.clamped != null).length, 0),
      disarmed: hits.reduce((a, h) => a + h.disabled.length, 0),
      open: hits.reduce((a, h) => a + h.open.length, 0),
      unknown: hits.filter((h) => h.notes.some((n) => /not in .*atk\.tsv/.test(n))).map((h) => h.slot),
      unattributed: hits.filter((h) => h.notes.some((n) => /^atk\.tsv arms no row for this monster/.test(n))).map((h) => h.slot),
      newAttacks: addedRequests.length,
      newIds: addedRequests.map((a) => a.id),
      shapeAxial: legacyShapeOffset ? "legacy:+0x24/+0x28 (--legacy-shape-offset)" : "+0x20/+0x24",
      cylinderShapes: addedRequests.reduce((a, r) => a + r.shapes.filter((s) => s.customShapeType === CUSTOM_SHAPE_CYLINDER).length, 0),
      atkSource: { path: atkPath, ...atk.stats, warning: atkSel.warning },
      armWindows: hits.flatMap((h) => h.windows.filter((w) => (w.armFrame ?? 0) > 0).map((w) => ({ slot: h.slot, row: w.row, armFrame: w.armFrame, guWindow: w.guWindow, before: w.before, after: w.after }))),
      armAfterEnd: hits.flatMap((h) => h.open.filter((o) => /^arm after clip end/.test(o.reason)).map((o) => ({ slot: h.slot, row: o.row, armFrame: o.armFrame, reason: o.reason }))),
      unboundTail: hits.flatMap((h) => h.open.filter((o) => /^unbound, continues/.test(o.reason)).map((o) => ({ slot: h.slot, row: o.row, requested: o.requested, motionEnd: o.motionEnd }))),
      keptDonor: hits.flatMap((h) => h.windows.filter((w) => w.keptDonor).map((w) => ({ slot: h.slot, row: w.row, window: w.after }))),
      rcolBytes: rcolOut ? [rcolIn.length, rcolOut.length] : null,
      lists: written.lists,
      rcol: written.rcol,
      outputsEmpty: outputs.length === 0,
      rejectedPlanRows: rejected,
    };
  } catch (e) {
    gate("tool", false, `${e.message}`);
    log(`hits: error: ${e.stack ?? e.message}`);
  }
  if (!dry) { try { fs.rmSync(`${outDir}/_work`, { recursive: true, force: true }); } catch { /* ignore */ } }
  finish();
}

// The stage is a CLI, but the row resolver is unit-tested from a fixture directory (neg-cases in
// G:/tmp/ds/HitsVariantTable): importing this module must not run the pipeline, and only a direct run does.
export { loadArcTables, loadVariantArcTables, variantArcCandidates, lowVariantArcRows, loadGuHit, guAttackRow };
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`hits: ${e.stack ?? e.message}`);
    process.exitCode = 1;
  });
}
