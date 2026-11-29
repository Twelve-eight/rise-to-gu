#!/usr/bin/env node
// Clean-room self-test for `tools/mhgu/rise-to-gu.mjs` and `ctc-sbc.mjs` SBC construction.
// Runs 100% offline with synthetic fixtures (zero retail assets required), plus optional
// `--real-mcol <path>` verification against a user-supplied Rise `.mcol.13020` file.
//
// SPDX-License-Identifier: MIT
// Acknowledgements: Informed by Aboliax's public-domain (The Unlicense) MHGU-Recomp-Training-Area.

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildSyntheticRiseMcol,
  parseRiseMcol,
  convertRiseMcolToSbc,
  extractSbcMesh,
  computeSbcEdgeFlags,
  buildSbcFromGroups,
  buildSbcFromMesh,
  benchmarkGuRiseGuRoundtrip,
  parseSbc,
  serializeSbc,
  parseBodydata,
  writeBodydata,
  convertRiseHurtShapesToBodydata,
  parseAttackdata,
  writeAttackdata,
  patchHtsGroup,
  encodeDttuneHitzoneRows,
  DEFAULT_SBC_ATTRS,
} from '../src/rise-to-gu.mjs';
import { readHts, writeHts, HTS_MAGIC, HTS_VERSION } from '../src/player-combat.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, '..', 'src', 'rise-to-gu.mjs');
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`PASS [${passed}] ${name}`);
}

// 1. Synthetic Rise MCOL v13020 build + parse + negative controls
test('Rise MCOL v13020 build/parse & negative controls', () => {
  const mcolBuf = buildSyntheticRiseMcol({
    vertices: [[0, 0, 0], [4, 0, 0], [4, 0, 4], [0, 0, 4]],
    triangles: [[0, 2, 1], [0, 3, 2]],
    attrIndices: [0, 0],
    attrNames: ['m01_tcGround_stone'],
  });
  const parsed = parseRiseMcol(mcolBuf, 'synth.mcol');
  assert.equal(parsed.vertCount, 4);
  assert.equal(parsed.triCount, 2);
  assert.deepEqual(parsed.attrNames, ['m01_tcGround_stone']);

  // Negative controls: bad magic & truncated buffer
  const badMagic = Buffer.from(mcolBuf);
  badMagic[0] = 0x58;
  assert.throws(() => parseRiseMcol(badMagic, 'bad-magic'), /bad MCOL magic/i);
  assert.throws(() => parseRiseMcol(mcolBuf.subarray(0, 30), 'trunc'), /too small/i);
});

// 2. SBC coplanar / convex / concave (>5.0 GU) / border / cross-attr edge flags (positive & negative controls)
test('SBC edge_flags: coplanar=1, convex=2, concave(>5.0 GU)=4, border=0, cross-attr=0', () => {
  // Strictly coplanar quad (2 triangles sharing edge (0,2), same attr=0) -> shared edge is coplanar (1), borders are 0
  const flatVerts = [[0, 0, 0], [100, 0, 0], [100, 0, 100], [0, 0, 100]];
  const flatTris = [[0, 2, 1], [0, 3, 2]];
  const flatFlags = computeSbcEdgeFlags(flatVerts, flatTris, [0, 0]);
  assert.deepEqual(flatFlags[0], [1, 0, 0]);
  assert.deepEqual(flatFlags[1], [0, 0, 1]);

  // Convex ridge: lower outer corners below seam -> shared edge is convex (2)
  const convexVerts = [[0, 0, 0], [100, -30, 0], [100, 0, 100], [0, -30, 100]];
  const convexFlags = computeSbcEdgeFlags(convexVerts, flatTris, [0, 0]);
  assert.equal(convexFlags[0][0], 2);
  assert.equal(convexFlags[1][2], 2);

  // Cross-attribute shared edge must be 0
  const crossFlags = computeSbcEdgeFlags(flatVerts, flatTris, [0, 1]);
  assert.deepEqual(crossFlags[0], [0, 0, 0]);
  assert.deepEqual(crossFlags[1], [0, 0, 0]);

  // Gently concave below Capcom's 5.0 GU threshold stays 2; strongly concave (>5.0 GU) becomes 4
  const mildConcave = [[0, 0, 0], [100, 2, 0], [100, 0, 100], [0, 2, 100]];
  const mildFlags = computeSbcEdgeFlags(mildConcave, flatTris, [0, 0]);
  assert.equal(mildFlags[0][0], 2);

  const deepConcave = [[0, 0, 0], [100, 50, 0], [100, 0, 100], [0, 50, 100]];
  const concaveFlags = computeSbcEdgeFlags(deepConcave, flatTris, [0, 0]);
  assert.equal(concaveFlags[0][0], 4);
  assert.equal(concaveFlags[1][2], 4);
});

