---
name: product-dev
description: 产品开发的唯一入口。用户提出产品或开发相关的想法或要求时使用：做一个新产品或新项目、给现有项目加功能、修 bug、做小改动、只改文档、给项目装或升级工程套件，以及续做、提 PR、复审、合并、验收、发布。默认轻量高速（lite），按任务分三档（L1 快改 / L2 常规 / L3 完整），需要强合规审计时可一键开启 strict 模式。
---

# product-dev：产品开发入口

用户只说想法，你判断档位、走对应路线、逐步推进。贯穿全程的规则只有一个出处：[工程流程规则块](../engineering-kit/kit/rules/AGENTS.block.md)的 R1–R10（装了工程套件的项目里在 `AGENTS.md` 中）。本文只引用编号；与项目规则或闸门不一致时按 R1。

## 约定

- **插件根**：`${CLAUDE_PLUGIN_ROOT}`。Claude Code 会将其替换为绝对路径；看到字面量时，插件根即本文件所在目录的上两级。下文 `<插件根>` 指它，`<项目>` 指目标项目根目录。
- **内部技能**在 `<插件根>/skills/` 下（Claude Code 用 `product-dev:<技能名>` 加载；其他宿主直接读其 `SKILL.md`）。
- **子代理**在 `<插件根>/agents/` 下（派发名 `product-dev:<子代理名>`）。派发时按 R9 显式指定模型；宿主不支持插件子代理时，把对应 `.md` 正文交给通用子代理。设计角色的兼任与模型规则只写在[设计总控](../product-design-orchestrator/SKILL.md)第 1 节，以那里为准。
- **双运行模式**：项目 `engineering.config.json` 的 `modules.gate.mode` 支持 **`lite`（新装默认，轻量高速）** 和 **`strict`（可选强合规审计，未写 `mode` 的老项目默认兼容）**。切回 `"strict"` 即可恢复完整硬闸门与 JSON 复审登记（注释检查默认随模式恢复；`fullTests` 为 `ci` 的项目同时把 `reviewFlow` 改为 `"pr"`）。
- **方法文档**按需读取，不要一次全读：

| 文件 | 什么时候读 |
|---|---|
| [process.md](references/process.md) | 入口对照、配置闸门、测试阶段（`strict` 详规另见套件 `strict-process.md`） |
| [planning.md](references/planning.md) | 任务拆解（L2/L3 较复杂任务时） |
| [build.md](references/build.md) | 逐片 TDD 开发、最小改动、可选独立测试设计 |
| [self-review.md](references/self-review.md) | 合并/推送前自查 |
| [review.md](references/review.md) | 独立复审、安全清单、修复循环（`strict` JSON 登记与收口见 [strict-review.md](references/strict-review.md)） |
| [debugging.md](references/debugging.md) | 修 bug 或开发中遇到意外失败 |

每一步固定四栏：目标、原则、工具、过关证据。过关证据没拿到不进下一步。

## 0. 恢复现场

| 步骤 | 目标 | 原则 | 工具 | 过关证据 |
|---|---|---|---|---|
| 恢复现场 | 确认目标项目、已有成果与运行模式，从实际缺口续做 | 核对实际文件与状态，不沿用旧结论（R5）；启动目录不一定是目标项目 | 只读命令 `git status`、`git log -n 5`、`gh pr list`；读项目 `AGENTS.md`、`engineering.config.json`（确认 `lite` 或 `strict`）及已有设计文档 | 能说出：目标目录、当前分支、运行模式（`lite`/`strict`）、已有进度与套件状态 |

本步全只读，不需批准。非 git 目录或无远程时如实记录。已装套件且发现漂移时提示用户，不擅自升级。

已有项目没装工程套件：不自动装。按项目自己的规则、检查、复审和合并入口走下面的路线，文中套件的闸门与合并命令换成项目对应的入口；可以建议安装，由用户决定（R2）。已使用自有闸门的项目不覆盖。

## 1. 分流（三档路线 + 套件维护）

