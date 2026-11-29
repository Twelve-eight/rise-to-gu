// ainvm-terrain-gen.mjs — generate the three RE Engine navmesh files
// (`<stem>_{em,emzako,ot}_aimap_navimesh.ainvm.14`) for a walkable terrain triangle set.
//
// Input: an OBJ terrain (the same triangle soup the collision is built from; e.g.
// `stage-mesh from-obj` / `mcol-build` input or the GU area ground meshes of m19d).
// The generator:
//   1. reads the OBJ, welds coincident vertices (epsilon), triangulates n-gons by fan,
//   2. selects WALKABLE triangles: surface slope <= --slope degrees (from +Y) and every
//      vertex y >= --water (a triangle that touches water is not walkable),
//   3. builds the decoded `.ainvm.14` sections from geometry (see
//      MHRS/docs/formats/ainvm-format.md + addendum + this WP report):
//        triangle block: content header, triCount x 28B records, [0][vc] vertex array,
//          [N][N-1], per-tri 32B table, n28 + 28B directed half-edge table, 44B footer
//        polygon block: content header, polyCount x triangle-polygons (n=3,
//          per-edge byte flags, edge len^2, AABB), own point pool, [pc][pc-1],
//          pc x 32B node table, link table (28B), 44B footer, 4 vertical-band node lists
//        slot 4: triangle->polygon map; slot 6: polygon->triangle lists;
//        slots 0/1/2: copied verbatim from a donor file of the same family,
//   4. writes the file with the header name/version of the family (em 12,
//      emzako 17, ot 12) and 16-byte aligned blocks.
//
// Geometry -> field rules (verified against the 46-sample corpus):
//   tri edge flag byte: boundary (no in-file neighbour) 0x19, walkable 0x18;
//   tri edge f32: boundary len^2, walkable (len + margin)^2 (single-precision chain);
//   poly edge byte bit0: 1 = free edge, 0 = shared edge;
//   poly edge f32: len^2; poly AABB f32 x6 = min/max of the polygon points;
//   footer: [0][max linked-node centroid distance][f32 80deg][bbox min][0][bbox max][0];
//   section lists: 4 equal vertical bands of the layer Y extent, a node belongs to
//   every band its polygon AABB y-range overlaps ([B]; exact on 6/8 clean samples).
//
// usage:
//   node ainvm-terrain-gen.mjs --obj <terrain.obj> --out <dir> --stem <m60>
//        [--donor-dir <dir with m21_{em,emzako,ot}_aimap_navimesh.ainvm.14>]
//        [--donor-em <file>] [--donor-emzako <file>] [--donor-ot <file>]
//        [--slope <deg=50>] [--water <y=-1e9>] [--margin <m=0.6>] [--eps <m=1e-4>]
//        [--stats <out.json>] [--selftest]
//   --selftest builds a small synthetic terrain in <tmpdir>, generates its navmeshes,
//   re-parses them and asserts the known-bad variants fail (a non-manifold mesh must be
//   rejected by the generator, and a mesh with no walkable triangle must be rejected).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b; };
const f32b = v => { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); return b; };
const F32 = Math.fround;
const DEG80_BITS = 0x3FB2B8C3; // observed constant; f32(80*pi/180) is 0x3FB2B8C2 (1 ulp below)

const TRI_GROUP = "via.navigation.map.ContentGroupTriangle";
const POLY_GROUP = "via.navigation.map.ContentGroupPolygon";

