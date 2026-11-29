#!/usr/bin/env node
// Clean-room RE Engine `.chain.48` parser, validator, synthetic builder, and 4-byte IEEE-754 gravity patcher.
//
// Format facts verified on RE Engine `.chain.48` containers:
//   - Header: u32 version @0x00 (48), ASCII magic "chan" @0x04..0x07
//   - Table pointers: u64 grpOff @0x28, u64 setOff @0x38
//   - Counts: u8 groupCount @0x48, u8 settingCount @0x49, u8 modelColCount @0x4A, u8 windCount @0x4B
//   - Setting record stride = 168 B (0xA8):
//       +0x18 (u32) explicit `settingID` (may be non-contiguous / skipped, e.g. [0,1,2,4,5,6] — MUST look up by ID, never array index!)
//       +0x20 (f32) gravity.x, +0x24 (f32) gravity.y, +0x28 (f32) gravity.z
//   - Group record stride = 112 B (0x70):
//       +0x10 (u32) settingID
//       +0x14 (u8)  nodeCount
//       +0x18 (u32) terminalBoneHash (UTF-16LE Murmur3-32, seed 0xFFFFFFFF)
//
// Zero retail assets, zero external dependencies, zero hardcoded paths.
//
// Usage:
//   node re-rise/audit/chain48.mjs inspect <file.chain.48> [--bones a,b,c] [--json]
//   node re-rise/audit/chain48.mjs patch   <in.chain.48> <out.chain.48> [--setting-id <id> | --tail-only] [--gy 0] [--bones a,b,c]
//   node re-rise/audit/chain48.mjs --selftest

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { murmur3 } from "../clip-edit.mjs";

export const CHAIN48_HEADER_MIN = 112;
export const CHAIN48_GROUP_STRIDE = 112;   // 0x70
export const CHAIN48_SETTING_STRIDE = 168; // 0xA8

export function boneNameHashUtf16(name) {
  return murmur3(Buffer.from(String(name), "utf16le"));
}

/**
 * Parse a RE Engine `.chain.48` file or Buffer and audit tail-chain gravity risk.
 * Uses strict 112 B Group stride and explicit `settingID @ +0x18` table lookup.
 */
