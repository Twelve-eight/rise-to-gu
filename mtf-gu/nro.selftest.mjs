// Pure synthetic clean-room positive/negative self-test suite for `mtf-gu/nro.mjs`:
//   Synthetic ARM32 NRO0 + MOD0 + PT_DYNAMIC + .dynsym + .dynstr + DT_HASH / DT_GNU_HASH +
//   .rel.dyn / .rel.plt + ASET + negative mutants + synthetic ARM32 flat-image hook & vtable
//   checks + CLI checks. Zero external dependencies, zero retail assets.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  MHGU_140_TEXT_START,
  MHGU_140_TEXT_END,
  ARM32_BX_LR,
  DT_TAG,
  parseNro,
  inspectNro,
  analyzeArm32Instruction,
  checkArm32HookSafety,
  checkVtableSlot,
} from './nro.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, 'nro.mjs');
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'rise-to-gu-nro-selftest-'));

const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env },
  });
}

function buildSyntheticNro({
  hashStyle = 'sysv',
  exportsList = [
    { name: 'forge_onLoad', addr: 0x0100, size: 0x20, bind: 1, type: 2, shndx: 1 },
    { name: 'forge_onInit', addr: 0x0140, size: 0x30, bind: 2, type: 2, shndx: 1 },
  ],
  importsList = [
    { name: 'forge_hook_create', bind: 1, type: 0 },
    { name: 'forge_log', bind: 1, type: 0 },
  ],
  includeLocalSection = true,
  needed = ['libforge.so'],
  dsoHandleOffset = 0x3080,
  bssSize = 0x1000,
  appendAset = false,
  buildIdHex = '0123456789abcdef0123456789abcdefdeadbeefcafebabe1122334455667788',
} = {}) {
  const textOff = 0x0000;
  const textSize = 0x1000;
  const roOff = 0x1000;
  const roSize = 0x1000;
  const dataOff = 0x2000;
  const dataSize = 0x1000;
  const nroSize = 0x3000;

  const base = Buffer.alloc(nroSize, 0);

  base.writeUInt32LE(0xea00001e, 0x00);
  base.writeUInt32LE(roOff, 0x04);
  base.write('NRO0', 0x10, 'latin1');
  base.writeUInt32LE(0, 0x14);
  base.writeUInt32LE(nroSize, 0x18);
  base.writeUInt32LE(0, 0x1c);
  base.writeUInt32LE(textOff, 0x20);
  base.writeUInt32LE(textSize, 0x24);
  base.writeUInt32LE(roOff, 0x28);
  base.writeUInt32LE(roSize, 0x2c);
  base.writeUInt32LE(dataOff, 0x30);
  base.writeUInt32LE(dataSize, 0x34);
  base.writeUInt32LE(bssSize, 0x38);
  Buffer.from(buildIdHex, 'hex').copy(base, 0x40, 0, 32);
  base.writeUInt32LE(dsoHandleOffset, 0x60);

  const strChunks = [Buffer.from([0])];
  const strOffsets = new Map([['', 0]]);
  let strCursor = 1;
  function internStr(s) {
    if (strOffsets.has(s)) return strOffsets.get(s);
    const b = Buffer.from(s + '\0', 'utf8');
    strOffsets.set(s, strCursor);
    strChunks.push(b);
    strCursor += b.length;
    return strOffsets.get(s);
  }
  for (const n of needed) internStr(n);

  const syms = [
    { name: '', addr: 0, size: 0, bind: 0, type: 0, shndx: 0 },
  ];
  if (includeLocalSection) {
    syms.push({ name: '', addr: 0x0, size: 0, bind: 0, type: 3, shndx: 1 });
  }
  const importStartIdx = syms.length;
  for (const imp of importsList) {
    internStr(imp.name);
    syms.push({ name: imp.name, addr: 0, size: 0, bind: imp.bind ?? 1, type: imp.type ?? 0, shndx: 0 });
  }
  const exportStartIdx = syms.length;
  for (const exp of exportsList) {
    internStr(exp.name);
    syms.push({
      name: exp.name,
      addr: exp.addr,
      size: exp.size ?? 0,
      bind: exp.bind ?? 1,
      type: exp.type ?? 2,
      shndx: exp.shndx ?? 1,
    });
  }

  const dynstrBuf = Buffer.concat(strChunks);
  const mod0Off = roOff;
  const dynOff = dataOff;

  base.write('MOD0', mod0Off, 'latin1');
  base.writeInt32LE(dynOff - mod0Off, mod0Off + 0x04);
  base.writeInt32LE(nroSize - mod0Off, mod0Off + 0x08);
  base.writeInt32LE(nroSize + bssSize - mod0Off, mod0Off + 0x0c);
  base.writeInt32LE(0, mod0Off + 0x10);
  base.writeInt32LE(0, mod0Off + 0x14);
  base.writeInt32LE(nroSize - mod0Off, mod0Off + 0x18);

  let cur = mod0Off + 0x20;
  const align4 = v => (v + 3) & ~3;

  const symtabOff = cur;
  for (let i = 0; i < syms.length; i++) {
    const s = syms[i];
    const o = symtabOff + i * 16;
    base.writeUInt32LE(strOffsets.get(s.name), o + 0x00);
    base.writeUInt32LE(s.addr >>> 0, o + 0x04);
    base.writeUInt32LE(s.size >>> 0, o + 0x08);
    base[o + 0x0c] = ((s.bind & 0xf) << 4) | (s.type & 0xf);
    base[o + 0x0d] = 0;
    base.writeUInt16LE(s.shndx, o + 0x0e);
  }
  cur = align4(symtabOff + syms.length * 16);

  const strtabOff = cur;
  dynstrBuf.copy(base, strtabOff);
  const strsz = dynstrBuf.length;
  cur = align4(strtabOff + strsz);

  let hashOff = null;
  let gnuHashOff = null;
  if (hashStyle === 'sysv') {
    hashOff = cur;
    const nbucket = 4;
    const nchain = syms.length;
    base.writeUInt32LE(nbucket, hashOff);
    base.writeUInt32LE(nchain, hashOff + 4);
    cur = align4(hashOff + 8 + (nbucket + nchain) * 4);
  } else {
    gnuHashOff = cur;
    const nbuckets = 2;
    const symoffset = exportStartIdx;
    const bloomSize = 1;
    const bloomShift = 5;
    base.writeUInt32LE(nbuckets, gnuHashOff + 0);
    base.writeUInt32LE(symoffset, gnuHashOff + 4);
    base.writeUInt32LE(bloomSize, gnuHashOff + 8);
    base.writeUInt32LE(bloomShift, gnuHashOff + 12);
    base.writeUInt32LE(0xffffffff, gnuHashOff + 16);
    const bucketsOff = gnuHashOff + 16 + bloomSize * 4;
    const hasExports = exportsList.length > 0;
    base.writeUInt32LE(hasExports ? symoffset : 0, bucketsOff);
    base.writeUInt32LE(0, bucketsOff + 4);
    const chainsOff = bucketsOff + nbuckets * 4;
    for (let k = 0; k < exportsList.length; k++) {
      const isLast = k === exportsList.length - 1;
      base.writeUInt32LE(0x12345600 | (isLast ? 1 : 0), chainsOff + k * 4);
    }
    cur = align4(chainsOff + exportsList.length * 4);
  }

  const relOff = cur;
  const relEntries = [
    { offset: 0x2400, sym: 0, type: 23 },
    { offset: 0x2404, sym: 0, type: 23 },
  ];
  if (importsList.length > 0) {
    relEntries.push({ offset: 0x2408, sym: importStartIdx, type: 21 });
  }
  if (exportsList.length > 0) {
    relEntries.push({ offset: 0x240c, sym: exportStartIdx, type: 2 });
  }
  for (let i = 0; i < relEntries.length; i++) {
    const r = relEntries[i];
    base.writeUInt32LE(r.offset, relOff + i * 8);
    base.writeUInt32LE(((r.sym << 8) | (r.type & 0xff)) >>> 0, relOff + i * 8 + 4);
  }
  const relsz = relEntries.length * 8;
  cur = align4(relOff + relsz);

  const jmprelOff = cur;
  const jmprelEntries = importsList.map((_, i) => ({
    offset: 0x2500 + i * 4,
    sym: importStartIdx + i,
    type: 22,
  }));
  for (let i = 0; i < jmprelEntries.length; i++) {
    const r = jmprelEntries[i];
    base.writeUInt32LE(r.offset, jmprelOff + i * 8);
    base.writeUInt32LE(((r.sym << 8) | (r.type & 0xff)) >>> 0, jmprelOff + i * 8 + 4);
  }
  const pltrelsz = jmprelEntries.length * 8;

  const dynEntries = [];
  for (const n of needed) dynEntries.push([DT_TAG.DT_NEEDED, strOffsets.get(n)]);
  dynEntries.push([DT_TAG.DT_STRTAB, strtabOff]);
  dynEntries.push([DT_TAG.DT_STRSZ, strsz]);
  dynEntries.push([DT_TAG.DT_SYMTAB, symtabOff]);
  dynEntries.push([DT_TAG.DT_SYMENT, 16]);
  if (hashOff !== null) dynEntries.push([DT_TAG.DT_HASH, hashOff]);
  if (gnuHashOff !== null) dynEntries.push([DT_TAG.DT_GNU_HASH, gnuHashOff]);
  dynEntries.push([DT_TAG.DT_REL, relOff]);
  dynEntries.push([DT_TAG.DT_RELSZ, relsz]);
  dynEntries.push([DT_TAG.DT_RELENT, 8]);
  dynEntries.push([DT_TAG.DT_JMPREL, jmprelOff]);
  dynEntries.push([DT_TAG.DT_PLTRELSZ, pltrelsz]);
  dynEntries.push([DT_TAG.DT_PLTREL, DT_TAG.DT_REL]);
  dynEntries.push([DT_TAG.DT_NULL, 0]);

  for (let i = 0; i < dynEntries.length; i++) {
    base.writeInt32LE(dynEntries[i][0] | 0, dynOff + i * 8);
    base.writeUInt32LE(dynEntries[i][1] >>> 0, dynOff + i * 8 + 4);
  }

  if (appendAset) {
    const aset = Buffer.alloc(0x40, 0);
    aset.write('ASET', 0, 'latin1');
    return Buffer.concat([base, aset]);
  }
  return base;
}