// ---------------------------------------------------------------- OBJ input
export function readObj(text) {
  const verts = [];
  const tris = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t[0] === "#") continue;
    const p = t.split(/\s+/);
    if (p[0] === "v" && p.length >= 4) verts.push([parseFloat(p[1]), parseFloat(p[2]), parseFloat(p[3])]);
    else if (p[0] === "f" && p.length >= 4) {
      const idx = [];
      for (let k = 1; k < p.length; k++) {
        const s = p[k].split("/")[0];
        let i = parseInt(s, 10);
        if (!Number.isFinite(i)) throw new Error("bad face index: " + p[k]);
        idx.push(i > 0 ? i - 1 : verts.length + i); // negative = relative (OBJ)
      }
      for (let k = 1; k + 1 < idx.length; k++) tris.push([idx[0], idx[k], idx[k + 1]]); // fan
    }
  }
  for (const t of tris) for (const i of t) if (i < 0 || i >= verts.length) throw new Error("face index out of range: " + i);
  return { verts, tris };
}

// ---------------------------------------------------------------- weld
// Epsilon weld with a 27-cell neighbourhood search; the first seen vertex wins so the
// output order is deterministic in input order.
export function weld(verts, tris, eps = 1e-4) {
  const cells = new Map(); // "ix,iy,iz" -> [indices]
  const wv = [];
  const map = new Int32Array(verts.length).fill(-1);
  const key = (x, y, z) => `${x},${y},${z}`;
  for (let i = 0; i < verts.length; i++) {
    const v = verts[i];
    const cx = Math.round(v[0] / eps), cy = Math.round(v[1] / eps), cz = Math.round(v[2] / eps);
    let found = -1;
    outer:
    for (let dx = -1; dx <= 1 && found < 0; dx++) for (let dy = -1; dy <= 1 && found < 0; dy++) for (let dz = -1; dz <= 1; dz++) {
      const list = cells.get(key(cx + dx, cy + dy, cz + dz));
      if (!list) continue;
      for (const j of list) {
        const w = wv[j];
        if (Math.abs(w[0] - v[0]) <= eps && Math.abs(w[1] - v[1]) <= eps && Math.abs(w[2] - v[2]) <= eps) { found = j; break outer; }
      }
    }
    if (found < 0) {
      found = wv.length;
      wv.push([F32(v[0]), F32(v[1]), F32(v[2])]);
      const k = key(cx, cy, cz);
      if (!cells.has(k)) cells.set(k, []);
      cells.get(k).push(found);
    }
    map[i] = found;
  }
  const wtris = [];
  let degenerate = 0;
  for (const t of tris) {
    const a = map[t[0]], b = map[t[1]], c = map[t[2]];
    if (a === b || b === c || a === c) { degenerate++; continue; }
    wtris.push([a, b, c]);
  }
  return { verts: wv, tris: wtris, map, degenerate };
}

// ---------------------------------------------------------------- walkable selection
export function selectWalkable(verts, tris, opts = {}) {
  const slopeDeg = opts.slopeDeg ?? 50;
  const water = opts.waterY ?? -1e9;
  const cosLimit = Math.cos(slopeDeg * Math.PI / 180);
  const kept = [];
  let steep = 0, wet = 0, degen = 0;
  for (let i = 0; i < tris.length; i++) {
    const [ia, ib, ic] = tris[i];
    const a = verts[ia], b = verts[ib], c = verts[ic];
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const nl = Math.hypot(n[0], n[1], n[2]);
    if (!(nl > 1e-12)) { degen++; continue; }
    if (Math.abs(n[1]) / nl < cosLimit) { steep++; continue; }
    if (Math.min(a[1], b[1], c[1]) < water) { wet++; continue; }
    kept.push(i);
  }
  return { kept, steep, wet, degen };
}

// ---------------------------------------------------------------- topology
// Adjacency over all source triangles is needed to know whether a walkable edge is
// shared with ANOTHER WALKABLE triangle (interior) or not (boundary). Edges shared by
// more than two walkable triangles are rejected (non-manifold navmesh).
export function buildAdjacency(tris, selected) {
  const edgeMap = new Map(); // key -> [{tri,e}]
  const key = (a, b) => a < b ? a * 0x400000 + b : b * 0x400000 + a;
  for (const i of selected) {
    const t = tris[i];
    for (let e = 0; e < 3; e++) {
      const a = t[e], b = t[(e + 1) % 3];
      const k = key(a, b);
      if (!edgeMap.has(k)) edgeMap.set(k, []);
      edgeMap.get(k).push({ tri: i, e });
    }
  }
  const neigh = new Map();
  let nonmanifold = 0;
  for (const [k, list] of edgeMap) {
    if (list.length > 2) { nonmanifold++; continue; }
    if (list.length === 1) continue;
    neigh.set(k, list);
  }
  return { neigh, nonmanifold, edgeKey: key };
}

