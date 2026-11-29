# rise-to-gu — MHGU (MT Framework) ↔ MHRS (RE Engine) Bidirectional Format & Conversion Toolkit

Clean-room, zero-dependency Node.js ESM toolkit for **bidirectional conversion** between **Monster Hunter Generations Ultimate (Switch v1.4.0, MT Framework)** and **Monster Hunter Rise: Sunbreak (PC, RE Engine)** — covering stage collision (`SBC\xff` ↔ `.mcol.13020`), monster meshes & textures (`.mod`/`.tex` → `.mesh`/`.tex.28`/`.mdf2`), skeletal animation retargeting (`LMT` → `.motlist.528` + `CLIP`), combat hitboxes & data tables (`BDD`/`HDE`/`HTS`/`dttune` ↔ `.rcol`/`.user.2`), behavior trees (`.motfsm2`), and container archiving (`ARC\0`, `CTC\0`, `rGUI`/`MSS\0`, `RSZ`).

面向 **《怪物猎人 GU》（MT Framework）↔《怪物猎人 崛起：曙光》（RE Engine）** 的完整洁净室双向格式解析与资产互转工具链（Node.js ESM、零第三方依赖、零零售资产、MIT 协议）。

---

## Acknowledgements & License Attribution / 鸣谢与许可声明

This repository is an independent clean-room JavaScript/ESM implementation released under the **MIT License**, containing **zero Capcom retail assets**, **zero external npm dependencies**, and **zero copyleft/GPL source code**.

We gratefully acknowledge the following open-source authors and communities whose public-domain / MIT research and format documentation informed parts of this bidirectional toolkit:

1. **Aboliax** *(License: **The Unlicense** — Public Domain)*
   - [`Aboliax/MHGU-Recomp-Training-Area`](https://github.com/Aboliax/MHGU-Recomp-Training-Area) — Directly informed our **Rise → MHGU** conversion design in `mtf-gu/rise-to-gu.mjs` and `mtf-gu/ctc-sbc.mjs`, including from-scratch `SBC\xff` construction (`edge_flags`, `grco` `allocHint` / work-buffer sizing), climbable wall vertical projection (`ny = 0`) with top `200 GU` ledge step-up bands (`STEP_ATTR`), walkable branch/rope normal elevation, Rise `.mcol.13020` (`BVHM`) attribute extraction, and Rise `rcol` → MHGU `BDD` / `HDE` / `HTS` / `dttune` mapping conventions.
   - Companion public-domain repositories by **Aboliax** that informed our cross-engine symmetry & offline verification notes ([docs/CROSS-ENGINE-SYMMETRY-MTF-RE.md](docs/CROSS-ENGINE-SYMMETRY-MTF-RE.md)):
     - [`Aboliax/MHGU-Recomp-World-Gunlance`](https://github.com/Aboliax/MHGU-Recomp-World-Gunlance)
     - [`Aboliax/MHGU-Recomp-Part-Pictogram`](https://github.com/Aboliax/MHGU-Recomp-Part-Pictogram)
     - [`Aboliax/MHGU-Recomp-Quality-of-Life`](https://github.com/Aboliax/MHGU-Recomp-Quality-of-Life)
2. **kagenocookie** — [`RE-Engine-Lib`](https://github.com/kagenocookie/RE-Engine-Lib) *(License: MIT)*
   - `RcolFile.cs` was referenced as a cross-check while re-deriving and validating the MH Rise `.rcol` container reader/writer (`re-rise/vendor/rcol.mjs`, `re-rise/vendor/rcolgrow.mjs`).
3. **MHGURecomp Community**
   - For openly documenting MHGU 1.4.0 MT Framework container layouts, runtime structures, and Forge plugin ABI.
4. **REFramework Community** (`praydog/REFramework`, *MIT*)
   - For the RE Engine modding ecosystem and runtime diagnostics that enabled independent verification of Rise containers.

> **中文鸣谢**：本仓库全部代码均以 **MIT License** 洁净室独立编写，零 Capcom 零售资产、零第三方依赖、零 GPL 代码污染。特此向以下开源作者与社区致谢：
> - **Aboliax**（公有领域 **The Unlicense**）：[`MHGU-Recomp-Training-Area`](https://github.com/Aboliax/MHGU-Recomp-Training-Area) 等四座仓库为本仓 **Rise → GU** 方向（`SBC\xff` 从零构造、凹凸边标志、`grco` 内存缓冲、攀爬墙投影与翻越带、`MCOL` 与 `BDD/HDE/HTS/dttune` 映射及双向对称方法论）提供了关键格式启发；
> - **kagenocookie / RE-Engine-Lib（MIT）**：其 `RcolFile.cs` 为 `.rcol` 容器读写器提供了交叉核对参考；
> - **MHGURecomp 社区** 与 **REFramework 社区**：对两代引擎结构与插件生态的长期开源贡献。

Print built-in credits at any time:

```bash
node mtf-gu/rise-to-gu.mjs credits
```

---

## Architecture Overview / 双向互转架构总览

| Direction / Domain | Modules | Capabilities |
|---|---|---|
| **Rise → GU** (`mtf-gu/`) | `rise-to-gu.mjs`, `ctc-sbc.mjs`, `arc.mjs`, `player-combat.mjs` | Rise `.mcol.13020` (`BVHM`) → MHGU `SBC\xff` (`-g00`/`-w00`) with 4-state `edge_flags`, `5.0 GU` concavity threshold, quad primitive merging, `grco` grid & multi-group `allocHint`; `BDD`/`HDE`/`HTS`/`dttune` combat writers; `GU → RS → GU` roundtrip benchmark (`roundtrip-bench`). |
| **MT Framework Format Core** (`mtf-gu/`) | `arc.mjs`, `lmt.mjs`, `ctc-sbc.mjs`, `gui-mss.mjs`, `player-combat.mjs`, `mod-diff.mjs`, `tex2dds.mjs`, `arm32.mjs` | Zero-dependency parsers, serializers, and semantic diff tools for `ARC\0`, `LMT` (4-channel frame events), `CTC\0` cloth chains, `SBC\xff` stage collisions, `rGUI`/`MSS\0`, `HTS`/`PMA`/`FUP`/`PSL`, and GU textures. |
| **GU → Rise Stage Pipeline** (`re-rise/stage/`) | `sbc2mcol.mjs`, `mcol-build.mjs`, `mcol-model.mjs`, `mcol-oracle.mjs`, `gu-stage-mod.mjs`, `gu-stage-tex.mjs`, `stage-mesh*.mjs`, `mdf2-clone.mjs`, `dds2tex-ext.mjs`, `ainvm*.mjs`, `questmap-add.mjs`, `cset.mjs`, `rszwalk.mjs` | MHGU `SBC\xff` → Rise `.mcol.13020` (`BVHM-32`) with authentic dual-layer collision (player-only `tcBoss` inner walls + outer monster boundary walls) & monster envelope `.ainvm.14` navmesh generation; GU stage `.mod`/`.mrl`/`.tex` → Rise `.mesh`/`.mdf2.23`/BC7 `.tex.28`; multi-slot `questmap.scn.20` folder insertion & MCOL BVH oracle. |
| **GU → Rise Monster & Motion Pipeline** (`re-rise/` & `re-rise/port/`) | `gu2mesh.mjs`, `gunm2nrrt.mjs`, `tex2dds.mjs`, `dds2tex.mjs`, `mesh.mjs`, `mdf2.mjs`, `motlist.mjs`, `motwrite.mjs`, `clip-edit.mjs`, `clip-track-add.mjs`, `newem/motsim.mjs`, `port/retarget-x.mjs`, `port/clip-graft.mjs`, `port/hits.mjs` | GU `.mod` → Rise `.mesh` skinning conversion; GU normal map → Rise `NRRT`/`NRMR` BC7; bind-space delta skeletal retargeting (`retarget-x.mjs`, 8-IK CCD foot alignment, `guCodeYaw` + `rootYawIntegrate` local-step/midpoint/world-unrotated integration, bone-length-preserving 3D FK `tailFloorClamp`, arc-length bone chain resampling); `CLIP` track grafting & offline `.motlist.528` pointer-relocation simulator (`motsim.mjs`); GU `attackdata`/`hitsize` → Rise `.rcol` (`rcol.mjs`/`rcolgrow.mjs`). |
| **6-Dimension Offline Audit & Verification Suite** (`re-rise/audit/`) | `chain48.mjs`, `kinematics-lbs-audit.mjs`, `shell-epv-closure-gate.mjs`, `hitbox-reconcile.mjs`, `audit-lua-hooks.mjs` | Zero-dependency offline verification for independent RE Engine content mods: `.chain.48` `112 B` Group stride + explicit `settingID @ +0x18` lookup & surgical 4B IEEE-754 gravity patcher (`chain48.mjs`); Foot-Skate + 8-weight multi-bone real LBS skinning floor-clipping + shared-slot displacement drift gate (`kinematics-lbs-audit.mjs`); cross-file `CLIP -> ShellManager -> PFB -> UserData -> EPVC -> EPVS -> .efx` closure gate (`shell-epv-closure-gate.mjs`); kinematics-peak vs CLIP `HitAttackTrack` early/lingering/Phase00 reconciliation (`hitbox-reconcile.mjs`); static REFramework Lua hook auditor (`audit-lua-hooks.mjs`). |
| **RE Engine Binary Core** (`re-rise/`) | `rsz.mjs`, `usr-write.mjs`, `bhvt-write.mjs`, `playmotion-write.mjs`, `scn-insert.mjs`, `msg-write.mjs`, `vendor/rcol*.mjs` | Pure Node.js binary readers/writers for `RSZ`, `.user.2`, `.motfsm2.43` behavior trees, `.scn.20`, `.msg`, and `.rcol`. |
| **Cross-Engine Specs & Audit Docs** (`docs/`) | [CROSS-ENGINE-SYMMETRY-MTF-RE.md](docs/CROSS-ENGINE-SYMMETRY-MTF-RE.md), [CLOTH-CHAIN-AND-STAGE-COLLISION.md](docs/CLOTH-CHAIN-AND-STAGE-COLLISION.md), [6D-AUDIT-AND-LUA-HARNESS.md](docs/6D-AUDIT-AND-LUA-HARNESS.md) | Dual-engine symmetry matrix, Capcom `SBC\xff` 4-state `edge_flags` / quad `Primitive` / multi-group `allocHint` findings, `GU → RS → GU` empirical benchmarks, 6-dimension offline anti-blindspot audit methodology, and Lua 5.3 multi-quest lifecycle conservation harness. |

---

## Quick Start & Verification / 快速上手与离线验证

Requires **Node.js 18+** (`npm install` is not required — zero external dependencies).

```bash
# Run all 7 offline clean-room test suites (zero retail assets required)
npm test
```

Individual CLI examples:

```bash
# --- Rise -> GU ---
node mtf-gu/rise-to-gu.mjs credits
node mtf-gu/rise-to-gu.mjs mcol-info <stage.mcol.13020> --json
node mtf-gu/rise-to-gu.mjs mcol2sbc <stage.mcol.13020> --out-dir <outDir> --scale 100 --cell 300 --merge-quads --json
node mtf-gu/rise-to-gu.mjs sbc2mcol-lite <in.sbc> <out.mcol.13020> --scale 0.01 --preserve-tags --json
node mtf-gu/rise-to-gu.mjs roundtrip-bench <file.sbc|map.arc> --json

# --- GU -> Rise ---
node re-rise/stage/sbc2mcol.mjs --selftest
node re-rise/stage/sbc2mcol.mjs inspect <mXX.arc> --json
node re-rise/stage/mcol-oracle.mjs <stage.mcol.13020>
node re-rise/gu2mesh.mjs <gu.mod> <donor.mesh> <bonemap.json> <out.mesh>
node re-rise/newem/motsim.mjs <custom.motlist.528>

# --- 6-Dimension Offline Audit & Verification Suite (v1.2.0) ---
node re-rise/audit/chain48.mjs --selftest
node re-rise/audit/chain48.mjs inspect <entity.chain.48> --json
node re-rise/audit/chain48.mjs patch <in.chain.48> <out.chain.48> --tail-only --gy 0 --bones Tail_06
node re-rise/audit/kinematics-lbs-audit.mjs --selftest
node re-rise/audit/kinematics-lbs-audit.mjs --mot <bank.motlist.528> --mesh <entity.mesh.2109148288> --chain <entity.chain.48>
node re-rise/audit/shell-epv-closure-gate.mjs --selftest
node re-rise/audit/shell-epv-closure-gate.mjs --tree <modDir> --em em001 --v 03 --rsz-dump <rszmhrise.json> --vanilla-dir <baselineDir>
node re-rise/audit/hitbox-reconcile.mjs --selftest
node re-rise/audit/hitbox-reconcile.mjs --mot <bank.motlist.528> --gu-tsv <attack-rows.tsv>
node re-rise/audit/audit-lua-hooks.mjs --selftest
node re-rise/audit/audit-lua-hooks.mjs <reframework/autorun>
```

### 6 维离线审计与运动学验证套件（v1.2.0 新增）

面向 RE Engine 独立内容模组的 6 维离线质量门禁与零依赖工具套件（位于 `re-rise/audit/`，全部内置零零售资产 `--selftest`，详见 [docs/6D-AUDIT-AND-LUA-HARNESS.md](docs/6D-AUDIT-AND-LUA-HARNESS.md)）：
- **`chain48.mjs`**：`.chain.48` 解析/校验/4 字节 IEEE-754 重力精准修补（严格遵循 `112 B` Group 步长 + `+0x18` 显式 `settingID` 查表，避免跳号误改）；
- **`kinematics-lbs-audit.mjs`**：骨骼接地滑步（Foot Skate）、8 权重多骨骼真实 LBS 蒙皮穿地检测（穿透骨心盲区）、共享槽位位移语义漂移与 `.chain.48` 联合审计；
- **`shell-epv-closure-gate.mjs`**：跨文件 `CLIP -> ShellManager -> PFB -> UserData -> EPVC -> EPVS -> .efx` 闭包验证，覆盖宿主与壳体双路径及物种分发差异风险；
- **`hitbox-reconcile.mjs`**：运动学速度峰/回落帧与 CLIP `HitAttackTrack` 对账（捕获 `Phase00` 虚假判定、前摇早开、收招空气残留与零前摇/全程覆盖）；
- **`audit-lua-hooks.mjs`**：REFramework Lua 钩子静态审计（捕获 `sdk.hook` 返回值误判、`retval` 未包装裸调、多重载方法单查等静默失效）；
- **`retarget-x.mjs` 升级**：同步 `rootYawIntegrate`（`local-step` / `local-midpoint` / `world-unrotated`）与保骨长 3D FK `tailFloorClamp`，支持直接作为 ESM 库导入调用。

---

## Legal & Clean-Room Notice / 合规声明

- This repository contains **no game files, textures, models, collision binaries, RSZ type dumps, encryption keys, or copyrighted retail assets**.
- All default tests run 100% offline on small synthetic fixtures generated at runtime.
- Licensed under the [MIT License](LICENSE).
