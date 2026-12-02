// Clean-room ARM32 (ARMv7-A) static binary indexing primitives:
//   1. Exact Clopper-Pearson 95% confidence lower bound (`clopperPearson95Lower`)
//   2. ARM32 `-fPIC` register, GOT, literal, callback-pointer & tail-branch scanner (`scanArm32PicRefs`)
//   3. ARM32 indirect jump-table decoder (`decodeArm32JumpTables`)
//   4. Symbolic property-list registration extractor (`extractPropertyRegistrations`)
//
// Pure MIT clean-room library: zero external dependencies, zero hardcoded retail binary addresses.

import { pathToFileURL } from 'node:url';

function asBuffer(input) {
  return Buffer.isBuffer(input) ? input : Buffer.from(input);
}

export function rotateRight32(val, rotBits) {
  const r = rotBits & 31;
  return r === 0 ? (val >>> 0) : (((val >>> r) | (val << (32 - r))) >>> 0);
}

export function decodeArmImm12(word) {
  const imm8 = word & 0xff;
  const rot = ((word >>> 8) & 0xf) * 2;
  return rotateRight32(imm8, rot);
}

// Log-gamma (Lanczos approximation) + Lentz continued fraction for regularized incomplete beta I_x(a, b)
function logGamma(z) {
  const g = 7;
  const p = [
    0.99999999999980993,
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.log(Math.PI) - Math.log(Math.sin(Math.PI * z)) - logGamma(1 - z);
  }
  let x = p[0];
  const zm = z - 1;
  for (let i = 1; i < g + 2; i++) x += p[i] / (zm + i);
  const t = zm + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (zm + 0.5) * Math.log(t) - t + Math.log(x);
}

function betaCf(a, b, x) {
  const maxIter = 200;
  const eps = 3e-12;
  const fpMin = 1e-30;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < fpMin) d = fpMin;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= maxIter; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < fpMin) d = fpMin;
    c = 1 + aa / c;
    if (Math.abs(c) < fpMin) c = fpMin;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < eps) break;
  }
  return h;
}

export function regIncompleteBeta(a, b, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  if (x < (a + 1) / (a + b + 2)) {
    return (bt * betaCf(a, b, x)) / a;
  }
  return 1 - (bt * betaCf(b, a, 1 - x)) / b;
}

/**
 * Exact Clopper-Pearson lower bound (in percent 0..100) for Binomial(trials, p) observing `successes`.
 * Default `alpha = 0.025` corresponds to the standard two-sided 95% Clopper-Pearson confidence interval lower bound.
 */
export function clopperPearson95Lower(successes, trials, alpha = 0.025) {
  if (!Number.isInteger(trials) || trials <= 0 || !Number.isInteger(successes) || successes < 0 || successes > trials) {
    return 0;
  }
  if (successes === 0) return 0;
  if (successes === trials) return Math.pow(alpha, 1 / trials) * 100;
  let lo = 0;
  let hi = 1;
  const a = successes;
  const b = trials - successes + 1;
  for (let iter = 0; iter < 64; iter++) {
    const mid = 0.5 * (lo + hi);
    if (regIncompleteBeta(a, b, mid) < alpha) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi) * 100;
}

/**
 * Read a NUL-terminated printable ASCII identifier/string at virtual address `va`.
 * Requires `requireLeadingNul` (default true) so mid-blob random printable runs are rejected.
 */
export function readBoundedAscii(buf, va, {
  headerPad = 0,
  minVa = 0,
  maxVa = buf.length - headerPad,
  minLen = 2,
  maxLen = 160,
  requireLeadingNul = true,
} = {}) {
  const b = asBuffer(buf);
  if (va < minVa || va >= maxVa) return null;
  const off = va + headerPad;
  if (off < 0 || off >= b.length) return null;
  if (requireLeadingNul && off > 0 && b[off - 1] !== 0) return null;
  let end = off;
  const lim = Math.min(b.length, off + maxLen);
  while (end < lim && b[end] >= 0x20 && b[end] <= 0x7e) end++;
  if (end - off < minLen || end >= b.length || b[end] !== 0) return null;
  return b.subarray(off, end).toString('latin1');
}

