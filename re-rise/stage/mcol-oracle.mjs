// BVH containment oracle for MCOL (.mcol.13020) triangle interpretation (BVHM-at-32 layout, zero index bias).
// For every leaf box (leafId in 0..T-1), checks whether its own slot S[leafId]'s 3 vertices lie inside the leaf AABB (tol 0.02).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseMcol } from "./mcol-model.mjs";

export function checkMcolContainment(buf, shift = 0, tol = 0.02) {
  const model = parseMcol(buf);
  const V = model.vertices, S = model.slots;
  const inB = (v, n) => v && v.x >= n.min[0]-tol && v.x <= n.max[0]+tol && v.y >= n.min[1]-tol && v.y <= n.max[1]+tol && v.z >= n.min[2]-tol && v.z <= n.max[2]+tol;
  const leaves = model.nodes.filter((n) => n.leaf);
  let ok = 0, own = 0;
  for (const n of leaves) {
    const sj = S[n.leafId];
    if (sj && inB(V[sj.words[2] + shift], n) && inB(V[sj.words[3] + shift], n) && inB(V[sj.words[4] + shift], n)) own++;
    for (let j = 0; j < S.length; j++) {
      const w = S[j].words;
      if (inB(V[w[2] + shift], n) && inB(V[w[3] + shift], n) && inB(V[w[4] + shift], n)) { ok++; break; }
    }
  }
  return { own, ok, totalLeaves: leaves.length };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const SH = Number(process.env.SHIFT ?? 0);
  for (const f of process.argv.slice(2)) {
    const r = checkMcolContainment(fs.readFileSync(f), SH);
    console.log(f.split(/[\\/]/).pop(), `shift ${SH}: leaves whose own slot (leafId) fits: ${r.own}/${r.totalLeaves}; any slot fits: ${r.ok}/${r.totalLeaves}`);
  }
}
