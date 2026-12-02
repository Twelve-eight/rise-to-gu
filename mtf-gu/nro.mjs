// Clean-room Switch ARM32 `NRO0`/`MOD0` binary parser, ELF32 dynamic symbol/relocation
// inspector, and ARM32 inline-hook / vtable-slot safety auditor for MHGU plugins.
// Zero external dependencies; MIT clean-room implementation.
//
// Acknowledgements:
//   - Switchbrew public `NRO` / `MOD0` container format specification:
//       https://switchbrew.org/wiki/NRO
//   - ARM Architecture Procedure Call & ELF for the ARM Architecture (AAELF32) specification
//     and ARMv7-A Architecture Reference Manual instruction encodings.
//   - Community MHGU Switch independent content-plugin ecosystem research on NRO0 dynamic
//     linking (`R_ARM_RELATIVE` / `R_ARM_JUMP_SLOT` / `R_ARM_GLOB_DAT` / `R_ARM_ABS32`)
//     and 4-byte `bx lr` stub vs vtable-slot overwrite hook safety.
//
// Usage:
//   node mtf-gu/nro.mjs inspect <file.nro> [--json] [--allow-export a,b] [--allow-import x,y]
//   node mtf-gu/nro.mjs hook-check <flat.bin> <vaddr[:exp0[:exp1]]> ... [--json] [--header-offset 0x100] [--text-end 0x013f1dec]
//   node mtf-gu/nro.mjs vtable-check <flat.bin> <vtableVaddr> <slotByteOffset> [expectedTarget] [--json] [--header-offset 0x100]
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

export const NRO_MAGIC = 'NRO0';
export const NRO_HEADER_SIZE = 0x80;
export const NRO_ASET_MAGIC = 'ASET';

export const MOD0_MAGIC = 'MOD0';
export const MOD0_MIN_SIZE = 0x1c;

export const ELF32_DYN_SIZE = 8;
export const ELF32_SYM_SIZE = 16;
export const ELF32_REL_SIZE = 8;
export const ELF32_RELA_SIZE = 12;

export const DEFAULT_FLAT_HEADER_OFFSET = 0x100;
export const MHGU_140_TEXT_START = 0x100;
export const MHGU_140_TEXT_END = 0x013f1dec;

export const ARM32_BX_LR = 0xe12fff1e;
export const ARM32_MOV_PC_LR = 0xe1a0f00e;

export const DT_TAG = Object.freeze({
  DT_NULL: 0,
  DT_NEEDED: 1,
  DT_PLTRELSZ: 2,
  DT_PLTGOT: 3,
  DT_HASH: 4,
  DT_STRTAB: 5,
  DT_SYMTAB: 6,
  DT_RELA: 7,
  DT_RELASZ: 8,
  DT_RELAENT: 9,
  DT_STRSZ: 10,
  DT_SYMENT: 11,
  DT_INIT: 12,
  DT_FINI: 13,
  DT_SONAME: 14,
  DT_RPATH: 15,
  DT_SYMBOLIC: 16,
  DT_REL: 17,
  DT_RELSZ: 18,
  DT_RELENT: 19,
  DT_PLTREL: 20,
  DT_DEBUG: 21,
  DT_TEXTREL: 22,
  DT_JMPREL: 23,
  DT_BIND_NOW: 24,
  DT_INIT_ARRAY: 25,
  DT_FINI_ARRAY: 26,
  DT_INIT_ARRAYSZ: 27,
  DT_FINI_ARRAYSZ: 28,
  DT_RUNPATH: 29,
  DT_FLAGS: 30,
  DT_PREINIT_ARRAY: 32,
  DT_PREINIT_ARRAYSZ: 33,
  DT_GNU_HASH: 0x6ffffef5,
  DT_RELACOUNT: 0x6ffffff9,
  DT_RELCOUNT: 0x6ffffffa,
  DT_FLAGS_1: 0x6ffffffb,
  DT_VERSYM: 0x6ffffff0,
  DT_VERDEF: 0x6ffffffc,
  DT_VERDEFNUM: 0x6ffffffd,
  DT_VERNEED: 0x6ffffffe,
  DT_VERNEEDNUM: 0x6fffffff,
});

export const DT_TAG_NAMES = Object.freeze(
  Object.fromEntries(Object.entries(DT_TAG).map(([k, v]) => [v, k])),
);

export const ELF_SYM_BIND = Object.freeze({
  0: 'LOCAL',
  1: 'GLOBAL',
  2: 'WEAK',
});

export const ELF_SYM_TYPE = Object.freeze({
  0: 'NOTYPE',
  1: 'OBJECT',
  2: 'FUNC',
  3: 'SECTION',
  4: 'FILE',
  5: 'COMMON',
  6: 'TLS',
});

export const ELF_SYM_VISIBILITY = Object.freeze({
  0: 'DEFAULT',
  1: 'INTERNAL',
  2: 'HIDDEN',
  3: 'PROTECTED',
});

export const ARM32_REL_TYPES = Object.freeze({
  0: 'R_ARM_NONE',
  1: 'R_ARM_PC24',
  2: 'R_ARM_ABS32',
  3: 'R_ARM_REL32',
  17: 'R_ARM_TLS_DTPMOD32',
  18: 'R_ARM_TLS_DTPOFF32',
  19: 'R_ARM_TLS_TPOFF32',
  20: 'R_ARM_COPY',
  21: 'R_ARM_GLOB_DAT',
  22: 'R_ARM_JUMP_SLOT',
  23: 'R_ARM_RELATIVE',
  24: 'R_ARM_GOTOFF32',
  25: 'R_ARM_BASE_PREL',
  26: 'R_ARM_GOT_BREL',
  27: 'R_ARM_PLT32',
  28: 'R_ARM_CALL',
  29: 'R_ARM_JUMP24',
  38: 'R_ARM_TARGET1',
  40: 'R_ARM_V4BX',
  42: 'R_ARM_PREL31',
  43: 'R_ARM_MOVW_ABS_NC',
  44: 'R_ARM_MOVT_ABS',
});

const REG_NAMES = [
  'r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7',
  'r8', 'r9', 'r10', 'r11', 'r12', 'sp', 'lr', 'pc',
];
const COND_SUFFIX = [
  'eq', 'ne', 'cs', 'cc', 'mi', 'pl', 'vs', 'vc',
  'hi', 'ls', 'ge', 'lt', 'gt', 'le', '', 'nv',
];
const DP_OPCODES = [
  'and', 'eor', 'sub', 'rsb', 'add', 'adc', 'sbc', 'rsc',
  'tst', 'teq', 'cmp', 'cmn', 'orr', 'mov', 'bic', 'mvn',
];

const hex32 = v => '0x' + (v >>> 0).toString(16).padStart(8, '0');
const hexShort = v => '0x' + (v >>> 0).toString(16);
const sha256Hex = buf => crypto.createHash('sha256').update(buf).digest('hex');

function asBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError('expected Buffer or Uint8Array');
}

function parseIntArg(val, name = 'value') {
  if (typeof val === 'number') {
    if (!Number.isInteger(val) || val < 0) {
      throw new Error(`invalid ${name}: ${val}`);
    }
    return val;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!/^(0x[0-9a-fA-F]+|[0-9]+)$/.test(trimmed)) {
      throw new Error(`invalid ${name}: ${JSON.stringify(val)}`);
    }
    const n = trimmed.startsWith('0x') || trimmed.startsWith('0X')
      ? Number.parseInt(trimmed.slice(2), 16)
      : Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new Error(`out-of-range ${name}: ${JSON.stringify(val)}`);
    }
    return n;
  }
  throw new Error(`invalid ${name}: expected non-negative integer or hex string`);
}

function readCStringBounded(buf, start, endLimit, label) {
  if (start < 0 || start >= endLimit || endLimit > buf.length) {
    throw new Error(`${label}: string offset ${hexShort(start)} out of bounds [${hexShort(0)}, ${hexShort(endLimit)})`);
  }
  let pos = start;
  while (pos < endLimit && buf[pos] !== 0) pos++;
  if (pos >= endLimit) {
    throw new Error(`${label}: unterminated string at ${hexShort(start)} (limit ${hexShort(endLimit)})`);
  }
  return buf.toString('utf8', start, pos);
}

function sext24(val24) {
  const v = val24 & 0xffffff;
  return (v & 0x800000) ? (v - 0x1000000) : v;
}

function ror32(val, rot) {
  if (rot === 0) return val >>> 0;
  return ((val >>> rot) | (val << (32 - rot))) >>> 0;
}

function decodeShiftedReg(w) {
  const rm = REG_NAMES[w & 0xf];
  const st = (w >>> 5) & 3;
  const stName = ['lsl', 'lsr', 'asr', 'ror'][st];
  if (w & 0x10) {
    const rs = REG_NAMES[(w >>> 8) & 0xf];
    return `${rm}, ${stName} ${rs}`;
  }
  const imm = (w >>> 7) & 0x1f;
  if (imm === 0 && st === 0) return rm;
  if (imm === 0 && st === 1) return `${rm}, lsr #32`;
  if (imm === 0 && st === 2) return `${rm}, asr #32`;
  if (imm === 0 && st === 3) return `${rm}, rrx`;
  return `${rm}, ${stName} #${imm}`;
}

function findSegmentForOffset(segments, addr, nroSize, bssSize) {
  for (const seg of [segments.text, segments.ro, segments.data]) {
    if (seg.size > 0 && addr >= seg.offset && addr < seg.end) return seg.name;
  }
  if (bssSize > 0 && addr >= nroSize && addr < nroSize + bssSize) return 'bss';
  return 'other';
}

// ---------------------------------------------------------------------------
// NRO0 / MOD0 / ELF32 PT_DYNAMIC Parser
// ---------------------------------------------------------------------------

/**
 * Parse and strictly validate a Switch ARM32 `NRO0` binary container, its embedded
 * `MOD0` structure, ELF32 `PT_DYNAMIC` entries, `.dynsym` export/import tables,
 * and ARM32 relocation tables (`DT_REL`, `DT_JMPREL`, `DT_RELA`).
 */