// ---------------------------------------------------------------- section writers
function writeContentHeader(x, s) {
  const charCount = s.length + 1;
  const chars = Buffer.alloc(charCount * 2);
  for (let i = 0; i < s.length; i++) chars.writeUInt16LE(s.charCodeAt(i), i * 2);
  const padded = Buffer.alloc((chars.length + 3) & ~3);
  chars.copy(padded);
  return Buffer.concat([u32(x), u32(charCount), padded]);
}

function pad16(buf) {
  const rem = buf.length % 16;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(16 - rem)]);
}

function footer(verts, X) {
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const v of verts) for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], v[k]); mx[k] = Math.max(mx[k], v[k]); }
  const b = Buffer.alloc(44);
  b.writeUInt32LE(0, 0);
  b.writeFloatLE(F32(X), 4);
  b.writeUInt32LE(DEG80_BITS, 8); // stored as f32 bits (1.3962634801864624)
  b.writeFloatLE(F32(mn[0]), 12); b.writeFloatLE(F32(mn[1]), 16); b.writeFloatLE(F32(mn[2]), 20);
  b.writeUInt32LE(0, 24);
  b.writeFloatLE(F32(mx[0]), 28); b.writeFloatLE(F32(mx[1]), 32); b.writeFloatLE(F32(mx[2]), 36);
  b.writeUInt32LE(0, 40);
  return b;
}

function centroid(verts, idxs) {
  let x = 0, y = 0, z = 0;
  for (const i of idxs) { x += verts[i][0]; y += verts[i][1]; z += verts[i][2]; }
  return [x / idxs.length, y / idxs.length, z / idxs.length];
}

