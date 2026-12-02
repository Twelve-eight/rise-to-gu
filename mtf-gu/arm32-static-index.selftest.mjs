// Positive & Negative Self-Test Suite for `mtf-gu/arm32-static-index.mjs`.
// Pure synthetic clean-room tests — zero retail binary dependencies.

import assert from 'node:assert/strict';
import {
  clopperPearson95Lower,
  decodeArm32JumpTables,
  scanArm32PicRefs,
  extractPropertyRegistrations,
} from './arm32-static-index.mjs';

function writeWords(buf, byteOff, words) {
  for (let i = 0; i < words.length; i++) {
    buf.writeUInt32LE(words[i] >>> 0, byteOff + i * 4);
  }
}

// 1. Clopper-Pearson 95% exact bounds (positive + boundary controls)
{
  assert.equal(clopperPearson95Lower(0, 100), 0);
  assert.equal(clopperPearson95Lower(5, 0), 0);
  // Exact 100/100 two-sided 95% lower bound = 0.025^(1/100) = 96.378%
  const cp100 = clopperPearson95Lower(100, 100);
  assert.ok(Math.abs(cp100 - 96.38) < 0.05, `Expected ~96.38%, got ${cp100}`);
  // Benchmark: 5144 / 7106 -> 71.33%
  const cpMeter = clopperPearson95Lower(5144, 7106);
  assert.ok(Math.abs(cpMeter - 71.33) < 0.1, `Expected ~71.33%, got ${cpMeter}`);
}

// 2. Synthetic ARM32 PIC Jump Table (positive + negative out-of-bounds table control)
{
  const buf = Buffer.alloc(0x200, 0);
  // Function at VA 0x10..0x60 (textEndVa = 0x100):
  //   0x10: cmp r0, #2          (0xe3500002)
  //   0x14: bhi 0x50            (0x8a00000d)
  //   0x18: mov r0, r0, lsl #2  (0xe1a00100)
  //   0x1c: add r1, pc, #4      (0xe28f1004) -> tblBase = 0x1c + 8 + 4 = 0x28
  //   0x20: ldr r0, [r0, r1]    (0xe7900001)
  //   0x24: add pc, r0, r1      (0xe080f001)
  //   0x28: .word 0x10 (0x38), 0x18 (0x40), 0x20 (0x48)
  writeWords(buf, 0x10, [
    0xe3500002,
    0x8a00000d,
    0xe1a00100,
    0xe28f1004,
    0xe7900001,
    0xe080f001,
    0x00000010,
    0x00000018,
    0x00000020,
    0xe12fff1e,
  ]);
  const jts = decodeArm32JumpTables(buf, 0x10, 0x60, { textStartVa: 0, textEndVa: 0x100 });
  assert.equal(jts.length, 1);
  assert.equal(jts[0].count, 3);
  assert.deepEqual(jts[0].targets, [0x38, 0x40, 0x48]);

  // Negative control: corrupt one entry so target jumps past textEndVa (0x100) -> must reject table!
  buf.writeUInt32LE(0x00000200, 0x2c);
  const badJts = decodeArm32JumpTables(buf, 0x10, 0x60, { textStartVa: 0, textEndVa: 0x100 });
  assert.equal(badJts.length, 0, 'Must reject jump table containing out-of-bounds target');
}