export function parseNro(input, label = '<buffer>', options = {}) {
  const buf = asBuffer(input);
  const { allowNonZeroVersion = false, allowTrailingData = false } = options;

  if (buf.length < NRO_HEADER_SIZE) {
    throw new Error(`${label}: buffer too small (${buf.length} B) for NRO0 header (need >= ${NRO_HEADER_SIZE} B)`);
  }

  const startInstruction = buf.readUInt32LE(0x00);
  const mod0Offset = buf.readUInt32LE(0x04);
  const startPadding = buf.subarray(0x08, 0x10).toString('hex');

  const magic = buf.toString('latin1', 0x10, 0x14);
  if (magic !== NRO_MAGIC) {
    throw new Error(`${label}: bad NRO magic ${JSON.stringify(magic)} at +0x10 (expected "NRO0")`);
  }

  const version = buf.readUInt32LE(0x14);
  if (version !== 0 && !allowNonZeroVersion) {
    throw new Error(`${label}: unsupported NRO0 format version ${version} (expected 0)`);
  }

  const nroSize = buf.readUInt32LE(0x18);
  const flags = buf.readUInt32LE(0x1c);

  if (nroSize < NRO_HEADER_SIZE) {
    throw new Error(`${label}: NRO0 header size ${nroSize} < minimum header size ${NRO_HEADER_SIZE}`);
  }
  if (nroSize > buf.length) {
    throw new Error(`${label}: truncated NRO0 (header size ${nroSize} B > buffer length ${buf.length} B)`);
  }

  let assetSection = null;
  if (buf.length > nroSize) {
    const hasAset = buf.length >= nroSize + 4 && buf.toString('latin1', nroSize, nroSize + 4) === NRO_ASET_MAGIC;
    if (hasAset) {
      assetSection = { offset: nroSize, size: buf.length - nroSize };
    } else if (!allowTrailingData) {
      throw new Error(`${label}: buffer length ${buf.length} B exceeds NRO0 size ${nroSize} B without ASET footer`);
    }
  }

  const makeSeg = (name, offPos) => {
    const offset = buf.readUInt32LE(offPos);
    const size = buf.readUInt32LE(offPos + 4);
    const end = offset + size;
    return {
      name,
      offset,
      size,
      end,
      offsetHex: hexShort(offset),
      sizeHex: hexShort(size),
      endHex: hexShort(end),
    };
  };

  const text = makeSeg('text', 0x20);
  const ro = makeSeg('ro', 0x28);
  const data = makeSeg('data', 0x30);
  const bssSize = buf.readUInt32LE(0x38);
  const reserved3c = buf.readUInt32LE(0x3c);
  const buildId = buf.subarray(0x40, 0x60).toString('hex');
  const dsoHandleOffset = buf.readUInt32LE(0x60);
  const reserved64 = buf.readUInt32LE(0x64);
  const apiInfo = { offset: buf.readUInt32LE(0x68), size: buf.readUInt32LE(0x6c) };
  const headerDynstr = { offset: buf.readUInt32LE(0x70), size: buf.readUInt32LE(0x74) };
  const headerDynsym = { offset: buf.readUInt32LE(0x78), size: buf.readUInt32LE(0x7c) };

  const segList = [text, ro, data];
  for (const seg of segList) {
    if (!Number.isSafeInteger(seg.end) || seg.offset > nroSize || seg.end > nroSize) {
      throw new Error(
        `${label}: NRO0 segment .${seg.name} [${hexShort(seg.offset)}, ${hexShort(seg.end)}) exceeds NRO size ${hexShort(nroSize)}`,
      );
    }
    if (seg.size > 0) {
      if (seg.offset > 0 && seg.offset < NRO_HEADER_SIZE) {
        throw new Error(
          `${label}: NRO0 segment .${seg.name} starts at ${hexShort(seg.offset)} inside 0x80-byte NRO header`,
        );
      }
      if (seg.offset === 0 && seg.size < NRO_HEADER_SIZE) {
        throw new Error(
          `${label}: NRO0 segment .${seg.name} at 0x0 has size ${hexShort(seg.size)} < 0x80 header`,
        );
      }
    }
  }

  // Pairwise non-overlap and canonical Switch NRO segment order (text <= ro <= data).
  const nonEmptySegs = segList.filter(s => s.size > 0);
  for (let i = 0; i < nonEmptySegs.length; i++) {
    for (let j = i + 1; j < nonEmptySegs.length; j++) {
      const a = nonEmptySegs[i];
      const b = nonEmptySegs[j];
      const overlaps = a.offset < b.end && b.offset < a.end;
      if (overlaps) {
        throw new Error(
          `${label}: NRO0 segments .${a.name} [${hexShort(a.offset)}, ${hexShort(a.end)}) and .${b.name} [${hexShort(b.offset)}, ${hexShort(b.end)}) overlap`,
        );
      }
      if (a.end > b.offset) {
        throw new Error(
          `${label}: NRO0 segments out of order: .${a.name} ends at ${hexShort(a.end)} > .${b.name} start ${hexShort(b.offset)}`,
        );
      }
    }
  }

  for (const [sliceName, slice] of [
    ['apiInfo', apiInfo],
    ['headerDynstr', headerDynstr],
    ['headerDynsym', headerDynsym],
  ]) {
    if (slice.size > 0 && (slice.offset + slice.size > nroSize || slice.offset > nroSize)) {
      throw new Error(
        `${label}: NRO0 header ${sliceName} [${hexShort(slice.offset)}, ${hexShort(slice.offset + slice.size)}) exceeds NRO size ${hexShort(nroSize)}`,
      );
    }
  }

  const totalMemorySize = nroSize + bssSize;
  if (dsoHandleOffset !== 0 && dsoHandleOffset > totalMemorySize) {
    throw new Error(
      `${label}: NRO0 dsoHandleOffset ${hexShort(dsoHandleOffset)} exceeds image memory size ${hexShort(totalMemorySize)}`,
    );
  }

  // ---- MOD0 validation & parsing ----
  if (mod0Offset < NRO_HEADER_SIZE || mod0Offset + MOD0_MIN_SIZE > nroSize) {
    throw new Error(
      `${label}: MOD0 offset ${hexShort(mod0Offset)} out of valid range [${hexShort(NRO_HEADER_SIZE)}, ${hexShort(nroSize - MOD0_MIN_SIZE)}]`,
    );
  }
  const mod0Magic = buf.toString('latin1', mod0Offset, mod0Offset + 4);
  if (mod0Magic !== MOD0_MAGIC) {
    throw new Error(`${label}: bad MOD0 magic ${JSON.stringify(mod0Magic)} at ${hexShort(mod0Offset)} (expected "MOD0")`);
  }

  const dynamicRel = buf.readInt32LE(mod0Offset + 0x04);
  const bssStartRel = buf.readInt32LE(mod0Offset + 0x08);
  const bssEndRel = buf.readInt32LE(mod0Offset + 0x0c);
  const ehFrameHdrStartRel = buf.readInt32LE(mod0Offset + 0x10);
  const ehFrameHdrEndRel = buf.readInt32LE(mod0Offset + 0x14);
  const runtimeModuleRel = buf.readInt32LE(mod0Offset + 0x18);

  const dynamicOffset = mod0Offset + dynamicRel;
  const bssStart = mod0Offset + bssStartRel;
  const bssEnd = mod0Offset + bssEndRel;
  const ehFrameHdrStart = mod0Offset + ehFrameHdrStartRel;
  const ehFrameHdrEnd = mod0Offset + ehFrameHdrEndRel;
  const runtimeModuleOffset = mod0Offset + runtimeModuleRel;

  if (dynamicOffset < NRO_HEADER_SIZE || dynamicOffset + ELF32_DYN_SIZE > nroSize) {
    throw new Error(
      `${label}: MOD0 dynamicOffset ${hexShort(dynamicOffset)} (rel ${dynamicRel}) out of NRO bounds`,
    );
  }
  if (bssStart < 0 || bssEnd < bssStart || bssEnd > totalMemorySize) {
    throw new Error(
      `${label}: MOD0 bss range [${hexShort(bssStart)}, ${hexShort(bssEnd)}) invalid for totalMemorySize ${hexShort(totalMemorySize)}`,
    );
  }
  if (ehFrameHdrStart < 0 || ehFrameHdrEnd < ehFrameHdrStart || ehFrameHdrEnd > nroSize) {
    throw new Error(
      `${label}: MOD0 ehFrameHdr range [${hexShort(ehFrameHdrStart)}, ${hexShort(ehFrameHdrEnd)}) exceeds NRO size ${hexShort(nroSize)}`,
    );
  }
  if (runtimeModuleOffset < 0 || runtimeModuleOffset > totalMemorySize) {
    throw new Error(
      `${label}: MOD0 runtimeModuleOffset ${hexShort(runtimeModuleOffset)} exceeds totalMemorySize ${hexShort(totalMemorySize)}`,
    );
  }

  // ---- ELF32 PT_DYNAMIC parsing ----
  const dynamicEntries = [];
  const dynMap = new Map();
  const neededOffsets = [];
  let terminated = false;
  const maxDynEntries = 4096;

  for (let off = dynamicOffset, count = 0; off + ELF32_DYN_SIZE <= nroSize && count < maxDynEntries; off += ELF32_DYN_SIZE, count++) {
    const rawTag = buf.readInt32LE(off);
    const tagKey = rawTag < 0 ? (rawTag >>> 0) : rawTag;
    const val = buf.readUInt32LE(off + 4);
    const tagName = DT_TAG_NAMES[tagKey] ?? `DT_UNKNOWN_${hexShort(tagKey)}`;
    dynamicEntries.push({
      offset: off,
      tag: tagKey,
      name: tagName,
      value: val,
      valueHex: hexShort(val),
    });
    if (tagKey === DT_TAG.DT_NULL) {
      terminated = true;
      break;
    }
    if (tagKey === DT_TAG.DT_NEEDED) {
      neededOffsets.push(val);
    } else if (!dynMap.has(tagKey)) {
      dynMap.set(tagKey, val);
    }
  }
  if (!terminated) {
    throw new Error(`${label}: PT_DYNAMIC starting at ${hexShort(dynamicOffset)} missing DT_NULL terminator`);
  }

  const strtab = dynMap.get(DT_TAG.DT_STRTAB);
  const strsz = dynMap.get(DT_TAG.DT_STRSZ);
  const symtab = dynMap.get(DT_TAG.DT_SYMTAB);
  const syment = dynMap.get(DT_TAG.DT_SYMENT) ?? ELF32_SYM_SIZE;
  const hashOff = dynMap.get(DT_TAG.DT_HASH);
  const gnuHashOff = dynMap.get(DT_TAG.DT_GNU_HASH);
  const relOff = dynMap.get(DT_TAG.DT_REL);
  const relsz = dynMap.get(DT_TAG.DT_RELSZ) ?? 0;
  const relent = dynMap.get(DT_TAG.DT_RELENT) ?? ELF32_REL_SIZE;
  const jmprelOff = dynMap.get(DT_TAG.DT_JMPREL);
  const pltrelsz = dynMap.get(DT_TAG.DT_PLTRELSZ) ?? 0;
  const pltrel = dynMap.get(DT_TAG.DT_PLTREL);
  const relaOff = dynMap.get(DT_TAG.DT_RELA);
  const relasz = dynMap.get(DT_TAG.DT_RELASZ) ?? 0;
  const relaent = dynMap.get(DT_TAG.DT_RELAENT) ?? ELF32_RELA_SIZE;

  if (syment !== ELF32_SYM_SIZE) {
    throw new Error(`${label}: unsupported DT_SYMENT ${syment} (expected ${ELF32_SYM_SIZE} for ELF32)`);
  }
  if (relsz > 0 && relent !== ELF32_REL_SIZE) {
    throw new Error(`${label}: unsupported DT_RELENT ${relent} (expected ${ELF32_REL_SIZE} for ELF32)`);
  }
  if (relasz > 0 && relaent !== ELF32_RELA_SIZE) {
    throw new Error(`${label}: unsupported DT_RELAENT ${relaent} (expected ${ELF32_RELA_SIZE} for ELF32)`);
  }
  if (pltrelsz > 0) {
    if (pltrel === undefined) {
      throw new Error(`${label}: DT_PLTRELSZ (${pltrelsz} B) present without required DT_PLTREL tag`);
    }
    if (pltrel !== DT_TAG.DT_REL && pltrel !== DT_TAG.DT_RELA) {
      throw new Error(
        `${label}: unsupported DT_PLTREL ${pltrel} (expected DT_REL=${DT_TAG.DT_REL} or DT_RELA=${DT_TAG.DT_RELA})`,
      );
    }
    if (pltrel === DT_TAG.DT_RELA && relaent !== ELF32_RELA_SIZE) {
      throw new Error(
        `${label}: unsupported DT_RELAENT ${relaent} for DT_JMPREL (expected ${ELF32_RELA_SIZE} for ELF32)`,
      );
    }
    if (pltrel === DT_TAG.DT_REL && relent !== ELF32_REL_SIZE) {
      throw new Error(
        `${label}: unsupported DT_RELENT ${relent} for DT_JMPREL (expected ${ELF32_REL_SIZE} for ELF32)`,
      );
    }
  }

  if (strtab !== undefined) {
    if (strsz === undefined) {
      throw new Error(`${label}: DT_STRTAB present at ${hexShort(strtab)} without DT_STRSZ`);
    }
    if (strtab + strsz > nroSize) {
      throw new Error(
        `${label}: DT_STRTAB [${hexShort(strtab)}, ${hexShort(strtab + strsz)}) exceeds NRO size ${hexShort(nroSize)}`,
      );
    }
  }

  const needed = neededOffsets.map(off => {
    if (strtab === undefined || strsz === undefined) {
      throw new Error(`${label}: DT_NEEDED present without DT_STRTAB/DT_STRSZ`);
    }
    return readCStringBounded(buf, strtab + off, strtab + strsz, `${label} DT_NEEDED`);
  });

  // ---- Hash tables & symbol count resolution ----
  let hashTable = null;
  if (hashOff !== undefined) {
    if (hashOff + 8 > nroSize) {
      throw new Error(`${label}: DT_HASH header at ${hexShort(hashOff)} out of bounds`);
    }
    const nbucket = buf.readUInt32LE(hashOff);
    const nchain = buf.readUInt32LE(hashOff + 4);
    const tableEnd = hashOff + 8 + (nbucket + nchain) * 4;
    if (!Number.isSafeInteger(tableEnd) || tableEnd > nroSize) {
      throw new Error(
        `${label}: DT_HASH table [${hexShort(hashOff)}, ${hexShort(tableEnd)}) exceeds NRO size ${hexShort(nroSize)}`,
      );
    }
    hashTable = { offset: hashOff, nbucket, nchain, end: tableEnd };
  }

  let gnuHashTable = null;
  if (gnuHashOff !== undefined) {
    if (gnuHashOff + 16 > nroSize) {
      throw new Error(`${label}: DT_GNU_HASH header at ${hexShort(gnuHashOff)} out of bounds`);
    }
    const nbuckets = buf.readUInt32LE(gnuHashOff);
    const symoffset = buf.readUInt32LE(gnuHashOff + 4);
    const bloomSize = buf.readUInt32LE(gnuHashOff + 8);
    const bloomShift = buf.readUInt32LE(gnuHashOff + 12);
    const bloomOff = gnuHashOff + 16;
    const bucketsOff = bloomOff + bloomSize * 4;
    const chainsOff = bucketsOff + nbuckets * 4;
    if (!Number.isSafeInteger(chainsOff) || chainsOff > nroSize) {
      throw new Error(`${label}: DT_GNU_HASH buckets at ${hexShort(gnuHashOff)} exceed NRO size ${hexShort(nroSize)}`);
    }
    let maxBucket = 0;
    for (let i = 0; i < nbuckets; i++) {
      const bVal = buf.readUInt32LE(bucketsOff + i * 4);
      if (bVal !== 0 && bVal < symoffset) {
        throw new Error(`${label}: malformed DT_GNU_HASH bucket[${i}]=${bVal} < symoffset ${symoffset}`);
      }
      if (bVal > maxBucket) maxBucket = bVal;
    }
    let derivedSymCount = symoffset;
    if (maxBucket > 0 && maxBucket >= symoffset) {
      let idx = maxBucket;
      while (true) {
        const cOff = chainsOff + (idx - symoffset) * 4;
        if (cOff + 4 > nroSize) {
          throw new Error(`${label}: DT_GNU_HASH chain at sym ${idx} exceeds NRO size ${hexShort(nroSize)}`);
        }
        const chainVal = buf.readUInt32LE(cOff);
        if ((chainVal & 1) !== 0) {
          derivedSymCount = idx + 1;
          break;
        }
        idx++;
      }
    }
    gnuHashTable = {
      offset: gnuHashOff,
      nbuckets,
      symoffset,
      bloomSize,
      bloomShift,
      derivedSymCount,
    };
  }

  let symbolCount = 0;
  let hashSource = 'NONE';
  if (hashTable !== null) {
    symbolCount = hashTable.nchain;
    hashSource = 'DT_HASH';
  } else if (gnuHashTable !== null) {
    symbolCount = gnuHashTable.derivedSymCount;
    hashSource = 'DT_GNU_HASH';
  } else if (headerDynsym.size > 0) {
    if (symtab !== undefined && headerDynsym.offset !== symtab) {
      throw new Error(
        `${label}: NRO header dynsym offset ${hexShort(headerDynsym.offset)} does not match DT_SYMTAB ${hexShort(symtab)} (fail-closed: refusing forged dynsym truncation)`,
      );
    }
    if (headerDynsym.size % syment !== 0) {
      throw new Error(`${label}: NRO header dynsym size ${headerDynsym.size} not divisible by ${syment}`);
    }
    symbolCount = headerDynsym.size / syment;
    hashSource = 'NRO_HEADER_DYNSYM';
  } else if (symtab !== undefined && strtab !== undefined && strtab > symtab && (strtab - symtab) >= syment) {
    symbolCount = Math.floor((strtab - symtab) / syment);
    hashSource = 'STRTAB_BOUND_HEURISTIC';
  }

  if (symtab !== undefined && hashSource === 'NONE') {
    throw new Error(
      `${label}: DT_SYMTAB present at ${hexShort(symtab)} without DT_HASH, DT_GNU_HASH, or NRO header dynsym size (fail-closed: cannot determine symbol count)`,
    );
  }

  // ---- Symbol table parsing ----
  const segments = { text, ro, data };
  const symbols = [];
  const exports = [];
  const imports = [];
  const localSymbols = [];

  if (symtab !== undefined && symbolCount > 0) {
    if (strtab === undefined || strsz === undefined) {
      throw new Error(`${label}: DT_SYMTAB present without DT_STRTAB/DT_STRSZ`);
    }
    const symtabEnd = symtab + symbolCount * syment;
    if (!Number.isSafeInteger(symtabEnd) || symtabEnd > nroSize) {
      throw new Error(
        `${label}: DT_SYMTAB [${hexShort(symtab)}, ${hexShort(symtabEnd)}) exceeds NRO size ${hexShort(nroSize)}`,
      );
    }
    const strEnd = strtab + strsz;
    for (let i = 0; i < symbolCount; i++) {
      const o = symtab + i * syment;
      const stName = buf.readUInt32LE(o + 0x00);
      const stValue = buf.readUInt32LE(o + 0x04);
      const stSize = buf.readUInt32LE(o + 0x08);
      const stInfo = buf[o + 0x0c];
      const stOther = buf[o + 0x0d];
      const stShndx = buf.readUInt16LE(o + 0x0e);

      const bind = stInfo >>> 4;
      const type = stInfo & 0xf;
      const visibility = stOther & 3;
      const bindName = ELF_SYM_BIND[bind] ?? `BIND_${bind}`;
      const typeName = ELF_SYM_TYPE[type] ?? `TYPE_${type}`;
      const visibilityName = ELF_SYM_VISIBILITY[visibility] ?? `VIS_${visibility}`;

      let name = '';
      if (stName !== 0 || strsz > 0) {
        if (stName >= strsz) {
          throw new Error(
            `${label}: symbol[${i}] st_name ${hexShort(stName)} >= DT_STRSZ ${hexShort(strsz)}`,
          );
        }
        name = readCStringBounded(buf, strtab + stName, strEnd, `${label} sym[${i}]`);
      }

      const entry = {
        index: i,
        name,
        address: stValue,
        addressHex: hex32(stValue),
        size: stSize,
        bind,
        bindName,
        type,
        typeName,
        visibility,
        visibilityName,
        shndx: stShndx,
        defined: stShndx !== 0,
        segment: stShndx !== 0 ? findSegmentForOffset(segments, stValue, nroSize, bssSize) : null,
      };
      symbols.push(entry);

      if (i === 0) continue; // STN_UNDEF null entry
      if (stShndx === 0) {
        imports.push(entry);
      } else if (bind === 1 || bind === 2) {
        exports.push(entry);
      } else {
        localSymbols.push(entry);
      }
    }
  }

  // ---- Relocation tables parsing ----
  const byType = {};
  const byTypeId = {};

  function recordRelType(rType, rTypeName) {
    byType[rTypeName] = (byType[rTypeName] || 0) + 1;
    byTypeId[rType] = (byTypeId[rType] || 0) + 1;
  }

  function parseRelTable(tableOff, tableSize, entrySize, isRela, sectionLabel) {
    if (tableSize === 0) return [];
    const expectedEntrySize = isRela ? ELF32_RELA_SIZE : ELF32_REL_SIZE;
    if (entrySize !== expectedEntrySize) {
      throw new Error(`${label}: ${sectionLabel} entry size ${entrySize} (expected ${expectedEntrySize})`);
    }
    if (tableOff === undefined) {
      throw new Error(`${label}: ${sectionLabel} size ${tableSize} B present without base pointer tag`);
    }
    if (tableSize % entrySize !== 0) {
      throw new Error(`${label}: ${sectionLabel} size ${tableSize} not divisible by ${entrySize}`);
    }
    if (!Number.isSafeInteger(tableOff + tableSize) || tableOff + tableSize > nroSize) {
      throw new Error(
        `${label}: ${sectionLabel} [${hexShort(tableOff)}, ${hexShort(tableOff + tableSize)}) exceeds NRO size ${hexShort(nroSize)}`,
      );
    }
    const list = [];
    for (let o = tableOff; o < tableOff + tableSize; o += entrySize) {
      const rOffset = buf.readUInt32LE(o);
      const rInfo = buf.readUInt32LE(o + 4);
      const rAddend = isRela ? buf.readInt32LE(o + 8) : null;
      const rSym = rInfo >>> 8;
      const rType = rInfo & 0xff;
      if (!Number.isSafeInteger(rOffset + 4) || rOffset + 4 > totalMemorySize) {
        throw new Error(
          `${label}: ${sectionLabel} r_offset ${hexShort(rOffset)} (+4 B) exceeds totalMemorySize ${hexShort(totalMemorySize)}`,
        );
      }
      if (rSym !== 0) {
        if (symtab === undefined) {
          throw new Error(`${label}: ${sectionLabel} r_sym ${rSym} present without DT_SYMTAB`);
        }
        if (symbols.length === 0 || rSym >= symbols.length) {
          throw new Error(
            `${label}: ${sectionLabel} r_sym ${rSym} out of symbol table bounds (count=${symbols.length})`,
          );
        }
      }
      const typeName = ARM32_REL_TYPES[rType] ?? `R_ARM_UNKNOWN_${rType}`;
      recordRelType(rType, typeName);
      const sym = rSym > 0 && rSym < symbols.length ? symbols[rSym] : null;
      const rec = {
        section: sectionLabel,
        offset: rOffset,
        offsetHex: hex32(rOffset),
        info: rInfo,
        symIndex: rSym,
        symbolName: sym ? sym.name : null,
        type: rType,
        typeName,
      };
      if (isRela) rec.addend = rAddend;
      list.push(rec);
    }
    return list;
  }

  const relList = parseRelTable(relOff, relsz, relent, false, 'DT_REL');
  const jmprelIsRela = pltrel === DT_TAG.DT_RELA;
  const jmprelList = parseRelTable(
    jmprelOff,
    pltrelsz,
    jmprelIsRela ? relaent : relent,
    jmprelIsRela,
    'DT_JMPREL',
  );
  const relaList = parseRelTable(relaOff, relasz, relaent, true, 'DT_RELA');

  const knownSummaryKeys = ['R_ARM_RELATIVE', 'R_ARM_GLOB_DAT', 'R_ARM_JUMP_SLOT', 'R_ARM_ABS32'];
  const relSummary = {
    R_ARM_RELATIVE: byType.R_ARM_RELATIVE || 0,
    R_ARM_GLOB_DAT: byType.R_ARM_GLOB_DAT || 0,
    R_ARM_JUMP_SLOT: byType.R_ARM_JUMP_SLOT || 0,
    R_ARM_ABS32: byType.R_ARM_ABS32 || 0,
    other: 0,
  };
  for (const [k, v] of Object.entries(byType)) {
    if (!knownSummaryKeys.includes(k)) relSummary.other += v;
  }

  const dynamicTagsNamed = {};
  for (const [k, v] of dynMap.entries()) {
    const name = DT_TAG_NAMES[k] ?? `DT_UNKNOWN_${hexShort(k)}`;
    dynamicTagsNamed[name] = v;
  }

  return {
    label,
    fileSize: buf.length,
    sha256: sha256Hex(buf),
    header: {
      startInstruction,
      startInstructionHex: hex32(startInstruction),
      mod0Offset,
      mod0OffsetHex: hexShort(mod0Offset),
      startPadding,
      magic,
      version,
      size: nroSize,
      flags,
      segments,
      bssSize,
      reserved3c,
      totalMemorySize,
      buildId,
      moduleId: buildId,
      dsoHandleOffset,
      dsoHandleOffsetHex: hexShort(dsoHandleOffset),
      reserved64,
      apiInfo,
      dynstr: headerDynstr,
      dynsym: headerDynsym,
      assetSection,
    },
    mod0: {
      offset: mod0Offset,
      offsetHex: hexShort(mod0Offset),
      magic: mod0Magic,
      dynamicRel,
      dynamicOffset,
      dynamicOffsetHex: hexShort(dynamicOffset),
      bssStartRel,
      bssStart,
      bssStartHex: hexShort(bssStart),
      bssEndRel,
      bssEnd,
      bssEndHex: hexShort(bssEnd),
      bssSpan: bssEnd - bssStart,
      ehFrameHdrStartRel,
      ehFrameHdrStart,
      ehFrameHdrEndRel,
      ehFrameHdrEnd,
      runtimeModuleRel,
      runtimeModuleOffset,
      runtimeModuleOffsetHex: hexShort(runtimeModuleOffset),
    },
    dynamic: {
      offset: dynamicOffset,
      entryCount: dynamicEntries.length,
      entries: dynamicEntries,
      tags: dynamicTagsNamed,
      needed,
      hashSource,
      hashTable,
      gnuHashTable,
    },
    symbols,
    exports,
    imports,
    localSymbols,
    relocations: {
      totalCount: relList.length + jmprelList.length + relaList.length,
      rel: relList,
      jmprel: jmprelList,
      rela: relaList,
      byType,
      byTypeId,
      summary: relSummary,
    },
  };
}

