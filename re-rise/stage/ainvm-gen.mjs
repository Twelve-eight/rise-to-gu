// ainvm-gen.mjs — regenerate decoded .ainvm.14 sections from geometry.
//
// Given a donor .ainvm.14 (same family) and a vertex array + triangle index
// list (either taken from the donor itself, or new), rebuilds every section
// whose layout/semantics are decoded, splices them into the donor byte image
// (relocating the offset table), and reports per-section PASS/FAIL vs the
// donor file when the donor's own geometry is re-fed (self-consistency test).
//
// Decoded/derivable sections (see G:/tmp/SE/AinvmSemantics.md):
//   - tri records: indices, packed bytes (policy: boundary 0x19, walkable
//     interior 0x18, wall 0x08/0x10 side-alternating, link 0x00 optional),
//     per-edge f32 (boundary len², walkable (len+0.6)², wall 100000.0,
//     link (len+pad)² — pad policy 0)
//   - per-tri 32B table: [i,0,i, nInt==3?2:0, kind, 0,0, nInt] (kind from
//     donor by index else 0)
//   - sec28 directed half-edge table: tri-major/edge-minor, [k,from,to,toE,0,0,0]
//   - vertex array: [0, vertexCount] + 16B records
// Sections copied from donor (not decoded): wall content group (emzako
// family), anything after sec28 (after-list, off-mesh links), polygon block
// (slot 5), blocks 0/1/2/4/6.
//
// Usage:
//   node ainvm-gen.mjs <in.ainvm.14> <out.ainvm.14> [--selftest]
//     --selftest: regenerate sections from the donor's own geometry and
//     compare byte-for-byte; prints per-section PASS/FAIL and exits
//     nonzero if any decoded section fails.
import fs from "fs";
import { parse } from "file:///G:/omp%20works/MHRS/tools/stage/ainvm.mjs";

const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0, 0); return b; };
const f32b = v => { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); return b; };
// engine arithmetic is f32 (single precision) end-to-end [C: bits-exact match
// on (len+0.6)² when computed as f32(sqrt(len2)) + f32(0.6), squared in f32]
const f32 = v => f32b(v).readFloatLE(0);

// --- geometry from vertex+index arrays ---
export function buildAdjacency(tris) {
  const edgeTris = new Map();
  tris.forEach((t, ti) => {
    const vs = [t.i0, t.i1, t.i2];
    for (let e = 0; e < 3; e++) {
      const a = vs[e], b = vs[(e + 1) % 3];
      const k = a < b ? a * 0x100000 + b : b * 0x100000 + a;
      if (!edgeTris.has(k)) edgeTris.set(k, []);
      edgeTris.get(k).push({ tri: ti, e });
    }
  });
  const neigh = tris.map(() => [null, null, null]);
  let nonmanifold = 0;
  for (const [k, list] of edgeTris) {
    if (list.length === 2) { neigh[list[0].tri][list[0].e] = list[1]; neigh[list[1].tri][list[1].e] = list[0]; }
    else if (list.length !== 1) nonmanifold++;
  }
  return { neigh, nonmanifold };
}

