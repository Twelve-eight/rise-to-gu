// atk-resolve.mjs -- the ONE place that decides which GU attack-row table (atk.tsv) a stage consumes.
//
// Why this exists: newstate and hits both join a motion slot to GU attack rows, so they MUST read the same
// table. They used to carry two hand-copied candidate lists, and the copies drifted (newstate listed
// <planDir>/atk.tsv and its own out; hits listed its own out and not the plan dir). A drift here is silent:
// the clip window comes from one table and the rcol record from another, and nothing in either stage.json
// records which file was read.
//
// Cost of adopting newest-wins: a degenerate table (one row) has a fresh mtime and wins, and a smaller
// coverage can read like a better result (fewer "open" rows). So the resolver reports each candidate's
// coverage and warns when the winner covers fewer motions than the largest candidate. It does not fail:
// a deliberately narrow table is a legitimate thing to test with.

import fs from "node:fs";

/**
 * Coverage of an atk.tsv: a motion is keyed `${lmt}#${mi}`, the same key the stages join on.
 * `lines` is one per motion (the producer writes a line for a motion that arms nothing, with an empty
 * `row` cell), so it is NOT the armed count: the 0-armed shape reads `133 motion(s), 0 with rows,
 * 133 line(s)`. `armed` counts non-empty `row` cells and is what the degenerate-table warning must use.
 */
export function atkStats(file) {
  const empty = { motions: 0, lines: 0, armed: 0 };
  let txt;
  try { txt = fs.readFileSync(file, "utf8"); } catch { return empty; }
  const lines = txt.split(/\r?\n/).filter((l) => l && !l.startsWith("#"));
  if (!lines.length) return empty;
  const h = lines[0].split("\t");
  const li = h.indexOf("lmt"), mi = h.indexOf("mi"), ri = h.indexOf("row");
  const motions = new Set();
  let nLines = 0, armed = 0;
  for (const l of lines.slice(1)) {
    if (!l.trim()) continue;
    nLines += 1;
    const c = l.split("\t");
    if (li >= 0 && mi >= 0) motions.add(`${c[li]}#${c[mi]}`);
    if (ri >= 0 && (c[ri] ?? "").trim()) armed += 1;
  }
  return { motions: motions.size, lines: nLines, armed };
}

/**
 * Pick the atk.tsv a stage will read.
 *   portDir  the monster work root (holds atk-all/, atk/, newstate/, hits/)
 *   planDir  directory of the motion plan (may be null)
 *   outDir   this stage's own out dir (may be null)
 *   explicit an --atk / HITS_ATK_DIR override; used as-is, no search
 * Returns { path, candidates, warning } -- candidates are {f, t, motions, rows}, newest first.
 */
export function resolveAtk({ portDir, planDir = null, outDir = null, explicit = null, log = () => {}, stage = "stage" }) {
  if (typeof explicit === "string" && explicit) {
    const f = fs.existsSync(explicit) && fs.statSync(explicit).isDirectory() ? `${explicit}/atk.tsv` : explicit;
    return { path: f, candidates: [], warning: null };
  }
  const list = [
    `${portDir}/atk-all/atk.tsv`,
    `${portDir}/atk/atk.tsv`,
    planDir ? `${planDir}/atk.tsv` : null,
    outDir ? `${outDir}/atk.tsv` : null,
  ].filter(Boolean);
  const seen = new Set();
  const candidates = [];
  for (const f of list) {
    if (seen.has(f)) continue;
    seen.add(f);
    if (!fs.existsSync(f)) continue;
    candidates.push({ f, t: fs.statSync(f).mtimeMs, ...atkStats(f) });
  }
  candidates.sort((a, b) => b.t - a.t);
  if (!candidates.length) return { path: null, candidates, warning: null };
  const winner = candidates[0];
  const widest = candidates.reduce((a, b) => (b.armed > a.armed ? b : a), candidates[0]);
  if (candidates.length > 1) {
    log(`${stage}: ATK candidates ${candidates.map((c) => `${c.f} (${c.motions} motion(s), ${c.armed} armed, ${new Date(c.t).toISOString()})`).join(" | ")} -- using the newest`);
  }
  // Compare ARMED rows as well as motions: a table that surveys every motion and arms none is the documented
  // 0-row shape and would pass a motions-only comparison while driving every row to open.
  const narrower = winner.armed < widest.armed ? `armed ${winner.armed}` : null;
  const thinner = winner.motions < widest.motions ? `${winner.motions} motion(s)` : null;
  const warning = narrower || thinner
    ? `${stage}: the newest atk.tsv (${winner.f}, ${winner.motions} motion(s), ${winner.armed} armed) is narrower than ${widest.f} (${widest.motions} motion(s), ${widest.armed} armed); a table that is merely newer is not a table that is more complete`
    : null;
  if (warning) log(`WARN ${warning}`);
  return { path: winner.f, candidates, warning };
}
