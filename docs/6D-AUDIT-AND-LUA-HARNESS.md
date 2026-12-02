# 6-Dimension Offline Audit Suite, CLIP Normalization, Lua 5.3 Lifecycle & Stage Rendering Invariants

> Clean-room engineering specification for offline quality verification of independent RE Engine content mods and MT Framework static binaries (`rise-to-gu` v1.3.0).

## 1. Motivation: Eliminating Single-File & Unchanged-Baseline Blindspots

Comparing a mod artifact byte-for-byte against an earlier baseline only proves that no *new* regression was introduced; it never proves that existing assets are free of cross-file closure defects, CLIP block-category corruption, skinned-mesh floor/wing-membrane clipping, kinematic timing errors, or multi-quest runtime leaks.

The `re-rise/audit/` and `mtf-gu/` verification suites implement **orthogonal offline verification dimensions** that run with zero external npm dependencies and zero retail game assets in `--selftest` mode:

| Dim | Module | What It Verifies Offline | Failure Mode Caught |
|---|---|---|---|
| **D1** | [`re-rise/audit/shell-epv-closure-gate.mjs`](../re-rise/audit/shell-epv-closure-gate.mjs) + [`re-rise/audit/clip-contract-normalize.mjs`](../re-rise/audit/clip-contract-normalize.mjs) + [`re-rise/vendor/rcol.mjs`](../re-rise/vendor/rcol.mjs) | `CLIP+0x24` `0/1/2` category hygiene, `VFXRangeTrack` `[0..-1]` sentinels & CID `{0,50,500}`, `mot+0x30/0x74` donor payload detachment, Bank-7000 `_NushiShellPacking` → `.pfb.17` → `.user.2` → `EPVC` → `EPVS` → `.efx` closure, and `.rcol.20` (`agj=0x40`) round-trip + `_BaseDamage` bounds | Silent track suppression from mixed `cat=1` blocks, stuck/missing VFX, donor payload `EnemyCatchReleaseTrack` bleed-through, missing `(containerID, elementID)` on Path(a)/Path(b), missing `.efx`, corrupt RSZ/USER payloads, or zero/OOB `.rcol.20` damage rows |
| **D2** | [`re-rise/audit/kinematics-lbs-audit.mjs`](../re-rise/audit/kinematics-lbs-audit.mjs) + [`re-rise/audit/chain48.mjs`](../re-rise/audit/chain48.mjs) | Full-frame (`step=1`) FK + 8-weight multi-bone LBS on 26-direction convex-envelope vertices + wing/wing-membrane LBS chain audit + `.chain.48` `112 B` Group stride & explicit `settingID @ +0x18` gravity | Tail/appendage or aerial floor clipping (`y < -0.30 m` / aerial `-0.50 m` / `footY.min < -0.15 m`), frozen auxiliary wing/film bone fold-back distortion, downward chain gravity (`gy < -0.1`, `modelColCount == 0`), off-by-one setting patches when `settingID` skips values |
| **D3** | [`re-rise/audit/kinematics-lbs-audit.mjs`](../re-rise/audit/kinematics-lbs-audit.mjs) | Ground-contact Foot Skate (`median(FootY)` & `FootY < 0.25 m`, cumulative slide `> 1.5 m` or step `> 0.20 m/f`), unrounded `WorldCogY` C1/C2/2–4f reversal spikes, `rootY.{start,end,min,max}`, inter-phase `seamAng` (`<=25°` hard-cut / `<=45°` blend) & `seamY`, shared-slot displacement drift | Ice-skating turn animations, single-frame `WorldCogY` vertical pops, inter-phase rotation snaps, momentum truncation, and mid-air landing teleports |
| **D4** | [`re-rise/audit/hitbox-reconcile.mjs`](../re-rise/audit/hitbox-reconcile.mjs) | Multi-block CLIP `EnemyHitAttackTrack` scan + ARM32 call-graph (`H0a`/`H0b`) + kinematics peak/settle profiling (`H1`–`H4`) + optional AI-reachable FSM pruning & reference TSV | Zero-call dead motions (`H0a`), tail-call/dynamic-reg derived follow-ups exposed in `Phase00` even with `tracks=[]` (`H0b`), spurious `Phase00` hitboxes (`H1`), premature windup (`H2`), lingering recovery (`H3`), zero-windup/blanket windows (`H4`) |
| **D5** | [`re-rise/audit/audit-lua-hooks.mjs`](../re-rise/audit/audit-lua-hooks.mjs) + [`re-rise/audit/lua53-ast.mjs`](../re-rise/audit/lua53-ast.mjs) | Zero-dependency Lua 5.3 AST call-graph, forward-referenced `local` functions, managed-string lifetime dataflow, fail-closed `LUA_SYNTAX_ERROR` | Silent hook failures (`sdk.hook(...) == nil`), raw `retval:call(...)` without `sdk.to_managed_object(retval)`, single-overload `get_method("makeQuestList_Normal")`, unpinned `sdk.create_managed_string(...)` missing `:add_ref_permanent()` |
| **D6** | Lua 5.3 Lifecycle Harness (§4) + Stage Anti-Stripe Rendering Invariants (§5) + Switch `NRO0`/ARM32 Static Indexing (§6) | Multi-quest `via.Prefab` reuse & 1:1 resource conservation; Stage lighting/floor/shadow/material closure; Switch `NRO0`/`MOD0` 4B stub safety & ARM32 PIC/vtable indexing | Active-scene unload UAF crashes, unbounded multi-entity shell preload leaks, Stage Z-fighting/shadow-acne stripes, unsafe 4B hook overwrites |