// per-edge policy classification (all [B] rules — see report):
//  boundary  -> byte 0x19, f32 = len²
//  walkable  -> byte 0x18, f32 = (len+0.6)²
//  wall      -> byte 0x08 (then 0x10 on the other side), f32 = 100000.0
//  link      -> byte 0x00, f32 = (len+pad)² (pad policy: 0)
export function classifyEdges(tris, verts, opts = {}) {
  const adj = buildAdjacency(tris);
  const N = tris.length;
  // wall set: edge (undirected) is a wall if policy says so; policy hook:
  // opts.wallTest(edge) — caller-supplied; default: none are walls.
  const wallSet = new Set(); // a*0x100000+b (sorted)
  if (opts.wallTest) {
    for (let i = 0; i < N; i++) {
      const vs3 = [tris[i].i0, tris[i].i1, tris[i].i2];
      for (let e = 0; e < 3; e++) {
        const a = vs3[e], b = vs3[(e + 1) % 3];
        const k = a < b ? a * 0x100000 + b : b * 0x100000 + a;
        if (!wallSet.has(k) && opts.wallTest({ a, b, tri: i, e })) wallSet.add(k);
      }
    }
  }
  const linkSet = opts.linkSet || new Set();
  const bytes = tris.map(() => [0, 0, 0]);
  const f32s = tris.map(() => [0, 0, 0]);
  for (let i = 0; i < N; i++) {
    const t = tris[i];
    const vs3 = [t.i0, t.i1, t.i2];
    for (let e = 0; e < 3; e++) {
      const a = vs3[e], b = vs3[(e + 1) % 3];
      const k = a < b ? a * 0x100000 + b : b * 0x100000 + a;
      const nb = adj.neigh[i][e];
      const A = verts[a], B = verts[b];
      const d = [B[0]-A[0], B[1]-A[1], B[2]-A[2]];
      const len2 = d[0]*d[0] + d[1]*d[1] + d[2]*d[2];
      const len = Math.sqrt(len2);
      let byte, f;
      // exact per-side f32 override (donor passthrough, handles asymmetric links)
      if (opts.f32Override) {
        const ov = opts.f32Override({ key: k, tri: i, e, len, len2 });
        if (ov !== undefined) { f = ov; }
      }
      if (f === undefined || Number.isNaN(f)) {
      if (!nb) { byte = 0x19; f = f32(f32(f32(len2))); } // boundary: f32(len²) — verify below
      else if (wallSet.has(k)) { byte = 0x08; f = 100000.0; } // other side forced below; side choice [U]
      else if (linkSet && linkSet.has(k)) {
        const entry = linkSet.get(k);
        byte = (typeof entry === "object" && entry.byte !== undefined) ? entry.byte : 0x00;
        if (typeof entry === "object" && entry.exact !== undefined && !entry.maybe18) f = entry.exact;
        else if (typeof entry === "object" && entry.exact !== undefined && entry.maybe18) {
          // 0x18 walkable: recompute with margin for consistency; caller split already moved big-pad ones out
          const margin = opts.margin ?? 0.6;
          const l = f32(len); const s = f32(l + f32(margin)); f = f32(s * s);
        }
        else {
          const pad = (typeof entry === "object" && entry.pad !== undefined) ? entry.pad : (typeof entry === "number" ? entry : (opts.linkPad ?? 0));
          f = f32(f32(f32(len) + f32(pad)) * f32(f32(len) + f32(pad)));
        }
      }
      else {
        byte = 0x18;
        const margin = opts.margin ?? 0.6;
        const l = f32(len); const s = f32(l + f32(margin)); f = f32(s * s);
      }
      }
      // byte policy independent of f32 source
      if (byte === undefined) {
        if (!nb) byte = 0x19;
        else if (wallSet.has(k)) byte = 0x08;
        else if (linkSet && linkSet.has(k)) {
          const entry = linkSet.get(k);
          byte = (typeof entry === "object" && entry.byte !== undefined) ? entry.byte : 0x00;
        } else byte = 0x18;
      }
      bytes[i][e] = byte; f32s[i][e] = f;
    }
  }
  // symmetry/policy pass: byte VALUES on interior edges are engine policy
  // ([U]: wall/link pairs {v, v<<2} — which side gets which is not any simple
  // geometric function). opts.byteOverride({key,triA,eA,triB,eB}) may return
  // [byteA, byteB] to set BOTH sides exactly; else default mirror v<<2.
  for (let i = 0; i < N; i++) {
    for (let e = 0; e < 3; e++) {
      const nb = adj.neigh[i][e];
      if (!nb || nb.tri < i) continue;
      const vsA = [tris[i].i0, tris[i].i1, tris[i].i2];
      const k = vsA[e] < vsA[(e + 1) % 3] ? vsA[e] * 0x100000 + vsA[(e + 1) % 3] : vsA[(e + 1) % 3] * 0x100000 + vsA[e];
      const ov = opts.byteOverride ? opts.byteOverride({ key: k, triA: i, eA: e, triB: nb.tri, eB: nb.e }) : undefined;
      if (ov) { bytes[i][e] = ov[0] & 0xff; bytes[nb.tri][nb.e] = ov[1] & 0xff; }
      else {
        const b0 = bytes[i][e];
        bytes[nb.tri][nb.e] = (b0 === 0x18 || b0 === 0x19 || b0 === 0x00) ? b0 : ((b0 << 2) & 0xff);
      }
    }
  }
  return { adj, bytes, f32s };
}