| 档位 | 判断条件 | 路线 |
|---|---|---|
| **L1 Quick（快改 / 小修 / 文档）** | 单模块、低风险、需求明确的小新增/小改动、原因清晰的简单 bug，或只改纯说明文档 | 第 6 节（开分支 → 读代码 → 写测试与修改 → 跑相关测试 → 简短自查 → PR 与 CI → 经合并入口合并，**默认免独立子代理复审**，合并入口判定须复审的除外） |
| **L2 Standard（常规功能 / 复杂 bug）** | 日常主力：跨 2–3 个模块、常规新接口、或需先定位根因的复杂 bug | 常规功能走第 3 节 → 第 4 节；复杂 bug 走第 5 节 → 第 4 节 |
| **L3 Full（新产品 / 高危架构）** | 从零做新产品，或涉及核心架构重构、认证/权限、数据库破坏性迁移、计费/服务器配置的高危变更 | 第 2 节（先需求与方案 → 再一次性装底座）→ 第 4 节（含安全清单） |
| **装或升级工程套件** | 安装、检查、升级、回滚或切换 `lite` / `strict` 模式 | 第 7 节 |

- **显式指定优先**：用户一句话可直接指定档位（如“按 L1 快速改”“按 L3 完整走”），按用户指令执行（R1）；执行中发现超出 L1 边界（如动核心接口、跨多模块、涉及安全/数据迁移），主动提示并升级到 L2/L3。
- **先说判断，再按 R2 动手**：用一句话告知档位判断和依据。
  - **可以直接做**：只读操作（读代码、不改文件也不切换检出的复现、`--dry-run`）随时可做；用户给出明确实施指令（“修掉它”“加上这个功能”“做一个……”）时，说完判断即按路线推进。
  - **先得到批准**：用户的话只是描述或问句（“这里好像报错了”“能不能支持……”）时，只做只读的事，说明判断和打算怎么做，得到批准后才改文件、提交或安装。新提出的描述或问句不因“已授权按推荐执行”变成要求。
  - **始终单独授权的事项**和有费用的外部动作按 R2 办，不因路线已开始而省略。
- 对设计产物（PRD、原型、架构）的反馈和修订先交设计总控 `product-dev:product-design-orchestrator`。只读问题（解释代码、调研、评估）直接回答，不走路线、不开分支。

## 2. L3 新产品与高危设计：先定需求与方案，再装底座

从“需求 PRD”到“架构与开发方案”由设计总控编排：加载 `product-dev:product-design-orchestrator`（[SKILL.md](../product-design-orchestrator/SKILL.md)）。

| 步骤 | 目标 | 原则 | 工具 | 过关证据 |
|---|---|---|---|---|
| 需求 PRD | 得到用户确认的核心需求与验收标准 | 从问题出发，把模糊描述写成可检验条件；每轮探索一个主题（R3） | 经设计总控启动 [product-discovery-prd](../product-discovery-prd/SKILL.md) | PRD 文档，用户确认版本（或 R2 授权记录） |
| 原型与走查（按需） | UI 密集型产品验证信息架构与交互基线 | 有图形界面的产品默认做；CLI、工具库、纯后端或快速 MVP 可跳过 | 经设计总控启动 [prototype-design](../prototype-design/SKILL.md) 与 `product-dev:impeccable`（[SKILL.md](../impeccable/SKILL.md)），用浏览器走查 | 走查记录与体验确认；非 UI/MVP 项目标明跳过理由 |
| 架构与开发方案 | 确定技术栈、系统机制、能力级实施顺序与验证策略，合并确认 | 先提最简单可行方案；把“综合评审”与“开发方案确认”合为一次确认，减少反复停顿；不强制画双图，按需用 `archify` | 经设计总控启动 [system-architecture-design](../system-architecture-design/SKILL.md)（需要架构图时用 `product-dev:archify`，[SKILL.md](../archify/SKILL.md)） | 架构与开发方案文档；用户一次性确认（或 R2 授权记录） |
| 装工程底座与配闸门 | 技术栈确定后一次性安装套件、生成 CI 并配好测试命令 | 先定栈再装，避免先装空壳二次返工；默认安装 `mode: "lite"`，需强合规时选 `strict`；安装前按 R2/R6 确认目录与授权 | `node "<插件根>/skills/engineering-kit/kit/tools/environment.mjs" detect --target "<项目>"`；`node "<插件根>/skills/engineering-kit/kit/sync.mjs" --target "<项目>" --init --env recommended`；试跑 `node scripts/engineering/gate/gate.mjs`（见 [engineering-kit](../engineering-kit/SKILL.md) 第 1 节与 [process.md](references/process.md)“配置闸门”） | 同步成功、`scripts/engineering/kit.lock.json` 存在、闸门试跑通过并完成首次提交 |