// ---------------------------------------------------------------------------
// High-Level NRO Inspection & Export/Import Whitelist Policy
// ---------------------------------------------------------------------------

function compileMatcher(ruleList) {
  if (typeof ruleList === 'function') return ruleList;
  const items = ruleList instanceof Set ? [...ruleList] : [...ruleList];
  const exact = new Set();
  const regexes = [];
  for (const item of items) {
    if (item instanceof RegExp) regexes.push(item);
    else if (typeof item === 'string') exact.add(item);
    else throw new TypeError(`unsupported whitelist matcher entry: ${typeof item}`);
  }
  return name => exact.has(name) || regexes.some(rx => rx.test(name));
}

/**
 * Inspect an `NRO0` binary and evaluate optional export/import/relocation whitelist compliance.
 */
export function inspectNro(input, options = {}) {
  const {
    label = '<buffer>',
    allowedExports,
    allowedImports,
    allowedRelocationTypes,
    allowNonZeroVersion,
    allowTrailingData,
  } = options;

  const parsed = parseNro(input, label, { allowNonZeroVersion, allowTrailingData });

  const violations = [];
  let disallowedExports = [];
  let disallowedImports = [];
  let disallowedRelocations = [];

  if (allowedExports !== undefined && allowedExports !== null) {
    const matchExport = compileMatcher(allowedExports);
    disallowedExports = parsed.exports.filter(sym => !matchExport(sym.name));
    for (const sym of disallowedExports) {
      violations.push(`disallowed export: ${JSON.stringify(sym.name)} @ ${sym.addressHex}`);
    }
  }

  if (allowedImports !== undefined && allowedImports !== null) {
    const matchImport = compileMatcher(allowedImports);
    disallowedImports = parsed.imports.filter(sym => !matchImport(sym.name));
    for (const sym of disallowedImports) {
      violations.push(`disallowed import: ${JSON.stringify(sym.name)}`);
    }
  }

  if (allowedRelocationTypes !== undefined && allowedRelocationTypes !== null) {
    const matchRel = compileMatcher(allowedRelocationTypes);
    disallowedRelocations = Object.entries(parsed.relocations.byType)
      .filter(([typeName]) => !matchRel(typeName))
      .map(([typeName, count]) => ({ typeName, count }));
    for (const r of disallowedRelocations) {
      violations.push(`disallowed relocation type: ${r.typeName} (count=${r.count})`);
    }
  }

  const checked = Boolean(
    (allowedExports !== undefined && allowedExports !== null)
    || (allowedImports !== undefined && allowedImports !== null)
    || (allowedRelocationTypes !== undefined && allowedRelocationTypes !== null),
  );

  const { text, ro, data } = parsed.header.segments;
  const bssStart = parsed.mod0.bssStart;
  const bssSegment = {
    name: 'bss',
    offset: bssStart,
    size: parsed.header.bssSize,
    end: bssStart + parsed.header.bssSize,
    offsetHex: hexShort(bssStart),
    sizeHex: hexShort(parsed.header.bssSize),
    endHex: hexShort(bssStart + parsed.header.bssSize),
  };

  return {
    label: parsed.label,
    sha256: parsed.sha256,
    fileSize: parsed.fileSize,
    nroSize: parsed.header.size,
    version: parsed.header.version,
    flags: parsed.header.flags,
    buildId: parsed.header.buildId,
    moduleId: parsed.header.moduleId,
    mod0Offset: parsed.header.mod0Offset,
    mod0OffsetHex: parsed.header.mod0OffsetHex,
    dsoHandleOffset: parsed.header.dsoHandleOffset,
    dsoHandleOffsetHex: parsed.header.dsoHandleOffsetHex,
    assetSection: parsed.header.assetSection,
    segments: [text, ro, data, bssSegment],
    mod0: parsed.mod0,
    needed: parsed.dynamic.needed,
    hashSource: parsed.dynamic.hashSource,
    exportCount: parsed.exports.length,
    importCount: parsed.imports.length,
    localSymbolCount: parsed.localSymbols.length,
    exports: parsed.exports,
    imports: parsed.imports,
    relocations: {
      totalCount: parsed.relocations.totalCount,
      relCount: parsed.relocations.rel.length,
      jmprelCount: parsed.relocations.jmprel.length,
      relaCount: parsed.relocations.rela.length,
      byType: parsed.relocations.byType,
      summary: parsed.relocations.summary,
    },
    policy: {
      checked,
      compliant: violations.length === 0,
      disallowedExports,
      disallowedImports,
      disallowedRelocations,
      violations,
    },
  };
}

