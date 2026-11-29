# rise-to-gu

Clean-room bidirectional **Monster Hunter Rise (RE Engine)** ↔ **Monster Hunter Generations Ultimate (MT Framework)** collision & combat-data format toolkit, written in zero-dependency Node.js ESM under the **MIT License**.

面向 **Monster Hunter Rise（RE Engine）↔ Monster Hunter Generations Ultimate（MT Framework）** 的洁净室双向碰撞网格与战斗数据格式转换工具集（零第三方依赖、零零售资产、Node.js ESM、MIT 协议）。

---

## Acknowledgements & License Attribution / 鸣谢与许可声明

This clean-room JavaScript/ESM toolkit is independently implemented under the **MIT License** with **zero Capcom retail assets**, **zero external dependencies**, and **zero copyleft/GPL source code**.

The **Rise → MHGU** conversion design and format insights in this repository were directly informed by studying **Aboliax**'s public-domain (**The Unlicense**) open-source research and modding projects:

- **Aboliax** — [`MHGU-Recomp-Training-Area`](https://github.com/Aboliax/MHGU-Recomp-Training-Area) *(License: The Unlicense)*
  - From-scratch MHGU `SBC\xff` stage collision construction rules (convex/concave `edge_flags`, `grco` `allocHint` / work-buffer sizing)
  - Climbable wall vertical projection (`ny = 0`) with top `200 GU` ledge step-up extrusion bands (`STEP_ATTR`) and walkable branch/rope normal elevation
  - Rise `.mcol.13020` (`MCOL` + `BVHM`) geometry/attribute extraction and Rise `rcol` → MHGU `BDD` / `HDE` / `HTS` / `dttune` combat-data mapping conventions
- **Aboliax** — Companion public-domain *(The Unlicense)* repositories that further informed cross-engine symmetry & offline verification methodology:
  - [`MHGU-Recomp-World-Gunlance`](https://github.com/Aboliax/MHGU-Recomp-World-Gunlance)
  - [`MHGU-Recomp-Part-Pictogram`](https://github.com/Aboliax/MHGU-Recomp-Part-Pictogram)
  - [`MHGU-Recomp-Quality-of-Life`](https://github.com/Aboliax/MHGU-Recomp-Quality-of-Life)
- **MHGURecomp Community** — For documenting MHGU 1.4.0 runtime structures, container layouts, and Forge plugin ABI.

Special thanks to **Aboliax** for releasing these format discoveries and engineering notes into the public domain for the Monster Hunter modding community.

> 本洁净室工具集以 **MIT License** 独立编写，不包含任何 Capcom 零售资产或第三方受限代码。其中 `Rise → MHGU` 的 `SBC\xff` 从零构造规则（凹凸边标志、`grco` 内存缓冲公式、攀爬墙竖直投影与顶部翻越台阶带、树枝法线抬升）以及 `MCOL v13020` 与 `BDD`/`HDE`/`HTS`/`dttune` 映射思路均受益于 **Aboliax** 以公有领域（**The Unlicense**）开源的 [`MHGU-Recomp-Training-Area`](https://github.com/Aboliax/MHGU-Recomp-Training-Area) 等系列仓库，以及 **MHGURecomp** 社区的公开技术文档，特此致谢。

You can also print the built-in attribution notice at any time via:

```bash
node src/rise-to-gu.mjs credits
```

---

## Features / 核心功能

1. **Rise `.mcol.13020` (`MCOL` + `BVHM`) Reader & Writer**
   - `parseRiseMcol` / `buildSyntheticRiseMcol` — Reads and builds Rise BVHM collision containers (vertices, 64-byte triangle records, UTF-16LE attribute tables).
2. **Bidirectional Stage Collision Mirror (`MCOL` ↔ `SBC\xff`)**
   - `mcol2sbc` (`convertRiseMcolToSbc`) — Converts Rise `.mcol.13020` into MHGU ground (`-g00.sbc`) and wall (`-w00.sbc`) `SBC\xff` files with automatic scale (`×100`, meters → GU centimeters), climbable wall vertical projection, top `200 GU` step-up band extrusion, walkable branch normal lift, `grco` 2D spatial grid, and optional quad primitive merging (`--merge-quads`).
   - `sbc2mcol-lite` (`extractSbcMesh`) — Extracts MHGU `SBC\xff` meshes into Rise-scale `.mcol.13020` containers, optionally preserving multi-group / state / attribute metadata tags (`--preserve-tags`).
   - `roundtrip-bench` (`benchmarkGuRiseGuRoundtrip`) — Runs `GU (SBC) → Rise (MCOL) → GU (SBC)` roundtrip fidelity benchmarks on individual `.sbc` files or full `.arc` stage archives, reporting group/state conservation, face/link/quad counts, vertex error, normal alignment, and per-edge `edge_flags` parity.
3. **MHGU `SBC\xff` Exact Format Findings Implemented**
   - 4-state `edge_flags` (`0` = border/cross-attr, `1` = coplanar / merged-quad diagonal, `2` = convex or mild concave `<= 5.0 GU`, `4` = concave `> 5.0 GU`).
   - 10-byte `Primitive` quad-merging table matching `subBoxes` bounds.
   - Multi-group `allocHint` work-buffer formula: `sum(8 * gridX * gridZ + idxStride * indexCount) + topBvhc.boxCount * topBvhc.boxStride`.
4. **MHGU Combat & Hitbox Data Mirror (`BDD` / `HDE` / `HTS` / `dttune`)**
   - `parseBodydata` / `writeBodydata` / `convertRiseHurtShapesToBodydata` (`0x1ac7b52d`, 0x2C B records)
   - `parseAttackdata` / `writeAttackdata` (`0x70bb64ba`, 0x20 B records)
   - `patchHtsGroup` (`HTS\0`, `0x5653c1b0`, 48 B records via `src/player-combat.mjs`)
   - `encodeDttuneHitzoneRows` (`0x48e8ac29`, 10-byte hitzone rows)

---

## Quick Start / 快速上手

Requires **Node.js 18+** (zero `npm install` needed).

```bash
# Run built-in clean-room self-test (9/9 synthetic + roundtrip + negative-control assertions)
npm test

# Print attribution & license credits
node src/rise-to-gu.mjs credits

# Inspect a Rise .mcol.13020 collision file
node src/rise-to-gu.mjs mcol-info <file.mcol.13020> --json

# Convert Rise .mcol.13020 -> MHGU ground/wall SBC\xff files
node src/rise-to-gu.mjs mcol2sbc <in.mcol.13020> --out-dir <outDir> --scale 100 --cell 300 --merge-quads --json

# Convert MHGU SBC\xff -> lightweight Rise .mcol.13020
node src/rise-to-gu.mjs sbc2mcol-lite <in.sbc> <out.mcol.13020> --scale 0.01 --preserve-tags --json

# Run GU -> Rise -> GU roundtrip fidelity benchmark on a user-supplied .sbc or stage .arc
node src/rise-to-gu.mjs roundtrip-bench <file.sbc|map.arc> --json

# Inspect MHGU bodydata / attackdata files
node src/rise-to-gu.mjs bdd-info <file.bodydata> --json
node src/rise-to-gu.mjs hde-info <file.attackdata> --json
```

Optional verification against your own legally extracted Rise `.mcol.13020` file:

```bash
node test/rise-to-gu.selftest.mjs --real-mcol <path/to/stage.mcol.13020>
```

---

## Repository Layout / 目录结构

```text
rise-to-gu/
├── src/
│   ├── rise-to-gu.mjs     # Main CLI & Rise <-> MHGU conversion library
│   ├── ctc-sbc.mjs        # Clean-room MHGU CTC\0 & SBC\xff parser/serializer/builder
│   ├── arc.mjs            # Clean-room MHGU ARC\0 container reader/packer
│   └── player-combat.mjs  # Clean-room MHGU HTS/PMA/FUP/PSL parsers & writers
├── test/
│   └── rise-to-gu.selftest.mjs  # Zero-asset offline test suite (positive + negative controls)
├── package.json
└── LICENSE                # MIT License
```

---

## Legal & Clean-Room Notice / 合规声明

- This repository contains **no game files, textures, models, collision binaries, encryption keys, or copyrighted assets**.
- All tests run 100% offline on small programmatically generated synthetic fixtures.
- Licensed under the [MIT License](LICENSE).