- 用户明说“只做设计”时做到“架构与开发方案”即止，不装工程底座。
- **已有项目的高危变更**也走本节的需求与方案确认，但不装底座、不重做初始化：方案确认后按第 0 步沿用项目已有的检查、复审与合并入口，直接进入第 4 节交付（是否装套件由用户决定，R2）。“装工程底座与配闸门”一步只适用于新项目。

## 3. L2 常规功能：只读探索 → 方案确认 → 开分支

| 步骤 | 目标 | 原则 | 工具 | 过关证据 |
|---|---|---|---|---|
| 探索与澄清 | 读懂相关代码并一次性厘清边界、错误处理与兼容性 | 探索与澄清保持**只读、不开分支**；默认主对话直接读，大型陌生代码库按需派 1 个 `product-dev:code-explorer`（[定义](../../agents/code-explorer.md)）；问题集中一次问完、推荐项放第一（R3） | 宿主读文件/代码搜索（按需派 `product-dev:code-explorer`）+ 提问工具（见套件 [process.md](../engineering-kit/references/process.md) 第 2 节） | 关键文件已读，澄清问题均有明确答案 |
| 精简契约与方案确认 | 写清验收标准、实施思路与 1 推荐 + 1 备选方案，取得用户确认一次 | 不强制派 3 个 `code-architect` 对比，主对话直接给 1 推荐 + 1 备选；仅重大不可逆架构变更按需派 `product-dev:code-architect`（[定义](../../agents/code-architect.md)）；若改变已有 PRD 行为先交设计总控修订 | 简明契约/计划（需要模板时参考 `docs/_templates/feature-contract.md` 或 `docs/_templates/plan.md`） | 用户确认的验收标准与方案（或 R2 授权记录） |
| 开工建分支 | 从最新主干开功能分支，确认工作区干净 | 方案确定准备改代码时再开分支，不提前留空分支（R7） | 按项目配置的 `base` 确定主干及其所在远端（多数是 `origin`），先 `git fetch <远端> <主干>`，再从刚更新的引用显式开出：`git switch -c <分支> <远端>/<主干>`（无远程时用本地主干，先确认它是最新的）；`git status`（见套件 [process.md](../engineering-kit/references/process.md) 第 1 节） | 新分支从最新主干开出，工作区干净 |

## 4. 共用交付段（L2 / L3）

