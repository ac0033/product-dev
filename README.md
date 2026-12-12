# Product Dev

**面向 Claude Code、Codex、DeepSeek Harness 及其他支持 Agent Skills 的 Agent 的产品开发插件（0.8.3）。** 把一个产品想法或现有项目的改进目标，逐步变成可核对的设计、代码和交付结果。既能从零做产品、加功能、修 bug，也能只做设计、文档修改、复审、验收或工程套件维护。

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
dsh-product-dev@0.8.3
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

先由入口分流到七条路线之一（总图如下）；路线下面有对应的图，三条缩短路线共用一张。新项目和加功能各有准备阶段，后续共用同一条交付路线。修 bug 从复现和根因入手，再接到交付后半段。点击任一图可以放大查看。

### 分流 · 七条路线

入口先恢复现场、判断路线，拿不准时按高一档处理。新项目、加功能走完整路线；低风险的小新增、小改动、只改文档走缩短路线；行为与需求不符的走修 bug。装或升级工程套件是单独路线，不进交付段。除套件外，各路线最终都汇入同一条交付段。小新增、小改动做的过程中超出判断条件时升到加功能。

<a href="docs/images/routes.png"><img src="docs/images/routes.png" width="750" alt="分流总图。恢复现场后判断路线：还没有代码走新项目，新增或改变能力走加功能，低风险走小新增、小改动或只改文档，行为不符走修 bug，另有装或升级工程套件的单独路线。除套件外各路线汇入交付段，缩短路线超出条件时升档到加功能。"></a>

### 新项目 · 从想法到实施就绪

先确认需求，再用原型走查验证体验。综合评审通过、配好检查命令后，汇总总的开发方案（技术栈、能力级实施顺序、验证策略、范围边界）并经你确认（已授权按推荐执行的，按推荐写成方案并留记录），才进入交付段的任务拆解。

<a href="docs/images/new-project.png"><img src="docs/images/new-project.png" width="507" alt="新项目原流程图。恢复现场后安装工程底座，依次推进需求、原型与走查、架构、综合评审和闸门配置，最后是开发方案确认，经用户确认才进入交付段。发现需求缺口时返回需求阶段。"></a>

### 加功能 · 从现状到选定方案

先探索现有代码和行为。改变产品行为时回到设计阶段修订受影响的部分，再确认验收标准与实施方案。低风险的小新增不走这一节，不做契约和方案对比，见下面的“缩短路线”。

<a href="docs/images/feature.png"><img src="docs/images/feature.png" width="750" alt="加功能流程图。开工检查、探索和澄清后判断是否改变产品行为。需要时回设计段修订，再经过功能契约，方案对比按最小改动、结构清晰、折中三种取向各出一份蓝图（改动很小时由主对话自己比较），由用户选定方案。"></a>

### 共用交付 · 从任务拆解到发布

图中采用 PR 复审顺序。若项目配置为推送前复审，独立复审在机械闸门通过后、推送前执行。测试设计在逐片开发之前，由不写实现的子代理按场景表先写测试。生产发布按任务范围和授权执行。全量测试交给 CI 的项目（`fullTests: ci`），本机的机械闸门只做静态检查，全量测试结果以 CI 在最终提交上的结果为准。

<a href="docs/images/delivery.png"><img src="docs/images/delivery.png" width="750" alt="共用交付流程图。任务拆解后先做测试设计，再逐片开发、推送前自查。机械闸门首次候选跑全量，修复后只跑受影响部分；再经 PR 与 CI、独立复审、合并与收工，以及获准的验收与发布。独立复审首轮查全，要修时回到逐片开发，收齐再改，修后只复核增量。"></a>

### 修 bug · 从复现到回归入库

先判断是实现故障还是需求缺口。确认属于实现故障后，用失败测试固定复现条件，修复并通过相应检查。

<a href="docs/images/bug-fix.png"><img src="docs/images/bug-fix.png" width="727" alt="修 bug 原流程图。稳定复现并定位根因。需求缺口转加功能路线，实现故障写失败测试，做最小修复，核对同类问题和调用方，再复审合并并保留回归用例。"></a>

### 缩短路线 · 小新增、小改动、只改文档

低风险、单模块、需求明确的改动不走完整路线：小新增先读相关代码，小改动直接逐片开发，都不做契约、方案对比、任务拆解和测试设计，复审照做。只改文档不做独立复审，并入每周巡检。做的过程中超出判断条件（要改接口、动第二个模块），立刻升档到加功能。独立复审的次序同交付段：默认的推送前复审流程在推送之前，PR 复审流程在 PR 上。

<a href="docs/images/short-routes.png"><img src="docs/images/short-routes.png" width="750" alt="缩短路线流程图。小新增：开工检查、读相关代码、逐片开发，再走交付段后半。小改动：开工检查、逐片开发，再走交付段后半。只改文档：开工检查、直接改，再经闸门、PR 与 CI、合并，不做独立复审。"></a>

### 装或升级工程套件 · 先问环境再安装

装套件前先读本机事实，再把全量测试放 CI 还是本机、CI 放哪、本地还是云端会话、并行还是串行问清楚。你选了就按你的；没选或不知道怎么选，就按推荐：本机实际情况加“更快、更便宜、更高效、更准确”。选择写进配置，并生成对应的 CI 文件，最后配好并试跑闸门。已有配置的项目只提示，不覆盖。

<a href="docs/images/kit-install.png"><img src="docs/images/kit-install.png" width="750" alt="装工程套件流程图。先读本机事实，再看用户是否已选择；选了按用户的选择，没选或不知道按推荐，然后首次安装按选择写配置、需要时生成 CI 文件，再配置闸门并试跑。已有配置的项目只提示，不重新选择。"></a>

## 参考与许可

- **完整流程**见[入口技能](plugin/skills/product-dev/SKILL.md)：采用 L1 / L2 / L3 三档路线（默认 `lite` 轻量高速）；通用轻量细则在工程套件的[流程文档](plugin/skills/engineering-kit/references/process.md)，强合规审计（`strict` 模式）细则在 [strict-process.md](plugin/skills/engineering-kit/references/strict-process.md) 与 [strict-review.md](plugin/skills/product-dev/references/strict-review.md)。
- **组件与版本**见[组件清单](COMPONENTS.md)。可用工具随宿主而异，[入口技能](plugin/skills/product-dev/SKILL.md)的“工具缺失与宿主差异”一节说明了按路径读取内部技能和派发子代理的替代方式。
- **测试与许可**见[测试与行为用例](evals/cases.md)、[MIT](LICENSE)和[第三方声明](plugin/THIRD_PARTY_NOTICES.md)。