// 3. buildSbcFromMesh -> parseSbc -> serializeSbc byte-exact roundtrip + allocHint formula
test('buildSbcFromMesh -> parseSbc -> serializeSbc byte-exact roundtrip & work formula', () => {
  const verts = [[0, 0, 0], [600, 0, 0], [600, 0, 600], [0, 0, 600]];
  const faces = [[0, 2, 1], [0, 3, 2]];
  const built = buildSbcFromMesh({
    vertices: verts,
    faces,
    attrIndices: [0, 0],
    surfaceAttrs: [DEFAULT_SBC_ATTRS.ground],
    cellSize: 300,
  });
  const parsed = parseSbc(built.buffer, 'built.sbc');
  assert.equal(parsed.faceCount, 2);
  assert.equal(parsed.vertexCount, 4);
  assert.equal(parsed.groupCount, 1);
  assert.equal(parsed.allocHint, 8 * built.stats.nx * built.stats.nz + 2 * built.stats.idxCount + 0x70);
  // Byte-exact roundtrip through existing serializeSbc
  const reser = serializeSbc(parsed);
  assert.equal(sha256(reser), sha256(built.buffer));
  // Negative control: empty mesh rejected
  assert.throws(() => buildSbcFromMesh({ vertices: [], faces: [], attrIndices: [], surfaceAttrs: [DEFAULT_SBC_ATTRS.ground] }), /non-empty/i);
});

// 4. Full Rise MCOL -> GU SBC conversion: ground + branch steepen + slanted climb wall projection + top step band
test('convertRiseMcolToSbc: ground, branch normal elevation, vertical climb projection & 200 GU step-up band', () => {
  const verts = [
    // Flat ground quad (meters)
    [0, 0, 0], [5, 0, 0], [5, 0, 5], [0, 0, 5],
    // Sloped walkable branch (slope ~45 deg, ny ~ 0.707 < 0.9)
    [6, 0, 0], [8, 2, 0], [8, 2, 2],
    // Slanted climbable vine wall (bottom leans 1m forward of top, height 4m)
    [0, 0, 6], [4, 0, 6], [4, 4, 5], [0, 4, 5],
    // Plain vertical wall
    [10, 0, 0], [10, 4, 0], [10, 4, 4],
  ];
  const tris = [
    [0, 2, 1], [0, 3, 2],       // attr 0: tcGround
    [4, 6, 5],                   // attr 1: mBranch_tcGround (walkable branch)
    [7, 9, 8], [7, 10, 9],       // attr 2: mIvy_tcWall__TUT__ (slanted climbable wall)
    [11, 13, 12],                // attr 3: m01_tcWall_rock (plain wall)
    [0, 1, 2],                   // attr 4: tcWaterSurface_tcGround (must be ignored)
  ];
  const mcolBuf = buildSyntheticRiseMcol({
    vertices: verts,
    triangles: tris,
    attrIndices: [0, 0, 1, 2, 2, 3, 4],
    attrNames: [
      'm01_tcGround_floor',
      'mBranch_00_tcGround',
      'mIvy_00_tcWall__TUT__',
      'm01_tcWall_rock',
      'm01_tcGround_tcWaterSurface',
    ],
  });

  const conv = convertRiseMcolToSbc(mcolBuf, { scale: 100.0, cellSize: 300.0 });
  assert.equal(conv.ignoredTris, 1);
  assert.ok(conv.ground, 'expected ground SBC');
  assert.ok(conv.wall, 'expected wall SBC');
  assert.equal(conv.ground.verified.faceCount, 3);
  assert.equal(conv.ground.branchTriCount, 1);

  // Branch normal must have been elevated to ny >= 0.9
  const branchFace = conv.ground.verified.faces[2];
  assert.ok(branchFace.normal[1] >= 0.899, `expected branch ny >= 0.9, got ${branchFace.normal[1]}`);

  // Wall should contain 2 projected climb tris + 1 plain wall tri + 2 extruded top step-up tris
  assert.equal(conv.wall.climbTriCount, 2);
  assert.equal(conv.wall.extrudedStepTris, 2);
  assert.equal(conv.wall.verified.faceCount, 5);
  // Climbable & step-up faces must have horizontal normals (ny == 0)
  for (const f of conv.wall.verified.faces) {
    if (f.pad12 === 1 || f.pad12 === 2) {
      assert.ok(Math.abs(f.normal[1]) < 1e-5, `expected horizontal climb/step normal, got ny=${f.normal[1]}`);
    }
  }
});

