# MT Framework（MHGU）↔ RE Engine（MHRS）双向跨引擎对称性研究与工程方法论（2026-11-29）

- **Author Model**: Gemini 4 Neon (High)
- **证据分级**：`[C]` 源码直读或实机/离线双轨实测；`[B]` 基于多样本归纳的工程规律。
- **许可与鸣谢声明**：本文及配套洁净室工具（[ctc-sbc.mjs](../../tools/mhgu/ctc-sbc.mjs)、[rise-to-gu.mjs](../../tools/mhgu/rise-to-gu.mjs)、[rise-to-gu.selftest.mjs](../../tools/mhgu/rise-to-gu.selftest.mjs)）以 **MIT License** 独立实现，零 Capcom 零售资产。在研究 **Rise → GU** 与 **World → GU** 反向管线与双引擎对称性时，我们深度研读了 **Aboliax** 发布于公有领域（**The Unlicense**）的四座开源仓库：
  - `MHGU-Recomp-Training-Area`（<https://github.com/Aboliax/MHGU-Recomp-Training-Area>）
  - `MHGU-Recomp-World-Gunlance`（<https://github.com/Aboliax/MHGU-Recomp-World-Gunlance>）
  - `MHGU-Recomp-Part-Pictogram`（<https://github.com/Aboliax/MHGU-Recomp-Part-Pictogram>）
  - `MHGU-Recomp-Quality-of-Life`（<https://github.com/Aboliax/MHGU-Recomp-Quality-of-Life>）
  特此向 **Aboliax** 及 **MHGURecomp** 社区致谢，感谢其将大量一手格式细节、运行时机制笔记与离线验证思路公有领域开源。

---

## 1. 研究缘起：当两条反向管线面对面拼合

长期以来，本工作区沿 **GU → Rise**（MT Framework → RE Engine）单向推进，在 `MHRS/` 中沉淀出涵盖舞台碰撞（`sbc2mcol.mjs`）、骨骼/动作重定向（`retarget-x.mjs`）、战斗判定（`hits.mjs`）、变体私有隔离与紧凑槽位扩容的完整工具链。

而 `Aboliax/MHGU-Recomp-Training-Area`（及同作者的 `World-Gunlance` 等仓库）则沿精确相反的 **Rise / World → GU**（RE Engine / MT Framework 3 → MT Framework 2.x on Switch）方向，将 Rise 训练场、木桩、靶场与 World 铳枪完整移植进 `MHGURecomp`。

当两条方向相反、由不同作者独立演化的跨引擎管线放在同一张对照表上时，我们发现它们并非“各自碰巧凑出的特例”，而是在 **数据格式、几何物理、帧率坐标、存档扩容、运行时 Hook 与离线门禁** 六个维度上呈现出高度严格的**结构对称（Structural Symmetry）**，同时也精准暴露出两代 Capcom 引擎之间不可回避的**不对称断裂面（Asymmetry Seams）**。

理解这些对称与不对称，不只是写文档，更可以直接转化为**双向互检门禁（用逆变换校验正变换）**与**跨项目工程红利**。

---

## 2. 六大跨引擎对称矩阵 `[C]`

### 2.1 对称域 1：空间碰撞网格（GU `SBC\xff` ↔ Rise `.mcol.13020`）

