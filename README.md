# rise-to-gu — MHGU (MT Framework) ↔ MHRS (RE Engine) Bidirectional Format & Conversion Toolkit (`v1.3.1`)

Clean-room, zero-dependency Node.js ESM toolkit for **bidirectional format conversion, authoring, and offline quality verification** between **Monster Hunter Generations Ultimate (Switch v1.4.0, MT Framework)** and **Monster Hunter Rise: Sunbreak (PC, RE Engine)** — covering stage collision (`SBC\xff` ↔ `.mcol.13020`), monster meshes & textures (`.mod`/`.tex` → `.mesh`/`.tex.28`/`.mdf2`), skeletal animation retargeting (`LMT` → `.motlist.528` + `CLIP`), lossless `CLIP` consumer-contract normalization (`block+0x24`), combat hitboxes & data tables (`BDD`/`HDE`/`HTS`/`dttune` ↔ `.rcol.20`/`.user.2`), behavior trees (`.motfsm2`), REFramework Lua 5.3 AST hook auditing, Switch `NRO0`/`MOD0` & ARM32 static indexing, and container archiving (`ARC\0`, `CTC\0`, `rGUI`/`MSS\0`, `RSZ`).

面向 **《怪物猎人 GU》（MT Framework）↔《怪物猎人 崛起：曙光》（RE Engine）** 的完整洁净室双向格式解析、独立内容模组构建与 6 维离线审计工具链（Node.js ESM、零第三方依赖、零零售资产、MIT 协议）。变更记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## Acknowledgements & License Attribution / 鸣谢与许可声明

This repository is an independent clean-room JavaScript/ESM implementation released under the **MIT License**, containing **zero Capcom retail assets**, **zero external npm dependencies**, and **zero copyleft source code**.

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