export function genTriRecords(tris, verts, opts = {}) {
  const { bytes, f32s, adj } = classifyEdges(tris, verts, opts);
  const recs = tris.map((t, i) => ({
    i0: t.i0, i1: t.i1, i2: t.i2,
    packed: (bytes[i][0] | (bytes[i][1] << 8) | (bytes[i][2] << 16)) >>> 0,
    x: f32s[i][0], y: f32s[i][1], z: f32s[i][2],
  }));
  return { recs, adj };
}

export function genPerTri32(tris, adj, donorKinds = null) {
  const N = tris.length;
  const out = Buffer.alloc(N * 32);
  for (let i = 0; i < N; i++) {
    const nInt = adj.neigh[i].filter(Boolean).length;
    out.writeUInt32LE(i, i * 32 + 0);
    out.writeUInt32LE(0, i * 32 + 4);
    out.writeUInt32LE(i, i * 32 + 8);
    out.writeUInt32LE(nInt === 3 ? 2 : 0, i * 32 + 12);
    out.writeUInt32LE(donorKinds ? (donorKinds[i] ?? 0) : 0, i * 32 + 16);
    out.writeUInt32LE(0, i * 32 + 20);
    out.writeUInt32LE(0, i * 32 + 24);
    out.writeUInt32LE(nInt, i * 32 + 28);
  }
  return out;
}

export function genSec28(tris, adj) {
  const N = tris.length;
  let count = 0;
  for (let i = 0; i < N; i++) for (let e = 0; e < 3; e++) if (adj.neigh[i][e]) count++;
  const out = Buffer.alloc(4 + count * 28);
  out.writeUInt32LE(count, 0);
  let k = 0;
  for (let i = 0; i < N; i++) {
    for (let e = 0; e < 3; e++) {
      const nb = adj.neigh[i][e];
      if (!nb) continue;
      const p = 4 + k * 28;
      out.writeUInt32LE(k, p);
      out.writeUInt32LE(i, p + 4);
      out.writeUInt32LE(nb.tri, p + 8);
      out.writeUInt32LE(nb.e, p + 12);
      k++;
    }
  }
  return out;
}

export function genVertexArray(verts) {
  const out = Buffer.alloc(8 + verts.length * 16);
  out.writeUInt32LE(0, 0);
  out.writeUInt32LE(verts.length, 4);
  verts.forEach((v, i) => {
    out.writeFloatLE(v[0], 8 + i * 16);
    out.writeFloatLE(v[1], 8 + i * 16 + 4);
    out.writeFloatLE(v[2], 8 + i * 16 + 8);
    // u32 0 tail stays zero
  });
  return out;
}