// ---------------------------------------------------------------- the generator
export function generate(opts) {
  if (!opts.obj || !opts.outDir || !opts.stem) throw new Error("generate: obj, outDir, stem required");
  if (opts.donorDir) {
    opts = { ...opts };
    opts.donorEm = opts.donorEm || path.join(opts.donorDir, "m21_em_aimap_navimesh.ainvm.14");
    opts.donorEmzako = opts.donorEmzako || path.join(opts.donorDir, "m21_emzako_aimap_navimesh.ainvm.14");
    opts.donorOt = opts.donorOt || path.join(opts.donorDir, "m21_ot_aimap_navimesh.ainvm.14");
  }
  const t0 = Date.now();
  const margin = opts.margin ?? 0.6;
  const eps = opts.eps ?? 1e-4;
  const text = fs.readFileSync(opts.obj, "utf8");
  const obj = readObj(text);
  const w = weld(obj.verts, obj.tris, eps);
  const sel = selectWalkable(w.verts, w.tris, { slopeDeg: opts.slopeDeg, waterY: opts.waterY });
  if (sel.kept.length === 0) throw new Error("generate: no walkable triangle (slope/water filters removed everything)");
  const adj = buildAdjacency(w.tris, sel.kept);
  if (adj.nonmanifold > 0) throw new Error(`generate: ${adj.nonmanifold} edge(s) shared by more than two walkable triangles (non-manifold navmesh; clean the OBJ)`);
  const tSelect = Date.now();

  // compact vertex set: only vertices used by walkable triangles
  const used = new Map();
  const verts = [];
  const tris = sel.kept.map(i => {
    const t = w.tris[i];
    return t.map(vi => {
      if (!used.has(vi)) { used.set(vi, verts.length); verts.push(w.verts[vi]); }
      return used.get(vi);
    });
  });
  const N = tris.length, V = verts.length;
  const { neigh, edgeKey } = adj;
  // adjacency over the SOURCE triangle ids, remapped to compact ids
  const sourceToCompact = new Map();
  sel.kept.forEach((src, ci) => sourceToCompact.set(src, ci));
  const nbr = tris.map(() => [null, null, null]);
  for (let ci = 0; ci < N; ci++) {
    const si = sel.kept[ci];
    const st = w.tris[si];
    for (let e = 0; e < 3; e++) {
      const list = neigh.get(edgeKey(st[e], st[(e + 1) % 3]));
      if (!list) continue;
      for (const cand of list) if (cand.tri !== si) nbr[ci][e] = { tri: sourceToCompact.get(cand.tri), e: cand.e };
    }
  }

  // ---- triangle records
  const triRecs = Buffer.alloc(N * 28);
  const f32Edge = []; // per tri per edge, for verification/stats
  for (let ti = 0; ti < N; ti++) {
    const t = tris[ti];
    const bytes = [0, 0, 0], fl = [0, 0, 0];
    for (let e = 0; e < 3; e++) {
      const a = verts[t[e]], b = verts[t[(e + 1) % 3]];
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      const len2 = dx * dx + dy * dy + dz * dz;
      const nb = nbr[ti][e];
      if (!nb) { bytes[e] = 0x19; fl[e] = F32(len2); }
      else {
        bytes[e] = 0x18;
        const len = F32(Math.sqrt(len2));
        const s = F32(len + F32(margin));
        fl[e] = F32(s * s);
      }
    }
    f32Edge.push(fl);
    const q = ti * 28;
    triRecs.writeUInt32LE(t[0], q); triRecs.writeUInt32LE(t[1], q + 4); triRecs.writeUInt32LE(t[2], q + 8);
    triRecs.writeUInt32LE((bytes[0] | (bytes[1] << 8) | (bytes[2] << 16)) >>> 0, q + 12);
    triRecs.writeFloatLE(fl[0], q + 16); triRecs.writeFloatLE(fl[1], q + 20); triRecs.writeFloatLE(fl[2], q + 24);
  }
  // ---- vertex array
  const vertexBuf = Buffer.alloc(8 + V * 16);
  vertexBuf.writeUInt32LE(0, 0); vertexBuf.writeUInt32LE(V, 4);
  for (let i = 0; i < V; i++) {
    vertexBuf.writeFloatLE(verts[i][0], 8 + i * 16);
    vertexBuf.writeFloatLE(verts[i][1], 8 + i * 16 + 4);
    vertexBuf.writeFloatLE(verts[i][2], 8 + i * 16 + 8);
  }
  // ---- per-tri 32B table
  const p32 = Buffer.alloc(N * 32);
  for (let ti = 0; ti < N; ti++) {
    const nInt = nbr[ti].filter(Boolean).length;
    const q = ti * 32;
    p32.writeUInt32LE(ti, q); p32.writeUInt32LE(0, q + 4); p32.writeUInt32LE(ti, q + 8);
    p32.writeUInt32LE(nInt === 3 ? 2 : 0, q + 12); p32.writeUInt32LE(0, q + 16);
    p32.writeUInt32LE(0, q + 20); p32.writeUInt32LE(0, q + 24); p32.writeUInt32LE(nInt, q + 28);
  }
  // ---- sec28
  const sec = [];
  for (let ti = 0; ti < N; ti++) for (let e = 0; e < 3; e++) { const nb = nbr[ti][e]; if (nb) sec.push([ti, nb.tri, nb.e]); }
  const secBuf = Buffer.alloc(4 + sec.length * 28);
  secBuf.writeUInt32LE(sec.length, 0);
  sec.forEach((s, k) => {
    const q = 4 + k * 28;
    secBuf.writeUInt32LE(k, q); secBuf.writeUInt32LE(s[0], q + 4); secBuf.writeUInt32LE(s[1], q + 8); secBuf.writeUInt32LE(s[2], q + 12);
  });
  // ---- polygon layer: one triangle polygon per navmesh triangle
  const polyRecs = Buffer.alloc(N * 56); // n=3: 4 + 12 + 4 + (3+6)*4 = 56 B
  const polyAabb = [];
  for (let ti = 0; ti < N; ti++) {
    const t = tris[ti];
    const q = ti * 56;
    polyRecs.writeUInt32LE(3, q);
    polyRecs.writeUInt32LE(t[0], q + 4); polyRecs.writeUInt32LE(t[1], q + 8); polyRecs.writeUInt32LE(t[2], q + 12);
    // packed: per-edge byte, bit0 = edge not shared with another polygon
    let packed = 0;
    for (let e = 0; e < 3; e++) if (!nbr[ti][e]) packed |= 1 << (8 * e);
    polyRecs.writeUInt32LE(packed >>> 0, q + 16);
    let off = q + 20;
    for (let e = 0; e < 3; e++) {
      const a = verts[t[e]], b = verts[t[(e + 1) % 3]];
      const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
      polyRecs.writeFloatLE(F32(dx * dx + dy * dy + dz * dz), off); off += 4;
    }
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (const vi of t) for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], verts[vi][k]); mx[k] = Math.max(mx[k], verts[vi][k]); }
    for (let k = 0; k < 3; k++) { polyRecs.writeFloatLE(F32(mn[k]), off); off += 4; }
    for (let k = 0; k < 3; k++) { polyRecs.writeFloatLE(F32(mx[k]), off); off += 4; }
    polyAabb.push([mn, mx]);
  }
  const poolBuf = (() => {
    const b = Buffer.alloc(8 + V * 16);
    b.writeUInt32LE(0, 0); b.writeUInt32LE(V, 4);
    for (let i = 0; i < V; i++) { b.writeFloatLE(verts[i][0], 8 + i * 16); b.writeFloatLE(verts[i][1], 8 + i * 16 + 4); b.writeFloatLE(verts[i][2], 8 + i * 16 + 8); }
    return b;
  })();
  // node table + links
  const nodeTab = Buffer.alloc(8 + 32 * N + 4 + 28 * sec.length);
  nodeTab.writeUInt32LE(N, 0); nodeTab.writeUInt32LE(Math.max(0, N - 1), 4);
  const D = tris.map((t, ti) => nbr[ti].filter(Boolean).length);
  for (let ti = 0; ti < N; ti++) {
    const q = 8 + ti * 32;
    nodeTab.writeUInt32LE(ti, q); nodeTab.writeUInt32LE(0, q + 4); nodeTab.writeUInt32LE(ti, q + 8);
    nodeTab.writeUInt32LE(0, q + 12); // attribute C: 0 (clean floor)
    nodeTab.writeUInt32LE(0, q + 16); nodeTab.writeUInt32LE(0, q + 20); nodeTab.writeUInt32LE(0, q + 24);
    nodeTab.writeUInt32LE(D[ti], q + 28);
  }
  let q2 = 8 + 32 * N;
  nodeTab.writeUInt32LE(sec.length, q2); q2 += 4;
  sec.forEach((s, k) => {
    nodeTab.writeUInt32LE(k, q2); nodeTab.writeUInt32LE(s[0], q2 + 4); nodeTab.writeUInt32LE(s[1], q2 + 8); nodeTab.writeUInt32LE(s[2], q2 + 12);
    q2 += 28;
  });
  // footer X values
  const triCen = tris.map(t => centroid(verts, t));
  let Xtri = 0;
  for (const s of sec) { const d = Math.hypot(triCen[s[0]][0] - triCen[s[1]][0], triCen[s[0]][1] - triCen[s[1]][1], triCen[s[0]][2] - triCen[s[1]][2]); if (d > Xtri) Xtri = d; }
  const polyFooter = footer(verts, Xtri);
  const triFooter = footer(verts, Xtri);
  // 4 vertical-band node lists
  const lists = sectionLists(polyAabb, N);

  // ---- blocks
  const triBlock = Buffer.concat([
    writeContentHeader(1, TRI_GROUP), u32(N), triRecs, vertexBuf,
    u32(N), u32(Math.max(0, N - 1)), p32, secBuf, triFooter,
  ]);
  const polyBlock = Buffer.concat([
    writeContentHeader(1, POLY_GROUP), u32(N), polyRecs, poolBuf,
    nodeTab, polyFooter,
    (() => {
      // wire layout (decoded from donors): [n0][n1][n2][n3] then all ids concatenated
      const total = lists.reduce((a, l) => a + l.length, 0);
      const b = Buffer.alloc(16 + 4 * total);
      lists.forEach((l, k) => b.writeUInt32LE(l.length, k * 4));
      let o = 16;
      for (const l of lists) for (const v of l) { b.writeUInt32LE(v, o); o += 4; }
      return b;
    })(),
  ]);
  const slot4 = Buffer.alloc(4 * N);
  for (let i = 0; i < N; i++) slot4.writeUInt32LE(i, i * 4);
  const slot6 = Buffer.alloc(8 * N);
  for (let i = 0; i < N; i++) { slot6.writeUInt32LE(1, i * 8); slot6.writeUInt32LE(i, i * 8 + 4); }

  // ---- assemble three files
  const families = [
    { key: "em", version: 12, name: "em_navimesh", donor: opts.donorEm },
    { key: "emzako", version: 17, name: "em_navimesh_zako", donor: opts.donorEmzako },
    { key: "ot", version: 12, name: "ot_navimesh", donor: opts.donorOt },
  ];
  const outputs = [];
  for (const fam of families) {
    if (!fam.donor) throw new Error(`generate: no donor for ${fam.key} (slot 0/1/2 are copied from a same-family file)`);
    const ds = donorSlots(fam.donor);
    const blocks = [
      { slot: 3, buf: triBlock },
      { slot: 5, buf: polyBlock },
      { slot: 4, buf: slot4 },
      { slot: 6, buf: slot6 },
      { slot: 0, buf: ds[0] },
      { slot: 1, buf: ds[1] },
      { slot: 2, buf: ds[2] }, // last block, no padding
    ];
    const guid = crypto.randomBytes(16);
    const head = buildHeader(fam.version, fam.name, guid);
    let off = head.length;
    const slots = new Array(7).fill(0);
    const parts = [head];
    for (let bi = 0; bi < blocks.length; bi++) {
      const b = blocks[bi];
      // first block starts right after the header (4-aligned); later blocks are 16-aligned
      if (bi > 0) { const rem = off % 16; if (rem) { const z = Buffer.alloc(16 - rem); parts.push(z); off += z.length; } }
      slots[b.slot] = off;
      parts.push(b.buf);
      off += b.buf.length;
    }
    const out = Buffer.concat(parts);
    const tableOff = headerTableOffset(fam.name);
    for (let s = 0; s < 7; s++) out.writeBigUInt64LE(BigInt(slots[s]), tableOff + s * 8);
    const file = path.join(opts.outDir, `${opts.stem}_${fam.key}_aimap_navimesh.ainvm.14`);
    fs.mkdirSync(opts.outDir, { recursive: true });
    fs.writeFileSync(file, out);
    outputs.push({ family: fam.key, file, size: out.length, version: fam.version, name: fam.name });
  }
  const stats = {
    obj: opts.obj, stem: opts.stem,
    sourceVertices: obj.verts.length, sourceTriangles: obj.tris.length,
    weldedVertices: w.verts.length, weldedTriangles: w.tris.length, degenerateWeld: w.degenerate,
    walkableTriangles: N, steepRejected: sel.steep, waterRejected: sel.wet, degenerateRejected: sel.degen,
    navVertices: V, interiorEdges: sec.length / 2, boundaryEdges: 3 * N - sec.length,
    polyCount: N, Xtri,
    sectionListSizes: lists.map(l => l.length),
    ms: { readSelect: tSelect - t0, build: Date.now() - tSelect, total: Date.now() - t0 },
    outputs,
  };
  if (opts.stats) fs.writeFileSync(opts.stats, JSON.stringify(stats, null, 1));
  return stats;
}