export function parseChain48(chainInput, meshBoneNames = [], meshParentFn = null) {
  const isBuf = Buffer.isBuffer(chainInput);
  if (!chainInput || (!isBuf && !fs.existsSync(chainInput))) {
    return { present: false, path: null, modelColCount: null, settings: [], groups: [], tailGravityRisks: [] };
  }
  const b = isBuf ? chainInput : fs.readFileSync(chainInput);
  const pathLabel = isBuf ? "<buffer>" : chainInput;
  if (b.length < CHAIN48_HEADER_MIN || b.toString("ascii", 4, 8) !== "chan") {
    return { present: true, path: pathLabel, error: "not a valid chan file", settings: [], groups: [], tailGravityRisks: [] };
  }

  const version = b.readUInt32LE(0);
  const u64 = (o) => Number(b.readBigUInt64LE(o));
  const grpOff = u64(40);
  const setOff = u64(56);
  const groupCount = b[72];
  const settingCount = b[73];
  const modelColCount = b[74];
  const windCount = b[75];

  const settings = [];
  const settingById = new Map();
  for (let s = 0; s < settingCount; s++) {
    const o = setOff + s * CHAIN48_SETTING_STRIDE;
    if (o + CHAIN48_SETTING_STRIDE > b.length) break;
    const id = b.readUInt32LE(o + 24); // +0x18 explicit settingID
    const rec = {
      index: s,
      id,
      offset: o,
      gravityOffset: o + 32,
      gravityYOffset: o + 36,
      gx: +b.readFloatLE(o + 32).toFixed(3),
      gy: +b.readFloatLE(o + 36).toFixed(3),
      gz: +b.readFloatLE(o + 40).toFixed(3),
    };
    settings.push(rec);
    settingById.set(id, rec);
  }

  // Build UTF-16LE Murmur3 hash -> boneName map (including *_end variants)
  const hashToBone = new Map();
  const boneIndexByName = new Map();
  meshBoneNames.forEach((n, idx) => {
    boneIndexByName.set(n, idx);
    hashToBone.set(boneNameHashUtf16(n), n);
    hashToBone.set(boneNameHashUtf16(`${n}_end`), `${n}_end`);
  });

  const isTailLineage = (name) => {
    if (/tail/i.test(name)) return true;
    if (!meshParentFn) return false;
    const baseName = name.replace(/_end$/i, "");
    let bi = boneIndexByName.get(baseName);
    let guard = 0;
    while (bi !== undefined && bi >= 0 && guard++ < 40) {
      if (/tail/i.test(meshBoneNames[bi])) return true;
      bi = meshParentFn(bi);
    }
    return false;
  };

  const groups = [];
  const tailGravityRisks = [];
  for (let g = 0; g < groupCount; g++) {
    const o = grpOff + g * CHAIN48_GROUP_STRIDE;
    if (o + CHAIN48_GROUP_STRIDE > b.length) break;
    const settingId = b.readUInt32LE(o + 16);
    const nodeCount = b[o + 20];
    const termHash = b.readUInt32LE(o + 24);
    const termBone = hashToBone.get(termHash) || `#${termHash.toString(16)}`;
    const set = settingById.get(settingId) ?? {
      index: -1,
      id: settingId,
      offset: -1,
      gravityOffset: -1,
      gravityYOffset: -1,
      gx: 0,
      gy: 0,
      gz: 0,
    };
    const isTail = isTailLineage(termBone);
    const entry = {
      groupIndex: g,
      offset: o,
      termHash,
      termBone,
      settingId,
      settingIndex: set.index,
      settingOffset: set.offset,
      gravityYOffset: set.gravityYOffset,
      nodeCount,
      gravity: [set.gx, set.gy, set.gz],
      isTail,
    };
    groups.push(entry);
    if (isTail && set.gy < -0.1 && modelColCount === 0) {
      tailGravityRisks.push({
        groupIndex: g,
        termBone,
        settingId,
        settingIndex: set.index,
        gravityYOffset: set.gravityYOffset,
        nodeCount,
        gravityY: set.gy,
        modelColCount,
        severity: Math.abs(set.gy) >= 1.5 ? "Major" : "Minor",
        detail: `Tail chain '${termBone}' (Grp[${g}], Setting[idx=${set.index}, id=${settingId}], nodes=${nodeCount}) has gravityY=${set.gy} with modelColCount=0`,
      });
    }
  }

  const heavyUnresolvedGravity = groups.filter(
    (g) => !g.isTail && g.termBone.startsWith("#") && g.gravity[1] < -0.5 && modelColCount === 0,
  );

  return {
    present: true,
    path: pathLabel,
    version,
    grpOff,
    setOff,
    groupCount,
    settingCount,
    modelColCount,
    windCount,
    settings,
    groups,
    tailGravityRisks,
    heavyUnresolvedGravityCount: heavyUnresolvedGravity.length,
  };
}

/**
 * Surgically patch 4-byte IEEE-754 gravity floats inside a `.chain.48` buffer without changing file length.
 * Looks up target settings strictly by explicit `settingID @ +0x18` (never array index).
 *
 * Options:
 *   - settingIds: number[]           Explicit settingID(s) to patch
 *   - groupIndices: number[]         Resolve groupIndex -> settingId -> setting record
 *   - tailOnly: boolean              Patch every setting referenced by flagged tailGravityRisks
 *   - meshBoneNames / meshParentFn   Optional skeleton metadata for tail lineage resolution
 *   - gx / gy / gz: number|undefined Target gravity components (default gy = 0.0 when none specified)
 *
 * Returns { buffer, patches, changedBytes, before, after }.
 */