// 5. Bidirectional mirror loop: MCOL -> SBC -> extractSbcMesh -> MCOL -> SBC
test('Bidirectional mirror loop MCOL -> SBC -> MCOL -> SBC preserves geometry bounds & counts', () => {
  const m1 = buildSyntheticRiseMcol({
    vertices: [[-2, 0, -2], [3, 0, -2], [3, 0, 4], [-2, 0, 4]],
    triangles: [[0, 2, 1], [0, 3, 2]],
    attrIndices: [0, 0],
    attrNames: ['tcGround'],
  });
  const sbc1 = convertRiseMcolToSbc(m1, { scale: 100.0 }).ground;
  const extracted = extractSbcMesh(sbc1.buffer, { scale: 0.01, defaultAttrName: 'tcGround' });
  const m2 = buildSyntheticRiseMcol(extracted);
  const sbc2 = convertRiseMcolToSbc(m2, { scale: 100.0 }).ground;

  assert.equal(sbc2.verified.faceCount, sbc1.verified.faceCount);
  assert.equal(sbc2.verified.vertexCount, sbc1.verified.vertexCount);
  for (let k = 0; k < 3; k++) {
    assert.ok(Math.abs(sbc2.verified.bboxMin[k] - sbc1.verified.bboxMin[k]) < 1e-3);
    assert.ok(Math.abs(sbc2.verified.bboxMax[k] - sbc1.verified.bboxMax[k]) < 1e-3);
  }
});

// 6. BDD (bodydata) Rise hurt-shape mapping + roundtrip + negative control
test('BDD bodydata Rise hurt-shape conversion, byte-exact roundtrip & truncation guard', () => {
  const records = convertRiseHurtShapesToBodydata([
    { type: 'sphere', meat: 1, radius: 0.65, p0: [0, 1.5, 0.2] },
    { type: 'capsule', meat: 0, radius: 0.45, p0: [0, 0.5, 0], p1: [0, 1.2, 0] },
  ], { scale: 100.0, yOffset: -44.5, partMap: { 1: 0 }, defaultPart: 1 });
  assert.equal(records.length, 2);
  assert.equal(records[0].part, 0);
  assert.equal(records[1].part, 1);
  assert.ok(Math.abs(records[0].p0[1] - 105.5) < 1e-4);

  const buf = writeBodydata({ magic: 'BDD\0', version: 1, records });
  const parsed = parseBodydata(buf, 'synth.bdd');
  assert.equal(parsed.count, 2);
  assert.equal(parsed.hasSentinel, true);
  assert.equal(sha256(writeBodydata(parsed)), sha256(buf));
  assert.throws(() => parseBodydata(buf.subarray(0, 20), 'trunc.bdd'), /truncated/i);
});

