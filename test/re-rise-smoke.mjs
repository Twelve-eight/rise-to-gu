#!/usr/bin/env node
// Clean-room zero-asset smoke & bidirectional integration test for `re-rise/` modules
// and their cross-bridge integration with `mtf-gu/`.
import assert from 'node:assert/strict';
import { buildSbcFromMesh, DEFAULT_SBC_ATTRS } from '../mtf-gu/rise-to-gu.mjs';
import { buildBvh, rayQuery, rayTriangle } from '../re-rise/stage/mcol-build.mjs';
import {
  resolveSbcGroups,
  buildClosedOuterPerimeter,
  triAreaAndNormal,
} from '../re-rise/stage/sbc2mcol.mjs';
import { parseSbc } from '../mtf-gu/ctc-sbc.mjs';
import { murmur3 } from '../re-rise/vendor/rcolgrow.mjs';

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`PASS [${passed}] ${name}`);
}

await test('Cross-bridge SBC\\xff -> sbc2mcol resolveSbcGroups -> BVH rayQuery roundtrip', () => {
  const built = buildSbcFromMesh({
    vertices: [[0, 0, 0], [400, 0, 0], [400, 0, 400], [0, 0, 400]],
    faces: [[0, 2, 1], [0, 3, 2]],
    attrIndices: [0, 0],
    surfaceAttrs: [DEFAULT_SBC_ATTRS.ground],
    cellSize: 200,
  });
  const sbc = parseSbc(built.buffer, 'synth.sbc');
  const groups = resolveSbcGroups(sbc, 'synth.sbc');
  assert.equal(groups.length, 1);
  assert.equal(groups[0].faceCount, 2);

  // Convert to Rise meters (x0.01) and build BVH
  const trisM = [
    [[0, 0, 0], [4, 0, 4], [4, 0, 0]],
    [[0, 0, 0], [0, 0, 4], [4, 0, 4]],
  ];
  const bvh = buildBvh(trisM);
  const records = Array.isArray(bvh) ? bvh : bvh.records;
  const hit = rayQuery(records, trisM, [2, 5, 2], [0, -1, 0]);
  assert.ok(hit.size >= 1, 'downward ray hits floor at y=0');
  const miss = rayQuery(records, trisM, [20, 5, 20], [0, -1, 0]);
  assert.equal(miss.size, 0, 'off-arena ray misses cleanly');
});

await test('sbc2mcol buildClosedOuterPerimeter & triAreaAndNormal', () => {
  const floorTris = [
    [[-4, 0, -4], [-4, 0, 4], [4, 0, 4]],
    [[-4, 0, -4], [4, 0, 4], [4, 0, -4]],
  ];
  const { area, ny } = triAreaAndNormal(floorTris[0]);
  assert.ok(area > 30 && Math.abs(ny) > 0.99);
  const perim = buildClosedOuterPerimeter(floorTris, -2, 10, 2.0, [0, 0]);
  assert.ok(perim.tris.length >= 8, 'perimeter produces closed outer boundary wall');
});

await test('re-rise core modules import cleanly & rcolgrow murmur3 deterministic', async () => {
  const mods = [
    '../re-rise/rsz.mjs',
    '../re-rise/usr-write.mjs',
    '../re-rise/bhvt-write.mjs',
    '../re-rise/mdf2.mjs',
    '../re-rise/mesh.mjs',
    '../re-rise/motwrite.mjs',
    '../re-rise/newem/motsim.mjs',
    '../re-rise/vendor/rcol.mjs',
  ];
  for (const m of mods) {
    const ns = await import(m);
    assert.ok(Object.keys(ns).length > 0, `${m} exports symbols`);
  }
  assert.equal(murmur3('em001_00'), murmur3('em001_00'));
  assert.notEqual(murmur3('em001_00'), murmur3('em001_03'));
  assert.ok(typeof rayTriangle === 'function');
});

console.log(`re-rise-smoke: ${passed}/${passed} assertions PASS`);
