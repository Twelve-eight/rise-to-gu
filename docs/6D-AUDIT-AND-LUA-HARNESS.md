# 6-Dimension Offline Audit Suite & Lua 5.3 Lifecycle Verification Harness

> Clean-room engineering specification for offline quality verification of independent RE Engine content mods (`rise-to-gu` v1.2.0).

## 1. Motivation: Eliminating Single-File & Unchanged-Baseline Blindspots

Comparing a mod artifact byte-for-byte against an earlier baseline only proves that no *new* regression was introduced; it never proves that existing assets are free of cross-file closure defects, skinned-mesh floor clipping, kinematic timing errors, or multi-quest runtime leaks.

The `re-rise/audit/` suite implements **6 orthogonal offline verification dimensions** that run with zero external npm dependencies and zero retail game assets in `--selftest` mode:

| Dim | Module | What It Verifies Offline | Failure Mode Caught |
|---|---|---|---|
| **D1** | [`re-rise/audit/shell-epv-closure-gate.mjs`](../re-rise/audit/shell-epv-closure-gate.mjs) | `CLIP CreateEmShell*Track -> ShellManager -> .pfb.17 -> .user.2 -> EPVC -> EPVS -> .efx` | Invisible projectile/impact VFX caused by missing `(containerID, elementID)` on Path(a) host EPV, Path(b) shell EPV, missing `.efx`, or species-dispatch routing divergence |
| **D2** | [`re-rise/audit/kinematics-lbs-audit.mjs`](../re-rise/audit/kinematics-lbs-audit.mjs) + [`re-rise/audit/chain48.mjs`](../re-rise/audit/chain48.mjs) | Full FK + 8-weight multi-bone Linear Blend Skinning on 26-direction convex-envelope vertices + `.chain.48` `112 B` Group stride & explicit `settingID @ +0x18` gravity | Tail-club / appendage mesh clipping below `y < -0.30 m` even when bone centers stay `> 0`; downward chain gravity (`gy < -0.1`, `modelColCount == 0`); off-by-one setting patches when `settingID` skips numbers (e.g. `[0,1,2,4,5,6]`) |
| **D3** | [`re-rise/audit/kinematics-lbs-audit.mjs`](../re-rise/audit/kinematics-lbs-audit.mjs) | Ground-contact Foot Skate (`FootY < 0.25 m`, cumulative slide `> 1.5 m` or step `> 0.20 m/f`) + Shared-slot Root/Cog displacement & end-10-frame teleport check | Ice-skating turn animations, direction reversals, momentum truncation, and mid-air landing teleports |
| **D4** | [`re-rise/audit/hitbox-reconcile.mjs`](../re-rise/audit/hitbox-reconcile.mjs) | Kinematics strike peak/settle profiling vs CLIP `EnemyHitAttackTrack` windows and optional reference timing TSV | Spurious `Phase00` prep-phase hitboxes (`H1`), premature windup / rear-up hitboxes (`H2`), lingering recovery hitboxes (`H3`), zero-windup or blanket hitboxes (`H4`) |
| **D5** | [`re-rise/audit/audit-lua-hooks.mjs`](../re-rise/audit/audit-lua-hooks.mjs) | Static AST/regex audit of REFramework Lua hook scripts | Silent hook failures: checking `sdk.hook(...) == nil`, raw `retval:call(...)` without `sdk.to_managed_object(retval)`, single-overload `get_method("makeQuestList_Normal")` |
| **D6** | Lua 5.3 Lifecycle Harness (template below) | Multi-quest reset timing & 1:1 resource conservation under a mocked REFramework runtime | Active-scene prefab unload crashes during quest return countdown; eager multi-entity shell preload leaks across consecutive quests |

---

## 2. Surgical `.chain.48` Gravity Repair Contract

When auditing or patching RE Engine `.chain.48` physics containers:

1. **Group Stride**: Each Group record is **112 bytes (`0x70`)** starting at `u64@0x28`:
   - `+0x10` (`u32`): `settingID`
   - `+0x14` (`u8`): `nodeCount`
   - `+0x18` (`u32`): terminal bone UTF-16LE Murmur3-32 hash (seed `0xFFFFFFFF`)
2. **Setting Table Lookup**: Each Setting record is **168 bytes (`0xA8`)** starting at `u64@0x38`:
   - `+0x18` (`u32`): explicit `settingID` (may skip values, e.g. `[0, 1, 2, 4, 5, 6]`)
   - `+0x20 / +0x24 / +0x28` (`f32`): gravity `(gx, gy, gz)`
3. **Mandatory Rule**: Always map `Group.settingID -> Setting` by matching `Setting.id @ +0x18`, **never** by array index. Use `patchChain48Gravity(buf, { tailOnly: true, gy: 0.0 })` and assert `changedBytes === 4 * patchedSettingCount` so unrelated limb/wing settings remain byte-identical.

---

## 3. Lua 5.3 Multi-Quest Lifecycle & Resource-Conservation Harness

Independent content-mod injector scripts running under REFramework hook engine lifecycle callbacks (`EnemyManager`, `ShellOwnerManager`, `QuestManager`). Two subtle engine-timing failure modes cannot be caught by syntax checks alone:

1. **Premature Active-Scene Unload**: `QuestManager.onQuestReturn()` and `notifyReset()` fire **~12 seconds before** scene teardown while boss entities are still active (`getBossEnemyCount() > 0` or `isActiveQuest() == true`). Unloading custom prefabs inside those hooks causes use-after-free crashes when the engine ticks the active monster.
2. **Unbounded Multi-Entity Shell Preload Leak**: Eagerly registering and calling `requestLoadShellPrefabs` for all configured custom entity indices when *any* enemy loads leaks shell allocations for absent entities that the host engine never unloads.

### 3.1 Conservation Invariants (3-Quest Simulation)

An offline Lua 5.3 test harness (executable under `lua5.3` or a JS Lua 5.3 VM such as Fengari) simulates **3 consecutive quests** with varied exit paths:
- Quest 1: enter -> boss active -> `onQuestReturn` + `notifyReset` + premature `questCancel` -> `+12s` scene exit -> `questCancel` + `questEnd`
- Quest 2: enter -> boss active -> `onQuestReturn` + `notifyReset` -> `+12s` scene exit -> `questEnd` + `unloadAllEnemyPrefab`
- Quest 3: enter -> boss active -> `onQuestReturn` + `notifyReset` -> `+12s` scene exit -> `questCancel` + `unloadAllEnemyPrefab`

Assert **all** of the following invariants:
- `active_boss_unloads === 0`: zero `unloadEnemyPrefabIndex` calls while `boss_count > 0` or `active_quest == true`.
- `standby_while_active === true` on every quest prior to scene teardown.
- `absent_shell_calls === 0` and `absent_shell_loaded === 0`: custom indices not present in the quest receive zero `requestLoadShellPrefabs` calls.
- `prefab_loads[i] === prefab_unloads[i]` and `shell_loads[i] === shell_unloads[i]` across all 3 quests (`net_prefabs === 0`, `net_shells === 0`, `double_unloads === 0`).

### 3.2 Reusable Lua 5.3 Mock Skeleton (Clean-Room Template)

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

### 3.3 Mandatory Mutation Negative Controls

Always pair the passing 3-quest run with two automated source-level mutants derived from the target script:
- **Mutant N1 (Active-Scene Unload Regression)**: Inject an immediate unload call inside `onQuestReturn` / `notifyReset` and assert the harness **fails** with `active_boss_unloads > 0`.
- **Mutant N2 (Eager Burst Preload Regression)**: Inject an eager loop over all custom entity indices inside `requestLoadShellPrefabs` and assert the harness **fails** with `absent_shell_calls > 0` and `net_shells > 0`.

If either mutant passes, the test harness itself has a blindspot and must be tightened before trusting a green result.