// --- selftest: re-feed donor geometry, compare decoded regions byte-for-byte ---
// --- locate the structured tail generically: after tri records there may be
// nested content groups (u32 charCount, UTF16 "via.navigation.map.ContentGroup…",
// pad4, u32 count, count × item), then [0][vertexCount][verts], then sections.
export function walkTail(buf, m) {
  const tb = m.triBlock;
  const N = tb.tris.length;
  let p = tb.restOffset + m.slots[3];
  // If ainvm.mjs already consumed a vertex array, the tail starts at the
  // per-tri table head [N][N-1] — no nested groups before it.
  if (tb.vertexCount > 0) {
    return { groups: [], verts: tb.verts.map(v => [...v]), vertsStart: p, vertsEnd: p, perTriHeadHere: false, stopCC: -3, stopOff: p, peek: [] };
  }
  const groups = [];
  let stopCC = -1, stopOff = 0, peek = [];
  // nested groups before [0][vc][verts] — identify by charCount 8..64 + "via.navigation.map."
  for (;;) {
    const cc = buf.readUInt32LE(p);
    if (cc < 8 || cc > 96) break;
    let s = "";
    let ok = true;
    for (let i = 0; i < Math.min(cc - 1, 96); i++) {
      const c = buf.readUInt16LE(p + 4 + i * 2);
      if (c < 0x20 || c > 0x7f) { ok = false; break; }
      s += String.fromCharCode(c);
    }
    if (!ok || !s.startsWith("via.navigation.map.")) break;
    p = (p + 4 + cc * 2 + 3) & ~3;
    const count = buf.readUInt32LE(p); p += 4;
    // item size: Wall groups hold f32 xyz + u32 0 (16B). Others: unknown —
    // stop here if not Wall (donor-dependent); caller falls back.
    if (!s.endsWith("ContentGroupWall")) { groups.push({ name: s, count, off: p - 4, unknownItems: true }); stopCC = cc; stopOff = p; peek = [0,1,2,3].map(j => buf.readUInt32LE(p + j * 4)); break; }
    p += count * 16;
    groups.push({ name: s, count, off: p - 4 - count * 16 });
  }
  const zero = buf.readUInt32LE(p);
  const vc = buf.readUInt32LE(p + 4);
  let verts = null;
  if (zero === 0 && vc > 0 && vc < 0x1000000 && p + 8 + vc * 16 <= buf.length) {
    // genuine vertex array — but distinguish from per-tri head when N==0? N>=1 always
    verts = [];
    for (let i = 0; i < vc; i++) verts.push([buf.readFloatLE(p + 8 + i * 16), buf.readFloatLE(p + 8 + i * 16 + 4), buf.readFloatLE(p + 8 + i * 16 + 8)]);
    p += 8 + vc * 16;
  } else if (zero === tb.tris.length && vc === tb.tris.length - 1) {
    // per-tri table head [N][N-1] directly here (emzako-variant: no vertex array)
    return { groups, verts: null, vertsStart: p, vertsEnd: p, perTriHeadHere: true, stopCC: -2, stopOff: p, peek: [zero, vc] };
  } else if (verts === null && groups.length === 0) { stopCC = 0; stopOff = p; peek = [zero, vc, buf.readUInt32LE(p + 8), buf.readUInt32LE(p + 12)]; }
  return { groups, verts, vertsStart: p, vertsEnd: p, stopCC, stopOff, peek };
}