// ---------------------------------------------------------------------------
// ARM32 Instruction Analyzer & Hook / Vtable Safety Auditor
// ---------------------------------------------------------------------------

/**
 * Analyze a single 32-bit ARMv7-A instruction word at `vaddr` for hook trampoline
 * hazards: 4-byte return stubs (`bx lr`, `mov pc, lr`, `pop {..., pc}`), PC-relative
 * literal loads (`ldr`/`ldrh`/`vldr [pc, #imm]`), PC-relative arithmetic (`add/sub/mov ..., pc`),
 * and PC-relative branches (`b`/`bl`/`blx`).
 */
export function analyzeArm32Instruction(word, vaddr = 0) {
  const w = word >>> 0;
  const addr = vaddr >>> 0;
  const cond = w >>> 28;
  const cc = COND_SUFFIX[cond];

  const info = {
    word: w,
    wordHex: hex32(w),
    vaddr: addr,
    vaddrHex: hexShort(addr),
    cond,
    isUnconditional: cond === 0xe || cond === 0xf,
    isBxLrStub: w === ARM32_BX_LR,
    isUnconditionalReturn: false,
    isIndirectBranch: false,
    isPcRelative: false,
    pcRelKind: null,
    writesPc: false,
    targetAddr: null,
    disasm: `.word ${hex32(w)}`,
  };

  // Unconditional 0xF space (BLX immediate, etc.)
  if (cond === 0xf) {
    if (((w & 0xfe000000) >>> 0) === 0xfa000000) {
      const h = (w >>> 24) & 1;
      const off = (sext24(w & 0xffffff) << 2) + h * 2;
      const tgt = (addr + 8 + off) >>> 0;
      info.isPcRelative = true;
      info.pcRelKind = 'branch';
      info.targetAddr = tgt;
      info.disasm = `blx ${hexShort(tgt)}`;
    }
    return info;
  }

  // Exact 4B return stubs & indirect branch checks (misc group)
  if ((w & 0x0ffffff0) === 0x012fff10) {
    const rm = w & 0xf;
    info.disasm = `bx${cc} ${REG_NAMES[rm]}`;
    info.writesPc = true;
    info.isIndirectBranch = true;
    if (cond === 0xe && rm === 14) {
      info.isBxLrStub = true;
      info.isUnconditionalReturn = true;
    }
    return info;
  }
  if ((w & 0x0ffffff0) === 0x012fff30) {
    const rm = w & 0xf;
    info.disasm = `blx${cc} ${REG_NAMES[rm]}`;
    info.isIndirectBranch = true;
    return info;
  }

  const b27_25 = (w >>> 25) & 7;
  const b27_26 = (w >>> 26) & 3;

  // ---- Branch / Branch-with-Link (bits 27:25 = 101) ----
  if (b27_25 === 5) {
    const isLink = (w & 0x01000000) !== 0;
    const off = sext24(w & 0xffffff) << 2;
    const tgt = (addr + 8 + off) >>> 0;
    info.isPcRelative = true;
    info.pcRelKind = 'branch';
    info.targetAddr = tgt;
    info.disasm = `${isLink ? 'bl' : 'b'}${cc} ${hexShort(tgt)}`;
    return info;
  }

  // ---- LDM / STM (bits 27:25 = 100) ----
  if (b27_25 === 4) {
    const P = (w >>> 24) & 1;
    const U = (w >>> 23) & 1;
    const W = (w >>> 21) & 1;
    const L = (w >>> 20) & 1;
    const rn = (w >>> 16) & 0xf;
    const regs = [];
    for (let i = 0; i < 16; i++) {
      if (w & (1 << i)) regs.push(REG_NAMES[i]);
    }
    const rlist = `{${regs.join(', ')}}`;
    if (rn === 13 && P && !U && W && !L) {
      info.disasm = `push${cc} ${rlist}`;
    } else if (rn === 13 && !P && U && W && L) {
      info.disasm = `pop${cc} ${rlist}`;
      if (cond === 0xe && (w & 0x8000) !== 0) {
        info.isUnconditionalReturn = true;
      }
    } else {
      const mode = `${U ? 'i' : 'd'}${P ? 'b' : 'a'}`;
      info.disasm = `${L ? 'ldm' : 'stm'}${mode}${cc} ${REG_NAMES[rn]}${W ? '!' : ''}, ${rlist}`;
    }
    if (rn === 15) {
      info.isPcRelative = true;
      info.pcRelKind = 'ldm-pc';
    }
    if (L && (w & 0x8000) !== 0) {
      info.writesPc = true;
    }
    return info;
  }

  // ---- Single-register Load/Store Word/Byte (bits 27:26 = 01) ----
  if (b27_26 === 1) {
    const I = (w >>> 25) & 1;
    const bit4 = (w >>> 4) & 1;
    if (I === 1 && bit4 === 1) {
      // Media instruction space (UXT/SXT/BFI/UDIV/etc.), not load/store
      info.disasm = `.word ${hex32(w)} ; media`;
      return info;
    }
    const P = (w >>> 24) & 1;
    const U = (w >>> 23) & 1;
    const B = (w >>> 22) & 1;
    const W = (w >>> 21) & 1;
    const L = (w >>> 20) & 1;
    const rn = (w >>> 16) & 0xf;
    const rt = (w >>> 12) & 0xf;
    const mn = `${L ? 'ldr' : 'str'}${B ? 'b' : ''}${cc}`;
    const sgn = U ? '' : '-';

    if (I === 0) {
      const imm12 = w & 0xfff;
      const offStr = `#${sgn}${hexShort(imm12)}`;
      info.disasm = P
        ? `${mn} ${REG_NAMES[rt]}, [${REG_NAMES[rn]}, ${offStr}]${W ? '!' : ''}`
        : `${mn} ${REG_NAMES[rt]}, [${REG_NAMES[rn]}], ${offStr}`;
      if (rn === 15) {
        info.isPcRelative = true;
        info.pcRelKind = L ? 'ldr-literal' : 'str-pc-rel';
        if (P) info.targetAddr = (addr + 8 + (U ? imm12 : -imm12)) >>> 0;
      }
    } else {
      const idxStr = `${sgn}${decodeShiftedReg(w)}`;
      info.disasm = P
        ? `${mn} ${REG_NAMES[rt]}, [${REG_NAMES[rn]}, ${idxStr}]${W ? '!' : ''}`
        : `${mn} ${REG_NAMES[rt]}, [${REG_NAMES[rn]}], ${idxStr}`;
      if (rn === 15 || (w & 0xf) === 15) {
        info.isPcRelative = true;
        info.pcRelKind = L ? 'ldr-pc-rel' : 'str-pc-rel';
      }
    }
    if (L && rt === 15) info.writesPc = true;
    return info;
  }

  // ---- VFP / Coprocessor Load/Store (VLDR/VSTR/VLDM/VSTM/LDC/STC: bits 27:25 = 110) ----
  if (b27_25 === 6) {
    const P = (w >>> 24) & 1;
    const U = (w >>> 23) & 1;
    const D = (w >>> 22) & 1;
    const W = (w >>> 21) & 1;
    const L = (w >>> 20) & 1;
    const rn = (w >>> 16) & 0xf;
    const vd = (w >>> 12) & 0xf;
    const cp = (w >>> 8) & 0xf;
    const imm8 = w & 0xff;
    if (P === 1 && W === 0 && (cp === 10 || cp === 11)) {
      const regNum = cp === 11 ? ((D << 4) | vd) : ((vd << 1) | D);
      const regPrefix = cp === 11 ? 'd' : 's';
      const immBytes = imm8 * 4;
      const sgn = U ? '' : '-';
      info.disasm = `${L ? 'vldr' : 'vstr'}${cc} ${regPrefix}${regNum}, [${REG_NAMES[rn]}, #${sgn}${hexShort(immBytes)}]`;
      if (rn === 15) {
        info.isPcRelative = true;
        info.pcRelKind = L ? 'vldr-literal' : 'vstr-pc-rel';
        info.targetAddr = (addr + 8 + (U ? immBytes : -immBytes)) >>> 0;
      }
      return info;
    }
    if (!(P === 0 && U === 0 && W === 0) && (cp === 10 || cp === 11)) {
      const regNum = cp === 11 ? ((D << 4) | vd) : ((vd << 1) | D);
      const regPrefix = cp === 11 ? 'd' : 's';
      const regCount = cp === 11 ? (imm8 >>> 1) : imm8;
      const rlist = regCount > 1
        ? `{${regPrefix}${regNum}-${regPrefix}${regNum + regCount - 1}}`
        : `{${regPrefix}${regNum}}`;
      if (rn === 13 && P === 1 && U === 0 && W === 1 && L === 0) {
        info.disasm = `vpush${cc} ${rlist}`;
      } else if (rn === 13 && P === 0 && U === 1 && W === 1 && L === 1) {
        info.disasm = `vpop${cc} ${rlist}`;
      } else {
        const mode = U ? 'ia' : 'db';
        info.disasm = `${L ? 'vldm' : 'vstm'}${mode}${cc} ${REG_NAMES[rn]}${W ? '!' : ''}, ${rlist}`;
      }
      if (rn === 15) {
        info.isPcRelative = true;
        info.pcRelKind = L ? 'vldm-pc' : 'vstm-pc';
        if (!P && U) info.targetAddr = (addr + 8) >>> 0;
      }
      return info;
    }
    if (!(P === 0 && U === 0 && W === 0) && rn === 15) {
      info.isPcRelative = true;
      info.pcRelKind = L ? 'ldc-pc' : 'stc-pc';
    }
    return info;
  }

  // ---- Data Processing & Extra Load/Store (bits 27:26 = 00) ----
  if (b27_26 === 0) {
    const bit25 = (w >>> 25) & 1;
    const opc = (w >>> 21) & 0xf;
    const S = (w >>> 20) & 1;
    const rn = (w >>> 16) & 0xf;
    const rd = (w >>> 12) & 0xf;

    if (bit25 === 1) {
      // MOVW / MOVT
      if (opc === 8 && S === 0) {
        const imm16 = ((w >>> 4) & 0xf000) | (w & 0xfff);
        info.disasm = `movw${cc} ${REG_NAMES[rd]}, #${hexShort(imm16)}`;
        if (rd === 15) info.writesPc = true;
        return info;
      }
      if (opc === 10 && S === 0) {
        const imm16 = ((w >>> 4) & 0xf000) | (w & 0xfff);
        info.disasm = `movt${cc} ${REG_NAMES[rd]}, #${hexShort(imm16)}`;
        if (rd === 15) info.writesPc = true;
        return info;
      }
      if ((opc === 9 || opc === 11) && S === 0) {
        info.disasm = `msr${cc} ...`;
        return info;
      }
      const rot = ((w >>> 8) & 0xf) * 2;
      const imm = ror32(w & 0xff, rot);
      const mn = DP_OPCODES[opc];
      const sfx = (S && (opc < 8 || opc > 11)) ? 's' : '';
      if (opc >= 8 && opc <= 11) {
        info.disasm = `${mn}${cc} ${REG_NAMES[rn]}, #${hexShort(imm)}`;
      } else if (opc === 13 || opc === 15) {
        info.disasm = `${mn}${sfx}${cc} ${REG_NAMES[rd]}, #${hexShort(imm)}`;
      } else {
        info.disasm = `${mn}${sfx}${cc} ${REG_NAMES[rd]}, ${REG_NAMES[rn]}, #${hexShort(imm)}`;
      }
      if (opc !== 13 && opc !== 15 && rn === 15) {
        info.isPcRelative = true;
        info.pcRelKind = 'data-proc-pc';
        if (opc === 4) info.targetAddr = (addr + 8 + imm) >>> 0; // add rX, pc, #imm
        else if (opc === 2) info.targetAddr = (addr + 8 - imm) >>> 0; // sub rX, pc, #imm
      }
      if ((opc < 8 || opc > 11) && rd === 15) {
        info.writesPc = true;
      }
      return info;
    }

    // bit25 === 0
    const bit7 = (w >>> 7) & 1;
    const bit4 = (w >>> 4) & 1;
    const sh65 = (w >>> 5) & 3;

    // Extra load/store: halfword / signed byte / doubleword
    if (bit7 === 1 && bit4 === 1 && sh65 !== 0) {
      const P = (w >>> 24) & 1;
      const U = (w >>> 23) & 1;
      const I = (w >>> 22) & 1;
      const W = (w >>> 21) & 1;
      const L = (w >>> 20) & 1;
      const sgn = U ? '' : '-';
      const imm8 = ((w >>> 4) & 0xf0) | (w & 0xf);
      const offStr = I ? `#${sgn}${hexShort(imm8)}` : `${sgn}${REG_NAMES[w & 0xf]}`;
      const addrStr = P
        ? `[${REG_NAMES[rn]}, ${offStr}]${W ? '!' : ''}`
        : `[${REG_NAMES[rn]}], ${offStr}`;
      let mn;
      let isLoad = false;
      if (sh65 === 1) {
        mn = L ? 'ldrh' : 'strh';
        isLoad = L === 1;
      } else if (sh65 === 2) {
        mn = L ? 'ldrsb' : 'ldrd';
        isLoad = true;
      } else {
        mn = L ? 'ldrsh' : 'strd';
        isLoad = L === 1;
      }
      info.disasm = `${mn}${cc} ${REG_NAMES[rd]}, ${addrStr}`;
      if (rn === 15 || (!I && (w & 0xf) === 15)) {
        info.isPcRelative = true;
        info.pcRelKind = 'ldr-literal';
        if (I && P && rn === 15) {
          info.targetAddr = (addr + 8 + (U ? imm8 : -imm8)) >>> 0;
        }
      }
      if (isLoad && (rd === 15 || (mn === 'ldrd' && rd === 14))) {
        info.writesPc = true;
      }
      return info;
    }

    // Multiply / swap / misc
    if (bit7 === 1 && bit4 === 1) return info;
    if ((opc & 0xc) === 0x8 && S === 0) return info;

    // Data processing register / register-shifted register
    const rm = w & 0xf;
    const mn = DP_OPCODES[opc];
    const sfx = (S && (opc < 8 || opc > 11)) ? 's' : '';
    if (w === 0xe1a00000) {
      info.disasm = 'nop';
    } else if (opc >= 8 && opc <= 11) {
      info.disasm = `${mn}${cc} ${REG_NAMES[rn]}, ${decodeShiftedReg(w)}`;
    } else if (opc === 13 || opc === 15) {
      info.disasm = `${mn}${sfx}${cc} ${REG_NAMES[rd]}, ${decodeShiftedReg(w)}`;
    } else {
      info.disasm = `${mn}${sfx}${cc} ${REG_NAMES[rd]}, ${REG_NAMES[rn]}, ${decodeShiftedReg(w)}`;
    }

    if ((opc !== 13 && opc !== 15 && rn === 15) || rm === 15) {
      info.isPcRelative = true;
      info.pcRelKind = 'data-proc-pc';
    }
    if ((opc < 8 || opc > 11) && rd === 15) {
      info.writesPc = true;
      if (w === ARM32_MOV_PC_LR) {
        info.isUnconditionalReturn = true;
      }
    }
    return info;
  }

  return info;
}

