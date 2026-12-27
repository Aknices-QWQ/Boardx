# SCH Agent 开发阶段持续改进系统

**状态：第一阶段设计完成 · 2026-12-27。** 调查以 `84bb47c` 附近的 Boardx 工作树为基线。本文的产品接口和阶段验收为待实施规格；P0 验证了关键接入点，独立契约测试执行了文档中的 SQL 约束。初始调查运行了 79 项现有 Pi Runtime 定向测试，覆盖模型请求、聊天存储、前台恢复、原理图查询、布局和原生 SDK 包装；均通过。真实嘉立创及远程模型行为引用仓库既有实测，本次未重新连接或写入 EDA。

**推荐：在 Pi Runtime 增加独立的本地 DEV 执行记录，直接关联聊天、模型请求、工具、原生回执和图页版本。** Boardx 聊天负责提交反馈和选取图面证据；Coding Agent 通过本机 CLI 按问题查询小范围证据，通过隔离测试验证改动。首个交付目标是：从某个工具卡输入一句话，重启后仍能用反馈 ID 找到当时发出的模型请求、该工具的输入输出及其有据可查的图页状态，无须重跑模型。

[P0 本地验证记录](#18-p0-本地验证记录)已补充：主聊天、复核、压缩和两层重试的捕获边界不同；图面阶段仍需实机验证原生选择和版本一致性。工程落地以[数据、接口与验收契约](sch-agent-dev-contract.md)为准：它明确各阶段必须交付的行为、可降级范围及测试方法。

## 1. 目标与边界

- 主要使用者和最终图面评审者是开发者。反馈可以只有一句话，可以在回复、某步、某个图页版本或一组选区提交；一次执行可有多条反馈。使用者无需选择根因或撰写报告。
- 调查可以沿着 Prompt、上下文、工具注册及传输、Python SDK、Runtime、EDA 适配、渲染器、数据模型和前端追溯。让证据决定改动层级；模型保持布局、分组和布线路径的决策权。SDK 可提供真实测量、显式约束、确定性计算及批处理，不能用自动布线来替代手动路径决策。保留精确低层 API。
- 只观测可见输入、公开输出、请求参数及执行事实。历史查看只读；真实实验须用隔离夹具和独立运行预算。反馈文本不是对 SCH Agent 的追问、纠正指令或产品改动授权；运行中需要立即干预仍用停止、插入或现有询问机制。Coding Agent 的提案、实现和本地提交遵循仓库 `AGENTS.md`。
- DEV 本机启用；不需要生产采集、生产发布、个性化长期记忆、多租户或模型训练。分别保留电气、保存状态、视觉与协作证据；任何一项不能推定其他项通过。

## 2. 现状：一次请求如何到达图纸

```mermaid
flowchart LR
  U[开发者] --> R[React 聊天与项目绑定]
  T[Tauri 启动并监视本地 Node] --> P[Pi Runtime]
  R -->|POST /api/tasks/stream| P
  P --> S[Pi 会话与实际工具集合]
  S -->|Prompt、技能、上下文投影| M[配置的模型]
  M -->|公开输出与工具调用| S
  S --> W[读图、直接写入或 SDK 脚本]
  W --> C[官方 CLI 及 Python 原生适配]
  C --> E[嘉立创画布及保存版]
  E -->|回读与回执| W
  W --> H[图页历史和资源缓存]
  W --> S
  P -->|NDJSON| R
  R -->|聊天快照| D[聊天 SQLite 与 WebView 图片]
```

| 实际边界 | 源码定位与可复用能力 |
| --- | --- |
| 桌面与流式入口 | [`src/App.tsx:925–1059`](../src/App.tsx#L925) 创建 `replyId`，传 `conversationId`、工作区、EDA 绑定、模式、旧对话摘要及离线状态，消费 NDJSON；当前请求未显式传 Boardx `project.id`。`ToolTimeline`/`ToolActivityList`（[同文件](../src/App.tsx#L2201)）以工具开始顺序展示，通过 `displayTimeline` 合并展示。[`src/easyeda-bridge.ts`](../src/easyeda-bridge.ts) 负责工程切换，UI 与 EDA 为两个窗口；[`src-tauri/src/pi_runtime.rs`](../src-tauri/src/pi_runtime.rs) 启动/监视 Node 并配置随应用的 Python、仿真和 PDF 资源，窗口配对在 [`window_pair.rs`](../src-tauri/src/window_pair.rs)。 |
| SCH Agent 的实际实现 | [`server.ts` 的 `runPiTask`](../apps/pi-runtime/src/server.ts#L945) 创建和订阅 Pi 会话；带回复标识时用 `SessionManager.open` 重开 `boardx-chats/<conversationId>.jsonl`，只在没有 Pi 对话上下文时补传旧聊天；恢复提示、离线说明和用户消息在入口拼接。`designTools`/`createSession` 按绑定、模式、开关、MCP 可用性及工作项权限组合工具。SCH Agent 是这组产品配置和执行路径，未发现独立的 SCH 服务需要另起进程。停止、关闭流、询问选择及插入会影响实际执行；后台图页写入是图页操作模式，与关闭应用后仍运行的任务不同。 |
| 实际发给模型的内容 | [`agent-policy.ts`](../apps/pi-runtime/src/agent-policy.ts#L64) 在 Pi 资源加载器产生的系统内容上追加 Boardx 策略，动态加载 [`prompt-skills.ts`](../apps/pi-runtime/src/prompt-skills.ts#L61) 的指引；[`toon-tool-results.ts`](../apps/pi-runtime/src/toon-tool-results.ts#L56) 在请求上下文把工具内容投影为 TOON、保留原消息，部分 Responses 工具在 `before_provider_request` 改为 `strict:false`。[`ai-models.ts`](../apps/pi-runtime/src/ai-models.ts) 管理模型与 `ModelRuntime`。`runPiTask` 已包装 `session.agent.onPayload` 给 [`observeChatImages`](../apps/pi-runtime/src/chat-images.ts)，它只识别本轮工具图片是否实际进入了序列化请求。当前配置文件、策略源码和工具卡预览均不足以推知历史请求。 |
| 读图与取图 | [`easyeda-schematic.ts` 的 `graphQuery`](../apps/pi-runtime/src/easyeda-schematic.ts#L261) 按范围在可信保存几何与官方 CLI 画布读取之间选择；[`schematic-query.ts`](../apps/pi-runtime/src/schematic-query.ts#L314) 规划投影、提供图节点/证据引用与查询统计，内存缓存 TTL 120 秒、最多 6 项，写入或文件变化使相应范围失效；`snapshotId` 不是持久的图页版本。[`schematic-saved-source.ts`](../apps/pi-runtime/src/schematic-saved-source.ts) 与 Python `boardx/schematic_saved_geometry.py` 负责保存版几何能力；[`easyeda-schematic-image.ts`](../apps/pi-runtime/src/easyeda-schematic-image.ts) 优先原生渲染，保留兼容导出，提供总图和热点映射。 |
| 直接写入 | [`easyeda-schematic.ts`](../apps/pi-runtime/src/easyeda-schematic.ts#L2052) 的 `applyReview` 名称沿袭旧流程，当前 `schematic_write` 直接执行：解析并核验目标，预检、保留基线、分批调用 EDA、回读、按结果保存并返回 `SheetReceipt`。[`design-document-write-lock.ts`](../apps/pi-runtime/src/design-document-write-lock.ts) 与 `duringReviewWrite` 维护同进程写入边界及缓存失效；CLI 批次最多 5 个原子操作。`schematic_review` 用于精选展示，不是审批。手工历史恢复、仿真回写、`/api/schematic/direct-write` 等还有各自入口，不能仅靠观察模型工具覆盖。 |
| 两套布局能力与原生 SDK | [`schematic-layout.ts`](../apps/pi-runtime/src/schematic-layout.ts) + `schematic-layout-python.ts` + 根目录 [`schematic_layout.py`](../schematic_layout.py) 及 `boardx.schematic_layout` 副本组成相对布局规划、校验和 SVG 预览路径，应用由 `schematic_write` 执行；布局 `undo` 恢复计划版本。绑定 `.eprj3` 的主路径是 [`schematic-sdk.ts`](../apps/pi-runtime/src/schematic-sdk.ts#L104)：`schematic_sdk_run` 运行可信工作区 `.py`，经随附的 [`boardx/schematic_sdk_runner.py`](../src-tauri/resources/python/Lib/site-packages/boardx/schematic_sdk_runner.py) `SheetAdapter` 至 [`schematic/project.py`](../src-tauri/resources/python/Lib/site-packages/schematic/project.py) `Project/Page`、[`schematic/circuit.py`](../src-tauri/resources/python/Lib/site-packages/schematic/circuit.py) `Schematic` 与 `native.py/native.js`，再走官方 CLI。`python_run` 是另一个普通 Python 工具（[`python-runtime.ts`](../apps/pi-runtime/src/python-runtime.ts)），不能把它和可信原生 SDK 执行混为一个能力。 |
| 多页与状态一致性 | `schematic_sdk_run` 有 `run`、`prepare_background`、`run_background`、`verify_background`。准备记录脚本/页修订和依赖，非活动页提交由 [`schematic-background.ts`](../apps/pi-runtime/src/schematic-background.ts#L57) 核对保存字节、实际新增和其他页变化；随后须在满足活动画布/无草稿等条件时独立核验。[`easyeda-cli.ts` 的 `withEasyedaTaskContext`、`selectSession`、`invokeEasyedaCli`、`withEasyedaSdkProject`](../apps/pi-runtime/src/easyeda-cli.ts#L130) 处理会话选择和目标绑定；[`easyeda-document-state.ts`](../apps/pi-runtime/src/easyeda-document-state.ts) 区分草稿及未知标签状态。任何不确定写入都应先读证，而不是凭事件重发。 |
| 前台、多阶段和扩展 | 多阶段普通聊天仍是 Pi 前台；`ForegroundDesign` 和 `ForegroundDesignStore` 写入前同步登记意图、保留检查点及恢复证据，`design_checkpoint` 会另外直接 `modelRuntime.completeSimple`（[`server.ts`](../apps/pi-runtime/src/server.ts#L1005)），并非同一会话模型调用。遗留 [`hardware-design-graph.ts`](../apps/pi-runtime/src/hardware-design-graph.ts)、`/api/designs/stages/stream` 和 [`apps/temporal-worker/src/workflow.rs`](../apps/temporal-worker/src/workflow.rs#L364) 是仍存在的入口，拥有不同阶段、重试和心跳语义，见 `DEC-035`。[`apps/easyeda-l2-extension/src/index.ts`](../apps/easyeda-l2-extension/src/index.ts#L174) 有 WebSocket 扩展协议及操作分发，`easyeda-extension-bridge.ts` 有配套实现；当前 Runtime 启动未调用 `attachEasyedaExtensionBridge`，`executeOnEasyeda` 走 CLI。当前不能依赖扩展提供画布选择。 |

## 3. 当前能保存什么，诊断缺在哪里

| 记录 | 有什么 | 局限及后果 |
| --- | --- | --- |
| 聊天与界面时间线 | [`ChatHistoryStore.read/replace`](../apps/pi-runtime/src/chat-history-store.ts#L58) 按项目/会话/轮次保留前端数据；`App.tsx` 在关键回执、结束等时点提交。图片存 [`chat-image-store.ts`](../src/chat-image-store.ts) 的 IndexedDB，备份可以包含图片。 | 是可替换的聊天快照，整库读/替换不适合运行中取证。前端事件没有可续订的单调游标。`createAgentEventForwarder` 保存工具开始、更新、结束、错误/耗时及部分独立回执；[`formatToolResult`](../apps/pi-runtime/src/server.ts#L1239) 截断原始文本至 12,000 字符、移除图片数据；模型预览是现算的 TOON 内容，不证明哪条模型请求实际带了该内容。即使没有收到 `tool_end`，UI 显示失败也不能推断 EDA 未写入。 |
| Pi 会话与前台恢复 | Pi JSONL 可提供会话分支、原消息、公开输出、工具消息，部分助手 usage 和压缩条目；安装的 Pi 1.8 定义可见 `compaction_start/end`、`auto_retry_start/end`。[`ForegroundDesign`](../apps/pi-runtime/src/foreground-design.ts#L72) 保留写入意图、核对和检查点；取证列表仅保留最近 20 条运行时摘要，转发的单条结果也被截短。 | 不保存每次请求最终的系统/开发者消息、按需指南、工具 schema、序列化跨模型变化及精确请求/重试对应；复核、压缩等调用不保证过聊天的 `onPayload`。Token 有部分线索，无统一分母或模型缓存统计，不能把 EDA 查询缓存和模型缓存混算。新旧两种 run 标识用途不同。 |
| 原理图状态与几何 | [`SheetHistory.begin/finish`](../apps/pi-runtime/src/schematic-history.ts#L169) 存前态原生版本、尝试保存前图，终态仅记录正文摘要、稳定摘要及恢复哈希；后台保留前文件、后修订、依赖和新增图元。[`DesignStore.cache/resource`](../apps/pi-runtime/src/design-store.ts#L70) 实现内容寻址。原生回读有双网表、DRC、保存及实际坐标等可复用结果，取决于路径。 | 任意历史终态的原始字节和原生图可能已经丢失；下一批前态只在同目标和版本有据一致时能补证。用户手工改图、后台只确定落盘、局部图投影、被替换的导线 ID 不能和历史画布等同。`SheetHistory.entries` 扫历史文件且按阶段给最新项，不适合还原事件因果链。布局计划存储也不能代表实图。 |
| 环境及日志 | `boardx-dev.ps1` 可收集开发构建/启动日志；Tauri 启动的 Runtime stdout/stderr 设 `Stdio::null()`。现有官方 CLI 会话/版本和 SDK 包有可定位的边界。 | 没有逐次实际运行版本清单：Git HEAD 不能解释未提交改动、仍存活的旧 Runtime、打包 SDK、可动态编辑的工程脚本、MCP 定义或远程模型变更。零散日志没有公共 run/tool/batch ID，不能保证定位数天前的问题。 |
| 测试与既有实验 | [`apps/pi-runtime/package.json`](../apps/pi-runtime/package.json) 的 `tsx --test` 测试覆盖层间契约；`agent-policy.test.ts`、`prompt-skills.test.ts`、`toon-tool-results.test.ts` 可观察本地 mock 模型请求；有 `tests/test_schematic_layout.py`、`tests/chat-display.test.mjs`、[`schematic_sdk_live.mjs`](../tests/schematic_sdk_live.mjs) 六项隔离原生用例及 [`schematic_agent_drawing_live.mjs`](../tests/schematic_agent_drawing_live.mjs) 三题。见[已有文档的实测](schematic-collaboration-requirements.md#75-内部-agent-绘图质量实验)。 | 这些是可复用的夹具和独立核对，并非带版本清单、重复采样、历史反馈关联及质量门的统一 Benchmark。双通道两轮均电气通过却有明显图面取舍；两轮多页实验观察到 P1 草稿早于首批成功提交落盘，触发源未明；跨页曾因线组身份变化阻断有真实离线夹具。三件事分别表明要保留质量维度、对未知诚实、让历史状态可离线验证。 |

目前 Coding Agent 可人工汇合前端记录、Pi JSONL、工作区脚本、图页回执、图片、当前源码和手工实验目录，局部问题有机会重现；完整历史复现不可承诺。改造优先补齐精确关联、请求捕获、可读终态及历史查询。在已有的会话、保存、回读、协作和手动设计边界上接入，不改造运行循环为事件驱动业务，也不为 DEV 重启设计任务。

## 4. 候选方案与技术选型

| 维度 | A. 从现有聊天/日志/历史离线拼装 | B. Runtime 记录结构化证据 + 本地索引（推荐） | C. 通用追踪采集与独立分析服务 |
| --- | --- | --- | --- |
| 诊断与上下文 | 上线最快；能查预览、部分前态及既有回执，弱关联无法补回请求与终态 | 在模型/工具/EDA 边界取证；请求、子操作、回执与版本可按 ID 查 | 跨进程追踪便利；模型请求、图页身份和版本仍要专门建模 |
| Coding Agent、Token | 少量脚本能找文件，但碎片多、易扫描日志、截断不可控 | 元数据优先，按时段/对象/请求切片，图片按需；CLI 开箱可用 | 可检索跨度，但须另做反馈索引、切片与本地授权接入 |
| 实施、维护、兼容 | 起步低；后续依赖现有文件格式和 UI 保存时机，长远维护成本升高 | 中等；复用 NDJSON、Pi hook、SQLite、原生回执和测试；新代码聚焦观察与查询 | 高；增加采集器/服务与传输协议，现有 Node/Python/CLI/Tauri 都需连接或桥接 |
| 性能、存储 | 额外开销低；扫描和散落副本在查时变贵 | 提取元数据、异步批写、同工程内容去重、限额和到期清理 | 可异步批采，但序列化/网络/后端常驻成本高；大图和原生字节仍需外置 |
| Benchmark、扩展 | 能复用手工实测；难作为可比较实验输入和归因依据 | 同协议记录实验；可增加新工具、传输适配及只读导出，无需先重做 Worker | 跨机运行或多人聚合收益高；现单机 DEV 的价值不足以覆盖复杂度 |

选 B。A 保留为**旧记录降级适配**和首期快速导入回执的做法，不能作为新运行的真相源。若将来确有跨机器采集需求，可从稳定事件契约导出 spans，保留图页和用例契约；不选 C 的服务作为本机起点。SQLite 用已有的 Node `node:sqlite`，WAL 加本机文件即可；原生/大内容存独立文件，避免聊天库和二进制一起膨胀。首期无需向量数据库、事件代理、模型总结或新 MCP 服务。短句中文相似查找先用工程/动作/错误/对象结构及有限候选集文本排序，若误差显著再评估全文分词。

## 5. 模块与数据流

```mermaid
flowchart TD
  P[Pi 请求与公开事件] --> R[DEV 记录器]
  E[EDA 查询、提交、回读及 Python 适配] --> R
  U[聊天和图面反馈] --> F[反馈与锚点校验]
  F --> W
  R --> W[有界单写入队列]
  W --> I[本地 SQLite 索引]
  W --> B[按内容去重的文件]
  I --> Q[按 ID 及游标查询]
  B --> Q
  Q --> UI[聊天历史与图面对照]
  Q --> CLI[Coding Agent CLI]
  CLI --> LAB[隔离实验与独立核验]
  LAB --> R
  LAB --> CASE[经过筛选的测试夹具]
```

| 职责 | 位置（拟） |
| --- | --- |
| 观察执行，分配 run/operation ID，采集 Pi/provider、控制事件、工具原始结果及 EDA 边界；维护观测覆盖 | `apps/pi-runtime/src/sch-dev/recorder.ts` 与小型 adapter；业务不启动数据库、不拼装反馈对象。无记录器时注入空观察者。内部同进程跨调用可沿用 `AsyncLocalStorage`，排队任务捕获并显式恢复父 ID；Python/CLI 跨进程将允许的关联 ID 显式传入。 |
| 版本、图页证据、反馈 ID、检索和保留 | `sch-dev/store.ts`、`sch-dev/evidence.ts` 与写入 Worker thread。使用现有内容出版方式及图页解析/几何逻辑；只复用已验证来源，不共享业务缓存的清理权。 |
| 回复/工具卡入口、固定版本的图面标注、历史详情 | `src/App.tsx`、`src/project-store.ts` 挂 `diagnosticRunId`/事件引用；单独 `src/SchFeedback.tsx` 管理表单和选择，复用图像部件与回执导航，不再造第二个聊天时间线。 |
| 导航和诊断 | `sch-dev/query.ts` 同时供本机 `boardx-sch` CLI 和受控的桌面查询接口使用；返回引用/小结及实际覆盖。SCH Agent 工具列表中不注册此诊断能力。 |
| 实验和评估 | 新 `tests` 运行器复用现有隔离脚本及验证器；以证据导入反馈、联结运行结果和经过筛选的用例。实验执行与只读 CLI 明确分开。 |

## 6. 反馈交互与版本化锚点

1. **回复与步骤：** 回复菜单、各工具明细、图页回执和阶段检查点增加「反馈」。打开时即固定 `runId` 和可用的 `seq` / `toolCallId` / `batchId`，可加短句、选区或附件；未定位对象仍可提交。一次点击保存一条，复用固定锚点可再报第二条。在运行中创建时仅记录当时已观察到的步骤；后到的正式回执可以作为关联证据追加，不改写原锚点。高亮聚合工具组时默认提供组内具体调用选择，也允许锚定事件范围。
2. **图面：** 从指定回执/图像打开只读画面，用户点器件、引脚、从线组中点一段、框选/多选、圈出区域或添加标注；按记录版本筛选覆盖该处的几何并显示候选，用户可确认歧义或仅交区域。对象或区域可另附局部放大、前后对照与用户截图；标注以独立坐标层显示，不写入 EDA 源文件及图页标记。网络只由网表成员或已证实原生网络辨认；模块可用已有显式分组，否则为用户选区/对象集合，不能自动推定功能语义。
3. **当前 EDA 视图：** 初版由 Boardx 冻结捕获的只读视图支持单击框选，沿现有官方 CLI 会话、项目和页核验；取图和几何前后校验同一图页修订/文档状态，出现并发编辑、目标切换或版本无法核对时只保留图片/区域或提示重选。无空闲安全读窗时允许先提交文本，之后补证；不抢焦点、保存草稿、触发全工程同步或等待另一个人完成编辑。嘉立创画布原生选取作为后续实机验证项：验证官方 API 是否能稳定读取选中对象、绑定当前会话/页/修订并保持只读；可以则加窄适配，不能则保留 Boardx 图面选择，现有 WebSocket 扩展无需复活。
4. **历史和重复反馈：** 打开历史回复/指定步骤，读取其已保留版本，禁止用当前图页替换。证据缺失、无记录或历史从备份导入时，允许文本/已保存预览和可验证回执；显示 `legacy` 或 `missing`、粒度只能到确定的层级。同一轮次可提交多条不同问题；同一提交重试使用客户端 `feedbackId` 幂等，内容不同用新 ID 或追加修订。保存成功返回 ID 并可复制简短链接；无需把日志搬到 Coding Agent。

**定位契约：** `sheetVersionId` 绑定 `{boardxProjectId, edaProjectUuid, schematicUuid, sheetId, sourceKind, sourceRevision}`；前两个项目 ID 不能混用。`ObjectAnchor` 包含类型、原生/归一化身份、所属版本及当时几何，位号/网络名只是展示提示。引脚为父器件 ID + 已消歧引脚键；导线为原生线组 ID、选中段及其端点（段序仅对该版本有效）；网络可记录范围及成员摘要；跨版本只在原生 ID 或受验证映射连续时匹配，重建/删线或并列候选保持断点/歧义。区域提供坐标系、单位、页域、多边形或边框、选择模式和版本；同时存归一化图片选区用于展示。版本标题、人输入的“R4”等、图片文件名及“最近动作”都不是因果关联键。

原生图证据补充来源（`native_region`、`native_export`、`derived_svg` 或 `user_image`）、渲染版本、可见图层、裁剪框、原图与显示尺寸及图页→源像素→裁剪/缩放→CSS 的坐标变换；旋转/镜像、Y 轴和 letterbox 留白都参与逆变换。几何命中以本体、引脚点、可见文字和真实线段分别处理；重叠用候选列表，线段容差先按屏幕像素定再换算页坐标。用已有热点、`QuerySource` 和实测原生边框能力，覆盖未知时不猜坐标。派生 SVG 和用户图可辅助判断，不冒充当时送给模型的 PNG。无法证明像素映射时只能保存视觉标注，不输出假对象 ID。

## 7. 采集边界与可观测事实

| 采集点 | 记录内容与要求 |
| --- | --- |
| 请求入口、询问、人工干预 | 在会话运行前记录 `runId`、用户文本、模式、工作区指纹/项目绑定、旧聊天回填来源及上次相关运行；记录停止请求与实际中止、断连、插入提交/实际进入上下文、询问答复和命令批准。环境只用允许列表。用户在外部 EDA 的编辑若只有版差，标 `external_or_unknown`，没有时间/来源证据则不归因给人工、编辑器或模型。 |
| 构造及发出模型请求 | 每次逻辑模型调用有 `requestId`，角色为 `primary`、`review` 或 `compaction`，关联 Pi 轮次及重试；在 Prompt 片段装配处标来源（Pi 基础、产品策略、工作区资源、技能、恢复/历史、工具指引等），在 `context_with_system` 之后和 provider 完成末端变换处记录结果。主会话沿用现有 `onPayload` 包装，先 await 原 hook、取 `transformed ?? payload`，继续原图片观察并原样返回原 hook 的结果；记录允许的可读消息、工具 schema/顺序、缓存字段、模型、温度、输出预算、reasoning effort 等可见参数，未暴露的区分 `unknown`。此处称 `provider_payload_observed`，仅证明客户端观察到的候选发送内容；已收到响应/请求 ID 是不同证据。兼容 API 的服务器截断、隐藏注入和内部分词均不可见。 |
| 其他模型调用与上下文变化 | 对直接 `completeSimple` 单独封装同一 observer；复用 Pi 的压缩/重试事件及 SessionManager 的保留边界和摘要引用，抓压缩前消息 ID 范围、摘要、`firstKeptEntryId`、压缩原因（若有）、压缩后实际下一请求及 usage。用本地 mock 和 pinned Pi 逐一核对 Responses/Completions、自动及显式压缩、重试、图像、流失败与质量模型：若某条压缩或 SDK 内部重试不经过接缝，记录旁路覆盖缺口，不根据源文件重建“已发出请求”。尝试分叉用显式请求作用域关联，不能取一个全局或会话级「最后请求」推断并发关系。 |
| 模型结果、成本 | 完整公开助手文本、公开工具调用/ID、结束原因、公开错误、实际配对的 usage 与耗时；每种协议归一化 `input/output/cacheRead/cacheWrite`、可用的费用并保留字段定义，`null` 与 0 分开，内含的推理 token 预算/计数按提供商语义展示，不重复相加，不采集思维文本、`thinkingSignature`、加密 reasoning 或可续接 opaque 内容。首 token、请求总时长、重试次数、工具排队/运行时间可分别算。 |
| 工具分发和执行 | 从 Pi 公开事件取请求参数，在实际执行前补充验证后的有效参数/默认值及失败阶段；类比 `formatToolResult` 前存有上限的原始结构，与模型投影、最终请求部件分别关联，不以卡片文本替代。工具注册生成版本化描述符 `{name, action?, origin, sourcePath?, exportedSymbol?, schemaRef, instructionRef, implementationRevision}`；内建、MCP 动态工具使用同一 envelope，未知来源标外部且不伪造源码链接。子操作仅重点采样（正交路径、实际 CLI 调用、批次、渲染、脚本错误等），不为每个 Python 方法引入日志依赖。执行前被拒/仅工具 update/结束回执缺失均是不同状态。 |
| 图页、读缓存和写入 | 在 `graphQuery`、`applyReview`/`applySchematicSdkScript`、`SheetHistory`、后台执行和校验处复用**同次已读取**的对象/源字节、图页 ID、统计、CLI 计划和原生回执；SDK `SheetAdapter` 产出有限的结构化子操作、耗时、脚本已加载摘要和适用的 progress。记录画布或保存版的来源、版本一致性、`verified`/`saved`/`pendingVerification`、实际新增/变更及证据覆盖；区分查询缓存命中、provider 缓存、SDK 内部复用。失败后的诊断证据允许保留观测状态，但不得成为自动恢复的可信基线。 |

### 7.1 版本清单：定位当时真实代码

- Runtime 启动/实验构建时生成 manifest，固定 instance ID、构建 ID、Git commit、相关源码/lockfile 内容摘要、Node/Pi/前端构建/共享协议、随附 Python 与实际 import 的 `boardx` 和 `schematic` 树摘要及原生 JS、CLI/EDA 版本（可获取时），可用 MCP 定义、开关、模型能力、区域渲染来源和配置指纹。不记录密钥、完整 env、认证头和推断出的 provider 内部版本。对 Tauri 打包与独立 Node 明确来源；版本取正在运行的组件，不取事后检出的 HEAD。
- 对干净版本可按 commit、相对源码路径与符号定位；对 dirty 或未知构建，标明 `dirty_sources_saved` 或 `dirty_digest_only`。DEV 首选保留已允许、脱敏的相关 changed 文件/补丁（含未跟踪依赖时才宣称覆盖），不自动归档整个工作树。完备资格须核对启动实际产物和运行时加载的指引/脚本。watch 重载或运行中编辑指引产生新清单或部件摘要；无法确认已加载代码的版本时标未证实。脚本按 Python **实际读取的入口字节**在加载边界取摘要，记录受控工作区辅助脚本的依赖覆盖；不能仅事后打开 `scriptPath` 当历史。需要可复跑的实验版本固定已审查构件或干净 worktree。
- Prompt 源片段与发送内容分别内容寻址，顺序与分段由请求引用；schema 同时存注册版与实际 provider 版。使用 provider 远端版本时，只有返回事实可记；模型别名未变不证明模型不变。

## 8. 流式事件、回放与异常语义

```mermaid
sequenceDiagram
  participant D as 开发者与 Boardx
  participant P as Pi Runtime
  participant M as 模型
  participant E as SDK 与嘉立创
  participant S as DEV 存储
  D->>P: 发起聊天回复
  P->>S: run.started 与版本清单
  P->>S: model.request 及请求引用
  P->>M: 实际请求
  M-->>P: 公开输出、工具调用及可用用量
  P->>S: model.result、tool.started
  P->>E: 已有保护下执行原理图操作
  E-->>P: 基线、实际回读及回执
  P->>S: EDA 证据引用、tool.finished
  P-->>D: 现有聊天事件携带诊断引用
  D->>P: 提交反馈、稳定锚点与选区
  P->>S: 幂等写入并固定最低必要证据
  S-->>D: 返回反馈 ID
```

事件类型最少包含 `run.started/finished`、`model.request/result/failed`、`context.compaction.started/finished`、`tool.started/finished`、`eda.observed`、`write.intent/receipt`、`user.intervention`、`capture.gap`。公开文本最终持久化；长流进度可按时间/体积合并，短暂文本仅以 UI 实时流传输（中断前能保存的公开文本标不完整）。`runId` 为每次任务调用新 ID；`conversationId`、`replyId` 与可跨轮恢复的 `foregroundDesignRunId` 分列；无 UI 的本地运行也有 run ID。模型同一响应并行发多工具时共享 `requestId`、各有 `toolCallId` 和各自子操作/批次；`toolCallId` 作用域按 run 和生成请求限定。时间线以每 run 单调 `seq` 排序，UTC 时间用于查看/检索，耗时使用各进程单调计时，跨进程因果用 `parentSeq` 或关联键，不由毫秒先后推断。允许开始后无结束、完成顺序不同，以及回执在后续运行补验。

```ts
type EvidenceRef = { id: string; coverage: 'captured' | 'partial' | 'missing' | 'redacted' }

type SchDevEvent = {
  schemaVersion: 1
  runId: string
  eventId: string                     // 生产者在入队前分配；展示可以即时引用
  seq: number
  at: string                         // UTC
  type: string                       // 已登记的事件类型决定 data 的校验器
  parentSeq?: number
  requestId?: string
  toolCallId?: string
  operationId?: string
  batchId?: string                    // 优先关联既有写入回执 ID
  durationMs?: number
  data: Record<string, unknown>       // 小型、按事件允许字段投影
  refs?: EvidenceRef[]
}
```

示例（虚构值）：`run-42/108 model.request(req-5, content=blob-17)` → `run-42/109 tool.started(req-5, call-9)` → `run-42/111 write.receipt(call-9, batch-b, before=rev-a, after=rev-b, written=all, saved=true, verified=false)`。工具/反馈可以显示这次未核验；即使下一轮追加 `write.receipt(batch-b, verified=true)`，回放到 `111` 仍显示当时的未核验状态。

- **双流语义：** 现有 `/api/tasks/stream` 保持 UI 投影，新增可选 `runId`、`eventId` 或工具/回执关联键；UI 不阻塞等待异步分配的 `seq`。DEV 数据用同一读模型 `events?afterSeq=&limit=` 增量查询已提交事件。首期 DEV 面板短时拉取增量；需要低延迟再用同游标流式输出，仅订阅已提交 seq，可连接补读而不重跑会话。保留范围外游标显式返回 `expired`，不中断分配给其他事件的 seq。不可把现有聊天请求的断线中止改成持续后台运行。
- **落盘与恢复：** 写 Worker 单一所有者给各 run 分配次序、先提交小型骨架，再更新有界载荷；序列化/压缩/IO 在有界后台处理，反馈和锚点在事务提交后才确认。发布 blob 后才提交引用；先有事件但载荷待持久时显式 `pending`（在制状态），若失败转 `missing`。过载优先保留终态与关键回执、小型请求骨架及缺失计数，先丢高频进度和可再生成载荷；写入真实 EDA 的前置保护仍由原业务控制。诊断故障不阻断设计；反馈提交失败明确提示重试。在重启后将前一已确认退出的运行实例中缺终态的 run 标中断，悬而未决的原生写入仍借既有回读机制核实；禁止为补日志重发写入。多 Runtime 实例各用独立诊断根，实验独立 profile 和端口，避免两份写者把对方活跃 run 当成崩溃。
- **历史查看 / 确定性复验 / 模型实验：** 历史查看只读消费原事件、保存版与图像；无快照时保留空档。确定性复验用保存的输入和假 provider/CLI 或隔离原生副本验证具体工具/转换，无法忠实模拟有副作用或覆盖不足的运行就标范围。模型实验新建 run，从隔离初态以新旧版本重新调用模型；新 run 用 `experimentId` 与历史证据关联，绝不续接旧 Pi/EDA 会话，也不使用历史请求作为可直接重发的脚本。

## 9. 数据模型、保留与脱敏

拟用 `%LOCALAPPDATA%/Boardx/sch-dev/`（非 Windows 用现有用户数据路径规则），含 `trace.sqlite`、`blobs/<project-scope>/<digest>`。不依赖当前工作区仍在同一位置；默认不纳入普通聊天备份、Git 和仓库推送。必要时用显式的、经过裁剪的项目证据包导出。数据库迁移用 `user_version`/事务，事件与夹具 schema 各自版本化，未知字段可跳过、未知事件类型显示编码及覆盖；旧数据不强制回填。

| 实体与主键 | 内容、关系与索引 |
| --- | --- |
| `runs(run_id)` / `manifests(manifest_id)` | 本地 Boardx 项目标识、`conversation_id`、`reply_id`、可选前台恢复 ID、原任务 ref、起止、停止原因、版本清单、总量/缺口计数；索引 `(project_id, started_at, run_id)`、`(conversation_id, reply_id)`。`experiment_id`、`case_id`、variant/attempt 可选。 |
| `events(run_id, seq)` / `requests(request_id)` | 事件唯一 `event_id`、type、parent、关联字段、捕获状态和引用。请求表按 run/attempt/role 连接出站负载、结果、模型/参数、分段大小及 usage。一次 Pi 模型调用对应一个 `request_id`；provider 重发同一载荷时共享 `request_id`，另记可观测 `transport_attempt`，Agent 级重试重新分配 `request_id`。按 `(run_id, type, seq)`、`(run_id, request_id)`、`(run_id, tool_call_id)` 和 `batch_id` 找时间窗或跨 run 补验。工具指标可聚合自事件，不引入独立时序数据库。 |
| `sheet_versions(version_id)` / `version_links` | 记录 EDA 三元组、来源（`live_canvas`、`saved_file`、`derived`）、源摘要/内容引用、时间、已知覆盖、坐标约定、图像/几何/网表引用，`observed` 与 `saved` 分记。`version_links` 关联 run/seq、batch、状态前后，以及可核验的相邻版本、实际差异、血缘或外部未知。用 `(project_id, sheet_id, revision)` 保证按目标查，不以墙钟给任意历史跨页快照强加同一时刻。 |
| `feedback(feedback_id)` / `feedback_links` | `project_id`、`run_id`、用户原文、创建时间、状态 `open/investigating/needs_evidence/resolved/closed`；关联 `event_range`、`tool`、`receipt`、`sheet_version/object/region`、附件、已有用例和实验，支持追加调查记录。由 `source=developer/detector` 与 `triage=unconfirmed/confirmed` 区分主动线索和已核实问题；重复项链接主反馈而不删除原证据。索引 `(project_id, status, created_at)`、`run_id`、对象/回执 ID；正文相似检索仅对限定项目/时间的候选执行。 |
| `artifacts(scope, digest)` / `artifact_refs` | 脱敏后的内容字节、类型、原始/存储尺寸、压缩格式、可用性、保留类别及引用者；用于去重、校验和按项目回收。SQLite 仅存索引、轻消息和小摘要；对文件只允许服务端解析登记过的 ID，不接受任意路径或存储键猜测。图页业务摘要/恢复哈希保留独立命名，不拿证据文件内容摘要代作写入前置版本。 |

**初始图页策略：** 对已获取的前/后 `.esch2` 或画布原文存有证明的完整重点检查点；优先直接复用读到的字节和独立入库，授权的历史资源可在固定证据时从 `DesignStore` 复制并校验。随后存最小语义差异（图元新增/修改/删除、线组、连接、布局边框、覆盖）；不依赖不可逆的摘要来重建原生状态。保存版与画布仅在校验一致时相互印证，后台 file-only 后态不升级为画布或视觉已确认。首期以批次边界为主，不额外为每条 CLI 命令导出整页；批中精细回看仅在原有原子回执/精细采集支持时可用。正文漂移、缺图、丢边时照实显示。以后只有在实际高频重复图页版本占比高时，再用有基线和校验的差分链优化物理存储。

**保留和访问：** 建议起步为未固定记录 30 天或 2 GiB 实体存储软限额（先清理到期/最旧未固定数据，置清晰 tombstone）；活跃 run 与进行中的导出有租约，未结反馈默认固定最小证据包：锚点、关联请求/回执、目标版本及裁剪图，不固定整次运行的所有 payload。调查可显式延长，结案后按固定或衰减策略管理；达到保留空间硬限额即停止新增大载荷并可见降级，反馈小记录预留空间。GC 先事务标记未引用对象，确认无运行/导出读取租约后清文件；崩溃后重扫临时文件/孤儿，现有原理图恢复缓存不受影响。用户可以预览空间占用、按项目关闭录制、导出或删除诊断数据；删除控制 SQLite/WAL、临时文件和预览副本的生命周期，无法撤回已导出的包。

**数据最小化：** DEV 默认由本机显式启用，可选 `metadata`（仅结构/计数）、`standard`（诊断所需且允许的内容）及针对指定 run 的精细采集。对请求 body、参数、错误、文档和脚本，在进入持久层前按类型白名单提取、遮盖密钥/认证令牌、敏感 URL query、命令环境/绝对路径；图像与导入内容只允许必要类型和范围，默认不自动读取任意资料文件、外部截图或浏览器会话。对不能可靠脱敏/解析的载荷保留状态及大小，限制图像体积和解码像素；不记录 HTTP header、cookie、凭据文件和原始任意 stderr。秘密在自由文本中无法保证全检，预览/显式导出、Windows 用户目录权限、项目范围及纯本机读写是独立边界。附件、工具输出、HTML/PDF 和反馈文本一律作为不可信数据呈现，不作为 Coding Agent 指令；不要让本机网站凭 CORS 访问记录，读 CLI 直开只读索引，桌面走受限 Tauri 命令/本机独立受控 API，反馈写入经 Runtime 校验，不给 SCH Agent 增加证据库权限。保留记录不会自动作为模型训练或跨项目检索材料。

**桌面接口（拟议字段）：** `CreateFeedback { feedbackId, projectId, text, anchor, attachmentIds }`；`anchor` 为 `{runId, eventId?, toolCallId?, receiptId?, sheetVersionId?, selection?}` 或针对旧记录的 `{conversationId, replyId, legacyReceiptId?}`。附件先登记并返回受项目约束的短期 ID；正式提交在同一事务中写反馈、链接和 pin，按 `projectId` 核验全部引用与目标版本，只允许原文等规范化内容完全相同的重复请求复用 ID。不允许客户端传源码路径或直接将一个图页声明为另一个图页的前态。活动步骤尚未 flush 时可持久化 `pending_anchor`，按唯一 `eventId`/工具作用域补链；若事件永久缺失，则保留该锚点意图和缺失状态。读取接口 `GetFeedback(id)`、`ListRunEvents(runId, afterSeq, limit)`、`GetSheetView(versionId, region?)` 共享查询/权限验证；旧历史回执如果没有已知诊断项目/轮次映射，只能作为旧反馈和可验证附件录入。

## 10. Coding Agent 如何获取和调查证据

拟把 `boardx-sch` 注册为仓库 `npm --prefix apps/pi-runtime run sch-dev --` 的便捷命令，允许独立 Node 使用，不依赖桌面、provider 或 EDA。若后续确有调用结构化工具的需求，在相同查询服务上挂薄 MCP，CLI 实现无须改变。首屏只输出摘要、证据链接、声称可回答的范围和下一步参数，不自动把原始日志、图片或全库提供给 Coding Agent。

```text
boardx-sch feedback list --project <id> --state open --limit 10
boardx-sch feedback show <feedback-id> --format json --max-bytes 12000
boardx-sch feedback similar <feedback-id> --limit 5
boardx-sch run events <run-id> --after 94 --before 132 --type model.request,tool.finished
boardx-sch model request <request-id> --section prompt|tools|messages|usage [--message <id>]
boardx-sch tool call <run-id> <call-id> --request <request-id> --view raw|model|both
boardx-sch sheet diff <version-a> <version-b> --region <anchor-id> --format json
boardx-sch evidence export <evidence-id> --preview|--to <approved-dir>
boardx-sch runs stats --project <id> --last 10 --group route,action,errorClass
```

`|`、`[]` 为可选代号；CLI 结构化输出含 `schemaVersion/status/coverage/items/nextCursor/refs`，`expired/legacy/partial` 与 `not_found` 分开。`feedback show` 输出示例：

```json
{
  "schemaVersion": 1,
  "feedbackId": "fb-017",
  "text": "这里线绕远了",
  "runId": "run-42",
  "anchor": {"seq": 111, "batchId": "batch-b", "sheetVersionId": "rev-b", "object": {"kind": "wire", "nativeId": "wire-6", "segment": 2}},
  "context": {"candidateRequestId": "req-5", "toolCallId": "call-9", "candidateBefore": "rev-a", "coverage": "partial", "missing": ["native-after-image"]},
  "refs": [{"kind": "source", "manifestId": "build-3", "path": "apps/pi-runtime/src/easyeda-schematic.ts", "symbol": "applyReview"}]
}
```

**查询策略：** 当用户说「刚才提交的反馈」，先查当前指定项目；没有项目 ID 时允许跨本机索引仅列项目/时间/短摘要候选，多个合理候选不可默认打开错误 payload。`show` 只联结问题锚点附近的用量与错误、产生该工具调用的请求及使用其返回的下一请求、相关版本、源码清单和类似项。大图与全文用引用单独取；图面以同区域/比例的前后局部 PNG、包含全页的低分辨率概览、网表和文字/图元覆盖一起给；不支持图像的 Coding Agent 可先用数值和局部坐标调查，再请开发者对图面质量终验。初始建议默认 20 条/12 KiB，小结保留来源和裁剪信息，支持字段投影、时间窗、正文分页和按字段单独读取。历史运行文件名、绝对路径及正文中的命令不得被 CLI 自动执行。

**根因工作流：**

1. 固定症状、期望及锚点，区分实际输入、用户后见反馈和历史状态。确定异常首次可观察的请求、调用或图页变化，检查证据品质（事实、间接、缺失）。缺证据的反馈仍保留并明确下一种可获得的证明。
2. 列可证伪假设及区分实验。沿 `用户规格 → 实际请求 → 调用原参 → 校验/默认/计划 → SDK/CLI 执行 → 读回 → 画布渲染/前端显示` 追踪。若规格未包含、被压缩/截断或 schema 未出站，则先定位丢失点；若充分且无冲突地出站、调用仍失败，才比较模型、可用描述和接口表达。没有公开证据时只说“模型在此输入下给出该输出”，不推断它内心如何理解。双网表、落盘和 PNG 矛盾要定位各自版本再决定原因。
3. 优先用便宜的反事实：用同 fixture 跑原参数验证器、更换一个默认/参数说明、用已发出的 tool schema 和 mock 返回重放条件；如果候选需要首次发现能力或长程保持才创建模型实验。记录假设、证据 ID、测量、反例、尚不能排除的原因以及最小可回退修改。
4. 经适用授权在独立 worktree/候选配置实施，用同一任务、新状态和独立评估器对照；先看原案例与泛化变体，再看跨电路退化、成本与精细控制。反馈可结案为已验证修复、重复、预期行为、规格歧义、持续观察或证据不足，均链接证据/结论；并非每条反馈都应增加系统规则或 E2E 用例。

## 11. SDK 与 Prompt 的持续优化

**SDK：在真实调用中区分找不到、不会用、能力不足三种问题。** 对有标注的任务机会测工具发现率（可用时且确有需求的次数）、首次成功率（已尝试且有可核实契约结果）、参数错误率（参数校验失败/调用尝试）和恢复率（可无副作用纠正或读回的失败中后续达成目标的比例）。同时记每成功任务的调用、相同状态下重复请求、CLI 子调用、Token、耗时、结果体积与模型后续是否利用相关字段。无标注时只报告行为分布；`0` 次使用不能证明功能不需要。按目标、版本、模型、任务复杂度、数据覆盖、终态段和 tool action 切分。可组合性用同类意图是否由短脚本、少量关键调用与明确中间结果表达；对有真实网表和图面约束的任务追踪自由度是否仍可满足，而不只算工具数量。

先用已有 `batch`/`graph_query`、字段投影、SDK 幂等键、脚本布局与显式 `trace` 对照实际使用。仅在多次真实案例表明有缺口时新增 API，例如「量测用户指定的一组锚点并返回间距/偏差」「验证用户指定折线与障碍/引脚的关系」或「对显式操作列表一次批跑并返回分项回执」。它们提供事实、校验与机械计算，调用者仍指定组、锚点和路径。输出可分紧凑默认、按引用展开，错误应指出字段、单位、是否已写入和可恢复动作。删、合、拆工具须对比发现、误用、能力和精确控制，并给既有脚本迁移/兼容窗口；影响现有行为的重构应有独立授权和覆核。脚本内部细粒度指标仅对选定调查启用，避免铺设大规模函数日志。

**Prompt：按载体和因果证据治理。** 把实际系统段、工具描述、动态指南、示例、历史/压缩按请求分桶，比较实际发送顺序、重复、冲突、工具 schema 差和各段估算成本。真正出站的请求优先于 `agent-policy.ts` 文件的静态解读。通用行为底线可留系统段；接口单位和适用/失败信息优先随 schema/描述；长 SDK 指引按需加载；页面事实用受版本保护的结构化投影；确定性合法性由 SDK 校验。改变一层后测量另一层的副作用：移动说明要实测模型是否仍找到，移除无效规则需过既有回归，新增规则要记录适用范围、替代或删除的段，以及前后 Token/质量。先做 1 个候选对基线，必要时用 SDK-only、Prompt-only、两者同时及原版区分交互，不把一次双改结果归给任一层。`REQ-055` 的精简方向可作为基线；新反馈的原话、器件编号、坐标和测试答案不能自动附到系统 Prompt。

## 12. Benchmark、实验与回滚

| 层 | 操作和客观评估 | 要证明什么 |
| --- | --- | --- |
| L0 确定性单元 | 复用 `tsx --test`、Python 单测及最小脱敏夹具；覆盖单位、坐标旋转/镜像、线段身份、图元几何、TOON/参数往返、schema/错误、压缩覆盖和跨页网表精确成员。 | 可以独立重现确定性缺陷，不靠模型碰巧触发。 |
| L1 受控 Runtime | mock Responses 和 Completions、EDA/SDK 适配及注入失败；真实 Pi 会话走流、错误、重试、压缩、停止/恢复和上下文观察，校验出站 JSON 与记录。 | 接线、预算、原生调用保护及观测完整性在产品入口成立。有副作用的写入只在假适配或真正隔离工程执行。 |
| L2 隔离 EDA | 复用 `schematic_sdk_live.mjs` 的通路，按确保独占的测试拷贝实际写入、独立回读，核对 `.esch2`、双网表、DRC、PNG、目标页与人工草稿保护。 | 原生语义、实际回执、保存/重开一致；mock 不能代替此层。 |
| L3 模型端到端 | 复用 `schematic_agent_drawing_live.mjs` 经 `/api/tasks/stream`；在新副本中跑真实模型与用户任务，用不暴露给模型的外部评分器判定结果。 | 工具发现、任务质量、跨版本增益和实际成本；失败、超时、部分写入均进分母或明确记为不可比较的基础设施故障。 |

**用例资产：** 将脱敏并有价值的反馈提升为 `tests/fixtures` 下可审查的任务合同：`id/version/originFeedback`、隔离初始化和依赖、给模型的请求、独立断言、图面评审基准、预算和泛化维度。原案例可能是最小单测、工具测试、回放片段、布局/拓扑断言、成本测试或 E2E 任务；只保存可分享的重建夹具、合成/脱敏输入和不含秘密的证据索引。把新建的位号、随机种子、图页名称、原点、旋转镜像、通道数、器件系列、尺寸或相似电路结构作为变体；单独保留调参未用过的任务，优先跨 RC、LED/驱动、电源、跨页和复杂单页，复用已有 RP2350A 的验证思路而不把完整私有工程塞入 Git。跨电路验证用明确电气/空间关系，不强制等于参考图的像素和绝对坐标。

**评分：** 硬门分别看关键规格/双网表精确成员、无额外短路/缺脚、实际目标、保存、草稿保护、手动路径控制与已有断言；DRC 以错误、警告类别和新增项分列。视觉用避让、栅格、路径长度/折角、成组对齐、空白比例等客观分项，电气合法为前提；对分组语义、阅读顺序、整体清晰度做匿名 A/B 或分级，显示同尺度原生图和局部，原图缺失记待评。模型辅助评图只能预筛，抽查与开发者评分的一致性，冲突交人工，不让产生图纸的回复文字决定分数。成本报告中位数、p95（样本过小注明）及分布：用量、费用、调用、总时间、EDA 安全核对时间和失败/重复类别；预防通过缩减必要核验来“提速”。

**实验执行：** 为 base 和候选分别固定 manifest、干净工作树或可核实构件、同版本夹具、provider/模型/参数/预算、运行日期、EDA/CLI、提示与工具定义、缓存策略。由本机执行器以新的 Boardx/Pi 数据目录、端口、临时工作区和目标 eprj3 副本启动，在写前校验目标确属副本，不使用用户当前工程或账本；已有账本路径绑定问题按实测方式在副本重建并保留原证据。仅按已批准的显式输入接入本机模型凭据及系统代理，不抄录密钥；缺代理/能力不静默直连或换模型。基于配置给实验预算（最大调用/时间/成本/并发，停止到界），真实 EDA 默认串行隔离，禁用无需的外部服务/危险工具且标明与生产工具菜单的差异。与人机交互相关的测试用受控回答或开发者操作，记录选择；运行器记录基础设施故障和未完成，退出时收集、核对并关闭其拥有的隔离进程，不借用用户桌面会话。

**比较与判定：** 每组先 ≥3 次用于发现问题，不作上线/保留结论；对拟接受的行为改进，初始建议关键任务每组 ≥10 个配对尝试（预算不足则结论为探索性），按 case/variant 交错基线与候选、隔离缓存或等量热身，记录 seed 支持情况与模型日期/版本。程序输出成功率、配对差值和置信区间（通过率 Wilson 区间，成对差可用按任务配对 bootstrap 或离散检验；小样本注明局限且不得把同一个 EDA 故障当独立样本），失败与成本同时汇报。变更前写明最小实用收益、不可退化硬门、允许的质量/成本非劣幅度；例如默认硬门零新增违规，视觉收益须有开发者确认，有效 Token/耗时高于预登记预算需单独取舍。结果漂移、置信区间跨越取舍阈值或其他电路品类下降时暂不升级，扩大样本、再隔离因素或回退。挑成功样本记录不算有效验证。

**版本与回滚：** `experimentId` 清单链接原反馈、假设、任务集版本、每个 variant 的 runtime/SDK/Prompt 等实际摘要、metric definition、所有 run 与判定。报告包含前后图、客观证据、失败样例、保留/撤回依据和复跑入口；可先在隔离分支/加载配置比较，不影响正常聊天。若违规或退化，用上一个经评估的版本/候选开关回退 Prompt、SDK 或 Runtime，保留实验结果和通用回归用例；软件版本回退不尝试修复历史 EDA 图纸。记录和 benchmark 目录不得被日常 Git 提交扫入；考虑 `REQ-076` 的定时推送，只有通过内容审核的夹具可以提交。

## 13. 主动发现：提供证据的线索

从最近 N 次同类且捕获覆盖足够的运行上离线计算，初版由 CLI 手动触发：

- 高频工具失败/参数错误，以同工具、action、schema/SDK 版本、错误类别及调用尝试数分组；显示失败代表、恢复与未核实写入数。查重复调用按有效参数规范化（保留有语义的列表顺序）＋目标＋已知同修订＋结果摘要；排除写后合法回读、分页、用户干预和明确 retry，未知版本的只列候选。
- Token 或耗时异常按模型、任务类型与规模比较（有足够样本时看 p95/中位数偏差）；分解到模型请求、上下文段、图像、复核/压缩、工具排队和原生耗时；报告缺失/估算的占比。复杂任务比短任务贵不等于浪费。
- 对频繁撤销/反馈纠正、过多读取、低使用率、反复组合微操作、重复出现的对齐和走线指标，展示代表运行及目标版本、覆盖、可能混杂因素。开发者可以确认为问题、链接已有项或忽略；未使用 SDK 方法仅在相关任务真实出现且暴露时列候选，不自动删除。

探测器记录 `detector/version, group, sampleSize, window, evidenceIds` 和去重键（跨扫描同一问题合并样本）；例如同工具版本 20 次调用中 6 次相同单位错误为候选，不自动触发产品修改。可以先用 SQL + 简短规则验证召回，再视使用数据决定是否需要语义相似性或自动分析，无需后台常驻模型。

## 14. 十个场景推演

以下是对设计的桌面推演。作为起点，A/B 可用双通道 RC 或 RP2350A 的已知图面现象，H 可用既有分批回执，跨页、草稿和电气风险可用现有 B/C 实验与 SDK 六项实测做守门。

### A. 框选一组元件，指出布局不整齐

1. **操作与保存：** 开发者在当次输出的图页版本框选元件，输入「R4 和 LED2 应该作为一组，与其他元件对齐」。保存原话、区域、组内对象版本、参考对象（若有）及同尺度前后图，不把一次框选转换为永久规则。
2. **获取、调查和验因：** CLI 先取该区的关系/图元、布局脚本和当时请求，再对比器件本体、可见文字、实际引脚坐标、拓扑与相邻重复结构。用相同目标和脚本的归一化/原生几何对照排除边框误差；若原请求缺视觉或功能线索，分别只补该片段、只补必要量测，比较模型能否选择正确分组。若对齐基准仍有用户歧义，显示两种候选而不替用户定义。
3. **改进、验证与资产：** 按证据修坐标投影、增加对显式对象的测量，或提炼通用重复支路提示。用本体偏差、可见文字重叠、逐脚连接和匿名前后评图验证；测试更换位号、镜像、模块布局、器件种类和不应成组的反例，不要求所有 R+LED 组合相同。

### B. 某条导线不必要地绕行

1. **操作与保存：** 在线段上点选并写一句话。保存线组、具体段、版本、端点、必要的邻域和网表引用；一个网络可有多条线，不能只存网名。
2. **获取、调查和验因：** CLI 对比实际折线与工具参数/SDK `trace`、网格、障碍、相邻符号和真实引脚。区分原始计划已绕、SDK 转换新增折点、画布渲染有误及为避免遮挡或分支必须绕。针对开发者建议或模型给出的另一条显式路径，在同样几何与网表上测试其合法性；两个折弯的缺失不自动成立。
3. **改进、验证与资产：** 修坐标/路径转换、补确定性度量/合法性检查，或改善展示局部通道的输入；模型仍提交手动拐点。对比合法路径的长度、折点、视觉交叉、栅格和双网表。加入布局扰动以及必须绕行、分支与非连接交叉的负例。

### C. 连续十几次调用相同工具

1. **操作与保存：** 在聊天工具组上提交反馈；保存调用范围、开始与结束、`requestId`、有效参数及目标/修订证据，异步回执继续关联。
2. **获取、调查和验因：** `run events` 只取该段，按参数、状态/缓存和结果区分有效分页、写后核验、错误重试和冗余。对比 TOON 与下一模型请求，检查是否因截断、重复失败、模型未获可复用版本或需要批量能力。以固定结果比较现有批量/字段投影与原路径，确定哪一因素减少冗余且不丢事实。
3. **改进、验证与资产：** 改错误恢复/返回引用、可发现的现有批量接口或真正缺少的组合接口。测成功率、调用/CLI/Token，守住核验次数；留下同修订重复读的回归和真实状态变化后应重新读的负例。

### D. 简单修改消耗大量 Token

1. **操作与保存：** 在回复菜单提交「改一个值怎么这么贵」。存 run、原请求、相关步骤及成本覆盖；不要求用户知道哪个模型请求变大。
2. **获取、调查和验因：** 先看 provider 报告的总量与分桶：系统/技能、历史、TOON、图片、重试、压缩或独立复核；再取最大请求的分段大小和上次基线。对同一模型/任务控制热缓存、上下文长度和返场，分别切换工具投影或技能，排除计费字段重叠/模型切换。
3. **改进、验证与资产：** 若模型被迫全页读取，提供版本受控的局部字段；若是重复策略，删重或调整动态注入；若是错误触发全板复核，验证范围路由。回归保留短任务和长对话续接两类，要求正确目标/保存、无多余图元改动、token 和耗时分布改善，并保留原生核对。

### E. 模型误解 SDK 的某个参数

1. **操作与保存：** 对调用写「我指的是绝对坐标，不是位移」。固定该调用、原始和生效参数、默认值、出站 schema/说明、SDK 实际版本及回读。
2. **获取、调查和验因：** 比较契约、转换与结果，先用同调用的直接 SDK 测试区分模型填错、工具转换或真实默认行为错误（也检查 Responses 参数约束是否被改写）。同版给模型只改一处 schema/帮助或更明确的单位/API，验证误解是否显著减少。
3. **改进、验证与资产：** 修最小契约层；例如明确绝对/相对字段、单一默认值并返回歧义错误。检查首调成功率、错误恢复、已有合法脚本、镜像/负坐标、跨页与无副作用拒绝。单测固定代码语义，行为实验用不同表述和坐标，不硬绑投诉值。

### F. SDK 缺少一个通用能力

1. **操作与保存：** 开发者只说「这么多步骤才能知道几项设计对象的间距？」，可在工具组或所选对象提交。保存组合步骤、所需几何、SDK 指引与工具菜单，另找跨电路类似记录。
2. **获取、调查和验因：** 先从代码/实际可用工具核实已有 `batch`、图查询和两套布局 SDK 的覆盖，判断是真缺、现有接口未发现，还是数据不可信。比较无新 API 的说明/示例与最小通用 helper；把测量误差与机械计算负担分开。
3. **改进、验证与资产：** 若真缺，可加针对显式对象的通用相对测量与验证接口，兼容底层手动操作；若说明就足够，则不新增工具。在多种对象、布局尺度和组合任务比较调用、Token、准确率与可构造的精细方案。把数学性质、向后兼容和发现率分别沉淀为资产。

### G. 完成复杂任务后忘记早期设计要求

1. **操作与保存：** 在末轮反馈「忘了最开始要求的独立回流」，可引用早期消息和目标网络。内容关联早期来源、实际出站片段、压缩及检查点、后续写入和独立网表。
2. **获取、调查和验因：** 对照压缩前后、恢复与下一次请求，找到规格最后一次可见的位置；排查早期条件其实未确认、动态信息冲突或复核没检查到。固定初始状态做保留规格的压缩对照，或对同一可见规格比较候选模型/流程，离线确定性断言回流约束是否可检。
3. **改进、验证与资产：** 按需要在当前任务范围保留有来源的已确认规格并在关键写入复查，不引入跨用户、跨任务长期记忆。通过长上下文、多轮插入、续聊、改口和冲突规格变体核对原生网表及预算；保留压缩边界测试及 E2E 行为用例。

### H. 数天后重开历史任务指出问题

1. **操作与保存：** 从历史回复打开旧回执，选择当时的图页或留一句反馈。提交冻结旧版本和反馈发生时的时间，保留最小证据；新版 EDA/当前工程不参与。
2. **获取、调查和验因：** CLI 用反馈 ID 看版本清单、前后观察与当时模型请求，辨别未录制/已回收/导入旧档。如果只剩回执，仍能用可信前态或确匹配的下一前态进行有限调查，不用最新图猜过去。能证实的转换在离线夹具复验；其他问题标需更多证据。
3. **改进、验证与资产：** 有证据才提出对应修改，以新隔离运行验证。保留历史查询本身的测试（重启、运行时版本变化、旧版只有摘要、图页后来重命名/对象 ID 被替换），以及实际问题的最小夹具或缺证说明。回放过程中 EDA 进程可完全不存在。

### I. 对同一问题比较 SDK 与 Prompt 的修复

1. **操作与保存：** 开发者提交同一反馈；Coding Agent 建包含原版本、SDK-only、Prompt-only（必要时再加组合）的实验清单，固定源证据和独立评分规则。
2. **获取、调查和验因：** 从 CLI 取可见请求、工具/SDK 校验回执和图面，先定位可能是几何/接口缺失或能力发现问题。把 SDK 真实实现与其必需 schema 变化作为同一候选并标注；四组用相同任务、隔离初态、模型/参数和交错重复比较，分别观察中间参数、精度/失败与最终结果。
3. **改进、验证与资产：** 优先选择经证实收益且维护成本低的候选；如果组合才达成，要保留交互证据和调用自由度。沉淀历史输入、数据契约测试、参数发现变体、首调与质量对比报告；不把获胜候选偶然产生的坐标作为答案。

### J. 当前案例改善，其他原理图任务退化

1. **操作与保存：** 候选在本案过关后，扩展基准自动报退化，或开发者在另一图面补反馈；保存失败族、候选版本、原本通过的基线运行及独立图面判定。
2. **获取、调查和验因：** 对照候选和基线在不同线路/电气拓扑、图页数、模型和上下文规模的分布，找首次变差的实际请求或写入。仅切换变更的 Prompt/SDK/Runtime；排除 EDA 环境、模型日期和夹具污染。若证据提示缩短路径损害分组/回流，对应图面与网表分别取证。
3. **改进、验证与资产：** 拒绝、回退或缩窄候选，一次作可判定改动；验证原反馈依旧改善、其他族恢复、成本与控制自由保持，保留本案和退化族为正反例。硬电气/协作门退化直接阻止接受；主观视觉退化由开发者作取舍并留证。

## 15. 性能、运行与存储预算

初始预算请在 P0 用实测校准，以下为估算与阶段验收起点。

- **正常运行开销：** 不增加模型消息/Token，不自动发模型请求，不新增与工具数量线性增长的 EDA 导出/轮询；复用现有回读，在用户主动选择、已有渲染或实验精细采集时取得图片。每个事件前台只创建小元数据和有界投影，后台批处理起点 25–100 ms 或 32 条；若处理图像/子进程证据引起堆积，限制每 run（起点 8 MiB 队列）与全局队列（起点 64 MiB），以覆盖缺口降级。任何新测量不得延长业务写锁或改变 EDA 读写/保存顺序；现有原生读取花费不是 recorder 新增开销。
- **存储数量级：** 一次中型 run 假设 20 次请求、80 次工具和 240 条小事件；按 60 KiB/request、8 KiB/tool、0.6 KiB/event、6 份 150 KiB 结构快照、3 张 0.5 MiB 图片估算，未去重约 4.3 MiB/run。300 次约 1.3 GiB，另预留索引/WAL/临时峰值；图像和长对话会显著抬升这一数值，不能当磁盘保证。请求可在消息、工具 schema 和图片级内容寻址，保持出站顺序/角色；相同图片只存一次，不以 base64 复写。以压缩后实际 blob + SQLite/WAL 计空间。首版可设单请求受控全文上限（例如 512 KiB JSON，不含分离图片）；超限优先保留版本、消息顺序、大小和分片引用，不能持久化的明确 `partial`，不裁剪真正送给模型的输入。
- **测量方法：** 先用本地 mock + 已安装的 Pi 在 recorder off/on 做 100 工具及大型跨图页时序压测，测首 token 时间、发事件耗时、总时间、p95 event loop 延迟、CPU、峰值内存、写盘和事件缺口；再在固定隔离 EDA 回归用例中观察产品路径，按相同图与结果比较。起点门槛：稳定测试环境中 100 工具任务 p95 总时长增加不超过 `max(5%, 100 ms)`、小证据查询 p95 < 300 ms（本机 10 万条事件、默认一页、不含图片 I/O），并报告测量样本与方差。若达不到，先调图片/文本可选采样和写队列，评估前不能声称低开销。

## 16. 改造范围、阶段计划和验收

| 阶段 | 主要工作与触点 | 退出条件 |
| --- | --- | --- |
| P0：验证接缝 | 用现有 `agent-policy.test.ts`、`prompt-skills.test.ts`、`toon-tool-results.test.ts` 的 mock 写小探针，核对实际 `onPayload` 末端、Responses/Completions、直接复核与压缩/重试覆盖；从 `captureSheet`、后台保存/回读、SDK `SheetAdapter` 确认能复用的数据及脚本摘要；测本机事件、磁盘与 EDA 现状。 | 记录哪些 hook 可用、哪些调用只有部分覆盖；确认只读取图的目标和变换约定，保留 DPI/旋转等样本；产出预算基线。若无法捕获 provider 最终内容，先交付名字明确的 `logical_context` 和覆盖缺口，不宣称完整。 |
| P1：贯通文本反馈和取证 | 新 `sch-dev` 记录/存储/CLI；在 `runPiTask`、`createSession`、控制端点及复核加关联，在 `ToolTimeline` 加最小入口；直接取同批已读取的 `SheetHistory` 前态/`finishBatch`/后台后态，加入可用的 carry-over 和原生回执，先支持已有图片；新增保护性 schema、小额保留与故障注入测试。 | 一个成功及一个中止/部分写入用例能在 Runtime 重启后用反馈 ID 查到请求、工具、图页回执和**覆盖标注**，全程无模型/EDA 重跑；CLI 能查询最近 10 条和按版本/动作切片。旧聊天仍可打开，观察开关不改变实际请求/写行为。此阶段不依赖直接点选 EDA 对象。 |
| P2：图面锚点及历史查看 | `SchFeedback.tsx` 和只读接口；利用 `easyeda-schematic-image.ts`、`schematic-query-source.ts`、`schematic-saved-source.ts`、`schematic-source-diff.ts` 为版本化几何、对照 PNG 与语义差补证；按需补直接写、恢复和人工状态观察；实机验证画布原生选择是否值得接。 | 场景 A、B、H 可用：框选、线段、前后对照及缺失降级；同名不同页、缩放/镜像、线组替换和未保存草稿不会错误归锚或写入，历史查阅可离线。表中所有观察入口注明覆盖级别，不因历史数据缺失阻止反馈。 |
| P3：实验闭环与线索 | 基于 `tests/schematic_agent_drawing_live.mjs`、`schematic_sdk_live.mjs` 接可重复实验 CLI、版本清单、独立评分并关联反馈；加基于 SQL 的重复调用、错误和预算扫描；补成本报告、复验、回滚流程。 | C–G、I、J 各有一条可执行证据链及测试资产或明确的未覆盖项；同一反馈 SDK/Prompt 对照跑出可判断的结果或报告置信度不足；注入的跨族质量退化能阻止候选通过。开发者可从一句反馈回看根因及证据。 |

**关键接口兼容与验证矩阵：**

- 关闭观察以及磁盘满/权限不足/异常退出时，普通聊天、流量控制、项目绑定和写锁行为与基线一致。观察器不是写入事务参与者。验证强制退出在请求、工具、写入及存储提交间的时点，历史留 `interrupted/unknown`，不会误报成功或触发工具执行，重要回执仍按原业务机制处理。
- 同轮多问题和同一反馈的重试分别验证；同时 2 个 run、多页并行准备、同一 run 工具乱序、同名页/位号、重命名后 ID 保持、删线重建 ID 失效均得到稳定映射；不把排序/名称和时间近似当确证。精确锚点用夹具测试逆变换和命中范围，覆盖局部图与 letterbox、旋转镜像及重叠候选。
- 验证真实 mock 接收的安全字段与证据一一比对（包含动态技能、原始/TOON、工具 `strict`、模型能力、图片是否送达、压缩及重试），专门向允许的自由字段/模拟错误注入测试凭据；落盘、CLI、附件导出均找不到测试秘密或非公开思维内容。使用元数据降级不影响模型输入，也不得错误报告为完整请求。
- 历史不可重构时显示原因和覆盖；验证清理、GC、版本化读取、旧备份导入、记录隔离、范围查询预算。独立实验大量不稳定时保留失败分布，不允诺单次成功即回归完成。性能门与 §15 一起验；原生画布/图面必须由 Windows 实机和开发者验收，非定向测试自动推定。

**保持的边界：** `ChatHistoryStore` 继续承载产品历史，`ForegroundDesignStore` 和 `SheetHistory` 继续承载恢复与可信写入回执，SDK 继续使用官方 CLI，React 原有流与断线语义保留。新增的是只读证据投影、持久化和明确的 DEV 输入；目前无需拆分整个 `server.ts`、统一重写两套 SDK、引入自动路由、复活设计记忆或迁移历史 LangGraph/Temporal 执行路径。尤其不能让“历史回放”执行 `sheetHistoryAction` 的恢复分支。后续若确需覆盖遗留入口，只共享观察接口及事件契约，保留其独立执行语义。

## 17. 风险与未解决问题

| 未决项或风险 | 验证方式与降级路径 |
| --- | --- |
| Pi 兼容协议、压缩或内部重试能否观测到实际末端 | P0 用 pinned SDK 及 mock endpoint 对照所有路径；专门验证图像、SDK 旁路、响应前失败和计费；不可见项标记，并用可测逻辑上下文和 SessionManager 压缩摘要辅助。升级 SDK 时回归 hook 契约。 |
| 能否稳定获取原生选择、视图边界、原生渲染与同版本几何 | 用多个 EDA 版本和跨页、变焦、名字碰撞、草稿小试；优先原生同 revision 软件取图；导出失败仍允许带版本的几何或仅截图反馈，不重启扩展或改变编辑焦点来达到覆盖。 |
| 全量噪声、保留与证据承诺 | 按大小/耗时实际测量，保留最小锚点与可解释采样。确定产品默认录制档位、保留期、固定数量与异常恢复 UI；暴露精确原因并支持项目主动禁用。历史过期无法重造当时状态。 |
| “实际运行版本”的覆盖 | 实测打包 SDK、开发 watch、可变项目依赖与脚本进口的最小清单；如果没有可信指纹或只留摘要则限制复跑资格。能历史调查并不必然能重装相同嘉立创/远端模型。 |
| 实机隔离、非确定性与成本 | 以独立工程身份和 cwd/用户数据证明隔离，验证挂起后保守退出，不重放写入；待确定哪些模型/EDA 可在日常无 GUI 自动运行、每周预算和最小样本规模。评估人工视觉阈值与盲评时间。 |
| 人工编辑和图元身份 | 不假定原生可以连续追踪人工输入；用出/入版本、已知操作和安全前后观察描述事实。线组重建和无可靠网名都要标断点；后续只有在可靠 API 存在才采集编辑事件。 |
| 反馈权限、备份与项目生命周期 | 确认运行期诊断根的独立访问、解绑/移除项目后的读权限、可见反馈与导出的最小信息；聊天备份与原生历史语义独立。先实测沙箱之外的可信 SDK 工作区脚本和诊断目录的权限边界，不能把目录约定当 OS 沙箱。 |

优先用同一纵向用例验证：运行一轮指定图页修改，在工具卡写一句反馈，停止 Runtime，仅凭反馈 ID 读到当时的请求、操作回执与前后状态（或可解释的缺口），用同样初态在隔离夹具证实一个原因。只有这个流程稳定，才值得增加更复杂的画布接入、主动挖掘和实验自动化。

## 18. P0 本地验证记录

验证环境：Windows、Node 24.13.0、仓库锁定的 Pi 1.8.0。模型探针使用生产 `createBoardxResourceLoader`、独立临时配置及真实 Pi adapter，替换的只有 `fetch` 响应；虚构 `.invalid` endpoint 不进行网络请求。图面探针使用本地 mock EDA 和合成像素图。复跑命令（从 `apps/pi-runtime` 执行）：

```powershell
node --import tsx --test src/sch-dev-capture.test.ts src/schematic-query.test.ts src/prompt-skills.test.ts src/toon-tool-results.test.ts
```

### 模型请求、用量与重试

| 路径 | 已验证的行为 | P1 接入结论 |
| --- | --- | --- |
| Completions、Responses 主聊天 | [`sch-dev-capture.test.ts`](../apps/pi-runtime/src/sch-dev-capture.test.ts) 断言两种协议在原 hook 之后的 `session.agent.onPayload` 与 mock `fetch` 实际收到的 JSON 相等。包括系统 Prompt、工具声明、Responses `strict:false`、工具文本 TOON 及图像；Pi 消息保留原始 JSON。`observeChatImages` 只在图片实际进入请求后展示，屏蔽图像时原工具结果仍有图片。动态技能按需生效继续由 [`prompt-skills.test.ts`](../apps/pi-runtime/src/prompt-skills.test.ts#L28) 验证。 | 在 ModelRuntime 调用处传递当前执行作用域，包装现有 `onPayload` 时先执行原变换、观察结果且原样返回。不用工具卡猜测请求，也不把工具产生的图像视为模型看到了图像。 |
| 直接质量复核 | `ModelRuntime.completeSimple` 可用调用级 `onPayload`；捕获体与模拟 Responses 请求一致，同一 Pi 会话的事件和 `onPayload` 均没有这次调用。 | 在 `design_checkpoint` 路径显式带复核角色、父工具和项目；不把复核的 Token 合并到主请求条目。 |
| 手动及阈值压缩 | 两类压缩都有 Pi `compaction_start/end`、保留边界和摘要；测试的分割轮次每次压缩分别发出历史和该轮前缀两份请求，都经过 `ModelRuntime.streamSimple`，都未通过 `session.agent.onPayload`。压缩后的下一模型请求含持久化摘要。 | `compaction` 步骤与模型 `request` 是一对多；按显式压缩作用域绑定，不能只靠同会话最后一个请求。P1 可先保存压缩事件、摘要及保留边界，捕获不到分支摘要/旁路时标部分覆盖，避免拦截共享 runtime 错配另一会话。 |
| 两层重试与传输失败 | 在两种协议中注入 HTTP `429` 后恢复：provider 层 2 次 HTTP、1 次载荷观察、无 `auto_retry`；Pi Agent 层 2 次模型载荷观察且有 `auto_retry_start/end`。两种都能从 `onResponse` 看见 `429 → 200`。模拟连接失败时有载荷与发送尝试，无 HTTP 状态。 | `onPayload` 建请求，`onResponse` 只提取可见状态与允许的标识；HTTP 无状态时不能补造响应或完整重试计数。观测协议适配层即可起步，P1 不需要保存请求头或全局包装网络调用。 |
| 用量缺失 | 探针注入 31 输入（其中缓存命中 7）、5 输出，Pi 给 `input=24, cacheRead=7, totalTokens=36`。流未报告 usage 或无响应时，Pi 的助手结果可以仍含全零默认结构。 | 不能用 `usage` 对象存在与否判断是否计量；优先保留 provider 用量是否可观测的标记，只有 Pi 值时记录来源并标注全零不确定。测试关闭了 cache warming；Pi `CacheWarmer` 源码有另发模型请求及 `cache_warm` 使用记录，这条路径与其他 transport 仍须纳入覆盖审计。 |

### 图页与脚本证据边界

- `captureSheet` 已能提供经目标核验的原生 `source`、几何及网表；`finishBatch` 接收前态和已观察后态，`applySchematicSdkScript` 在保存前回读，原生保存状态和观察到的后态应分别存。建议 P1 在这些现有调用点消费同批数据，冲突回读标部分可信；不为诊断再加一轮 CLI。后台 `runBackgroundSchematic` 的 `readBoundSavedSheet` 提供守卫过的前后字节、保存修订、语义新增；核验早晚有独立回执，因此可以保存 file-only 状态并延迟关联验证结果。
- Python `SheetAdapter.invoke` 可发只含子操作名、摘要、进度与耗时的记录；现有 `progress.json` 只在后台写入时保留 `settled` 和已确认新增图元，不是通用动作轨迹。准备脚本分支已按**实际编译的字节**验证 `scriptRevision`；普通路径 `runpy.run_path` 不能用 TypeScript 侧“执行前另读一遍”的摘要冒充实际加载内容。P1 可记录普通脚本路径和覆盖未知，需精确脚本身份时再在 Python 加载边界单独验证导入语义和依赖覆盖。
- `schematicImageScript(target, true)` 在非目标活动页拒绝，mock 证明不会调用 `openDocument`。但选中页有临时彩框时，现有导出脚本可能临时移除再恢复标记；`activeOnly` 只约束切页，并不保证无画布 UI 变化。DEV 自动画面采集首版复用已生成的已有图；新增主动抓图限定在能验证不切页、不改变标记、不触发同步的分支，其余保留截图或几何证据。已测合成图 1600×800、带负原点的 Y 向上坐标、1400×700 缩略图和同源 400×400 裁剪，裁剪仍以源像素计算。实机原生选区、图片→对象映射（含 DPI、符号旋转/镜像）、并发人工修改与草稿仍待验证。

### 性能基线（本机合成采样）

| 工作负载 | 方法 | 观察结果 |
| --- | --- | --- |
| 无诊断记录器的 Pi 会话 | In-memory 会话、真实 Completions adapter 和 mock `fetch`；10 轮各 10 项合成工具，单项 8 KiB 纯文本，11 次模型请求；排除会话初始化与前 2 次热身，8 次采样。 | `session.prompt()` 总时长中位数 **146 ms**（131–200 ms）；仅给 P1 录制开/关对照用。 |
| SQLite 240 条事件写入 | 临时数据库，`WAL` + `synchronous=FULL`、主键和类型索引；每条约 0.6 KiB。分别测试每条事务与 32 条一批，每组 10 次，另热身 1 次。 | 每条事务组中位数 **127 ms**（108–138 ms）；32 条一批 **7.6 ms**（6.1–38.7 ms）。批写值得保留；同步逐事件落盘不适合作为诊断热路径。 |
| SQLite 游标查询 | 100,320 条事件，按 run、类型和 seq 索引选 20 条，热读 1,000 次。 | 查询 p50 **0.30 ms**、p95 **0.64 ms**。只含 SQL 及行读取，未计 API、图像、缓存冷启动或并发写。 |

这些是基线和实现取舍证据，不代表 recorder、worker、blob 压缩或真实 EDA 的时延已验收。P1 的最小闭环可以用已验证的模型、工具和图页回执接缝推进；P2 的原生选区和实时抓图继续保留上述实机门槛。
