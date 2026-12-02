#!/usr/bin/env node
// backup-steam-delta.mjs — Delta + SHA-256 CAS hardlink pre-deploy backup & restore tool for Steam MHRS.
//
// Why: Full copies of Steam natives/ + reframework/ before every deploy can consume ~2.0-2.5 GiB per run.
// This tool:
//   1. Backs up ONLY files actually touched by <deploy-set.json> (plus optional --extra relative paths),
//      strictly excluding reframework/data/*_dump|*_probe|*_trace logs.
//   2. Deduplicates identical bytes across generations using filesystem hardlinks into <backup-root>/_cas-sha256/
//      (read-only content-addressed store, completely separate from a plain nlink==1 game tree).
//   3. Writes a full SHA-256 manifest.json per snapshot (including absent paths so restore knows what was new).
//   4. Enforces rolling retention (--keep N, default 2) on mhrs-live-delta-* snapshots + GC of orphan CAS blobs.
//
// Usage:
//   node re-rise/newem/backup-steam-delta.mjs backup --game-dir <dir> --backup-root <dir> --set <deploy-set.json> --name mhrs-live-delta-<tag> [--extra rel1,rel2] [--keep 2]
//   node re-rise/newem/backup-steam-delta.mjs restore --snapshot <snapshot-dir> [--game-dir <dir>] [--dry-run]
//   node re-rise/newem/backup-steam-delta.mjs prune --backup-root <dir> [--keep 2]
//   node re-rise/newem/backup-steam-delta.mjs --selftest
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const DEFAULT_GAME = process.env.MHRS_GAME_DIR || "";
const DEFAULT_BACKUP_ROOT = process.env.MHRS_BACKUP_ROOT || "";
const EXCLUDE_RE = /^reframework\/data\/[^/]*(?:_dump|_probe|_trace)(?:\/|$)/i;

function sha256File(p) {
  const h = crypto.createHash("sha256");
  const fd = fs.openSync(p, "r");
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

function normRel(rel) {
  const r = String(rel || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!r || r.includes("..") || /^[A-Za-z]:/.test(r)) throw new Error(`unsafe rel path: ${rel}`);
  return r;
}

function gameRunning(gameDir) {
  if (process.platform !== "win32") return false;
  const exe = path.resolve(gameDir, "MonsterHunterRise.exe").replace(/'/g, "''");
  const script = `$ErrorActionPreference='Stop'; $p=@(Get-CimInstance Win32_Process -Filter "Name='MonsterHunterRise.exe'"); if (@($p | Where-Object { [string]::IsNullOrWhiteSpace($_.ExecutablePath) }).Count) { 'unknown' } elseif (@($p | Where-Object { $_.ExecutablePath -eq '${exe}' }).Count) { 'yes' } else { 'no' }`;
  const out = execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8", windowsHide: true }).trim();
  if (out !== "yes" && out !== "no") throw new Error(`unknown game process state: ${out}`);
  return out === "yes";
}

function casPath(backupRoot, sha) {
  return path.join(backupRoot, "_cas-sha256", sha.slice(0, 2), sha);
}

function storeInCasAndLink(src, dst, sha, backupRoot) {
  const blob = casPath(backupRoot, sha);
  let deduplicated = false;
  if (fs.existsSync(blob)) {
    deduplicated = true;
  } else {
    fs.mkdirSync(path.dirname(blob), { recursive: true });
    const tmp = `${blob}.${crypto.randomUUID()}.tmp`;
    fs.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
    if (sha256File(tmp) !== sha) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`CAS write readback mismatch for ${src}`);
    }
    try {
      fs.renameSync(tmp, blob);
    } catch {
      fs.rmSync(tmp, { force: true });
      if (!fs.existsSync(blob)) throw new Error(`CAS rename failed for ${blob}`);
    }
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try {
    fs.linkSync(blob, dst);
  } catch {
    fs.copyFileSync(blob, dst);
    deduplicated = false;
  }
  return deduplicated;
}

function walkRelFiles(dir, prefix) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const stack = [[dir, prefix]];
  while (stack.length) {
    const [cur, rel] = stack.pop();
    for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const p = path.join(cur, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) stack.push([p, r]);
      else if (e.isFile()) out.push(normRel(r));
    }
  }
  return out;
}