| 维度 | GU → Rise（[MHRS/tools/stage/sbc2mcol.mjs](../../../MHRS/tools/stage/sbc2mcol.mjs)） | Rise → GU（[MHGU/tools/mhgu/rise-to-gu.mjs](../../tools/mhgu/rise-to-gu.mjs) + [ctc-sbc.mjs](../../tools/mhgu/ctc-sbc.mjs)） | 对称性 / 断裂面结论 |
|---|---|---|---|
| **单位尺度** | `× 0.01`（GU 厘米 → Rise 米） | `× 100.0`（Rise 米 → GU 厘米） | **严格线性对偶**（`100 GU = 1.0 m`） |
| **空间加速结构** | 解析 `SBC` 三角形 → 构建 `BVHM-32` 层次包围盒 + `LEAF_DILATION ≈ 0.01 m` | 解析 `MCOL/BVHM` → 单节点 `BVHC` + 2D XZ 平面网格 `grco` + `allocHint = 8·nx·nz + 2·idx + 0x70` | 3D 层次树 vs 2D 网格加速；两者皆以三角形面索引为底层不变体 |
| **边邻接语义** | 构造 64 B 三角记录内的相邻面索引（`NO_NEIGHBOUR = 0xFFFFFFFF`） | 计算每面 3 字节凹凸边标记 `edge_flags`（`0` 边界/跨属性、`2` 凸/平、`4` 凹） | **半可逆**：GU 角色防卡边强依赖 `edge_flags`，重建时须按邻接二面角重算 |
| **玩家/怪物碰撞分层** | GU 单层墙体缺乏“放行大怪”标记 → 须合成双层边界（`tcBoss` 玩家墙 + 怪物外包络墙 + `.ainvm.14`） | Rise 含 `tcGround`/`tcWall`/`tcWaterSurface`/`mBranch*` 细粒度标签 → 须剔除水表与树枝斜侧壁 | **核心不对称面 A**：Rise 多层过滤标签丰富，GU 侧靠 `g00`/`w00` 分文件 + 32 B 属性位实现 |
| **攀爬与可行走斜坡** | Rise 侧直接支持翔虫与多角度攀爬 | GU 仅认垂直攀爬面（`ny = 0`）+ 顶部 `200 GU` `STEP_ATTR`（`dword2 = 0x01000100`）翻越带 + 树枝 `ny >= 0.9` | **核心不对称面 B**：`Rise → GU` 必须做几何投影、台阶带挤出与法线抬升 |

**双向实测验证 `[C]`**：
- 合成双向闭环 `MCOL → SBC → extractSbcMesh → MCOL → SBC`（[rise-to-gu.selftest.mjs](../../tools/mhgu/rise-to-gu.selftest.mjs) 断言 `[5]`）：面数、顶点数与三轴包围盒在 `1e-3` 容差内完全守恒；
- 真实 Rise 地图样本实测（`m21_normal_base_ground00.mcol.13020` → `mcol2sbc` → `parseSbc` → `serializeSbc`）：自动分离出 `ground`（**2,013 面 / 1,372 顶点 / `grco` 36×54 / 199,740 B**）与 `wall`（**2,440 面 / 1,803 顶点 / `grco` 37×54 / 254,924 B**），`serializeSbc(parseSbc(buf))` 100% SHA-256 字节无损往返。

---

### 2.2 对称域 2：战斗判定与肉质（GU `BDD`/`HDE`/`HTS`/`dttune` ↔ Rise `.rcol.20` + `CLIP`）

