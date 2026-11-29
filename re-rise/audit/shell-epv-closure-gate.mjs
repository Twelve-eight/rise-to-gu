#!/usr/bin/env node
// shell-epv-closure-gate.mjs — Cross-file CLIP -> ShellManager -> PFB -> UserData -> EPVC -> EPVS -> EFX closure gate.
//
// Zero hardcoded paths, zero retail assets, zero external npm dependencies.
//
// Cross-file chain verified (eliminating single-file / unchanged-baseline blindspots):
//   1. Scan `.motlist.528` (overlay + host prefab referenced banks) for `CreateEmShell*Track` events.
//   2. Resolve `ShellManager` in `shellmanager.scn.20` (overlay / `--scene` / `--vanilla-dir`), accounting for
//      direct track managers, configurable species-dispatch overrides, and sibling-manager divergence risks.
//   3. Resolve target shell prefab(s) from `_OriginalShellPacking` + companion impact shells.
//   4. Parse each shell `.pfb.17` -> recursively follow `.user.2` to extract active `(containerID, elementID)` requests.
//   5. Verify `(containerID, elementID)` in Path(b) shell own EPV chain AND Path(a) host prefab EPV chain + `.efx` presence.
//
// Usage:
//   node re-rise/audit/shell-epv-closure-gate.mjs --selftest
//   node re-rise/audit/shell-epv-closure-gate.mjs (--tree <dir> | --manifest <json>) --em <emNNN> [--v 04]
//        [--rsz-dump <rszmhrise.json>] [--vanilla-dir <dir>] [--scene <shellmanager.scn.20>] [--overlay <manifest.json>] [--allow-unresolved-shells] [--json <out>]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseRsz, classLayout } from "../rsz.mjs";
import * as CE from "../clip-edit.mjs";

export const DEFAULT_SPECIES_DISPATCH = [
  {
    trackClass: "snow.enemy.Em001_00_CreateEmShell000Track",
    matchVariant: (v) => v !== "00" && v !== "02",
    targetManager: "snow.shell.Em001_07ShellManager",
    evidence: "species-dispatch override: variant != 00/02 routes to Em001_07ShellManager",
  },
];

// ---------------------------------------------------------------------------
// Self-contained clean-room `.pfb.17` container reader (zero private dependencies)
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