| 步骤 | 目标 | 原则 | 工具 | 过关证据 |
|---|---|---|---|---|
| 任务拆解（较复杂时） | 拆成可独立验证的纵向切片 | 2–3 个文件的小功能可直接在方案里列步骤跳过单写计划；复杂功能按 [planning.md](references/planning.md) 拆片 | [planning.md](references/planning.md)（需要模板时用 `docs/_templates/plan.md`） | 清晰的切片顺序与验收条件 |
| 逐片 TDD 开发 | 先写失败测试、再最小实现、测试转绿后提交 | Red-Green-Refactor；只动任务范围内文件；**独立测试设计子代理仅高危契约可选**（见 [build.md](references/build.md) 第 4 节） | 按 [build.md](references/build.md) 逐片开发；开发中只跑本片相关快测（见 [process.md](references/process.md)“测试的四个阶段”） | 每片有对应测试并通过，提交记录清晰 |
| 自查与测试/CI | 清零作者侧问题，确认测试与检查全部通过 | 开发期草稿分支可自由推送（`strict` 的 `pre-push` 流程例外：推送前须先完成下一步的独立复审并登记，顺序见套件 strict-process.md 第 4 节）；不靠跳过测试或改阈值变绿（R4）；**取消默认手工变异检查**（`strict` 项目——含未写 `mode` 的老项目——首次候选仍按 [strict-review.md](references/strict-review.md) 第 3 节附变异证据） | 按 [self-review.md](references/self-review.md) 快速自查；运行 `node scripts/engineering/gate/gate.mjs`（`fullTests: "ci"` 时以 PR 的 CI 全量结果为准）；`git push`、`gh pr create` | 自查清零；闸门或 CI 检查全部通过 |
| 独立复审 | 由独立上下文审 diff，合并前清零高、中级问题 | `lite` 默认做 **1 次轻量独立复审**（契约合规 + 代码质量，L3 加安全清单），直接审 diff 输出简洁清单，**免 JSON 登记与本地锁**；未改文档免一致性审。`strict` 模式按 [strict-review.md](references/strict-review.md) 走 `ek-review/1` 登记 | 派发 `product-dev:code-reviewer`（[定义](../../agents/code-reviewer.md)）或 `general-purpose`，按生效模式分流：`lite` 按 [review.md](references/review.md) 第 2 节轻量任务书；`strict`（含未写 `mode` 的老项目）按 [strict-review.md](references/strict-review.md) 第 2 节任务书派发，交回 `ek-review/1` 数据后用 `node scripts/engineering/gate/review.mjs` 登记 | 复审结论通过（无未修的高、中级问题）；低级项记入后续清单 |
| 合并与收工 | 经约定入口合并，删分支与临时文件，按需沉淀经验 | 禁止直推主干，不绕过失败检查（R7、R8、R10）；有价值的排错经验可精简记入 `docs/solutions/`（模板 `docs/_templates/solution.md`） | `node scripts/engineering/gate/merge.mjs <PR>`（`lite` 核对 CI 全绿即合并，碰到敏感文件或超过规模阈值时加 `--review "<复审者>：通过" --review-commit <被审提交完整提交号>`；`strict` 的 `pr` 流程另核对复审登记；`strict` 的 `pre-push` 流程按项目约定入口）；不直接 `gh pr merge`；收工见套件 [process.md](../engineering-kit/references/process.md) 第 7 节 | 合并完成、分支已删、四段汇报已发 |
| 验收与发布（获授权时） | 预发验证、用户验收与灰度上线各留证据 | 未要求发布时做到合并收工即止；生产发布与回滚必须单独授权（R2、R5） | 见套件 [process.md](../engineering-kit/references/process.md) 第 5 节（模板 `docs/_templates/acceptance-pack.md`） | 验收与发布记录 |

- 开发中遇到意外失败，先按 [debugging.md](references/debugging.md) 定位根因，不盲目猜改。
- 项目没装工程套件时，本节的 `gate.mjs`、`merge.mjs` 换成项目自己的检查与合并入口（见第 0 步）。
- 没有远程仓库时，“PR 与 CI”步骤标明未执行，以本机全量测试为依据，由用户决定合并。建远程仓库是外部动作，先得到用户批准（R2）。

## 5. 修 bug（L2 复杂 bug；简单 bug 可直接走 L1）

| 步骤 | 目标 | 原则 | 工具 | 过关证据 |
|---|---|---|---|---|
| 复现与定位根因 | 稳定复现并定位到具体代码位置与触发条件 | 只读排查可先做；动手改文件（加日志、`git bisect`、写测试）前须按第 1 节获批并开分支；分清实现故障还是需求缺口 | 按 [debugging.md](references/debugging.md) 第 1–3 步排查 | 复现步骤、输出与一句话根因 |
| 失败测试与最小修复 | 用失败回归测试固定问题，做最小修复并检查同类调用方 | 预期按需求/复现写，不从错实现倒推；修完搜全部调用方避免改坏其他路径 | [debugging.md](references/debugging.md) 第 5 步 + [build.md](references/build.md)“修 bug 时” | 修前失败输出 + 修后全绿 + 调用方核对结论 |
| 自查、复审与合并 | 回归测试随修复一起合并入库 | 简单单模块 bug 按 L1 免独立复审（合并入口判定须复审的除外）；跨模块或涉及数据/权限的按第 4 节做独立复审 | 第 4 节“自查与测试/CI”到“合并与收工” | 回归测试留在测试集中，合并完成 |