/**
 * Perform fail-closed ARM32 8-byte inline-trampoline hook safety checks against a flat
 * binary image (default MHGU 1.4.0 flat layout: `flat_off = vaddr + 0x100`,
 * `.text` in `[0x100, 0x013f1dec)`).
 */
export function checkArm32HookSafety(flatInput, targets, options = {}) {
  const flatBuf = asBuffer(flatInput);
  const {
    headerOffset = DEFAULT_FLAT_HEADER_OFFSET,
    textStart = MHGU_140_TEXT_START,
    textEnd = MHGU_140_TEXT_END,
  } = options;

  const targetList = Array.isArray(targets) ? targets : [targets];
  const results = [];

  for (let idx = 0; idx < targetList.length; idx++) {
    const raw = targetList[idx];
    const spec = (typeof raw === 'number' || typeof raw === 'string')
      ? { vaddr: raw }
      : { ...raw };

    const hazards = [];
    const warnings = [];
    let vaddr = null;
    let parsedOk = true;

    try {
      vaddr = parseIntArg(spec.vaddr, 'vaddr');
    } catch (err) {
      parsedOk = false;
      hazards.push({
        code: 'INVALID_VADDR',
        severity: 'error',
        wordIndex: null,
        message: err.message,
      });
    }

    const name = spec.name ?? (vaddr !== null ? hexShort(vaddr) : `target[${idx}]`);

    if (!parsedOk) {
      results.push({
        name,
        vaddr: null,
        vaddrHex: null,
        flatOffset: null,
        flatOffsetHex: null,
        safe: false,
        status: 'UNSAFE',
        recommendation: 'fix-target-or-version',
        word0: null,
        word0Hex: null,
        disasm0: null,
        word1: null,
        word1Hex: null,
        disasm1: null,
        hazards,
        warnings,
      });
      continue;
    }

    const flatOffset = vaddr + headerOffset;

    // 1. 4-byte alignment
    if ((vaddr & 3) !== 0) {
      hazards.push({
        code: 'UNALIGNED_VADDR',
        severity: 'error',
        wordIndex: null,
        message: `vaddr ${hexShort(vaddr)} is not 4-byte ARM32 aligned`,
      });
    }

    // 2. .text bounds check (8-byte detour covers [vaddr, vaddr + 8))
    if (vaddr < textStart || vaddr + 8 > textEnd) {
      hazards.push({
        code: 'OUT_OF_TEXT_RANGE',
        severity: 'error',
        wordIndex: null,
        message: `hook range [${hexShort(vaddr)}, ${hexShort(vaddr + 8)}) lies outside .text [${hexShort(textStart)}, ${hexShort(textEnd)})`,
      });
    }

    // 3. Flat image bounds check
    const inImage = flatOffset >= 0 && flatOffset + 8 <= flatBuf.length;
    if (!inImage) {
      hazards.push({
        code: 'OUT_OF_IMAGE_BOUNDS',
        severity: 'error',
        wordIndex: null,
        message: `flat offset [${hexShort(flatOffset)}, ${hexShort(flatOffset + 8)}) out of flat image bounds (${flatBuf.length} B)`,
      });
    }

    let w0 = null;
    let w1 = null;
    let a0 = null;
    let a1 = null;

    if (inImage && (vaddr & 3) === 0) {
      w0 = flatBuf.readUInt32LE(flatOffset);
      w1 = flatBuf.readUInt32LE(flatOffset + 4);
      a0 = analyzeArm32Instruction(w0, vaddr);
      a1 = analyzeArm32Instruction(w1, vaddr + 4);

      // 4. Optional expectedWord0 / expectedWord1 match
      if (spec.expectedWord0 !== undefined && spec.expectedWord0 !== null) {
        const exp0 = parseIntArg(spec.expectedWord0, 'expectedWord0') >>> 0;
        if (w0 !== exp0) {
          hazards.push({
            code: 'EXPECTED_WORD0_MISMATCH',
            severity: 'error',
            wordIndex: 0,
            expected: hex32(exp0),
            actual: hex32(w0),
            message: `word0 mismatch at ${hexShort(vaddr)}: expected ${hex32(exp0)}, got ${hex32(w0)} (${a0.disasm})`,
          });
        }
      }
      if (spec.expectedWord1 !== undefined && spec.expectedWord1 !== null) {
        const exp1 = parseIntArg(spec.expectedWord1, 'expectedWord1') >>> 0;
        if (w1 !== exp1) {
          hazards.push({
            code: 'EXPECTED_WORD1_MISMATCH',
            severity: 'error',
            wordIndex: 1,
            expected: hex32(exp1),
            actual: hex32(w1),
            message: `word1 mismatch at ${hexShort(vaddr + 4)}: expected ${hex32(exp1)}, got ${hex32(w1)} (${a1.disasm})`,
          });
        }
      }

      // 5. 4-byte `bx lr` / return / unconditional tail-call thunk / indirect branch stub hazard at word0
      const isUncondTailBranch = a0.pcRelKind === 'branch' && a0.isUnconditional && a0.disasm.startsWith('b ');
      if (a0.isBxLrStub) {
        hazards.push({
          code: 'BX_LR_STUB_4B',
          severity: 'error',
          wordIndex: 0,
          message: `4-byte empty stub "bx lr" (${hex32(ARM32_BX_LR)}) at ${hexShort(vaddr)}; writing an 8B inline hook clobbers the adjacent function/vtable entry at ${hexShort(vaddr + 4)} (${a1.disasm}). Use vtable slot overwrite instead.`,
        });
      } else if (a0.isUnconditionalReturn) {
        hazards.push({
          code: 'RETURN_STUB_4B',
          severity: 'error',
          wordIndex: 0,
          message: `4-byte unconditional return "${a0.disasm}" at ${hexShort(vaddr)}; writing an 8B inline hook clobbers ${hexShort(vaddr + 4)}. Use vtable slot overwrite instead.`,
        });
      } else if (isUncondTailBranch) {
        const tgtNote = a0.targetAddr !== null ? ` (target ${hexShort(a0.targetAddr)})` : '';
        hazards.push({
          code: 'TAIL_BRANCH_THUNK_4B',
          severity: 'error',
          wordIndex: 0,
          pcRelKind: a0.pcRelKind,
          targetAddr: a0.targetAddr,
          message: `4-byte unconditional tail-call thunk "${a0.disasm}"${tgtNote} at ${hexShort(vaddr)}; writing an 8B inline hook clobbers the adjacent function/entry at ${hexShort(vaddr + 4)} (${a1.disasm}). Use vtable slot overwrite instead.`,
        });
      } else if (a0.isIndirectBranch && a0.isUnconditional) {
        hazards.push({
          code: 'INDIRECT_BRANCH_STUB_4B',
          severity: 'error',
          wordIndex: 0,
          message: `4-byte unconditional indirect branch "${a0.disasm}" at ${hexShort(vaddr)}; writing an 8B inline hook may clobber adjacent function at ${hexShort(vaddr + 4)}.`,
        });
      }

      // 6. PC-relative instructions in word0 or word1
      for (const [wi, ai] of [[0, a0], [1, a1]]) {
        if (wi === 0 && isUncondTailBranch) continue;
        if (ai.isPcRelative) {
          const tgtNote = ai.targetAddr !== null ? ` (target ${hexShort(ai.targetAddr)})` : '';
          hazards.push({
            code: 'PC_RELATIVE_INSTRUCTION',
            severity: 'error',
            wordIndex: wi,
            pcRelKind: ai.pcRelKind,
            targetAddr: ai.targetAddr,
            message: `word${wi} at ${hexShort(ai.vaddr)} is PC-relative (${ai.pcRelKind}: "${ai.disasm}")${tgtNote}; trampoline relocation must rewrite PC-relative operands or hook a non-PC-relative site.`,
          });
        } else if (ai.writesPc && !(wi === 0 && (a0.isBxLrStub || a0.isUnconditionalReturn || a0.isIndirectBranch))) {
          if (wi === 1 && ai.isUnconditionalReturn) {
            warnings.push({
              code: 'SHORT_8B_FUNCTION_ENDS_AT_WORD1',
              severity: 'warning',
              wordIndex: 1,
              message: `word1 at ${hexShort(ai.vaddr)} is an unconditional return ("${ai.disasm}"); this is an 8-byte leaf function.`,
            });
          } else {
            hazards.push({
              code: 'PC_WRITE_IN_PROLOGUE',
              severity: 'error',
              wordIndex: wi,
              message: `word${wi} at ${hexShort(ai.vaddr)} modifies PC ("${ai.disasm}"); inline trampoline requires control-flow handling.`,
            });
          }
        }
      }
    }

    const safe = hazards.length === 0;
    let recommendation = 'inline-hook-ok';
    if (!safe) {
      if (hazards.some(h =>
        h.code === 'INVALID_VADDR'
        || h.code === 'UNALIGNED_VADDR'
        || h.code === 'OUT_OF_TEXT_RANGE'
        || h.code === 'OUT_OF_IMAGE_BOUNDS'
        || h.code === 'EXPECTED_WORD0_MISMATCH'
        || h.code === 'EXPECTED_WORD1_MISMATCH'
      )) {
        recommendation = 'fix-target-or-version';
      } else if (hazards.some(h =>
        h.code === 'BX_LR_STUB_4B'
        || h.code === 'RETURN_STUB_4B'
        || h.code === 'TAIL_BRANCH_THUNK_4B'
        || h.code === 'INDIRECT_BRANCH_STUB_4B'
      )) {
        recommendation = 'use-vtable-slot-overwrite';
      } else if (hazards.some(h => h.code === 'PC_RELATIVE_INSTRUCTION')) {
        recommendation = 'relocate-pc-relative-trampoline';
      } else {
        recommendation = 'fix-target-or-version';
      }
    }

    results.push({
      name,
      vaddr,
      vaddrHex: hexShort(vaddr),
      flatOffset,
      flatOffsetHex: hexShort(flatOffset),
      safe,
      status: safe ? 'SAFE' : 'UNSAFE',
      recommendation,
      word0: w0,
      word0Hex: w0 !== null ? hex32(w0) : null,
      disasm0: a0 ? a0.disasm : null,
      word1: w1,
      word1Hex: w1 !== null ? hex32(w1) : null,
      disasm1: a1 ? a1.disasm : null,
      hazards,
      warnings,
    });
  }

  const safeCount = results.filter(r => r.safe).length;
  return {
    ok: safeCount === results.length,
    headerOffset,
    textStart,
    textEnd,
    total: results.length,
    safeCount,
    unsafeCount: results.length - safeCount,
    results,
  };
}

