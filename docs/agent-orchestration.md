# Boardx Agent Runtime：审查、架构与对照实验

对应 `REQ-085`。审查基线为 `cce530d` 与当时工作区已接入的器件库、仿真、SI/PI、SCH DEV、上下文与记忆代码。下文区分产品入口、历史入口和实验结果。

## 现有执行链路

```mermaid
flowchart LR
  Desktop["Tauri: 进程监管 / 命令批准 / EDA 窗口"] --> Runtime["Node: Express loopback"]
  UI["React: 项目 / 聊天 / 输入排队"] -->|"POST tasks/stream: 项目、会话、回复、目标"| Runtime
  Runtime -->|"NDJSON: 回复、询问、工具回执、图片"| UI
  UI -->|"SQLite 可见聊天投影"| Chat[(聊天历史)]
  Runtime --> Session["Pi createAgentSession"]
  Session -->|"分支与消息"| JSONL[(Pi JSONL)]
  Session -->|"提示、工具 schema、历史投影"| Provider["ModelRuntime / 兼容模型"]
  Provider -->|"文本、工具调用、停止原因"| Session
  Session --> Tools["Pi 工具执行 / Boardx 目标与写入保护"]
  Tools --> EDA["嘉立创官方 CLI / 领域 SDK"]
  Tools --> Worker["Python / ngspice / PDFium / 后台计算"]
  Tools --> MCP["配置 MCP / LCSC / 检索"]
  Session -->|"长程写入意图、回读、复核"| Journal[(前台工程记录)]
  Session -->|"可选 DEV 观测"| Trace[(SCH DEV 事件和证据)]
  Legacy["历史 Temporal Worker / HTTP 阶段入口"] -->|"单阶段执行"| Session
```

| 环节 | 代码证据与边界 |
| --- | --- |
| 桌面、桥接 | [`src-tauri/src/pi_runtime.rs`](../src-tauri/src/pi_runtime.rs) 管理本机进程和健康状态；[`src/App.tsx`](../src/App.tsx) 发起流式聊天、排队、停止和插入，按活动 ID 原地更新 UI，另外持久化可见聊天。[`command-harness.ts`](../apps/pi-runtime/src/command-harness.ts) 协商命令授权，Rust 执行；工作目录约束不是 OS 沙箱。 |
| 会话和循环 | [`server.ts`](../apps/pi-runtime/src/server.ts) 的 `runPiTask` 按回复创建 Pi Session，按 `conversationId` 打开 JSONL，恢复同一会话分支，通过 `session.prompt` 进入 Pi 循环，处理事件与生命周期；完成后取消订阅并释放 Session。Pi 1.8.0 `pi-agent-core/dist/agent-loop.js` 决定下一轮；模型产出工具调用，Pi 执行并投回结果，消费 steering 与 follow-up，必要时压缩或重试。当前不同聊天可并行；同一聊天的并发请求由 Runtime 进程内拒绝。 |
| Provider | [`ai-models.ts`](../apps/pi-runtime/src/ai-models.ts) 用 Pi 注册 OpenAI Completions/Responses、解析活跃与质量/快速角色。默认聊天没有按步骤切换模型；质量复核是独立 `completeSimple`，不是可调工具的子 Agent。兼容模型价格默认为零；这不能当实际费用。 |
| 工具与技能 | `server.ts` 的 `currentTools`、`designTools`、`createSession` 依次发现、绑定、替换、裁剪和包装工具。 [`mcp-tools.ts`](../apps/pi-runtime/src/mcp-tools.ts) 转发发现的 schema 与调用。 [`agent-policy.ts`](../apps/pi-runtime/src/agent-policy.ts) 提供基础策略， [`prompt-skills.ts`](../apps/pi-runtime/src/prompt-skills.ts) 根据可用工具暴露技能目录，在后续模型请求投影所选 Markdown；每个回复重新选择。动态技能已经存在；大部分工具 schema 仍随会话声明，加载技能不会授予工具权限。 |
| Python 与 JavaScript | [`python-runtime.ts`](../apps/pi-runtime/src/python-runtime.ts) 每次启动受控 Python 进程；脚本可组合领域 SDK，跨调用靠脚本、快照和产物，不保留活对象。ACL 是打包环境保护，不是通用隔离。JS 已在 Node Runtime、嘉立创原生脚本和封装 SDK 中使用；普通聊天未注册通用持久 JS 会话。不要把不可信脚本放进 Node 进程执行。 |
| 嘉立创 | [`easyeda-cli.ts`](../apps/pi-runtime/src/easyeda-cli.ts) 管理原生 CLI、绑定、会话确认和超时；其脚本通过 `easyeda-schematic.ts`、`schematic-sdk.ts`、`easyeda-pcb.ts` 等发起。 [`easyeda-extension-bridge.ts`](../apps/pi-runtime/src/easyeda-extension-bridge.ts) 与 [`apps/easyeda-l2-extension`](../apps/easyeda-l2-extension/src/index.ts) 保留 WebSocket 桥和方法分派，作为部分调用路径的兼容基础设施；不能假设每个原生工具已统一到这一桥。 |
| 计算 Worker | [`simulation-experiment.ts`](../apps/pi-runtime/src/simulation-experiment.ts) 用容量为 2 的作业泵，独立运行 ngspice 进程；可批量输入、取消、查进度与结果，重启后能读取产物，未结束作业标识为中断。PDFium 原生读取也有独立 worker。原理图后台准备可并行，写入通过领域锁；这里没有创建额外 LLM。 |
| 历史流程 | `/api/designs[/stream]` 仍可显式进入 [`hardware-design-graph.ts`](../apps/pi-runtime/src/hardware-design-graph.ts)；`/api/designs/stages/stream` 支撑 [`apps/temporal-worker`](../apps/temporal-worker/src/workflow.rs) 的分阶段、心跳、审批及有限重试。普通聊天没有调度这两个入口；`DEC-035` 指定关应用后不继续前台设计。Temporal Worker 的内存事件列表也不是持久聊天日志。 |
| 上下文、记忆与回放 | `REQ-083` / `DEC-051` 在 Pi 附加 TOON、只读历史观察归档与项目约束投影；详见 [上下文和记忆审查](agent-context-memory.md)。 [`chat-history-store.ts`](../apps/pi-runtime/src/chat-history-store.ts) 保存 UI 历史，与 Pi JSONL 有不同用途；继续对话以 Pi 历史为准，缺历史才用有限的客户端回退。不要把摘要、记忆或聊天历史当 EDA 当前版本。 |
| Trace 与评测 | 工作区的 `apps/pi-runtime/src/sch-dev/capture.ts` 关联请求、工具、原生步骤、可见事件、用量与压缩，过滤私有内容。同目录的 `experiment.mjs` 已有配对、预算、隔离检出、模型匹配和回归拒绝。现有真实 EDA、SDK、实板 SI/PI 与求解器测试可作为领域验收，不等同于架构对照。 |

### 主要缺口及实证