// 7. HDE (attackdata) + HTS group patching + dttune hitzone encoding
test('HDE attackdata, HTS group patch (via player-combat.mjs), and dttune hitzone rows', () => {
  const hdeBuf = writeAttackdata({
    magic: 'HDE\0',
    version: 1,
    records: [
      { frameStart: 0, frameEnd: 99, damage: 30, reaction: 2, elementBits: 0x05, htsGroup: 1 },
      { frameStart: 0, frameEnd: 99, damage: 0, reaction: 0x12, elementBits: 0x00, htsGroup: 2 },
    ],
  });
  const hde = parseAttackdata(hdeBuf, 'synth.hde');
  assert.equal(hde.count, 2);
  assert.equal(hde.records[0].damage, 30);
  assert.equal(hde.records[0].elementBits, 0x05);
  assert.equal(hde.records[1].htsGroup, 2);
  assert.equal(sha256(writeAttackdata(hde)), sha256(hdeBuf));

  const htsBuf = writeHts({
    format: 'HTS',
    version: HTS_VERSION,
    reserved: 0,
    groups: [
      { items: [{ boneA: 0, boneB: 0xffff, shapeType: 0, subFlags: 0, condFlags: 0, radius: 50, p0: [0, 0, 0], pad0: 0, p1: [0, 0, 0], pad1: 0 }] },
      { items: [] },
    ],
  });
  assert.equal(htsBuf.toString('latin1', 0, 4), HTS_MAGIC);
  const patched = patchHtsGroup(htsBuf, 1, [{ boneA: 150, radius: 60, p0: [10, 20, 30] }]);
  const htsAfter = readHts(patched, 'patched.hts');
  assert.equal(htsAfter.groups[1].itemCount, 1);
  assert.equal(htsAfter.groups[1].items[0].boneA, 150);
  assert.equal(htsAfter.groups[1].items[0].radius, 60);
  assert.throws(() => patchHtsGroup(htsBuf, 99, []), /out of range/i);

  const hz = encodeDttuneHitzoneRows([
    { cut: 100, impact: 100, shot: 100, fire: 30, water: 30, thunder: 30, ice: 30, dragon: 30, stun: 100, exhaust: 100 },
  ]);
  assert.equal(hz.length, 10);
  assert.equal(hz[0], 100);
  assert.equal(hz[3], 30);
  assert.throws(() => encodeDttuneHitzoneRows([[300, 0, 0, 0, 0, 0, 0, 0, 0, 0]]), /u8 range/i);
});