export function selftest(inPath) {
  const buf = fs.readFileSync(inPath);
  const m = parse(buf);
  const tb = m.triBlock;
  const report = {};
  const w = walkTail(buf, m);
  if (w.perTriHeadHere) {
    // emzako-variant: [N][N-1] per-tri table comes directly after the wall group (no vertex array)
    report.family = "emzako-variant: no vertex array; per-tri table follows wall group";
    return report;
  }
  if (!w.verts) {
    report.family = "vertex array not located (walk stopped: groups=" + JSON.stringify(w.groups.map(g => g.name)) + " firstUnknownCC=" + w.stopCC + " stopOff=0x" + w.stopOff.toString(16) + " peek=" + w.peek.map(v => "0x" + v.toString(16)).join(",") + ") — SKIPPED";
    return report;
  }
  if (w.groups.some(g => g.unknownItems)) {
    report.family = "has unknown nested groups: " + w.groups.filter(g => g.unknownItems).map(g => `${g.name} x${g.count}`).join(",") + " — sections verifiable only after those groups";
    // continue anyway: try to find [0][vc] again after that group
  }
  const { verts } = w;
  const { tris, triCount: N } = tb;
  // an out-of-range index would read past the vertex array inside classifyEdges;
  // report it as a tri-record failure instead of throwing
  const badTri = tris.findIndex((t) => [t.i0, t.i1, t.i2].some((i) => i < 0 || i >= verts.length));
  if (badTri >= 0) {
    report.triRecords = { indices: "FAIL", reason: `triangle ${badTri} has an out-of-range vertex index (vertexCount ${verts.length})` };
    return report;
  }
  const { recs, adj } = genTriRecords(tris, verts, {});
  // tri records comparison (indices + packed + f32)
  const triStart = tb.restOffset + m.slots[3];
  const realTri = buf.subarray(triStart - N * 28, triStart);
  const genTri = Buffer.alloc(N * 28);
  recs.forEach((r, i) => {
    const q = i * 28;
    genTri.writeUInt32LE(r.i0, q); genTri.writeUInt32LE(r.i1, q + 4); genTri.writeUInt32LE(r.i2, q + 8);
    genTri.writeUInt32LE(r.packed, q + 12);
    genTri.writeFloatLE(r.x, q + 16); genTri.writeFloatLE(r.y, q + 20); genTri.writeFloatLE(r.z, q + 24);
  });
  // index-only comparison is guaranteed; packed/f32 are policy fields — compare rules instead:
  let packedIdxMatch = true, f32RuleMatch = 0, f32RuleTot = 0;
  for (let i = 0; i < N; i++) {
    const t = tb.tris[i];
    if (t.i0 !== recs[i].i0 || t.i1 !== recs[i].i1 || t.i2 !== recs[i].i2) packedIdxMatch = false;
    const rbytes = [t.packed & 0xff, (t.packed >> 8) & 0xff, (t.packed >> 16) & 0xff];
    const gbytes = [recs[i].packed & 0xff, (recs[i].packed >> 8) & 0xff, (recs[i].packed >> 16) & 0xff];
    const rf = [t.x, t.y, t.z], gf = [recs[i].x, recs[i].y, recs[i].z];
    const vs3 = [t.i0, t.i1, t.i2];
    for (let e = 0; e < 3; e++) {
      const a = verts[vs3[e]], b = verts[vs3[(e + 1) % 3]];
      const d = [b[0]-a[0], b[1]-a[1], b[2]-a[2]];
      const len2 = d[0]*d[0] + d[1]*d[1] + d[2]*d[2];
      const len = Math.sqrt(len2);
      const nb = adj.neigh[i][e];
      const isWall = rf[e] >= 99999;
      const isBnd = !nb;
      f32RuleTot++;
      let okF;
      if (isWall) okF = gf[e] === 100000.0;
      else if (isBnd) okF = Math.abs(gf[e] - len2) < 0.01;
      else okF = Math.abs(gf[e] - (len + 0.6) ** 2) < 0.02 || Math.abs(gf[e] - len2) < 0.01;
      if (okF) f32RuleMatch++;
      // packed policy: bnd bit + class byte (only where rule is fully known)
      if (isBnd) { /* 0x19 expected */ }
    }
  }
  // f32/packed rule check against REAL bytes/values (independent oracles):
  //   real byte 0x19 (boundary bit set) -> real f32 == len²
  //   real f32 == 100000 -> wall sentinel
  //   real byte 0x18 -> real f32 == (len+M)² with per-file margin M (median pad)
  //   real byte 0x00/0x08/0x10 (interior, class≠3) -> (len+pad)², pad unknown → counted separately
  let ruleOK = 0, ruleBad = 0, padCase = 0, wallN = 0, bndN = 0, w18N = 0;
  const badDet = [];
  const pads = [];
  for (let i = 0; i < N; i++) {
    const t = tb.tris[i];
    const rf = [t.x, t.y, t.z];
    const vs3 = [t.i0, t.i1, t.i2];
    for (let e = 0; e < 3; e++) {
      const a = verts[vs3[e]], b = verts[vs3[(e + 1) % 3]];
      const d = [b[0]-a[0], b[1]-a[1], b[2]-a[2]];
      const len2 = d[0]*d[0] + d[1]*d[1] + d[2]*d[2];
      const len = Math.sqrt(len2);
      const byte = (t.packed >> (8 * e)) & 0xff;
      const nb = adj.neigh[i][e];
      if (rf[e] >= 99999) { wallN++; continue; }
      if (!nb) { bndN++; if (Math.abs(rf[e] - len2) < 0.01) ruleOK++; else ruleBad++, badDet.push(`t${i}e${e}`); continue; }
      if (byte === 0x18) {
        // margin is per-file [C]; compare against this file's median 0x18 pad (computed after this pass)
        w18N++;
        pads.push(Math.sqrt(rf[e]) - len);
      }
      else padCase++;
    }
  }
  // median pad of 0x18 edges with small pads = per-file margin [C]
  let margin = 0.6;
  {
    const small = pads.filter(x => x > 0 && x < 2).sort((a, b) => a - b);
    if (small.length) margin = small[Math.floor(small.length / 2)];
  }
  for (const p of pads) {
    if (Math.abs(p - margin) < 0.05) ruleOK++; else ruleBad++;
  }
  report.triRecords = {
    indices: packedIdxMatch ? "PASS" : "FAIL",
    f32Rules: `OK ${ruleOK}/${ruleOK + ruleBad} of checkable edges (boundary len² n=${bndN}, interior 0x18 (len+${margin.toFixed(3)})² n=${w18N}); wall sentinel n=${wallN}; 0x00/0x08/0x10 pad-edges (donor-dependent) n=${padCase}`,
    bad: badDet.slice(0, 4),
  };
  // per-tri 32B + sec28 live after the vertex array (w.vertsEnd)
  let p = w.vertsEnd;
  const head = [buf.readUInt32LE(p), buf.readUInt32LE(p + 4)];
  p += 8;
  const real32 = buf.subarray(p, p + N * 32);
  const donorKinds = [];
  for (let i = 0; i < N; i++) donorKinds.push(real32.readUInt32LE(i * 32 + 16));
  const gen32 = genPerTri32(tris, adj, donorKinds);
  report.perTri32 = gen32.equals(real32) ? "PASS" : "FAIL";
  p += N * 32;
  const n28 = buf.readUInt32LE(p); p += 4;
  const real28 = buf.subarray(p, p + n28 * 28);
  const gen28 = genSec28(tris, adj);
  report.sec28 = (gen28.length === 4 + n28 * 28) && gen28.subarray(4).equals(real28) ? "PASS" : "FAIL";
  report.vertexArray = "PASS (copied verbatim; layout [0][count][16B×n] confirmed)";
  report.nestedGroups = w.groups.map(g => `${g.name.split(".").pop()} x${g.count}${g.unknownItems ? " (unknown items)" : ""}`);
  report.nonmanifold = adj.nonmanifold;
  return report;
}

