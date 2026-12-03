# Changelog / 更新日志

All notable clean-room changes to `rise-to-gu` are documented in this file.

## [1.3.1] — 2026-12-03

### Hardened / 安全加固与修复
- **`re-rise/audit/lua53-ast.mjs`**:
  - Enforced strict Lua 5.3 short-string escape validation: rejects unknown escapes (such as `"\q"`), decimal escapes `> 255`, and out-of-range `\u{...}` codepoints with `LUA_SYNTAX_ERROR` while preserving all valid Lua 5.3 escapes (`\a`, `\b`, `\f`, `\n`, `\r`, `\t`, `\v`, `\\`, `\"`, `\'`, line-continuation `\<newline>`, `\z`, `\xHH`, `\u{H+}`, `\d{1,3}` `<= 255`).
  - Documented parser scope in header: syntax-level Lua 5.3 parser only (no semantic control-flow validation for unresolved `goto` targets, duplicate labels, `break` outside loops, or `...` outside vararg functions).
- **`re-rise/audit/audit-lua-hooks.mjs`**:
  - Made CLI fail-closed with exit code `2` on empty target directories (`AUDIT FAILED: 0 Lua file(s) found in target path(s)`) and missing paths (`AUDIT ERROR: ...`, without uncaught stack traces).
  - Added unified `MemberExpression` (`obj.prop` / `obj:prop`) + constant-string `IndexExpression` (`obj["prop"]`) member extraction and lexical-scope SDK alias tracking (`local sd = sdk`, `local h = sdk.hook` / `sdk["hook"]` / `sd.hook` / `sd["hook"]`, and `ALLOC_METHODS` aliases) respecting inner `local` and parameter shadowing across Rules 1–5.
  - Expanded built-in `--selftest` from 59 to 76 checks (adding adversarial tests for invalid short-string escapes, aliased/bracket-indexed `sdk.hook` / `get_method` / `create_managed_*` bypasses, and lexical shadowing negative controls).
- **`mtf-gu/ctc-sbc.selftest.mjs` & `mtf-gu/gui-mss.selftest.mjs`**:
  - Tracked optional RomFS checks explicitly with `SKIP [RomFS]` when `MHGU_ROMFS` is unset/absent (`9/10 checks passed, 1 skipped`) rather than inflating passed counts.
- **Tests, Packaging & Docs**:
  - Updated `test/audit-6d-selftest.mjs` to assert all 76 Lua AST checks plus CLI exit code `2` on empty temp directories and missing paths.
  - Bumped package version to `1.3.1`, updated `test/run-all.mjs`, `README.md` (updated AST selftest count, syntax-level AST scope note, explicit RomFS skip note, and LF release archive note), and `CHANGELOG.md`.

## [1.3.0] — 2026-12-03

### Added / 新增
- **Lossless CLIP Consumer-Contract Normalizer** (`re-rise/audit/clip-contract-normalize.mjs`):
  - Losslessly partitions mixed-category `.motlist.528` CLIP blocks into 16-byte-aligned `[cat=0 Gameplay, cat=1 Sound, cat=2 VFX]` blocks with exact track/key/param/trailing-cell/28B-record multiset conservation and 4-layer post-write verification (including `motsim` relocation simulation).
  - Repairs corrupted `cat=2` `VFXRangeTrack` empty-subkey `[0..-1]` sentinels and non-zero cell-pad bytes; safely clears stale donor `mot+0x30`/`mot+0x74` payload CLIP headers on `>=30000` custom slots while refusing shared `<30000` payloads (`SHARED_MOT_PAYLOAD_REFUSED`) and non-zero type-44 tables.
  - Exports pure-synthetic fixture builders (`buildSyntheticMotlist528`, `buildSyntheticTrackIR`) and 100% offline `--selftest`.
- **Zero-Dependency Lua 5.3 AST Engine** (`re-rise/audit/lua53-ast.mjs`):
  - Clean-room Lua 5.3 tokenizer and recursive-descent AST parser with 1-based line/column spans, eliminating all external parser dependencies for `audit-lua-hooks.mjs`.
- **Switch `NRO0`/`MOD0` Binary Parser & 4B Stub Safety Auditor** (`mtf-gu/nro.mjs` + `mtf-gu/nro.selftest.mjs`):
  - Clean-room Switch ARM32 `NRO0`/`MOD0` + ELF32 `PT_DYNAMIC` parser, whitelist inspector, 4-byte `bx lr`/tail-thunk/PC-relative relocation auditor, and 22 synthetic unit tests (`T1.01`–`T1.22`).
- **ARM32 Static Indexer & Statistical Lower-Bound Helper** (`mtf-gu/arm32-static-index.mjs` + `mtf-gu/arm32-static-index.selftest.mjs`):
  - Clean-room Clopper-Pearson 95% lower-bound estimator, PIC GOT/vtable/tail-branch scanner, jump-table decoder, and `MtPropertyList` extractor.