function buildSyntheticFlat() {
  const headerOffset = 0x100;
  const buf = Buffer.alloc(headerOffset + 0x800, 0);
  const wr = (vaddr, word) => buf.writeUInt32LE(word >>> 0, vaddr + headerOffset);

  wr(0x0100, 0xe92d4010);
  wr(0x0104, 0xe24dd008);

  wr(0x0120, ARM32_BX_LR);
  wr(0x0124, 0xe3011053);

  wr(0x0140, 0xe59f0010);
  wr(0x0144, 0xe1a01000);

  wr(0x0160, 0xe28f1020);
  wr(0x0164, 0xe3a00000);

  wr(0x0180, 0xe92d4010);
  wr(0x0184, 0x0a00000f);

  wr(0x01a0, 0xeb000016);
  wr(0x01a4, 0xe3a00001);

  wr(0x01c0, 0xed9f0a04);
  wr(0x01c4, ARM32_BX_LR);

  wr(0x01e0, 0xe92d4010);
  wr(0x01e4, 0xe080100f);

  wr(0x0200, 0xe1a0f00e);
  wr(0x0204, 0xe1a00000);

  wr(0x0220, 0xea0a6112);
  wr(0x0224, 0xe92d4070);

  wr(0x0240, 0xec9f0a04);
  wr(0x0244, 0xe1a00000);

  wr(0x0260, 0xe92d4010);
  wr(0x0264, 0xe1d0f0b0);

  wr(0x0400, 0x0100);
  wr(0x0404, 0x0120);
  wr(0x0408, 0x01500000);
  wr(0x040c, 0x00000000);

  return buf;
}