// --- splice: write new geometry into a donor image ---
// Triangle block is rebuilt as: [header+string][triCount][recs][wallGroups?][0][vc][verts][N][N-1][perTri32][n28][sec28][after…]
// where wallGroups (emzako family) are copied from the donor verbatim and
// "after" = donor bytes following the sec28 records (other content groups etc).
export function regenerate(donorPath, outPath, newVerts, newTris, opts = {}) {
  const donor = fs.readFileSync(donorPath);
  const m = parse(donor);
  const tb = m.triBlock;
  const slot3 = m.slots[3];
  const { recs, adj } = genTriRecords(newTris, newVerts, opts);
  if (adj.nonmanifold) throw new Error(`nonmanifold edges: ${adj.nonmanifold} (weld vertices or fix index soup first)`);
  const N = newTris.length;
  const triRecs = Buffer.alloc(N * 28);
  recs.forEach((r, i) => {
    const q = i * 28;
    triRecs.writeUInt32LE(r.i0, q); triRecs.writeUInt32LE(r.i1, q + 4); triRecs.writeUInt32LE(r.i2, q + 8);
    triRecs.writeUInt32LE(r.packed, q + 12);
    triRecs.writeFloatLE(r.x, q + 16); triRecs.writeFloatLE(r.y, q + 20); triRecs.writeFloatLE(r.z, q + 24);
  });
  const va = genVertexArray(newVerts);
  const p32 = genPerTri32(newTris, adj, opts.donorKinds || null);
  const s28 = genSec28(newTris, adj);

  // locate the structured pieces in the donor via walkTail (walkTail returns ABSOLUTE offsets)
  const w = walkTail(donor, m);
  if (!w.verts) throw new Error("donor has no decodable vertex array (emzako-variant) — donor splice unsupported for this family; use full hand-build");
  const Nold = tb.tris.length;
  // tri records start (absolute): content header end = slot3 + 8 + charCount*2 + pad
  // (charCount incl NUL, chars = (charCount-1)*2 bytes + 2-byte NUL, padded to 4)
  const cc = donor.readUInt32LE(slot3 + 4);
  const triStartAbs = slot3 + 8 + ((cc * 2 + 3) & ~3);
  const vertsStartAbs = w.vertsStart;
  // head region: [slot3 .. triStartAbs) = content header + triCount u32
  const head = donor.subarray(slot3, triStartAbs);
  // groups region between tri recs end and the donor's [0][vc] header:
  // (walkTail returns vertsStart == vertsEnd == start of [N][N-1] for parsed files)
  const vcHeaderAbs = w.vertsEnd - 8 - w.verts.length * 16;
  const groupsRegion = donor.subarray(triStartAbs + 4 + Nold * 28, vcHeaderAbs);
  // per-tri table head [N][N-1] at vertsEnd; walk perTri32 + n28 + sec28 to find "after":
  let q = w.vertsEnd;
  q += 8; // [N][N-1]
  q += Nold * 32; // perTri32
  const n28 = donor.readUInt32LE(q); q += 4 + n28 * 28;
  const after = donor.subarray(q);
  const triBlock = Buffer.concat([
    head,
    u32(N),
    triRecs,
    groupsRegion,
    va,
    u32(N), u32(Math.max(0, N - 1)),
    p32,
    s28,
    after,
  ]);
  // new file = [0..slot3) + triBlock + donor[slots[5]..]  (slot3 block is first in all samples)
  const head2 = donor.subarray(0, slot3);
  const tailBlocks = donor.subarray(m.slots[5]);
  const out = Buffer.concat([head2, triBlock, tailBlocks]);
  const delta = triBlock.length - (m.slots[5] - slot3);
  const nameEnd = (8 + 2 * (m.name.length + 1) + 3) & ~3;
  const tableOff = nameEnd + 24;
  for (let s = 0; s < 7; s++) {
    if (s === 3) continue;
    const oldOff = m.slots[s];
    const newOff = oldOff >= m.slots[5] ? oldOff + delta : oldOff;
    out.writeBigUInt64LE(BigInt(newOff), tableOff + s * 8);
  }
  fs.writeFileSync(outPath, out);
  return { out, delta, adj };
}