/**
 * Decode ARM32 indirect jump tables inside `[fnStartVa, fnEndVa)`.
 * Supports:
 *   - PIC offset tables (`add rBase, pc, #imm` + `ldr/ldrb/ldrh rOff, ...` + `add<cc> pc, rA, rB (, lsl #s)`)
 *   - Inline PC address tables (`ldr<ls/cc> pc, [pc, rIdx, lsl #2]`)
 */
export function decodeArm32JumpTables(buf, fnStartVa, fnEndVa, {
  headerPad = 0,
  textStartVa = 0,
  textEndVa = buf.length - headerPad,
  maxEntries = 2048,
} = {}) {
  const b = asBuffer(buf);
  const inText = (va) => va >= textStartVa && va + 4 <= textEndVa && (va & 3) === 0;
  const rd32 = (va) => b.readUInt32LE(va + headerPad) >>> 0;
  const rd16 = (va) => b.readUInt16LE(va + headerPad);
  const rdb = (va) => b[va + headerPad];

  const tables = [];
  for (let va = fnStartVa; va + 4 <= fnEndVa && va + 4 <= textEndVa; va += 4) {
    const w = rd32(va);
    const cond = w >>> 28;
    if (cond === 0xf) continue;

    // Idiom 1: `add<cc> pc, rN, rM (, lsl #s)`
    if (((w >>> 25) & 7) === 0 && ((w >>> 21) & 0xf) === 4 && ((w >>> 12) & 0xf) === 15 && ((w >>> 4) & 1) === 0) {
      const rn = (w >>> 16) & 0xf;
      const rm = w & 0xf;
      const shiftAmt = (w >>> 7) & 0x1f;
      const shiftType = (w >>> 5) & 3;
      let tblBase = null;
      let entryKind = 's32';
      let maxIdx = null;
      const constRegs = new Map();

      for (let k = Math.max(fnStartVa, va - 64); k < va; k += 4) {
        const kw = rd32(k);
        if ((kw >>> 28) === 0xf) continue;
        if ((kw & 0x0ff00000) === 0x03000000) {
          const rd = (kw >>> 12) & 0xf;
          constRegs.set(rd, (((kw >>> 4) & 0xf000) | (kw & 0xfff)) >>> 0);
        } else if (((kw >>> 25) & 7) === 1 && ((kw >>> 21) & 0xf) === 4 && ((kw >>> 16) & 0xf) === 15) {
          const rd = (kw >>> 12) & 0xf;
          const imm = decodeArmImm12(kw);
          if (rd === rn || rd === rm) {
            tblBase = (k + 8 + imm) >>> 0;
          }
        } else if (((kw >>> 25) & 7) === 1 && ((kw >>> 21) & 0xf) === 10) {
          const imm = decodeArmImm12(kw);
          if (imm < maxEntries) maxIdx = imm;
        } else if (((kw >>> 25) & 7) === 0 && ((kw >>> 21) & 0xf) === 10 && ((kw >>> 4) & 0xff) === 0) {
          const r2 = kw & 0xf;
          if (constRegs.has(r2) && constRegs.get(r2) < maxEntries) maxIdx = constRegs.get(r2);
        } else if (((kw >>> 26) & 3) === 1 && ((kw >>> 20) & 1) === 1 && ((kw >>> 22) & 1) === 1) {
          entryKind = 'u8';
        } else if ((kw & 0x0e1000b0) === 0x001000b0) {
          entryKind = (kw & 0x40) ? 'unsupported_signed_half' : 'u16';
        }
      }

      if (tblBase !== null && maxIdx !== null && maxIdx >= 1 && tblBase >= textStartVa && tblBase < textEndVa) {
        const addBase = (rn === 15 || rm === 15) ? ((va + 8) >>> 0) : tblBase;
        const targets = [];
        let valid = true;
        for (let i = 0; i <= maxIdx; i++) {
          let rawOff = 0;
          if (entryKind === 's32') {
            if (tblBase + i * 4 + 4 > textEndVa) { valid = false; break; }
            rawOff = rd32(tblBase + i * 4) | 0;
          } else if (entryKind === 'u16') {
            if (tblBase + i * 2 + 2 > textEndVa) { valid = false; break; }
            rawOff = rd16(tblBase + i * 2);
          } else if (entryKind === 'u8') {
            if (tblBase + i >= textEndVa) { valid = false; break; }
            rawOff = rdb(tblBase + i);
          } else {
            valid = false;
            break;
          }
          const scaled = (shiftType === 0 && shiftAmt > 0) ? (rawOff << shiftAmt) : rawOff;
          const tgt = (addBase + scaled) >>> 0;
          if (!inText(tgt)) { valid = false; break; }
          targets.push(tgt);
        }
        if (valid && targets.length >= 2) {
          tables.push({ siteVa: va, tableVa: tblBase, entryKind, count: targets.length, targets });
        }
      }
      continue;
    }

    // Idiom 2: `ldr<ls/cc> pc, [pc, rIdx, lsl #2]`
    if (((w & 0x0ff0f000) >>> 0) === 0x0790f000 && ((w >>> 16) & 0xf) === 15 && ((w >>> 4) & 0xff) === 0x10) {
      let maxIdx = null;
      for (let k = Math.max(fnStartVa, va - 24); k < va; k += 4) {
        const kw = rd32(k);
        if (((kw >>> 25) & 7) === 1 && ((kw >>> 21) & 0xf) === 10) {
          const imm = decodeArmImm12(kw);
          if (imm < maxEntries) maxIdx = imm;
        }
      }
      const tblBase = (va + 8) >>> 0;
      if (maxIdx !== null && maxIdx >= 1 && tblBase + (maxIdx + 1) * 4 <= textEndVa) {
        const targets = [];
        let valid = true;
        for (let i = 0; i <= maxIdx; i++) {
          const tgt = rd32(tblBase + i * 4);
          if (!inText(tgt)) { valid = false; break; }
          targets.push(tgt);
        }
        if (valid && targets.length >= 2) {
          tables.push({ siteVa: va, tableVa: tblBase, entryKind: 'ldr_pc_u32', count: targets.length, targets });
        }
      }
    }
  }
  return tables;
}

