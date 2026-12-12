# 流程细则

入口技能各步骤的操作细则，按需读对应的节。贯穿全程的规则只写在工程流程规则块里（R1–R10），本文只写入口独有的内容：对照表、配置闸门、测试阶段。通用细则见套件版 [process.md](../../engineering-kit/references/process.md)（`lite` 轻量核心）；启用 `modules.gate.mode: "strict"` 时另读 [strict-process.md](../../engineering-kit/references/strict-process.md)。

## 入口步骤对照

| 入口的步骤或主题 | 套件流程文档里的位置 |
|---|---|
| 授权边界 | [process.md](../../engineering-kit/references/process.md) 第 10 节 |
| 开工与分支；执行环境 | [process.md](../../engineering-kit/references/process.md) 第 1 节 |
| 需求与方案（L1/L2/L3） | [process.md](../../engineering-kit/references/process.md) 第 2 节 |
| 逐片开发（TDD、注释与目录） | [process.md](../../engineering-kit/references/process.md) 第 3 节（做法见 [build.md](build.md)） |
| 测试、复审与合并 | [process.md](../../engineering-kit/references/process.md) 第 4 节（`strict` 细则见 [strict-process.md](../../engineering-kit/references/strict-process.md) 第 4 节） |
| 验收、发布与回归 | [process.md](../../engineering-kit/references/process.md) 第 5 节 |
| 文档与经验速记 | [process.md](../../engineering-kit/references/process.md) 第 6 节 |
| 收工与汇报 | [process.md](../../engineering-kit/references/process.md) 第 7 节 |
| 巡检（可选） | [process.md](../../engineering-kit/references/process.md) 第 8 节 |

## 配置闸门

技术栈确定后，按项目修改 `engineering.config.json`：

| 字段 | 填什么 |
|---|---|
| `modules.gate.mode` | `lite`（新装默认，轻量高速：开发期功能分支自由推送、关闭编辑钩子与导出注释强拦、默认保护主干、免 JSON 复审登记）或 `strict`（强合规审计：启用完整推送闸门、JSON 复审登记与 `merge.mjs` 锁；改回 `strict` 可一键回退） |
| `modules.gate.testCommand`、`testEnv` | 本项目跑测试的命令与环境变量（如 Python 设 `PYTHONPATH`） |
| `modules.gate.testGroups` | 可选。测试分组 `{ name, paths, command }`，供 `gate.mjs --affected` 按影响范围快测 |
| `layout.sourceGlobs`、`testGlobs` | 源文件和测试文件的匹配规则 |
| `rules.commentMode` | `off`（`lite` 默认）、`header`（仅文件头）或 `header+exports`（`strict` 默认） |
| `rules.reviewIgnore` | 纯说明文件（默认 `docs/**/*.md`、`README.md`、`CHANGELOG.md`） |
| `modules.gate.fullTests`、`ciRunner` | `local`（本机跑全量）或 `ci`（全量交给 CI：`github-hosted` / `self-hosted`） |
| `modules.gate.protectBase` | 是否禁止直推主干；`lite` 模式与 `pr` 流程默认禁止 |

配完试跑 `node scripts/engineering/gate/gate.mjs`，确认能正确识别源码并跑通测试。

## 测试的四个阶段

按阶段只跑需要的测试，避免反复跑全量拖慢速度：

| 阶段 | 什么时候 | 跑什么 | 证据 |
|---|---|---|---|
| 开发中 | 逐片开发，每片写完 | 只跑与本片相关的快测（单测文件或所属 `testGroups`） | 相关测试通过 |
| 首次候选 | 准备提 PR / 合并前 | `node scripts/engineering/gate/gate.mjs`（`fullTests: "ci"` 时本机只做静态检查，全量交 CI） | 闸门或 CI 输出通过 |
| 修复后 | 复审要求修改、改完后 | `node scripts/engineering/gate/gate.mjs --affected`（无分组时跑相关测试或全量） | 相关测试通过 |
| 最终提交 | PR 最终提交合并前 | CI 全量通过（无 CI 项目以本机全量 `gate.mjs` 为准） | CI 或全量测试结果 |

- **可选加强（变异检查）**：`lite` 默认不强制手工反转条件（`strict` 项目——含未写 `mode` 的老项目——首次候选必做，复审者按 [strict-review.md](strict-review.md) 第 3 节核对证据）。仅在为无 TDD 红灯阶段的历史代码补测试，或验证高危计费/权限逻辑时，按需反转关键条件确认测试能拦住回归。
- 复审者不重跑全量测试，以闸门和 CI 结果为共用证据；需要时只做针对性单测复现。
