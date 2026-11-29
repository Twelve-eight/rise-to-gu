// plan-rows.mjs -- the one parser for motion-plan rows (G:/tmp/Types/mplan-<gu>/plan.tsv) shared by every port stage.
//
// The 20 plans share one header but were written by five different agents, and the GU side of a row is spelled
// four ways (S-C 2026-10-30 survey of all 20 plans):
//   gu_lmt "em005_00_4"  gu_motion "em005_00_4#60 (1084)"   lmt#index, id in parentheses
//   gu_lmt "em011_00_4"  gu_motion "em011_00_4#2"           lmt#index
//   gu_lmt "em008_00_2"  gu_motion "515"                    motion id (index only in the evidence "(em008_00_2#3=105f)")
//   gu_lmt "2"           gu_motion "15" / "530"             bare lmt number + index (< 256) or id (>= 256)
// GU motion id = lmt * 256 + motion_index [C: 1597/1597 rows of G:/tmp/GuMoves/out/*/motions.tsv, and every plan that
// writes both]. Every parse is checked against MHRS-private/kb/gu-motions-all.tsv (the motion must exist there and its
// frame count must equal the row's gu_frames), and against any "<lmt>#<index>" the row's evidence names for the same arc.
//
//   import { readPlan, guPointer } from "file:///G:/omp works/MHRS/tools/port/plan-rows.mjs";
//   const { header, rows } = readPlan(planPath);            // rows: { line, cols: {name: value} }
//   const p = guPointer(row.cols, gu);                       // { ok, lmt, lmtNo, index, id, frames, how } | { ok:false, why }
//
//   node MHRS/tools/port/plan-rows.mjs <plan.tsv> <gu_em>     self-check: every REPLACE/NEW row parsed or listed
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const KB = "G:/omp works/MHRS-private/kb/gu-motions-all.tsv";
let motions = null; // `${lmt}#${index}` -> frames
let arcLmts = null; // arc -> Set(lmt names the arc ships)
function loadMotions() {
  if (motions) return motions;
  motions = new Map();
  const L = fs.readFileSync(KB, "utf8").split(/\r?\n/);
  const h = L[0].split("\t");
  const [li, mi, fi] = ["lmt", "motion_index", "frames"].map((k) => h.indexOf(k));
  for (const l of L.slice(1)) {
    if (!l) continue;
    const c = l.split("\t");
    motions.set(`${c[li]}#${c[mi]}`, +c[fi]);
  }
  return motions;
}

/** The lmt names one GU arc ships (MHRS-private/kb/gu-motions-all.tsv, column `arc`): Set("em001_00_0", ...).
 *  A variant arc carries the base monster's lmts under THEIR OWN names, not the variant's: arc em001_02 ships
 *  em001_00_0..3 plus its own em001_02_4, arc em002_04 ships em001_00_0..3 + em002_04_4 + em002_04_9 (kb
 *  gu-traits-all.tsv), and arc em002_00 even keeps the entries at another monster's directory. So `<gu>_<n>` cannot be
 *  built from the entity id: a plan row's lmt NAME must be checked against this set, never against a `<gu>_` prefix. */
export function lmtsOfArc(gu) {
  if (!arcLmts) {
    arcLmts = new Map();
    const L = fs.readFileSync(KB, "utf8").split(/\r?\n/);
    const h = L[0].split("\t");
    const [ai, li] = ["arc", "lmt"].map((k) => h.indexOf(k));
    if (ai < 0 || li < 0) throw new Error(`${KB}: no arc/lmt column`);
    for (const l of L.slice(1)) {
      if (!l) continue;
      const c = l.split("\t");
      if (!arcLmts.has(c[ai])) arcLmts.set(c[ai], new Set());
      arcLmts.get(c[ai]).add(c[li]);
    }
  }
  return arcLmts.get(gu) ?? new Set();
}

/** Every motion the monster's own GU lmts ship (MHRS-private/kb/gu-motions-all.tsv rows whose lmt is `<gu>_<n>`):
 *  [{ lmt: "em012_00_3", lmtNo: 3, index: 1, id: 769, frames }].  GuMoves' motions.tsv lists only the motions its tracer
 *  saw a play site for; a motion that is only a case value of a central action-id switch is missing there
 *  (em012_00: all of lmt 3, 19 motions) and so are its arms. */
export function shippedMotions(gu) {
  loadMotions();
  const out = [];
  for (const [k, frames] of motions) {
    const m = /^(.+)_(\d+)#(\d+)$/.exec(k);
    if (!m || m[1] !== gu) continue;
    out.push({ lmt: `${m[1]}_${m[2]}`, lmtNo: +m[2], index: +m[3], id: +m[2] * 256 + +m[3], frames });
  }
  return out.sort((a, b) => a.id - b.id);
}

export function readPlan(planPath) {
  const L = fs.readFileSync(planPath, "utf8").split(/\r?\n/);
  const header = L[0].split("\t");
  const rows = [];
  for (let i = 1; i < L.length; i += 1) {
    if (!L[i]) continue;
    const c = L[i].split("\t");
    rows.push({ line: i + 1, cols: Object.fromEntries(header.map((k, j) => [k, c[j] ?? ""])) });
  }
  return { header, rows };
}