/**
 * Scan ARM32 `-fPIC` GOT loads, PC-relative addresses, stored pointers, and inter-procedural `B<cc>` branches.
 */
export function scanArm32PicRefs(buf, fnStartVa, fnEndVa, {
  headerPad = 0,
  textStartVa = 0,
  textEndVa = buf.length - headerPad,
  imgEndVa = buf.length - headerPad,
  gotMinVa = textEndVa,
} = {}) {
  const b = asBuffer(buf);
  const inImage = (va) => va >= 0 && va + 4 <= imgEndVa;
  const rd32 = (va) => b.readUInt32LE(va + headerPad) >>> 0;

  const litReg = new Map();
  const addrReg = new Map();
  const gotLoads = [];
  const picAddrs = [];
  const storedPtrs = [];
  const directCalls = [];
  const tailBranches = [];

  for (let va = fnStartVa; va + 4 <= fnEndVa && va + 4 <= textEndVa; va += 4) {
    const w = rd32(va);
    const cond = w >>> 28;
    if (cond === 0xf) continue;

    // Branch / Call (`b<cc>` or `bl<cc>`)
    if (((w >>> 25) & 7) === 5) {
      let off = (w & 0xffffff) << 2;
      if (off & 0x02000000) off -= 0x04000000;
      const tgt = (va + 8 + off) >>> 0;
      const isBl = ((w >>> 24) & 1) === 1;
      if (isBl) {
        directCalls.push({ siteVa: va, targetVa: tgt, r0: addrReg.get(0) ?? litReg.get(0) ?? null, r1: addrReg.get(1) ?? litReg.get(1) ?? null });
        for (const r of [0, 1, 2, 3, 12]) {
          addrReg.delete(r);
          litReg.delete(r);
        }
      } else if (tgt < fnStartVa || tgt >= fnEndVa) {
        tailBranches.push({ siteVa: va, targetVa: tgt, unconditional: cond === 0xe });
      }
      continue;
    }

    // movw / movt
    if ((w & 0x0ff00000) === 0x03000000) {
      const rd = (w >>> 12) & 0xf;
      litReg.set(rd, (((w >>> 4) & 0xf000) | (w & 0xfff)) >>> 0);
      addrReg.delete(rd);
      continue;
    }
    if ((w & 0x0ff00000) === 0x03400000) {
      const rd = (w >>> 12) & 0xf;
      const hi = ((w >>> 4) & 0xf000) | (w & 0xfff);
      litReg.set(rd, (((hi << 16) >>> 0) | ((litReg.get(rd) ?? 0) & 0xffff)) >>> 0);
      addrReg.delete(rd);
      continue;
    }

    // ldr rT, [rN, #±imm12]
    if (((w >>> 26) & 3) === 1 && ((w >>> 25) & 1) === 0 && ((w >>> 22) & 1) === 0 && ((w >>> 20) & 1) === 1) {
      const imm = w & 0xfff;
      const up = (w >>> 23) & 1;
      const P = (w >>> 24) & 1;
      const rn = (w >>> 16) & 0xf;
      const rt = (w >>> 12) & 0xf;
      if (rn === 15 && P === 1) {
        const lit = (va + 8 + (up ? imm : -imm)) >>> 0;
        if (inImage(lit)) {
          const val = rd32(lit);
          litReg.set(rt, val);
          if (val >= textEndVa && val < 0x08000000) addrReg.set(rt, val);
          else addrReg.delete(rt);
        }
        continue;
      }
      if (rn !== 15 && P === 1 && addrReg.has(rn)) {
        const slot = (addrReg.get(rn) + (up ? imm : -imm)) >>> 0;
        if (slot >= gotMinVa && inImage(slot)) {
          const val = rd32(slot);
          addrReg.set(rt, val);
          litReg.delete(rt);
          gotLoads.push({ siteVa: va, slotVa: slot, targetVa: val });
          continue;
        }
      }
      addrReg.delete(rt);
      litReg.delete(rt);
      continue;
    }

    // ldr rD, [rN, ±rM] (unscaled register offset)
    if (((w >>> 26) & 3) === 1 && ((w >>> 25) & 1) === 1 && ((w >>> 4) & 0xff) === 0 && ((w >>> 22) & 1) === 0 && ((w >>> 20) & 1) === 1) {
      const up = (w >>> 23) & 1;
      const rn = (w >>> 16) & 0xf;
      const rd = (w >>> 12) & 0xf;
      const rm = w & 0xf;
      const base = rn === 15 ? ((va + 8) >>> 0) : addrReg.get(rn);
      const off = litReg.get(rm) ?? addrReg.get(rm);
      if (base !== undefined && off !== undefined) {
        const slot = (up ? base + off : base - off) >>> 0;
        if (slot >= gotMinVa && inImage(slot)) {
          const val = rd32(slot);
          addrReg.set(rd, val);
          litReg.delete(rd);
          gotLoads.push({ siteVa: va, slotVa: slot, targetVa: val });
          continue;
        }
      }
      addrReg.delete(rd);
      litReg.delete(rd);
      continue;
    }

    // add rD, rN, rM
    if ((w & 0x0fe00ff0) === 0x00800000) {
      const rd = (w >>> 12) & 0xf;
      const rn = (w >>> 16) & 0xf;
      const rm = w & 0xf;
      let computed = null;
      if (rn === 15 || rm === 15) {
        const rx = rn === 15 ? rm : rn;
        if (litReg.has(rx)) computed = (va + 8 + litReg.get(rx)) >>> 0;
      } else if (addrReg.has(rn) && litReg.has(rm)) {
        computed = (addrReg.get(rn) + litReg.get(rm)) >>> 0;
      } else if (addrReg.has(rm) && litReg.has(rn)) {
        computed = (addrReg.get(rm) + litReg.get(rn)) >>> 0;
      }
      if (computed !== null) {
        addrReg.set(rd, computed);
        litReg.delete(rd);
        picAddrs.push({ siteVa: va, targetVa: computed });
      } else {
        addrReg.delete(rd);
        litReg.delete(rd);
      }
      continue;
    }

    // add / sub rD, rN, #immRot
    if (((w >>> 25) & 7) === 1 && (((w >>> 21) & 0xf) === 4 || ((w >>> 21) & 0xf) === 2)) {
      const isAdd = ((w >>> 21) & 0xf) === 4;
      const rd = (w >>> 12) & 0xf;
      const rn = (w >>> 16) & 0xf;
      const imm = decodeArmImm12(w);
      if (rn === 15) {
        const computed = (va + 8 + (isAdd ? imm : -imm)) >>> 0;
        addrReg.set(rd, computed);
        litReg.delete(rd);
        picAddrs.push({ siteVa: va, targetVa: computed });
      } else if (addrReg.has(rn)) {
        addrReg.set(rd, (addrReg.get(rn) + (isAdd ? imm : -imm)) >>> 0);
        litReg.delete(rd);
      } else if (litReg.has(rn)) {
        litReg.set(rd, (litReg.get(rn) + (isAdd ? imm : -imm)) >>> 0);
        addrReg.delete(rd);
      } else {
        addrReg.delete(rd);
        litReg.delete(rd);
      }
      continue;
    }

    // mov rD, rM
    if ((w & 0x0fe00ff0) === 0x01a00000) {
      const rd = (w >>> 12) & 0xf;
      const rm = w & 0xf;
      if (addrReg.has(rm)) addrReg.set(rd, addrReg.get(rm));
      else addrReg.delete(rd);
      if (litReg.has(rm)) litReg.set(rd, litReg.get(rm));
      else litReg.delete(rd);
      continue;
    }

    // mov rD, #immRot
    if (((w >>> 25) & 7) === 1 && ((w >>> 21) & 0xf) === 13) {
      const rd = (w >>> 12) & 0xf;
      const imm = decodeArmImm12(w);
      litReg.set(rd, imm);
      addrReg.delete(rd);
      continue;
    }

    // str rT, [rN, #±imm12] (pre-indexed or post-indexed)
    if (((w >>> 26) & 3) === 1 && ((w >>> 25) & 1) === 0 && ((w >>> 22) & 1) === 0 && ((w >>> 20) & 1) === 0) {
      const P = (w >>> 24) & 1;
      const up = (w >>> 23) & 1;
      const imm = P ? (up ? (w & 0xfff) : -(w & 0xfff)) : 0;
      const rn = (w >>> 16) & 0xf;
      const rt = (w >>> 12) & 0xf;
      if (addrReg.has(rt)) {
        storedPtrs.push({ siteVa: va, baseReg: rn, offset: imm, valVa: addrReg.get(rt) });
      }
    }
  }

  return { gotLoads, picAddrs, storedPtrs, directCalls, tailBranches };
}