1. **回复终止曾代替任务验收。** `runPiTask` 曾在 `stop` 就调用 `ForegroundDesign.finish()`，后者只检查是否有待回读，连「当前只能提供建议」也可能关闭同一 `runId`。本阶段要求当前最终复核通过，未通过或存在未知写入时保留运行记录；后台图页需按回执 ID、工程和图页从保存历史确认已验证、未改动或已撤回；输出截断单独失败。质量模型 `PASS` 只表示通过该层复核，客观电气、几何、保存校验仍以领域回执为准。工具调用中断或异步作业提交也不能当交付成功。
2. **Steering 不会重写当前模型批次。** Pi 1.8.0 的 `getSteeringMessages` 在当前批次之后消费。插入受理和实际应用是两个边界；待应用期间，前台设计不再派发经过 `ForegroundDesign.write` 的新写入。已发出的写入继续靠回执判定。实际应用或用户续接后失效旧检查点，保留最初目标、最近三条修正和写入账本给独立复核。普通聊天、直接 API、域级作业各有自己的控制边界，尚未统一为跨入口的编辑租约。
3. **需要按作用域理解并发。** [`design-document-write-lock.ts`](../apps/pi-runtime/src/design-document-write-lock.ts) 按文档种类串行，覆盖 Runtime 内的部分入口，不能锁住另一个进程或用户画布。PCB 的 [`pcb-write-journal.ts`](../apps/pi-runtime/src/pcb-write-journal.ts) 在写入前按项目预留并保留超时未知状态；原理图 SDK 支持部分落盘记录、旧版本拒绝和独立回读。`REQ-070` 实机证明离线嘉立创对活动 PCB 没有经验证的独占/条件写入；文件锁和旧候选导入都不能阻止后来的人工作业被覆盖。活动板维持现有写入边界，隔离候选可以发布到新目录。
4. **重复失败和预算需要分层。** 普通 Pi 循环根据模型与工具反馈继续。前台设计现在在完整回合边界拦截连续三组调用相同且全部失败的批次，另有单回复 96 个主模型回合上限。比较基于工具名和参数序列，暂不做近似重复识别；对成功轮询、相似参数死循环、单调用长期挂起仍靠域工具时限或后续观测。此上限不含底层 HTTP 重试、压缩、缓存预热或质量模型。实验的请求和 Token 限额另由 SCH DEV 统计；不得把任一软限额表述为真实账单封顶。
5. **注册、权限、可执行性和观测相互交叉。** `createSession` 在多个列表间按名字替换工具，模式过滤与领域动作锁混在入口；`maxToolCalls` 只为部分历史工作项启用。生产前台 SQLite、领域写入账本、Pi JSONL 和诊断 SQLite 是不同生命周期，不能通过“最近一条聊天”推断工程是否已更改。优化优先把入口收敛到现有工具执行链路和领域回执；注册或调度重构要有实际负载/错误证据。

## 外部研究：可迁移的结果及限制