/**
 * Verify a C++ vtable slot pointer in a flat binary image, optionally checking against an
 * expected target function address and disassembling the target's entry instructions.
 */
export function checkVtableSlot(flatInput, vtableVaddrInput, slotByteOffsetInput, expectedTargetInput, optionsInput) {
  const flatBuf = asBuffer(flatInput);
  let expectedTargetRaw = expectedTargetInput;
  let options = optionsInput || {};
  if (typeof expectedTargetInput === 'object' && expectedTargetInput !== null) {
    options = expectedTargetInput;
    expectedTargetRaw = undefined;
  }

  const {
    headerOffset = DEFAULT_FLAT_HEADER_OFFSET,
    textStart = MHGU_140_TEXT_START,
    textEnd = MHGU_140_TEXT_END,
  } = options;

  const vtableVaddr = parseIntArg(vtableVaddrInput, 'vtableVaddr');
  const slotByteOffset = parseIntArg(slotByteOffsetInput, 'slotByteOffset');
  const expectedTarget = (expectedTargetRaw !== undefined && expectedTargetRaw !== null)
    ? parseIntArg(expectedTargetRaw, 'expectedTarget')
    : null;

  const errors = [];
  if ((vtableVaddr & 3) !== 0) {
    errors.push(`vtableVaddr ${hexShort(vtableVaddr)} is not 4-byte aligned`);
  }
  if ((slotByteOffset & 3) !== 0) {
    errors.push(`slotByteOffset ${hexShort(slotByteOffset)} is not 4-byte aligned`);
  }

  const slotVaddr = vtableVaddr + slotByteOffset;
  const slotIndex = Math.floor(slotByteOffset / 4);
  const slotFlatOffset = slotVaddr + headerOffset;

  let targetVaddr = null;
  let targetWord0 = null;
  let targetWord1 = null;
  let a0 = null;
  let a1 = null;
  let targetInText = false;
  let targetAligned = false;

  if (slotFlatOffset < 0 || slotFlatOffset + 4 > flatBuf.length) {
    errors.push(`vtable slot flat offset ${hexShort(slotFlatOffset)} out of image bounds (${flatBuf.length} B)`);
  } else if (errors.length === 0) {
    targetVaddr = flatBuf.readUInt32LE(slotFlatOffset);
    targetAligned = (targetVaddr & 3) === 0;
    targetInText = targetVaddr !== 0 && targetVaddr >= textStart && targetVaddr + 4 <= textEnd;

    if (targetVaddr === 0) {
      errors.push('vtable target is NULL (0x0)');
    } else {
      if (!targetAligned) {
        errors.push(`vtable target ${hexShort(targetVaddr)} is not 4-byte aligned`);
      }
      if (!targetInText) {
        errors.push(`vtable target ${hexShort(targetVaddr)} lies outside .text [${hexShort(textStart)}, ${hexShort(textEnd)})`);
      }
    }
    if (expectedTarget !== null && (targetVaddr >>> 0) !== (expectedTarget >>> 0)) {
      errors.push(`vtable slot target mismatch: expected ${hexShort(expectedTarget)}, got ${hexShort(targetVaddr)}`);
    }

    const targetFlatOff = targetVaddr + headerOffset;
    if (targetVaddr !== 0 && targetAligned && targetFlatOff >= 0 && targetFlatOff + 4 <= flatBuf.length) {
      targetWord0 = flatBuf.readUInt32LE(targetFlatOff);
      a0 = analyzeArm32Instruction(targetWord0, targetVaddr);
      if (targetFlatOff + 8 <= flatBuf.length) {
        targetWord1 = flatBuf.readUInt32LE(targetFlatOff + 4);
        a1 = analyzeArm32Instruction(targetWord1, targetVaddr + 4);
      }
    } else if (targetVaddr !== 0 && targetAligned) {
      errors.push(`vtable target flat offset ${hexShort(targetFlatOff)} out of image bounds (${flatBuf.length} B)`);
    }
  }

  return {
    ok: errors.length === 0,
    vtableVaddr,
    vtableVaddrHex: hexShort(vtableVaddr),
    slotByteOffset,
    slotByteOffsetHex: hexShort(slotByteOffset),
    slotIndex,
    slotVaddr,
    slotVaddrHex: hexShort(slotVaddr),
    slotFlatOffset,
    targetVaddr,
    targetVaddrHex: targetVaddr !== null ? hexShort(targetVaddr) : null,
    expectedTarget,
    expectedTargetHex: expectedTarget !== null ? hexShort(expectedTarget) : null,
    targetInText,
    targetAligned,
    targetWord0,
    targetWord0Hex: targetWord0 !== null ? hex32(targetWord0) : null,
    targetDisasm0: a0 ? a0.disasm : null,
    targetWord1,
    targetWord1Hex: targetWord1 !== null ? hex32(targetWord1) : null,
    targetDisasm1: a1 ? a1.disasm : null,
    targetIsBxLrStub: a0 ? a0.isBxLrStub : false,
    errors,
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function usage(msg) {
  if (msg) console.error(msg);
  console.error(
    'usage:\n' +
    '  node mtf-gu/nro.mjs inspect <file.nro> [--json] [--allow-export a,b] [--allow-import x,y]\n' +
    '  node mtf-gu/nro.mjs hook-check <flat.bin> <vaddr[:exp0[:exp1]]> ... [--json] [--header-offset 0x100] [--text-end 0x013f1dec]\n' +
    '  node mtf-gu/nro.mjs vtable-check <flat.bin> <vtableVaddr> <slotByteOffset> [expectedTarget] [--json] [--header-offset 0x100]',
  );
  process.exit(2);
}

function parseCliFlags(argv) {
  const flags = {
    json: false,
    allowExports: undefined,
    allowImports: undefined,
    headerOffset: DEFAULT_FLAT_HEADER_OFFSET,
    textEnd: MHGU_140_TEXT_END,
  };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') {
      flags.json = true;
    } else if (a === '--allow-export' && i + 1 < argv.length) {
      const list = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
      flags.allowExports = [...(flags.allowExports || []), ...list];
    } else if (a === '--allow-import' && i + 1 < argv.length) {
      const list = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
      flags.allowImports = [...(flags.allowImports || []), ...list];
    } else if (a === '--header-offset' && i + 1 < argv.length) {
      flags.headerOffset = parseIntArg(argv[++i], '--header-offset');
    } else if (a === '--text-end' && i + 1 < argv.length) {
      flags.textEnd = parseIntArg(argv[++i], '--text-end');
    } else if (a.startsWith('--')) {
      usage(`unknown option ${JSON.stringify(a)}`);
    } else {
      pos.push(a);
    }
  }
  return { flags, pos };
}