export function patchChain48Gravity(inputBuf, opts = {}) {
  if (!Buffer.isBuffer(inputBuf)) throw new Error("patchChain48Gravity: inputBuf must be a Buffer");
  const meshBoneNames = opts.meshBoneNames || [];
  const meshParentFn = opts.meshParentFn || null;
  const before = parseChain48(inputBuf, meshBoneNames, meshParentFn);
  if (!before.present || before.error) {
    throw new Error(`patchChain48Gravity: invalid chain48 buffer (${before.error || "missing"})`);
  }

  const targetIds = new Set();
  if (Array.isArray(opts.settingIds)) {
    for (const rawId of opts.settingIds) {
      const id = Number(rawId);
      if (!Number.isInteger(id) || id < 0) {
        throw new Error(`patchChain48Gravity: invalid settingId '${rawId}' (must be a non-negative integer)`);
      }
      targetIds.add(id);
    }
  }
  if (typeof opts.settingId === "number") {
    if (!Number.isInteger(opts.settingId) || opts.settingId < 0) {
      throw new Error(`patchChain48Gravity: invalid settingId '${opts.settingId}' (must be a non-negative integer)`);
    }
    targetIds.add(opts.settingId);
  }
  if (Array.isArray(opts.groupIndices)) {
    for (const gi of opts.groupIndices) {
      const grp = before.groups[gi];
      if (!grp) throw new Error(`patchChain48Gravity: group index ${gi} out of range (0..${before.groups.length - 1})`);
      targetIds.add(grp.settingId);
    }
  }
  if (opts.tailOnly) {
    for (const risk of before.tailGravityRisks) targetIds.add(risk.settingId);
  }

  const parseGravityOpt = (axis, val) => {
    if (val === undefined) return undefined;
    const n = Number(val);
    if (!Number.isFinite(n)) {
      throw new Error(`patchChain48Gravity: invalid non-finite ${axis} value '${val}'`);
    }
    return n;
  };
  const patchGx = parseGravityOpt("gx", opts.gx);
  const patchGy = opts.gy !== undefined ? parseGravityOpt("gy", opts.gy) : (patchGx === undefined && opts.gz === undefined ? 0.0 : undefined);
  const patchGz = parseGravityOpt("gz", opts.gz);

  if (targetIds.size === 0) {
    return { buffer: Buffer.from(inputBuf), patches: [], changedBytes: 0, before, after: before };
  }

  const out = Buffer.from(inputBuf);

  const setById = new Map(before.settings.map((s) => [s.id, s]));
  const patches = [];

  for (const id of [...targetIds].sort((a, b) => a - b)) {
    const rec = setById.get(id);
    if (!rec) throw new Error(`patchChain48Gravity: settingID ${id} not found in settings table [${before.settings.map((s) => s.id).join(",")}]`);
    const edits = [];
    if (patchGx !== undefined) {
      const prev = out.readFloatLE(rec.offset + 32);
      out.writeFloatLE(patchGx, rec.offset + 32);
      edits.push({ axis: "gx", offset: rec.offset + 32, before: prev, after: patchGx });
    }
    if (patchGy !== undefined) {
      const prev = out.readFloatLE(rec.offset + 36);
      out.writeFloatLE(patchGy, rec.offset + 36);
      edits.push({ axis: "gy", offset: rec.offset + 36, before: prev, after: patchGy });
    }
    if (patchGz !== undefined) {
      const prev = out.readFloatLE(rec.offset + 40);
      out.writeFloatLE(patchGz, rec.offset + 40);
      edits.push({ axis: "gz", offset: rec.offset + 40, before: prev, after: patchGz });
    }
    patches.push({ settingId: id, settingIndex: rec.index, settingOffset: rec.offset, edits });
  }

  let changedBytes = 0;
  for (let i = 0; i < inputBuf.length; i++) {
    if (inputBuf[i] !== out[i]) changedBytes++;
  }
  const after = parseChain48(out, meshBoneNames, meshParentFn);
  return { buffer: out, patches, changedBytes, before, after };
}

/**
 * Construct a minimal valid synthetic `.chain.48` binary for clean-room unit testing.
 */
