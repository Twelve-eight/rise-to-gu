// MHGU MOD v212 -> Rise .mesh.2109148288, built on a Rise host mesh used as a template.
// Facts: MHGU/docs/reference/formats/mod.md, MHRS/docs/formats/mesh-motion.md (P5, LOD/submesh table,
// name table and bone block), .tmp/reports-rds/{lagi-mesh,tail-groups,tail-rise-split,kb-part-break}.md.
// Runs on the player's own extracted files; contains no game data.
//
//   node tools/gu2mesh.mjs <gu.mod> <host.mesh> <bonemap.json> <out.mesh> [--scale=<f>]
//        [--mode=smooth|bone] [--pow=<f>] [--skin=bonemap|host] [--skin-k=<n>] [--skin-max-dist=<m>] [--skin-smooth=<n>]
//        [--drop-groups=<g,g,...>]
//        [--tail-mod=<gu_tail.mod> --tail-host=<host_tail.mesh> --tail-out=<out_tail.mesh>]
//
// What it does:
// - Keeps everything of the host before the vertex-buffer descriptor (skeleton, names, material slot
//   table, bone bbox table) and rewrites LOD 0 in place: u8@128 = 1 LOD (LOD1..4 records stay but are
//   unreachable), u32@132 = real LOD0 submesh count, shadow block detached (u64@32 = 0, bit 0x80 of
//   u32@16 cleared, as the Lagiacrus 2.0 meshes do), header sphere + bbox recomputed from the vertices.
// - Drops GU hidden proxies by mesh drawMode 0x0000 / 0xE4C0 (break-mesh-groups.md C7).
// - Per-monster settings live in the bonemap JSON key `mesh` (see meshConfig): GU -> Rise group map from
//   GU's parts-visibility pairs (XFS emNNN_00.7cd0e77e, break-mesh-groups.md), dropped GU groups, Rise part
//   groups, tail/cap groups, host material slot names, optional constant-UV card drop and cut split.
//   em001: head 2/3 -> 101/201, back 102/10 -> 102/202, wings 6/7 -> 103/203, 4/5 -> 104/204, tail 101 /
//   cap 8 -> 100/200; 0, 1, 120 -> 0; 9 dropped.
// - Group 0: one submesh per material role (GU wing_* -> wing, others -> body). Part groups: one body
//   submesh each (the host's part records hold one). Exact duplicate triangles inside a Rise group are
//   removed. Slots are resolved by name through the u16@96 slot -> name table.
// - Pose: default "smooth" = inverse-distance^pow blend of the per-bone frames G_k (independent of skin
//   weights, so neighbours move together); "bone" = the skin-weight blend sum_k w_k G_k. G_k rotates the
//   GU bone direction onto the direction between the mapped Rise anchors and lands the scaled GU bone
//   origin on its anchor. Tail bones (bonemap tailChain) are anchored by arc length on the full Rise
//   tail polyline, so Rise Tail_01 is used.
// - Skin: GU bone -> Rise bone -> palette slot (nearest palette ancestor), at most 4 influences. The
//   tail share of a vertex's weight is re-spread over the Rise tail chain by a tent kernel at the
//   vertex's arc position (position-only, so seams agree).
//   --skin=host (or bonemap `skin: "host"`): instead, every posed vertex copies the blended palette weights
//   of its k (default 4) nearest host vertices in the same Rise group, so helper bones the bonemap has no
//   row for (Arm_00_S, Head_01, Film_*, Blade_*) drive it as they drive the host (hostSkinner).
// - Optional severed prop (--tail-*): posed GU group 101 + cap 8, moved into the Rise prop frame (vanilla
//   main group 100 vs prop LOD0 bbox centres) and bound rigidly to the prop host's palette slot 0 (Cog).
//   The GU tail file is only fitted to group 101 as a check.
// - Positions are GU centimetres times --scale (else bonemap `scale`, else Rise / GU head-to-last-bonemap-row
//   length). Smooth-mode pow: --pow, else bonemap `pow`, else 2.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { readMod, vertexPosition, meshTriangles } =
  await import(pathToFileURL(path.resolve(HERE, '../../MHGU/tools/mhgu/mod.mjs')).href);

// Per-format skin/normal/uv layout (offsets in the GU vertex record). See mod.md "蒙皮字段".
//   bones: [offset, kind, count]; w0: s16 at +6 / 32767; rest: how the other weights are stored.
const LAYOUT = {
  0x14d40022: { bones: [16, 'u8', 4], rest: 'f16x2@24', normal: ['s8', 8], tangent: 12, uv: 20 }, // IASkinTB4wt
  0x64593025: { bones: [16, 'u8', 4], rest: 'f16x2@24', normal: ['s8', 8], tangent: 12, uv: 20 }, // IASkinTBNLA4wt
  0xc31f201d: { bones: [20, 'f16', 2], rest: '1-w0', normal: ['s8', 8], tangent: 12, uv: 16 },    // IASkinTB2wt
  0xb3921020: { bones: [16, 'f16', 2], rest: '1-w0', normal: ['s8', 8], tangent: 12, uv: 20 },    // IASkinTBNLA2wt
  0xa8fab018: { bones: [6, 'u8', 1], rest: 'one', normal: ['s8', 8], tangent: 12, uv: 16 },       // IASkinTB1wt
  0xd877801b: { bones: [6, 'u8', 1], rest: 'one', normal: ['s8', 8], tangent: 12, uv: 16 },       // IASkinTBNLA1wt
  0xdb7da014: { bones: [12, 'u16', 2], rest: '1-w0', normal: ['u1010', 8], tangent: null, uv: null }, // IASkinBridge2wt: 2 x u16 @+12/+14 (byte +13 always 0; 2026-10-26)
  0x0cb68015: { bones: [8, 'u8', 4], rest: 'u8x4@12', normal: ['u1010', 16], tangent: null, uv: null }, // IASkinBridge4wt
  // em072 (2026-10-27, G:/tmp/meshport-em072/fmt.mjs over all 12 meshes using them: weight sums 1, bone ids < 56,
  // unit normals, tangent w +-127, uv in [0,1]): same skin fields as the formats above plus a second UV set
  // (equal to UV0 on every sampled mesh) and a constant colour 6d6d6dff.
  0xcc510026: { bones: [16, 'u8', 4], rest: 'f16x2@24', normal: ['s8', 8], tangent: 12, uv: 20 }, // 4wt, stride 44
  0x1b9a2021: { bones: [16, 'f16', 2], rest: '1-w0', normal: ['s8', 8], tangent: 12, uv: 20 },    // 2wt, stride 40
  0x707fb01c: { bones: [6, 'u8', 1], rest: 'one', normal: ['s8', 8], tangent: 12, uv: 16 },       // 1wt, stride 36
  // em042/em077 (2026-10-27, MeshEm042/MeshEm077 + Main recheck): stride 12, rigid 1wt, bone array index at +6 as
  // u16 (+7 always 0), u1010 normal at +8 (unit on every vertex), no tangent/UV. Small claw/jaw/wing-tip meshes.
  0xb0983013: { bones: [6, 'u16', 1], rest: 'one', normal: ['u1010', 8], tangent: null, uv: null },
  // em071 (2026-10-27, MeshEm071 + Main recheck on all vertices: bones in range, unit normals, uv in [0,1]):
  // 2wt / 4wt variants with a constant colour 6d6d6dff after the UV.
  0xa013501f: { bones: [20, 'f16', 2], rest: '1-w0', normal: ['s8', 8], tangent: 12, uv: 16 },    // 2wt, stride 28
  0x77d87024: { bones: [16, 'u8', 4], rest: 'f16x2@24', normal: ['s8', 8], tangent: 12, uv: 20 }, // 4wt, stride 32
  // 2026-10-27 batch (OpusGuFormats, .tmp/reports-opus/gu-vertex-formats-2.md): every field checked over all
  // vertices of all 116 meshes (bone ids < bone count, weight sums 1, unit normals, tangent w +-127, UV0 in [0,1],
  // position inside the header bbox). 0xbb424027 carries 5 and 0xa320c016 8 influences; skin() keeps the top slots.
  0xda55a023: { bones: [16, 'u8', 4], rest: 'f16x2@24', normal: ['s8', 8], tangent: 12, uv: 20 },    // 4wt + uv2@28, stride 32
  0xbb424027: { bones: [16, 'u8', 5], rest: 'w0+u8x4@12', normal: ['s8', 8], tangent: 32, uv: 24 },  // 5wt, stride 36
  0xcbf6c01a: { bones: [6, 'u16', 1], rest: 'one', normal: ['s8', 8], tangent: 12, uv: 16 },         // 1wt, colour@20, stride 24
  0x0d9e801e: { bones: [20, 'f16', 2], rest: '1-w0', normal: ['s8', 8], tangent: 12, uv: 16 },       // 2wt + uv2@24, stride 28
  0x667b1019: { bones: [6, 'u16', 1], rest: 'one', normal: ['s8', 8], tangent: 12, uv: 16 },         // 1wt + uv2@20, stride 24
  0xa320c016: { bones: [8, 'u8', 8], rest: 'u8x8@16', normal: ['u1010', 24], tangent: null, uv: null }, // 8wt bridge, stride 28
  // Boneless side-MOD formats (f32 position, FLOAT_POSITION in mod.mjs). 0xa7d7d03a UV ranges -3.5..4.5 (tiling [I]).
  0xa7d7d03a: { bones: null, rest: 'one', normal: ['u1010', 12], tangent: null, uv: 16 },            // stride 20
  0xd829702c: { bones: null, rest: 'one', normal: ['s8', 12], tangent: 16, uv: 20 },                 // stride 24
  0x49b4f02d: { bones: null, rest: 'one', normal: ['s8', 12], tangent: 16, uv: 20 },                 // colour@24, stride 28
};