// 8. End-to-end CLI smoke test (mcol-info, mcol2sbc, sbc2mcol-lite, credits)
test('CLI end-to-end smoke test (mcol-info, mcol2sbc, sbc2mcol-lite, credits)', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rise-to-gu-test-'));
  try {
    const mcolPath = path.join(tmp, 'arena.mcol.13020');
    const outDir = path.join(tmp, 'sbc-out');
    const backMcol = path.join(tmp, 'roundtrip.mcol.13020');
    fs.writeFileSync(mcolPath, buildSyntheticRiseMcol({
      vertices: [[0, 0, 0], [4, 0, 0], [4, 0, 4], [0, 0, 4], [0, 0, 4], [4, 0, 4], [4, 3, 4]],
      triangles: [[0, 2, 1], [0, 3, 2], [4, 6, 5]],
      attrIndices: [0, 0, 1],
      attrNames: ['tcGround', 'tcWall'],
    }));

    const info = JSON.parse(execFileSync(process.execPath, [CLI, 'mcol-info', mcolPath, '--json'], { encoding: 'utf8' }));
    assert.equal(info.triCount, 3);

    const conv = JSON.parse(execFileSync(process.execPath, [CLI, 'mcol2sbc', mcolPath, '--out-dir', outDir, '--json'], { encoding: 'utf8' }));
    assert.ok(fs.existsSync(conv.written.ground.path));
    assert.ok(fs.existsSync(conv.written.wall.path));

    const back = JSON.parse(execFileSync(process.execPath, [CLI, 'sbc2mcol-lite', conv.written.ground.path, backMcol, '--json'], { encoding: 'utf8' }));
    assert.equal(back.tris, 2);

    const credits = execFileSync(process.execPath, [CLI, 'credits'], { encoding: 'utf8' });
    assert.match(credits, /Aboliax/);
    assert.match(credits, /Unlicense/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 9. Multi-group GU -> RS -> GU roundtrip benchmark with quad primitive merging
test('Multi-group GU -> RS -> GU roundtrip preserves groups, states, links, quads, and 100% edge flags', () => {
  const multi = buildSbcFromGroups({
    groups: [
      {
        stateId: 0,
        vertices: [[0, 0, 0], [200, 0, 0], [200, 0, 200], [0, 0, 200]],
        faces: [[0, 2, 1], [0, 3, 2]],
        attrIndices: [0, 0],
      },
      {
        stateId: 1,
        vertices: [[400, 0, 0], [600, 0, 0], [600, 0, 200], [400, 50, 200]],
        faces: [[0, 2, 1], [0, 3, 2]],
        attrIndices: [1, 1],
      },
    ],
    surfaceAttrs: [DEFAULT_SBC_ATTRS.ground, DEFAULT_SBC_ATTRS.climbWall],
    mergeQuads: true,
  });
  assert.equal(multi.stats.groupCount, 2);
  assert.equal(multi.stats.quadsMerged, 1);

  const bench = benchmarkGuRiseGuRoundtrip(multi.buffer, { label: 'synth-multi', isWall: false, mergeQuads: true });
  assert.equal(bench.groups.exact, true);
  assert.equal(bench.statesExact, true);
  assert.equal(bench.faces.exact, true);
  assert.equal(bench.links.exact, true);
  assert.equal(bench.primitives.origQuads, 1);
  assert.equal(bench.primitives.rtQuads, 1);
  assert.equal(bench.normalMatchPct, 100);
  assert.equal(bench.attrIdxMatchPct, 100);
  assert.equal(bench.edgeFlagMatchPct, 100);
  assert.ok(bench.maxVertErrCm < 1e-4);
  assert.equal(bench.roundtripByteExactParse, true);
});

// Optional real Rise .mcol.13020 verification when `--real-mcol <path>` is passed
const realIdx = process.argv.indexOf('--real-mcol');
if (realIdx !== -1 && process.argv[realIdx + 1]) {
  const realPath = process.argv[realIdx + 1];
  test(`Real Rise MCOL -> GU SBC verification (${path.basename(realPath)})`, () => {
    const raw = fs.readFileSync(realPath);
    const parsed = parseRiseMcol(raw, realPath);
    assert.ok(parsed.triCount > 0);
    const conv = convertRiseMcolToSbc(parsed, { scale: 100.0, cellSize: 300.0 });
    assert.ok(conv.ground || conv.wall, 'real MCOL should yield at least ground or wall SBC');
    if (conv.ground) {
      assert.equal(sha256(serializeSbc(conv.ground.verified)), sha256(conv.ground.buffer));
      console.log(`  real ground SBC: ${conv.ground.verified.faceCount} faces, ${conv.ground.verified.vertexCount} verts, grid ${conv.ground.stats.nx}x${conv.ground.stats.nz}, ${conv.ground.buffer.length} B`);
    }
    if (conv.wall) {
      assert.equal(sha256(serializeSbc(conv.wall.verified)), sha256(conv.wall.buffer));
      console.log(`  real wall SBC:   ${conv.wall.verified.faceCount} faces, ${conv.wall.verified.vertexCount} verts, grid ${conv.wall.stats.nx}x${conv.wall.stats.nz}, ${conv.wall.buffer.length} B`);
    }
  });
}

console.log(`rise-to-gu.selftest: ${passed}/${passed} assertions PASS`);
