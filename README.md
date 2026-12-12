# Product Dev

**面向 Claude Code、Codex、DeepSeek Harness 及其他支持 Agent Skills 的 Agent 的产品开发插件（0.9.0）。** 把一个产品想法或现有项目的改进目标，逐步变成可核对的设计、代码和交付结果。既能从零做产品、加功能、修 bug，也能只做设计、文档修改、复审、验收或工程套件维护。

内置三组协作能力：**产品设计**（需求梳理、PRD、原型与界面设计、架构与图表）、**工程实现**（代码探索、方案对比、任务拆解、开发测试与调试）、**质量与交付**（检查闸门、独立审查、PR 与合并、验收与获授权的发布）。一个入口按任务选择需要的阶段，沿用项目规则，保留阶段产物与验证证据，帮助你减少遗漏、反复解释和交接断层。各阶段执行依赖[宿主提供的工具](INSTALL.md)。

[快速开始](#快速开始) · [怎么用](#怎么用) · [流程图](#流程图) · [参考与许可](#参考与许可)

## Product Dev 怎么推进一次任务

你从**同一个入口**描述目标、现状和想先做到哪一步。Product Dev 默认采用 **`lite` 轻量高速模式**（开发期功能分支自由推送、关闭高频编辑打扰、按三档路由推进；仍硬保护主干与敏感操作授权，合并只经 `merge.mjs` 并核对 CI 全绿），需要强合规审计（`ek-review/1` JSON 登记、推送前全量闸门、`merge.mjs` 合并锁）时，把项目 `engineering.config.json` 的 `modules.gate.mode` 改为 `"strict"` 即可切换或回退（`fullTests` 为 `ci` 的项目同时把 `reviewFlow` 改为 `"pr"`）。

1. **三档分流。** 先只读恢复现场，按风险分流到 **L1 Quick**（单模块快改/小修/纯文档，免独立子代理复审；合并入口发现碰到敏感文件或改动过大时仍要求复审）、**L2 Standard**（日常常规功能/复杂 bug，只读探索澄清 → 方案确认一次 → 开分支 TDD → 1 次轻量独立复审）或 **L3 Full**（新产品/高危架构，先定需求与方案再一次性装底座，附安全清单）。用户一句话即可直接指定档位。
2. **轻量推进与验证。** 改代码坚持 TDD 测试先行，开发期只跑受影响快测、允许自由推草稿分支；合并前由测试/CI 与该档要求的独立复审把关，不绕过失败检查。
3. **交付与沉淀。** 合并后清理分支与临时文件，按四段格式汇报（已完成 / 已验证 / 未执行或遗留 / 用户需知）；有价值的排错经验可精简记入 `docs/solutions/` 供后续复用。

## 快速开始

**让 Agent 替你装。** 把下面这段话原样发给你正在用的 Agent。读到本仓库的 Agent 也可以直接照做。

```text
安装 Product Dev 插件，只用下面写明的命令和来源。先用你所在宿主的 list 命令查一下：已经装了 product-dev@ac0033-skills 就不要重复安装，只告诉我版本号；装了但没启用的也不重装，Claude Code 运行 `claude plugin enable product-dev@ac0033-skills`，其他宿主告诉我去插件设置里启用。Claude Code：运行 `claude plugin marketplace add ac0033/skills`，再运行 `claude plugin install product-dev@ac0033-skills`，然后用 `claude plugin list` 确认 product-dev@ac0033-skills 的 Status 是 enabled。Codex：运行 `codex plugin marketplace add ac0033/skills`，再运行 `codex plugin add product-dev@ac0033-skills`，然后用 `codex plugin list` 确认它的状态是 `installed, enabled`（`not installed` 不算）。DeepSeek Harness、OpenCode 等其他 Agent：读取 https://raw.githubusercontent.com/ac0033/product-dev/main/INSTALL.md，按其中“给 Agent 的安装步骤”一节安装。add 或 install 提示已存在时，以 list 的结果为准，不算失败。其余命令失败时把命令和输出原样告诉我。装完告诉我版本号，并提醒我新开会话后用 product-dev 入口开始。
```

每一步的验证办法和注意事项见[给 Agent 的安装步骤](INSTALL.md#agent-install)。想自己动手，按下面对应的宿主安装。

### Claude Code

在终端安装。

```bash
claude plugin install product-dev --marketplace ac0033/skills
```

较早的版本可以在终端分两步安装。

```bash
claude plugin marketplace add ac0033/skills
claude plugin install product-dev@ac0033-skills
```

打开 Claude Code，在输入框用 `/product-dev:product-dev` 加上你的任务。若在现有会话安装后尚未看到入口，可运行 `/reload-plugins` 或重新启动 Claude Code。

### Codex

在终端运行下面的命令。需要支持 `codex plugin` 子命令的 Codex CLI。

```bash
codex plugin marketplace add ac0033/skills
codex plugin add product-dev@ac0033-skills
```

在 Codex 桌面端的输入框技能列表选择插件下的 `product-dev`。CLI 中可用 `/skills` 选择 `product-dev:product-dev`。桌面端若仍显示旧列表，可重启后再试。

### DeepSeek Harness

在网页版或桌面版打开 **Plugins → Add plugin**，输入下面的包名和版本号，安装后启用。

```text
dsh-product-dev@0.9.0
```

在输入框用 `/product-dev` 加上你的任务。命令行安装和不装插件的用法见[其他 Agent 安装指南](INSTALL.md#deepseek-harness)。

### 其他 Agent

安装一个自包含的 `product-dev` 技能包即可。按[其他 Agent 安装指南](INSTALL.md)导入或配置，保留包内资料和脚本。

### 试一句

> 我想做一个给读书会用的活动报名工具。先梳理参与者和组织者的需求，给出第一版范围和验收标准。等我确认需求后再做原型。

<a id="upgrade"></a>

<details>
<summary><strong>升级已有的 GitHub 市场安装</strong></summary>

市场名和插件名保持不变。已有市场安装无需卸载，运行下面的更新命令即可切换到独立仓库的版本。

Claude Code 在终端运行下面的命令，然后重新启动。

```bash
claude plugin marketplace update ac0033-skills
claude plugin update product-dev@ac0033-skills
```

Codex 在终端运行下面的命令，然后重新启动桌面端。

```bash
codex plugin marketplace upgrade ac0033-skills
codex plugin add product-dev@ac0033-skills
```

</details>

## 怎么用

在目标项目目录开始对话。把**目标、已知约束、你希望停下确认的阶段**交给 Product Dev。比如把「加个候补」说成「给活动报名加候补，按报名时间递补。先写清规则和验收标准，等我确认后再实现」。

| 你要做什么 | Product Dev 先做什么 | 你能用什么验收 |
| --- | --- | --- |
| 从零做一个读书会报名工具 | 建立工程底座，梳理用户、问题与范围 | 需求文档、可操作原型、架构和实施交接 |
| 给现有报名页加候补 | 核对报名流程，找出受影响的行为 | 功能契约、边界用例、方案与验证证据 |
| 修复取消报名仍占用名额 | 复现问题、定位根因并写失败测试 | 修复与回归测试，可对照修前和修后的结果 |
| 改按钮文案或补安装说明 | 判断影响范围，走小改动或纯文档路线 | 对应改动和检查结果 |
| 检查工程套件版本 | 对照安装状态和项目差异 | 漂移清单与可审的升级范围 |

询问可行性时，Product Dev 先做只读分析。明确要求实施时，它在授权和项目规则内推进。新项目的工程底座安装会先说明目标目录。生产发布、回滚和破坏性迁移需要对应授权。

**工程套件需要单独安装吗？** Product Dev 已带 `engineering-kit`，可以直接读取规则和调用随附脚本。新项目在获准开工后，把规则、模板和闸门同步进项目。已有项目沿用自己的检查机制，需要引入或升级套件时再按授权同步。

## 流程图

入口先恢复现场、读出项目的运行模式（`lite` 或 `strict`），再按风险分到三档之一；装或升级工程套件是单独的路线。三档最终都汇入同一条交付与合并路线：装了工程套件的项目，合并只经 `merge.mjs`，核对最终提交的 CI 全绿；没装套件的项目沿用自己的检查、复审和合并入口。点击任一图可以放大查看。

### 分流 · 三档路线

L1 Quick 处理单模块低风险的小新增、小改动、简单 bug 和只改文档；L2 Standard 处理常规功能和需要先定位根因的复杂 bug；L3 Full 处理新产品和高危架构变更。你可以一句话直接指定档位；L1 做的过程中超出单模块、触及核心接口或安全，会提示升到 L2 或 L3。

<a href="docs/images/routes.png"><img src="docs/images/routes.png" width="750" alt="分流总图。恢复现场后判断档位：低风险走 L1 快改，常规功能或复杂 bug 走 L2，新产品或高危架构走 L3，另有装或升级工程套件的单独路线。L1 超出单模块时升档。三档都经自查、PR 与 CI，再到独立复审与合并（装了套件的项目经 merge.mjs，图示复审顺序适用于 PR 流程，strict 的 pre-push 流程在推送前复审并登记）；L1 默认免复审，碰到敏感文件或大改动时机械升档，先复审再合并。"></a>

### L1 · 快改、小修、只改文档

不写契约、不拆计划、不做方案对比，默认免独立子代理复审。开分支、读代码、测试先行、跑相关测试，经 PR 与 CI 后由合并入口合并。合并入口发现改动碰到敏感文件，或非文档改动超过 8 个文件 / 300 行时，要求先做独立复审，再带 `--review` 与 `--review-commit` 合并，不能靠自行定成 L1 绕过。只改文档不做独立复审，但规则、技能正文、提示词和可执行原型按代码改动定档。

<a href="docs/images/short-routes.png"><img src="docs/images/short-routes.png" width="750" alt="L1 快速路线流程图。小新增、小改动、简单 bug：开分支、读相关代码、写测试并修改、跑相关测试与简短自查、PR 与 CI、经合并入口合并。只改文档：开分支、直接修改、检查链接与格式、PR 与 CI、经合并入口合并，不做独立复审。发现超出单模块时升到 L2 或 L3；合并入口判定碰到敏感文件或大改动时，先做独立复审再合并。"></a>

### L2 · 常规功能，从现状到选定方案

先只读探索并把问题一次问完，不开分支。再写精简契约，给出 1 个推荐加 1 个备选方案，由你确认一次；只有重大不可逆的架构变更才另派架构子代理。改变已有 PRD 行为时先交设计总控修订。方案定下后才从最新主干开分支，进入共用交付段。

<a href="docs/images/feature.png"><img src="docs/images/feature.png" width="750" alt="L2 常规功能流程图。探索与澄清保持只读，判断是否改变已有 PRD 行为，是则先交设计总控修订；然后做精简契约与方案确认，给出一个推荐方案和一个备选，用户确认一次，重大不可逆架构变更才另派架构子代理；确认后从最新主干开分支，进入交付段。"></a>

### L3 · 新产品与高危设计

先定需求，再按需做原型与走查，把技术栈、实施顺序和验证策略合并成一次方案确认，然后才一次性装工程底座并配好闸门（默认 `lite`）。已有项目的高危变更也走需求与方案确认，但不重装底座，沿用项目自己的检查与合并入口。只做设计时到方案确认为止。

<a href="docs/images/new-project.png"><img src="docs/images/new-project.png" width="650" alt="L3 新产品与高危设计流程图。恢复现场后写需求 PRD；需要原型的产品做原型与走查，发现缺需求返回 PRD；无界面项目或获准跳过原型的快速 MVP 直接进入方案；再做架构与开发方案并一次确认。新项目随后装工程底座与配闸门，已有项目的高危变更不装底座，沿用自有入口；最后进入交付段，附安全清单。"></a>

### 共用交付 · L2 与 L3

较复杂的任务先拆成可独立验证的切片，再逐片测试先行开发。自查与测试通过后推 PR 等 CI；`fullTests` 为 `ci` 的项目，全量结果以 PR 上的 CI 为准。`lite` 下做 1 次轻量独立复审（L3 加安全清单），`strict` 下按 `ek-review/1` 登记。图中采用 PR 复审顺序；`strict` 且配置为 `pre-push` 的项目，独立复审在推送前完成并登记。复审要修时回到逐片开发，修齐再合并。生产发布与回滚须单独授权。

<a href="docs/images/delivery.png"><img src="docs/images/delivery.png" width="750" alt="共用交付流程图。任务拆解（较复杂时）、逐片 TDD 开发、自查与测试及 CI，再到独立复审：lite 做一次轻量复审，strict 按 ek-review/1 登记，pre-push 流程的复审先于推送；复审要修时回到逐片开发，通过后合并与收工（装了套件的项目经 merge.mjs，未装套件的沿用项目自己的入口），获授权时再做验收与发布。"></a>

### 修 bug · 简单走 L1，复杂走 L2

先稳定复现并定位根因，只读排查可先做，改文件前须获批并开分支。属于需求缺口的转 L2 加功能路线；属于实现故障的，用失败回归测试固定问题，做最小修复并查同类与调用方。简单单模块 bug 免独立复审（合并入口判定须复审的除外），跨模块或涉及数据、权限的做独立复审，回归测试随修复入库。

<a href="docs/images/bug-fix.png"><img src="docs/images/bug-fix.png" width="727" alt="修 bug 流程图。复现并定位根因，需求缺口转 L2 加功能路线，实现故障则写失败回归测试、做最小修复、查同类与调用方，再自查、复审与合并，简单单模块 bug 默认免复审；跨模块、涉及数据或权限，或碰到敏感文件、大改动的须复审，回归测试入库。"></a>

### 装或升级工程套件 · 先问环境再安装

装套件前先读本机事实，再把全量测试放 CI 还是本机、CI 放哪、本地还是云端会话、并行还是串行问清楚。你选了就按你的；没选或不知道怎么选，就按推荐：本机实际情况加“更快、更便宜、更高效、更准确”。首次安装默认写入 `mode: "lite"`，需要时生成对应的 CI 文件，最后配好并试跑闸门；要强合规审计时再切到 `strict`。已有配置的项目只提示，不覆盖。

<a href="docs/images/kit-install.png"><img src="docs/images/kit-install.png" width="750" alt="装工程套件流程图。先读本机事实，再看用户是否已选择；选了按用户的选择，没选或不知道按推荐，然后首次安装默认写入 lite 模式、需要时生成 CI 文件，再配置闸门并试跑；需要强合规审计时再切到 strict。已有配置的项目只提示，不重新选择。"></a>

## 参考与许可

- **完整流程**见[入口技能](plugin/skills/product-dev/SKILL.md)：采用 L1 / L2 / L3 三档路线（默认 `lite` 轻量高速）；通用轻量细则在工程套件的[流程文档](plugin/skills/engineering-kit/references/process.md)，强合规审计（`strict` 模式）细则在 [strict-process.md](plugin/skills/engineering-kit/references/strict-process.md) 与 [strict-review.md](plugin/skills/product-dev/references/strict-review.md)。
- **组件与版本**见[组件清单](COMPONENTS.md)。可用工具随宿主而异，[入口技能](plugin/skills/product-dev/SKILL.md)的“工具缺失与宿主差异”一节说明了按路径读取内部技能和派发子代理的替代方式。
- **测试与许可**见[测试与行为用例](evals/cases.md)、[MIT](LICENSE)和[第三方声明](plugin/THIRD_PARTY_NOTICES.md)。