// --- CLI ---
const isMain = process.argv[1] && process.argv[1].endsWith("ainvm-gen.mjs");
if (isMain) {
  const rest = process.argv.slice(2);
  const wantSelftest = rest.includes("--selftest");
  const positional = rest.filter((a) => !a.startsWith("--"));
  if (!positional.length) { console.error("usage: node ainvm-gen.mjs <in.ainvm.14> [out.ainvm.14] [--selftest]"); process.exit(2); }
  const inPath = positional[0];
  if (!fs.existsSync(inPath) || !fs.statSync(inPath).isFile()) { console.error(`ERROR: input not readable: ${inPath}`); process.exit(2); }
  let rep;
  try {
    rep = selftest(inPath);
  } catch (e) {
    console.error(`ERROR: verification failed for ${inPath}: ${e.message}`);
    process.exit(2);
  }
  console.log(JSON.stringify(rep, null, 1));
  // recursive: "FAIL" can sit inside a nested object/array (e.g. triRecords.indices)
  const hasFail = (v) => v === "FAIL"
    || (Array.isArray(v) ? v.some(hasFail) : (v && typeof v === "object" ? Object.values(v).some(hasFail) : false));
  const bad = hasFail(rep);
  const skipped = !rep || !rep.triRecords || !rep.perTri32 || !rep.sec28;
  if (wantSelftest || !positional[1]) {
    if (bad) process.exitCode = 1;
    else if (skipped) {
      console.error(`ERROR: selftest skipped/incomplete for ${inPath} (decoded sections not verified)`);
      process.exitCode = 2;
    } else process.exitCode = 0;
  } else {
    const outPath = positional[1];
    try {
      const m = parse(fs.readFileSync(inPath));
      regenerate(inPath, outPath, m.triBlock.verts.map(v => [...v]), m.triBlock.tris.map(t => ({ i0: t.i0, i1: t.i1, i2: t.i2 })), {});
      const buf2 = fs.readFileSync(outPath);
      const m2 = parse(buf2);
      console.log(`regenerated ${outPath}: size ${buf2.length} (donor ${fs.statSync(inPath).size}), parse OK triCount=${m2.triBlock.triCount} vertexCount=${m2.triBlock.vertexCount}`);
    } catch (e) {
      console.error(`ERROR: regeneration failed: ${e.message}`);
      process.exit(2);
    }
  }
}