---

## 2. Lossless `.motlist.528` CLIP Consumer-Contract Normalization (`CLIP+0x24`)

RE Engine dispatches `.motlist.528` CLIP blocks by the category word at `block+0x24`:
- **`cat = 0` (Gameplay)**: `EnemyHitAttackTrack`, `CreateEmShell*`, `EnemyRefreshTargetPosTrack`, `EnemyTurnTarget*`, and general gameplay tracks.
- **`cat = 1` (Sound)**: `snow.wwise.*`, `*Sound*TriggerTracks` (`C = 0` trailing entries).
- **`cat = 2` (VFX)**: `via.effect.script.VFXRangeTrack`, `via.effect.*`.

### Mandatory Invariants Enforced by `clip-contract-normalize.mjs` & `shell-epv-closure-gate.mjs`

1. **Pure Category Partitioning**: Mixed-category blocks (e.g., Gameplay or VFX tracks inserted into a `cat=1` Sound block) are silently ignored or mis-evaluated by the runtime consumer. `normalizeMotlistClipContracts()` losslessly partitions all tracks by category and re-emits clean 16-byte-aligned `[cat=0, cat=1, cat=2]` blocks with exact Layer-2 multiset conservation of tracks, keys, params (including `typeId=12` C8 ASCII and `typeId=13` UTF-16 strings), trailing cells, and 28-byte records.
2. **`VFXRangeTrack` Empty-Subkey Sentinel `[0..-1]`**: On custom slots (`slotId >= 30000`), every empty non-`_EffectId` subkey inside a `cat=2` `VFXRangeTrack` MUST carry `(start = 0.0, end = -1.0)`. Non-zero trailing cell-pad bytes between `cellsEnd` and 16-byte-aligned 28-byte records are also zeroed cleanly.
3. **Custom-Slot Donor Payload CLIP Detachment (`mot+0x30` / `mot+0x74`)**: Custom `>=30000` slots own their tail CLIP array (`rec+0x00`); any residual embedded donor payload CLIP (`mot+0x74 > 0` or `mot+0x30 != 0`) risks injecting unintended donor tracks (such as `EnemyCatchReleaseTrack` or `EnemyDisableTwoLegFootIKTrack`). The normalizer zeroes `mot+0x30` and `mot+0x74` **only** when the `mot ` blob is unshared with any `<30000` or non-target slot (otherwise fails closed with `SHARED_MOT_PAYLOAD_REFUSED`).
4. **4-Layer Post-Write Verification**: Every normalized output must pass (1) strict `CTA.parseClipStrict`, (2) exact Layer-2 track/key/param/cell multiset equality, (3) byte-identical preservation of all untouched slot records, and (4) full in-memory load-time pointer relocation simulation via [`re-rise/newem/motsim.mjs`](../re-rise/newem/motsim.mjs), plus idempotency (`pass2.changed === false`).