const half = h => {
  const e = (h >> 10) & 31, m = h & 1023, s = h >> 15 ? -1 : 1;
  return s * (e ? 2 ** (e - 15) * (1 + m / 1024) : m / 16777216);
};
const toHalf = f => { // f32 -> f16 bits (round to nearest, no NaN handling needed for UVs)
  const b = Buffer.alloc(4); b.writeFloatLE(f);
  const x = b.readUInt32LE(0), s = (x >>> 16) & 0x8000, e = ((x >>> 23) & 0xff) - 127 + 15, m = x & 0x7fffff;
  if (e <= 0) return s;
  if (e >= 31) return s | 0x7c00;
  return s | (e << 10) | ((m + 0x1000) >> 13);
};
const snorm8 = v => Math.max(-127, Math.min(127, Math.round(v * 127)));

function guSkin(buf, mod, mesh, v) {
  const L = LAYOUT[mesh.format];
  if (!L) throw new Error(`GU vertex format ${mesh.format.toString(16)} has no layout`);
  const o = mod.header.vertexOffset + mesh.vertexBase + v * mesh.stride;
  // bones: null = boneless side-MOD formats (tail/head/rocket props, f32 position); rigid to bone 0 of the prop.
  const [bo, kind, n] = L.bones ?? [0, 'none', 0];
  const bones = L.bones == null ? [0] : [...Array(n)].map((_, k) => kind === 'u8' ? buf[o + bo + k] : kind === 'u16' ? buf.readUInt16LE(o + bo + 2 * k) : half(buf.readUInt16LE(o + bo + 2 * k)));
  let w;
  if (L.rest === 'one') w = [1];
  else if (L.rest === 'u8x4@12') w = [0, 1, 2, 3].map(k => buf[o + 12 + k] / 255);
  else if (L.rest === 'u8x8@16') w = [...Array(8)].map((_, k) => buf[o + 16 + k] / 255);
  else if (L.rest === 'w0+u8x4@12') w = [buf.readInt16LE(o + 6) / 32767, ...[0, 1, 2, 3].map(k => buf[o + 12 + k] / 255)];
  else {
    const w0 = buf.readInt16LE(o + 6) / 32767;
    if (L.rest === '1-w0') w = [w0, 1 - w0];
    else { const w1 = half(buf.readUInt16LE(o + 24)), w2 = half(buf.readUInt16LE(o + 26)); w = [w0, w1, w2, 1 - w0 - w1 - w2]; }
  }
  let normal;
  if (L.normal[0] === 's8') normal = [0, 1, 2].map(k => buf.readInt8(o + L.normal[1] + k) / 127);
  else { const u = buf.readUInt32LE(o + L.normal[1]); normal = [0, 10, 20].map(s => ((u >>> s) & 1023) / 511.5 - 1); }
  const tangent = L.tangent == null ? null : [0, 1, 2, 3].map(k => buf.readInt8(o + L.tangent + k));
  const uv = L.uv == null ? [0, 0] : [half(buf.readUInt16LE(o + L.uv)), half(buf.readUInt16LE(o + L.uv + 2))];
  return { bones, weights: w, normal, tangent, uv, hasUV: L.uv != null };
}

// Any unit vector perpendicular to n (used when the GU format stores no tangent).
function perpendicular(n) {
  const a = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const t = [a[1] * n[2] - a[2] * n[1], a[2] * n[0] - a[0] * n[2], a[0] * n[1] - a[1] * n[0]];
  const l = Math.hypot(...t) || 1;
  return t.map(x => x / l);
}

// Laplacian smoothing of the skin over ALL pieces at once: each pass replaces every vertex's palette-weight
// vector by the mean of itself and its triangle neighbours; vertices at the same position (any piece, any Rise
// group) count as neighbours. After the passes every weld group (same position) gets one shared vector, the
// mean of its members, so seams between pieces cannot open (live 2026-10-29 v4: per-piece smoothing left 628
// weld groups with different weights and the mesh broke into pieces in game). Keeps the 4 largest influences.
// Positions, UVs and normals are untouched.
// `regionOf(v)` (optional) returns a key per vertex (its dominant bonemap region); only triangle neighbours with
// the same key are averaged, so smoothing never carries jaw weights across the mouth seam (live 2026-10-29:
// unguarded smoothing put 104 vertices on both Chin and Head). Weld neighbours are always averaged.
function smoothSkin(pieces, passes, regionOf) {
  const all = pieces.flatMap(p => p.verts), n = all.length, nb = [...Array(n)].map(() => new Set());
  const reg = regionOf ? all.map(regionOf) : null, same = (a, b) => !reg || reg[a] === reg[b];
  let o = 0;
  for (const p of pieces) {
    for (const t of p.tris) for (const a of t) for (const b of t) if (a !== b && same(o + a, o + b)) nb[o + a].add(o + b);
    o += p.verts.length;
  }
  const byPos = new Map();
  all.forEach((v, i) => { const k = v.pos.map(x => x.toFixed(5)).join(); (byPos.get(k) ?? byPos.set(k, []).get(k)).push(i); });
  const welds = [...byPos.values()].filter(l => l.length > 1);
  for (const l of welds) for (const a of l) for (const b of l) if (a !== b) nb[a].add(b);
  let W = all.map(v => { const m = new Map(); v.slots.forEach((s, j) => { if (v.q[j]) m.set(s, (m.get(s) ?? 0) + v.q[j] / 255); }); return m; });
  const mean = ids => { const acc = new Map(); for (const j of ids) for (const [s, x] of W[j]) acc.set(s, (acc.get(s) ?? 0) + x); for (const [s, x] of acc) acc.set(s, x / ids.length); return acc; };
  for (let it = 0; it < passes; it++) W = W.map((m, i) => mean([i, ...nb[i]]));
  // top-4 + renormalise first, then share one result per weld group so the quantised bytes are identical
  const top4 = m => { const pairs = [...m].sort((a, b) => b[1] - a[1]).slice(0, 4), sum = pairs.reduce((a, b) => a + b[1], 0); return new Map(pairs.map(([s, x]) => [s, x / sum])); };
  W = W.map(top4);
  for (const l of welds) { const m = top4(mean(l)); for (const i of l) W[i] = m; }
  const out = W.map(m => { const pairs = [...m]; return { slots: pairs.map(p => p[0]), q: quantiseWeights(pairs.map(p => p[1])) }; });
  o = 0;
  for (const p of pieces) { p.verts = p.verts.map((v, i) => ({ ...v, ...out[o + i] })); o += p.verts.length; }
}