/**
 * Symbolically extract `MtPropertyList`-style field registrations inside `[fnStartVa, fnEndVa)`.
 * Tracks `this + baseOffset` in registers (`r0` at entry), stack callback slots `[sp + off]`,
 * and every call to `allocTargetVa`, capturing:
 *   - `fieldName` (ASCII at `[r0 + 0]`)
 *   - `propType` (integer stored to `[r0 + 4]` via `stmib r0, {rType, rOwner}` or `str rType, [r0, #4]`)
 *   - `byteOffset` (`this`-relative byte offset stored to `[r0 + 12]`)
 *   - `elementCount` (if explicitly stored to `[r0 + 16]`, else `1`)
 *   - `getterVa` / `setterVa` (code pointers stored into `[sp + 4..28]` or `[r0 + 24..44]`)
 *   - `subCalls` (chained helper calls passing `this + subOff` in `r0` and `propList` in `r1`)
 */
export function extractPropertyRegistrations(buf, fnStartVa, fnEndVa, allocTargetVa, {
  headerPad = 0,
  baseThisOffset = 0,
  textStartVa = 0,
  textEndVa = buf.length - headerPad,
  imgEndVa = buf.length - headerPad,
  gotMinVa = textEndVa,
} = {}) {
  const b = asBuffer(buf);
  const inImage = (va) => va >= 0 && va + 4 <= imgEndVa;
  const inCode = (va) => va >= textStartVa && va < textEndVa && (va & 3) === 0;
  const rd32 = (va) => b.readUInt32LE(va + headerPad) >>> 0;

  // Symbolic value tags:
  //   { kind: 'this', off: number }
  //   { kind: 'list' }
  //   { kind: 'rec', siteVa: number }
  //   { kind: 'const', val: number }
  const regs = new Map();
  regs.set(0, { kind: 'this', off: baseThisOffset });
  regs.set(1, { kind: 'list' });

  const stack = new Map(); // spOffset -> const val
  const fields = [];
  const subCalls = [];
  let currentRec = null;

  for (let va = fnStartVa; va + 4 <= fnEndVa && va + 4 <= textEndVa; va += 4) {
    const w = rd32(va);
    const cond = w >>> 28;
    if (cond === 0xf) continue;

    // Branch / Call
    if (((w >>> 25) & 7) === 5) {
      let off = (w & 0xffffff) << 2;
      if (off & 0x02000000) off -= 0x04000000;
      const tgt = (va + 8 + off) >>> 0;
      const isBl = ((w >>> 24) & 1) === 1;
      if (isBl && tgt === allocTargetVa) {
        currentRec = {
          callSiteVa: va,
          fieldName: null,
          nameVa: null,
          propType: null,
          byteOffset: null,
          elementCount: 1,
          getterVa: null,
          setterVa: null,
        };
        // Check stack slots [sp + 4 .. sp + 28] for pre-populated code pointers (getter/setter callbacks)
        const cb4 = stack.get(4);
        const cb8 = stack.get(8);
        if (cb4 && inCode(cb4)) currentRec.getterVa = cb4;
        if (cb8 && inCode(cb8)) currentRec.setterVa = cb8;
        fields.push(currentRec);
        regs.set(0, { kind: 'rec', rec: currentRec });
        for (const r of [1, 2, 3, 12]) regs.delete(r);
      } else if (isBl) {
        const r0v = regs.get(0);
        const r1v = regs.get(1);
        if (r0v?.kind === 'this' && r1v?.kind === 'list' && inCode(tgt)) {
          subCalls.push({ siteVa: va, targetVa: tgt, subOffset: r0v.off });
        }
        currentRec = null;
        for (const r of [0, 1, 2, 3, 12]) regs.delete(r);
      } else if (cond === 0xe && (tgt < fnStartVa || tgt >= fnEndVa)) {
        // Unconditional tail-call
        const r0v = regs.get(0);
        const r1v = regs.get(1);
        if (r0v?.kind === 'this' && r1v?.kind === 'list' && inCode(tgt)) {
          subCalls.push({ siteVa: va, targetVa: tgt, subOffset: r0v.off });
        }
      }
      continue;
    }

    // movw / movt
    if ((w & 0x0ff00000) === 0x03000000) {
      const rd = (w >>> 12) & 0xf;
      regs.set(rd, { kind: 'const', val: (((w >>> 4) & 0xf000) | (w & 0xfff)) >>> 0 });
      continue;
    }
    if ((w & 0x0ff00000) === 0x03400000) {
      const rd = (w >>> 12) & 0xf;
      const hi = ((w >>> 4) & 0xf000) | (w & 0xfff);
      const prev = regs.get(rd);
      const lo = prev?.kind === 'const' ? (prev.val & 0xffff) : 0;
      regs.set(rd, { kind: 'const', val: (((hi << 16) >>> 0) | lo) >>> 0 });
      continue;
    }

    // mov rD, rM
    if ((w & 0x0fe00ff0) === 0x01a00000) {
      const rd = (w >>> 12) & 0xf;
      const rm = w & 0xf;
      if (regs.has(rm)) regs.set(rd, regs.get(rm));
      else regs.delete(rd);
      continue;
    }

    // mov / mvn rD, #immRot
    if (((w >>> 25) & 7) === 1 && (((w >>> 21) & 0xf) === 13 || ((w >>> 21) & 0xf) === 15)) {
      const isMvn = ((w >>> 21) & 0xf) === 15;
      const rd = (w >>> 12) & 0xf;
      const imm = decodeArmImm12(w);
      regs.set(rd, { kind: 'const', val: isMvn ? ((~imm) >>> 0) : imm });
      continue;
    }

    // ldr rT, [rN, #±imm12]
    if (((w >>> 26) & 3) === 1 && ((w >>> 25) & 1) === 0 && ((w >>> 22) & 1) === 0 && ((w >>> 20) & 1) === 1) {
      const imm = w & 0xfff;
      const up = (w >>> 23) & 1;
      const P = (w >>> 24) & 1;
      const rn = (w >>> 16) & 0xf;
      const rt = (w >>> 12) & 0xf;
      if (rn === 15 && P === 1) {
        const lit = (va + 8 + (up ? imm : -imm)) >>> 0;
        if (inImage(lit)) regs.set(rt, { kind: 'const', val: rd32(lit) });
        else regs.delete(rt);
        continue;
      }
      const base = regs.get(rn);
      if (base?.kind === 'const' && P === 1) {
        const slot = (base.val + (up ? imm : -imm)) >>> 0;
        if (slot >= gotMinVa && inImage(slot)) {
          regs.set(rt, { kind: 'const', val: rd32(slot) });
          continue;
        }
      }
      regs.delete(rt);
      continue;
    }

    // ldr rD, [rN, ±rM]
    if (((w >>> 26) & 3) === 1 && ((w >>> 25) & 1) === 1 && ((w >>> 4) & 0xff) === 0 && ((w >>> 22) & 1) === 0 && ((w >>> 20) & 1) === 1) {
      const up = (w >>> 23) & 1;
      const rn = (w >>> 16) & 0xf;
      const rd = (w >>> 12) & 0xf;
      const rm = w & 0xf;
      const baseVal = rn === 15 ? ((va + 8) >>> 0) : (regs.get(rn)?.kind === 'const' ? regs.get(rn).val : null);
      const offVal = regs.get(rm)?.kind === 'const' ? regs.get(rm).val : null;
      if (baseVal !== null && offVal !== null) {
        const slot = (up ? baseVal + offVal : baseVal - offVal) >>> 0;
        if (slot >= gotMinVa && inImage(slot)) {
          regs.set(rd, { kind: 'const', val: rd32(slot) });
          continue;
        }
      }
      regs.delete(rd);
      continue;
    }

    // add / sub rD, rN, #immRot
    if (((w >>> 25) & 7) === 1 && (((w >>> 21) & 0xf) === 4 || ((w >>> 21) & 0xf) === 2)) {
      const isAdd = ((w >>> 21) & 0xf) === 4;
      const rd = (w >>> 12) & 0xf;
      const rn = (w >>> 16) & 0xf;
      const imm = decodeArmImm12(w);
      const delta = isAdd ? imm : -imm;
      if (rn === 15) {
        regs.set(rd, { kind: 'const', val: (va + 8 + delta) >>> 0 });
      } else {
        const rv = regs.get(rn);
        if (rv?.kind === 'this') regs.set(rd, { kind: 'this', off: rv.off + delta });
        else if (rv?.kind === 'const') regs.set(rd, { kind: 'const', val: (rv.val + delta) >>> 0 });
        else regs.delete(rd);
      }
      continue;
    }

    // add rD, rN, rM (unshifted)
    if ((w & 0x0fe00ff0) === 0x00800000) {
      const rd = (w >>> 12) & 0xf;
      const rn = (w >>> 16) & 0xf;
      const rm = w & 0xf;
      if (rn === 15 || rm === 15) {
        const rx = rn === 15 ? rm : rn;
        const xv = regs.get(rx);
        if (xv?.kind === 'const') regs.set(rd, { kind: 'const', val: (va + 8 + xv.val) >>> 0 });
        else regs.delete(rd);
      } else {
        const nv = regs.get(rn);
        const mv = regs.get(rm);
        if (nv?.kind === 'this' && mv?.kind === 'const') {
          regs.set(rd, { kind: 'this', off: nv.off + (mv.val | 0) });
        } else if (mv?.kind === 'this' && nv?.kind === 'const') {
          regs.set(rd, { kind: 'this', off: mv.off + (nv.val | 0) });
        } else if (nv?.kind === 'const' && mv?.kind === 'const') {
          regs.set(rd, { kind: 'const', val: (nv.val + mv.val) >>> 0 });
        } else {
          regs.delete(rd);
        }
      }
      continue;
    }

    // stmib rN, {reglist} (`0xe98N....` — P=1, U=1, S=0, W=0, L=0): writes first reg in reglist to [rN + 4]!
    if ((w & 0x0ff00000) === 0x09800000) {
      const rn = (w >>> 16) & 0xf;
      const base = regs.get(rn);
      if (base?.kind === 'rec' && w & 0xffff) {
        for (let r = 0; r < 16; r++) {
          if ((w >>> r) & 1) {
            const tv = regs.get(r);
            if (tv?.kind === 'const') base.rec.propType = tv.val;
            break;
          }
        }
      }
      continue;
    }

    // str rT, [rN, #imm12] (P=1, U=1, B=0, W=0, L=0)
    if ((w & 0x0ff00000) === 0x05800000) {
      const imm = w & 0xfff;
      const rn = (w >>> 16) & 0xf;
      const rt = (w >>> 12) & 0xf;
      const tv = regs.get(rt);
      if (rn === 13) {
        if (tv?.kind === 'const') stack.set(imm, tv.val);
        else stack.delete(imm);
        continue;
      }
      const base = regs.get(rn);
      if (base?.kind === 'rec') {
        const rec = base.rec;
        if (imm === 0 && tv?.kind === 'const') {
          rec.nameVa = tv.val;
          rec.fieldName = readBoundedAscii(b, tv.val, {
            headerPad,
            minVa: textEndVa,
            maxVa: imgEndVa,
            minLen: 2,
            maxLen: 128,
            requireLeadingNul: true,
          });
        } else if (imm === 4 && tv?.kind === 'const') {
          rec.propType = tv.val;
        } else if (imm === 12) {
          if (tv?.kind === 'this') rec.byteOffset = tv.off;
          else if (tv?.kind === 'const' && tv.val === 0) rec.byteOffset = null; // custom getter/setter property without raw field offset
        } else if (imm === 16 && tv?.kind === 'const' && tv.val >= 1 && tv.val <= 65536) {
          rec.elementCount = tv.val;
        } else if (imm === 24 && tv?.kind === 'const' && inCode(tv.val)) {
          rec.getterVa = tv.val;
        } else if (imm === 28 && tv?.kind === 'const' && inCode(tv.val)) {
          rec.setterVa = tv.val;
        }
      }
    }
  }

  return {
    fields: fields.filter((f) => f.fieldName !== null),
    rawAllocCalls: fields.length,
    subCalls,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify({
    module: 'arm32-static-index',
    cp95Sample_100_of_100: Number(clopperPearson95Lower(100, 100).toFixed(2)),
    cp95Sample_5144_of_7106: Number(clopperPearson95Lower(5144, 7106).toFixed(2)),
  }));
}