function parseTargetArg(raw) {
  const parts = raw.split(':');
  if (parts.length > 3) usage(`invalid target spec ${JSON.stringify(raw)} (expected vaddr[:exp0[:exp1]])`);
  const spec = { vaddr: parseIntArg(parts[0], 'vaddr') };
  if (parts[1] !== undefined && parts[1] !== '') spec.expectedWord0 = parseIntArg(parts[1], 'expectedWord0');
  if (parts[2] !== undefined && parts[2] !== '') spec.expectedWord1 = parseIntArg(parts[2], 'expectedWord1');
  return spec;
}

function main(argv) {
  const { flags, pos } = parseCliFlags(argv);
  if (pos.length < 2) usage(null);
  const [cmd, ...rest] = pos;

  if (cmd === 'inspect' && rest.length === 1) {
    const file = rest[0];
    const buf = fs.readFileSync(file);
    const report = inspectNro(buf, {
      label: file,
      allowedExports: flags.allowExports,
      allowedImports: flags.allowImports,
    });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`NRO0 ${file} size=${report.nroSize} B (file=${report.fileSize} B) sha256=${report.sha256}`);
      console.log(`  buildId=${report.buildId} mod0=${report.mod0OffsetHex} dsoHandle=${report.dsoHandleOffsetHex}`);
      for (const s of report.segments) {
        console.log(`  .${s.name.padEnd(4)} offset=${s.offsetHex} size=${s.sizeHex} (${s.size} B)`);
      }
      console.log(
        `  symbols: exports=${report.exportCount} imports=${report.importCount} local=${report.localSymbolCount} (hash=${report.hashSource})`,
      );
      const relStr = Object.entries(report.relocations.byType).map(([k, v]) => `${k}=${v}`).join(', ') || 'none';
      console.log(`  relocations (${report.relocations.totalCount}): ${relStr}`);
      if (report.exports.length > 0) {
        console.log(`  exports: ${report.exports.map(e => `${e.name}@${e.addressHex}`).join(', ')}`);
      }
      if (report.imports.length > 0) {
        console.log(`  imports: ${report.imports.map(e => e.name).join(', ')}`);
      }
      if (report.policy.checked) {
        console.log(`  policy: ${report.policy.compliant ? 'COMPLIANT' : 'VIOLATIONS (' + report.policy.violations.length + ')'}`);
        for (const v of report.policy.violations) console.log(`    - ${v}`);
      }
    }
    if (report.policy.checked && !report.policy.compliant) process.exit(1);
    return;
  }

  if (cmd === 'hook-check' && rest.length >= 2) {
    const [flatFile, ...rawTargets] = rest;
    const flatBuf = fs.readFileSync(flatFile);
    const targets = rawTargets.map(parseTargetArg);
    const report = checkArm32HookSafety(flatBuf, targets, {
      headerOffset: flags.headerOffset,
      textEnd: flags.textEnd,
    });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`ARM32 hook-check ${flatFile}: ${report.safeCount}/${report.total} SAFE (headerOffset=${hexShort(report.headerOffset)}, textEnd=${hexShort(report.textEnd)})`);
      for (const r of report.results) {
        console.log(`  [${r.status}] ${r.vaddrHex} w0=${r.word0Hex ?? 'n/a'} (${r.disasm0 ?? '-'}) | w1=${r.word1Hex ?? 'n/a'} (${r.disasm1 ?? '-'}) -> ${r.recommendation}`);
        for (const h of r.hazards) console.log(`    ! [${h.code}] ${h.message}`);
        for (const w of r.warnings) console.log(`    ~ [${w.code}] ${w.message}`);
      }
    }
    if (!report.ok) process.exit(1);
    return;
  }

  if (cmd === 'vtable-check' && (rest.length === 3 || rest.length === 4)) {
    const [flatFile, vtArg, slotArg, expArg] = rest;
    const flatBuf = fs.readFileSync(flatFile);
    const report = checkVtableSlot(flatBuf, vtArg, slotArg, expArg, {
      headerOffset: flags.headerOffset,
      textEnd: flags.textEnd,
    });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `ARM32 vtable-check ${flatFile}: [${report.ok ? 'OK' : 'FAIL'}] vt=${report.vtableVaddrHex}+${report.slotByteOffsetHex} (slot ${report.slotIndex}) -> ${report.targetVaddrHex} (${report.targetDisasm0 ?? '-'}) bxLrStub=${report.targetIsBxLrStub}`,
      );
      for (const e of report.errors) console.log(`    ! ${e}`);
    }
    if (!report.ok) process.exit(1);
    return;
  }

  usage(`unknown or invalid command ${JSON.stringify(cmd)}`);
}

const invoked = import.meta.main === true
  || (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href);
if (invoked) main(process.argv.slice(2));
