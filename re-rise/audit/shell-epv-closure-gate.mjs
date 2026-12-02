#!/usr/bin/env node
// shell-epv-closure-gate.mjs — Cross-file CLIP -> ShellManager -> PFB -> UserData -> EPVC -> EPVS -> EFX
// closure gate + fail-closed CLIP+0x24 / VFXRangeTrack [0..-1] / mot+0x30/0x74 / .rcol.20 base-damage audit.
//
// Zero hardcoded paths, zero retail assets, zero external npm dependencies.
//
// Cross-file chain verified (eliminating single-file / unchanged-baseline blindspots):
//   1. Scan `.motlist.528` (overlay + host prefab referenced banks) for `CreateEmShell*Track` & `VFXRangeTrack`
//      events, and enforce fail-closed CLIP consumer contracts:
//        (a) `block+0x24` category (0=Gameplay, 1=Sound, 2=VFX) on ALL overlay slots (`<30000` & `>=30000`)
//        (b) `VFXRangeTrack` empty-subkey `[0..-1]` sentinels on `>=30000` custom slots
//        (c) `mot+0x30` / `mot+0x74` stale donor payload CLIPs on `>=30000` custom slots
//   2. Resolve `ShellManager` in `shellmanager.scn.20` (overlay / `--scene` / `--vanilla-dir`), accounting for
//      direct track managers, species-dispatch overrides, bank routing (`7000..7999 -> _NushiShellPacking`,
//      `2000 -> _RareShellPacking`, `1000 -> _SubSpeciesShellPacking`, `5000 -> _SpecialSpeciesShellPacking`),
//      and sibling-manager divergence risks.
//   3. Resolve target shell prefab(s) + companion impact shells.
//   4. Parse each shell `.pfb.17` -> recursively follow `.user.2` (fail-closed on corrupt RSZ) to extract active
//      `(containerID, elementID)` requests.
//   5. Verify `(containerID, elementID)` in Path(b) shell own EPV chain, Path(a) host prefab EPV chain,
//      `VFXRangeTrack` CID `{0, 50, 500}` on host EPV chain, and `.efx` presence.
//   6. Optional `.rcol.20` container round-trip + `_BaseDamage` / `_Power` / shape-radius validation (`auditRcolBaseDamage`).
//
// Usage:
//   node re-rise/audit/shell-epv-closure-gate.mjs --selftest
//   node re-rise/audit/shell-epv-closure-gate.mjs (--tree <dir> | --manifest <json>) --em <emNNN> [--v 04]
//        [--rsz-dump <rszmhrise.json>] [--vanilla-dir <dir>] [--scene <shellmanager.scn.20>]
//        [--overlay <manifest.json>] [--rcol <hit.rcol.20>] [--allow-unresolved-shells] [--json <out>]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseRsz, classLayout } from "../rsz.mjs";
import * as CE from "../clip-edit.mjs";
import { readRcol, writeRcol, RszWalker, readRecordFields, RCOL_MAGIC, RSZ_MAGIC } from "../vendor/rcol.mjs";
import { buildSyntheticMotlist528, buildSyntheticTrackIR } from "./clip-contract-normalize.mjs";

export const VFX_AUDIT_CIDS = new Set([0, 50, 500]);
export const FORBIDDEN_DONOR_PAYLOAD_TRACK_RE = /EnemyCatchReleaseTrack|EnemyDisableTwoLegFootIKTrack/i;

export const DEFAULT_SPECIES_DISPATCH = [
  {
    trackClass: "snow.enemy.Em001_00_CreateEmShell000Track",
    matchVariant: (v) => v !== "00" && v !== "02",
    targetManager: "snow.shell.Em001_07ShellManager",
    evidence: "species-dispatch override: variant != 00/02 routes to Em001_07ShellManager",
  },
  ...["000", "001", "004", "009", "011"].map((shellNum) => ({
    trackClass: `snow.enemy.Em002_07_CreateEmShell${shellNum}Track`,
    matchVariant: (v) => v !== "02",
    targetManager: "snow.shell.Em002_07ShellManager",
    nushiPackingOn7000: true,
    evidence: "species-dispatch override: variant != 02 routes to Em002_07ShellManager; ShellID 7000..7999 -> _NushiShellPacking[id-7000]",
  })),
];

// ---------------------------------------------------------------------------
// Self-contained clean-room `.pfb.17` container reader (fail-closed RSZ check)
// ---------------------------------------------------------------------------
function readUtf16z(buf, off) {
  let s = "";
  for (let o = off; o + 1 < buf.length; o += 2) {
    const c = buf.readUInt16LE(o);
    if (c === 0) break;
    s += String.fromCharCode(c);
  }
  return s;
}

export function readPfb(buf, dump) {
  if (buf.length < 56 || buf.toString("latin1", 0, 4) !== "PFB\0") {
    throw new Error("not a PFB file");
  }
  const infoCount = buf.readInt32LE(4);
  const resCount = buf.readInt32LE(8);
  const goRefCount = buf.readInt32LE(12);
  const udCount = buf.readInt32LE(16);
  const goRefTbl = Number(buf.readBigUInt64LE(24));
  const resTbl = Number(buf.readBigUInt64LE(32));
  const udTbl = Number(buf.readBigUInt64LE(40));
  const dataOff = Number(buf.readBigUInt64LE(48));

  const goInfosEnd = 56 + infoCount * 12;
  if (goRefTbl < goInfosEnd || resTbl < goRefTbl + goRefCount * 16 || udTbl < resTbl + resCount * 8) {
    throw new Error(`unexpected PFB table layout: goInfosEnd=${goInfosEnd} goRefTbl=${goRefTbl} resTbl=${resTbl} udTbl=${udTbl}`);
  }
  const outerRes = [];
  for (let i = 0; i < resCount; i++) {
    outerRes.push(readUtf16z(buf, Number(buf.readBigUInt64LE(resTbl + 8 * i))));
  }
  const outerUd = [];
  for (let i = 0; i < udCount; i++) {
    const o = udTbl + 16 * i;
    outerUd.push({
      typeHash: buf.readUInt32LE(o),
      crc: buf.readUInt32LE(o + 4),
      path: readUtf16z(buf, Number(buf.readBigUInt64LE(o + 8))),
    });
  }

  const r = parseRsz(buf, dump);
  if (!r.cursorOk || r.unsupported !== 0) {
    throw new Error(`PFB RSZ parse incomplete (cursorOk=${r.cursorOk}, unsupported=${r.unsupported})`);
  }
  const h = r.header;
  if (h.blockOffset !== dataOff) throw new Error(`RSZ block at ${h.blockOffset}, PFB head says ${dataOff}`);
  const nodes = r.instances.map((inst, i) => ({
    oldIndex: i,
    typeHash: inst.typeHash >>> 0,
    crc: parseInt(inst.crc, 16) >>> 0,
    className: inst.className,
    inline: !!inst.inlineData,
    offset: inst.offset,
    fields: inst.fields,
    cls: inst.inlineData ? classLayout(dump, inst.typeHash, parseInt(inst.crc, 16)) : null,
  }));
  return { outerRes, outerUd, nodes, header: h };
}

// ---------------------------------------------------------------------------
// Loose-directory baseline reader (no encryption keys or fixed install path)
// ---------------------------------------------------------------------------
export function buildLooseVanillaReader(rootDir = null) {
  const cache = new Map();
  const norm = (p) => String(p || "").replace(/\\/g, "/").replace(/^\/+/, "");
  return {
    read(rel) {
      if (!rootDir) return null;
      const key = norm(rel).toLowerCase();
      if (cache.has(key)) return cache.get(key);
      const abs = path.join(rootDir, norm(rel));
      if (fs.existsSync(abs)) {
        const val = { pak: "vanilla-dir", buf: fs.readFileSync(abs) };
        cache.set(key, val);
        return val;
      }
      cache.set(key, null);
      return null;
    },
    hasEfx(resPath) {
      if (!rootDir) return { ok: false, pak: null, fullPath: null, bytes: 0 };
      const n = norm(resPath);
      for (const ver of ["2818730", "2621998", "2818689", "2407010"]) {
        const full = n.startsWith("natives/stm/") ? `${n}.${ver}` : `natives/stm/${n}.${ver}`;
        const abs = path.join(rootDir, full);
        if (fs.existsSync(abs)) {
          return { ok: true, pak: "vanilla-dir", fullPath: full, bytes: fs.statSync(abs).size };
        }
      }
      return { ok: false, pak: null, fullPath: null, bytes: 0 };
    },
    close() {},
  };
}

function normRel(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
}
function resToNativesRel(resPath, extVer) {
  const n = normRel(resPath);
  const withNatives = n.startsWith("natives/stm/") ? n : `natives/stm/${n}`;
  if (extVer && !withNatives.endsWith(`.${extVer}`)) return `${withNatives}.${extVer}`;
  return withNatives;
}

function collectFilesRec(dir, rootDir, map, tag) {
  if (!dir || !fs.existsSync(dir)) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) collectFilesRec(abs, rootDir, map, tag);
    else {
      const rel = normRel(path.relative(rootDir, abs));
      map.set(rel, { abs, tag, rel });
    }
  }
}

function buildResolver({ treeDir, manifestPath, extraOverlayFiles, scenePath, pakReader, em = null, variant = null }) {
  const overlay = new Map();
  const overlayMotlists = [];

  if (treeDir && fs.existsSync(treeDir)) {
    collectFilesRec(treeDir, treeDir, overlay, "tree");
  }
  if (manifestPath && fs.existsSync(manifestPath)) {
    const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const baseDir = path.dirname(path.resolve(manifestPath));
    for (const f of m.files || []) {
      const rel = normRel(f.dst);
      const src = f.src ? (path.isAbsolute(f.src) ? f.src : path.resolve(baseDir, f.src)) : null;
      if (src && fs.existsSync(src)) overlay.set(rel, { abs: src, tag: "manifest", rel });
    }
  }
  if (extraOverlayFiles) {
    const extras = typeof extraOverlayFiles === "string"
      ? (JSON.parse(fs.readFileSync(extraOverlayFiles, "utf8")).files || [])
      : Array.isArray(extraOverlayFiles) ? extraOverlayFiles : [];
    for (const f of extras) {
      const rel = normRel(f.dst);
      if (Buffer.isBuffer(f.buf)) {
        overlay.set(rel, { buf: f.buf, label: f.label || rel, tag: "extra-overlay-mem", rel });
      } else if (f.src && fs.existsSync(f.src)) {
        overlay.set(rel, { abs: f.src, tag: "extra-overlay", rel });
      }
    }
  }
  if (scenePath && fs.existsSync(scenePath)) {
    const scnRel = "natives/stm/scene/shellmanager.scn.20";
    if (!overlay.has(scnRel)) {
      overlay.set(scnRel, { abs: scenePath, tag: "scene-fallback", rel: scnRel });
    }
  }

  const emPrefix = (em && variant) ? `natives/stm/enemy/${em}/${variant}/` : null;
  for (const [rel, rec] of overlay.entries()) {
    if (rel.endsWith(".motlist.528") && (!emPrefix || !treeDir || rel.startsWith(emPrefix))) {
      overlayMotlists.push({ rel, abs: rec.abs || null, tag: rec.tag });
    }
  }

  const readCache = new Map();
  const read = (rel) => {
    const k = normRel(rel);
    if (readCache.has(k)) return readCache.get(k);
    const ov = overlay.get(k);
    if (ov) {
      const val = ov.buf
        ? { buf: ov.buf, source: `${ov.tag}:${ov.label || k}`, rel: k }
        : { buf: fs.readFileSync(ov.abs), source: `${ov.tag}:${ov.abs}`, rel: k };
      readCache.set(k, val);
      return val;
    }
    const rt = pakReader ? pakReader.read(k) : null;
    if (rt) {
      const val = { buf: rt.buf, source: `baseline:${rt.pak}`, rel: k };
      readCache.set(k, val);
      return val;
    }
    readCache.set(k, null);
    return null;
  };

  const hasEfx = (resPath) => {
    const norm = normRel(resPath);
    for (const ver of ["2818730", "2621998", "2818689", "2407010"]) {
      const rel = norm.startsWith("natives/stm/") ? `${norm}.${ver}` : `natives/stm/${norm}.${ver}`;
      if (overlay.has(rel)) return { ok: true, source: overlay.get(rel).tag, fullPath: rel };
    }
    if (pakReader) {
      const r = pakReader.hasEfx(resPath);
      if (r.ok) return { ok: true, source: `baseline:${r.pak}`, fullPath: r.fullPath };
    }
    return { ok: false, source: null, fullPath: null };
  };

  return { overlay, overlayMotlists, read, hasEfx };
}