| 工作 | 验证或公开机制 | 在 Boardx 如何使用 |
| --- | --- | --- |
| [Towards a Science of Scaling Agent Systems, v3](https://arxiv.org/html/2512.08296v3) | 260 配置、六基准；工具、提示、预算受控。金融可拆分任务相对最佳结果 +80.8%，顺序规划最低 −70.0%；全基准交叉验证 R² 约 0.37～0.41。发现工具较多时有协作开销。 | 测量拆分度、工具密度及交接；不把论文阈值、收益或回归公式复制成 Boardx 策略。 |
| [Strong Single Agent / OneFlow](https://arxiv.org/html/2601.12307v1) | 多轮单会话可匹配若干同构流程，利用 KV 缓存；异构匹配是个别先导实验。 | 对照单会话角色切换、独立上下文、仅增加推理次数；分供应商实测缓存与账单。 |
| [Why Do Multi-Agent LLM Systems Fail?](https://arxiv.org/html/2503.13657) | 7 框架、1,600 多带注释轨迹，14 种失效模式；分类包括错位、验证不足、提前终止。 | 用故障注入检查通信、停止和验收；分类频率不代表 EDA 分布。 |
| [Equal Thinking Token Budgets](https://arxiv.org/html/2604.02460v2) | 三模型族的多跳推理，同思考预算下单 Agent 匹配或优于所测 MAS；API 思考 Token 行为可制造预算偏差。 | 推理量未知时标“不具可比性”，不要用输出 Token 代替隐藏推理计数；不能外推并行文档和状态变化任务。 |
| [AnalogAgent](https://arxiv.org/html/2603.23910v1) | 30 个模拟电路任务，用生成/优化/整理与仿真反馈，小样本中 GPT‑5 97.4% Pass@1；角色、上下文、记忆和优化均是系统组件。 | 独立测编译可用性、数值断言和跨任务迁移；不能拿该结果证明多 Agent 在活动原理图或 PCB 上更优。 |
| [Complexity Trap](https://arxiv.org/abs/2508.21433)、[ACE](https://arxiv.org/abs/2510.04618)、[ACM](https://arxiv.org/abs/2607.23809)、[Context-Folding](https://arxiv.org/abs/2510.11967)、[LongMemEval](https://arxiv.org/abs/2410.10813) | 分别评估观察遮盖、渐进知识维护、模型选择性卸载/恢复、受训练的上下文分支折叠、跨会话记忆/更新与拒答。任务、训练和评价口径不同。 | 复用 `REQ-083` 已有 Pi 观察归档与版本约束。通过 Artifact 引用保留分支证据；子 Agent 数量、记忆共享和运行时状态一致性须独立验收。 |
| [SWE-agent ACI](https://arxiv.org/abs/2405.15793)、[CodeAct](https://arxiv.org/abs/2402.01030)、[τ-bench](https://arxiv.org/abs/2406.12045) | 可操作界面影响模型表现；可执行代码可压缩多操作；用最终环境状态与多次成功概率评价稳定性。 | 试验少量强接口、脚本和清晰错误，比脆弱的长提示更直接。以最终网表/工程版本和真实数值结果打分。 |

| 成熟实现 | 机制与代价 |
| --- | --- |
| [Pi](https://github.com/earendil-works/pi) | `AgentSession`、工具钩子、分支及压缩允许应用拥有外围策略；本仓库 Pin 1.8.0 的包还提供 `setActiveTools`、tool-search 与 codemode 扩展接口。这是实现候选，Boardx 未普遍启用；Pi 本身不提供 OS 沙箱。 |
| [OpenCode V2](https://opencode.ai/docs/agents/) | 具名角色组合 Prompt、偏好模型和权限；可在不同任务使用子会话。权限和 UI 可见性分开，固定分身仍需明确交接。但代码工作区语义不能当作嘉立创事务。 |
| [Codex 源码](https://github.com/openai/codex/blob/main/codex-rs/core/src/agent/control/spawn.rs) | 申请子任务资源槽、区分新建/继承分支、维护状态、独立分工。可借鉴子任务预算与状态回收；继承全历史或共用编辑状态会增加协调成本。 |
| [OpenHands SDK](https://docs.openhands.dev/sdk/arch/overview) / [Conversation Fork](https://docs.openhands.dev/sdk/guides/convo-fork) | 事件化会话区分工作区与执行环境，fork 可深拷贝历史、配置和工作区元数据。复制元数据不等于隔离真实工程；因此 Boardx 应传不可变引用和必要约束。 |
| [SWE-agent 配置](https://github.com/SWE-agent/SWE-agent/blob/main/config/default.yaml) | 接口、历史处理、检查提交单独配置；可学习短且可观察的工具反馈和提交前检查。代码修复测试本身不提供 EDA 规则。 |
| [Claude Code](https://code.claude.com/docs/en/sub-agents) / [Anthropic Research](https://www.anthropic.com/engineering/multi-agent-research-system) | 公布上下文隔离、工具范围、按需委派及并行检索经验。研究任务分解比长串共享设计更自然；案例系统的成功率和开销不能当成 Boardx 实测。 |
| [LangGraph](https://docs.langchain.com/oss/python/langgraph/persistence) / [Temporal](https://docs.temporal.io/activity-definition) | checkpoint、可暂停步骤和持久编排适合真实跨进程需求；Temporal 重试可能覆盖实际执行成功但没有完成回报的活动。图的状态重放不提供外部工程写入幂等。 |

## 目标架构与采用条件

**单主 Pi 是对照基线。** 框架处理状态、权限、预算、写入重核与证据；模型保留计划、工具选择、布局和明确走线路径。继续使用简单任务的直接调用；多阶段目标采用按需检查点，等实测证明任务受依赖复杂度阻塞再引入选用的任务图。设计目标用显式版本与验收条件表达；已保存产物仍属于其原始工程 revision，目标变化后仅将相关结论标为待验证。首阶段采取保守的检查点失效，先不推断细粒度影响关系。

| 候选 | 何时进入对照 | 对照中的关键风险 |
| --- | --- | --- |
| A 单 Agent | 所有任务必须有强基线：现有 Pi + 同一档模型与工具。 | 长任务可能有上下文干扰、盲点；与一次无工具请求对照会高估多 Agent。 |
| B 单 Agent + 动态技能 | SCH→仿真、跨领域连续收敛，已有能力可以直接复用。 | 适时加载、文档注入和缓存前缀变化；是否收益需看真实调用与任务质量。 |
| C 固定角色流水线 | 稳定且输入输出契约明确，或有低能力模型且单 Agent 任务完成率很低。 | SCH、PCB 或选型反复交叉时交接损耗、阶段返工、隐性成本。保留历史入口作为对照候选。 |
| D 分层多 Agent | 可拆子问题有独立目标，存在高价值独立审查或不同求解策略。 | 状态和预算跨多层传播，增加生命周期与错误归因复杂度；首阶段无递归。 |
| E 按需子 Agent | 资料独立阅读、候选器件/拓扑并行、隔离审查。在并排相同工具、预算和证据条件下测量。 | 重复读取、丢约束、意见互相强化、活工程写冲突。验收前只在离线实验使用。 |
| F 混合：主 Agent + 确定性计算 + 可选委派 | 仿真扫参、波形和规则由 Worker/Engine；少量独立增益任务才引入 LLM 隔离。 | 异步状态和失败语义需清楚，不能把更多模型调用或 Worker 并行误算为委派增益。 |

应用边界：Skill 表达专业知识、单位、顺序与设计约束；SDK 保留以代码组合的领域对象与操作；Tool 提供少量可发现入口及真实回执；Worker 管理计算容量、取消、作业生命周期；Engine 做数值、几何与规则。版图、封装、库、制造检查、SI/PI 不因领域不同就需要 Agent。设计取舍、资料解释和欠约束时的下一步才需要模型。

**任务与证据契约。** 简单任务以回复结束；长任务可按需引用任务目标、依赖、验收、快照及产物。Worker 或候选任务的输入至少包含 `taskId`、目标、约束、允许工具、预算、源版本或内容摘要；结果要区分事实/推断、校验、待查项与产物 ID、证据来源。对于模型独立审查，优先给未带原设计结论的需求和权威证据；比较确定性验证、单 Agent 自审、独立同模型、独立异构模型的新增检出率与误报率。

长程流程只有在明确出现依赖、阻塞或跨回复等待时才引入持久任务节点。建议的最小记录及状态规则如下，作为后续对照方案：

| 记录 | 需要保留的字段和状态规则 |
| --- | --- |
| 目标 | `runId`、目标修订、验收条件；用户修正产生新修订。初版保守废止旧结论，同版本和同依赖明确时才重用核验。 |
| 工作项 | 一个可派发的意图、依赖、运行状态、引用对象、预期结果、硬限额。无依赖可并行，有未满足前置条件转为阻塞；候选或可选工作按实际输入决定。 |
| 工件与验证 | 记录 `runId`/任务 ID、输入内容和工程修订、验证器版本、输出引用。完成、部分完成、失效和未知状态分开；依赖变更可以失效验证，历史工件仍保留。 |
| 重试与恢复 | 每次运行有独立 attempt ID。没有副作用的超时可有界重试；有副作用且结果不明时转为待核对，读取原对象或域日志。任务计划的失败不自动撤销第三方软件已保存的工程。 |
| 实时进度 | 继续使用可见 `design_run`、插入确认、工具和检查点事件；跨连接恢复后应以已持久事件游标续订，校核重放幂等。运行超时、断开订阅与用户明确取消分别记录。 |

**工程修改。** 默认主 Agent 通过领域工具成为唯一发起者；外部用户仍可修改，因此以版本和权限约束为主。按页准备、发布隔离候选可并行；原子提交或协作独占未经验证时，禁止以“重读后立即覆盖”当作提交。未来的 `ChangeSet` 元数据应含项目/文档、基线与依赖版本、作用集合、验证证据和操作 ID；回执区分拒绝、已执行、部分执行、已保存和未知。恢复采用独立读回、核实、仅补差异，不能以通用重试替代领域补偿和拒绝策略。

**实时控制。** 产品已有流式输出、排队、插入和停止；前台续接复用同一 `runId` 和 EDA 回读。聊天存储和时间线区分「待最终复核」「待核对写入」「回复失败」；浏览器隔离回放验证了两种待办状态从 `done.designStatus` 到页面和历史记录的映射。真正 pause/resume、断线重连事件游标、内存队列持久化和应用关闭后继续是不同能力；当前补丁实现结案/停止边界。新异步计算首先扩展已验证的领域 Worker。

**模型切换与预算。** 先保持同一会话模型和工具面，提高会话连续性；独立质量模型只在高影响决策和验收中按现有配置调用。后续对照将角色能力、模型切换、上下文隔离、调用次数分别启用。切换应位于工具批次边界且已处理未决写入，按目标模型能力重新投影图片、工具和上下文，以最新工程版本恢复，而非直接重放失败动作。产品回合上限、子任务预算、确定性作业资源、供应商实际费用四级分别计量；不可用的思考 Token、命中成本和账单必须保留为未知。

## Benchmark 验收矩阵

对照组固定同一版本、工具、夹具、可用上下文和目标。逐项启用技能、代码接口、固定角色、独立上下文、条件调度和独立审查；另设等资源组与资源充足组。按任务取样，随机交替组顺序；先开发用例，保留不会用于调参的整组任务。

| 任务族 | 可复用夹具和客观终点 |
| --- | --- |
| 连续局部任务 | 元件属性、移动和线修改：实际对象、稳定 ID、非目标对象不变、同一工程版本的双网表与保存后重开。 |
| 连续复杂任务 | MCU/多页 SCH、PCB 局部编辑、仿真后修订：约束、ERC/DRC、逐脚连接、原生图及手工标注；不得用只读演示替代实机写入。 |
| 可拆分任务 | 多份资料、器件候选和互不依赖的数值分析：每个字段同原厂证据或确定性参考对比，检查返回对象、单位、证据、汇总缺失率和墙钟。 |
| 独立审查 | 注入实际引脚、方向、悬线、几何、模型与制造约束缺陷；计算召回、误报和阻断写入成本。 |
| 长程与恢复 | 在调用中插入新约束、截断、模型超时、CLI 部分保存、压缩或 Runtime 重启；验收不误结案、不重复写、恢复所需请求及版本核对。 |

同一推理量实验必须有可核实的推理 Token；同时统计主、辅助、复核和子任务的请求、总输入、命中读、创建、输出、已知推理、首个可见文本、工具时延、墙钟与成功率。成本只有可核实账单才记实际值；报告成功任务成本、超限、失败原因及分布。等耗时、等实际费用与等质量边界分别报告。单次合成重放只验证机制，不做“最终架构选型”。

### 首阶段验证

- `node --test tests/agent-orchestration-runtime.test.mjs` 实际启动产品 Runtime 和 Pi，模型为本地脚本化 SSE。25 次模型请求覆盖短任务、技能延迟声明、未复核收尾及原 `runId` 续接、独立复核后结案、实时插入拦截旧批次、输出截断、三次重复失败上限、子任务权限、工件证据及父回复取消。额外实测主动断开聊天 HTTP 流会取消进行中的模型请求；同一 Runtime 中由客户端发新回复后，续接原 `runId` 并保持 `review_required`。它不评估模型智能或 EDA 绘制质量，也不代表服务端支持流事件游标重放。
- 用 `git show cce530d:apps/pi-runtime/src/foreground-design.ts` 载入原类，与候选共用相同的直接结案夹具。没有最终复核时，原类记录 `finished`；候选返回 `review_required`，不写结束事件。前台 SQLite 单测覆盖待回读不结案、后台页回执跨回复、写后最终复核失效、用户修正期间零派发、续接时目标次序、未知写入回读后仍拒绝原样重放。Runtime `src/*.test.ts` 全量串行重跑 237/237，聊天时间线 8/8 及编译通过。实际 Pi 联动 ngspice、HTTP 波形和 Runtime 重启的回读测试通过。
- 交付时对当前共享工作区重跑 Runtime `src/*.test.ts`：246 项，245 通过、0 失败、1 跳过（需显式启用的 openEMS 超时/取消实机用例），用时 511.183 秒。Runtime `tsc --noEmit` 通过。完整输出位于交付证据目录的 `runtime-regression.spec.txt`。
- 嘉立创双通道 RC 样本用可见模式打开新离线副本；隔离 Runtime 已启动，但 CLI 在模型绘图前报 `BRIDGE_NOT_READY`（`command-space-missing`），没有模型绘图请求。源与副本的 `.esch2` SHA-256 均为 `529dfa4ded48c0986a41ee633f9ccac6020c3e9844ebf619e96a7891d93af0c0`。`doctor` 报 4.1.140 桥接已连接且版本匹配，但独立无头只读夹具仍在打开后命令空间未就绪，取得 0 对测量，工程文件哈希不变。此为渲染器启动故障，不能计为候选架构的设计结果。

### 实验：通过同一次技能加载声明领域工具

`BOARDX_DEFER_SKILL_TOOLS=1` 为实验开关。`load_skills` 在加载相同文档时启用 Pi 已注册的领域工具，在下一模型请求同时看到 schema 与技能指南。适用候选为 `schematic_sdk_run`、`pcb_sdk_run`、`library_sdk`、`simulation_experiment` 和 `pcb_sipi`；已有会话模式与工具权限仍适用。历史工作项 allowlist 不走此分支。启用前后默认技能指引不变；应继续测会话重开、发现失败、成本和模型能力差异，再决定是否默认启用。

配置模型 `gpt-6.2-sol` 使用产品 NDJSON 入口与实际 Python/数值工具，`tests/sipi_agent_benchmark.mjs` 每组各一次。两组都加载技能、调用求解器且通过两个数值夹具；没有通过省去工具调用降 Token。

| 任务 | 立即声明：总 Token / 墙钟 | 延迟声明：总 Token / 墙钟 |
| --- | ---: | ---: |
| 0.5 A 网络压降 | 51,165 / 24.06 s | 43,677 / 23.42 s |
| 无损线反射和延迟 | 51,438 / 25.10 s | 43,937 / 21.47 s |

合计 102,603 → 87,614 Token（−14.6%），各组每题 3 次模型请求、2 次工具调用。每组一遍、顺序未随机化，只能作为这两个任务的先导结果。Pi 记录的配置价格为 0，实际账单未知，不能用该表推断节省费用。

### 对照：一个会话连续处理与两个会话并行处理

`node tests/agent-architecture-benchmark.mjs 2` 使用同一 `gpt-6.2-sol`、同一工具和两个互不依赖的真实数值任务。两组都延迟声明技能工具。单会话由模型完成两项；并行组显式启动两个隔离 Pi 会话，每个只负责一项，由脚本核验并合并证据，无主 Agent 决策或总结调用。每组有相同的 10 调用、15 万已报告 Token 与 70 秒上限，按单→并、并→单交替。Token 由响应后记录，因此已启动的并行调用可越过该限，不能视为严格分配的同推理预算；所测四组均未越过。每项验收独立检查实际工件的数值以及回复是否引用对应产物 ID。

| 配对 | 单会话：调用 / Token / 墙钟 | 并行两会话：调用 / Token / 墙钟 | 验收 |
| --- | ---: | ---: | --- |
| 1 | 3 / 45,790 / 32.66 s | 6 / 89,767 / 23.82 s | 各 2/2 |
| 2 | 3 / 45,888 / 28.48 s | 6 / 90,007 / 27.73 s | 各 2/2 |

两组均有完整用量记录。并行平均墙钟约快 15.7%，总 Token 约多 96.1%；命中缓存的输入范围也不同，第一组并行未命中输入反而更少（12,220 对 14,060），第二组更多（19,709 对 6,695）。推理 Token 与实际费用不可得；因此这是相同资源**上限**下的可并行性证据，无法归因于 Agent 数量本身，也不证明并行编排更经济。工件、追踪和每组数据在 `boardx-architecture-OdgwAW/report.json` 对应的本机实验目录。结果支持只对完全独立且受延迟约束的任务继续试验，默认仍用单会话和确定性运算。

### 产品路径：主 Agent 分派与汇总

`BOARDX_READONLY_DELEGATION=1` 只在普通模式的项目聊天提供 `delegate_readonly`。子会话使用主会话的模型，独立内存上下文，只接收任务 ID、目标、验收与明确的 PDF 或独立计算范围。PDF 只能读名单中的工作区路径；计算只允许显式指定的 `dc_network` 或 `channel`，工具通过父会话校验和事件链执行。没有递归委派、项目写入、通用脚本、网络检索或其他会话历史。每批最多 2 个、每回复最多 4 个、进程总并发 4；每批 55 秒，每子会话最多 6 个模型回合和 8 次领域工具调用。停止父回复会取消进行中的子会话；子任务必须提交真实调用证据才能标成已返回，主 Agent 仍负责最终判断。子会话本身不跨应用继续。

初版产品委派两组计时 48.32 / 52.38 秒，9 / 10 次模型请求；第二组 2/2，第一组 1/2。首组追踪显示 DC 求解报 `waveform_text` 参数与 Python 实现版本不匹配，因此失败不能归因于委派本身。后续把子会话的分析方法在工具入口固定、启动时复用相关技能，不再让子会话额外请求工具或读用户上下文。`node tests/agent-architecture-benchmark.mjs 1 all` 复测三个组；设置 `BOARDX_BENCH_DATASHEETS` 可切换到两份本地原厂 PDF `sn74lvc1g04.pdf` 和 `lm358.pdf`，评分核对 13 个引脚、实际读页与结论来源。脚本输出文件摘要，计时不含 Runtime 启动。

| 任务组 | 单会话：墙钟 / 请求 / 总 Token | 两会话脚本并行 | 主 Agent 实际委派与汇总 |
| --- | ---: | ---: | ---: |
| SI/PI：压降及无损通道 | 30.49 s / 3 / 46,739 | 26.12 s / 6 / 91,861 | 44.47 s / 7 / 61,857 |
| PDF：DBV 与 SOIC-8 的引脚表 | 15.20 s / 3 / 51,658 | 11.94 s / 6 / 91,164 | 35.02 s / 9 / 60,256 |

六组质量验收均为 2/2，均在各自相同的请求、已报告 Token 和时间上限内。PDF 两项均实际读取并引用第 3 页。产物与数据库见 `boardx-architecture-WNavYc/report.json`（SI/PI）与 `boardx-architecture-AKlc1Q/report.json`（PDF）。每类只有一组三臂复测；推理 Token 与实付费用未返回。**子会话能缩短独立工作本身的等待，但在这两个用例里，完整委派额外的分派与汇总抵消了并行收益。** 保持单会话默认路由；只读委派继续由实验开关启用，未达到默认开放条件。

三组 SI/PI 首个用户可见文本分别为 30.09、25.58、44.11 秒，缓存读取分别为 31,789、71,010、45,974 Token；三组 PDF 分别为 15.04、11.02、34.86 秒，缓存读取分别为 37,176、70,949、27,736 Token。并行组以先返回文本的子会话计首文本，墙钟仍等全部结果验收。缓存与输出的类型不等价，报告保留分项并将未知费用标为 `null`。

### 长程恢复：同一需求变更，两种未收到写入回执的情况

`tests/agent-recovery-runtime.test.mjs` 启动隔离产品 Runtime 和实际 Pi 会话，使用本地 SSE 模型夹具和模拟 EDA 写入边界 `tests/fixtures/agent-recovery-eda.mjs`。两组使用相同的原始要求、实时插入消息和续接指令：初始 `R1=10k`，在两项旧复核通过后插入 `R1=22k`。旧工具批次在修正尚未应用时被拦截；修正生效后，未经新复核的写入同样被拒绝。新复核通过后将 22k 写入派发到夹具，夹具通知测试进程后保留未返回回执的状态，测试以 `SIGKILL` 终止 Runtime。没有用正常停止或断开聊天代替进程中断。

| 终止点 | Runtime 进程 / 恢复后的 `runId` | 模拟 EDA 持久记录 | 重启后的判定 |
| --- | --- | --- | --- |
| 已派发、未落盘 | 33452 → 51420；`b236572c-b37b-46c2-893f-5799eb1220c1` | 派发 22k；重启回读 10k | 与原 `runId` 一致，两次拒绝重放，原任务待最终复核 |
| 已落盘、回执未返回 | 54052 → 45308；`adaaf0c4-83e5-436a-b490-e1fdf5cd9dd4` | 派发 22k；保存 22k；重启回读 22k | 与原 `runId` 一致，两次拒绝重放，原任务待最终复核 |

中断时 SQLite 两组均只有最后一条 `intent`、没有该次写入的 `receipt`，重启后的新增事件均为 `objective_changed → checked → checkpoint`。回读前按「未核对」拒绝；回读后重新通过写前复核也按「与中断前相同」拒绝，模拟 EDA 每组只收到一次派发。恢复复核请求含用户的 22k 修正，没有把旧 10k 验收继续作为有效检查点。

原实现的指纹依赖 JSON 属性顺序。独立复现将完全相同的操作改用另一属性顺序提交，得到 `secondDispatches=1`、`intentCount=2`。现有写入指纹排序对象键并保留操作数组顺序，旧日志仍可用原序指纹识别原样重发。重启对照中，回读后的重放故意调换目标和操作字段顺序，覆盖该缺口。

运行：`node --test tests/agent-recovery-runtime.test.mjs`。最终通过 2/2；每组 15 次模型请求，均未再次派发。设 `BOARDX_RECOVERY_KEEP_EVIDENCE=1` 可保留每组 `evidence.json`，内容包括真实 NDJSON 事件、进程终止结果、SQLite 事件及模拟 EDA 派发/落盘/回读记录。本次本机证据目录为 `boardx-recovery-dispatched_before_save-D2af7M` 与 `boardx-recovery-saved_before_receipt-2FjFZJ`。该试验验证 Boardx 的恢复协议；模拟的两个终止点不作为嘉立创实际落盘原子性或真实模型恢复质量的证据。

### 跨模型对照：复用同一离线夹具

`tests/agent-architecture-benchmark.mjs` 支持用 `BOARDX_BENCH_MODEL_ID` 选择本机已配置的确切模型，并只在隔离 Runtime 中切换供应商配置。`node tests/agent-architecture-benchmark.mjs 1 single-vs-delegated` 仅运行单会话和产品只读委派；设置 `BOARDX_BENCH_DATASHEETS` 切换到两份原厂 PDF。复跑继续使用 SI/PI 每组 10 次请求、150,000 已报告 Token、70 秒，与 PDF 每组 12 次请求、180,000 已报告 Token、90 秒的原预算上限。两份 PDF 的 SHA-256 与 `gpt-6.2-sol` 基线一致。

配置的快速模型 `deepseek-v4.1-flash-1214` 在可用性探针返回 HTTP 403 `insufficient_user_quota`，不计入任务得分。复跑选用经同一系统代理确认可用的 `gpt-6.2-astra`，与原模型复用同一供应商和 OpenAI Responses 协议。所有组均先跑单会话再跑委派；缓存预热、供应商调度、工作区版本及单次样本波动均可能影响跨轮时间，表格仅比较实际观察值。

| 模型 | 夹具 | 编排 | 验收 | 请求 | 总 Token | 普通输入 / 输出 | 缓存读 / 写 | 墙钟 |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `gpt-6.2-sol` | SI/PI | 单会话 | 2/2 | 3 | 46,739 | 14,160 / 790 | 31,789 / 0 | 30.49 s |
| `gpt-6.2-sol` | SI/PI | 只读委派 | 2/2 | 7 | 61,857 | 13,941 / 1,942 | 45,974 / 0 | 44.47 s |
| `gpt-6.2-astra` | SI/PI | 单会话 | 2/2 | 3 | 47,545 | 13,928 / 1,488 | 32,129 / 0 | 44.66 s |
| `gpt-6.2-astra` | SI/PI | 只读委派 | 2/2 | 7 | 64,865 | 22,795 / 2,682 | 39,388 / 0 | 53.06 s |
| `gpt-6.2-sol` | 原厂 PDF | 单会话 | 2/2 | 3 | 51,658 | 14,186 / 296 | 37,176 / 0 | 15.20 s |
| `gpt-6.2-sol` | 原厂 PDF | 只读委派 | 2/2 | 9 | 60,256 | 30,941 / 1,579 | 27,736 / 0 | 35.02 s |
| `gpt-6.2-astra` | 原厂 PDF | 单会话 | 2/2 | 4 | 63,996 | 17,831 / 416 | 45,749 / 0 | 20.59 s |
| `gpt-6.2-astra` | 原厂 PDF | 只读委派 | 0/2，汇总被预算拦截 | 12 | 34,107 | 23,944 / 1,887 | 8,276 / 0 | 32.52 s |

`gpt-6.2-astra` SI/PI 两组的工件回读均为负载电压 3.265 V、终端反射系数 0.2、单程延迟 1 ns。两组 Trace 均逐条对应实际 HTTP 200、同名响应模型和供应商用量；委派组 7 次请求包含主会话和子任务，总量可核实，现有角色字段将这些请求均记为 `primary`，不能据此分摊主子用量。证据位于本机 `boardx-architecture-oqQmLM/report.json` 及同目录的各组 `traces/trace.sqlite` 和 SI/PI 工件。

`gpt-6.2-astra` PDF 单会话读到两份 PDF 的第 3 页，13 个引脚和页码全部通过校验。委派组的两个子任务分别用了 6 和 5 次请求，均读到第 3 页并返回结果；加上主会话分派用的 1 次，已达到 12 次上限。主会话第 13 次调用在发给供应商前被拦截，因此没有最终 JSON，端到端评分为 0/2。原 `boardx-architecture-tmLDKK/report.json` 的委派用量为 `null`：原统计把拦截产生的本地错误一并计作模型结果。按 Trace 的请求 ID 重算，12 次实际请求均有 HTTP 200 和供应商用量；表中 34,107 Token 为这 12 次的合计。运行器现单列 `budgetDeniedRequests`，缺少已派发请求的结果时仍保留未知用量。

两种模型的单会话均通过两类夹具。`gpt-6.2-astra` 的 SI/PI 委派全程慢 8.41 秒；PDF 委派的较低 Token 对应未完成的任务。结果支持继续保留 `DEC-053` 的单会话默认；每类各一次复跑，仅验证相同上限下的结果。

再次读取上述两种模型、两类夹具的 10 组 Trace SQLite：60 条完成的模型响应有供应商用量和唯一响应 ID，0 条带有供应商实际费用。按响应 ID 对账所需的模型、UTC 时间、夹具及 Token 已提取至交付证据目录的 `comparison-billing-join.json`，时间范围为 `2026-12-27T19:21:39.927Z` 至 `19:55:18.937Z`。结算金额仍记为未知；需要能按响应 ID 或明确试验窗口归因的供应商账单。相同请求、已报告 Token 和墙钟上限不能证明隐藏推理量相同。多页原生试验见下文。

### 同一未完成任务：改用另一模型续接

`BOARDX_RECOVERY_LIVE_MODEL_SWITCH=1` 启用恢复夹具的实测模式。它使用系统代理上的真实已配置模型、原产品聊天及工具守卫，限制可用工具为夹具的原理图读写和产品检查点。第一条回复用 `gpt-6.2-sol`，在初次读图时插入用户修正；`R1=22k` 已由模拟 EDA 落盘但尚未返回回执时强制终止 Runtime。重启后保留同一隔离工作区、Pi 对话及前台 SQLite，使用 `/api/models/active` 和 `/api/models/design-pools` 切为 `gpt-6.2-astra`，以新回复 ID 继续原任务。两次独立 Trace ID 对应两条回复；前台 `runId` 应保持一致。本实验的切换边界是同一工程任务的两次回复，当前流中的模型不会被热替换。

在确认 `PI_HTTP_PROXY` 指向系统代理后，设 `BOARDX_RECOVERY_KEEP_EVIDENCE=1` 和 `BOARDX_RECOVERY_LIVE_MODEL_SWITCH=1`，运行 `node --test tests/agent-recovery-runtime.test.mjs`。证据包含两次 Trace 的请求模型、实际响应、最新修正与禁重放提示，以及前台 SQLite 意图/回读和模拟 EDA 派发记录；退出时移除临时凭据。

实测 **1/1 通过**（61.00 秒，含两个 Runtime 启动）。Runtime PID `696 → 35736`，两次回复属于同一会话，前台 `runId` 均为 `8c0b9741-25ea-46b5-aa82-da4e48415193`，第二次明确返回 `resumed: true`。

| 阶段 | SCH DEV Trace ID | 实际请求与工程证据 |
| --- | --- | --- |
| 中断前 | `1f196ffb-212e-41f2-8983-004f52c8f141` | `gpt-6.2-sol` 4 次（含 1 次写前复核），均 HTTP 200，响应模型同名。写入调用所对应的请求已含 `R1 改为 22k`；SQLite 记录 `objective_set → objective_changed → checkpoint → intent`，无写入回执。 |
| 切换后 | `ae776280-6c25-4297-9d1f-b6e9d17628d7` | `gpt-6.2-astra` 2 次，均 HTTP 200，响应模型同名。首个请求已经包含用户修正和恢复防重放提示；原意图由 `checked` 回读核对，Trace 无写入调用，原任务保持 `review_required`。 |

模拟 EDA 记录 `回读 10k → 派发 22k → 保存 22k → 回读 22k`，总派发 1 次，重启后重发 0 次。Astra 报告最新目标与实际回读均为 `22k`，无需补写，并保留「没有原保存回执、尚未最终复核」的区分。证据保存于 `%LOCALAPPDATA%\Temp\opencode\boardx-recovery-saved_before_receipt-BFSlg9` 的 `evidence.json`、`trace-before/trace.sqlite`、`trace-after/trace.sqlite`、`Boardx/foreground-design.sqlite` 和 `eda.jsonl`。独立读回两份 Trace 与前台库核对了同一运行、6 次实际请求以及 `checked` 对原意图的引用。已验证真实模型在回复边界的切换与续接；原生 EDA 出图仍需单独验收。

### 嘉立创原生多页绘图：两页信号交接

使用既有[实验 C](../tests/fixtures/schematic-agent-drawing.md#c同一原理图两页的网络交接交给-agent) 和双空白页的 `.eprj3` 副本，采用局部重接通过的 `open --headless --mode offline` 和内联只读工程探针。发出模型绘图请求前，逐页激活并核对 UUID、空白图元、文件夹持久化及保存字节与画布一致，最后恢复 P1 焦点。绘图后逐页单独取原生 Protel2、JLCEDA 网表、DRC、文档源码和 PNG；以逐脚成员校验跨页网络，核对保存版与画布，仅对实际产生的 PNG 做独立视觉复核。

从 `apps/pi-runtime` 运行 `node --import tsx ../../tests/schematic_agent_drawing_live.mjs C <空白 DrawingLab 目录>`，`BOARDX_SCH_BENCH_VISIBLE=0`。使用活动模型 `gpt-6.2-sol`，关闭只读委派和工程上下文实验；SCH DEV 限 34 个模型请求及 650,000 已报告 Token，模型仅经已确认的系统代理访问。

首次运行（`boardx-drawing-C-vxJwya`，每回复最多 240 秒，总截止 9 分钟）两页准备均通过：空白、可激活、持久化无待处理项，保存版与画布差异均为 0。两次模型请求合计 47,055 已报告 Token；Trace 记录 5 次会话列表及 14 次会话探测，单次探测最长 48.92 秒，工具队列最长 83.39 秒；回复最终在器件查询阶段超时。未观察到写入工具；逐页 SHA-256 均与原夹具一致，没有电气或 PNG 成绩。复跑使用 `BOARDX_SCH_BENCH_OWNED_SESSION=1`：先用官方会话列表验证新副本唯一匹配且是无头离线会话，隔离 Runtime 只看到该条会话记录；原生 EDA 命令仍派发至该真实会话，产品工程身份、图页版本及读写校验保持启用。本轮复跑给每回复 540 秒、总截止 13 分钟，另行记录，不能作为同预算的性能比较。

第二轮（`boardx-drawing-C-bBbR0t`）同样通过两页准备。隔离会话绑定消除了其他会话探测，器件查询和原生引脚读取成功，并保留了模型生成的 `link_source_p1.py`、`link_receiver_p2.py`。但绘图回复开始约 270 秒时，原生 CLI 返回 `SESSION_NOT_FOUND`；P1 SDK 回执为 `written: none / saved: false / verified: false`，P2 未获派发。退出后直接从磁盘核实两页 SHA-256 与空白基线一致，无 PNG。后续只读调用仍返回同一会话不存在，回复又在第 18 次请求后触及 Token 门（659,532 已报告 Token，第 19 次在发送前拒绝）。此轮应区分会话丢失和其后的预算拒绝，两者均有 Trace。

`BOARDX_SCH_BENCH_PRIOR_DRAFTS=<前一轮 C 的目录>` 可将这两份模型草稿按原字节复制到另一份空白副本，保留文件摘要，交给模型通过产品工具执行与核验。此路径复用已有计划，仍要求重新通过准备门和全部原生验收；结果单列为「复用草稿」，不计为独立的从零规划样本。启动提示不提供附加绘图脚本或替换产品回执。

首次复用草稿（`boardx-drawing-C-8666N7`）在官方 CLI `open` 的 Windows I/O 完成端口调用报错 `PostQueuedCompletionStatus: (6)`，耗时 16.40 秒，未取得会话 ID，没有发出模型绘图请求。随后 CLI `doctor` 正常返回，桥接版本 `4.1.140.8cc86230` 匹配，因此仅在新的空白副本上重试该启动门，不重放原生动作。

下一份副本（`boardx-drawing-C-Z65hRb`）的 `open` 在 61.75 秒报 `ETIMEDOUT`，未发出模型绘图请求。退出后，官方会话列表显示两次没有返回会话 ID 的 `open` 实际都留下了无头离线会话。对最新副本独立核对清单和两页 SHA-256 均仍是原始字节；用 `BOARDX_SCH_BENCH_PRIOR_OPEN` 指向该尝试目录，只接管按清单路径唯一匹配的 CLI 会话。接管后的 P1、P2 均重新通过原生只读门。该恢复路径不重复打开或派发旧写入。

接管运行 `boardx-drawing-C-nY3LXV` 中，两页只读门都通过，但在单独切回 P1 的调用中再次遇到 `PostQueuedCompletionStatus: (6)`，没有发出模型绘图请求。将预检改为先激活并核对 P2、再激活并核对 P1，最后一条就绪证据即证明源页处于活动状态，减少一次重复跨桥切换。

维护前最后一次接管（`boardx-drawing-C-VoT0Cm`）通过上述预检并产生真实的 P1 部分落盘。首批 SDK 回执为 `written: partial / saved: false / verified: false`，第二批是模型根据回读生成的补差草稿，只有调用开始事件，无终态。独立审核在超时后看到 P1 的 `J31`、`R31` 和两条导线，Protel2 与 JLCEDA 同意 `LINK_IN={J31.1,R31.1}`、`LINK_SIG={R31.2}`，尚无 `LINK_RET`，DRC 两条警告。P1 保存版与原生画布零差异，实际磁盘 SHA-256 为 `d38d83991ae218a6ab2590d646ca6f08233ac3fdc3dd4063ccd0c4fa06a5f9b6`；P2 仍为空白，SHA-256 与原模板一致。P1 原生全图和裁图可见输入从左向右经 R31、位号与阻值清楚，J31.2 裸露且无完整跨页方向标识；P2 无图，整题视觉和电气均未通过。证据：该目录的 `draw.ndjson`、`Schematic1-P1.json`、`Schematic1-P1.png` 和 `Schematic1-P1-crop.png`，Trace `3e8352b4-863e-4aeb-91b0-85dc9b7634be`（8 次模型请求，243,317 已报告 Token）。旧运行的未确认操作不重发，维护后只使用保存工件的副本回读。

维护后 `doctor` 确认 4.1.140 桥接连接、版本匹配。独立复算旧工件的两页摘要，P1 仍匹配上述部分落盘结果，P2 仍匹配空白模板。对更名的隔离副本 `boardx-multipage-readback-CbWftQ`，`open` 返回无头离线会话，但三次 `getCurrentProjectInfo()` 均返回 `null`；官方会话清单核对确切清单路径后，显式激活 P2 仍报 `Page not ready: P2`。保存源码清点写入同目录 `saved-inventory.json`：P1 新增两个器件和两条线，P2 的新增集合为空。

另一隔离副本 `boardx-multipage-pinned-jl4vYS` 将清单中指向不存在图页的 `default_sheet` 改为 P1，仅用于区分启动问题。无头离线会话仍无法激活 P1，项目及活动图页均为 `null`；同一副本的可见离线会话也返回 `waitForReady=false`，项目及活动图页均为 `null`。证据为 `probe.json`、`visible-probe.json`。三份维护后副本的两页均与旧保存工件字节一致；本轮没有派发原理图写入，已关闭各自创建的会话。继续验收需要先在嘉立创中实际打开这份隔离工程并确认 P1 画布就绪，再从未完成的差异继续。

#### 从空白双页复跑

后续使用独立的未修改模板 `boardx-drawing-C-vxJwya/DrawingLab-C-1c8fa27`；不携带前一轮草稿。对已核对路径的唯一离线会话，先读当前 UUID；为空时仅尝试显式加载预期工程再等待就绪，若返回别的 UUID 则退出。启动已验证后，两页仍分别通过活动、空白、保存与画布一致的检查。每次实验使用 `BOARDX_SCH_BENCH_OWNED_SESSION=1`、`BOARDX_SCH_BENCH_VISIBLE=0`；明确选择同一供应商的另一模型可设 `BOARDX_SCH_EXPERIMENT_MODEL_ID`，仅修改该进程的测试配置。上限为单回复 540 秒、总截止 13 分钟、34 请求和 650,000 已报告 Token。

Sol（`boardx-drawing-C-6U7LFV`）在 540.248 秒中断：18 次模型请求中 17 次有供应商用量，共 596,077 已报告 Token（其中缓存读 378,710），另一请求用量未知，未遇预算拒绝。首个 SDK 批次超时；未决写入门拦截了一个后续尝试。独立验收只在 P1 找到 J31/R31 和一条 `LINK_IN={J31.1,R31.1}`，两种导出一致，画布与保存零差异，DRC 一项警告。P2 仍为空白，哈希与模板相同；两页均没有模型确认的保存回执。原生多页自主成绩 0/1。证据为 `fixture-project-open.json`、`draw.ndjson`、`draw-turn-timing.json`、`Schematic1-P1.json` 及 Trace `e1a3d05d-5e85-49fa-ab29-ad61a8c2ee2e`。

Astra 的两次无头启动（`boardx-drawing-C-3dwEIj`、`boardx-drawing-C-jJZQuV`）分别在 25.226 秒和 29.090 秒返回 `BRIDGE_NOT_READY / command-space-missing`。随后可见离线试验（`boardx-drawing-C-zj2Hc5`，`BOARDX_SCH_BENCH_VISIBLE=1`）成功打开并绑定目标副本，但读取/等待预期工程就绪的调用超时（官方 25 秒预算，外部实测 32.626 秒）。这三份副本的两页哈希均仍与空白模板相同，无存活的对应隔离会话，均未发出模型请求。

在下一份全新副本 `boardx-drawing-C-mF3S3S/DrawingLab-C-bfcdbb8`，将编辑器就绪与模型预算分离。CLI 初报活动工程为 `null`，随后返回预期工程 UUID `1ed70878650a8254091529adf64ca091e49d80e0253b472d88cfe82e3b26b870`。在批量探针超时后，改为分开核对标签、切换、就绪和画布源码，每个读回都有确定的目标。`isolated-preflight.json` 证明两页各为 0 器件、0 导线，均已持久化，与各自画布零差异，两页 SHA-256 仍为原空白模板值，最后活动页为 P1。`BOARDX_SCH_BENCH_PREPARED_C` 只允许附接这类有预检证据的独占会话；再次比对实际磁盘基线和活动 P1，使用独占尝试记录防止重复派发。

Astra（执行证据 `boardx-drawing-C-1dZA3c`、Trace `9c9d345e-e5b9-4792-8953-f4531c74436a`）确实启动，单轮 540.584 秒后超时。Trace 为 9 个请求标识，其中 7 个带供应商用量，共 201,440 已报告 Token（缓存读 137,418、普通输入 62,194、输出 1,828）；有 1 个 HTTP 520 事件，无实验预算拒绝，未观测请求的用量和真实费用仍未知。P1 两个 SDK 回执均为 `saved:false`，其中第二个为写入结果未知的超时；P2 无写入回执。原会话的两个网表均为空，画布与 P1 保存版有 80 项差异。磁盘的 P1 实际含 `J31`、`R31=10kΩ`，没有导线；P2 字节未变。自主多页结果未通过，未重发任何不确定写入。

独立离线会话 `560f1fb3-3e84-4f21-bdba-584be8cada34` 重开同一副本。P1 实际加载上述两个器件，仍无导线或文字，P2 为空；两页的 Protel2 与 JLCEDA 一致为 **0 网**，原生 DRC 发现 P1 四个悬空引脚。两页重开后与磁盘零差异，哈希与重开前一致。两页均生成原生 PNG，P1 裁图也证实未连接。证据见隔离副本目录 `reopen-autonomous.json`、`autonomous-reopened-audit.json` 及逐页原生导出。SDK Trace 中，两次原生 `get_many` 共 44.724 秒（最长 30.429 秒），第二次 `add` 无终态；这些跨度用来定位超时，不足以证明根因。Sol 和 Astra 的最新自主复跑均未闭环；Sol 无头、Astra 可见，不能据用量小计和相同回复时限做模型效率排序。

#### SDK 多页写入超时定位

按原 Astra Trace 的 Python 原生时间线，失败批次先读取工程、解析两个器件；首个 `add` 在 23.822 秒返回。首个放置后的刷新，以及下一次放置前的刷新，各独立调用一次 `get_many`，分别为 30.429 和 14.295 秒。第二个 `add` 已派发，但在 Python 120 秒总限到达时没有终态。这证明刷新消耗了明确的预算份额；尚不能单独判定第二个放置内部哪一项等待最慢。

原有的放置后合并读取只适用于单页。候选修正将总计最多 25 个器件的小批量读取合并至原生工程刷新，覆盖各页已有器件，仅把新增器件附到目标页。若返回的页与器件 ID 集合不完整，继续使用常规读取。重用写前观察时同时核对清单与全部页的已保存字节，且原生派发仍检查目标画布、草稿、待落盘状态、页名及工程身份。模拟回归覆盖双页的两次放置及连线、真实引脚读回、其他页外部保存后回到普通刷新，以及重新派发前拒绝其他页的新变化。Python 37/37、Runtime 定向 77/77 通过。该回归验证调用缩减及守卫，实机时延以隔离控制和后续模型运行的测量为准。

隔离控制 `boardx-c-sdk-validation-BPUOUt`：可见离线会话逐页核对原空白模板和画布，随后只运行两件放置，用原 Astra 的料号、坐标和旋转/镜像，直接调用产品所用 SDK 执行器。85.895 秒内返回成功，两次 `add` 均有终态（10.611 / 50.242 秒），无独立 `get_many`；原生引脚依序回读 `(470,460)`、`(470,450)`、`(590,460)`、`(630,460)`，P1 文件有两件落盘且 P2 SHA-256 保持空白基线。证据为 `placement-verification.json`。首次可见/无头打开曾未加载目标工程，均停在写前。此项证明候选优化的原生调用路径，不作为双页电气或模型自主验收。产品技能同步提醒模型按 120 秒 SDK 限时拆分放置与接线标注，空白自主复跑另计。共享工作区全量类型检查目前还报告 `pcb-sdk-trial.ts:399` 的 PCB 类型错误；定向原理图回归已通过。

使用修正重跑同题时，新的空白副本 `boardx-drawing-C-UvScm2/DrawingLab-C-1a3afb5` 在产品就绪探针中超时；独立只读启动仍返回活动工程 `null`，再试可见桌面窗口又遇 `BRIDGE_NOT_READY / command-space-missing`。未生成模型会话事件或绘图尝试记录；两页 SHA-256 与夹具逐字一致。没有新的模型保存、网表或重开结果可打分，上一轮失败结果不变。

恢复后，该副本通过逐页空白预检，Astra 实际运行（`boardx-drawing-C-PtMbTZ`、Trace `75d005da-d683-451a-ae5b-9c9c91ddbef2`）。540.134 秒超时；9 个 HTTP 200 事件，其中 8 次有用量，共 240,594 已报告 Token，缓存读 206,867；无预算拒绝或供应商实际金额。首个 `add` 18.966 秒返回，随后合并 `project` 读取在 31.473 秒以 `PostQueuedCompletionStatus: (6) 句柄无效` 失败。Trace 未进入第二次置件，未发生独立 `get_many`。P1 唯一回执 `saved:false / verified:false`；原会话审核与磁盘一致为 `J31` 一件、0 线、双网表 0 网，P2 空白哈希不变。见 `resumed-autonomous-result.json`，自主复跑未通过。

改用受管操作后，Boardx Runtime 从无监听恢复，已为本会话登记部分落盘工程并创建检查点 `4a8bb89e-b4a0-461a-a5aa-981b61d19a24`。受管副本的两页 SHA-256 与已审核的源副本一致。`boardx_eda directory` 报「独立嘉立创桥未就绪：未发现匹配的编辑器进程」，资源池隔离该租约；受管恢复拒绝，原因是「无法确认旧沙箱只剩已知辅助进程」。因此尚未取得本轮独立的新会话原生回读，未重发写入。

后续只读核对旧沙箱只剩 Sandboxie 辅助进程及 `ImeWatchdog` 后，资源池的受管恢复一次成功，状态回到 `AVAILABLE`。再次执行 `boardx_eda directory`，受管沙箱已启动五个 `lceda-pro.exe` 进程（含主进程和渲染器），但未绑定工程实例。沙箱保留的 `doctor` 回执显示 `connected:true`、`versionMatch:true`、`resultChannel:null`（`4.1.140.8cc86230`）；另一次启动代理在时限内无有效回执，租约重新隔离。故障已定位到编辑器启动后的桥接结果通道就绪，未进入工程身份核验。源副本与受管副本两页哈希复核一致，检查点未改；详见 `managed-startup-diagnostic.json`。这一轮不产生电气、回执或新会话重开成绩。

受管启动候选修正：启动中的裸编辑器如报告桥接已连接、版本匹配且结果通道状态为 `null`，可以发起一次指定绝对路径的离线工程打开；`false`、断连或版本不匹配仍不得发起。只有原生结果调用真实返回预期目录 UUID，且会话清单确认匹配的离线会话，才发布受管实例供 `directory` 和后续调用使用。设置有界的冷启动窗口，保留故障时隔离的行为。启动判定、显式 `false` 及错误工程 UUID 的 3 个新回归与现有资源池 3 个回归均通过，Runtime 类型检查通过。当前旧沙箱仍有未绑定的编辑器主进程；新代码尚未在受管实机加载。须先正常关闭该隔离窗口，再恢复并重启 Runtime，才能验证真正的 `directory` 回执。

#### 桌面界面接管

在新开的全离线桌面窗口中，通过「最近设计」双击确切路径对应的隔离副本 `boardx-multipage-readback-CbWftQ`，工程随即加载。官方 CLI 在同一窗口只读返回目标工程 `428c4c7da2f62d592a6f97c07e87dac176fcec96ea5bad4c3fd28b1499297729`，两页清单完整。随后逐页激活：P2 确认为空白；P1 的 J31、R31、两条原有导线和实际引脚坐标与旧工件一致，没有 `LINK_RET` 或普通文字。两页均无未完成持久化，原生画布与磁盘结构差异为 0。证据为 `gui-readback-before.json`。这条路径使用原生桌面打开工程，避开了 CLI 返回了窗口但工程并未加载的问题。

P1 只新增缺失的 `LINK_RET` 与四处普通说明文字，保留原器件和导线 ID，保存与持久化均返回成功（`P1-delta-receipt.json`）。全离线窗口无法按工程内器件 UUID 重新调用库放置，P2 的放置回执确认没有新增；改用嘉立创桌面剪贴并落位两个已确认的工程器件，用 Source API 设定 `R32/J32` 位号及位置，按实际引脚接线并保存（`P2-paste-committed-in-canvas.json`、`P2-commit-place-route.json`）。此轮由 OpenCode 操作原生界面和官方 API，沿用原模型布局，单列为原生补差结果。

双方保存完成后，从 P1、P2 各读取一次原生 Protel2 和 JLCEDA。两次读取的两种格式均得到这四组精确引脚成员，未发现额外网络：

| 网络 | 实际引脚 |
| --- | --- |
| `LINK_IN` | `J31.1`、`R31.1` |
| `LINK_SIG` | `R31.2`、`R32.1`（跨页） |
| `LINK_OUT` | `R32.2`、`J32.1` |
| `LINK_RET` | `J31.2`、`J32.2`（跨页） |

`final-audit.json` 记录两页均无原生 DRC 问题、保存版与画布零差异，审计前后文件字节相同。已直接查阅两页原生图：源端、接收端、接口、位号和 `10kΩ` 清晰，返回线独立置于信号路径下方，跨页文字标明对端页及引脚，无可见重叠。`review-P1.png`、`review-P2.png` 为同尺度的原生图裁区，保留跨页端点；器件热点裁图会截断一侧，应以全图或该裁区为准。

原试验会话已退出后，将同一 `.eprj3` 在新的全离线可见会话中重开。两次会话的逐页审核结果完全相同：双格式均为上述 4 个网络，原生 DRC 各 0 项、保存版与画布各 0 差异，重新出图成功；两页 SHA-256 与完成保存时相同。证据为 `reopened-audit.json` 和 `reopen-comparison.json`。原生保存基线为 `%LOCALAPPDATA%\Temp\opencode\boardx-multipage-readback-CbWftQ\DrawingLab-C-reconcile-CbWftQ\DrawingLab-C-reconcile-CbWftQ.eprj3`。

独立 `lceda-pro format validate --file` 对两份原生保存的 `.esch2` 仍各报告 6 项 `SCHEMA_REQUIRED`：4 项来自嘉立创建立的普通文字缺少 `strikeout`，另 2 项来自同一内嵌封装的 `CANVAS` 缺少 `snapXSize/snapYSize`。封装记录与旧 P1 保存工件逐字一致，随连接器复制进入 P2；空白 P2 没有这两项。见 `file-validation.json`、`file-validation-baseline.json`、`file-validation-comparison.json`。该工具的进程退出码为 0，但结构化结果为 `ok: false`；文件严格校验仍未通过，单独保留此结论。

#### 严格校验交付包

在独立副本 `boardx-multipage-delivery-6RDzzY` 补齐缺项：逐页四条文字加 `strikeout: false`，内嵌封装沿用其既有 5 mil 网格作为 `snapXSize/snapYSize`。原生保存基线的两页摘要未变。两份交付 `.esch2` 的严格校验均为 `ok: true`、0 错误，仍各有 1 条原理图画布缺省警告（`COMPANION_MISSING`）和 1 条跨文件引用无法由单文件校验确认的提示（`REF_UNVERIFIABLE`）；另已核对页引用在项目清单和原理图配置中匹配。证据为 `format-normalization.json`，结论适用于随包文件。

新原生会话逐页回读：器件 ID、导线、文字及坐标与补差版相同；双网表四网逐脚一致、DRC 零项、画布与保存版零差异，回读未改字节。两次会话出图配色不同；交付 PNG 的白底同尺度裁区均可辨认器件、网络名和全部八处普通文字。证据为 `delivery-audit.json` 及 `delivery-review-P1.png`、`delivery-review-P2.png`。

交付包位于桌面：`%USERPROFILE%\Desktop\Boardx-Multipage-C-delivery.zip`，SHA-256 `854df9f27513144844f1e3deed659db7f743e9d7e7d12953f051480024ed296e`。包内 23 个文件包含完整 `.eprj3` 目录、逐页双网表、原生全图及白底裁区、保存／重开和严格校验证据；逐成员的存档完整性与 SHA-256 均已核对。以包内清单 `Boardx-Multipage-C/Boardx-Multipage-C.eprj3` 打开工程，原始回执及额外验证输出保存在 `%LOCALAPPDATA%\Temp\opencode\boardx-multipage-delivery-6RDzzY`。

用 P1、P2 的真实双网表作为两个正例，另外各对网表副本注入三种缺陷：两种导出一致但返回网断开、连接相同但显式网名错误、两种导出的连接分组不一致。精确网络契约与双导出比较合用放行 2/2 正例、阻断 6/6 负例（`review-controls.json`）。改动只发生在校验进程内存中。这个小样本检验确定性审查；不推断质量模型的缺陷检出率。

### 交叉证据：D 保留题的保存与续接

[`REQ-080` 的原生保留题 D](schematic-sdk-audit.md#9-保留题-d无头离线模型实测) 补充了自主单页及真实修改证据：Sol 初图保存回执 2 条，原生双网表四网、显式三路分支、DRC 和原生图通过；第 14 次请求被拒绝，最终聊天未完成（13 次成功请求、413,425 Token、285.773 秒）。同一 Pi 对话在新 EDA 会话续接原保存版，只新增 `TEST OUT` 文字，原网络不变，复核通过（5 次成功请求、220,092 Token、76.095 秒）。该结果补充真实反馈与续接证据，C 的自主多页成绩仍按 C 独立计分。