export function createDeltaBackup({
  gameDir = DEFAULT_GAME,
  backupRoot = DEFAULT_BACKUP_ROOT,
  setPath = null,
  extraRels = [],
  name,
  keep = 2,
  skipProcessCheck = false,
}) {
  if (!gameDir) throw new Error("gameDir is required (pass --game-dir or set MHRS_GAME_DIR)");
  if (!backupRoot) throw new Error("backupRoot is required (pass --backup-root or set MHRS_BACKUP_ROOT)");
  if (!name || !/^mhrs-live-delta-[\w.-]+$/.test(name)) {
    throw new Error(`snapshot name must match mhrs-live-delta-<tag> (got ${name})`);
  }
  if (!skipProcessCheck && gameRunning(gameDir)) {
    throw new Error("MonsterHunterRise.exe is running: refusing backup");
  }
  const snapDir = path.join(backupRoot, name);
  if (fs.existsSync(snapDir)) throw new Error(`snapshot already exists: ${snapDir}`);

  const relSet = new Map();
  if (setPath) {
    const set = JSON.parse(fs.readFileSync(setPath, "utf8"));
    for (const f of set.files ?? []) {
      const r = normRel(f.dst);
      relSet.set(r.toLowerCase(), r);
    }
    for (const r0 of set.remove ?? []) {
      const r = normRel(r0);
      relSet.set(r.toLowerCase(), r);
    }
  }
  for (const ex of extraRels) {
    const r = normRel(ex);
    const full = path.join(gameDir, r);
    if (fs.existsSync(full) && fs.lstatSync(full).isDirectory()) {
      for (const child of walkRelFiles(full, r)) relSet.set(child.toLowerCase(), child);
    } else {
      relSet.set(r.toLowerCase(), r);
    }
  }

  fs.mkdirSync(snapDir, { recursive: true });
  const filesRoot = path.join(snapDir, "files");
  const entries = [];
  let existedCount = 0;
  let absentCount = 0;
  let skippedExcluded = 0;
  let logicalBytes = 0;
  let newCasBytes = 0;
  let dedupCount = 0;

  for (const rel of [...relSet.values()].sort()) {
    if (EXCLUDE_RE.test(rel)) {
      skippedExcluded += 1;
      continue;
    }
    const src = path.join(gameDir, rel);
    if (!fs.existsSync(src)) {
      absentCount += 1;
      entries.push({ rel, existed: false, bytes: 0, sha256: null });
      continue;
    }
    const st = fs.lstatSync(src);
    if (!st.isFile() || st.isSymbolicLink()) continue;
    const sha = sha256File(src);
    const dst = path.join(filesRoot, rel);
    const dedup = storeInCasAndLink(src, dst, sha, backupRoot);
    existedCount += 1;
    logicalBytes += st.size;
    if (dedup) dedupCount += 1;
    else newCasBytes += st.size;
    entries.push({ rel, existed: true, bytes: st.size, sha256: sha, dedup });
  }

  const manifest = {
    version: 1,
    name,
    at: new Date().toISOString(),
    gameDir: path.resolve(gameDir).replace(/\\/g, "/"),
    setPath: setPath ? path.resolve(setPath).replace(/\\/g, "/") : null,
    summary: {
      totalPaths: entries.length,
      existedCount,
      absentCount,
      skippedExcluded,
      dedupCount,
      logicalBytes,
      newCasBytes,
    },
    entries,
  };
  fs.writeFileSync(path.join(snapDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  const pruned = keep > 0 ? pruneDeltaSnapshots({ backupRoot, keep }) : { removedSnapshots: [], removedCasBlobs: 0, freedCasBytes: 0 };
  return { snapDir, manifest, pruned };
}

export function restoreDeltaBackup({ snapshotDir, gameDir = null, dryRun = false, skipProcessCheck = false }) {
  if (!snapshotDir) throw new Error("snapshotDir is required");
  const manPath = path.join(snapshotDir, "manifest.json");
  if (!fs.existsSync(manPath)) throw new Error(`manifest missing: ${manPath}`);
  const man = JSON.parse(fs.readFileSync(manPath, "utf8"));
  const targetGame = gameDir ?? man.gameDir;
  if (!targetGame) throw new Error("gameDir is required (not provided and absent from manifest)");
  if (!dryRun && !skipProcessCheck && gameRunning(targetGame)) {
    throw new Error("MonsterHunterRise.exe is running: refusing restore");
  }
  // Phase 1: Validate every manifest relative path & verify ALL snapshot source SHA-256 digests BEFORE writing any file
  const verified = [];
  for (const e of man.entries) {
    const safeRel = normRel(e.rel);
    const dst = path.join(targetGame, safeRel);
    if (e.existed) {
      const src = path.join(snapshotDir, "files", safeRel);
      if (!fs.existsSync(src)) throw new Error(`snapshot file missing: ${src}`);
      if (sha256File(src) !== e.sha256) throw new Error(`snapshot file corrupt: ${src}`);
      verified.push({ existed: true, src, dst, sha256: e.sha256 });
    } else {
      verified.push({ existed: false, dst });
    }
  }
  // Phase 2: Apply verified restore atomically (always copy so gameDir keeps nlink==1)
  let restored = 0;
  let removedNew = 0;
  for (const item of verified) {
    if (item.existed) {
      if (!dryRun) {
        fs.mkdirSync(path.dirname(item.dst), { recursive: true });
        const tmp = `${item.dst}.${crypto.randomUUID()}.tmp`;
        fs.copyFileSync(item.src, tmp, fs.constants.COPYFILE_EXCL);
        fs.renameSync(tmp, item.dst);
        if (sha256File(item.dst) !== item.sha256) throw new Error(`restore readback mismatch: ${item.dst}`);
      }
      restored += 1;
    } else {
      if (fs.existsSync(item.dst)) {
        if (!dryRun) fs.rmSync(item.dst, { force: true });
        removedNew += 1;
      }
    }
  }
  return { restored, removedNew, dryRun };
}

export function pruneDeltaSnapshots({ backupRoot = DEFAULT_BACKUP_ROOT, keep = 2 }) {
  if (!backupRoot) throw new Error("backupRoot is required (pass --backup-root or set MHRS_BACKUP_ROOT)");
  const minKeep = Math.max(1, Number.isFinite(Number(keep)) ? Math.floor(Number(keep)) : 2);
  if (!fs.existsSync(backupRoot)) return { removedSnapshots: [], removedCasBlobs: 0, freedCasBytes: 0 };
  const snaps = fs.readdirSync(backupRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^mhrs-live-delta-/.test(e.name))
    .map((e) => {
      const dir = path.join(backupRoot, e.name);
      const mp = path.join(dir, "manifest.json");
      const at = fs.existsSync(mp) ? (JSON.parse(fs.readFileSync(mp, "utf8")).at ?? "") : "";
      return { name: e.name, dir, at };
    })
    .sort((a, b) => a.at.localeCompare(b.at) || a.name.localeCompare(b.name));

  const removedSnapshots = [];
  while (snaps.length > minKeep) {
    const old = snaps.shift();
    fs.rmSync(old.dir, { recursive: true, force: true });
    removedSnapshots.push(old.name);
  }

  // GC unreferenced CAS blobs (any blob unreferenced by surviving manifests)
  const casRoot = path.join(backupRoot, "_cas-sha256");
  let removedCasBlobs = 0;
  let freedCasBytes = 0;
  if (fs.existsSync(casRoot)) {
    const referenced = new Set();
    for (const s of snaps) {
      const mp = path.join(s.dir, "manifest.json");
      if (!fs.existsSync(mp)) continue;
      const man = JSON.parse(fs.readFileSync(mp, "utf8"));
      for (const e of man.entries ?? []) if (e.sha256) referenced.add(e.sha256);
    }
    for (const sub of fs.readdirSync(casRoot, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue;
      const subDir = path.join(casRoot, sub.name);
      for (const f of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (!f.isFile()) continue;
        if (!referenced.has(f.name)) {
          const p = path.join(subDir, f.name);
          freedCasBytes += fs.statSync(p).size;
          fs.rmSync(p, { force: true });
          removedCasBlobs += 1;
        }
      }
    }
  }
  return { removedSnapshots, removedCasBlobs, freedCasBytes };
}

export function runSelfTest({ silent = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rise-to-gu-backup-delta-"));
  try {
    const game = path.join(root, "game");
    const bkup = path.join(root, "backups");
    fs.mkdirSync(path.join(game, "natives/stm"), { recursive: true });
    fs.mkdirSync(path.join(game, "reframework/data/foo_dump"), { recursive: true });
    fs.writeFileSync(path.join(game, "natives/stm/a.bin"), "AAA-orig");
    fs.writeFileSync(path.join(game, "natives/stm/b.bin"), "BBB-orig");
    fs.writeFileSync(path.join(game, "reframework/data/foo_dump/huge.log"), "DUMP-IGNORED");
    const setPath = path.join(root, "set.json");
    fs.writeFileSync(setPath, JSON.stringify({
      name: "se-test",
      files: [
        { src: "x", dst: "natives/stm/a.bin" },
        { src: "x", dst: "natives/stm/b.bin" },
        { src: "x", dst: "natives/stm/c_new.bin" },
        { src: "x", dst: "reframework/data/foo_dump/huge.log" },
      ],
    }));

    // Snap 1: stores a.bin + b.bin in CAS, excludes foo_dump, records c_new as absent
    const r1 = createDeltaBackup({ gameDir: game, backupRoot: bkup, setPath, name: "mhrs-live-delta-01", keep: 2, skipProcessCheck: true });
    if (r1.manifest.summary.existedCount !== 2 || r1.manifest.summary.absentCount !== 1 || r1.manifest.summary.skippedExcluded !== 1) {
      throw new Error("T1 summary mismatch: " + JSON.stringify(r1.manifest.summary));
    }
    // Snap 2: identical files -> 100% CAS hardlink deduplicated (newCasBytes === 0!)
    const r2 = createDeltaBackup({ gameDir: game, backupRoot: bkup, setPath, name: "mhrs-live-delta-02", keep: 2, skipProcessCheck: true });
    if (r2.manifest.summary.dedupCount !== 2 || r2.manifest.summary.newCasBytes !== 0) {
      throw new Error("T2 dedup failed: " + JSON.stringify(r2.manifest.summary));
    }
    // Mutate game, Snap 3 -> auto-prunes Snap 1 (keep=2) + GC orphan blob if any
    fs.writeFileSync(path.join(game, "natives/stm/a.bin"), "AAA-mutated");
    fs.writeFileSync(path.join(game, "natives/stm/c_new.bin"), "CCC-new");
    const r3 = createDeltaBackup({ gameDir: game, backupRoot: bkup, setPath, name: "mhrs-live-delta-03", keep: 2, skipProcessCheck: true });
    if (r3.pruned.removedSnapshots.length !== 1 || r3.pruned.removedSnapshots[0] !== "mhrs-live-delta-01") {
      throw new Error("T3 rolling prune failed: " + JSON.stringify(r3.pruned));
    }
    // Restore Snap 2 -> restores a.bin to AAA-orig, deletes c_new.bin, and keeps gameDir nlink===1!
    const res = restoreDeltaBackup({ snapshotDir: r2.snapDir, gameDir: game, skipProcessCheck: true });
    if (res.restored !== 2 || res.removedNew !== 1) throw new Error("T4 restore count mismatch: " + JSON.stringify(res));
    if (fs.readFileSync(path.join(game, "natives/stm/a.bin"), "utf8") !== "AAA-orig") throw new Error("T4 a.bin mismatch");
    if (fs.existsSync(path.join(game, "natives/stm/c_new.bin"))) throw new Error("T4 c_new.bin not deleted");
    if (fs.lstatSync(path.join(game, "natives/stm/a.bin")).nlink !== 1) throw new Error("T4 restored file must have nlink===1");

    // T5 Negative control: path traversal in manifest must be rejected fail-closed
    const badSnap = path.join(bkup, "mhrs-live-delta-bad");
    fs.mkdirSync(badSnap, { recursive: true });
    fs.writeFileSync(path.join(badSnap, "manifest.json"), JSON.stringify({
      version: 1,
      gameDir: game,
      entries: [{ rel: "../escape.txt", existed: false, bytes: 0, sha256: null }],
    }));
    let rejectedTraversal = false;
    try {
      restoreDeltaBackup({ snapshotDir: badSnap, gameDir: game, skipProcessCheck: true });
    } catch (e) {
      if (/unsafe rel path/i.test(e.message)) rejectedTraversal = true;
    }
    if (!rejectedTraversal) throw new Error("T5 path traversal not rejected");

    // T6 Negative control: corrupted snapshot blob must fail BEFORE touching gameDir
    const corruptFile = path.join(r3.snapDir, "files/natives/stm/a.bin");
    fs.unlinkSync(corruptFile);
    fs.writeFileSync(corruptFile, "CORRUPT-BYTES");
    let rejectedCorrupt = false;
    try {
      restoreDeltaBackup({ snapshotDir: r3.snapDir, gameDir: game, skipProcessCheck: true });
    } catch (e) {
      if (/snapshot file corrupt/i.test(e.message)) rejectedCorrupt = true;
    }
    if (!rejectedCorrupt) throw new Error("T6 corrupt snapshot not rejected");
    if (fs.readFileSync(path.join(game, "natives/stm/a.bin"), "utf8") !== "AAA-orig") {
      throw new Error("T6 corrupt restore mutated gameDir!");
    }

    if (!silent) console.log("PASS backup-steam-delta.mjs --selftest (T1-T6 ALL PASS)");
    return { ok: true, tests: 6 };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function parseFlags(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const k = argv[i].slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) { out[k] = next; i++; }
      else out[k] = true;
    } else out._.push(argv[i]);
  }
  return out;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const f = parseFlags(process.argv.slice(2));
  if (f.selftest) {
    runSelfTest();
  } else if (f._[0] === "backup") {
    const extraRels = f.extra ? String(f.extra).split(",").map((s) => s.trim()).filter(Boolean) : [];
    const r = createDeltaBackup({
      gameDir: f["game-dir"] ?? DEFAULT_GAME,
      backupRoot: f["backup-root"] ?? DEFAULT_BACKUP_ROOT,
      setPath: f.set ?? null,
      extraRels,
      name: f.name,
      keep: f.keep !== undefined ? Number(f.keep) : 2,
    });
    console.log(JSON.stringify({ snapDir: r.snapDir, summary: r.manifest.summary, pruned: r.pruned }, null, 2));
  } else if (f._[0] === "restore") {
    const r = restoreDeltaBackup({
      snapshotDir: f.snapshot,
      gameDir: f["game-dir"] ?? null,
      dryRun: !!f["dry-run"],
    });
    console.log(JSON.stringify(r, null, 2));
  } else if (f._[0] === "prune") {
    const r = pruneDeltaSnapshots({
      backupRoot: f["backup-root"] ?? DEFAULT_BACKUP_ROOT,
      keep: f.keep !== undefined ? Number(f.keep) : 2,
    });
    console.log(JSON.stringify(r, null, 2));
  } else {
    console.error("usage: backup-steam-delta.mjs backup --game-dir <dir> --backup-root <dir> --set <json> --name mhrs-live-delta-<tag> [--extra a,b] [--keep 2] | restore --snapshot <dir> | prune --backup-root <dir> --keep 2 | --selftest");
    process.exit(2);
  }
}