// Largest-remainder rounding of weights to u8 that sum to exactly 255.
function quantiseWeights(w) {
  const raw = w.map(x => Math.max(0, x) * 255), q = raw.map(Math.floor);
  let left = 255 - q.reduce((a, b) => a + b, 0);
  raw.map((x, i) => [x - q[i], i]).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left > 0) { q[i]++; left--; } });
  return q;
}

const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len3 = a => Math.hypot(a[0], a[1], a[2]);
const unit3 = a => { const l = len3(a) || 1; return a.map(x => x / l); };
const mulV = (M, v) => [0, 1, 2].map(r => M[r][0] * v[0] + M[r][1] * v[1] + M[r][2] * v[2]);
const I3 = () => [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
const centroid = ps => [0, 1, 2].map(k => ps.reduce((s, p) => s + p[k], 0) / ps.length);
const bbox = ps => [0, 1, 2].reduce((b, k) => {
  b[0][k] = Math.min(...ps.map(p => p[k])); b[1][k] = Math.max(...ps.map(p => p[k])); return b;
}, [[0, 0, 0], [0, 0, 0]]);
const bboxCentre = ps => { const [lo, hi] = bbox(ps); return lo.map((x, k) => (x + hi[k]) / 2); };

// Minimal rotation taking unit a onto unit b (Rodrigues; antiparallel -> 180 deg about a perpendicular).
function alignRot(a, b) {
  const la = len3(a), lb = len3(b);
  if (la < 1e-9 || lb < 1e-9) return I3();
  const A = a.map(x => x / la), B = b.map(x => x / lb);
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

// Rise host tables. Name table: u64@120 -> u64 string offsets; material slot s -> name-table index
// u16@(u64@96 + 2s) (lagi-mesh.md C10); bone i -> name-table index materialCount + i. LOD0 groups are
// walked from the LOD header (u64@24); a group's vertex base is the running sum of vertex counts.
export function hostInfo(host) {
  const u64 = o => Number(host.readBigUInt64LE(o));
  const nameTable = u64(120), materialCount = host[129];
  const nameAt = i => { const p = u64(nameTable + 8 * i); return host.toString('latin1', p, host.indexOf(0, p)); };
  const materials = [...Array(materialCount)].map((_, s) => nameAt(host.readUInt16LE(u64(96) + 2 * s)));
  const hasMaterial = name => materials.includes(name);
  const slotByName = name => {
    const s = materials.indexOf(name);
    if (s < 0) throw new Error(`host has no material slot named ${name} (slots: ${materials.join(', ')})`);
    return s;
  };
  const BB = u64(48), boneCount = host.readUInt32LE(BB), paletteSize = host.readUInt32LE(BB + 4);
  const hier = u64(BB + 16), world = u64(BB + 32);
  const boneNames = [...Array(boneCount)].map((_, i) => nameAt(materialCount + i));
  const riseIndex = new Map(boneNames.map((n, i) => [n, i]));
  const parent = i => host.readInt16LE(hier + 16 * i + 2);
  const palette = [...Array(paletteSize)].map((_, s) => host.readUInt16LE(BB + 48 + 2 * s));
  const slotOf = new Map(palette.map((b, s) => [b, s]));
  const paletteSlot = i => {
    let b = i;
    while (b >= 0 && !slotOf.has(b)) b = parent(b);
    if (b < 0) throw new Error(`Rise bone ${i} has no palette ancestor`);
    return slotOf.get(b);
  };
  const boneT = i => [0, 1, 2].map(k => host.readFloatLE(world + 64 * i + 48 + 4 * k));
  const lodHeader = u64(24), lod0 = u64(u64(lodHeader + 56)), groupArray = u64(lod0 + 8);
  const groups = [];
  for (let j = 0, base = 0; j < host[lod0]; j++) {
    const addr = u64(groupArray + 8 * j), vertexCount = host.readUInt32LE(addr + 8);
    groups.push({ addr, id: host[addr], capacity: host[addr + 1], vertexBase: base, vertexCount, slot: host.readUInt32LE(addr + 16) });
    base += vertexCount;
  }
  const VB = u64(80), D = u64(VB + 8);
  const positions = g => [...Array(g.vertexCount)].map((_, i) =>
    [0, 1, 2].map(k => host.readFloatLE(D + 12 * (g.vertexBase + i) + 4 * k)));
  // Skin stream (element type 4, stride 16): 8 palette-slot bytes then 8 u8 weights (writeMesh writes the same).
  const E = u64(VB), elementCount = host.readUInt16LE(VB + 40);
  let skinOff = -1, skinStride = 0;
  for (let t = 0; t < elementCount; t++) if (host.readUInt16LE(E + 8 * t) === 4) { skinStride = host.readUInt16LE(E + 8 * t + 2); skinOff = host.readUInt32LE(E + 8 * t + 4); }
  const skinAt = v => {
    if (skinOff < 0 || skinStride < 16) throw new Error('host mesh has no 16-byte skin stream');
    const b = D + skinOff + skinStride * v, out = [];
    for (let k = 0; k < 8; k++) { const w = host[b + 8 + k]; if (w) out.push([host[b + k], w / 255]); }
    return out;
  };
  return { materials, hasMaterial, slotByName, boneNames, riseIndex, paletteSize, palette, paletteSlot, boneT,
    lodHeader, lod0, groupArray, groups, VB, positions, skinAt, parent };
}

// GU -> Rise rig: scale, rebind frames G_k, pose (smooth or bone blend) and Rise skinning.
// G_k(s * p) = R_k * s * (p - Tgu_k) + anchor_k, R_k = minimal rotation of the GU bone direction (bone ->
// first child, parent -> bone for leaves) onto the direction between the mapped anchors; GU bind
// rotations are identity (43/43). Anchors are the mapped Rise bone origins, except for the GU tail chain
// (bonemap tailChain): GU tail bone j sits at arc length scale * arcGU(j) on the Rise polyline
// Tail_00..Tail_06, so all seven Rise bones are covered and the GU tail keeps its own proportions.
export function makeRig(mod, guBuf, H, boneMap, opts = {}) {
  const guN = mod.header.boneCount;
  if (boneMap.guToRise.length !== guN) throw new Error(`bonemap has ${boneMap.guToRise.length} rows, GU model has ${guN} bones`);
  const guToRise = boneMap.guToRise.map((name, g) => {
    if (!H.riseIndex.has(name)) throw new Error(`bonemap row ${g}: Rise bone ${name} not in host`);
    return H.riseIndex.get(name);
  });
  const guBase = mod.header.boneOffset + 24 * guN, T = [];
  const guT = i => T[i] ??= (mod.bones[i].parent === 255 ? [0, 0, 0]
    : guT(mod.bones[i].parent).map((x, k) => x + guBuf.readFloatLE(guBase + 64 * i + 48 + 4 * k)));
  const riseT = guToRise.map(H.boneT);

  // Scale: --scale, else bonemap `meshScale`, else bonemap `scale`, else Rise / GU head-to-last-row length.
  // The default misjudges monsters whose GU and Rise tails differ in length (em060 +7%, em062 +13%), so
  // per-monster bonemaps record the measured bone-length ratio in `scale`. `meshScale` exists because the motion side
  // reads `scale` as METRES PER GU UNIT (retarget-x.mjs:366, ~0.002..0.05 for every bonemap) while this builder reads
  // it as a centimetre-preserving bone-length ratio (~0.9): em021/em065 carried 0.9 for this builder's sake and that
  // value made the retarget lift the body 300 m (2026-11-09), so the two consumers now have one field each.
  let scale = opts.scale ?? boneMap.meshScale ?? boneMap.scale;
  if (!scale) {
    const head = boneMap.guToRise.indexOf('Head_00'), tip = guN - 1;
    scale = len3(sub3(riseT[head], riseT[tip])) / len3(sub3(guT(head), guT(tip)));
  }

  let chain = null;
  const tailSet = new Set();
  if (boneMap.tailChain) {
    const tc = boneMap.tailChain;
    const ids = tc.rise.map(n => {
      if (!H.riseIndex.has(n)) throw new Error(`tailChain: Rise bone ${n} not in host`);
      return H.riseIndex.get(n);
    });
    const P = ids.map(H.boneT), A = [0];
    for (let i = 1; i < P.length; i++) A.push(A[i - 1] + len3(sub3(P[i], P[i - 1])));
    const last = P.length - 2;
    const seg = a => { let i = 0; while (i < last && a > A[i + 1]) i++; return i; };
    // point at arc a; past the last bone the end segment is extended
    const at = a => { const i = seg(a), d = sub3(P[i + 1], P[i]), f = (a - A[i]) / (A[i + 1] - A[i]); return P[i].map((x, k) => x + d[k] * f); };
    // arc position of the closest point on the polyline (end segments extended)
    const project = x => {
      let best = Infinity, arc = 0;
      for (let i = 0; i <= last; i++) {
        const d = sub3(P[i + 1], P[i]), l2 = dot3(d, d);
        let t = dot3(sub3(x, P[i]), d) / l2;
        if (i > 0) t = Math.max(t, 0);
        if (i < last) t = Math.min(t, 1);
        const e = len3(sub3(x, P[i].map((y, k) => y + d[k] * t)));
        if (e < best) { best = e; arc = A[i] + t * Math.sqrt(l2); }
      }
      return arc;
    };
    let ag = 0;
    tc.gu.forEach((g, j) => {
      if (j) ag += len3(sub3(guT(g), guT(tc.gu[j - 1])));
      riseT[g] = at(scale * ag);
      tailSet.add(g);
    });
    chain = { ids, A, project, h: opts.tailKernel ?? 1.5 * A[A.length - 1] / (A.length - 1),
      anchorArcs: tc.gu.map(g => project(riseT[g])), anchors: tc.gu.map(g => riseT[g]) };
  }

  const guChild = Array(guN).fill(-1);
  mod.bones.forEach((b, i) => { if (b.parent !== 255 && guChild[b.parent] < 0) guChild[b.parent] = i; });
  const guDir = i => guChild[i] >= 0 ? sub3(guT(guChild[i]), guT(i))
    : mod.bones[i].parent !== 255 ? sub3(guT(i), guT(mod.bones[i].parent)) : null;
  const risePairDir = g => {
    if (guChild[g] >= 0) return sub3(riseT[guChild[g]], riseT[g]);
    const pi = mod.bones[g].parent;
    return pi !== 255 ? sub3(riseT[g], riseT[pi]) : null;
  };
  const G = guToRise.map((_, g) => {
    const gd = guDir(g), rd = risePairDir(g);
    return { R: gd && rd ? alignRot(gd, rd) : I3(), t: riseT[g] };
  });

  // Frame weights. smooth: inverse-distance^pow over every GU bone origin (scaled distance + eps),
  // independent of skin weights (wing-root stretch 710 -> 53 edges, DEVLOG 2026-10-25, pow 2).
  // bone: the vertex's own GU skin weights.
  const mode = opts.mode ?? boneMap.mode ?? 'smooth', pow = opts.pow ?? boneMap.pow ?? 2, eps = opts.eps ?? 0.05;
  if (mode !== 'smooth' && mode !== 'bone') throw new Error(`unknown mode ${mode} (smooth|bone)`);
  const frameWeights = (p, s) => {
    if (mode === 'smooth') return [...Array(guN)].map((_, k) => [k, 1 / Math.pow(len3(sub3(p, guT(k))) * scale + eps, pow)]);
    const fw = s.bones.map((b, k) => [b, s.weights[k]]).filter(x => x[1] > 0);
    return fw.length ? fw : [[s.bones[0], 1]];
  };
  const pose = (p, fw) => {
    const q = [0, 0, 0]; let ws = 0;
    for (const [b, w] of fw) {
      const y = mulV(G[b].R, sub3(p, guT(b)).map(x => x * scale));
      for (let j = 0; j < 3; j++) q[j] += w * (y[j] + G[b].t[j]);
      ws += w;
    }
    return q.map(x => x / ws);
  };
  const poseDir = (n, fw) => {
    const o = [0, 0, 0];
    for (const [b, w] of fw) { const y = mulV(G[b].R, n); for (let j = 0; j < 3; j++) o[j] += w * y[j]; }
    return unit3(o);
  };

  // Rise bone weights -> palette slots (nearest palette ancestor), top 4, u8 summing to 255.
  const toSlots = w => {
    const slots = new Map();
    for (const [r, x] of w) { const s = H.paletteSlot(r); slots.set(s, (slots.get(s) ?? 0) + x); }
    const pairs = [...slots].sort((a, b) => b[1] - a[1]).slice(0, 4), sum = pairs.reduce((a, b) => a + b[1], 0);
    return { slots: pairs.map(p => p[0]), q: quantiseWeights(pairs.map(p => p[1] / sum)) };
  };
  // Tail share tw spread over the Rise chain by a tent kernel of half-width h at arc t (max 4 bones).
  const tailWeights = (w, tw, t) => {
    let k = chain.ids.map((id, i) => [id, Math.max(0, 1 - Math.abs(t - chain.A[i]) / chain.h)]).filter(x => x[1] > 0);
    if (!k.length) k = [[t < 0 ? chain.ids[0] : chain.ids[chain.ids.length - 1], 1]];
    k = k.sort((a, b) => b[1] - a[1]).slice(0, 4);
    const sum = k.reduce((a, b) => a + b[1], 0);
    for (const [id, x] of k) w.set(id, (w.get(id) ?? 0) + tw * x / sum);
  };
  const skin = (s, posed) => {
    const w = new Map(); let tw = 0;
    s.bones.forEach((b, k) => {
      const x = s.weights[k];
      if (!(x > 0)) return;
      if (!Number.isInteger(b) || b >= guN) throw new Error(`GU bone id ${b} out of range`);
      if (tailSet.has(b)) tw += x;
      else w.set(guToRise[b], (w.get(guToRise[b]) ?? 0) + x);
    });
    if (tw > 0) tailWeights(w, tw, chain.project(posed));
    if (!w.size) w.set(guToRise[s.bones[0]], 1);
    return toSlots(w);
  };
  return { guN, guT, scale, chain, mode, frameWeights, pose, poseDir, skin, G };
}

// Skin transfer from the host mesh (opts.skin = 'host'): each posed vertex takes the palette-slot weights of
// nearby host vertices (inverse-distance^2 blend), so it follows the helper bones the host animation drives
// (Arm_00_S, Head_01, Film_*), not only the bonemap rows. Search set: the host vertices of the same Rise group
// (part groups use their own intact/broken copy), with group 0 as the fallback; a 3D grid of `cell` metres.
// Region guard (live 2026-10-29: pure nearest-vertex transfer glued the jaw shut and stretched the wing tips):
// every bone is reduced to its nearest bonemap-mapped ancestor (opts.mapped, Rise bone ids). A host influence is
// accepted only if its reduced bone is one of the vertex's own reduced bonemap bones, so a Head_00 vertex takes
// Head_01 but never Chin_00 (mapped itself), and a finger vertex never takes a neighbouring finger's film. Host
// vertices with no accepted influence are skipped; if fewer than k remain within `maxDist` metres the vertex keeps
// its bonemap skin (stats.kept).
export function hostSkinner(H, opts = {}) {
  const k = opts.k ?? 4, cell = opts.cell ?? 0.25, maxDist = opts.maxDist ?? 0.6;
  const sets = new Map();
  for (const g of H.groups) {
    const P = H.positions(g), grid = new Map();
    P.forEach((p, i) => {
      const key = p.map(x => Math.floor(x / cell)).join();
      (grid.get(key) ?? grid.set(key, []).get(key)).push(i);
    });
    sets.set(g.id, { g, P, grid });
  }
  const mapped = opts.mapped;
  if (!(mapped instanceof Set) || !mapped.size) throw new Error('hostSkinner needs opts.mapped (Set of Rise bone ids)');
  const boneOfSlot = s => H.palette[s], red = new Map();
  const reduce = b => { if (red.has(b)) return red.get(b); let x = b; while (x >= 0 && !mapped.has(x)) x = H.parent(x); red.set(b, x); return x; };
  const under = (b, roots) => roots.has(reduce(b));
  // Host candidates whose accepted influences are non-empty, nearest first, within maxDist (Infinity = no limit).
  // Region-filtered host vertices are cached per (group, roots) key, then scanned linearly (a few thousand each).
  const regionCache = new Map();
  const region = (set, roots) => {
    const key = set.g.id + ':' + [...roots].sort((a, b) => a - b).join(',');
    let r = regionCache.get(key);
    if (!r) {
      r = [];
      set.P.forEach((q, i) => {
        const inf = H.skinAt(set.g.vertexBase + i).filter(([s]) => under(boneOfSlot(s), roots));
        if (inf.length) r.push([q, inf]);
      });
      regionCache.set(key, r);
    }
    return r;
  };
  const near = (set, p, roots) => {
    const best = [];
    for (const [q, inf] of region(set, roots)) {
      const d = len3(sub3(p, q));
      if (d > maxDist) continue;
      if (best.length < k) { best.push([d, inf]); best.sort((a, b) => a[0] - b[0]); }
      else if (d < best[k - 1][0]) { best[k - 1] = [d, inf]; best.sort((a, b) => a[0] - b[0]); }
    }
    return best.map(([d, inf]) => [null, d, inf]);
  };
  const stats = { vertices: 0, transferred: 0, kept: 0, maxDist: 0, sumDist: 0 };
  // own = { slots, q } from the bonemap skin; returns the transferred skin or `own` unchanged.
  const skin = (pos, riseGroup, own) => {
    stats.vertices++;
    const roots = new Set(own.slots.map(s => reduce(boneOfSlot(s))));
    const set = sets.get(riseGroup) ?? sets.get(0);
    let nn = near(set, pos, roots);
    if (nn.length < k && set !== sets.get(0)) { const n0 = near(sets.get(0), pos, roots); if (n0.length >= k) nn = n0; }
    if (nn.length < k) { stats.kept++; return own; }
    stats.transferred++; stats.maxDist = Math.max(stats.maxDist, nn[0][1]); stats.sumDist += nn[0][1];
    const acc = new Map();
    for (const [, d, inf] of nn) {
      const w = 1 / (d * d + 1e-6), sum = inf.reduce((a, b) => a + b[1], 0);
      for (const [slot, x] of inf) acc.set(slot, (acc.get(slot) ?? 0) + w * x / sum);
    }
    const pairs = [...acc].sort((a, b) => b[1] - a[1]).slice(0, 4), sum = pairs.reduce((a, b) => a + b[1], 0);
    return { slots: pairs.map(p => p[0]), q: quantiseWeights(pairs.map(p => p[1] / sum)) };
  };
  return { skin, stats };
}

// GU hidden proxies (break-mesh-groups.md C7): mesh record u16@0 drawMode 0x0000 or 0xE4C0 (m29..m34,
// m36..m41: eye material, no UV / one constant UV). 0xEFFF and 0x0020 both draw.
const MESH_RECORD = 48, HIDDEN_DRAW = new Set([0x0000, 0xe4c0]);
const drawMode = (guBuf, mod, i) => guBuf.readUInt16LE(mod.header.meshOffset + MESH_RECORD * i);

// Posed, skinned copy of one GU mesh: { verts, tris } with verts { pos, src, uv, normal, tangent, fw, slots, q }.
function gatherMesh(guBuf, mod, mesh, rig) {
  const local = new Map(), verts = [];
  for (let v = mesh.minIndex; v <= mesh.maxIndex; v++) {
    local.set(v, verts.length);
    const s = guSkin(guBuf, mod, mesh, v), src = vertexPosition(guBuf, mod, mesh, v);
    const fw = rig.frameWeights(src, s), pos = rig.pose(src, fw);
    verts.push({ pos, src, s, uv: s.uv, normal: s.normal, tangent: s.tangent, dir: n => rig.poseDir(n, fw), ...rig.skin(s, pos) });
  }
  return { verts, tris: meshTriangles(guBuf, mod, mesh).map(t => t.map(v => local.get(v))) };
}

// Writes `parts` = [{ id, subs: [{ slot, verts, tris }] }] into LOD0 of a copy of `host`, reusing the
// host's own group records (matched by id, capacity = the host's submesh count) and its six streams.
export function writeMesh(hostBuf, H, parts) {
  const host = Buffer.from(hostBuf);
  const u64 = o => Number(host.readBigUInt64LE(o));
  // header: 1 LOD, shadow block detached, u32@132 = LOD0 submesh count
  host[H.lodHeader] = 1;
  host.writeBigUInt64LE(0n, 32);
  host.writeUInt32LE(host.readUInt32LE(16) & ~0x80, 16);
  host[H.lod0] = parts.length;
  const verts = [], subRecs = [];
  let indexCursor = 0, submeshes = 0;
  parts.forEach((part, j) => {
    const rec = H.groups.find(g => g.id === part.id);
    if (!rec) throw new Error(`host LOD0 has no group ${part.id}`);
    if (part.subs.length > rec.capacity) throw new Error(`group ${part.id}: ${part.subs.length} submeshes, host record holds ${rec.capacity}`);
    host.writeBigUInt64LE(BigInt(rec.addr), H.groupArray + 8 * j);
    const base = verts.length;
    let aligned = 0;
    part.subs.forEach((sub, k) => {
      const off = verts.length - base;
      for (const v of sub.verts) verts.push(v);
      const n = sub.tris.length * 3, r = rec.addr + 16 + 24 * k;
      host.writeUInt32LE(sub.slot, r); host.writeUInt32LE(n, r + 4);
      host.writeUInt32LE(indexCursor, r + 8); host.writeUInt32LE(base, r + 12);
      host.writeBigUInt64LE(0n, r + 16);
      subRecs.push({ start: indexCursor, tris: sub.tris.map(t => t.map(i => i + off)) });
      indexCursor += n + (n & 1); aligned += n + (n & 1); submeshes++;
    });
    host[rec.addr + 1] = part.subs.length;
    host.writeUInt32LE(verts.length - base, rec.addr + 8);
    host.writeUInt32LE(aligned, rec.addr + 12);
  });
  host.writeUInt32LE(submeshes, 132);
  const vc = verts.length;
  if (vc > 0xffff) throw new Error(`${vc} vertices exceed u16 indices`);

  // header bounds (LOD-0 derived, mesh-bounds.md): sphere centre @136 radius @148, bbox @152/@168
  const [lo, hi] = bbox(verts.map(v => v.pos)), c = lo.map((x, k) => (x + hi[k]) / 2);
  const r = Math.max(...verts.map(v => len3(sub3(v.pos, c))));
  c.forEach((x, k) => host.writeFloatLE(x, 136 + 4 * k)); host.writeFloatLE(r, 148);
  lo.forEach((x, k) => host.writeFloatLE(x, 152 + 4 * k)); hi.forEach((x, k) => host.writeFloatLE(x, 168 + 4 * k));
  host.writeFloatLE(1, 164); host.writeFloatLE(1, 180);

  // Vertex buffer: descriptor (64 B) + six 8 B elements, then streams, then indices.
  const VB = H.VB, E = VB + 64, D = E + 6 * 8;
  const strides = [12, 8, 4, 4, 16, 4];
  const offsets = strides.reduce((acc, s, i) => (acc.push(i ? acc[i - 1] + strides[i - 1] * vc : 0), acc), []);
  const vbytes = offsets[5] + 4 * vc, ibytes = 2 * indexCursor, I = D + vbytes;
  const total = Math.ceil((I + ibytes) / 8) * 8;
  const out = Buffer.alloc(total);
  host.copy(out, 0, 0, VB);
  out.writeBigUInt64LE(BigInt(total), 8);
  out.writeBigUInt64LE(BigInt(E), VB); out.writeBigUInt64LE(BigInt(D), VB + 8); out.writeBigUInt64LE(BigInt(I), VB + 16);
  host.copy(out, VB + 24, VB + 24, VB + 64);
  out.writeUInt32LE(vbytes, VB + 32); out.writeUInt32LE(ibytes, VB + 36);
  out.writeUInt16LE(6, VB + 40); out.writeUInt16LE(6, VB + 42);
  out.writeUInt32LE(ibytes, VB + 44); out.writeInt32LE(-D, VB + 52);
  strides.forEach((s, t) => { out.writeUInt16LE(t, E + 8 * t); out.writeUInt16LE(s, E + 8 * t + 2); out.writeUInt32LE(offsets[t], E + 8 * t + 4); });

  // Smooth normals from the written surface, accumulated per submesh (seams stay split).
  const nAcc = verts.map(() => [0, 0, 0]);
  let g0 = 0;
  for (const part of parts) for (const sub of part.subs) {
    for (const t of sub.tris) {
      const P = t.map(i => verts[g0 + i].pos), f = cross3(sub3(P[1], P[0]), sub3(P[2], P[0]));
      for (const i of t) for (let j = 0; j < 3; j++) nAcc[g0 + i][j] += f[j];
    }
    g0 += sub.verts.length;
  }
  verts.forEach((v, i) => {
    v.pos.forEach((x, k) => out.writeFloatLE(x, D + offsets[0] + 12 * i + 4 * k));
    const n = unit3(len3(nAcc[i]) > 1e-12 ? nAcc[i] : v.normal);
    let t = v.tangent && v.dir ? v.dir(v.tangent.slice(0, 3).map(x => x / 127)) : perpendicular(n);
    const dn = dot3(t, n);
    t = unit3(t.map((x, k) => x - dn * n[k]));
    const nb = D + offsets[1] + 8 * i;
    n.forEach((x, k) => out.writeInt8(snorm8(x), nb + k));
    t.forEach((x, k) => out.writeInt8(snorm8(x), nb + 4 + k));
    out.writeInt8(v.tangent && v.tangent[3] < 0 ? -128 : 127, nb + 7);
    out.writeUInt16LE(toHalf(v.uv[0]), D + offsets[2] + 4 * i); out.writeUInt16LE(toHalf(v.uv[1]), D + offsets[2] + 4 * i + 2);
    // stream 3 (second UV) stays zero
    v.slots.forEach((s, k) => { out[D + offsets[4] + 16 * i + k] = s; out[D + offsets[4] + 16 * i + 8 + k] = v.q[k]; });
    out.writeUInt32LE(0xffffffff, D + offsets[5] + 4 * i);
  });
  for (const s of subRecs) s.tris.flat().forEach((v, k) => out.writeUInt16LE(v, I + 2 * (s.start + k)));
  return { buf: out, vertices: vc, submeshes, indices: indexCursor, bbox: [lo, hi], radius: r };
}

// Concatenate gathered pieces into one submesh body.
function merge(pieces) {
  const verts = [], tris = [];
  for (const p of pieces) { const o = verts.length; verts.push(...p.verts); for (const t of p.tris) tris.push(t.map(i => i + o)); }
  return { verts, tris };
}

// Per-monster mesh config = bonemap JSON key `mesh` (required):
//   materials: { body: <host slot name>, wing: <host slot name> }  GU wing_* -> wing role, others -> body
//   groups: [[guGroup, riseGroup], ...]   GU group -> Rise LOD0 group (from the XFS intact/broken pairs)
//   drop: [guGroup, ...]                  GU groups with no Rise part
//   parts: [riseGroup, ...]               Rise part groups written after group 0, in this order
//   tail: { group, cap, rise }            optional (tailless monsters): GU tail-past-cut group, GU stump cap
//                                         group, Rise tail-tip group
//   propMaterial: <prop host slot name>
//   dropConstantUV: bool                  also drop UV-bearing meshes whose UV is one constant pair (cards)
//   cutSplit: { z, from: [riseGroup] }    move body-material triangles of these Rise groups whose GU
//                                         centroid lies past GU z (toward the tail tip) and inside the GU
//                                         tail group's x range into tail.rise (em002: shell crossing the cut;
//                                         y is not tested so dorsal spikes / belly past the cut move too)
//   dropMaterials: "<regex>"              optional: drop GU meshes whose MOD material name matches (state
//                                         overlays drawn on top of the skin, e.g. em032_04 m51_blood /
//                                         m61_angry_blood / m60_angry_arm, which have no Rise material)
// Rise draws group 0 always and, per part, either the 1xx (intact) or the 2xx (broken) group.
function meshConfig(boneMap) {
  const c = boneMap.mesh;
  if (!c) throw new Error('bonemap has no "mesh" config (materials, groups, drop, parts, tail, propMaterial)');
  return { materials: c.materials, guToRise: new Map(c.groups), drop: new Set(c.drop ?? []), parts: c.parts,
    tail: c.tail, propMaterial: c.propMaterial, dropConstantUV: !!c.dropConstantUV, cutSplit: c.cutSplit ?? null,
    dropMaterials: c.dropMaterials ? new RegExp(c.dropMaterials, 'i') : null, singleSubmesh: !!c.singleSubmesh };
}

// One constant UV over all vertices of a UV-bearing GU mesh (alpha cards, em002-mesh-prep.md C3).
function constantUV(guBuf, mod, m) {
  const L = LAYOUT[m.format];
  if (!L || L.uv == null) return false;
  const first = guSkin(guBuf, mod, m, m.minIndex).uv;
  for (let v = m.minIndex + 1; v <= m.maxIndex; v++) {
    const uv = guSkin(guBuf, mod, m, v).uv;
    if (uv[0] !== first[0] || uv[1] !== first[1]) return false;
  }
  return true;
}
// Position key of a triangle (order-free), used to drop exact duplicates inside one Rise group.
const triKey = (verts, t) => t.map(i => verts[i].pos.map(x => Math.round(x * 1e4)).join()).sort().join('|');

// Shared by the main mesh and the prop: classify GU meshes, pose and skin them.
function gatherAll(guBuf, mod, rig, H, cfg, opts) {
  const drop = new Set([...cfg.drop, ...(opts.dropGroups ?? [])]);
  const kept = [], dropped = [];
  mod.meshes.forEach((m, i) => {
    const why = HIDDEN_DRAW.has(drawMode(guBuf, mod, i)) ? 'hidden drawMode'
      : cfg.dropMaterials && cfg.dropMaterials.test(mod.materials[m.material] ?? '') ? 'dropped material'
      : drop.has(m.group) ? 'no Rise part' : !cfg.guToRise.has(m.group) ? 'unmapped group'
      : cfg.dropConstantUV && constantUV(guBuf, mod, m) ? 'constant UV card' : null;
    (why ? dropped : kept).push({ i, m, why });
  });
  let pieces = kept.map(({ i, m }) => ({ i, m, ...gatherMesh(guBuf, mod, m, rig),
    rise: cfg.guToRise.get(m.group),
    material: /wing/i.test(mod.materials[m.material] ?? '') ? 'wing' : 'body' }));
  let split = null;
  if (cfg.cutSplit) {
    // GU-space x range of the tail group; a body triangle moves when its GU centroid is past z and inside it.
    const [lo, hi] = bbox(pieces.filter(p => p.m.group === cfg.tail.group).flatMap(p => p.verts.map(v => v.src)));
    const from = new Set(cfg.cutSplit.from), z = cfg.cutSplit.z, out = [];
    split = { box: [lo, hi], moved: [] };
    for (const p of pieces) {
      if (!from.has(p.rise) || p.material !== 'body') { out.push(p); continue; }
      const stay = [], move = [];
      for (const t of p.tris) {
        const c = centroid(t.map(k => p.verts[k].src));
        (c[2] < z && c[0] >= lo[0] && c[0] <= hi[0] ? move : stay).push(t);
      }
      if (!move.length) { out.push(p); continue; }
      // both halves keep only the vertices they index (shared seam vertices are duplicated, same skin)
      const compact = tris => {
        const remap = new Map(), verts = [];
        const nt = tris.map(t => t.map(k => { if (!remap.has(k)) { remap.set(k, verts.length); verts.push(p.verts[k]); } return remap.get(k); }));
        return { verts, tris: nt };
      };
      if (stay.length) out.push({ ...p, ...compact(stay) });
      const mv = compact(move);
      out.push({ ...p, ...mv, rise: cfg.tail.rise, splitFrom: p.rise });
      split.moved.push({ mesh: p.i, from: p.rise, tris: move.length, verts: mv.verts.length,
        zMinGU: Math.min(...mv.verts.map(v => v.src[2])) });
    }
    pieces = out;
  }
  return { kept, dropped, pieces, split,
    tailPieces: cfg.tail ? pieces.filter(p => p.m.group === cfg.tail.group || p.splitFrom !== undefined) : [],
    capPieces: cfg.tail ? pieces.filter(p => p.m.group === cfg.tail.cap) : [] };
}

// Rise group 0 keeps one submesh per material (Body, Wing). Part groups hold exactly one submesh in
// the host; GU part geometry is body-atlas textured, so every part group is written as one Body submesh
// (GU 102's wing_l mesh m1/m4 included). Triangles whose three positions repeat an earlier triangle of
// the same Rise group are dropped (GU 120 vs group 0, break-mesh-groups.md C5).
export function buildMesh(guBuf, hostBuf, boneMap, opts = {}) {
  const mod = readMod(guBuf), H = hostInfo(hostBuf), cfg = meshConfig(boneMap);
  const missing = [0, ...cfg.parts].filter(id => !H.groups.some(g => g.id === id));
  if (missing.length) throw new Error(`host LOD0 lacks group records ${missing.join(', ')}`);
  const rig = makeRig(mod, guBuf, H, boneMap, opts);
  const g = gatherAll(guBuf, mod, rig, H, cfg, opts);
  // --skin=host: re-skin every posed vertex from the nearest host vertices of its Rise group (hostSkinner).
  const skinMode = opts.skin ?? boneMap.skin ?? 'bonemap';
  if (skinMode !== 'bonemap' && skinMode !== 'host') throw new Error(`unknown skin mode ${skinMode} (bonemap|host)`);
  let skinStats = null;
  if (skinMode === 'host') {
    const mapped = new Set([...boneMap.guToRise, ...(boneMap.tailChain?.rise ?? [])].map(n => H.riseIndex.get(n)).filter(x => x != null));
    // smoothing barrier: vertices whose dominant bonemap bone sits under a jaw bone (bonemap `skinBarrier`, default
    // the Rise bones named Chin_*/Jaw_*) never average with the rest, so the mouth seam stays a hard split.
    const barrierRoots = new Set((boneMap.skinBarrier ?? H.boneNames.filter(n => /^(Chin|Jaw)_\d+$/.test(n)))
      .map(n => H.riseIndex.get(n)).filter(x => x != null));
    const underBarrier = b => { for (let x = b; x >= 0; x = H.parent(x)) if (barrierRoots.has(x)) return true; return false; };
    const domRegion = v => { let best = 0, j = 0; v.q.forEach((x, i) => { if (x > best) { best = x; j = i; } }); return underBarrier(H.palette[v.slots[j]]) ? 'jaw' : 'body'; };
    const regionByVert = new Map();
    for (const p of g.pieces) for (const v of p.verts) regionByVert.set(v, domRegion(v));
    const hs = hostSkinner(H, { k: opts.skinK, maxDist: opts.skinMaxDist, mapped });
    for (const p of g.pieces) p.verts = p.verts.map(v => { const nv = { ...v, ...hs.skin(v.pos, p.rise, { slots: v.slots, q: v.q }) }; regionByVert.set(nv, regionByVert.get(v)); return nv; });
    skinStats = { ...hs.stats, meanDist: hs.stats.sumDist / Math.max(1, hs.stats.transferred) };
    // --skin-smooth=<n>: n Laplacian passes over the triangle + weld adjacency of all pieces on the palette-weight
    // vectors (live 2026-10-29: per-vertex transfer left hard weight jumps between neighbours -> stretched wing film).
    const passes = opts.skinSmooth ?? 0;
    if (passes > 0) smoothSkin(g.pieces, passes, v => regionByVert.get(v));
    skinStats.smoothPasses = passes; skinStats.barrier = [...barrierRoots].map(b => H.boneNames[b]);
  }
  const parts = [];
  let duplicates = 0;
  for (const id of [0, ...cfg.parts]) {
    // mesh.singleSubmesh: body and wing pieces share one group-0 submesh (hosts whose group 0 record holds a single
    // submesh, e.g. em108 for cross-species Plesioth). Opt-in so existing bonemaps keep byte-identical output.
    const oneSlot = id === 0 && cfg.singleSubmesh;
    const mats = id === 0 && !oneSlot ? ['body', 'wing'] : ['body'];
    const seen = new Set(), subs = [];
    for (const mat of mats) {
      const ps = g.pieces.filter(p => p.rise === id && (id !== 0 || oneSlot || p.material === mat));
      if (!ps.length) continue;
      const sub = merge(ps);
      sub.tris = sub.tris.filter(t => { const k = triKey(sub.verts, t); if (seen.has(k)) { duplicates++; return false; } seen.add(k); return true; });
      subs.push({ slot: H.slotByName(cfg.materials[mat]), ...sub });
    }
    if (subs.length) parts.push({ id, subs });
  }
  const w = writeMesh(hostBuf, H, parts);
  return { ...w, scale: rig.scale, mode: rig.mode, skin: skinMode, skinStats, rig, gather: g, parts, duplicatesRemoved: duplicates, split: g.split,
    hostGroups: H.groups.map(x => x.id),
    groups: parts.map(p => ({ id: p.id, subs: p.subs.map(s => ({ slot: s.slot, material: H.materials[s.slot], verts: s.verts.length, tris: s.tris.length })) })),
    dropped: g.dropped.map(d => ({ mesh: d.i, group: d.m.group, why: d.why })) };
}

// Severed prop: posed GU group 101 (tail) + GU group 8 (m19, stump cap) as one Body submesh, moved into
// the Rise prop frame and bound 100 % to palette slot 0 (Cog). The prop host's Obj_EM_Damage slot stays
// in its material table, unused.
// Prop frame: shift = bboxCentre(vanilla prop LOD0) - bboxCentre(vanilla main group 100), the two copies
// of one piece (tail-rise-split.md section 4: translation-only match).
// The GU tail file (em001_00_tail, same surface as GU group 101 under a translation) is only checked:
// its drawn meshes are fitted to the drawn group-101 meshes by translation (centroid start, then 8
// nearest-neighbour mean-offset iterations) and the residual is reported. It does not feed the geometry.
export function buildTailProp(guBuf, guTailBuf, mainHostBuf, tailHostBuf, boneMap, opts = {}) {
  const mod = readMod(guBuf), tmod = readMod(guTailBuf), cfg = meshConfig(boneMap);
  const HM = hostInfo(mainHostBuf), HT = hostInfo(tailHostBuf);
  const rig = makeRig(mod, guBuf, HM, boneMap, opts);
  const g = gatherAll(guBuf, mod, rig, HM, cfg, opts);
  if (!g.tailPieces.length) throw new Error(`GU model has no drawn group ${cfg.tail.group} meshes`);

  const segSrc = g.tailPieces.filter(p => p.m.group === cfg.tail.group).flatMap(p => p.verts.map(v => v.src));
  const tailSrc = tmod.meshes.flatMap((m, i) => HIDDEN_DRAW.has(drawMode(guTailBuf, tmod, i)) ? []
    : [...Array(m.maxIndex - m.minIndex + 1)].map((_, k) => vertexPosition(guTailBuf, tmod, m, m.minIndex + k)));
  const nearest = q => segSrc.reduce((b, s) => { const d = len3(sub3(s, q)); return d < b.d ? { d, s } : b; }, { d: Infinity, s: null });
  let t = sub3(centroid(segSrc), centroid(tailSrc));
  for (let it = 0; it < 8; it++) {
    const off = tailSrc.map(p => { const q = p.map((x, k) => x + t[k]); return sub3(nearest(q).s, q); });
    t = t.map((x, k) => x + off.reduce((s, o) => s + o[k], 0) / off.length);
  }
  const nn = tailSrc.map(p => nearest(p.map((x, k) => x + t[k])).d).sort((a, b) => a - b);
  const alignment = { translation: t, verts: tailSrc.length, segmentVerts: segSrc.length,
    nnMedian: nn[nn.length >> 1], nnP95: nn[Math.floor(nn.length * 0.95)], nnMax: nn[nn.length - 1] };

  const m100 = HM.groups.find(x => x.id === cfg.tail.rise);
  if (!m100) throw new Error(`main host has no LOD0 group ${cfg.tail.rise}`);
  const shift = sub3(bboxCentre(HT.groups.flatMap(HT.positions)), bboxCentre(HM.positions(m100)));
  const cog = { slots: [0], q: [255] };
  const move = v => ({ ...v, pos: v.pos.map((x, k) => x + shift[k]), ...cog });
  const body = merge([...g.tailPieces, ...g.capPieces].map(p => ({ verts: p.verts.map(move), tris: p.tris })));
  const subs = [{ slot: HT.slotByName(cfg.propMaterial), ...body }];
  const w = writeMesh(tailHostBuf, HT, [{ id: HT.groups[0].id, subs }]);
  return { ...w, alignment, shift, subs: subs.map(s => ({ material: HT.materials[s.slot], verts: s.verts.length, tris: s.tris.length })) };
}

function run(argv) {
  const pos = argv.filter(a => !a.startsWith('--'));
  const opt = name => { const a = argv.find(x => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : undefined; };
  if (pos.length !== 4) {
    console.error('usage: node tools/gu2mesh.mjs <gu.mod> <host.mesh> <bonemap.json> <out.mesh> [--scale=<f>] [--mode=smooth|bone]\n' +
      '       [--pow=<f>] [--skin=bonemap|host] [--skin-k=<n>] [--skin-max-dist=<m>] [--skin-smooth=<n>] [--drop-groups=<g,...>]\n' +
      '       [--tail-mod=<gu_tail.mod> --tail-host=<host_tail.mesh> --tail-out=<out_tail.mesh>]');
    process.exit(2);
  }
  const [gu, hostPath, mapPath, outPath] = pos;
  const opts = {
    scale: opt('scale') ? Number(opt('scale')) : undefined, mode: opt('mode'), pow: opt('pow') ? Number(opt('pow')) : undefined,
    skin: opt('skin'), skinK: opt('skin-k') ? Number(opt('skin-k')) : undefined, skinMaxDist: opt('skin-max-dist') ? Number(opt('skin-max-dist')) : undefined,
    skinSmooth: opt('skin-smooth') ? Number(opt('skin-smooth')) : undefined,
    dropGroups: opt('drop-groups') ? opt('drop-groups').split(',').map(Number) : [],
  };
  const guBuf = fs.readFileSync(gu), hostBuf = fs.readFileSync(hostPath), map = JSON.parse(fs.readFileSync(mapPath, 'utf8'));
  const r = buildMesh(guBuf, hostBuf, map, opts);
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, r.buf);
  const report = { out: outPath, bytes: r.buf.length, vertices: r.vertices, indices: r.indices, submeshes: r.submeshes,
    scale: r.scale, mode: r.mode, skin: r.skin, skinStats: r.skinStats, groups: r.groups, dropped: r.dropped, duplicatesRemoved: r.duplicatesRemoved, bbox: r.bbox,
    tailAnchors: r.rig.chain?.anchors };
  const [tm, th, to] = ['tail-mod', 'tail-host', 'tail-out'].map(opt);
  if (tm || th || to) {
    if (!(tm && th && to)) { console.error('--tail-mod, --tail-host and --tail-out go together'); process.exit(2); }
    const p = buildTailProp(guBuf, fs.readFileSync(tm), hostBuf, fs.readFileSync(th), map, opts);
    fs.mkdirSync(path.dirname(path.resolve(to)), { recursive: true });
    fs.writeFileSync(to, p.buf);
    report.tail = { out: to, bytes: p.buf.length, vertices: p.vertices, indices: p.indices, submeshes: p.submeshes, subs: p.subs,
      alignment: p.alignment, shift: p.shift, bbox: p.bbox };
  }
  console.log(JSON.stringify(report, null, 1));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) run(process.argv.slice(2));