export function sectionLists(polyAabb, N) {
  let y0 = Infinity, y1 = -Infinity;
  for (const [mn, mx] of polyAabb) { y0 = Math.min(y0, mn[1]); y1 = Math.max(y1, mx[1]); }
  const H = (y1 - y0) / 4;
  const out = [[], [], [], []];
  for (let i = 0; i < N; i++) {
    const [mn, mx] = polyAabb[i];
    for (let k = 0; k < 4; k++) {
      const lo = y0 + k * H, hi = k === 3 ? y1 : y0 + (k + 1) * H;
      if (mn[1] <= hi && mx[1] >= lo) out[k].push(i);
    }
  }
  return out;
}

function buildHeader(version, name, guid) {
  const nameChars = Buffer.alloc((name.length + 1) * 2);
  for (let i = 0; i < name.length; i++) nameChars.writeUInt16LE(name.charCodeAt(i), i * 2);
  const nameEnd = (8 + nameChars.length + 3) & ~3;
  const b = Buffer.alloc(nameEnd + 24 + 56);
  b.write("AIMP", 0, "latin1");
  b.writeUInt32LE(version, 4);
  nameChars.copy(b, 8);
  // zero field (nameEnd), guid (nameEnd+4), one (nameEnd+20) default to 0/0/0
  guid.copy(b, nameEnd + 4);
  b.writeUInt32LE(1, nameEnd + 20);
  return b;
}
function headerTableOffset(name) {
  const len = (8 + (name.length + 1) * 2 + 3) & ~3;
  return len + 24;
}
function donorSlots(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString("latin1", 0, 4) !== "AIMP") throw new Error("donor: not AIMP");
  let p = 8; while (buf.readUInt16LE(p)) p += 2; p += 2; p = (p + 3) & ~3; p += 24;
  const slots = []; for (let i = 0; i < 7; i++) slots.push(Number(buf.readBigUInt64LE(p + i * 8)));
  const sorted = [...new Set(slots)].sort((a, b) => a - b);
  const get = s => { const off = slots[s]; const next = sorted.find(o => o > off) ?? buf.length; return Buffer.from(buf.subarray(off, next)); };
  return [get(0), get(1), get(2)];
}