export function buildSyntheticChain48({
  version = 48,
  modelColCount = 0,
  windCount = 0,
  settings = [],
  groups = [],
} = {}) {
  const setOff = 128; // 16-byte aligned after header
  const grpOff = setOff + settings.length * CHAIN48_SETTING_STRIDE;
  const totalSize = grpOff + groups.length * CHAIN48_GROUP_STRIDE;
  const buf = Buffer.alloc(Math.max(CHAIN48_HEADER_MIN, totalSize));

  buf.writeUInt32LE(version, 0);
  buf.write("chan", 4, "ascii");
  buf.writeBigUInt64LE(BigInt(grpOff), 40);
  buf.writeBigUInt64LE(BigInt(setOff), 56);
  buf[72] = groups.length;
  buf[73] = settings.length;
  buf[74] = modelColCount;
  buf[75] = windCount;

  settings.forEach((s, idx) => {
    const o = setOff + idx * CHAIN48_SETTING_STRIDE;
    buf.writeUInt32LE(s.id >>> 0, o + 24);
    buf.writeFloatLE(s.gx ?? 0, o + 32);
    buf.writeFloatLE(s.gy ?? 0, o + 36);
    buf.writeFloatLE(s.gz ?? 0, o + 40);
  });

  groups.forEach((g, idx) => {
    const o = grpOff + idx * CHAIN48_GROUP_STRIDE;
    buf.writeUInt32LE(g.settingId >>> 0, o + 16);
    buf[o + 20] = g.nodeCount ?? 3;
    const h = typeof g.termHash === "number" ? (g.termHash >>> 0) : boneNameHashUtf16(g.termBone || `Bone_${idx}`);
    buf.writeUInt32LE(h, o + 24);
  });

  return buf;
}