const int = (s) => (/^\d+$/.test(String(s ?? "").trim()) ? +String(s).trim() : null);

/** Parse the GU side of one plan row. `gu` = the monster key (e.g. "em005_00"); bare lmt numbers belong to its own arc. */
export function guPointer(cols, gu) {
  const M = loadMotions();
  const gl = String(cols.gu_lmt ?? "").trim();
  const gm = String(cols.gu_motion ?? "").trim();
  let lmt = null, lmtNo = null, index = null, how = null;
  const full = gl.match(/^(em\d{3}_\d{2})_(\d+)$/);
  if (full) { lmt = gl; lmtNo = +full[2]; } else if (int(gl) !== null) { lmtNo = int(gl); lmt = `${gu}_${lmtNo}`; }
  const hash = gm.match(/(em\d{3}_\d{2})_(\d+)#(\d+)/);
  if (hash) {
    const l2 = `${hash[1]}_${hash[2]}`;
    if (lmt && l2 !== lmt) return { ok: false, why: `gu_lmt ${gl} != gu_motion ${gm}` };
    lmt = l2; lmtNo = +hash[2]; index = +hash[3]; how = "lmt#index";
    const idp = gm.match(/\((\d+)\)/);
    if (idp && +idp[1] !== lmtNo * 256 + index) return { ok: false, why: `gu_motion ${gm}: id ${idp[1]} != ${lmtNo}*256+${index}` };
  } else if (int(gm) !== null) {
    const v = int(gm);
    if (v >= 256) {
      if (lmtNo !== null && v >> 8 !== lmtNo) return { ok: false, why: `gu_motion id ${v} is not in lmt ${lmtNo} (id>>8 = ${v >> 8})` };
      if (lmtNo === null) { lmtNo = v >> 8; lmt = `${gu}_${lmtNo}`; }
      index = v & 255; how = "id";
    } else {
      if (lmtNo === null) return { ok: false, why: `gu_motion ${v} without gu_lmt` };
      index = v; how = lmtNo === 0 ? "index=id" : "index";
    }
  } else {
    return { ok: false, why: `unparsed gu_motion '${gm}' (gu_lmt '${gl}')` };
  }
  // the evidence column may name the same motion as "<lmt>#<index>" (most plans) or "<lmt>#<id>" (em014_00, em046_00:
  // "em014_00_2#519" = lmt 2 index 7); it must agree with the parse when it names this lmt's arc
  for (const e of String(cols.evidence ?? "").matchAll(/(em\d{3}_\d{2})_(\d+)#(\d+)/g)) {
    if (`${e[1]}_${e[2]}` !== lmt) continue;
    if (+e[3] !== index && +e[3] !== lmtNo * 256 + index) return { ok: false, why: `evidence names ${e[0]} but the row parses to ${lmt}#${index} (${how})` };
    break;
  }
  const frames = M.get(`${lmt}#${index}`);
  if (frames === undefined) return { ok: false, why: `${lmt}#${index} not in gu-motions-all.tsv` };
  const gf = int(cols.gu_frames);
  if (gf !== null && gf !== frames) return { ok: false, why: `${lmt}#${index}: gu_frames ${gf} != table ${frames}` };
  return { ok: true, lmt, lmtNo, index, id: lmtNo * 256 + index, frames, how };
}

/** The FSM path a fresh (non-repoint) NEW row's state gets: the newstate stage mounts every clone directly under its
 *  category node, so a plan path nested below a group ("Attack/BackJumpBreath/Gu548", "Normal/Pause/Gu3") becomes
 *  "<Category>/<leaf>". Shared by the newstate stage (mount) and the ai stage (action-number lookup). */
export function freshStatePath(newState) {
  const p = String(newState ?? "").replace(/^root\//, "");
  const s = p.split("/");
  return s.length > 2 ? `${s[0]}/${s[s.length - 1]}` : p;
}

// CLI self-check
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [planPath, gu] = process.argv.slice(2);
  if (!gu) { console.error("usage: plan-rows.mjs <plan.tsv> <gu_em>"); process.exit(2); }
  const { rows } = readPlan(planPath);
  const tally = {}; const bad = [];
  for (const r of rows) {
    const a = r.cols.action;
    if (a !== "REPLACE" && a !== "NEW") continue;
    const p = guPointer(r.cols, gu);
    const k = `${a} ${p.ok ? p.how : "FAIL"}`;
    tally[k] = (tally[k] ?? 0) + 1;
    if (!p.ok) bad.push(`plan:${r.line} ${a} ${r.cols.host_bank}:${r.cols.host_slot} -> ${p.why}`);
  }
  console.log(JSON.stringify({ gu, tally, failures: bad.length }));
  for (const b of bad) console.log(`  ${b}`);
  if (bad.length) process.exitCode = 1;
}