> **中文鸣谢**：本仓库全部代码均以 **MIT License** 洁净室独立编写，零 Capcom 零售资产、零第三方依赖、零强传染开源协议代码污染。特此向以下开源作者与社区致谢：
> - **Aboliax**（公有领域 **The Unlicense**）：[`MHGU-Recomp-Training-Area`](https://github.com/Aboliax/MHGU-Recomp-Training-Area) 等四座仓库为本仓 **Rise → GU** 方向（`SBC\xff` 从零构造、凹凸边标志、`grco` 内存缓冲、攀爬墙投影与翻越带、`MCOL` 与 `BDD/HDE/HTS/dttune` 映射及双向对称方法论）提供了关键格式启发；
> - **kagenocookie / RE-Engine-Lib（MIT）**：其 `RcolFile.cs` 为 `.rcol` 容器读写器提供了交叉核对参考；
> - **MHGURecomp 社区** 与 **REFramework 社区**：对两代引擎结构与插件生态的长期开源贡献。

Print built-in credits at any time:

```bash
node mtf-gu/rise-to-gu.mjs credits
```

---

## Architecture Overview / 双向互转与离线审计架构总览

| Direction / Domain | Modules | Capabilities |
|---|---|---|
| **Rise → GU** (`mtf-gu/`) | `rise-to-gu.mjs`, `ctc-sbc.mjs`, `arc.mjs`, `player-combat.mjs` | Rise `.mcol.13020` (`BVHM`) → MHGU `SBC\xff` (`-g00`/`-w00`) with 4-state `edge_flags`, `5.0 GU` concavity threshold, quad primitive merging, `grco` grid & multi-group `allocHint`; `BDD`/`HDE`/`HTS`/`dttune` combat writers; `GU → RS → GU` roundtrip benchmark (`roundtrip-bench`). |
| **MT Framework Format & Binary Indexing** (`mtf-gu/`) | `arc.mjs`, `lmt.mjs`, `ctc-sbc.mjs`, `gui-mss.mjs`, `player-combat.mjs`, `mod-diff.mjs`, `tex2dds.mjs`, `arm32.mjs`, **`nro.mjs`**, **`arm32-static-index.mjs`** | Zero-dependency parsers, serializers, and semantic diff tools for `ARC\0`, `LMT` (4-channel frame events), `CTC\0`, `SBC\xff`, `rGUI`/`MSS\0`, `HTS`/`PMA`/`FUP`/`PSL`; Switch ARM32 `NRO0`/`MOD0` + ELF32 `PT_DYNAMIC` parser & 4B stub / PC-rel safety auditor (`nro.mjs`); Clopper-Pearson 95% lower-bound & PIC GOT/vtable/jump-table/`MtPropertyList` static indexer (`arm32-static-index.mjs`). |
| **GU → Rise Stage Pipeline** (`re-rise/stage/`) | `sbc2mcol.mjs`, `mcol-build.mjs`, `mcol-model.mjs`, `mcol-oracle.mjs`, `gu-stage-mod.mjs`, `gu-stage-tex.mjs`, `stage-mesh*.mjs`, `mdf2-clone.mjs`, `dds2tex-ext.mjs`, `ainvm*.mjs`, `questmap-add.mjs`, `cset.mjs`, `rszwalk.mjs` | MHGU `SBC\xff` → Rise `.mcol.13020` (`BVHM-32`) with dual-layer collision (`tcBoss` inner walls + outer monster boundary walls) & `.ainvm.14` navmesh generation; GU stage `.mod`/`.mrl`/`.tex` → Rise `.mesh`/`.mdf2.23`/BC7 `.tex.28` with anti-stripe rendering hygiene (`dedupHorizFloor`, single `DirectionalLight` shadow bias, bounded `v52` shadow OBB, `MRL v34` Alpha & `.mdf2 -> .tex` closure); multi-slot `questmap.scn.20` insertion & MCOL BVH oracle. |
| **GU → Rise Monster, Motion & Utilities** (`re-rise/`, `re-rise/port/`, `re-rise/newem/`) | `gu2mesh.mjs`, `gunm2nrrt.mjs`, `tex2dds.mjs`, `dds2tex.mjs`, `mesh.mjs`, `mdf2.mjs`, `motlist.mjs`, `motwrite.mjs`, `clip-edit.mjs`, `clip-track-add.mjs`, `newem/motsim.mjs`, **`newem/quest-text-wrap.mjs`**, **`newem/backup-steam-delta.mjs`**, `port/retarget-x.mjs`, `port/clip-graft.mjs`, `port/hits.mjs` | GU `.mod` → Rise `.mesh` skinning conversion; GU normal map → Rise `NRRT`/`NRMR` BC7; bind-space delta skeletal retargeting (`retarget-x.mjs`, 8-IK CCD foot alignment, `rootYawIntegrate`, bone-length-preserving 3D FK `tailFloorClamp`); `CLIP` track editing (`tbl+8` cell-pad & `clearSlotEvents`) & offline `.motlist.528` relocation simulator (`motsim.mjs`); CJK/Latin quest description wrapper (`quest-text-wrap.mjs`); SHA-256 CAS hardlink delta backup/restore (`backup-steam-delta.mjs`). |
| **6-Dimension Offline Audit & Normalization Suite** (`re-rise/audit/`) | `chain48.mjs`, `kinematics-lbs-audit.mjs`, `shell-epv-closure-gate.mjs`, `hitbox-reconcile.mjs`, `audit-lua-hooks.mjs`, **`lua53-ast.mjs`**, **`clip-contract-normalize.mjs`** | Zero-dependency offline quality gates for independent RE Engine content mods: `.chain.48` `112 B` stride + explicit `settingID` 4B gravity patcher (`chain48.mjs`); full-frame `step=1` Foot-Skate + 8-weight multi-bone + wing/wing-membrane LBS + `WorldCogY` C1/C2 + `median(FootY)` + `seamAng` continuity gate (`kinematics-lbs-audit.mjs`); cross-file `CLIP+0x24` / `VFXRangeTrack` `[0..-1]` / `mot+0x30/0x74` / Bank-7000 Shell→EPV→EFX / `.rcol.20` `_BaseDamage` closure gate (`shell-epv-closure-gate.mjs`); lossless `[cat=0,1,2]` `.motlist.528` CLIP contract normalizer (`clip-contract-normalize.mjs`); ARM32 `H0a`/`H0b` + kinematics/TSV `H1`–`H4` hitbox reconciler (`hitbox-reconcile.mjs`); zero-dep syntax-level Lua 5.3 AST call-graph, lexical SDK alias/bracket-index & `:add_ref_permanent()` auditor (`lua53-ast.mjs` + `audit-lua-hooks.mjs`). |
| **RE Engine Binary Core** (`re-rise/`) | `rsz.mjs`, `usr-write.mjs`, `bhvt-write.mjs`, `playmotion-write.mjs`, `scn-insert.mjs`, `msg-write.mjs`, `vendor/rcol.mjs` (**`agj=0x40`**), `vendor/rcolgrow.mjs` | Pure Node.js binary readers/writers for `RSZ`, `.user.2`, `.motfsm2.43` behavior trees, `.scn.20`, `.msg`, and `.rcol.20` (with full `0x40 B` auto-generate joint preservation). |
| **Cross-Engine Specs & Audit Docs** (`docs/`) | [CROSS-ENGINE-SYMMETRY-MTF-RE.md](docs/CROSS-ENGINE-SYMMETRY-MTF-RE.md), [CLOTH-CHAIN-AND-STAGE-COLLISION.md](docs/CLOTH-CHAIN-AND-STAGE-COLLISION.md), [6D-AUDIT-AND-LUA-HARNESS.md](docs/6D-AUDIT-AND-LUA-HARNESS.md), [CHANGELOG.md](CHANGELOG.md) | Dual-engine symmetry matrix, Capcom `SBC\xff` 4-state `edge_flags` / quad `Primitive` / multi-group `allocHint` findings, 6-dimension offline audit + `CLIP+0x24` normalization + REFramework multi-quest lifecycle conservation + Stage anti-stripe rendering invariants + Switch `NRO0`/ARM32 indexing specs. |

---

## Quick Start & Verification / 快速上手与离线验证

Requires **Node.js 18+** (`npm install` is not required — zero external dependencies).

```bash
# Run all 12 offline clean-room test suites (zero retail assets, works in any isolated directory)
npm test
```

> **Verification & Packaging Notes**:
> - **Optional RomFS checks**: When `MHGU_ROMFS` is unset or absent, `mtf-gu/ctc-sbc.selftest.mjs` and `mtf-gu/gui-mss.selftest.mjs` explicitly report `SKIP [RomFS]` (`9/10 checks passed, 1 skipped`) instead of counting skipped checks as passed.
> - **Lua 5.3 AST scope**: `re-rise/audit/lua53-ast.mjs` is a syntax-level Lua 5.3 parser (strictly validating short-string escapes and syntax, while intentionally not performing semantic control-flow validation for unresolved `goto` targets, duplicate labels, `break` outside loops, or `...` outside vararg functions).
> - **Release archives**: Packaged release `.zip` archives normalize text files to `LF` line endings.

Individual CLI examples:

```bash
# --- Rise -> GU & MT Framework Binary Indexing ---
node mtf-gu/rise-to-gu.mjs credits
node mtf-gu/rise-to-gu.mjs mcol-info <stage.mcol.13020> --json
node mtf-gu/rise-to-gu.mjs mcol2sbc <stage.mcol.13020> --out-dir <outDir> --scale 100 --cell 300 --merge-quads --json
node mtf-gu/rise-to-gu.mjs roundtrip-bench <file.sbc|map.arc> --json
node mtf-gu/nro.selftest.mjs
node mtf-gu/nro.mjs inspect <module.nro> --json
node mtf-gu/arm32-static-index.selftest.mjs

# --- GU -> Rise Stage, Monster & Clean-Room Utilities ---
node re-rise/stage/sbc2mcol.mjs --selftest
node re-rise/stage/mcol-oracle.mjs <stage.mcol.13020>
node re-rise/gu2mesh.mjs <gu.mod> <donor.mesh> <bonemap.json> <out.mesh>
node re-rise/newem/motsim.mjs <custom.motlist.528>
node re-rise/newem/quest-text-wrap.mjs --selftest
node re-rise/newem/backup-steam-delta.mjs --selftest

# --- 6-Dimension Offline Audit & CLIP Normalization Suite (v1.3.1) ---
node re-rise/audit/chain48.mjs --selftest
node re-rise/audit/kinematics-lbs-audit.mjs --selftest
node re-rise/audit/shell-epv-closure-gate.mjs --selftest
node re-rise/audit/shell-epv-closure-gate.mjs --tree <modDir> --em em001 --v 03 --rsz-dump <rszmhrise.json> --vanilla-dir <baselineDir> --rcol <hit.rcol.20>
node re-rise/audit/clip-contract-normalize.mjs --selftest
node re-rise/audit/clip-contract-normalize.mjs --in <in.motlist.528> --out <out.motlist.528> --rsz-dump <rszmhrise.json>
node re-rise/audit/hitbox-reconcile.mjs --selftest
node re-rise/audit/hitbox-reconcile.mjs --mot <bank.motlist.528> --gu-tsv <attack-rows.tsv> --gu-arms-tsv <arms.tsv>
node re-rise/audit/audit-lua-hooks.mjs --selftest
node re-rise/audit/audit-lua-hooks.mjs <reframework/autorun>
```

### v1.3.1 核心升级亮点（中文速览）

面向 RE Engine 独立内容模组与 MT Framework 二进制结构审计的新增与加固能力（全部内置零零售资产离线自测，详见 [docs/6D-AUDIT-AND-LUA-HARNESS.md](docs/6D-AUDIT-AND-LUA-HARNESS.md)）：
- **零依赖 Lua 5.3 AST 钩子审计（`lua53-ast.mjs` + `audit-lua-hooks.mjs`）**：内置纯 JS 语法级 Lua 5.3 词法与递归下降 AST 解析器（严格校验短字符串转义序列；不执行未解析 `goto`/重复标签/循环外 `break`/非变参 `...` 等语义控制流校验），支持调用图穿透、前向引用 `local` 函数解析、尊重词法遮蔽的 `sdk` 别名与括号索引（`sdk["..."]` / `t["get_method"]`）检测、`sdk.create_managed_string(...):add_ref_permanent()` 严格托管字符串生命周期数据流审计、空目录/缺失路径 CLI fail-closed（`exit 2`）及 76 项对抗自测；
- **可选 RomFS 显式 `SKIP` 与 LF 发布包**：`mtf-gu/ctc-sbc.selftest.mjs` 与 `mtf-gu/gui-mss.selftest.mjs` 在未设置 `MHGU_ROMFS` 时显式打印 `SKIP [RomFS]` 并统计 `9/10 checks passed, 1 skipped`；发布 `.zip` 统一采用 `LF` 换行；
- **无损 `.motlist.528` CLIP 契约规范化器（`clip-contract-normalize.mjs`）**：自动拆分混合 `block+0x24` 块为 16B 对齐 `[cat=0 Gameplay, cat=1 Sound, cat=2 VFX]`，修复 `VFXRangeTrack` 空子键 `[0..-1]` 哨兵与脏 cell-pad，剥离 `>=30000` 自定义槽位残留 `mot+0x30/0x74` 载荷 CLIP（共享 `<30000` 载荷或非零 type-44 表 fail-closed 拒收），并通过 4 层落盘校验 + `motsim` 重定位模拟；
- **跨文件闭包与 `.rcol.20` 基伤门禁（`shell-epv-closure-gate.mjs` + `vendor/rcol.mjs`）**：合入 `agj=0x40` 56B 完整保留与 `version < 2` 修复，新增 Bank-7000 `_NushiShellPacking` 路由、全量覆盖槽位 `CLIP+0x24` 校验、RSZ/PFB/EPV/USER 解析 fail-closed 拦截及 `.rcol.20` 往返一致与 `_BaseDamage`/`_Power`/包围体半径核验；
- **全帧运动学、翼膜 LBS 与衔接连续性（`kinematics-lbs-audit.mjs`）**：升级 `step=1` 全帧采样、无舍入 `WorldCogY` C1/C2 与 2–4f 尖刺反转检测、`median(FootY)`、阶段间 `seamAng`/`seamY` 连续性门禁与翼链/翼膜冻结辅助骨 LBS 审计；
- **ARM32 调用图对账与 Switch `NRO0`/`MOD0` 静态索引（`hitbox-reconcile.mjs`、`nro.mjs`、`arm32-static-index.mjs`）**：新增 `H0a` 零调用死动作与 `H0b` 尾调用派生后续暴露于 `Phase00` 门禁（含银行完整度与跨物种同表防误报护栏），新增 Switch `NRO0`/`MOD0` + 4B stub 安全审计器及 ARM32 Clopper-Pearson 95% 下界 / PIC GOT / 虚表 / 跳表 / `MtPropertyList` 静态索引器；
- **独立洁净室实用工具（`re-rise/newem/`）**：新增中日英任务文案智能折行器 `quest-text-wrap.mjs` 与零硬编码 SHA-256 CAS 硬链接增量备份/回滚工具 `backup-steam-delta.mjs`。

---

## Legal & Clean-Room Notice / 合规声明

- This repository contains **no game files, textures, models, collision binaries, RSZ type dumps, encryption keys, or copyrighted retail assets**.
- All default tests run 100% offline on small synthetic fixtures generated at runtime in any isolated directory.
- Licensed under the [MIT License](LICENSE).