---

## 3. Surgical `.chain.48` Gravity & `.rcol.20` (`agj=0x40`) Contracts

### 3.1 `.chain.48` Group & Setting Lookup
1. **Group Stride**: Each Group record is **112 bytes (`0x70`)** starting at `u64@0x28` (`+0x10` `settingID`, `+0x14` `nodeCount`, `+0x18` terminal bone UTF-16LE Murmur3-32 hash).
2. **Setting Table Lookup**: Each Setting record is **168 bytes (`0xA8`)** starting at `u64@0x38` (`+0x18` explicit `settingID`, `+0x20/+0x24/+0x28` `(gx, gy, gz)`).
3. **Mandatory Rule**: Always map `Group.settingID -> Setting` by matching `Setting.id @ +0x18`, **never** by array index (IDs may skip values such as `[0, 1, 2, 4, 5, 6]`). Assert `changedBytes === 4 * patchedSettingCount`.

### 3.2 `.rcol.20` Container Stride & Base-Damage Gate
- In MHRS `.rcol.20`, header `+0x04` stores `numGroups` (can be `1`, so readers must not reject `version < 2`), and each Auto-Generate Joint (`agj`) entry is **`0x40` bytes** (`u64 strOff` + `56 B` hash/parent/TRS payload). [`re-rise/vendor/rcol.mjs`](../re-rise/vendor/rcol.mjs) preserves all 56 payload bytes verbatim across `readRcol` / `writeRcol`.
- `auditRcolBaseDamage()` in [`re-rise/audit/shell-epv-closure-gate.mjs`](../re-rise/audit/shell-epv-closure-gate.mjs) verifies byte-identical container round-trip, required T1 request-set IDs, `_BaseDamage` / `_Power` bounds (catching zero-damage or corrupt out-of-range rows), and collider shape radius caps.

---

## 4. REFramework Multi-Quest Lifecycle & Managed-String Conservation

Independent content-mod Lua scripts running under REFramework face three critical cross-quest runtime hazards that syntax checks alone cannot catch:

1. **Unpinned Managed Strings (GC Use-After-Free)**: Strings created with `sdk.create_managed_string(...)` and cached in Lua tables or passed into persistent engine fields MUST be pinned via `:add_ref_permanent()` (verified statically across AST call graphs & forward-referenced local functions by [`re-rise/audit/audit-lua-hooks.mjs`](../re-rise/audit/audit-lua-hooks.mjs)). Without permanent pinning, GC collection across quest transitions or UI redraws corrupts the referenced string memory.
2. **Premature Active-Scene Unload vs `via.Prefab` Single-Instance Reuse**: `QuestManager.onQuestReturn()` and `notifyReset()` fire **~12 seconds before** scene teardown while boss entities are still active (`getBossEnemyCount() > 0` or `isActiveQuest() == true`). Unloading custom prefabs inside those hooks causes use-after-free crashes; instead, gate unloads on scene exit and reuse registered `via.Prefab` entries across consecutive quests rather than re-instantiating duplicate holders per quest.
3. **Unbounded Multi-Entity Shell Preload Leak**: Eagerly calling `requestLoadShellPrefabs` for all configured custom entity indices whenever *any* enemy loads leaks shell allocations for absent entities that the host engine never unloads.

### 4.1 Conservation Invariants (3-Quest Simulation)