function buildResolver({ treeDir, manifestPath, extraOverlayFiles, scenePath, pakReader }) {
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
      if (f.src && fs.existsSync(f.src)) overlay.set(rel, { abs: f.src, tag: "extra-overlay", rel });
    }
  }
  if (scenePath && fs.existsSync(scenePath)) {
    const scnRel = "natives/stm/scene/shellmanager.scn.20";
    if (!overlay.has(scnRel)) {
      overlay.set(scnRel, { abs: scenePath, tag: "scene-fallback", rel: scnRel });
    }
  }

  for (const [rel, rec] of overlay.entries()) {
    if (rel.endsWith(".motlist.528")) overlayMotlists.push({ rel, abs: rec.abs, tag: rec.tag });
  }

  const readCache = new Map();
  const read = (rel) => {
    const k = normRel(rel);
    if (readCache.has(k)) return readCache.get(k);
    const ov = overlay.get(k);
    if (ov) {
      const val = { buf: fs.readFileSync(ov.abs), source: `${ov.tag}:${ov.abs}`, rel: k };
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
  const idx = prefabs.findIndex((p) => {
    if (!p) return false;
    const base = path.basename(p, ".pfb").toLowerCase();
    return base === cleanName || base.endsWith(`_${cleanName}`) || base.includes(cleanName);
  });
  return { index: idx, label: textVal, isNumeric: false };
}

export function findCompanionShells(manager, shellNum, shellPrefabPath) {
  const out = [];
  if (!manager || !shellPrefabPath) return out;
  const base = path.basename(shellPrefabPath, ".pfb").toLowerCase();
  if (shellNum === "000" && manager.infos.has("001")) {
    const info001 = manager.infos.get("001");
    const stems = [];
    if (base.startsWith("highpower")) stems.push("highpower");
    else if (base.startsWith("dreadpoison")) stems.push("dreadpoison");
    else if (base.startsWith("nushifireball") || base.startsWith("nushi")) stems.push("nushi");
    else if (base === "fireball" || base.startsWith("fireball")) stems.push("fireball");
    else if (base.length >= 5) stems.push(base);
    for (let idx = 0; idx < info001.orig.length; idx++) {
      const p = info001.orig[idx];
      if (!p) continue;
      const pb = path.basename(p, ".pfb").toLowerCase();
      if (stems.some((st) => pb.startsWith(st))) {
        out.push({ shellNum: "001", index: idx, prefab: p, reason: `companion-of-${base}` });
      }
    }
  }
  return out;
}

/**
 * Pure graph closure evaluator operating on parsed/in-memory structures.
 * Enables deterministic zero-asset testing AND drives `checkShellEpvClosure`.
 */
export function evaluateEpvClosureGraph({
  em,
  variant = "04",
  managers,
  shellEvents,
  hostEpvcs = [],
  loadShell,
  loadEpvChain,
  hasEfx,
  speciesDispatch = DEFAULT_SPECIES_DISPATCH,
  allowUnresolvedShells = false,
}) {
  const failures = [];
  const warnings = [];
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

    const packingName = info.orig.length > 0 ? "_OriginalShellPacking" : "_NushiShellPacking";
    const packing = info.orig.length > 0 ? info.orig : info.nushi;
    const idxRes = resolveShellIdToIndex(inv.shellIdRaw, inv.shellIdText, inv.shellIdType, packing);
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
      for (const comp of findCompanionShells(mgr, inv.shellNum, prefab)) {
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
        const sibPack = sibInfo.orig.length > 0 ? sibInfo.orig : sibInfo.nushi;
        const sibPref = (idxRes.index >= 0 && idxRes.index < sibPack.length) ? sibPack[idxRes.index] : null;
        const priPref = (idxRes.index >= 0 && idxRes.index < packing.length) ? packing[idxRes.index] : null;
        if (sibPref && sibPref.toLowerCase() !== (priPref || "").toLowerCase()) {
          const sibShell = loadShell(sibPref);
          const sibMissing = [];
          if (sibShell.ok) {
            const sibChains = sibShell.epvcs.map((p) => loadEpvChain(p));
            for (const req of sibShell.effectRequests) {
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
      failures.push({ code: "MISSING_SHELL_PFB", detail: `${rp.manager} _EmShell${rp.shellNum}[${rp.index}] -> ${sh.error}` });
      continue;
    }
    const shellChains = sh.epvcs.map((p) => loadEpvChain(p));
    const hasOwnEpvc = shellChains.length > 0;

    for (const req of sh.effectRequests) {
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

  const uniqueMissingIds = [...new Set([...missingPathB, ...missingPathA].map((x) => x.effectId))].sort();
  return {
    ok: failures.length === 0,
    em: `${em}_${variant}`,
    hostEpvcs,
    failures,
    warnings,
    uniqueMissingIds,
    missingPathB,
    missingPathA,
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
      missingPathBCount: missingPathB.length,
      missingPathACount: missingPathA.length,
      missingEfxCount: missingEfx.length,
      speciesDispatchRiskCount: speciesDispatchRisks.length,
      unresolvedShellCount: unresolvedShells.length,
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
  const rsz = parseRsz(hit.buf, dump);
  const containers = new Map();
  for (const n of rsz.instances) {
    if (!n || n.className !== "via.effect.script.EPVDataContainer.StandardDataSetting") continue;
    const cid = n.fields?.ID;
    const pref = rsz.instances[n.fields?.Data];
    const epvsPath = pref?.fields?.v1 || null;
    if (typeof cid !== "number" || cid < 0 || !epvsPath) continue;
    const epvsRel = resToNativesRel(epvsPath, "17");
    const epvsHit = resolver.read(epvsRel);
    if (!epvsHit) {
      containers.set(cid, { epvsPath, source: null, elements: new Map(), error: `missing epvs ${epvsRel}` });
      continue;
    }
    const epvsRsz = parseRsz(epvsHit.buf, dump);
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
    const out = { ok: false, error: `missing shell prefab ${rel}`, shellPath: shellResPath, source: null, epvcs: [], effectRequests: [], userFiles: [] };
    shellCache.set(key, out);
    return out;
  }
  const pfbInfo = extractPrefabEpvcPaths(hit.buf, dump);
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
    try {
      const rsz = parseRsz(uh.buf, dump);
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
    } catch {}
  }

  const uniq = [];
  const seenReq = new Set();
  for (const r of effectRequests) {
    const rk = `${r.userRel}|${r.containerID}|${r.elementID}`;
    if (!seenReq.has(rk)) { seenReq.add(rk); uniq.push(r); }
  }
  const out = { ok: true, shellPath: shellResPath, source: hit.source, epvcs: pfbInfo.epvcs, effectRequests: uniq, userFiles };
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
    const resolver = buildResolver({ treeDir, manifestPath, extraOverlayFiles, scenePath, pakReader: retail });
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
        missingEfx: [],
        stats: {},
      };
    }
    const managers = parseShellManagers(scnHit.buf, rszDump);
    const hostPfbRel = `natives/stm/enemy/${em}/${variant}/prefab/${em}_${variant}.pfb.17`;
    const hostHit = resolver.read(hostPfbRel);
    let hostEpvcs = [];
    const hostMotlistRels = new Set();
    if (hostHit) {
      const hp = extractPrefabEpvcPaths(hostHit.buf, rszDump);
      hostEpvcs = hp.epvcs;
      for (const r of hp.outerRes) {
        if (/\.motlist$/i.test(r) && new RegExp(`enemy/${em}/`, "i").test(r)) hostMotlistRels.add(resToNativesRel(r, "528"));
      }
      for (const m of hostHit.buf.toString("utf16le").match(new RegExp(`enemy/${em}/[A-Za-z0-9_/-]+\\.motlist`, "gi")) || []) {
        hostMotlistRels.add(resToNativesRel(m, "528"));
      }
    }

    const allMotRels = new Map();
    for (const m of resolver.overlayMotlists) allMotRels.set(m.rel, "overlay");
    for (const r of hostMotlistRels) if (!allMotRels.has(r)) allMotRels.set(r, "host-pfb");

    const shellEvents = [];
    let motlistsScanned = 0;
    let slotsScanned = 0;
    for (const [motRel] of allMotRels.entries()) {
      const mh = resolver.read(motRel);
      if (!mh) continue;
      let ml;
      try { ml = CE.readMotlist(mh.buf); } catch { continue; }
      motlistsScanned++;
      for (const slot of ml.slots) {
        if (!slot.blockPtr || !slot.clipAddrs?.length) continue;
        slotsScanned++;
        for (const cAddr of slot.clipAddrs) {
          let clip;
          try { clip = CE.decodeClip(mh.buf, clipNames, cAddr, slot.extent); } catch { continue; }
          for (const tr of clip.tracks) {
            if (!tr.cls || !/CreateEmShell/i.test(tr.cls)) continue;
            const tm = tr.cls.match(/Em(\d+)_(\d+)_CreateEmShell(\d+)Track/i);
            const trackEm = tm ? `em${tm[1].padStart(3, "0")}` : em;
            const trackVar = tm ? tm[2].padStart(2, "0") : "00";
            const shellNum = tm ? tm[3].padStart(3, "0") : null;
            const shellIdKey = tr.scalars.find((s) => /^_?ShellID$/i.test(s.key.field) || /ShellType$/i.test(s.key.field));
            if (shellIdKey && shellIdKey.params.length > 0) {
              for (const pv of shellIdKey.params) {
                shellEvents.push({ motlist: motRel, slotId: slot.slotId, trackClass: tr.cls, trackEm, trackVar, shellNum, shellIdRaw: pv.param.value, shellIdText: pv.text, shellIdType: shellIdKey.key.typeId });
              }
            } else {
              shellEvents.push({ motlist: motRel, slotId: slot.slotId, trackClass: tr.cls, trackEm, trackVar, shellNum, shellIdRaw: 0, shellIdText: "0", shellIdType: 6, implicitZero: true });
            }
          }
        }
      }
    }

    const epvCache = new Map();
    const shellCache = new Map();
    const res = evaluateEpvClosureGraph({
      em,
      variant,
      managers,
      shellEvents,
      hostEpvcs,
      loadShell: (p) => extractEffectRequestsFromShellPfb(p, resolver, rszDump, shellCache),
      loadEpvChain: (p) => parseEpvChain(p, resolver, rszDump, epvCache),
      hasEfx: (p) => resolver.hasEfx(p),
      allowUnresolvedShells,
    });
    res.sceneSource = scnHit.source;
    res.stats.motlistsScanned = motlistsScanned;
    res.stats.slotsScanned = slotsScanned;
    return res;
  } finally {
    if (ownsPak) retail.close();
  }
}

// ---------------------------------------------------------------------------
// Clean-room zero-asset selftest (synthetic graph: Path(a), Path(b), EFX, species-dispatch)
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
  ]);

  const shellEvents = [
    {
      motlist: "em001_03_02.motlist.528",
      slotId: 30010,
      trackClass: "snow.enemy.Em001_00_CreateEmShell000Track", // species-dispatch routes variant 03 -> Em001_07ShellManager!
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
  ]);

  const makeEpvChain = (elems) => ({
    ok: true,
    containers: new Map([[250, { elements: new Map(elems.map((id) => [id, { id, efx: [`vfx/efx/em001_250_${id}.efx`] }])) }]]),
  });

  // Positive control: all 3 elements (250-1, 250-6, 250-11) present + EFX present -> PASS
  const pos = evaluateEpvClosureGraph({
    em: "em001",
    variant: "03",
    managers,
    shellEvents,
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain([1, 6, 11]),
    hasEfx: () => ({ ok: true }),
  });
  if (!pos.ok || pos.stats.resolvedPrefabs !== 2 || pos.stats.effectsChecked !== 3) {
    throw new Error(`SELFTEST POS FAIL: ${JSON.stringify(pos)}`);
  }

  // Negative control 1: epvc missing 250-6 and 250-11 -> catches BOTH Path(a) & Path(b)
  const negEpv = evaluateEpvClosureGraph({
    em: "em001",
    variant: "03",
    managers,
    shellEvents,
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain([1]),
    hasEfx: () => ({ ok: true }),
  });
  const miss = negEpv.uniqueMissingIds.join(",");
  if (negEpv.ok || miss !== "250-11,250-6" || negEpv.missingPathA.length !== 2 || negEpv.missingPathB.length !== 2) {
    throw new Error(`SELFTEST NEG-EPV FAIL: miss=${miss} pathA=${negEpv.missingPathA.length} pathB=${negEpv.missingPathB.length}`);
  }

  // Negative control 2: EPV entries exist, but one .efx file is missing -> catches U16_SHELL_EFX_MISSING
  const negEfx = evaluateEpvClosureGraph({
    em: "em001",
    variant: "03",
    managers,
    shellEvents,
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain([1, 6, 11]),
    hasEfx: (efx) => ({ ok: !efx.endsWith("250_11.efx") }),
  });
  if (negEfx.ok || negEfx.missingEfx.length === 0) {
    throw new Error("SELFTEST NEG-EFX FAIL: missing .efx was not caught");
  }

  // Negative control 3: unresolved shell routing (missing ShellManager, missing _EmShellNNNInfo, out-of-bounds _ShellID) -> must FAIL by default
  const negMissingMgr = evaluateEpvClosureGraph({
    em: "em001",
    variant: "03",
    managers: new Map(),
    shellEvents,
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain([1, 6, 11]),
    hasEfx: () => ({ ok: true }),
  });
  if (negMissingMgr.ok || !negMissingMgr.failures.some((f) => f.code === "MISSING_SHELL_MANAGER")) {
    throw new Error(`SELFTEST NEG-MISSING-MGR FAIL: expected FAIL with MISSING_SHELL_MANAGER, got ${JSON.stringify(negMissingMgr.failures)}`);
  }

  const negMissingInfo = evaluateEpvClosureGraph({
    em: "em001",
    variant: "03",
    managers: new Map([["snow.shell.Em001_07ShellManager", { className: "snow.shell.Em001_07ShellManager", infos: new Map() }]]),
    shellEvents,
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain([1, 6, 11]),
    hasEfx: () => ({ ok: true }),
  });
  if (negMissingInfo.ok || !negMissingInfo.failures.some((f) => f.code === "MISSING_SHELL_INFO")) {
    throw new Error(`SELFTEST NEG-MISSING-INFO FAIL: expected FAIL with MISSING_SHELL_INFO, got ${JSON.stringify(negMissingInfo.failures)}`);
  }

  const negOob = evaluateEpvClosureGraph({
    em: "em001",
    variant: "03",
    managers,
    shellEvents: [{ ...shellEvents[0], shellIdRaw: 99, shellIdText: "99" }],
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain([1, 6, 11]),
    hasEfx: () => ({ ok: true }),
  });
  if (negOob.ok || !negOob.failures.some((f) => f.code === "UNRESOLVED_SHELL_ID")) {
    throw new Error(`SELFTEST NEG-OOB FAIL: expected FAIL with UNRESOLVED_SHELL_ID, got ${JSON.stringify(negOob.failures)}`);
  }

  // Explicit opt-in override: allowUnresolvedShells downgrades unresolved routing to warnings
  const allowUnres = evaluateEpvClosureGraph({
    em: "em001",
    variant: "03",
    managers: new Map(),
    shellEvents,
    hostEpvcs: ["vfx/epv_em001/epvc_em001_03.pfb"],
    loadShell: (p) => shellDb.get(p) || { ok: false, error: "missing" },
    loadEpvChain: () => makeEpvChain([1, 6, 11]),
    hasEfx: () => ({ ok: true }),
    allowUnresolvedShells: true,
  });
  if (!allowUnres.ok || !allowUnres.warnings.some((w) => w.code === "MISSING_SHELL_MANAGER")) {
    throw new Error("SELFTEST ALLOW-UNRESOLVED FAIL: expected PASS with warning when allowUnresolvedShells=true");
  }

  console.log("SELFTEST PASS: shell-epv-closure-gate.mjs (6/6 synthetic controls: POS closure, NEG missing Path(a)+Path(b), NEG missing EFX, NEG unresolved manager/info/OOB, allowUnresolvedShells override)");
  return true;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = process.argv.slice(2);
  const get = (k, d = null) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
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
    const allowUnresolvedShells = args.includes("--allow-unresolved-shells");
    const jsonOut = get("--json");
    if ((!treeDir && !manifestPath) || !em) {
      console.error("Usage: node shell-epv-closure-gate.mjs --selftest | (--tree <dir> | --manifest <json>) --em <emNNN> [--v 04] [--rsz-dump <json>] [--vanilla-dir <dir>] [--scene <scn>] [--overlay <manifest.json>] [--allow-unresolved-shells] [--json <out>]");
      process.exit(2);
    }
    const res = checkShellEpvClosure({ treeDir, manifestPath, extraOverlayFiles: overlay, em, variant, vanillaDir, scenePath, rszDumpPath, allowUnresolvedShells });
    console.log(`${res.ok ? "PASS" : "FAIL"} ${res.em} | mot=${res.stats.motlistsScanned ?? 0} prefabs=${res.stats.resolvedPrefabs ?? 0} eff=${res.stats.effectsChecked ?? 0} unresolved=${res.unresolvedShells?.length ?? 0} | miss=[${res.uniqueMissingIds.join(",")}]`);
    for (const f of res.failures) console.log(`  [${f.code}] ${f.detail}`);
    if (jsonOut) {
      fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
      fs.writeFileSync(jsonOut, JSON.stringify(res, null, 2) + "\n", "utf8");
    }
    process.exit(res.ok ? 0 : 1);
  }
}