## 6. L1 快速路线（快改 / 小修 / 只改文档）

| 场景 | 步骤 | 说明 |
|---|---|---|
| **小新增 / 小改动 / 简单 bug** | 开分支 → 读相关代码 → 写测试并修改（TDD）→ 跑相关测试 → 简短自查 → PR 与 CI → 经合并入口合并 | 不写契约、不拆计划、不做方案对比、**默认免独立子代理复审**；超出单模块或触及核心接口/安全时立即提示升级 L2/L3；合并入口发现碰到敏感文件或超过规模阈值时，先复审再带 `--review` 与 `--review-commit` 合并，不改档位绕过 |
| **只改文档** | 开分支 → 直接修改 → 检查链接/格式 → PR 与 CI → 经合并入口合并 | 不做独立复审（R7）；涉及规则/技能正文/提示词/可执行原型按代码改动定档 |

*注：项目生效模式为 `strict`（显式启用，或未写 `mode` 的老项目）时，小新增与小改动按 [strict-process.md](../engineering-kit/references/strict-process.md) 第 4 节执行独立复审与登记。*

## 7. 装或升级工程套件

加载 `product-dev:engineering-kit`（[SKILL.md](../engineering-kit/SKILL.md)），按其第 1、2 节执行安装、漂移检查或升级（`<kit>` 为 `<插件根>/skills/engineering-kit/kit`）。回滚（第 3 节）和发布（第 4 节）需在套件源仓库检出里执行（`<kit>` 为源仓库的 `components/engineering-kit/kit`）。漂移检查与 `--dry-run` 只读可直接跑；实际安装、升级、回滚须先获用户批准（R2）。切换模式改项目 `engineering.config.json` 中的 `modules.gate.mode`（`"lite"` ⇄ `"strict"`）；注释检查未显式写时随模式变化，`fullTests` 为 `ci` 的项目切到 `strict` 时同时把 `reviewFlow` 改为 `"pr"`（见“约定”的双运行模式）。

## 用户授权“按推荐执行”后怎么推进

依据 R2：遇到待决事项直接取推荐项继续推进，不中途停下；记录代为决定的事项，收尾时集中列出一张表（事项、备选、所选、理由、能否回退）供用户逐项推翻。仍须停下的两类情况：R2 始终单独授权的事项与未授权的有费用外部动作；推荐项会推翻用户已确认的目标或范围。

## 工具缺失与宿主差异

- 调用前确认工具/子代理是否存在；不可用时采用对应替代办法并在汇报里写明，不降低核心验证标准（R4）。
- 宿主无法派发子代理时，L2/L3 的独立复审由用户另开全新会话审 diff，或按 [strict-review.md](references/strict-review.md) 第 1 节使用外部复审者。
- 可选加强（仅 Claude Code 有，不能代替必要验证）：`/simplify` 可在测试转绿后使用（用完重跑测试）；`/code-review` 和 `/security-review` 可作为额外参考。
- 不调用 `feature-dev` 自带的流程命令，只复用其三个子代理；`impeccable` 的 `PRODUCT.md`、`DESIGN.md` 与 `.impeccable/` 留在项目根目录，产品权威仍以 PRD 为准。

## 汇报

每个阶段完成时按套件 [process.md](../engineering-kit/references/process.md) 第 7 节的四段格式汇报（已完成 / 已验证 / 未执行或遗留 / 用户需知），未执行的写未执行（R5）。第三方许可见 [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)。