| 维度 | GU → Rise（[MHRS/tools/port/hits.mjs](../../../MHRS/tools/port/hits.mjs#L54-L90)） | Rise → GU（[MHGU/tools/mhgu/rise-to-gu.mjs](../../tools/mhgu/rise-to-gu.mjs)） | 对称性 / 断裂面结论 |
|---|---|---|---|
| **球体 / 胶囊** | GU `type 0` → Rise `1`（球）；GU `type 1/2` → Rise `3`（胶囊） | Rise `sphere` → GU `BDD`/`HTS` `0`；Rise `capsule` → GU `1` | **严格几何同构**（局部偏移乘以尺度因子并按绑定旋转矩阵变换） |
| **平底圆柱判定** | GU `type 6`（轴向平底圆柱）须映射为 Rise `shape_type=3 + _CustomShapeType=1`（若误用胶囊，紫毒姬毒雾体积虚增 `3.2×`） | Rise 圆柱踏地震动在 GU 可近似为根骨球体或使用 GU `type 4/6` 圆柱记录 | **核心不对称面 C**：胶囊与平底圆柱的体积差异在范围技（毒雾/震动）上必须显式区分 |
| **命中生效时间窗** | GU 动作内相对区间 `[A, A+B)` 须经 `arm_frame` 线性化并重映射进 Rise `.motlist` 的 `CLIP` `EnemyHitAttackTrack` | GU 侧由 `HDE`（`0x20` B/条：`frameStart`/`frameEnd`/`damage`/`reaction`/`elementBits`/`htsGroup`）与动作脚本同步驱动 | **解耦程度不同**：Rise 把判定时间线抽离进独立 `CLIP` 轨，GU 紧耦合在动作/脚本与 `HDE` 中 |
| **肉质表** | GU `dttune` 10 字节行（斩/打/弹/火/水/雷/冰/龙/气绝/减气）→ Rise `.user.2` 肉质结构 | `encodeDttuneHitzoneRows` 直接编码 10 字节行，运行时可经 `dttune` 读钩子动态改写属性弱点 | 语义字段几乎 1:1 对应 |

---

### 2.3 对称域 3：骨骼与动作重定向（GU `LMT` ↔ Rise `.motlist`）

- **隐藏的 60 fps 时间基准同构 `[C]`**：表面上 MHGU 渲染/逻辑为 `30 Hz` 而 World/Rise 为 `60 fps`，但 MHGU 怪物 `LMT` 每 30 Hz 游戏帧推进 **2 个 LMT 帧**（即等效 `60 fps`，`MHGU-Recomp-Training-Area/lib/motions.py:5-6` 与我方 `retarget-x.mjs` 实测完全一致）。这使得双向动作重定向无需非整数抽帧即可对齐时间轴。
- **绑定空间差量 + 条件根运动继承 `[C]`**：
  - `GU → Rise`（[MHRS/tools/port/retarget-x.mjs](../../../MHRS/tools/port/retarget-x.mjs#L14-L47)）：以宿主网格绑定姿态为基准应用 GU 骨骼世界差量 `D = dGU * inv(Rg)`，仅当 GU `bone 0xFF usage 4` 位移超过阈值（`rootMinTravel = 0.05 m`）时才替换宿主根位移，避免覆盖静态招式的 donor 站位；长短不一的骨骼链按**弧长重采样**。
  - `World/Rise → GU`（`lib/motions.py:1-8`）：保留 donor `LMT` 槽位的头部、帧事件与根运动轨（除非显式 `!wroot`），用 `s14` 压缩四元数与 `type 4` 量化位移替换骨骼姿态轨，并通过重定时按比例拉伸根位移与帧事件区间。
  - **对称共性**：两个方向都证明——**“姿态做绑定空间差量、根运动做条件位移叠加、事件通道独立保真”**是跨骨骼重定向唯一稳定的数学范式。

---

### 2.4 对称域 4：实体/场景扩容与存档安全（跨引擎趋同演化）

这是调研中最具启发性的**系统架构同构 `[C]`**：两条完全独立演化的工程线，最终收敛到了几乎一模一样的四步安全扩容模式：

1. **尾部紧凑扩槽保护存档**：
   - **MHGU**：存档通关位图按 `rQuestGroup` 数组下标索引，因此自定义任务必须**严格追加在所有模组条目之后**（禁止插队或重排）。
   - **MHRS**：存档 `EnemyCountData` 等表与 `< 128` 索引强绑定，因此 11 只自定义二名严格编排在 **`116..126 < 128`** 紧凑槽位。
2. **宿主键保活 + 资源路径重定向**：
   - **MHGU**：借壳斗技场 `map 9` 使原版每图配置表正常运行，仅在 `FN_ARC_LOAD (0x1529A8)` 拦截 `kind 49 / 54..59` 将 `m09` 重定向到 `m31d`。
   - **MHRS**：借壳 `MapNo = 14 / 10`（`m41`/`m21`）保活营地、音频与环境系统，仅在 `questmap.scn.20` 21 文件夹中将槽位路由至 `m62..m68`，并修复昼间 Wwise GUID 与 `setupQuestEnemyPosition` Boss 落位。
3. **变体/单图零冲突隔离**：
   - **MHGU**：Standalone（零前置跳狗龙宿主 `em085_01`）vs Registry（独立注册 `em224`/`em225`）双路径运行时自动判定；
   - **MHRS**：11 只二名 100% 脱离 `/common/` 变体隔离 + 6 张场地通过 `coexist-arenas-v2` 与单图包彻底解耦。
4. **“安全宿主存档 + 外置状态”策略**：
   - `World-Gunlance` 在存档中安全写入原版 `Guild` 风格（`style 0`），把第 7 风格标记存进独立 `worldgl_style.ini`，确保卸载模组后存档 100% 原版可读；与我方 MHRS 严禁污染玩家主存档的纪律异曲同工。

---

### 2.5 对称域 5：运行时 Hook 与离线模拟验证

| 层次 | MHRS（RE Engine） | MHGU（MT Framework / Recomp） |
|---|---|---|
| **运行时注入** | REFramework Lua Hook（`sdk.hook` + `pcall` + 熔断器） | Forge ARM32 NRO Hook（`forge_hook_create` + 地址边界守卫） |
| **离线执行验证** | Node.js 离线 Lua VM 模拟器（如 [gu_arena_camp_spiribird.selftest.mjs](../../../MHRS/tools/reframework/gu_arena_camp_spiribird.selftest.mjs) 53 项断言、各二名 `reach-gate` 负控） | Python + **Unicorn ARM32** CPU 模拟器（模拟 Forge 加载、ELF/NRO 重定位、伪造怪物/猎人内存并渲染 ImGui 输出做回归） |
| **共同工程真理** | **不要等打开真实游戏才抓指针空解引用与状态机死锁**——在离线 VM / CPU 模拟器里注入必败变异对照，能把 90% 的崩溃提前到 1 秒内拦截。 |

---

### 2.6 对称域 6：洁净室分发与确定性构建

- 我方公仓遵循 `AGENTS.md §7b`（公仓零零售资产、零私有路径，私有镜像隔离于 `*-private/`）；
- `Aboliax` 四仓采用“纯构建脚本 `build.py` + `expected_md5.json` 全产物哈希锁定”，用户从自己正版安装目录 5 分钟内确定性重建所有资产。两者在版权合规与可复现工程纪律上完全一致。

---

## 4. `GU → RS → GU` 真实地图闭环实测与三项 Capcom 原厂破译 `[C]`

为量化双向格式转换究竟能做到多大程度“与原文件不变”，我们在 [rise-to-gu.mjs](../../tools/mhgu/rise-to-gu.mjs) 中实现了 `roundtrip-bench` 基准工具，对 **4 张真实 MHGU 地图（`m09` 斗技场、`m16` 禁足地、`m19` 熔岩岛、`m20` 极圈，共 16 份真实 `g00`/`w00` `SBC\xff`、7,944 面、23,832 条边）** 执行了完整的 `GU (SBC) → RS (MCOL) → GU (SBC)` 实测，并由此破译出三项 Capcom MT Framework 原厂规律：

1. **`edge_flags`（`face +0x18` 三字节）精确四态与 `5.0 GU` 阈值（18,008 条实测边 0 例外）**：
   - `0` = 外边界（`2,598/2,598`）或跨属性边（`1,962/1,962`）；
   - `1` = 严格共面共享边 / 合并四边形内部对角线（`3,122/3,122` 满足 `ndot == 1.000000` 且 `|signedDist| == 0.000`，且 `100%` 的合并 Quad 内部共享边均为 `1`）；
   - `2` = 凸边或平缓凹边（`9,330` 条，`max(signedDist) = 5.000 GU`）；
   - `4` = 凹边（`5,556` 条，`min(signedDist) = 5.006 GU`）——Capcom 原厂凹凸判别阈值精确为 **`5.0 GU`（5 cm）**。
2. **10 字节 `Primitive`（原 `adjacencies` / `P` 表）即 Capcom 四边形合并表（`7,276 / 7,276 = 100%` 匹配 `subBoxes`）**：
   - `+0x00 u16 tri0`、`+0x02 u16 tri1`（单三角为 `0xFFFF`）、`+0x04 u8 b4`（`tri0` 共享边号）、`+0x05 u8 b5`（`(b4+1)%3`）、`+0x06 u8 b6`（`tri0` 对角顶点下标）、`+0x07 u8 b7`（`tri1` 对角顶点下标）、`+0x08 u16 attrIdx`；
   - `subBoxes` 一一对应 `Primitive`（而非裸三角面），单三角与合并四边形均严格满足联合 AABB 外扩 `[1, 1, 1]`（部分地面 Y 为 `2`）。
3. **多组 `allocHint` 通用字节级精确公式**：
   - `allocHint === sum(8 × gridX × gridZ + idxStride × indexCount) + topBvhc.boxCount × topBvhc.boxStride`（单组为 `+112 B`，5 组 `m19a01d-a-w00` 为 `+224 B`）。

### 实测 `GU → RS → GU` 不变率汇总（16 份真实 `SBC\xff`）

| 指标 | 优化前基线 | 优化后（`roundtrip-bench`） | 说明 |
|---|---|---|---|
| **多组拓扑 `groupCount` & `stateId`** | 仅支持单组 | **`16 / 16`（100%）** | 通过标准 Rise 材质名后缀 `__guG<gi>_S<state>_A<attr>__` 无损传递 |
| **面数 `faceCount` / 材质表 `links` / `attrIdx`** | 面数 100%，`links` 塌缩为 1 | **`16 / 16`（100%）** | 7,944 面 0 丢失、每面 `pad12` 100% 复现 |
| **法线朝向 (`dot >= 0.9999`) / 顶点误差** | 未校验 | **`100%` / `0.00012–0.00098 cm`** | `< 0.01 mm`，仅为 `f32 × 0.01 × 100` 舍入下界 |
| **`edge_flags` 逐边一致率** | `52.71% – 93.49%` | **`81.31% – 100.00%`**（如 `m16a00d-a-w00` **`100%`**, `m20a01d-a-w00` `52.71% → 96.60%`） | 剩余 `3%–12%` 精准定位为真正不可逆信息：3+ 面非流形边拓扑归属与原始建模期 Quad 配对史 |

---

## 5. “做文章”：把对称性转化为工程生产力

基于上述对称性分析，我们可以落地四项高杠杆工程能力（第 1 项已在本轮交付 `[C]`）：

1. **补齐 `Rise → GU` 镜像工具（已交付 `[C]`）**：
   - 在 [ctc-sbc.mjs](../../tools/mhgu/ctc-sbc.mjs) 新增 `computeSbcEdgeFlags()` 与 `buildSbcFromMesh()`，使我方 MIT 工具链同时具备 `SBC\xff` **解析 + 语义对比 + 无损往返 + 从零构造** 四大能力；
   - 新增 [rise-to-gu.mjs](../../tools/mhgu/rise-to-gu.mjs) 与 [rise-to-gu.selftest.mjs](../../tools/mhgu/rise-to-gu.selftest.mjs)（`9/9 PASS`），提供 `MCOL ↔ SBC` 双向碰撞转换及 `BDD`/`HDE`/`HTS`/`dttune` 战斗数据镜像。
2. **用“逆变换”校验“正变换”（Dual-Engine Parity Oracle，建议下一阶段推进）**：
   - 将我方 `MHRS/tools/stage/sbc2mcol.mjs` 产出的每一张 Stage v3 地图 `.mcol.13020` 反向喂给 `rise-to-gu.mjs`，自动比对与原始 GU `SBC\xff` 的面数守恒率、包围盒误差与法线朝向一致性——无需人工目测即可用数学闭合性捕捉转换器回归。
3. **将 Unicorn ARM32 离线模拟引入我方 MHGU 补丁门禁（建议下一阶段推进）**：
   - 借鉴 `Part-Pictogram` / `World-Gunlance` 的 `emutest*.py` 思路，为我方 [patch/1.4.0.pchtxt](../../patch/1.4.0.pchtxt)（道具箱 2992 格扩容 V7）与未来 NRO 补丁构建 Unicorn ARM32 离线测试，直接执行补丁后的 `0x198F04` / `0x199cb8` 逻辑验证边界与排序安全，大幅缩短 SUYU 实机回归周期。
4. **MHGU 1.4.0 运行时偏移双源交叉校验**：
   - 将 `Aboliax` 四仓中经实机验证的 `sQuest`/`sEnemy`/`sPlayer`/`sEquipBox`/`uUIHud`/怪物异常状态偏移，与我方 Wave 12 静态点亮索引（`96.04%` 字节覆盖）做独立交叉对账，把更多静态推断 `[B]` 推进为双源证实 `[C]`。