let passed = 0;

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}`);
    console.error(err);
    process.exit(1);
  }
}

try {
  check('T1.01 Synthetic ARM32 NRO0 + MOD0 + DT_HASH full parse & relocation distribution', () => {
    const buf = buildSyntheticNro({ hashStyle: 'sysv' });
    const parsed = parseNro(buf, 'synthetic-sysv.nro');

    assert.equal(parsed.header.magic, 'NRO0');
    assert.equal(parsed.header.version, 0);
    assert.equal(parsed.header.size, 0x3000);
    assert.equal(parsed.header.startInstruction, 0xea00001e);
    assert.equal(parsed.header.mod0Offset, 0x1000);
    assert.equal(parsed.header.dsoHandleOffset, 0x3080);
    assert.equal(parsed.header.bssSize, 0x1000);
    assert.equal(parsed.header.buildId.length, 64);
    assert.equal(parsed.header.buildId, parsed.header.moduleId);
    assert.equal(parsed.sha256, sha256(buf));

    assert.equal(parsed.header.segments.text.offset, 0x0);
    assert.equal(parsed.header.segments.text.size, 0x1000);
    assert.equal(parsed.header.segments.ro.offset, 0x1000);
    assert.equal(parsed.header.segments.ro.size, 0x1000);
    assert.equal(parsed.header.segments.data.offset, 0x2000);
    assert.equal(parsed.header.segments.data.size, 0x1000);

    assert.equal(parsed.mod0.magic, 'MOD0');
    assert.equal(parsed.mod0.dynamicOffset, 0x2000);
    assert.equal(parsed.mod0.bssStart, 0x3000);
    assert.equal(parsed.mod0.bssEnd, 0x4000);
    assert.equal(parsed.dynamic.hashSource, 'DT_HASH');
    assert.deepEqual(parsed.dynamic.needed, ['libforge.so']);

    assert.equal(parsed.localSymbols.length, 1);
    assert.deepEqual(
      parsed.exports.map(e => [e.name, e.address, e.bindName, e.typeName, e.segment]),
      [
        ['forge_onLoad', 0x0100, 'GLOBAL', 'FUNC', 'text'],
        ['forge_onInit', 0x0140, 'WEAK', 'FUNC', 'text'],
      ],
    );
    assert.deepEqual(
      parsed.imports.map(e => [e.name, e.bindName, e.typeName]),
      [
        ['forge_hook_create', 'GLOBAL', 'NOTYPE'],
        ['forge_log', 'GLOBAL', 'NOTYPE'],
      ],
    );

    assert.equal(parsed.relocations.totalCount, 6);
    assert.deepEqual(parsed.relocations.summary, {
      R_ARM_RELATIVE: 2,
      R_ARM_GLOB_DAT: 1,
      R_ARM_JUMP_SLOT: 2,
      R_ARM_ABS32: 1,
      other: 0,
    });
  });

  check('T1.02 Synthetic ARM32 NRO0 with DT_GNU_HASH symbol count derivation', () => {
    const buf = buildSyntheticNro({ hashStyle: 'gnu' });
    const parsed = parseNro(buf, 'synthetic-gnu.nro');
    assert.equal(parsed.dynamic.hashSource, 'DT_GNU_HASH');
    assert.equal(parsed.exports.length, 2);
    assert.equal(parsed.imports.length, 2);
    assert.equal(parsed.exports[0].name, 'forge_onLoad');
    assert.equal(parsed.imports[1].name, 'forge_log');
  });

  check('T1.03 Synthetic NRO0 with ASET footer passes; non-ASET trailing bytes rejected', () => {
    const asetBuf = buildSyntheticNro({ appendAset: true });
    const parsed = parseNro(asetBuf, 'with-aset.nro');
    assert.deepEqual(parsed.header.assetSection, { offset: 0x3000, size: 0x40 });

    const garbageBuf = Buffer.from(asetBuf);
    garbageBuf.write('JUNK', 0x3000, 'latin1');
    assert.throws(() => parseNro(garbageBuf, 'garbage-tail.nro'), /without ASET footer/);
  });

  check('T1.04 inspectNro whitelist PASS control (allowedExports + allowedImports)', () => {
    const buf = buildSyntheticNro();
    const report = inspectNro(buf, {
      label: 'policy-pass.nro',
      allowedExports: ['forge_onLoad', /^forge_onInit$/],
      allowedImports: new Set(['forge_hook_create', 'forge_log']),
    });
    assert.equal(report.policy.checked, true);
    assert.equal(report.policy.compliant, true);
    assert.equal(report.policy.violations.length, 0);
    assert.equal(report.segments.length, 4);
    assert.equal(report.sha256, sha256(buf));
  });

  check('T1.05 inspectNro whitelist FAIL control (disallowed export blocked)', () => {
    const buf = buildSyntheticNro();
    const report = inspectNro(buf, {
      allowedExports: ['forge_onLoad'],
      allowedImports: ['forge_hook_create', 'forge_log'],
    });
    assert.equal(report.policy.checked, true);
    assert.equal(report.policy.compliant, false);
    assert.deepEqual(report.policy.disallowedExports.map(e => e.name), ['forge_onInit']);
    assert.equal(report.policy.disallowedImports.length, 0);
  });

  check('T1.06 inspectNro whitelist FAIL control (disallowed import blocked)', () => {
    const buf = buildSyntheticNro();
    const report = inspectNro(buf, {
      allowedExports: ['forge_onLoad', 'forge_onInit'],
      allowedImports: ['forge_log'],
    });
    assert.equal(report.policy.checked, true);
    assert.equal(report.policy.compliant, false);
    assert.deepEqual(report.policy.disallowedImports.map(e => e.name), ['forge_hook_create']);
    assert.equal(report.policy.disallowedExports.length, 0);
  });

  check('T1.07 Negative controls: bad NRO0 magic, tiny buffer, truncated size, bad version', () => {
    assert.throws(() => parseNro(Buffer.alloc(0x40)), /buffer too small/);

    const badMagic = buildSyntheticNro();
    badMagic.write('NSO0', 0x10, 'latin1');
    assert.throws(() => parseNro(badMagic), /bad NRO magic/);

    const badVer = buildSyntheticNro();
    badVer.writeUInt32LE(2, 0x14);
    assert.throws(() => parseNro(badVer), /unsupported NRO0 format version/);

    const trunc = buildSyntheticNro().subarray(0, 0x2800);
    assert.throws(() => parseNro(trunc), /truncated NRO0/);
  });

  check('T1.08 Negative controls: overlapping segments & out-of-bounds segments rejected', () => {
    const overlap = buildSyntheticNro();
    overlap.writeUInt32LE(0x1400, 0x24);
    assert.throws(() => parseNro(overlap), /overlap/);

    const oobData = buildSyntheticNro();
    oobData.writeUInt32LE(0x1800, 0x34);
    assert.throws(() => parseNro(oobData), /exceeds NRO size/);

    const badOrder = buildSyntheticNro();
    badOrder.writeUInt32LE(0x2000, 0x28);
    badOrder.writeUInt32LE(0x0800, 0x2c);
    badOrder.writeUInt32LE(0x1000, 0x30);
    badOrder.writeUInt32LE(0x0800, 0x34);
    assert.throws(() => parseNro(badOrder), /out of order/);
  });

  check('T1.09 Negative controls: truncated/OOB MOD0, bad MOD0 magic, unterminated PT_DYNAMIC', () => {
    const badMod0Off = buildSyntheticNro();
    badMod0Off.writeUInt32LE(0x2ff0, 0x04);
    assert.throws(() => parseNro(badMod0Off), /MOD0 offset/);

    const badMod0Magic = buildSyntheticNro();
    badMod0Magic.write('NOPE', 0x1000, 'latin1');
    assert.throws(() => parseNro(badMod0Magic), /bad MOD0 magic/);

    const badMod0Dyn = buildSyntheticNro();
    badMod0Dyn.writeInt32LE(0x9000, 0x1004);
    assert.throws(() => parseNro(badMod0Dyn), /MOD0 dynamicOffset/);

    const noNullDyn = buildSyntheticNro();
    for (let o = 0x2000; o < 0x3000; o += 8) {
      noNullDyn.writeInt32LE(DT_TAG.DT_FLAGS, o);
      noNullDyn.writeUInt32LE(0, o + 4);
    }
    assert.throws(() => parseNro(noNullDyn), /missing DT_NULL/);
  });

  check('T1.10 Negative controls: OOB st_name in .dynsym and OOB r_sym in .rel.dyn', () => {
    const badSymName = buildSyntheticNro();
    const parsedOk = parseNro(badSymName);
    const symtabOff = parsedOk.dynamic.tags.DT_SYMTAB;
    badSymName.writeUInt32LE(0x9999, symtabOff + 16);
    assert.throws(() => parseNro(badSymName), /st_name/);

    const badRelSym = buildSyntheticNro();
    const relOff = parsedOk.dynamic.tags.DT_REL;
    badRelSym.writeUInt32LE(((99 << 8) | 21) >>> 0, relOff + 4);
    assert.throws(() => parseNro(badRelSym), /r_sym/);
  });

  check('T1.11 checkArm32HookSafety PASS control: legal push {r4, lr}; sub sp, sp, #8', () => {
    const flat = buildSyntheticFlat();
    const report = checkArm32HookSafety(flat, [
      { name: 'legal_fn', vaddr: 0x0100, expectedWord0: 0xe92d4010, expectedWord1: 0xe24dd008 },
    ]);
    assert.equal(report.ok, true);
    assert.equal(report.safeCount, 1);
    assert.equal(report.results[0].status, 'SAFE');
    assert.equal(report.results[0].recommendation, 'inline-hook-ok');
    assert.equal(report.results[0].disasm0, 'push {r4, lr}');
    assert.equal(report.results[0].disasm1, 'sub sp, sp, #0x8');
  });

  check('T1.12 checkArm32HookSafety FAIL control: 4B bx lr (0xe12fff1e) & mov pc, lr stubs blocked', () => {
    const flat = buildSyntheticFlat();
    const report = checkArm32HookSafety(flat, [
      { name: 'bx_lr_stub', vaddr: 0x0120 },
      { name: 'mov_pc_lr_stub', vaddr: 0x0200 },
    ]);
    assert.equal(report.ok, false);
    assert.equal(report.unsafeCount, 2);
    assert.equal(report.results[0].hazards[0].code, 'BX_LR_STUB_4B');
    assert.equal(report.results[0].recommendation, 'use-vtable-slot-overwrite');
    assert.equal(report.results[0].disasm0, 'bx lr');
    assert.equal(report.results[1].hazards[0].code, 'RETURN_STUB_4B');
    assert.equal(report.results[1].recommendation, 'use-vtable-slot-overwrite');
  });

  check('T1.13 checkArm32HookSafety FAIL control: all PC-relative instruction classes flagged', () => {
    const flat = buildSyntheticFlat();
    const report = checkArm32HookSafety(flat, [
      { name: 'ldr_pc', vaddr: 0x0140 },
      { name: 'add_pc_imm', vaddr: 0x0160 },
      { name: 'cond_branch_w1', vaddr: 0x0180 },
      { name: 'bl_w0', vaddr: 0x01a0 },
      { name: 'vldr_pc', vaddr: 0x01c0 },
      { name: 'add_pc_reg_w1', vaddr: 0x01e0 },
    ]);
    assert.equal(report.ok, false);
    assert.equal(report.unsafeCount, 6);

    const byName = Object.fromEntries(report.results.map(r => [r.name, r]));
    assert.equal(byName.ldr_pc.hazards[0].code, 'PC_RELATIVE_INSTRUCTION');
    assert.equal(byName.ldr_pc.hazards[0].pcRelKind, 'ldr-literal');
    assert.equal(byName.ldr_pc.hazards[0].targetAddr, 0x0140 + 8 + 0x10);

    assert.equal(byName.add_pc_imm.hazards[0].pcRelKind, 'data-proc-pc');
    assert.equal(byName.add_pc_imm.hazards[0].targetAddr, 0x0160 + 8 + 0x20);

    assert.equal(byName.cond_branch_w1.hazards[0].wordIndex, 1);
    assert.equal(byName.cond_branch_w1.hazards[0].pcRelKind, 'branch');

    assert.equal(byName.bl_w0.hazards[0].pcRelKind, 'branch');
    assert.equal(byName.bl_w0.hazards[0].targetAddr, 0x0200);

    assert.equal(byName.vldr_pc.hazards[0].pcRelKind, 'vldr-literal');
    assert.equal(byName.vldr_pc.hazards[0].targetAddr, 0x01c0 + 8 + 0x10);

    assert.equal(byName.add_pc_reg_w1.hazards[0].wordIndex, 1);
    assert.equal(byName.add_pc_reg_w1.hazards[0].pcRelKind, 'data-proc-pc');

    const detourInfo = analyzeArm32Instruction(0xe51ff004, 0x1000);
    assert.equal(detourInfo.isPcRelative, true);
    assert.equal(detourInfo.writesPc, true);
    assert.equal(detourInfo.targetAddr, 0x1004);
  });

  check('T1.14 checkArm32HookSafety FAIL controls: word0/word1 mismatch, unaligned, out-of-.text', () => {
    const flat = buildSyntheticFlat();
    const report = checkArm32HookSafety(flat, [
      { name: 'bad_w0', vaddr: 0x0100, expectedWord0: 0xdeadbeef },
      { name: 'bad_w1', vaddr: 0x0100, expectedWord0: 0xe92d4010, expectedWord1: 0xbadc0ffe },
      { name: 'unaligned', vaddr: 0x0102 },
      { name: 'oob_text', vaddr: MHGU_140_TEXT_END },
    ]);
    assert.equal(report.ok, false);
    assert.equal(report.results[0].hazards[0].code, 'EXPECTED_WORD0_MISMATCH');
    assert.equal(report.results[1].hazards[0].code, 'EXPECTED_WORD1_MISMATCH');
    assert.equal(report.results[2].hazards[0].code, 'UNALIGNED_VADDR');
    assert.equal(report.results[3].hazards[0].code, 'OUT_OF_TEXT_RANGE');
  });

  check('T1.15 checkVtableSlot PASS & FAIL controls (legal fn, bx lr stub, target mismatch, OOB)', () => {
    const flat = buildSyntheticFlat();

    const okFn = checkVtableSlot(flat, 0x0400, 0x00, 0x0100);
    assert.equal(okFn.ok, true);
    assert.equal(okFn.targetVaddr, 0x0100);
    assert.equal(okFn.targetWord0, 0xe92d4010);
    assert.equal(okFn.targetIsBxLrStub, false);

    const okStub = checkVtableSlot(flat, 0x0400, 0x04, 0x0120);
    assert.equal(okStub.ok, true);
    assert.equal(okStub.targetVaddr, 0x0120);
    assert.equal(okStub.targetWord0, ARM32_BX_LR);
    assert.equal(okStub.targetIsBxLrStub, true);

    const mismatch = checkVtableSlot(flat, 0x0400, 0x00, 0x0120);
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.errors[0], /mismatch/);

    const oobTarget = checkVtableSlot(flat, 0x0400, 0x08);
    assert.equal(oobTarget.ok, false);
    assert.match(oobTarget.errors[0], /outside \.text/);

    const badAlign = checkVtableSlot(flat, 0x0400, 0x02);
    assert.equal(badAlign.ok, false);
    assert.match(badAlign.errors[0], /not 4-byte aligned/);
  });

  check('T1.16 CLI inspect, hook-check, vtable-check exit codes & JSON output', () => {
    const nroPath = path.join(TMP_ROOT, 'sample.nro');
    const flatPath = path.join(TMP_ROOT, 'sample.flat.bin');
    fs.writeFileSync(nroPath, buildSyntheticNro());
    fs.writeFileSync(flatPath, buildSyntheticFlat());

    const rInspect = runCli(['inspect', nroPath, '--json']);
    assert.equal(rInspect.status, 0, rInspect.stderr);
    const jInspect = JSON.parse(rInspect.stdout);
    assert.equal(jInspect.exportCount, 2);
    assert.equal(jInspect.importCount, 2);

    const rPolFail = runCli(['inspect', nroPath, '--allow-export', 'forge_onLoad', '--json']);
    assert.equal(rPolFail.status, 1);
    assert.equal(JSON.parse(rPolFail.stdout).policy.compliant, false);

    const rHookOk = runCli(['hook-check', flatPath, '0x100:0xe92d4010:0xe24dd008', '--json']);
    assert.equal(rHookOk.status, 0, rHookOk.stderr);
    assert.equal(JSON.parse(rHookOk.stdout).ok, true);

    const rHookBad = runCli(['hook-check', flatPath, '0x120', '--json']);
    assert.equal(rHookBad.status, 1);
    assert.equal(JSON.parse(rHookBad.stdout).results[0].hazards[0].code, 'BX_LR_STUB_4B');

    const rVtOk = runCli(['vtable-check', flatPath, '0x400', '0x4', '0x120', '--json']);
    assert.equal(rVtOk.status, 0, rVtOk.stderr);
    assert.equal(JSON.parse(rVtOk.stdout).targetIsBxLrStub, true);

    const rBadCmd = runCli(['bogus', nroPath]);
    assert.equal(rBadCmd.status, 2);
  });

  check('T1.17 Adversarial F1 & F1b: NULL vtable slot and NSO header vaddr 0x0 rejected', () => {
    assert.equal(MHGU_140_TEXT_START, 0x100);
    const flat = buildSyntheticFlat();

    const nullVtDefault = checkVtableSlot(flat, 0x0400, 0x0c);
    assert.equal(nullVtDefault.ok, false);
    assert.equal(nullVtDefault.targetVaddr, 0);
    assert.equal(nullVtDefault.targetInText, false);
    assert.match(nullVtDefault.errors[0], /NULL/);

    const nullVtZeroStart = checkVtableSlot(flat, 0x0400, 0x0c, { textStart: 0 });
    assert.equal(nullVtZeroStart.ok, false);
    assert.equal(nullVtZeroStart.targetVaddr, 0);
    assert.match(nullVtZeroStart.errors[0], /NULL/);

    const hdrHook = checkArm32HookSafety(flat, [{ name: 'nso_header_0x0', vaddr: 0x0 }]);
    assert.equal(hdrHook.ok, false);
    assert.equal(hdrHook.results[0].status, 'UNSAFE');
    assert.equal(hdrHook.results[0].hazards[0].code, 'OUT_OF_TEXT_RANGE');
    assert.equal(hdrHook.results[0].recommendation, 'fix-target-or-version');
  });

  check('T1.18 Adversarial F2 & m1: vldmia pc, ldrh pc, and 4B tail-call thunk safety', () => {
    const vldm = analyzeArm32Instruction(0xec9f0a04, 0x0240);
    assert.equal(vldm.isPcRelative, true);
    assert.equal(vldm.pcRelKind, 'vldm-pc');
    assert.equal(vldm.disasm, 'vldmia pc, {s0-s3}');
    assert.equal(vldm.targetAddr, 0x0248);

    const ldrhPc = analyzeArm32Instruction(0xe1d0f0b0, 0x0264);
    assert.equal(ldrhPc.writesPc, true);
    assert.match(ldrhPc.disasm, /^ldrh pc,/);

    const flat = buildSyntheticFlat();
    const report = checkArm32HookSafety(flat, [
      { name: 'tail_thunk_4b', vaddr: 0x0220 },
      { name: 'vldmia_pc', vaddr: 0x0240 },
      { name: 'ldrh_pc_w1', vaddr: 0x0260 },
    ]);
    assert.equal(report.ok, false);
    assert.equal(report.unsafeCount, 3);

    assert.equal(report.results[0].status, 'UNSAFE');
    assert.equal(report.results[0].hazards[0].code, 'TAIL_BRANCH_THUNK_4B');
    assert.equal(report.results[0].recommendation, 'use-vtable-slot-overwrite');

    assert.equal(report.results[1].hazards[0].code, 'PC_RELATIVE_INSTRUCTION');
    assert.equal(report.results[1].hazards[0].pcRelKind, 'vldm-pc');
    assert.equal(report.results[2].hazards[0].code, 'PC_WRITE_IN_PROLOGUE');
  });

  check('T1.19 Adversarial F3: empty DT_GNU_HASH (maxBucket=0, symoffset=0) yields derivedSymCount=0', () => {
    const buf = buildSyntheticNro({ hashStyle: 'gnu', exportsList: [], importsList: [], includeLocalSection: false });
    const parsed0 = parseNro(buf);
    const gnuOff = parsed0.dynamic.tags.DT_GNU_HASH;
    buf.writeUInt32LE(0, gnuOff + 4);
    for (let o = parsed0.mod0.dynamicOffset; o < 0x3000; o += 8) {
      const tag = buf.readInt32LE(o);
      if (tag === 0) break;
      if (tag === DT_TAG.DT_RELSZ || tag === DT_TAG.DT_PLTRELSZ) {
        buf.writeUInt32LE(0, o + 4);
      }
    }
    const parsed = parseNro(buf, 'f3-empty-gnu-hash.nro');
    assert.equal(parsed.dynamic.hashSource, 'DT_GNU_HASH');
    assert.equal(parsed.dynamic.gnuHashTable.derivedSymCount, 0);
    assert.equal(parsed.symbols.length, 0);
    assert.equal(parsed.exports.length, 0);
  });

  check('T1.20 Adversarial F4 (B1a): DT_SYMTAB without hash/bounds & r_sym with symbolCount=0 fail closed', () => {
    const buf = buildSyntheticNro({
      hashStyle: 'sysv',
      exportsList: [{ name: 'evil_export', addr: 0x0100, size: 0x10, bind: 1, type: 2, shndx: 1 }],
      importsList: [],
    });
    const okParsed = parseNro(buf);
    const dynOff = okParsed.mod0.dynamicOffset;
    const origSymtab = okParsed.dynamic.tags.DT_SYMTAB;
    const origStrtab = okParsed.dynamic.tags.DT_STRTAB;
    const origStrsz = okParsed.dynamic.tags.DT_STRSZ;
    const origRel = okParsed.dynamic.tags.DT_REL;

    const newStrtab = 0x1600;
    const newSymtab = 0x1700;
    buf.copy(buf, newStrtab, origStrtab, origStrtab + origStrsz);
    buf.copy(buf, newSymtab, origSymtab, origSymtab + okParsed.symbols.length * 16);
    buf.writeUInt32LE(((500 << 8) | 21) >>> 0, origRel + 4);

    const entries = [
      [DT_TAG.DT_STRTAB, newStrtab],
      [DT_TAG.DT_STRSZ, origStrsz],
      [DT_TAG.DT_SYMTAB, newSymtab],
      [DT_TAG.DT_SYMENT, 16],
      [DT_TAG.DT_REL, origRel],
      [DT_TAG.DT_RELSZ, 8],
      [DT_TAG.DT_RELENT, 8],
      [DT_TAG.DT_NULL, 0],
    ];
    for (let i = 0; i < entries.length; i++) {
      buf.writeInt32LE(entries[i][0], dynOff + i * 8);
      buf.writeUInt32LE(entries[i][1] >>> 0, dynOff + i * 8 + 4);
    }

    assert.throws(
      () => inspectNro(buf, { label: 'f4-no-hash.nro', allowedExports: ['only_safe'] }),
      /fail-closed|cannot determine symbol count/,
    );

    const f4RelBuf = buildSyntheticNro({ hashStyle: 'gnu', exportsList: [], importsList: [], includeLocalSection: false });
    const pRel = parseNro(f4RelBuf);
    const gOff = pRel.dynamic.tags.DT_GNU_HASH;
    f4RelBuf.writeUInt32LE(0, gOff + 4);
    f4RelBuf.writeUInt32LE(((500 << 8) | 21) >>> 0, pRel.dynamic.tags.DT_REL + 4);
    for (let o = pRel.mod0.dynamicOffset; o < 0x3000; o += 8) {
      const tag = f4RelBuf.readInt32LE(o);
      if (tag === 0) break;
      if (tag === DT_TAG.DT_RELSZ) f4RelBuf.writeUInt32LE(8, o + 4);
      if (tag === DT_TAG.DT_PLTRELSZ) f4RelBuf.writeUInt32LE(0, o + 4);
    }
    assert.throws(() => parseNro(f4RelBuf, 'f4-rsym-zero-symcount.nro'), /r_sym 500 out of symbol table bounds \(count=0\)/);
  });

  check('T1.21 Adversarial F5a & F5b (B1b/m2): r_offset 4B write overflow & strict DT_PLTREL/DT_RELAENT/DT_RELENT', () => {
    const f5a = buildSyntheticNro();
    const okP = parseNro(f5a);
    const relOff = okP.dynamic.tags.DT_REL;
    f5a.writeUInt32LE(okP.header.totalMemorySize, relOff);
    assert.throws(() => parseNro(f5a, 'f5a-exact-end.nro'), /exceeds totalMemorySize/);

    const f5aPartial = buildSyntheticNro();
    f5aPartial.writeUInt32LE(okP.header.totalMemorySize - 2, relOff);
    assert.throws(() => parseNro(f5aPartial, 'f5a-partial-4b.nro'), /exceeds totalMemorySize/);

    const withCustomDynamic = dynEntries => {
      const b = buildSyntheticNro();
      const dOff = 0x2000;
      b.fill(0, dOff, dOff + 0x200);
      for (let i = 0; i < dynEntries.length; i++) {
        b.writeInt32LE(dynEntries[i][0], dOff + i * 8);
        b.writeUInt32LE(dynEntries[i][1] >>> 0, dOff + i * 8 + 4);
      }
      return b;
    };
    const baseDyn = [
      [DT_TAG.DT_STRTAB, okP.dynamic.tags.DT_STRTAB],
      [DT_TAG.DT_STRSZ, okP.dynamic.tags.DT_STRSZ],
      [DT_TAG.DT_SYMTAB, okP.dynamic.tags.DT_SYMTAB],
      [DT_TAG.DT_SYMENT, 16],
      [DT_TAG.DT_HASH, okP.dynamic.tags.DT_HASH],
    ];

    const f5bRela = withCustomDynamic([
      ...baseDyn,
      [DT_TAG.DT_JMPREL, 0x2ffc],
      [DT_TAG.DT_PLTRELSZ, 4],
      [DT_TAG.DT_PLTREL, DT_TAG.DT_RELA],
      [DT_TAG.DT_RELASZ, 0],
      [DT_TAG.DT_RELAENT, 4],
      [DT_TAG.DT_NULL, 0],
    ]);
    assert.throws(() => parseNro(f5bRela, 'f5b-relaent.nro'), err => {
      assert.ok(!(err instanceof RangeError), 'must not throw raw RangeError');
      assert.match(err.message, /DT_RELAENT/);
      return true;
    });

    const f5bRel = withCustomDynamic([
      ...baseDyn,
      [DT_TAG.DT_JMPREL, 0x2ffc],
      [DT_TAG.DT_PLTRELSZ, 4],
      [DT_TAG.DT_PLTREL, DT_TAG.DT_REL],
      [DT_TAG.DT_RELSZ, 0],
      [DT_TAG.DT_RELENT, 4],
      [DT_TAG.DT_NULL, 0],
    ]);
    assert.throws(() => parseNro(f5bRel, 'f5b-relent.nro'), err => {
      assert.ok(!(err instanceof RangeError), 'must not throw raw RangeError');
      assert.match(err.message, /DT_RELENT/);
      return true;
    });

    const f5bMissing = withCustomDynamic([
      ...baseDyn,
      [DT_TAG.DT_JMPREL, okP.dynamic.tags.DT_JMPREL],
      [DT_TAG.DT_PLTRELSZ, 8],
      [DT_TAG.DT_NULL, 0],
    ]);
    assert.throws(() => parseNro(f5bMissing, 'f5b-missing-pltrel.nro'), /without required DT_PLTREL/);

    const f5bBogus = withCustomDynamic([
      ...baseDyn,
      [DT_TAG.DT_JMPREL, okP.dynamic.tags.DT_JMPREL],
      [DT_TAG.DT_PLTRELSZ, 8],
      [DT_TAG.DT_PLTREL, 99],
      [DT_TAG.DT_NULL, 0],
    ]);
    assert.throws(() => parseNro(f5bBogus, 'f5b-bogus-pltrel.nro'), /unsupported DT_PLTREL 99/);
  });

  check('T1.22 Adversarial M1a/M1b/m3: forged headerDynsym truncation, missing DT_SYMTAB r_sym, and indirect-branch recommendation', () => {
    const fM1b = buildSyntheticNro({
      hashStyle: 'sysv',
      exportsList: [{ name: 'evil_export', addr: 0x0100, size: 0x10, bind: 1, type: 2, shndx: 1 }],
      importsList: [],
    });
    const okP = parseNro(fM1b);
    const dynOff = okP.mod0.dynamicOffset;
    const newStrtab = 0x1600;
    const newSymtab = 0x1700;
    fM1b.copy(fM1b, newStrtab, okP.dynamic.tags.DT_STRTAB, okP.dynamic.tags.DT_STRTAB + okP.dynamic.tags.DT_STRSZ);
    fM1b.copy(fM1b, newSymtab, okP.dynamic.tags.DT_SYMTAB, okP.dynamic.tags.DT_SYMTAB + okP.symbols.length * 16);
    fM1b.writeUInt32LE(0x100, 0x78);
    fM1b.writeUInt32LE(16, 0x7c);
    const dynM1b = [
      [DT_TAG.DT_STRTAB, newStrtab],
      [DT_TAG.DT_STRSZ, okP.dynamic.tags.DT_STRSZ],
      [DT_TAG.DT_SYMTAB, newSymtab],
      [DT_TAG.DT_SYMENT, 16],
      [DT_TAG.DT_NULL, 0],
    ];
    for (let i = 0; i < dynM1b.length; i++) {
      fM1b.writeInt32LE(dynM1b[i][0], dynOff + i * 8);
      fM1b.writeUInt32LE(dynM1b[i][1] >>> 0, dynOff + i * 8 + 4);
    }
    assert.throws(
      () => inspectNro(fM1b, { label: 'adv02-forged-dynsym.nro', allowedExports: ['safe_only'] }),
      /does not match DT_SYMTAB/,
    );

    const fM1a = buildSyntheticNro({ hashStyle: 'gnu', exportsList: [], importsList: [], includeLocalSection: false });
    const pGnu = parseNro(fM1a);
    const gnuOff = pGnu.dynamic.tags.DT_GNU_HASH;
    fM1a.writeUInt32LE(1000, gnuOff + 4);
    fM1a.writeUInt32LE(0x2000, pGnu.dynamic.tags.DT_REL);
    fM1a.writeUInt32LE(((500 << 8) | 21) >>> 0, pGnu.dynamic.tags.DT_REL + 4);
    const dynM1a = [
      [DT_TAG.DT_STRTAB, pGnu.dynamic.tags.DT_STRTAB],
      [DT_TAG.DT_STRSZ, pGnu.dynamic.tags.DT_STRSZ],
      [DT_TAG.DT_GNU_HASH, gnuOff],
      [DT_TAG.DT_REL, pGnu.dynamic.tags.DT_REL],
      [DT_TAG.DT_RELSZ, 8],
      [DT_TAG.DT_RELENT, 8],
      [DT_TAG.DT_NULL, 0],
    ];
    for (let i = 0; i < dynM1a.length; i++) {
      fM1a.writeInt32LE(dynM1a[i][0], pGnu.mod0.dynamicOffset + i * 8);
      fM1a.writeUInt32LE(dynM1a[i][1] >>> 0, pGnu.mod0.dynamicOffset + i * 8 + 4);
    }
    assert.throws(
      () => inspectNro(fM1a, { label: 'adv03-missing-symtab-rsym.nro', allowedImports: ['forge_log'] }),
      /r_sym 500 present without DT_SYMTAB/,
    );

    const flatInd = buildSyntheticFlat();
    flatInd.writeUInt32LE(0xe12fff10, 0x0100 + 0x0280);
    flatInd.writeUInt32LE(0xe92d4010, 0x0100 + 0x0284);
    const repInd = checkArm32HookSafety(flatInd, [{ name: 'ind_branch_4b', vaddr: 0x0280 }]);
    assert.equal(repInd.ok, false);
    assert.equal(repInd.results[0].hazards[0].code, 'INDIRECT_BRANCH_STUB_4B');
    assert.equal(repInd.results[0].recommendation, 'use-vtable-slot-overwrite');
  });
} finally {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
}

console.log(`SELFTEST OK (${passed} synthetic checks passed)`);