export function parseShellManagers(scnBuf, dump) {
  const rsz = parseRsz(scnBuf, dump);
  if (!rsz.cursorOk || rsz.unsupported !== 0) {
    throw new Error(`shellmanager.scn.20 RSZ parse incomplete (cursorOk=${rsz.cursorOk}, unsupported=${rsz.unsupported})`);
  }
  const managers = new Map();
  const readPacking = (instIdx) => {
    const ppi = rsz.instances[instIdx];
    if (!ppi || !ppi.fields) return [];
    const prefabs = ppi.fields._Prefabs || ppi.fields.Prefabs || [];
    return prefabs.map((pi) => {
      const p = rsz.instances[pi];
      return (p && typeof p.fields?.v1 === "string" && p.fields.v1) ? p.fields.v1 : null;
    });
  };
  for (const inst of rsz.instances) {
    if (!inst || !inst.className || !/ShellManager$/i.test(inst.className)) continue;
    const infos = new Map();
    for (const [fname, fval] of Object.entries(inst.fields || {})) {
      const m = fname.match(/^_?EmShell(\d+)Info$/i);
      if (!m || typeof fval !== "number" || fval <= 0) continue;
      const shellNum = m[1].padStart(3, "0");
      const sp = rsz.instances[fval];
      if (!sp || !sp.fields) continue;
      infos.set(shellNum, {
        field: fname,
        orig: readPacking(sp.fields._OriginalShellPacking),
        nushi: readPacking(sp.fields._NushiShellPacking),
        rare: readPacking(sp.fields._RareShellPacking),
        sub: readPacking(sp.fields._SubSpeciesShellPacking),
        special: readPacking(sp.fields._SpecialSpeciesShellPacking),
      });
    }
    managers.set(inst.className, { className: inst.className, infos });
  }
  return managers;
}

export function resolveShellIdToIndex(rawVal, textVal, typeId, prefabs) {
  if ([2, 3, 4, 5, 6, 7, 8, 9].includes(typeId)) {
    const signed = typeId === 6 ? (rawVal | 0) : rawVal;
    return { index: signed, label: String(signed), isNumeric: true };
  }
  if (typeof textVal === "string" && /^-?\d+$/.test(textVal.trim())) {
    const n = Number(textVal.trim());
    return { index: n, label: textVal.trim(), isNumeric: true };
  }
  const cleanName = String(textVal || "").replace(/^.*::/, "").toLowerCase();
  if (cleanName === "max" || cleanName === "none" || cleanName === "invalid") {
    return { index: -1, label: textVal, isNumeric: false, sentinel: cleanName };
  }
  const exactIdx = prefabs.findIndex((p) => p && path.basename(p, ".pfb").toLowerCase() === cleanName);
  if (exactIdx >= 0) return { index: exactIdx, label: textVal, isNumeric: false };
  const idx = prefabs.findIndex((p) => {
    if (!p) return false;
    const base = path.basename(p, ".pfb").toLowerCase();
    return base.endsWith(`_${cleanName}`) || base.includes(cleanName);
  });
  return { index: idx, label: textVal, isNumeric: false };
}

// Select packing array & local index:
//   bank = floor(ShellID / 1000), localIdx = ShellID % 1000
//   0 -> _OriginalShellPacking, 7 -> _NushiShellPacking, 2 -> _RareShellPacking,
//   1 -> _SubSpeciesShellPacking, 5 -> _SpecialSpeciesShellPacking.
export function resolvePackingAndIndex(info, inv, mgrName = "") {
  const orig = info.orig || [];
  const nushi = info.nushi || [];
  const rare = info.rare || [];
  const sub = info.sub || [];
  const special = info.special || [];

  const isNumType = [2, 3, 4, 5, 6, 7, 8, 9].includes(inv.shellIdType);
  const textTrim = typeof inv.shellIdText === "string" ? inv.shellIdText.trim() : "";
  const numericVal = isNumType
    ? (inv.shellIdType === 6 ? (inv.shellIdRaw | 0) : inv.shellIdRaw)
    : (/^-?\d+$/.test(textTrim) ? Number(textTrim) : null);

  if (numericVal !== null && numericVal >= 1000) {
    const bank = Math.floor(numericVal / 1000);
    const localIdx = numericVal % 1000;
    const byBank = {
      7: { packingName: "_NushiShellPacking", packing: nushi, isNushi: true },
      2: { packingName: "_RareShellPacking", packing: rare, isNushi: false },
      1: { packingName: "_SubSpeciesShellPacking", packing: sub, isNushi: false },
      5: { packingName: "_SpecialSpeciesShellPacking", packing: special, isNushi: false },
    };
    if (byBank[bank]) {
      return {
        ...byBank[bank],
        idxRes: { index: localIdx, label: String(numericVal), isNumeric: true },
      };
    }
  }

  if (numericVal === null) {
    const origRes = orig.length > 0
      ? resolveShellIdToIndex(inv.shellIdRaw, inv.shellIdText, inv.shellIdType, orig)
      : { index: -1, label: inv.shellIdText, isNumeric: false };
    if (origRes.sentinel) {
      return { packingName: "_OriginalShellPacking", packing: orig, isNushi: false, idxRes: origRes };
    }
    const nushiRes = nushi.length > 0
      ? resolveShellIdToIndex(inv.shellIdRaw, inv.shellIdText, inv.shellIdType, nushi)
      : { index: -1, label: inv.shellIdText, isNumeric: false };
    if (nushiRes.index >= 0 && (origRes.index < 0 || /_07ShellManager$/i.test(mgrName))) {
      return { packingName: "_NushiShellPacking", packing: nushi, isNushi: true, idxRes: nushiRes };
    }
    if (origRes.index >= 0) {
      return { packingName: "_OriginalShellPacking", packing: orig, isNushi: false, idxRes: origRes };
    }
  }

  const useOrig = orig.length > 0;
  const packingName = useOrig ? "_OriginalShellPacking" : "_NushiShellPacking";
  const packing = useOrig ? orig : nushi;
  const idxRes = resolveShellIdToIndex(inv.shellIdRaw, inv.shellIdText, inv.shellIdType, packing);
  return { packingName, packing, isNushi: !useOrig, idxRes };
}