// ---------------------------------------------------------------- CLI
function parseArgs(argv) {
  const o = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined) throw new Error("missing value for " + a); return v; };
    if (a === "--obj") o.obj = val();
    else if (a === "--out") o.outDir = val();
    else if (a === "--stem") o.stem = val();
    else if (a === "--donor-dir") o.donorDir = val();
    else if (a === "--donor-em") o.donorEm = val();
    else if (a === "--donor-emzako") o.donorEmzako = val();
    else if (a === "--donor-ot") o.donorOt = val();
    else if (a === "--slope") o.slopeDeg = parseFloat(val());
    else if (a === "--water") o.waterY = parseFloat(val());
    else if (a === "--margin") o.margin = parseFloat(val());
    else if (a === "--eps") o.eps = parseFloat(val());
    else if (a === "--stats") o.stats = val();
    else if (a === "--selftest") o.selftest = true;
    else throw new Error("unknown argument " + a);
  }
  if (o.donorDir) {
    o.donorEm = o.donorEm || path.join(o.donorDir, "m21_em_aimap_navimesh.ainvm.14");
    o.donorEmzako = o.donorEmzako || path.join(o.donorDir, "m21_emzako_aimap_navimesh.ainvm.14");
    o.donorOt = o.donorOt || path.join(o.donorDir, "m21_ot_aimap_navimesh.ainvm.14");
  }
  return o;
}