- **Standalone Clean-Room Utilities** (`re-rise/newem/`):
  - `quest-text-wrap.mjs`: CJK/Latin quest description line wrapper honoring display width, punctuation rules, and built-in `--selftest`.
  - `backup-steam-delta.mjs`: SHA-256 content-addressed hardlink delta backup, restore, and prune CLI with zero hardcoded host paths and `os.tmpdir()` self-test (`T1`–`T6`).

### Upgraded / 升级加固
- **`re-rise/vendor/rcol.mjs`**: Updated `agj` (auto-generate joint) entry stride from `8 B` to `0x40 B` (preserving full 56-byte `rest` payload across `readRcol`/`writeRcol` round-trips) and removed the erroneous `version < 2` rejection (offset `+0x04` stores `numGroups` in `.rcol.20`).
- **`re-rise/audit/audit-lua-hooks.mjs`**: Upgraded to full AST call-graph analysis, forward-referenced `local` function resolution, strict `sdk.create_managed_string(...):add_ref_permanent()` lifetime dataflow checking, fail-closed `LUA_SYNTAX_ERROR`, and a 59-case adversarial self-test suite.
- **`re-rise/audit/kinematics-lbs-audit.mjs`**: Upgraded to full-frame `step=1` sampling, unrounded `WorldCogY` C1/C2/2–4f reversal-spike derivatives, `median(FootY)`, `rootY.{start,end,min,max}`, `seamAng`/`seamY` inter-phase continuity (`<=25°` hard-cut / `<=45°` blend), wing/wing-membrane LBS chain + frozen auxiliary-bone audit, and stricter aerial ground-clipping thresholds.
- **`re-rise/audit/shell-epv-closure-gate.mjs`**: Added fail-closed `CLIP+0x24` `0/1/2` verification across all overlay slots, `VFXRangeTrack` `[0..-1]` sentinel and CID `{0, 50, 500}` closure checks, `mot+0x30`/`0x74` stale donor payload CLIP detection, Bank-7000 `_NushiShellPacking` routing (`resolvePackingAndIndex`), fail-closed RSZ/PFB/EPV/USER parse guards, and `.rcol.20` container round-trip + `_BaseDamage` / `_Power` / shape-radius validation (`auditRcolBaseDamage`).
- **`re-rise/audit/hitbox-reconcile.mjs`**: Added multi-block `readHitTracks` scanning (fail-closed `CLIP_READ_ERROR`), optional AI-reachable FSM pruning (`computeAiReachableFsmStates`), and ARM32 call-graph checks `H0a` (`DEAD_GU_MOTION_ZERO_CALLS` / `INCOMPLETE_ARMS_TSV` with bank-completeness & cross-species copy guards) and `H0b` (`DERIVED_FOLLOWUP_IN_PHASE00` checked even when `riseTracks=[]`).
- **Tests & Docs**: Expanded `test/run-all.mjs` to 12 offline zero-asset suites, tightened `test/audit-6d-selftest.mjs` clean-room path/hygiene scanner across `.mjs`/`.json`/`.md`, and updated bilingual `README.md` + `docs/6D-AUDIT-AND-LUA-HARNESS.md` (covering REFramework multi-quest lifecycle conservation, `CLIP+0x24` normalization, Stage anti-stripe rendering invariants, and Switch `NRO0`/ARM32 indexing).

## [1.2.0] — 2026-11-28

### Added & Upgraded
- Added the **6-Dimension Offline Audit & Verification Suite** (`re-rise/audit/`): `chain48.mjs`, `kinematics-lbs-audit.mjs`, `shell-epv-closure-gate.mjs`, `hitbox-reconcile.mjs`, and `audit-lua-hooks.mjs`, plus [docs/6D-AUDIT-AND-LUA-HARNESS.md](docs/6D-AUDIT-AND-LUA-HARNESS.md) and `test/audit-6d-selftest.mjs`.
- Upgraded `re-rise/clip-edit.mjs` (`tbl+8` trailing cell-pad boundary & `clearSlotEvents`), `re-rise/clip-track-add.mjs`, `re-rise/port/retarget-x.mjs` (`rootYawIntegrate` & bone-length-preserving 3D FK `tailFloorClamp`), and `re-rise/stage/` utilities (`mcol-oracle.mjs`, `mdf2-clone.mjs`, `ainvm-gen.mjs`, `stage-mesh-multi.mjs`).

## [1.0.0] — 2026-11-15

### Added
- Initial clean-room MIT bidirectional MHGU (MT Framework) ↔ MHRS (RE Engine) format and conversion toolkit (`mtf-gu/` & `re-rise/`), cross-engine symmetry documentation ([docs/CROSS-ENGINE-SYMMETRY-MTF-RE.md](docs/CROSS-ENGINE-SYMMETRY-MTF-RE.md), [docs/CLOTH-CHAIN-AND-STAGE-COLLISION.md](docs/CLOTH-CHAIN-AND-STAGE-COLLISION.md)), and offline synthetic test suites (`test/run-all.mjs`).