An offline Lua 5.3 test harness simulates **3 consecutive quests** with varied exit paths (`onQuestReturn` + `notifyReset` + premature `questCancel` -> `+12s` scene exit -> `questEnd` / `unloadAllEnemyPrefab`) and asserts:
- `active_boss_unloads === 0`: zero `unloadEnemyPrefabIndex` calls while `boss_count > 0` or `active_quest == true`.
- `standby_while_active === true` on every quest prior to scene teardown.
- `absent_shell_calls === 0` and `absent_shell_loaded === 0`: custom indices absent from the quest receive zero `requestLoadShellPrefabs` calls.
- `prefab_loads[i] === prefab_unloads[i]` and `shell_loads[i] === shell_unloads[i]` across all 3 quests (`net_prefabs === 0`, `net_shells === 0`, `double_unloads === 0`).

### 4.2 Reusable Lua 5.3 Mock Skeleton (Clean-Room Template)

```lua
-- Minimal REFramework lifecycle harness skeleton for offline Lua 5.3 verification.
-- Mocked globals: sdk, re, json, log, thread, imgui, plus deterministic os.clock().
local function create_lifecycle_harness(entities, base_slot_count)
  local clock_now = 100.0
  local hooks = {}
  local active_quest, boss_count = false, 0
  local prefab_standby = {}
  local counters = {
    prefab_loads = {}, prefab_unloads = {},
    shell_loads = {}, shell_unloads = {},
    shell_req_calls = {}, active_boss_unloads = 0, double_unloads = 0,
  }
  for i = 0, base_slot_count + #entities - 1 do prefab_standby[i] = false end

  local function inc(t, k) t[k] = (t[k] or 0) + 1 end
  local function invoke(key, args, body)
    local list = hooks[key] or {}
    local skip = false
    for _, h in ipairs(list) do
      if h.pre and h.pre(args) == "SKIP_ORIGINAL" then skip = true end
    end
    local ret = (not skip and body) and body(args) or nil
    for i = #list, 1, -1 do
      if list[i].post then ret = list[i].post(ret) end
    end
    return ret
  end

  local function unload_index(idx)
    if boss_count > 0 or active_quest then
      counters.active_boss_unloads = counters.active_boss_unloads + 1
    end
    if not prefab_standby[idx] then
      counters.double_unloads = counters.double_unloads + 1
    end
    prefab_standby[idx] = false
    inc(counters.prefab_unloads, idx)
    inc(counters.shell_unloads, idx)
  end

  local function assert_conservation(present_idx, expected_quests)
    assert(counters.active_boss_unloads == 0, "active-boss unload detected")
    assert(counters.double_unloads == 0, "double unload detected")
    local net_p, net_s = 0, 0
    for _, e in ipairs(entities) do
      local pl = counters.prefab_loads[e.index] or 0
      local pu = counters.prefab_unloads[e.index] or 0
      local sl = counters.shell_loads[e.index] or 0
      local su = counters.shell_unloads[e.index] or 0
      net_p = net_p + (pl - pu)
      net_s = net_s + (sl - su)
      if e.index ~= present_idx then
        assert((counters.shell_req_calls[e.index] or 0) == 0, "absent entity shell preload leak")
      end
    end
    assert(counters.prefab_loads[present_idx] == expected_quests, "prefab load count mismatch")
    assert(net_p == 0 and net_s == 0, "resource conservation violated")
  end

  return {
    hooks = hooks, counters = counters, invoke = invoke,
    unload_index = unload_index, assert_conservation = assert_conservation,
    advance_clock = function(dt) clock_now = clock_now + dt end,
    set_quest_state = function(active, bosses) active_quest = active; boss_count = bosses end,
  }
end
```

### 4.3 Mandatory Mutation Negative Controls

Always pair the passing 3-quest run with two automated source-level mutants derived from the target script:
- **Mutant N1 (Active-Scene Unload Regression)**: Inject an immediate unload call inside `onQuestReturn` / `notifyReset` and assert the harness **fails** with `active_boss_unloads > 0`.
- **Mutant N2 (Eager Burst Preload Regression)**: Inject an eager loop over all custom entity indices inside `requestLoadShellPrefabs` and assert the harness **fails** with `absent_shell_calls > 0` and `net_shells > 0`.

---