export function runSelftest() {
  // Synthetic test case for the skipped-settingID ([0,1,2,4,5,6]) + 112 B Group stride trap.
  const bones = ["Root", "Cog", "Tail_00", "Tail_fur_vib_03", "L_Arm_fur_vib_01", "R_Arm_fur_vib_01", "Head_Mane_02"];
  const parentOf = (idx) => (idx === 3 ? 2 : idx > 0 ? 0 : -1);

  const synth = buildSyntheticChain48({
    modelColCount: 0,
    settings: [
      { id: 0, gy: -1.2 },
      { id: 1, gy: -0.5 },
      { id: 2, gy: -2.0 },
      { id: 4, gy: -3.5 }, // skips id=3!
      { id: 5, gy: -9.8 }, // index 4 -> Tail_fur_vib_03
      { id: 6, gy: -9.8 }, // index 5 -> L_Arm/R_Arm (must NOT be clobbered when fixing id=5)
    ],
    groups: [
      { settingId: 0, nodeCount: 2, termBone: "Head_Mane_02" },
      { settingId: 5, nodeCount: 4, termBone: "Tail_fur_vib_03" },
      { settingId: 6, nodeCount: 3, termBone: "L_Arm_fur_vib_01" },
      { settingId: 6, nodeCount: 3, termBone: "R_Arm_fur_vib_01" },
    ],
  });

  const parsed = parseChain48(synth, bones, parentOf);
  if (parsed.groups.length !== 4) throw new Error(`expected 4 groups, got ${parsed.groups.length}`);
  if (parsed.settings.map((s) => s.id).join(",") !== "0,1,2,4,5,6") {
    throw new Error(`unexpected setting IDs: ${parsed.settings.map((s) => s.id).join(",")}`);
  }
  const tailRisk = parsed.tailGravityRisks.find((r) => r.termBone === "Tail_fur_vib_03");
  if (!tailRisk || tailRisk.settingId !== 5 || tailRisk.settingIndex !== 4 || Math.abs(tailRisk.gravityY - -9.8) > 0.01) {
    throw new Error(`failed to map Tail_fur_vib_03 -> Setting[idx=4, id=5, gy=-9.8]: ${JSON.stringify(tailRisk)}`);
  }

  // Wrong-offset trap: patching array index 5 (id=6, limbs) leaves Tail_fur_vib_03 STILL flagged!
  const wrong = patchChain48Gravity(synth, { settingIds: [6], gy: 0.0, meshBoneNames: bones, meshParentFn: parentOf });
  if (wrong.after.tailGravityRisks.length !== 1 || wrong.after.groups[2].gravity[1] !== 0) {
    throw new Error("wrong-offset trap failed: patching id=6 should keep Tail_fur_vib_03 flagged");
  }

  // Right-offset surgical 4B IEEE-754 patch via tailOnly -> patches ONLY id=5 (index 4), leaves limbs at -9.8!
  const fixed = patchChain48Gravity(synth, { tailOnly: true, gy: 0.0, meshBoneNames: bones, meshParentFn: parentOf });
  if (fixed.after.tailGravityRisks.length !== 0) {
    throw new Error("right-offset patch did not clear tailGravityRisks");
  }
  if (fixed.changedBytes !== 4) {
    throw new Error(`expected exact 4-byte IEEE-754 diff, got ${fixed.changedBytes}`);
  }
  if (Math.abs(fixed.after.groups[2].gravity[1] - -9.8) > 0.01) {
    throw new Error(`limb gravity was clobbered: ${fixed.after.groups[2].gravity[1]}`);
  }

  // Non-finite gravity guard: must reject NaN/Infinity/non-numeric strings before writing bytes
  let rejectedBadGy = false;
  try {
    patchChain48Gravity(synth, { tailOnly: true, gy: "abc", meshBoneNames: bones, meshParentFn: parentOf });
  } catch {
    rejectedBadGy = true;
  }
  if (!rejectedBadGy) {
    throw new Error("non-finite gy guard failed: expected throw on gy='abc'");
  }

  console.log("SELFTEST PASS: chain48.mjs (112B stride + skipped settingID [0,1,2,4,5,6] + wrong/right 4B patch + finite-gy guard)");
  return true;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : null;
  };
  if (args.includes("--selftest")) {
    runSelftest();
  } else if (args[0] === "inspect" && args[1]) {
    const bones = getArg("--bones") ? getArg("--bones").split(",").filter(Boolean) : [];
    const res = parseChain48(args[1], bones);
    if (args.includes("--json")) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`chain48 ${res.path} v${res.version} | groups=${res.groups.length}/${res.groupCount} settings=${res.settings.length}/${res.settingCount} modelCol=${res.modelColCount} tailRisks=${res.tailGravityRisks.length}`);
      for (const s of res.settings) console.log(`  Set[${s.index}] id=${s.id} @0x${s.offset.toString(16)} g=[${s.gx}, ${s.gy}, ${s.gz}] (gy@0x${s.gravityYOffset.toString(16)})`);
      for (const g of res.groups) console.log(`  Grp[${g.groupIndex}] bone=${g.termBone} setId=${g.settingId}(idx=${g.settingIndex}) nodes=${g.nodeCount} g=[${g.gravity.join(",")}]${g.isTail ? " [TAIL]" : ""}`);
    }
  } else if (args[0] === "patch" && args[1] && args[2]) {
    const bones = getArg("--bones") ? getArg("--bones").split(",").filter(Boolean) : [];
    const settingIds = getArg("--setting-id") ? getArg("--setting-id").split(",").map(Number) : [];
    const tailOnly = args.includes("--tail-only");
    const hasGyFlag = args.includes("--gy");
    const rawGy = getArg("--gy");
    if (hasGyFlag && rawGy === null) {
      console.error("ERROR: --gy requires a finite numeric argument");
      process.exit(2);
    }
    const gy = rawGy !== null ? Number(rawGy) : 0.0;
    if (!Number.isFinite(gy)) {
      console.error(`ERROR: invalid --gy value '${rawGy}' (must be a finite number)`);
      process.exit(2);
    }
    const res = patchChain48Gravity(fs.readFileSync(args[1]), { settingIds, tailOnly, gy, meshBoneNames: bones });
    fs.mkdirSync(path.dirname(path.resolve(args[2])), { recursive: true });
    fs.writeFileSync(args[2], res.buffer);
    console.log(`PATCH OK: ${args[2]} (changedBytes=${res.changedBytes}, tailRisks ${res.before.tailGravityRisks.length} -> ${res.after.tailGravityRisks.length})`);
  } else {
    console.error("Usage:\n  node chain48.mjs --selftest\n  node chain48.mjs inspect <file.chain.48> [--bones a,b] [--json]\n  node chain48.mjs patch <in.chain.48> <out.chain.48> (--setting-id <id> | --tail-only) [--gy 0] [--bones a,b]");
    process.exit(2);
  }
}