export function findCompanionShells(manager, shellNum, shellPrefabPath, useNushi = false) {
  const out = [];
  if (!manager || !shellPrefabPath) return out;
  const base = path.basename(shellPrefabPath, ".pfb").toLowerCase();
  if ((shellNum === "000" || shellNum === "011") && manager.infos.has("001")) {
    const info001 = manager.infos.get("001");
    const list = useNushi ? (info001.nushi || []) : (info001.orig || []);
    const stems = [];
    if (base.startsWith("highpower")) stems.push("highpower");
    else if (base.startsWith("dreadpoison")) stems.push("dreadpoison");
    else if (base.startsWith("specialattackfireball")) stems.push("specialattackfireball");
    else if (base.startsWith("flyhighpowerbreath")) stems.push("flyhighpowerbreath");
    else if (base.startsWith("wraparoundradiationbreath")) stems.push("wraparoundradiationbreath");
    else if (base === "normalbreathfireball") stems.push("normalfireball", "normalfloorembers");
    else if (base.startsWith("nushifireball") || base.startsWith("nushi")) stems.push("nushi");
    else if (base === "fireball" || base.startsWith("fireball")) stems.push("fireball");
    else if (base.length >= 5) stems.push(base);
    for (let idx = 0; idx < list.length; idx++) {
      const p = list[idx];
      if (!p) continue;
      const pb = path.basename(p, ".pfb").toLowerCase();
      if (stems.some((st) => pb.startsWith(st))) {
        out.push({ shellNum: "001", index: idx, prefab: p, reason: `companion-of-${base}` });
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Fail-closed `.motlist.528` CLIP consumer-contract & event extractor
// ---------------------------------------------------------------------------
function isEmptyClipKey(clip, keyEntry, depth = 0) {
  if (depth > 8) return false;
  const k = keyEntry?.key || keyEntry;
  if (!k) return true;
  if (!k.isContainer) return (keyEntry.params ? keyEntry.params.length : k.count) === 0;
  const { target, count } = k;
  if (count === 0) return true;
  for (let ci = 0; ci < count; ci++) {
    const child = clip.keys[target + ci];
    if (!child) continue;
    if (!isEmptyClipKey(clip, child, depth + 1)) return false;
  }
  return true;
}

export function auditMotlistClipContracts(
  buf,
  motRel,
  clipNames = CE.loadNames(""),
  { isOverlayMot = true, em = "em000", motSource = "overlay" } = {},
) {
  const failures = [];
  const shellEvents = [];
  const vfxTrackEvents = [];
  let slotsScanned = 0;
  let clipCategoryMismatches = 0;
  let vfxSentinelCorrupted = 0;
  let stalePayloadClips = 0;
  let parseErrors = 0;

  let ml;
  try {
    ml = CE.readMotlist(buf);
  } catch (e) {
    parseErrors++;
    failures.push({
      code: "MOTLIST_PARSE_ERROR",
      detail: `Failed to parse motlist ${motRel} (${motSource}): ${e.message}`,
    });
    return {
      ok: false,
      slotsScanned,
      failures,
      shellEvents,
      vfxTrackEvents,
      clipCategoryMismatches,
      vfxSentinelCorrupted,
      stalePayloadClips,
      parseErrors,
    };
  }

  let payloadOffsets = null;
  let sortedUniquePayloads = null;
  if (isOverlayMot && ml.tableOffset + ml.count * 8 <= buf.length) {
    payloadOffsets = new Array(ml.count);
    const uniqSet = new Set();
    for (let i = 0; i < ml.count; i++) {
      const pOff = Number(buf.readBigUInt64LE(ml.tableOffset + i * 8));
      payloadOffsets[i] = pOff;
      if (pOff > 0) uniqSet.add(pOff);
    }
    sortedUniquePayloads = [...uniqSet].sort((a, b) => a - b);
  }

  for (const slot of ml.slots) {
    const isOverlayCustomSlot = isOverlayMot && slot.slotId >= 30000;

    // Consumer Contract (c): check mot+0x30 / mot+0x74 donor payload CLIP residuals on all overlay custom slots
    if (isOverlayCustomSlot && payloadOffsets) {
      const pAt = payloadOffsets[slot.index] || 0;
      if (pAt > 0 && pAt + 128 <= buf.length && buf.readUInt32LE(pAt + 4) === 0x20746f6d) {
        const payCnt = buf[pAt + 0x74];
        const payArr = Number(buf.readBigUInt64LE(pAt + 0x30));
        const motFrames = buf.readFloatLE(pAt + 96);
        if ((payCnt > 0 && payArr === 0) || (payCnt === 0 && payArr !== 0)) {
          stalePayloadClips++;
          failures.push({
            code: "STALE_PAYLOAD_CLIP",
            detail: `${path.basename(motRel)}#${slot.slotId}: inconsistent mot payload CLIP header (mot+0x74=${payCnt}, mot+0x30=0x${payArr.toString(16)})`,
          });
        } else if (payCnt > 0 && payArr > 0) {
          const pIdx = sortedUniquePayloads.indexOf(pAt);
          const pEnd = pIdx >= 0 && pIdx + 1 < sortedUniquePayloads.length ? sortedUniquePayloads[pIdx + 1] : ml.tailOffset;
          const motBuf = buf.subarray(pAt, Math.min(pEnd, buf.length));
          if (payArr + payCnt * 8 > motBuf.length) {
            stalePayloadClips++;
            failures.push({
              code: "STALE_PAYLOAD_CLIP",
              detail: `${path.basename(motRel)}#${slot.slotId}: mot+0x30=0x${payArr.toString(16)} (count=${payCnt}) exceeds mot payload size ${motBuf.length}`,
            });
          } else {
            const staleReasons = [];
            for (let pi = 0; pi < payCnt; pi++) {
              const pBlk = Number(motBuf.readBigUInt64LE(payArr + pi * 8));
              const pLim = pi + 1 < payCnt ? Number(motBuf.readBigUInt64LE(payArr + (pi + 1) * 8)) : motBuf.length;
              let payClip;
              try {
                if (pBlk < 0 || pBlk + 176 > pLim || pLim > motBuf.length) {
                  throw new Error(`payload CLIP block[${pi}] @0x${pBlk.toString(16)} out of bounds [0..${motBuf.length})`);
                }
                payClip = CE.decodeClip(motBuf, clipNames, pBlk + 64, pLim);
              } catch (e) {
                staleReasons.push(`pay[${pi}] decode error: ${e.message}`);
                continue;
              }
              const allTracks = payClip.tracks
                .filter((t) => t.index > 0 && t.cls)
                .map((t) => t.cls.split(".").pop());
              const badTracks = payClip.tracks
                .filter((t) => t.index > 0 && FORBIDDEN_DONOR_PAYLOAD_TRACK_RE.test(t.cls || ""))
                .map((t) => t.cls.split(".").pop());
              const payCat = pBlk + 0x28 <= motBuf.length ? motBuf.readUInt32LE(pBlk + 0x24) : -1;
              const reasonsHere = [];
              if (badTracks.length > 0) reasonsHere.push(`forbidden=[${[...new Set(badTracks)].join(",")}]`);
              if (Number.isFinite(payClip.frames) && Number.isFinite(motFrames) && motFrames > 0 && payClip.frames > motFrames + 0.5) {
                reasonsHere.push(`frames=${payClip.frames}>mot=${motFrames}`);
              }
              reasonsHere.push(`uncleaned donor payload (cat=${payCat}, frames=${payClip.frames}, tracks=[${[...new Set(allTracks)].join(",")}])`);
              staleReasons.push(`pay[${pi}]: ${reasonsHere.join(" ")}`);
            }
            if (staleReasons.length > 0) {
              stalePayloadClips++;
              failures.push({
                code: "STALE_PAYLOAD_CLIP",
                detail: `${path.basename(motRel)}#${slot.slotId}: mot+0x74=${payCnt} mot+0x30=0x${payArr.toString(16)} stale donor payload CLIP (${staleReasons.join("; ")})`,
              });
            }
          }
        }
      }
    }

    if (!slot.blockPtr || !slot.clipAddrs?.length) continue;
    slotsScanned++;
    for (let ci = 0; ci < slot.clipAddrs.length; ci++) {
      const cAddr = slot.clipAddrs[ci];
      const blkAddr = Number(buf.readBigUInt64LE(slot.blockPtr + ci * 8));
      const clipCat = blkAddr + 0x28 <= buf.length ? buf.readUInt32LE(blkAddr + 0x24) : -1;
      let clip;
      try {
        clip = CE.decodeClip(buf, clipNames, cAddr, slot.extent);
      } catch (e) {
        parseErrors++;
        failures.push({
          code: "CLIP_DECODE_ERROR",
          detail: `Failed to decode CLIP[${ci}] @0x${cAddr.toString(16)} in ${motRel}#${slot.slotId} (${motSource}): ${e.message}`,
        });
        continue;
      }

      // Consumer Contract (a) & (b) on ALL overlay motlist slots (<30000 & >=30000)
      if (isOverlayMot) {
        const gameplayTracks = [];
        const soundTracks = [];
        let hasVfxTrack = false;
        for (const tr of clip.tracks) {
          if (!tr.cls || tr.index === 0) continue;
          if (/EnemyHitAttackTrack$|CreateEmShell|EnemyRefreshTargetPosTrack$|EnemyTurnTargetTrack$/i.test(tr.cls)) {
            gameplayTracks.push(tr.cls.split(".").pop());
          }
          if (/SoundTriggerTracks$/i.test(tr.cls)) soundTracks.push(tr.cls.split(".").pop());
          if (/VFXRangeTrack$/i.test(tr.cls)) hasVfxTrack = true;
        }
        if (gameplayTracks.length > 0 && clipCat !== 0) {
          clipCategoryMismatches++;
          failures.push({
            code: "CLIP_CATEGORY_MISMATCH",
            detail: `${path.basename(motRel)}#${slot.slotId} clip[${ci}] (blk=0x${blkAddr.toString(16)}) has gameplay track(s) [${[...new Set(gameplayTracks)].join(",")}] with block+0x24=${clipCat} != 0 (Gameplay)`,
          });
        }
        if (soundTracks.length > 0 && clipCat !== 1) {
          clipCategoryMismatches++;
          failures.push({
            code: "CLIP_CATEGORY_MISMATCH",
            detail: `${path.basename(motRel)}#${slot.slotId} clip[${ci}] (blk=0x${blkAddr.toString(16)}) has sound track(s) [${[...new Set(soundTracks)].join(",")}] with block+0x24=${clipCat} != 1 (Sound)`,
          });
        }
        if (hasVfxTrack && clipCat !== 2) {
          clipCategoryMismatches++;
          failures.push({
            code: "CLIP_CATEGORY_MISMATCH",
            detail: `${path.basename(motRel)}#${slot.slotId} clip[${ci}] (blk=0x${blkAddr.toString(16)}) has VFXRangeTrack with block+0x24=${clipCat} != 2 (VFX)`,
          });
        }
        if (hasVfxTrack && clipCat === 2 && isOverlayCustomSlot) {
          for (const tr of clip.tracks) {
            if (!tr.cls || !/VFXRangeTrack$/i.test(tr.cls)) continue;
            const badKeys = [];
            for (const k of tr.keys || []) {
              if (/^_?EffectId$/i.test(k.key.field || "")) continue;
              if (isEmptyClipKey(clip, k) && (k.key.start !== 0 || k.key.end !== -1)) {
                badKeys.push(`${k.key.field}(start=${k.key.start},end=${k.key.end})`);
              }
            }
            if (badKeys.length > 0) {
              vfxSentinelCorrupted++;
              const sample = badKeys.slice(0, 5).join(", ") + (badKeys.length > 5 ? `, +${badKeys.length - 5} more` : "");
              failures.push({
                code: "VFX_SENTINEL_CORRUPTED",
                detail: `${path.basename(motRel)}#${slot.slotId} clip[${ci}] T[${tr.index}] cat=2 VFXRangeTrack has ${badKeys.length} empty subkey(s) violating [0..-1]: [${sample}]`,
              });
            }
          }
        }
      }

      for (const tr of clip.tracks) {
        if (!tr.cls) continue;
        if (/VFXRangeTrack$/i.test(tr.cls)) {
          const effKey = tr.scalars.find((s) => /^_?EffectId$/i.test(s.key.field));
          if (effKey && effKey.params.length > 0) {
            const seenInTrack = new Set();
            for (const pv of effKey.params) {
              const txt = String(pv.text || "").trim();
              const emMatch = txt.match(/^(\d+)-(\d+)$/);
              if (!emMatch) continue;
              const cid = Number(emMatch[1]);
              const eid = Number(emMatch[2]);
              if (cid === 65535 || eid === 65535 || !VFX_AUDIT_CIDS.has(cid)) continue;
              const keyStr = `${cid}-${eid}`;
              if (seenInTrack.has(keyStr)) continue;
              seenInTrack.add(keyStr);
              vfxTrackEvents.push({
                motlist: motRel,
                motSource,
                slotId: slot.slotId,
                trackClass: tr.cls,
                containerID: cid,
                elementID: eid,
                effectId: keyStr,
              });
            }
          }
          continue;
        }
        if (!/CreateEmShell/i.test(tr.cls)) continue;
        const tm = tr.cls.match(/Em(\d+)_(\d+)_CreateEmShell(\d+)Track/i);
        const trackEm = tm ? `em${tm[1].padStart(3, "0")}` : em;
        const trackVar = tm ? tm[2].padStart(2, "0") : "00";
        const shellNum = tm ? tm[3].padStart(3, "0") : null;
        const shellIdKey = tr.scalars.find((s) => /^_?ShellID$/i.test(s.key.field) || /ShellType$/i.test(s.key.field));
        if (shellIdKey && shellIdKey.params.length > 0) {
          for (const pv of shellIdKey.params) {
            shellEvents.push({
              motlist: motRel,
              motSource,
              slotId: slot.slotId,
              trackClass: tr.cls,
              trackEm,
              trackVar,
              shellNum,
              shellIdRaw: pv.param.value,
              shellIdText: pv.text,
              shellIdType: shellIdKey.key.typeId,
            });
          }
        } else {
          shellEvents.push({
            motlist: motRel,
            motSource,
            slotId: slot.slotId,
            trackClass: tr.cls,
            trackEm,
            trackVar,
            shellNum,
            shellIdRaw: 0,
            shellIdText: "0",
            shellIdType: 6,
            implicitZero: true,
          });
        }
      }
    }
  }

  return {
    ok: failures.length === 0,
    slotsScanned,
    failures,
    shellEvents,
    vfxTrackEvents,
    clipCategoryMismatches,
    vfxSentinelCorrupted,
    stalePayloadClips,
    parseErrors,
  };
}

// ---------------------------------------------------------------------------
// `.rcol.20` Base-Damage & Container Round-Trip Auditor (clean-room)
// ---------------------------------------------------------------------------
export function evaluateRcolBaseDamageRows(rows, opts = {}) {
  const {
    minBaseDamage = 1,
    maxBaseDamage = 500,
    minPower = null,
    maxPower = null,
    maxAllowedShapeRadius = null,
    requiredIds = [],
    allowZeroIds = [],
    label = "rcol",
  } = opts;
  const allowZero = new Set(allowZeroIds.map(Number));
  const failures = [];
  const warnings = [];
  const byId = new Map();

  for (const row of rows) {
    byId.set(row.id, row);
    const dmg = row.baseDamage;
    if (dmg !== undefined && dmg !== null) {
      if (!Number.isFinite(dmg)) {
        failures.push({ code: "RCOL_BASE_DAMAGE_OUT_OF_RANGE", detail: `${label}#${row.id} (${row.name || ""}): non-finite _BaseDamage=${dmg}` });
      } else if (dmg === 0 && !allowZero.has(row.id) && minBaseDamage > 0) {
        failures.push({ code: "RCOL_ZERO_BASE_DAMAGE", detail: `${label}#${row.id} (${row.name || ""}): _BaseDamage=0 (expected >=${minBaseDamage})` });
      } else if ((dmg < minBaseDamage && !(dmg === 0 && allowZero.has(row.id))) || dmg > maxBaseDamage) {
        failures.push({
          code: "RCOL_BASE_DAMAGE_OUT_OF_RANGE",
          detail: `${label}#${row.id} (${row.name || ""}): _BaseDamage=${dmg} outside [${minBaseDamage}..${maxBaseDamage}]`,
        });
      }
    }
    if (row.power !== undefined && row.power !== null && (minPower !== null || maxPower !== null)) {
      if (!Number.isFinite(row.power) || (minPower !== null && row.power < minPower) || (maxPower !== null && row.power > maxPower)) {
        failures.push({
          code: "RCOL_POWER_OUT_OF_RANGE",
          detail: `${label}#${row.id} (${row.name || ""}): _Power=${row.power} outside [${minPower ?? "-inf"}..${maxPower ?? "+inf"}]`,
        });
      }
    }
    if (maxAllowedShapeRadius !== null && Number.isFinite(row.maxShapeRadius) && row.maxShapeRadius > maxAllowedShapeRadius) {
      failures.push({
        code: "RCOL_SHAPE_RADIUS_OOB",
        detail: `${label}#${row.id} (${row.name || ""}): shape radius ${row.maxShapeRadius.toFixed(2)}m > ${maxAllowedShapeRadius}m`,
      });
    }
  }

  for (const reqId of requiredIds) {
    if (!byId.has(Number(reqId))) {
      failures.push({ code: "RCOL_MISSING_ROW_ID", detail: `${label}: required T1 requestSetId ${reqId} not found` });
    }
  }

  return {
    ok: failures.length === 0,
    checkedRows: rows.length,
    failures,
    warnings,
    rows,
  };
}

export function auditRcolBaseDamage(rcolBuf, dump, opts = {}) {
  const { label = "rcol", checkRoundTrip = true } = opts;
  const failures = [];
  let model;
  try {
    model = readRcol(rcolBuf);
  } catch (e) {
    return {
      ok: false,
      checkedRows: 0,
      roundTripOk: false,
      failures: [{ code: "RCOL_PARSE_ERROR", detail: `${label}: readRcol failed: ${e.message}` }],
      warnings: [],
      rows: [],
    };
  }

  let roundTripOk = true;
  if (checkRoundTrip) {
    try {
      const rebuilt = writeRcol(model);
      if (Buffer.compare(rcolBuf, rebuilt) !== 0) {
        roundTripOk = false;
        failures.push({
          code: "RCOL_ROUNDTRIP_MISMATCH",
          detail: `${label}: writeRcol(readRcol(buf)) differed (${rcolBuf.length}B vs ${rebuilt.length}B)`,
        });
      }
    } catch (e) {
      roundTripOk = false;
      failures.push({ code: "RCOL_ROUNDTRIP_MISMATCH", detail: `${label}: writeRcol threw: ${e.message}` });
    }
  }

  const groupMaxRadius = new Map();
  let shapeCursor = 0;
  for (let gi = 0; gi < model.groups.length; gi++) {
    const g = model.groups[gi];
    let maxR = 0;
    for (let si = 0; si < g.numShapes && shapeCursor + si < model.shapes.length; si++) {
      const sh = model.shapes[shapeCursor + si];
      // Real MH Rise .rcol.20 shape layout (matching rcolgrow.mjs / hits.mjs):
      //   shapeType=1 (Sphere): radius at body[3] (p0.w) and mirrored in body[8..11]
      //   shapeType=3 (Capsule/Cylinder) / shapeType=4 (ContinuousCapsule): radius at body[8]
      const r = sh.shapeType === 1
        ? Math.max(sh.body[3] || 0, sh.body[8] || 0)
        : (sh.shapeType === 3 || sh.shapeType === 4)
          ? (sh.body[8] || 0)
          : 0;
      if (Number.isFinite(r) && r > maxR) maxR = r;
    }
    shapeCursor += g.numShapes;
    groupMaxRadius.set(gi, maxR);
  }

  let walker;
  try {
    walker = new RszWalker(model.rszBytes, dump);
    walker.walkSpans();
  } catch (e) {
    failures.push({ code: "RCOL_RSZ_PARSE_ERROR", detail: `${label}: RSZ walk failed: ${e.message}` });
    return { ok: false, checkedRows: 0, roundTripOk, failures, warnings: [], rows: [] };
  }

  const rows = [];
  for (const row of model.t1) {
    const instIdx = walker.roots[row.ownIdx];
    if (instIdx === undefined || instIdx <= 0) continue;
    let fields;
    try {
      fields = readRecordFields(walker, instIdx);
    } catch (e) {
      failures.push({ code: "RCOL_RSZ_PARSE_ERROR", detail: `${label}#${row.id}: readRecordFields(${instIdx}) failed: ${e.message}` });
      continue;
    }
    const baseDamage = fields._BaseDamage ?? fields.BaseDamage ?? fields._Damage ?? fields.Damage;
    const power = fields._Power ?? fields.Power;
    if (baseDamage === undefined && power === undefined) continue;
    rows.push({
      id: row.id,
      group: row.group,
      name: row.name || fields.v0 || "",
      baseDamage,
      power,
      maxShapeRadius: groupMaxRadius.get(row.group) ?? 0,
    });
  }

  const evalRes = evaluateRcolBaseDamageRows(rows, opts);
  const allFailures = [...failures, ...evalRes.failures];
  return {
    ok: allFailures.length === 0,
    checkedRows: rows.length,
    agjCount: model.agj.length,
    roundTripOk,
    failures: allFailures,
    warnings: evalRes.warnings,
    rows,
  };
}

// Synthetic binary `.rcol.20` fixture builder (supports `agj=0x40` entries + embedded RSZ `_BaseDamage` rows)
export function buildSyntheticRcol20({ agjCount = 2, shapeType = 1, shapeRadius = 1.5, rows = [{ id: 10, name: "Atk_10", baseDamage: 65, power: 40 }] } = {}) {
  const alignUp = (v, a) => (v + (a - 1)) & ~(a - 1);
  const TYPE_HASH = 0x12345678;
  const TYPE_CRC = 0x11111111;
  const dump = {
    "12345678": {
      name: "snow.hit.userdata.EmHitAttackRSData",
      crc: "11111111",
      fields: [
        { name: "v0", type: "String", align: 4 },
        { name: "_BaseDamage", type: "S32", align: 4 },
        { name: "_Power", type: "S32", align: 4 },
      ],
    },
  };

  // Build embedded RSZ block
  const objectCount = rows.length;
  const instanceCount = 1 + rows.length;
  const instanceOffset = alignUp(48 + objectCount * 4, 8);
  const dataOffset = alignUp(instanceOffset + instanceCount * 8, 16);
  const dataChunks = [];
  let dp = 0;
  for (const r of rows) {
    const pad = (4 - (dp % 4)) % 4;
    if (pad) { dataChunks.push(Buffer.alloc(pad)); dp += pad; }
    const s = String(r.name || "");
    const sb = Buffer.alloc(4 + (s.length + 1) * 2);
    sb.writeUInt32LE(s.length + 1, 0);
    sb.write(s, 4, "utf16le");
    dataChunks.push(sb); dp += sb.length;
    const pad2 = (4 - (dp % 4)) % 4;
    if (pad2) { dataChunks.push(Buffer.alloc(pad2)); dp += pad2; }
    const nums = Buffer.alloc(8);
    nums.writeInt32LE(r.baseDamage ?? 0, 0);
    nums.writeInt32LE(r.power ?? 0, 4);
    dataChunks.push(nums); dp += 8;
  }
  const rszHdr = Buffer.alloc(48);
  rszHdr.writeUInt32LE(RSZ_MAGIC, 0);
  rszHdr.writeUInt32LE(16, 4);
  rszHdr.writeInt32LE(objectCount, 8);
  rszHdr.writeInt32LE(instanceCount, 12);
  rszHdr.writeBigUInt64LE(0n, 16);
  rszHdr.writeBigUInt64LE(BigInt(instanceOffset), 24);
  rszHdr.writeBigUInt64LE(BigInt(dataOffset), 32);
  rszHdr.writeBigUInt64LE(BigInt(dataOffset), 40);
  const rootBuf = Buffer.alloc(objectCount * 4);
  for (let i = 0; i < objectCount; i++) rootBuf.writeInt32LE(i + 1, i * 4);
  const infoBuf = Buffer.alloc(instanceCount * 8);
  for (let i = 0; i < rows.length; i++) {
    infoBuf.writeUInt32LE(TYPE_HASH, (i + 1) * 8);
    infoBuf.writeUInt32LE(TYPE_CRC, (i + 1) * 8 + 4);
  }
  const rszBytes = Buffer.concat([
    rszHdr,
    rootBuf,
    Buffer.alloc(instanceOffset - 48 - objectCount * 4),
    infoBuf,
    Buffer.alloc(dataOffset - instanceOffset - instanceCount * 8),
    ...dataChunks,
  ]);

  // Layout offsets
  const groupsOff = 0x70;
  const shapesOff = groupsOff + 0x50;
  const rszOff = shapesOff + 0xa0;
  const rszPad = alignUp(rszBytes.length, 16) - rszBytes.length;
  const t1Off = rszOff + rszBytes.length + rszPad;
  const maskOff = t1Off + rows.length * 0x30;
  const tagsOff = maskOff;
  const agjOff = tagsOff;
  const strBase = agjOff + agjCount * 0x40;

  // Build UTF-16LE string pool (4-B aligned entries)
  const poolChunks = [];
  let poolCursor = 0;
  const strMap = new Map();
  const addStr = (s) => {
    if (strMap.has(s)) return strMap.get(s);
    const raw = Buffer.from(s, "utf16le");
    const enc = Buffer.alloc(alignUp(raw.length + 2, 4));
    raw.copy(enc, 0);
    const abs = strBase + poolCursor;
    poolChunks.push(enc);
    poolCursor += enc.length;
    strMap.set(s, abs);
    return abs;
  };

  const grpNameOff = addStr("Group0");
  const shNameOff = addStr("Shape0");
  const jAOff = addStr("Root");
  const jBOff = addStr("Tail_00");
  const emptyOff = addStr("");
  const rowNameOffs = rows.map((r) => addStr(r.name || `Atk_${r.id}`));
  const agjNameOffs = Array.from({ length: agjCount }, (_, i) => addStr(`AutoJoint_${i}`));

  const hdr = Buffer.alloc(0x70);
  hdr.writeUInt32LE(RCOL_MAGIC, 0);
  hdr.writeUInt32LE(1, 4); // numGroups = 1 (also tests version < 2 accepted!)
  hdr.writeUInt32LE(1, 8); // numShapes = 1
  hdr.writeUInt32LE(rows.length, 0x10);
  hdr.writeUInt32LE(rows.length ? Math.max(...rows.map((r) => r.id)) : 0, 0x14);
  hdr.writeUInt32LE(0, 0x18);
  hdr.writeUInt32LE(agjCount, 0x1c);
  hdr.writeUInt32LE(rszBytes.length, 0x20);
  hdr.writeBigInt64LE(BigInt(groupsOff), 0x30);
  hdr.writeBigInt64LE(BigInt(rszOff), 0x38);
  hdr.writeBigInt64LE(BigInt(t1Off), 0x40);
  hdr.writeBigInt64LE(BigInt(tagsOff), 0x48);
  hdr.writeBigInt64LE(BigInt(agjOff), 0x50);
  hdr.writeBigInt64LE(BigInt(agjOff), 0x58);
  hdr.writeBigInt64LE(BigInt(agjOff), 0x60);

  const grp = Buffer.alloc(0x50);
  grp.writeBigInt64LE(BigInt(grpNameOff), 0x10);
  grp.writeUInt32LE(1, 0x20); // numShapes
  grp.writeBigInt64LE(BigInt(shapesOff), 0x28);
  grp.writeBigInt64LE(BigInt(maskOff), 0x38);

  const shp = Buffer.alloc(0xa0);
  shp.writeBigInt64LE(BigInt(shNameOff), 0x10);
  shp.writeBigInt64LE(BigInt(jAOff), 0x30);
  shp.writeBigInt64LE(BigInt(jBOff), 0x38);
  shp.writeUInt32LE(shapeType, 0x48); // 1=Sphere, 3=Capsule, 4=ContinuousCapsule
  if (shapeType === 1) {
    shp.writeFloatLE(shapeRadius, 0x50 + 3 * 4); // body[3] = Sphere radius
    for (let k = 8; k <= 11; k++) shp.writeFloatLE(shapeRadius, 0x50 + k * 4);
  } else if (shapeType === 3 || shapeType === 4) {
    for (let k = 8; k <= 11; k++) shp.writeFloatLE(shapeRadius, 0x50 + k * 4); // body[8..11] = Capsule radius
  }

  const t1Bufs = rows.map((r, i) => {
    const b = Buffer.alloc(0x30);
    b.writeUInt32LE(r.id, 0);
    b.writeUInt32LE(0, 4);
    b.writeBigInt64LE(BigInt(rowNameOffs[i]), 0x10);
    b.writeUInt32LE(i, 0x1c); // ownIdx
    b.writeBigInt64LE(BigInt(emptyOff), 0x20);
    return b;
  });

  const agjBufs = agjNameOffs.map((off, i) => {
    const b = Buffer.alloc(0x40);
    b.writeBigInt64LE(BigInt(off), 0);
    // Fill all 56 rest bytes with distinct deterministic markers to verify full 0x40-byte stride preservation!
    for (let k = 8; k < 0x40; k++) b[k] = ((i * 37 + k) & 0xff) || 1;
    return b;
  });

  const buf = Buffer.concat([hdr, grp, shp, rszBytes, Buffer.alloc(rszPad), ...t1Bufs, ...agjBufs, ...poolChunks]);
  return { buf, dump };
}

/**
 * Pure graph closure evaluator operating on parsed/in-memory structures.
 * Enables deterministic zero-asset testing AND drives `checkShellEpvClosure`.
 */
export function evaluateEpvClosureGraph({
  em,
  variant = "04",
  managers,
  shellEvents = [],
  vfxTrackEvents = [],
  hostEpvcs = [],
  hostPfbRel = `natives/stm/enemy/${em}/${variant}/prefab/${em}_${variant}.pfb.17`,
  loadShell,
  loadEpvChain,
  hasEfx,
  speciesDispatch = DEFAULT_SPECIES_DISPATCH,
  allowUnresolvedShells = false,
}) {
  const failures = [];
  const warnings = [];
  let parseErrors = 0;

  const uniqueInvocations = new Map();
  for (const ev of shellEvents) {
    const k = `${ev.trackClass}|${ev.shellIdType}|${ev.shellIdRaw}|${ev.shellIdText}`;
    if (!uniqueInvocations.has(k)) {
      uniqueInvocations.set(k, { ...ev, examples: ev.examples || [`${path.basename(ev.motlist || "clip")}#${ev.slotId ?? 0}`], count: 1 });
    } else {
      const rec = uniqueInvocations.get(k);
      rec.count++;
    }
  }

  const emNum = em.replace(/^em/i, "").padStart(3, "0");
  const siblingManagers = [...managers.keys()].filter((k) => new RegExp(`^snow\\.shell\\.Em${emNum}_\\d+ShellManager$`, "i").test(k));
  const resolvedPrefabs = new Map();
  const speciesDispatchRisks = [];
  const unresolvedShells = [];

  for (const inv of uniqueInvocations.values()) {
    if (!inv.shellNum) continue;
    const trackEmNum = inv.trackEm.replace(/^em/i, "").padStart(3, "0");
    let mgrName = `snow.shell.Em${trackEmNum}_${inv.trackVar}ShellManager`;
    let dispatchNote = "direct-track-manager";

    const override = speciesDispatch.find((o) => o.trackClass === inv.trackClass && o.matchVariant(variant));
    if (override) {
      mgrName = override.targetManager;
      dispatchNote = override.evidence;
    }

    const mgr = managers.get(mgrName);
    if (!mgr) {
      unresolvedShells.push({ ...inv, code: "MISSING_SHELL_MANAGER", manager: mgrName, reason: `ShellManager ${mgrName} not found` });
      const rec = { code: "MISSING_SHELL_MANAGER", detail: `${inv.trackClass} -> ${mgrName} missing` };
      if (allowUnresolvedShells) warnings.push(rec);
      else failures.push(rec);
      continue;
    }

    const info = mgr.infos.get(inv.shellNum);
    if (!info) {
      unresolvedShells.push({ ...inv, code: "MISSING_SHELL_INFO", manager: mgrName, reason: `${mgrName} has no _EmShell${inv.shellNum}Info` });
      const rec = { code: "MISSING_SHELL_INFO", detail: `${mgrName}._EmShell${inv.shellNum}Info missing` };
      if (allowUnresolvedShells) warnings.push(rec);
      else failures.push(rec);
      continue;
    }

    const { packingName, packing, isNushi, idxRes } = resolvePackingAndIndex(info, inv, mgrName);
    if (idxRes.sentinel) {
      warnings.push({ code: "SENTINEL_SHELL_ID", detail: `${inv.trackClass} _ShellID=${idxRes.label}` });
      continue;
    }

    const addPrefab = (prefab, shellNum, index, via, companionOf = null) => {
      if (!prefab) return;
      const pk = `${mgrName}|${shellNum}|${index}|${prefab.toLowerCase()}`;
      if (!resolvedPrefabs.has(pk)) {
        resolvedPrefabs.set(pk, { manager: mgrName, shellNum, index, prefab, via, companionOf, dispatchNote, tracks: [inv.trackClass], examples: [...inv.examples] });
      }
    };

    if (idxRes.index >= 0 && idxRes.index < packing.length && packing[idxRes.index]) {
      const prefab = packing[idxRes.index];
      addPrefab(prefab, inv.shellNum, idxRes.index, `${packingName}[${idxRes.index}]`);
      for (const comp of findCompanionShells(mgr, inv.shellNum, prefab, isNushi)) {
        addPrefab(comp.prefab, comp.shellNum, comp.index, `companion(${comp.reason})`, prefab);
      }
    } else if (inv.implicitZero && packing.length > 0 && packing.some(Boolean)) {
      const firstIdx = packing.findIndex(Boolean);
      addPrefab(packing[firstIdx], inv.shellNum, firstIdx, `${packingName}[${firstIdx}](implicit)`);
    } else {
      const reason = (idxRes.index >= 0 && idxRes.index < packing.length)
        ? `${packingName}[${idxRes.index}] is empty/null`
        : `index ${idxRes.index} out of bounds (len=${packing.length})`;
      unresolvedShells.push({ ...inv, code: "UNRESOLVED_SHELL_ID", manager: mgrName, packingName, packingLen: packing.length, resolvedIdx: idxRes.index, reason });
      const rec = { code: "UNRESOLVED_SHELL_ID", detail: `${inv.trackClass} _ShellID=${idxRes.label} -> ${mgrName}.${packingName}: ${reason}` };
      if (allowUnresolvedShells) warnings.push(rec);
      else failures.push(rec);
    }

    if (!override && inv.trackEm === em && variant !== inv.trackVar) {
      for (const sibName of siblingManagers) {
        if (sibName === mgrName) continue;
        const sibMgr = managers.get(sibName);
        const sibInfo = sibMgr?.infos.get(inv.shellNum);
        if (!sibInfo) continue;
        const sibPack = (sibInfo.orig?.length || 0) > 0 ? sibInfo.orig : (sibInfo.nushi || []);
        const sibPref = (idxRes.index >= 0 && idxRes.index < sibPack.length) ? sibPack[idxRes.index] : null;
        const priPref = (idxRes.index >= 0 && idxRes.index < packing.length) ? packing[idxRes.index] : null;
        if (sibPref && sibPref.toLowerCase() !== (priPref || "").toLowerCase()) {
          const sibShell = loadShell(sibPref);
          const sibMissing = [];
          if (sibShell.ok) {
            const sibChains = (sibShell.epvcs || []).map((p) => loadEpvChain(p));
            for (const req of sibShell.effectRequests || []) {
              const hitElem = sibChains.some((ch) => ch.ok && ch.containers.get(req.containerID)?.elements.has(req.elementID));
              if (!hitElem) sibMissing.push(`${req.containerID}-${req.elementID}`);
            }
          }
          speciesDispatchRisks.push({
            trackClass: inv.trackClass, shellId: idxRes.label, primaryManager: mgrName,
            primaryPrefab: priPref, siblingManager: sibName, siblingPrefab: sibPref,
            siblingEpvcs: sibShell.epvcs || [], siblingMissingEffects: [...new Set(sibMissing)],
          });
        }
      }
    }
  }

  const hostEpvChains = hostEpvcs.map((p) => loadEpvChain(p));
  for (const ch of hostEpvChains) {
    if (ch.parseError) {
      parseErrors++;
      failures.push({ code: "EPV_PARSE_ERROR", detail: `Host epvc parse failure: ${ch.error}` });
    }
    for (const [cid, c] of (ch.containers || new Map()).entries()) {
      if (c.parseError) {
        parseErrors++;
        failures.push({ code: "EPV_PARSE_ERROR", detail: `Host epvs CID=${cid} parse failure: ${c.error}` });
      }
    }
  }

  const checkedEffects = [];
  const missingPathB = [];
  const missingPathA = [];
  const missingEfx = [];

  for (const rp of resolvedPrefabs.values()) {
    const sh = loadShell(rp.prefab);
    rp.prefabSource = sh.source || null;
    rp.epvcs = sh.epvcs || [];
    rp.effectCount = sh.effectRequests?.length ?? 0;
    if (!sh.ok) {
      if (sh.parseError) {
        parseErrors++;
        failures.push({ code: "SHELL_PFB_PARSE_ERROR", detail: `${rp.manager} _EmShell${rp.shellNum}[${rp.index}] -> ${sh.error}` });
      } else {
        failures.push({ code: "MISSING_SHELL_PFB", detail: `${rp.manager} _EmShell${rp.shellNum}[${rp.index}] -> ${sh.error}` });
      }
      continue;
    }
    for (const upe of sh.userParseErrors || []) {
      parseErrors++;
      failures.push({
        code: "SHELL_USER_PARSE_ERROR",
        detail: `Failed to parse shell user ${upe.userRel} (${upe.source}, prefab=${rp.prefab}): ${upe.error}`,
      });
    }
    const shellChains = (sh.epvcs || []).map((p) => loadEpvChain(p));
    for (const ch of shellChains) {
      if (ch.parseError) {
        parseErrors++;
        failures.push({ code: "EPV_PARSE_ERROR", detail: `Shell ${rp.prefab} epvc parse failure: ${ch.error}` });
      }
      for (const [cid, c] of (ch.containers || new Map()).entries()) {
        if (c.parseError) {
          parseErrors++;
          failures.push({ code: "EPV_PARSE_ERROR", detail: `Shell ${rp.prefab} epvs CID=${cid} parse failure: ${c.error}` });
        }
      }
    }
    const hasOwnEpvc = shellChains.length > 0;

    for (const req of sh.effectRequests || []) {
      const effKey = `${req.containerID}-${req.elementID}`;
      let ownFound = false;
      const ownEfxMissing = [];
      if (hasOwnEpvc) {
        for (const ch of shellChains) {
          if (!ch.ok) continue;
          const el = ch.containers.get(req.containerID)?.elements.get(req.elementID);
          if (el) {
            ownFound = true;
            for (const efxPath of el.efx || []) {
              if (!hasEfx(efxPath).ok) ownEfxMissing.push(efxPath);
            }
            break;
          }
        }
      }

      let hostFound = false;
      const hostEfxMissing = [];
      if (hostEpvChains.length > 0) {
        for (const ch of hostEpvChains) {
          if (!ch.ok) continue;
          const el = ch.containers.get(req.containerID)?.elements.get(req.elementID);
          if (el) {
            hostFound = true;
            for (const efxPath of el.efx || []) {
              if (!hasEfx(efxPath).ok) hostEfxMissing.push(efxPath);
            }
            break;
          }
        }
      }

      checkedEffects.push({ shellPrefab: rp.prefab, manager: rp.manager, via: rp.via, userRel: req.userRel, effectId: effKey, hasOwnEpvc, ownFound, hostFound });

      if (hasOwnEpvc && !ownFound) {
        missingPathB.push({ path: "Path(b):shell-epvc", effectId: effKey, containerID: req.containerID, elementID: req.elementID, shellPrefab: rp.prefab, shellEpvcs: sh.epvcs, userRel: req.userRel, manager: rp.manager, via: rp.via });
        failures.push({ code: "U16_SHELL_EPV_MISSING_OWN", detail: `${effKey} missing in shell prefab ${rp.prefab} own epvc [${sh.epvcs.join(",")}]` });
      }
      for (const ep of ownEfxMissing) {
        missingEfx.push({ path: "Path(b)", effectId: effKey, efx: ep, shellPrefab: rp.prefab });
        failures.push({ code: "U16_SHELL_EFX_MISSING", detail: `${effKey} efx ${ep} missing (shell ${rp.prefab})` });
      }

      if (hostEpvChains.length > 0 && !hostFound) {
        const sameMonsterShell = !hasOwnEpvc || sh.epvcs.some((p) => new RegExp(`epv_${em}\\b|_${em}_`, "i").test(p));
        if (sameMonsterShell) {
          missingPathA.push({ path: "Path(a):host-epvc", effectId: effKey, containerID: req.containerID, elementID: req.elementID, shellPrefab: rp.prefab, hostEpvcs, userRel: req.userRel, manager: rp.manager, via: rp.via });
          failures.push({ code: "U16_SHELL_EPV_MISSING_HOST", detail: `${effKey} missing in host ${em}_${variant}.pfb epvc [${hostEpvcs.join(",")}]` });
        } else {
          warnings.push({ code: "CROSS_MONSTER_SHELL_EPVC", detail: `${effKey} on cross-monster shell ${rp.prefab} uses own epvc` });
        }
      }
      for (const ep of hostEfxMissing) {
        missingEfx.push({ path: "Path(a)", effectId: effKey, efx: ep, shellPrefab: rp.prefab });
        failures.push({ code: "U16_HOST_EFX_MISSING", detail: `${effKey} efx ${ep} missing (host ${em}_${variant})` });
      }
    }
  }

  // Validate VFXRangeTrack (CID in VFX_AUDIT_CIDS) against host epvc -> epvs -> .efx
  const uniqueVfxRefs = new Map();
  for (const ve of vfxTrackEvents) {
    const eid = ve.effectId || `${ve.containerID}-${ve.elementID}`;
    if (!uniqueVfxRefs.has(eid)) {
      uniqueVfxRefs.set(eid, {
        effectId: eid,
        containerID: ve.containerID,
        elementID: ve.elementID,
        count: 1,
        examples: [`${path.basename(ve.motlist || "clip")}#${ve.slotId ?? 0}`],
      });
    } else {
      const rec = uniqueVfxRefs.get(eid);
      rec.count++;
      const ex = `${path.basename(ve.motlist || "clip")}#${ve.slotId ?? 0}`;
      if (rec.examples.length < 5 && !rec.examples.includes(ex)) rec.examples.push(ex);
    }
  }

  const missingVfxTracks = [];
  if (hostEpvChains.length > 0) {
    for (const vr of uniqueVfxRefs.values()) {
      let found = false;
      const vfxEfxMissing = [];
      for (const ch of hostEpvChains) {
        if (!ch.ok) continue;
        const el = ch.containers.get(vr.containerID)?.elements.get(vr.elementID);
        if (el) {
          found = true;
          for (const efxPath of el.efx || []) {
            if (!hasEfx(efxPath).ok) vfxEfxMissing.push(efxPath);
          }
          break;
        }
      }
      if (!found) {
        missingVfxTracks.push({
          path: "VFXRangeTrack:host-epvc",
          effectId: vr.effectId,
          containerID: vr.containerID,
          elementID: vr.elementID,
          count: vr.count,
          examples: vr.examples,
          hostEpvcs,
        });
        failures.push({
          code: "U16_VFX_RANGE_TRACK_MISSING",
          detail: `${vr.effectId} referenced by VFXRangeTrack (x${vr.count}, e.g. ${vr.examples.join(",")}) missing in host ${em}_${variant}.pfb epvc [${hostEpvcs.join(",")}]`,
        });
      }
      for (const ep of vfxEfxMissing) {
        missingEfx.push({ path: "VFXRangeTrack", effectId: vr.effectId, efx: ep, shellPrefab: hostPfbRel });
        failures.push({
          code: "U16_VFX_EFX_MISSING",
          detail: `${vr.effectId} VFXRangeTrack efx ${ep} missing (host ${em}_${variant})`,
        });
      }
    }
  }

  const uniqueMissingIds = [...new Set([
    ...missingPathB.map((x) => x.effectId),
    ...missingPathA.map((x) => x.effectId),
    ...missingVfxTracks.map((x) => x.effectId),
  ])].sort();

  return {
    ok: failures.length === 0,
    em: `${em}_${variant}`,
    hostEpvcs,
    failures,
    warnings,
    uniqueMissingIds,
    missingPathB,
    missingPathA,
    missingVfxTracks,
    missingEfx,
    speciesDispatchRisks,
    unresolvedShells,
    resolvedPrefabs: [...resolvedPrefabs.values()],
    stats: {
      shellEventsTotal: shellEvents.length,
      uniqueInvocations: uniqueInvocations.size,
      resolvedPrefabs: resolvedPrefabs.size,
      effectsChecked: checkedEffects.length,
      uniqueEffectIds: new Set(checkedEffects.map((e) => e.effectId)).size,
      vfxTracksTotal: vfxTrackEvents.length,
      vfxTracksUnique: uniqueVfxRefs.size,
      missingVfxTrackCount: missingVfxTracks.length,
      missingPathBCount: missingPathB.length,
      missingPathACount: missingPathA.length,
      missingEfxCount: missingEfx.length,
      speciesDispatchRiskCount: speciesDispatchRisks.length,
      unresolvedShellCount: unresolvedShells.length,
      parseErrors,
      siblingManagers,
    },
  };
}

function parseEpvChain(epvcResPath, resolver, dump, epvCache) {
  const key = normRel(epvcResPath);
  if (epvCache.has(key)) return epvCache.get(key);
  const rel = resToNativesRel(epvcResPath, "17");
  const hit = resolver.read(rel);
  if (!hit) {
    const res = { ok: false, error: `missing epvc ${rel}`, epvcPath: epvcResPath, source: null, containers: new Map() };
    epvCache.set(key, res);
    return res;
  }
  let rsz;
  try {
    rsz = parseRsz(hit.buf, dump);
    if (!rsz.cursorOk || rsz.unsupported !== 0) {
      throw new Error(`RSZ incomplete (cursorOk=${rsz.cursorOk}, unsupported=${rsz.unsupported})`);
    }
  } catch (e) {
    const res = { ok: false, parseError: true, error: `corrupt epvc ${rel}: ${e.message}`, epvcPath: epvcResPath, source: hit.source, containers: new Map() };
    epvCache.set(key, res);
    return res;
  }
  const containers = new Map();
  for (const n of rsz.instances) {
    if (!n || n.className !== "via.effect.script.EPVDataContainer.StandardDataSetting") continue;
    const cid = n.fields?.ID;
    const pref = rsz.instances[n.fields?.Data];
    const epvsPath = pref?.fields?.v1 || null;
    if (typeof cid !== "number" || cid < 0) continue;
    if (!epvsPath) {
      containers.set(cid, { epvsPath: null, source: null, elements: new Map(), error: "null epvs prefab" });
      continue;
    }
    const epvsRel = resToNativesRel(epvsPath, "17");
    const epvsHit = resolver.read(epvsRel);
    if (!epvsHit) {
      containers.set(cid, { epvsPath, source: null, elements: new Map(), error: `missing epvs ${epvsRel}` });
      continue;
    }
    let epvsRsz;
    try {
      epvsRsz = parseRsz(epvsHit.buf, dump);
      if (!epvsRsz.cursorOk || epvsRsz.unsupported !== 0) {
        throw new Error(`RSZ incomplete (cursorOk=${epvsRsz.cursorOk}, unsupported=${epvsRsz.unsupported})`);
      }
    } catch (e) {
      containers.set(cid, { epvsPath, source: epvsHit.source, elements: new Map(), error: `corrupt epvs ${epvsRel}: ${e.message}`, parseError: true });
      continue;
    }
    const elements = new Map();
    for (const en of epvsRsz.instances) {
      if (en?.className === "via.effect.script.EPVStandardData.Element" && typeof en.fields?.ID === "number") {
        const efx = Array.isArray(en.fields.v0) ? en.fields.v0.filter((x) => typeof x === "string" && x) : [];
        elements.set(en.fields.ID, { id: en.fields.ID, efx });
      }
    }
    containers.set(cid, { epvsPath, source: epvsHit.source, elements, error: null });
  }
  const res = { ok: true, epvcPath: epvcResPath, source: hit.source, containers };
  epvCache.set(key, res);
  return res;
}

function extractPrefabEpvcPaths(pfbBuf, dump) {
  const m = readPfb(pfbBuf, dump);
  const epvcs = [];
  for (const n of m.nodes) {
    if (n.className === "via.Prefab" && typeof n.fields?.v1 === "string" && /epvc_/i.test(n.fields.v1)) {
      if (!epvcs.some((x) => x.toLowerCase() === n.fields.v1.toLowerCase())) epvcs.push(n.fields.v1);
    }
  }
  return { epvcs, outerRes: m.outerRes, outerUd: m.outerUd, nodes: m.nodes };
}

function extractEffectRequestsFromShellPfb(shellResPath, resolver, dump, shellCache) {
  const key = normRel(shellResPath);
  if (shellCache.has(key)) return shellCache.get(key);
  const rel = resToNativesRel(shellResPath, "17");
  const hit = resolver.read(rel);
  if (!hit) {
    const out = { ok: false, error: `missing shell prefab ${rel}`, shellPath: shellResPath, source: null, epvcs: [], effectRequests: [], userFiles: [], userParseErrors: [] };
    shellCache.set(key, out);
    return out;
  }
  let pfbInfo;
  try {
    pfbInfo = extractPrefabEpvcPaths(hit.buf, dump);
  } catch (e) {
    const out = {
      ok: false,
      parseError: true,
      error: `shell prefab parse failed (${rel}, ${hit.source}): ${e.message}`,
      shellPath: shellResPath,
      source: hit.source,
      epvcs: [],
      effectRequests: [],
      userFiles: [],
      userParseErrors: [],
    };
    shellCache.set(key, out);
    return out;
  }

  const visitedUsers = new Set();
  const queue = [];
  const enqueueUser = (u) => {
    const s = typeof u === "string" ? u : u?.path;
    if (!s) return;
    const n = normRel(s);
    if (!n.endsWith(".user") && !/\.user\.\d+$/.test(n)) return;
    const uRel = /\.user\.\d+$/.test(n) ? (n.startsWith("natives/stm/") ? n : `natives/stm/${n}`) : resToNativesRel(n, "2");
    if (!visitedUsers.has(uRel)) {
      visitedUsers.add(uRel);
      queue.push({ rel: uRel, depth: 0 });
    }
  };
  for (const u of pfbInfo.outerUd) enqueueUser(u);
  for (const r of pfbInfo.outerRes) enqueueUser(r);
  for (const m of hit.buf.toString("utf16le").match(/[A-Za-z0-9_/-]+\.user\b/gi) || []) enqueueUser(m);

  const effectRequests = [];
  const userFiles = [];
  const userParseErrors = [];
  while (queue.length > 0) {
    const { rel: uRel, depth } = queue.shift();
    const uh = resolver.read(uRel);
    if (!uh) continue;
    userFiles.push({ rel: uRel, source: uh.source });
    if (depth < 3) {
      for (const m of uh.buf.toString("utf16le").match(/[A-Za-z0-9_/-]+\.user\b/gi) || []) {
        const nextRel = resToNativesRel(m, "2");
        if (!visitedUsers.has(nextRel)) {
          visitedUsers.add(nextRel);
          queue.push({ rel: nextRel, depth: depth + 1 });
        }
      }
    }
    const isUsrMagic = uh.buf.length >= 4 && uh.buf.readUInt32LE(0) === 0x00525355;
    const isEffectUser = /effect.*\.user\.2$/i.test(uRel);
    try {
      const rsz = parseRsz(uh.buf, dump);
      if (!rsz.cursorOk || rsz.unsupported !== 0) {
        throw new Error(`RSZ incomplete (cursorOk=${rsz.cursorOk}, unsupported=${rsz.unsupported})`);
      }
      for (const inst of rsz.instances) {
        const f = inst?.fields;
        if (!f) continue;
        if (typeof f._containerID === "number" && typeof f._elementID === "number" && f._enable !== false && f._containerID >= 0 && f._elementID >= 0) {
          effectRequests.push({ userRel: uRel, userSource: uh.source, className: inst.className, containerID: f._containerID, elementID: f._elementID });
        } else if (typeof f.ContainerID === "number" && typeof f.ElementID === "number" && f.Enable !== false && f.ContainerID >= 0 && f.ElementID >= 0) {
          effectRequests.push({ userRel: uRel, userSource: uh.source, className: inst.className, containerID: f.ContainerID, elementID: f.ElementID });
        } else if (typeof f._ContainerID === "number" && typeof f._ElementID === "number" && f._Enable !== false && f._ContainerID >= 0 && f._ElementID >= 0) {
          effectRequests.push({ userRel: uRel, userSource: uh.source, className: inst.className, containerID: f._ContainerID, elementID: f._ElementID });
        }
      }
    } catch (e) {
      if (isUsrMagic || isEffectUser || !String(uh.source || "").startsWith("baseline:")) {
        userParseErrors.push({ userRel: uRel, source: uh.source, error: e.message });
      }
    }
  }

  const uniq = [];
  const seenReq = new Set();
  for (const r of effectRequests) {
    const rk = `${r.userRel}|${r.containerID}|${r.elementID}`;
    if (!seenReq.has(rk)) { seenReq.add(rk); uniq.push(r); }
  }
  const out = { ok: true, shellPath: shellResPath, source: hit.source, epvcs: pfbInfo.epvcs, effectRequests: uniq, userFiles, userParseErrors };
  shellCache.set(key, out);
  return out;
}

export function checkShellEpvClosure({
  treeDir = null,
  manifestPath = null,
  em,
  variant = "04",
  pakReader = null,
  vanillaDir = null,
  scenePath = null,
  extraOverlayFiles = null,
  dump = null,
  rszDumpPath = null,
  names = null,
  rcolPaths = [],
  rcolOpts = {},
  allowUnresolvedShells = false,
}) {
  if (!em) throw new Error("checkShellEpvClosure: `em` (e.g. 'em001') is required");
  const ownsPak = !pakReader;
  const retail = pakReader || buildLooseVanillaReader(vanillaDir);
  const dumpFile = rszDumpPath || process.env.RSZ_DUMP || null;
  const rszDump = dump || (dumpFile && fs.existsSync(dumpFile) ? JSON.parse(fs.readFileSync(dumpFile, "utf8")) : null);
  if (!rszDump) throw new Error("checkShellEpvClosure: RSZ type layout JSON required via --rsz-dump or RSZ_DUMP");
  const clipNames = names || CE.loadNames(dumpFile || "");

  try {
    const resolver = buildResolver({ treeDir, manifestPath, extraOverlayFiles, scenePath, pakReader: retail, em, variant });
    const extraFailures = [];
    const extraWarnings = [];
    let parseErrors = 0;

    const scnHit = resolver.read("natives/stm/scene/shellmanager.scn.20");
    if (!scnHit) {
      return {
        ok: false,
        em: `${em}_${variant}`,
        failures: [{ code: "MISSING_SHELLMANAGER_SCN", detail: "natives/stm/scene/shellmanager.scn.20 not found in overlay/scene/baseline" }],
        warnings: [],
        uniqueMissingIds: [],
        missingPathB: [],
        missingPathA: [],
        missingVfxTracks: [],
        missingEfx: [],
        stats: { parseErrors: 0 },
      };
    }
    let managers;
    try {
      managers = parseShellManagers(scnHit.buf, rszDump);
    } catch (e) {
      parseErrors++;
      return {
        ok: false,
        em: `${em}_${variant}`,
        failures: [{ code: "SHELLMANAGER_PARSE_ERROR", detail: `Failed to parse shellmanager.scn.20 (${scnHit.source}): ${e.message}` }],
        warnings: [],
        uniqueMissingIds: [],
        missingPathB: [],
        missingPathA: [],
        missingVfxTracks: [],
        missingEfx: [],
        stats: { parseErrors },
      };
    }

    const hostPfbRel = `natives/stm/enemy/${em}/${variant}/prefab/${em}_${variant}.pfb.17`;
    const hostHit = resolver.read(hostPfbRel);
    let hostEpvcs = [];
    const hostMotlistRels = new Set();
    if (hostHit) {
      try {
        const hp = extractPrefabEpvcPaths(hostHit.buf, rszDump);
        hostEpvcs = hp.epvcs;
        for (const r of hp.outerRes) {
          if (/\.motlist$/i.test(r) && new RegExp(`enemy/${em}/`, "i").test(r)) hostMotlistRels.add(resToNativesRel(r, "528"));
        }
        for (const m of hostHit.buf.toString("utf16le").match(new RegExp(`enemy/${em}/[A-Za-z0-9_/-]+\\.motlist`, "gi")) || []) {
          hostMotlistRels.add(resToNativesRel(m, "528"));
        }
      } catch (e) {
        parseErrors++;
        extraFailures.push({ code: "HOST_PFB_PARSE_ERROR", detail: `Failed to parse host prefab ${hostPfbRel} (${hostHit.source}): ${e.message}` });
      }
    } else {
      extraWarnings.push({ code: "MISSING_HOST_PFB", detail: `Host prefab ${hostPfbRel} not found` });
    }

    const allMotRels = new Map();
    for (const m of resolver.overlayMotlists) allMotRels.set(m.rel, "overlay");
    for (const r of hostMotlistRels) if (!allMotRels.has(r)) allMotRels.set(r, "host-pfb");

    const shellEvents = [];
    const vfxTrackEvents = [];
    let motlistsScanned = 0;
    let slotsScanned = 0;
    let clipCategoryMismatches = 0;
    let vfxSentinelCorrupted = 0;
    let stalePayloadClips = 0;

    for (const [motRel, sourceHint] of allMotRels.entries()) {
      const mh = resolver.read(motRel);
      if (!mh) continue;
      motlistsScanned++;
      const ma = auditMotlistClipContracts(mh.buf, motRel, clipNames, {
        isOverlayMot: sourceHint === "overlay",
        em,
        motSource: mh.source,
      });
      slotsScanned += ma.slotsScanned;
      clipCategoryMismatches += ma.clipCategoryMismatches;
      vfxSentinelCorrupted += ma.vfxSentinelCorrupted;
      stalePayloadClips += ma.stalePayloadClips;
      parseErrors += ma.parseErrors;
      extraFailures.push(...ma.failures);
      shellEvents.push(...ma.shellEvents);
      vfxTrackEvents.push(...ma.vfxTrackEvents);
    }

    // Optional `.rcol.20` base-damage & round-trip validation
    const rcolReports = [];
    for (const rp of rcolPaths) {
      if (!rp || !fs.existsSync(rp)) {
        extraFailures.push({ code: "RCOL_MISSING_FILE", detail: `rcol file not found: ${rp}` });
        continue;
      }
      const rr = auditRcolBaseDamage(fs.readFileSync(rp), rszDump, { label: path.basename(rp), ...rcolOpts });
      rcolReports.push({ path: rp, ...rr });
      extraFailures.push(...rr.failures);
      extraWarnings.push(...rr.warnings);
    }

    const epvCache = new Map();
    const shellCache = new Map();
    const res = evaluateEpvClosureGraph({
      em,
      variant,
      managers,
      shellEvents,
      vfxTrackEvents,
      hostEpvcs,
      hostPfbRel,
      loadShell: (p) => extractEffectRequestsFromShellPfb(p, resolver, rszDump, shellCache),
      loadEpvChain: (p) => parseEpvChain(p, resolver, rszDump, epvCache),
      hasEfx: (p) => resolver.hasEfx(p),
      allowUnresolvedShells,
    });
    res.failures = [...extraFailures, ...res.failures];
    res.warnings = [...extraWarnings, ...res.warnings];
    res.ok = res.failures.length === 0;
    res.sceneSource = scnHit.source;
    res.rcolReports = rcolReports;
    res.stats.motlistsScanned = motlistsScanned;
    res.stats.slotsScanned = slotsScanned;
    res.stats.clipCategoryMismatches = clipCategoryMismatches;
    res.stats.vfxSentinelCorrupted = vfxSentinelCorrupted;
    res.stats.stalePayloadClips = stalePayloadClips;
    res.stats.parseErrors = (res.stats.parseErrors || 0) + parseErrors;
    return res;
  } finally {
    if (ownsPak) retail.close();
  }
}

// ---------------------------------------------------------------------------
// Clean-room zero-asset selftest (pure synthetic controls)
// ---------------------------------------------------------------------------
export function runSelftest() {
  const managers = new Map([
    [
      "snow.shell.Em001_07ShellManager",
      {
        className: "snow.shell.Em001_07ShellManager",
        infos: new Map([
          ["000", { orig: ["enemy/em001/03/shell/highpowerfireball.pfb"], nushi: [] }],
          ["001", { orig: ["enemy/em001/03/shell/highpowerexplode.pfb"], nushi: [] }],
        ]),
      },
    ],
    [
      "snow.shell.Em002_07ShellManager",
      {
        className: "snow.shell.Em002_07ShellManager",
        infos: new Map([
          ["000", { orig: [], nushi: ["enemy/em002/04/shell/nushifireball.pfb"] }],
          ["001", { orig: [], nushi: ["enemy/em002/04/shell/nushiexplode.pfb"] }],
        ]),
      },
    ],
  ]);

  const shellEvents = [
    {
      motlist: "em001_03_02.motlist.528",
      slotId: 30010,
      trackClass: "snow.enemy.Em001_00_CreateEmShell000Track",
      trackEm: "em001",
      trackVar: "00",
      shellNum: "000",
      shellIdRaw: 0,
      shellIdText: "0",
      shellIdType: 6,
    },
  ];

  const shellDb = new Map([
    [
      "enemy/em001/03/shell/highpowerfireball.pfb",
      {
        ok: true,
        epvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
        effectRequests: [
          { userRel: "highpowerfireball_effect.user.2", containerID: 250, elementID: 1 },
          { userRel: "highpowerfireball_effect.user.2", containerID: 250, elementID: 6 },
        ],
      },
    ],
    [
      "enemy/em001/03/shell/highpowerexplode.pfb",
      {
        ok: true,
        epvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
        effectRequests: [
          { userRel: "highpowerexplode_effect.user.2", containerID: 250, elementID: 11 },
        ],
      },
    ],
    [
      "enemy/em002/04/shell/nushifireball.pfb",
      {
        ok: true,
        epvcs: ["vfx/epv_em002/epvc_em002_04.pfb"],
        effectRequests: [{ userRel: "nushifireball_effect.user.2", containerID: 50, elementID: 3 }],
      },
    ],
    [
      "enemy/em002/04/shell/nushiexplode.pfb",
      {
        ok: true,
        epvcs: ["vfx/epv_em002/epvc_em002_04.pfb"],
        effectRequests: [{ userRel: "nushiexplode_effect.user.2", containerID: 50, elementID: 4 }],
      },
    ],
  ]);

  const makeEpvChain = (cid, elems) => ({
    ok: true,
    containers: new Map([[cid, { elements: new Map(elems.map((id) => [id, { id, efx: [`vfx/efx/synth_${cid}_${id}.efx`] }])) }]]),
  });

  // 1. Positive control: Path(a) + Path(b) + EFX + VFXRangeTrack closed -> PASS
  const pos = evaluateEpvClosureGraph({
    em: "em001",
    variant: "03",
    managers,
    shellEvents,
    vfxTrackEvents: [{ motlist: "em001_03_02.motlist.528", slotId: 30010, containerID: 250, elementID: 1, effectId: "250-1" }],
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain(250, [1, 6, 11]),
    hasEfx: () => ({ ok: true }),
  });
  if (!pos.ok || pos.stats.resolvedPrefabs !== 2 || pos.stats.effectsChecked !== 3) {
    throw new Error(`SELFTEST POS FAIL: ${JSON.stringify(pos)}`);
  }

  // 2. Bank-7000 _NushiShellPacking routing + companion shell + VFXRangeTrack CID=50 negative control
  const nushiPos = evaluateEpvClosureGraph({
    em: "em002",
    variant: "04",
    managers,
    shellEvents: [{
      motlist: "em002_04_05.motlist.528", slotId: 30001,
      trackClass: "snow.enemy.Em002_07_CreateEmShell000Track",
      trackEm: "em002", trackVar: "07", shellNum: "000",
      shellIdRaw: 7000, shellIdText: "7000", shellIdType: 6,
    }],
    vfxTrackEvents: [{ motlist: "em002_04_05.motlist.528", slotId: 30001, containerID: 50, elementID: 3, effectId: "50-3" }],
    hostEpvcs: ["vfx/epv_em002/epvc_em002_04.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain(50, [3, 4]),
    hasEfx: () => ({ ok: true }),
  });
  if (!nushiPos.ok || nushiPos.stats.resolvedPrefabs !== 2) {
    throw new Error(`SELFTEST NUSHI-7000 POS FAIL: ${JSON.stringify(nushiPos.failures)}`);
  }
  const nushiNegVfx = evaluateEpvClosureGraph({
    em: "em002",
    variant: "04",
    managers,
    shellEvents: [],
    vfxTrackEvents: [{ motlist: "em002_04_05.motlist.528", slotId: 30001, containerID: 50, elementID: 3, effectId: "50-3" }],
    hostEpvcs: ["vfx/epv_em002/epvc_em002_04.pfb"],
    loadShell: () => ({ ok: false }),
    loadEpvChain: () => makeEpvChain(50, [4]),
    hasEfx: () => ({ ok: true }),
  });
  if (nushiNegVfx.ok || !nushiNegVfx.failures.some((f) => f.code === "U16_VFX_RANGE_TRACK_MISSING")) {
    throw new Error("SELFTEST NEG-VFX-TRACK FAIL: expected U16_VFX_RANGE_TRACK_MISSING");
  }

  // 3. Negative control: epvc missing 250-6 and 250-11 -> catches BOTH Path(a) & Path(b)
  const negEpv = evaluateEpvClosureGraph({
    em: "em001",
    variant: "03",
    managers,
    shellEvents,
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain(250, [1]),
    hasEfx: () => ({ ok: true }),
  });
  if (negEpv.ok || negEpv.uniqueMissingIds.join(",") !== "250-11,250-6" || negEpv.missingPathA.length !== 2 || negEpv.missingPathB.length !== 2) {
    throw new Error(`SELFTEST NEG-EPV FAIL: ${JSON.stringify(negEpv.uniqueMissingIds)}`);
  }

  // 4. Negative control: missing .efx -> catches U16_SHELL_EFX_MISSING
  const negEfx = evaluateEpvClosureGraph({
    em: "em001",
    variant: "03",
    managers,
    shellEvents,
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain(250, [1, 6, 11]),
    hasEfx: (efx) => ({ ok: !efx.endsWith("250_11.efx") }),
  });
  if (negEfx.ok || negEfx.missingEfx.length === 0) {
    throw new Error("SELFTEST NEG-EFX FAIL: missing .efx was not caught");
  }

  // 5. Negative controls: unresolved manager / info / OOB _ShellID + allowUnresolvedShells override
  const negMissingMgr = evaluateEpvClosureGraph({
    em: "em001", variant: "03", managers: new Map(), shellEvents,
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain(250, [1, 6, 11]),
    hasEfx: () => ({ ok: true }),
  });
  if (negMissingMgr.ok || !negMissingMgr.failures.some((f) => f.code === "MISSING_SHELL_MANAGER")) {
    throw new Error("SELFTEST NEG-MISSING-MGR FAIL");
  }
  const negMissingInfo = evaluateEpvClosureGraph({
    em: "em001", variant: "03",
    managers: new Map([["snow.shell.Em001_07ShellManager", { className: "snow.shell.Em001_07ShellManager", infos: new Map() }]]),
    shellEvents, hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain(250, [1, 6, 11]),
    hasEfx: () => ({ ok: true }),
  });
  if (negMissingInfo.ok || !negMissingInfo.failures.some((f) => f.code === "MISSING_SHELL_INFO")) {
    throw new Error("SELFTEST NEG-MISSING-INFO FAIL");
  }
  const negOob = evaluateEpvClosureGraph({
    em: "em001", variant: "03", managers,
    shellEvents: [{ ...shellEvents[0], shellIdRaw: 99, shellIdText: "99" }],
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain(250, [1, 6, 11]),
    hasEfx: () => ({ ok: true }),
  });
  if (negOob.ok || !negOob.failures.some((f) => f.code === "UNRESOLVED_SHELL_ID")) {
    throw new Error("SELFTEST NEG-OOB FAIL");
  }
  const allowUnres = evaluateEpvClosureGraph({
    em: "em001", variant: "03", managers: new Map(), shellEvents,
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain(250, [1, 6, 11]),
    hasEfx: () => ({ ok: true }),
    allowUnresolvedShells: true,
  });
  if (!allowUnres.ok || !allowUnres.warnings.some((w) => w.code === "MISSING_SHELL_MANAGER")) {
    throw new Error("SELFTEST ALLOW-UNRESOLVED FAIL");
  }

  // 6. Synthetic binary `.motlist.528` fail-closed CLIP+0x24 / VFX [0..-1] / mot+0x30/0x74 / parse error controls
  const clipNames = CE.loadNames("");
  const hitTr = buildSyntheticTrackIR({
    cls: "snow.enemy.EnemyHitAttackTrack",
    keys: [{ field: "_hitDataId", type: 6, start: 10, end: 25, params: [{ frame: 10, kind: 1, value: 10 }] }],
    trailingCells: [{ start: 10, len: 15 }],
  });
  const sndTr = buildSyntheticTrackIR({
    cls: "snow.wwise.WwiseSoundTriggerTracks",
    keys: [{ field: "_TriggerId", type: 7, start: 5, end: 15, params: [{ frame: 5, kind: 1, value: 1 }] }],
  });
  const vfxCleanTr = buildSyntheticTrackIR({
    cls: "via.effect.script.VFXRangeTrack",
    keys: [
      { field: "_EffectId", type: 13, start: 10, end: 25, params: [{ frame: 10, kind: 1, strVal: "50-3" }] },
      { field: "_JointName", type: 13, start: 0, end: -1, params: [] },
    ],
    trailingCells: [{ start: 10, len: 15 }],
  });
  const vfxBadStartTr = buildSyntheticTrackIR({
    cls: "via.effect.script.VFXRangeTrack",
    keys: [
      { field: "_EffectId", type: 13, start: 10, end: 25, params: [{ frame: 10, kind: 1, strVal: "50-3" }] },
      { field: "_JointName", type: 13, start: 10, end: -1, params: [] },
    ],
    trailingCells: [{ start: 10, len: 15 }],
  });
  const donorCatchTr = buildSyntheticTrackIR({
    cls: "snow.enemy.EnemyCatchReleaseTrack",
    keys: [{ field: "_Release", type: 1, start: 0, end: 10, params: [{ frame: 0, kind: 1, value: 1 }] }],
    trailingCells: [{ start: 0, len: 10 }],
  });

  const cleanMl = buildSyntheticMotlist528({
    slots: [{
      slotId: 30001, frames: 60,
      blocks: [
        { cat: 0, frames: 60, trackIRs: [hitTr] },
        { cat: 1, frames: 60, trackIRs: [sndTr] },
        { cat: 2, frames: 60, trackIRs: [vfxCleanTr] },
      ],
    }],
  });
  const aClean = auditMotlistClipContracts(cleanMl, "clean.motlist.528", clipNames, { isOverlayMot: true });
  if (!aClean.ok || aClean.vfxTrackEvents.length !== 1 || aClean.vfxTrackEvents[0].effectId !== "50-3") {
    throw new Error(`SELFTEST CLIP-CLEAN FAIL: ${JSON.stringify(aClean.failures)}`);
  }

  const badMl = buildSyntheticMotlist528({
    slots: [
      { slotId: 12, frames: 60, blocks: [{ cat: 1, frames: 60, trackIRs: [hitTr] }] }, // <30000 overlay cat mismatch
      {
        slotId: 30002, frames: 60,
        payloadClip: { cat: 0, frames: 90, trackIRs: [donorCatchTr] }, // stale payload CLIP
        blocks: [{ cat: 2, frames: 60, trackIRs: [vfxBadStartTr] }], // VFX sentinel start=10,end=-1
      },
    ],
  });
  const aBad = auditMotlistClipContracts(badMl, "bad.motlist.528", clipNames, { isOverlayMot: true });
  if (aBad.ok || aBad.clipCategoryMismatches < 1 || aBad.vfxSentinelCorrupted < 1 || aBad.stalePayloadClips < 1) {
    throw new Error(`SELFTEST CLIP-BAD FAIL: cat=${aBad.clipCategoryMismatches} sent=${aBad.vfxSentinelCorrupted} pay=${aBad.stalePayloadClips}`);
  }
  const aCorrupt = auditMotlistClipContracts(Buffer.from("BAD_MOTLIST_HEADER", "ascii"), "corrupt.motlist.528", clipNames);
  if (aCorrupt.ok || !aCorrupt.failures.some((f) => f.code === "MOTLIST_PARSE_ERROR")) {
    throw new Error("SELFTEST MOTLIST-PARSE-FAIL: expected fail-closed MOTLIST_PARSE_ERROR");
  }

  // 7. Synthetic binary `.rcol.20` (`agj=0x40` round-trip + `_BaseDamage` positive & negative controls)
  const goodRcol = buildSyntheticRcol20({
    agjCount: 2,
    shapeRadius: 1.8,
    rows: [
      { id: 10, name: "Atk_Tail", baseDamage: 65, power: 40 },
      { id: 20, name: "Atk_Bite", baseDamage: 45, power: 30 },
    ],
  });
  const rOk = auditRcolBaseDamage(goodRcol.buf, goodRcol.dump, {
    label: "synth_good.rcol.20",
    requiredIds: [10, 20],
    minBaseDamage: 1,
    maxBaseDamage: 200,
    maxAllowedShapeRadius: 5.0,
  });
  if (!rOk.ok || !rOk.roundTripOk || rOk.agjCount !== 2 || rOk.checkedRows !== 2) {
    throw new Error(`SELFTEST RCOL-POS FAIL: ${JSON.stringify(rOk)}`);
  }

  const badRcol = buildSyntheticRcol20({
    agjCount: 2,
    shapeType: 1,
    shapeRadius: 12.5,
    rows: [
      { id: 10, name: "Atk_Zero", baseDamage: 0, power: 10 },
      { id: 20, name: "Atk_OOB", baseDamage: 999, power: 30 },
    ],
  });
  const rBad = auditRcolBaseDamage(badRcol.buf, badRcol.dump, {
    label: "synth_bad_sphere.rcol.20",
    requiredIds: [10, 20, 99],
    minBaseDamage: 1,
    maxBaseDamage: 200,
    maxAllowedShapeRadius: 5.0,
  });
  const rCodes = new Set(rBad.failures.map((f) => f.code));
  if (rBad.ok || !rCodes.has("RCOL_ZERO_BASE_DAMAGE") || !rCodes.has("RCOL_BASE_DAMAGE_OUT_OF_RANGE") || !rCodes.has("RCOL_MISSING_ROW_ID") || !rCodes.has("RCOL_SHAPE_RADIUS_OOB")) {
    throw new Error(`SELFTEST RCOL-NEG FAIL: got [${[...rCodes].join(",")}]`);
  }

  const badCapRcol = buildSyntheticRcol20({
    agjCount: 1,
    shapeType: 3,
    shapeRadius: 9.5,
    rows: [{ id: 10, name: "Atk_CapOOB", baseDamage: 50, power: 20 }],
  });
  const rBadCap = auditRcolBaseDamage(badCapRcol.buf, badCapRcol.dump, {
    label: "synth_bad_capsule.rcol.20",
    requiredIds: [10],
    minBaseDamage: 1,
    maxBaseDamage: 200,
    maxAllowedShapeRadius: 5.0,
  });
  if (rBadCap.ok || !rBadCap.failures.some((f) => f.code === "RCOL_SHAPE_RADIUS_OOB")) {
    throw new Error(`SELFTEST RCOL-CAP-NEG FAIL: ${JSON.stringify(rBadCap)}`);
  }

  console.log("SELFTEST PASS: shell-epv-closure-gate.mjs (10/10 synthetic controls: POS/NEG EPV Path(a)+Path(b)+EFX, Bank-7000 _NushiShellPacking, VFXRangeTrack CID=50, CLIP+0x24/sentinel/payload/parse fail-closed, .rcol.20 agj=0x40 + _BaseDamage)");
  return true;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const get = (k, d = null) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
  const getAll = (k) => {
    const out = [];
    for (let i = 0; i < args.length - 1; i++) if (args[i] === k) out.push(args[i + 1]);
    return out;
  };
  if (args.includes("--selftest")) {
    runSelftest();
  } else {
    const treeDir = get("--tree");
    const manifestPath = get("--manifest");
    const em = get("--em");
    const variant = get("--v", "04");
    const overlay = get("--overlay");
    const scenePath = get("--scene");
    const vanillaDir = get("--vanilla-dir");
    const rszDumpPath = get("--rsz-dump");
    const rcolPaths = getAll("--rcol");
    const allowUnresolvedShells = args.includes("--allow-unresolved-shells");
    const jsonOut = get("--json");
    if ((!treeDir && !manifestPath) || !em) {
      console.error("Usage: node shell-epv-closure-gate.mjs --selftest | (--tree <dir> | --manifest <json>) --em <emNNN> [--v 04] [--rsz-dump <json>] [--vanilla-dir <dir>] [--scene <scn>] [--overlay <manifest.json>] [--rcol <hit.rcol.20>] [--allow-unresolved-shells] [--json <out>]");
      process.exit(2);
    }
    const res = checkShellEpvClosure({ treeDir, manifestPath, extraOverlayFiles: overlay, em, variant, vanillaDir, scenePath, rszDumpPath, rcolPaths, allowUnresolvedShells });
    console.log(`${res.ok ? "PASS" : "FAIL"} ${res.em} | mot=${res.stats.motlistsScanned ?? 0} prefabs=${res.stats.resolvedPrefabs ?? 0} eff=${res.stats.effectsChecked ?? 0} vfx=${res.stats.vfxTracksTotal ?? 0}(miss=${res.stats.missingVfxTrackCount ?? 0}) | catErr=${res.stats.clipCategoryMismatches ?? 0} sentErr=${res.stats.vfxSentinelCorrupted ?? 0} stalePay=${res.stats.stalePayloadClips ?? 0} parseErr=${res.stats.parseErrors ?? 0} | miss=[${res.uniqueMissingIds.join(",")}]`);
    for (const f of res.failures) console.log(`  [${f.code}] ${f.detail}`);
    if (jsonOut) {
      fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
      fs.writeFileSync(jsonOut, JSON.stringify(res, null, 2) + "\n", "utf8");
    }
    process.exit(res.ok ? 0 : 1);
  }
}