// Generate a tiny inline terrain (100x100 m, 4x4 cells) for the selftest.
function tinyObj() {
  const lines = [];
  const n = 4, x0 = -50, step = 100 / n;
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) lines.push(`v ${x0 + i * step} 0 ${x0 + j * step}`);
  const id = (i, j) => 1 + j * (n + 1) + i;
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    lines.push(`f ${id(i, j)} ${id(i, j + 1)} ${id(i + 1, j)}`);
    lines.push(`f ${id(i + 1, j)} ${id(i, j + 1)} ${id(i + 1, j + 1)}`);
  }
  return lines.join("\n") + "\n";
}

if (process.argv[1] && process.argv[1].endsWith("ainvm-terrain-gen.mjs")) {
  const o = parseArgs(process.argv);
  if (o.selftest) {
    const os = await import("node:os");
    const pathMod = await import("node:path");
    const dir = pathMod.join(os.tmpdir(), `ainvm-terrain-selftest-${process.pid}`);
    fs.mkdirSync(dir, { recursive: true });
    const objPath = dir + "/tiny.obj";
    fs.writeFileSync(objPath, tinyObj());
    // known-bad 1: non-manifold (edge 1-2 is already in the grid, appended three more times)
    fs.writeFileSync(dir + "/nonmanifold.obj", tinyObj() + "f 1 2 6\nf 1 2 7\nf 1 2 8\n");
    // known-bad 2: nothing walkable (all faces vertical)
    fs.writeFileSync(dir + "/vertical.obj", "v 0 0 0\nv 0 10 0\nv 10 0 0\nf 1 2 3\n");
    const base = { outDir: dir, stem: "st", donorDir: o.donorDir || process.env.DONOR_AIMAP_DIR || "" };
    const stats = generate({ ...base, obj: objPath });
    const parse = (await import("./ainvm.mjs")).parse;
    let ok = true;
    for (const out of stats.outputs) {
      const m = parse(fs.readFileSync(out.file));
      const good = m.triBlock.triCount === stats.walkableTriangles && m.triBlock.vertexCount === stats.navVertices && m.polyBlock.polyCount === stats.walkableTriangles;
      if (!good) { ok = false; console.log(`SELFTEST FAIL parse ${out.file}: tri=${m.triBlock.triCount} vc=${m.triBlock.vertexCount} poly=${m.polyBlock.polyCount}`); }
    }
    for (const [label, badObj] of [["nonmanifold", dir + "/nonmanifold.obj"], ["no-walkable", dir + "/vertical.obj"]]) {
      let threw = false, msg = "";
      try { generate({ ...base, obj: badObj }); } catch (e) { threw = true; msg = e.message; }
      if (!threw) { ok = false; console.log(`SELFTEST FAIL: ${label} input was accepted (must fail)`); }
      else console.log(`SELFTEST known-bad ${label}: rejected (${msg})`);
    }
    console.log(`SELFTEST ${ok ? "PASS" : "FAIL"} (tiny terrain: ${stats.sourceTriangles} tris -> ${stats.walkableTriangles} walkable, ${stats.outputs.length} files)`);
    process.exit(ok ? 0 : 1);
  }
  try {
    const stats = generate(o);
    console.log(JSON.stringify({ walkableTriangles: stats.walkableTriangles, navVertices: stats.navVertices, interiorEdges: stats.interiorEdges, boundaryEdges: stats.boundaryEdges, ms: stats.ms, outputs: stats.outputs.map(x => ({ family: x.family, size: x.size, version: x.version })) }, null, 1));
  } catch (e) {
    console.error("ERROR: " + e.message);
    process.exit(1);
  }
}