// 3. Synthetic `-fPIC` GOT Base + Callback Ref + Vtable Store + Tail-Branch
{
  const buf = Buffer.alloc(0x300, 0);
  // textEndVa = 0x100, gotMinVa = 0x200
  // Put GOT base at 0x200; slot [0x200 + 0x10 = 0x210] holds singleton 0x400; slot [0x200 + 0x14 = 0x214] holds vtable 0x180
  buf.writeUInt32LE(0x00000400, 0x210);
  buf.writeUInt32LE(0x00000180, 0x214);
  // Literal at 0x50 holds delta from (0x24 + 8 = 0x2c) to 0x200 => 0x1d4
  buf.writeUInt32LE(0x000001d4, 0x50);
  // Function [0x20..0x48):
  //   0x20: ldr r4, [pc, #0x28]  (lit @ 0x20+8+0x28 = 0x50 -> 0x1d4) => 0xe59f4028
  //   0x24: add r4, pc, r4       (0x24+8+0x1d4 = 0x200)               => 0xe08f4004
  //   0x28: ldr r1, [r4, #0x10]  (slot 0x210 -> 0x400)                => 0xe5941010
  //   0x2c: ldr r2, [r4, #0x14]  (slot 0x214 -> 0x180)                => 0xe5942014
  //   0x30: str r2, [r0, #0]     (installs vtable 0x180 at [r0+0])    => 0xe5802000
  //   0x34: b 0x80               (tail-call to 0x80: off=(0x80-0x3c)>>2 = 0x11) => 0xea000011
  writeWords(buf, 0x20, [
    0xe59f4028,
    0xe08f4004,
    0xe5941010,
    0xe5942014,
    0xe5802000,
    0xea000011,
  ]);
  const res = scanArm32PicRefs(buf, 0x20, 0x48, { textStartVa: 0, textEndVa: 0x100, imgEndVa: 0x300, gotMinVa: 0x200 });
  assert.equal(res.gotLoads.length, 2);
  assert.equal(res.gotLoads[0].targetVa, 0x400);
  assert.equal(res.gotLoads[1].targetVa, 0x180);
  assert.equal(res.storedPtrs.length, 1);
  assert.equal(res.storedPtrs[0].valVa, 0x180);
  assert.equal(res.tailBranches.length, 1);
  assert.equal(res.tailBranches[0].targetVa, 0x80);
  assert.equal(res.tailBranches[0].unconditional, true);
}

// 4. Synthetic `extractPropertyRegistrations` (`stmib` + `movw/add` large offset >= 0x300 + leading-NUL check)
{
  const buf = Buffer.alloc(0x300, 0);
  // textEndVa = 0x100; place NUL-preceded string "mTestField\0" at 0x140
  buf[0x13f] = 0;
  buf.write('mTestField\0', 0x140, 'latin1');
  // Allocator stub at 0xc0; literal at 0x60 holds delta from (0x24 + 8 = 0x2c) to 0x140 => 0x114
  buf.writeUInt32LE(0x00000114, 0x60);
  // Builder function [0x10..0x50):
  //   0x10: mov r10, r0          (0xe1a0a000)
  //   0x14: mov r11, r1          (0xe1a0b001)
  //   0x18: mov r0, r11          (0xe1a0000b)
  //   0x1c: bl 0xc0              (off = (0xc0 - 0x24)>>2 = 0x27 => 0xeb000027)
  //   0x20: ldr r1, [pc, #0x38]  (lit @ 0x20+8+0x38 = 0x60 -> 0x114 => 0xe59f1038)
  //   0x24: add r1, pc, r1       (0x24+8+0x114 = 0x140 => 0xe08f1001)
  //   0x28: str r1, [r0, #0]     (0xe5801000)
  //   0x2c: mov r1, #12          (0xe3a0100c — f32 type 12)
  //   0x30: stmib r0, {r1, r10}  (0xe9800402)
  //   0x34: movw r1, #0x3b4      (0xe30013b4 — offset > 0x100!)
  //   0x38: add r1, r10, r1      (0xe08a1001)
  //   0x3c: str r1, [r0, #12]    (0xe580100c)
  writeWords(buf, 0x10, [
    0xe1a0a000,
    0xe1a0b001,
    0xe1a0000b,
    0xeb000027,
    0xe59f1038,
    0xe08f1001,
    0xe580100c ^ 0x0000000c, // 0xe5801000
    0xe3a0100c,
    0xe9800402,
    0xe30013b4,
    0xe08a1001,
    0xe580100c,
  ]);
  const propRes = extractPropertyRegistrations(buf, 0x10, 0x50, 0xc0, {
    textStartVa: 0,
    textEndVa: 0x100,
    imgEndVa: 0x300,
  });
  assert.equal(propRes.fields.length, 1);
  assert.equal(propRes.fields[0].fieldName, 'mTestField');
  assert.equal(propRes.fields[0].propType, 12);
  assert.equal(propRes.fields[0].byteOffset, 0x3b4);

  // Negative control: remove leading NUL before "mTestField" -> must reject mid-blob string!
  buf[0x13f] = 0x41; // 'A'
  const badPropRes = extractPropertyRegistrations(buf, 0x10, 0x50, 0xc0, {
    textStartVa: 0,
    textEndVa: 0x100,
    imgEndVa: 0x300,
  });
  assert.equal(badPropRes.fields.length, 0, 'Must reject string lacking preceding NUL byte');
}

console.log('arm32-static-index.selftest: 6/6 assertions PASS');