## 5. Custom Stage Anti-Stripe Rendering & Scene Closure Invariants

When constructing custom RE Engine stages (`re-rise/stage/`), visual striping, Z-fighting bands, and shadow-acne moire stem from four coupled scene/mesh invariants that must all be verified offline before live testing:

1. **Single Primary `DirectionalLight` with Shadow-Bias Hygiene**: Keep exactly one shadow-casting primary `via.render.DirectionalLight` active in the stage scene with non-zero cascade/depth bias parameters (`v24 = 3`, `v25 >= 0.01`, `v26 >= 0.1`); overlapping shadow-casting directional lights or near-zero depth bias produce dense diagonal shadow-acne stripes across flat arena terrain.
2. **Coplanar Opposite-Winding Floor Deduplication (`dedupHorizFloor`)**: Source stage meshes often contain paired double-sided horizontal floor triangles (`|ny| > 0.45`, opposite vertex winding `revTwinFloor` at identical `XYZ`). Keeping both faces in a single RE Engine `.mesh` causes severe depth-buffer Z-fighting and striped shadow self-occlusion; deduplicate downward-facing twins while preserving upward-facing floor surfaces (`ny > 0.45`).
3. **Bounded `v52` Shadow OBB Enclosing `.ainvm.14 + stagepoint`**: Size the scene's shadow-cascade bounding volume (`v52` OBB) tightly around the playable `.ainvm.14` navmesh and `stagepoint` coordinate envelope (avoiding oversized world-scale boxes that stretch shadow-map texels into parallel stair-stepped stripes).
4. **Material Alpha, Texture & Scene GUID Closure**:
   - Classify translucent vs alpha-test foliage/decals explicitly from `MRL v34` material flags before cloning `.mdf2.23` templates (`re-rise/stage/mdf2-clone.mjs`).
   - Verify 100% `.mdf2.23 -> .tex.28` texture closure (zero missing albedo/normal/ATOS bindings) and clean `m41` scene-folder GUID decoupling so cloned stage folders never collide with vanilla map entries.
   - Align Track-B `EnemyManagerMapUserData` area/spawn entries with the generated `.ainvm.14` walkable islands and dual-layer `.mcol.13020` (`tcBoss` inner player boundary + outer monster containment wall, verified via [`re-rise/stage/mcol-oracle.mjs`](../re-rise/stage/mcol-oracle.mjs)).

---

## 6. Switch `NRO0`/`MOD0` & ARM32 Static Indexing (`mtf-gu/`)

To support zero-guesswork offline verification of MT Framework motion tables and binary hooks without retail blobs in the repository:

- **[`mtf-gu/nro.mjs`](../mtf-gu/nro.mjs)** (+ [`mtf-gu/nro.selftest.mjs`](../mtf-gu/nro.selftest.mjs), 22 synthetic tests): Parses Nintendo Switch ARM32 `NRO0` headers, `MOD0` dynamic-link headers, and ELF32 `PT_DYNAMIC` tables (`DT_HASH`, `DT_SYMTAB`, `DT_STRTAB`, `DT_REL`/`DT_JMPREL`), inspects symbol whitelists, and audits 4-byte `bx lr` / tail-thunk / PC-relative instruction & vtable-slot safety before any binary hook is authored.
- **[`mtf-gu/arm32-static-index.mjs`](../mtf-gu/arm32-static-index.mjs)** (+ [`mtf-gu/arm32-static-index.selftest.mjs`](../mtf-gu/arm32-static-index.selftest.mjs)): Provides clean-room Clopper-Pearson 95% lower-bound confidence calculation, PIC GOT/vtable/tail-branch scanning, ARM32 jump-table decoding, and `MtPropertyList` extraction. Its output call-graph TSV feeds directly into [`re-rise/audit/hitbox-reconcile.mjs`](../re-rise/audit/hitbox-reconcile.mjs) (`--gu-arms-tsv`) to enforce `H0a` (`DEAD_GU_MOTION_ZERO_CALLS`) and `H0b` (`DERIVED_FOLLOWUP_IN_PHASE00`).
