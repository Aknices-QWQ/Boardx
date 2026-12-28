# Agent Runtime 上下文与工程记忆

## Runtime 审查

Boardx 桌面通过 `/api/tasks/stream` 创建或恢复 Pi 1.8.0 会话。`SessionManager` 按会话保存 JSONL，Pi 在请求前从会话树投影消息、系统指令和工具，并在工具完成后追加结果；Boardx 将模型可见 JSON 投影为可还原的 TOON。原始工具历史继续由 Pi 保留。桌面 SQLite 聊天历史负责项目导航、可见输出和备份；有 Pi 历史时，它不是模型续聊来源。旧会话没有 Pi 历史时，仅回填有界的可见聊天文本。

Pi 默认在模型窗口减去预留 Token 的阈值触发 compaction，也可在溢出后有限重试。它保留 `firstKeptEntryId` 之后的原始尾段，并可将上一份摘要与新增历史一起重写；没有稳定机制保证早期约束和精确数值留在后续摘要中。分支摘要是切换已有会话树分支时的操作，和 SDK 的候选版本、工程记忆与真实状态不同。原生 `turn_end` 的 `context_edit` 只替换模型投影，保留原条目和 Tool Call/Result ID；原生 compaction 也从该投影读取。Boardx 使用这个公共生命周期边界，未新增 Agent Loop 或更换 Pi 持久化。

原理图 `get_context`、图查询快照、PCB 保存版和仿真产物各有现有读回接口。它们继续担任几何、引脚、连接、签出版本和原生写入状态的事实来源。前台设计检查点和 EDA 写入日记仍负责恢复进行中设计、未知结果和防重放。工程记忆只用于检索用户确认的约束及证据，不补造 SDK 状态。

## 产品使用

普通 Boardx 工程聊天默认接入工程上下文；具备工程 ID 的会话以 Boardx ID 隔离，即使多个工程打开同一路径或绑定同一个 EDA 工程。用户在聊天框输入以下命令，Runtime 在本地处理，不向模型发命令文本：

```text
/memory set {"key":"soc.model","type":"decision","text":"使用 RK3568","evidence":"系统方案 v1"}
/memory set {"key":"soc.vdd","type":"constraint","text":"电源域 A 为 1.80 V","dependsOn":["soc.model"]}
/memory list
/memory set {"key":"soc.model","type":"decision","text":"使用 RK3576","expectedRevision":1}
/memory history soc.model
/memory forget {"key":"soc.model","expectedRevision":2}
/memory export
```

`constraint` 和 `decision` 自动提供给同工程各会话；`knowledge`、`episode` 和 `procedure` 用 `project_context` 工具按键或文本查找。条目保存用户来源的会话和回复、可选依据、版本、依赖和状态。更新要求匹配当前版本；依赖项传递失效，检索确切旧键只给当前状态；撤销保留无正文的失效标记。超过固定约束预算时事务拒绝，不会静默省略有效约束。`/memory purge {"key":"soc.model","expectedRevision":3,"confirm":"soc.model"}` 清除该键在记忆表的旧版本，保留无正文标记防止恢复；它不处理原聊天、SDK 证据、用户导出备份或 SQLite 的底层物理空间。

归档仅适用于明确允许的成功原理图、PCB 只读和 PDF 观察。最近四个助手回合、用户原话、写入回执和错误不在裁剪范围。累积较大的旧观察才会分批卸载；上一请求的缓存读取率高且余量充足时延后裁剪，接近模型预算时提前回收。已成功归档的文本和 PNG 可按短 `archiveId`（如 `obs_23`）、`nextOffset` 和 `imageIndex` 重新读取；若摘要遗漏了该 ID，使用 `project_context` 的 `find_observations` 按工具、文件、页码（如 `page=1`）或工程对象定位。结果只能由原会话访问，且历史内容不用于代替当前 EDA 验证。存储写不进去或超限时，原观察仍在上下文，由 Pi 决定是否需要原生压缩。历史结果和工程记忆与 SDK 工程文件分开保存，不将跨 Agent 的对话直接合并。

默认数据库是 `%LOCALAPPDATA%/Boardx/project-context.sqlite`（其他系统遵循现有 Boardx 配置目录），使用 SQLite WAL 和事务，项目内同内容归档去重。每个归档对象上限 8 MiB、每项目归档总额 256 MiB；未迁移旧 JSONL、旧设计记忆或桌面备份。SQLite 候选优于现阶段额外向量数据库；它足以支持有界条目、精确版本、依赖修改和确定性查询。`node:sqlite` 当前版本的 FTS5 在本机验证可用，资料规模扩大时再引入全文排名；零件号、网络和几何优先使用精确或领域查询。暂不将经验自动推广到全局 Skill，不授予模型确认或更改记忆的权限。

## 诊断和复跑

Runtime 启动时设置 `BOARDX_CONTEXT_PROFILE=1` 可通过 `/memory profile` 查询项目最近 30 条事件。事件记录 SDK/工程记忆/系统/工具/用户与工具结果的文本分项、请求字节、图片次数和大小、前缀分项指纹、首输出增量、可见首文本延迟、HTTP 状态与供应商用量来源。只有工具输出的请求也能在供应商报告相应流式事件时测到首输出；没有可见正文时首文本字段缺省。分项是 `o200k_base` 估算，不是提供商内部 Token 分配；图像 Token 仍须用供应商配对差分估计。默认不启用诊断；数据库最多保留约 10,000 条近期观测。诊断不会保存凭据或模型请求正文。已有 SCH DEV 可另行查询原始执行与反馈，不能将其脱敏、有界的投影当成无损原文。

从 `apps/pi-runtime` 运行 `npm run test:context`。`BOARDX_CONTEXT_POLICY=observe` 保留工程记忆与测量，禁用新增裁剪；`off` 用作独立、未归档测试 profile 的原始对照，不应用于已经归档的会话。`npm run bench:context:live -- --live` 用已配置 GPT-6.2 Sol 按交换顺序对 22 页模拟资料执行两组精确证据回查；追加 `--after-compaction` 可消除上下文中的旧引用、对照仅凭摘要与归档目录恢复。两种方式均使用验证过的 Windows 系统代理、上限 12 请求、不写用户样板。原理图绘制驱动 [`tests/schematic_agent_drawing_live.mjs`](../tests/schematic_agent_drawing_live.mjs) 在启用上下文诊断或策略时为每个复跑分配独立工程记忆范围。真实 EDA 对照每组固定模型、任务、布局初态、工具与上限，隔离 provider 会话和 EDA 副本；记录尚未完成的尝试，计费只采有真实价格来源或供应商回执的数据。

原理图重编号对照使用 [`project-context-eda-live.mjs`](../apps/pi-runtime/src/project-context-eda-live.mjs)。在 `apps/pi-runtime` 运行 `node --import tsx src/project-context-eda-live.mjs --preflight <DrawingLab-A 副本路径>`。输入是已通过双网表核对的 RC 工程，父目录须保留原始绘图验收的 `fixture.json` 和 `draw.ndjson`。驱动为两组复制工程、预置同一 Python 脚本，并核对 SDK 绑定的会话、清单、P1 和独立网表。改用 `--live` 时两组都通过预检才允许发送模型请求。验收要求模型只提交一次预置脚本，在真实回执中确认保存和验证，原生 ID、位置、网络及其他图页保持一致。样本只覆盖一次固定器件的单页重编号；不能替代从空白绘图或长任务留出集。

### 实测结果

| 数据来源 | 样本 | 指标与结论 |
| --- | --- | --- |
| 历史真实隔离绘图 `boardx-drawing-A-UAjz2O` | GPT-6.2 Sol，4 次 | 首请求输入 14,714 Token，没有历史工具返回；19 个工具的定义共 42,627 字节。三次续请求缓存读取 97.1% / 83.8% / 94.5%，合计输入和输出 78,914 Token；`read_image` 未完成，未确认落盘。 |
| 新 Runtime 真实嘉立创绘图，初试加复跑 | 同 GPT-6.2 Sol 和冻结 Runtime，分别使用离线副本 | 初次基线在发送模型请求前遇 `BRIDGE_NOT_READY`。重试基线 `boardx-drawing-A-Fsz0OI`、归档组 `boardx-drawing-A-magEcC` 均收到 2 次模型响应，分别为 **41,095 / 41,077 Token**；均在 145 秒回合上限前未确认写入，也均未进入历史裁剪。两组的 `get_target` 分别为 10.2 与 81.4 秒；重试基线的三次器件搜索仅观测到两条结束回执（25.3 / 92.6 秒）。归档组首请求 90,845 字节、输入 18,701 Token，工具定义占 65,247 字节；第二次缓存读取 21,942/22,140。此对照只定位当次开销，不能评价压缩后的绘图质量、任务速度或计费。 |
| 固定器件的真实原理图重编号 `boardx-context-eda-C8A7bh` | 一条 25,450 字节的真实 SDK 回执回放 11 次 | 归档组在真实模型调用时归档 8 条、203,600 字节；六次请求累计输入 393,809 Token，其中缓存读入 233,741。SDK 因无法确认会话独占而拒绝写入，未取得保存回执。基线在工程身份核验时超时，未发模型请求。P1、P2 与原件哈希一致，不能比较写入成功率、时延或费用。 |
| 同一预置脚本的真实重编号复跑 `boardx-context-eda-g3R4Vr` | `archive`/`observe` 两组均通过 P1、会话独占性及写前双网表预检 | 归档组 4 次请求、283,848 输入 Token（缓存 125,331），归档 8 条、203,600 字节；`get_target` 66.621 秒，SDK 写前独占复检 43.620 秒后拒绝。基线 2 次请求、253,545 输入 Token（缓存 126,718），在外层超时后的收尾期间 `get_target` 返回工程不匹配，未提交脚本。关闭后两组 P1/P2 哈希与原件一致。收尾与基线运行重叠，本轮无有效配对写入、相对时延或计费结论。 |
| 系统代理下的真实合成请求 | 同一配置，9 次 | 9/9 返回指定文本。文本控制 2,713 输入 Token / 9,700 字节；加入同一 640×480 PNG 为 3,074 Token / 28,604 字节，差 361 Token / 18,904 字节。原图 14,120 字节。加图及重复图请求分别缓存读取 2,560 和 3,071 Token；图片重复仍会重复传请求体。 |
| 同一真实探针的前缀/后缀对照 | 两轮冷启动、仅变后缀、变前缀 | 冷启动两次均报告 0；仅变后缀分别报告 2,560、0；变前缀两次均报告 2,710。可见首文本 1.45–3.64 秒（含网络），9 次均未返回可核实实际费用。样本少，未随机化顺序，不足以归因供应商前缀匹配、路由或缓存创建行为。 |
| 早期证据回查：真实 GPT-6.2 Sol | 两组 22 页独立夹具，交换基线／归档的运行顺序 | 两组均精确命中引脚与网络，基线 2/2、归档 2/2。含回读的累计输入 Token **75,446 → 37,625（−50.1%）**；两组各多一次模型请求。首请求约 131 → 33 kB；一组总耗时 4.04 → 3.70 秒，另一组 3.02 → 5.71 秒。仅验证历时证据检索，未验证整板任务或费用。 |
| 摘要遗漏引用：真实 GPT-6.2 Sol | 同两组 22 页夹具；归档组仅初始摘要，模型先查目录再回读 | 基线 2/2、归档 2/2。累计回查输入 **75,552 → 5,725（−92.4%）**。两组归档均多两次模型请求，总耗时 5.25 → 6.02 秒、2.76 → 6.58 秒。摘要为夹具提供的固定检查点，统计不含摘要生成成本。 |
| 实际 Pi loop + 模拟 Responses 适配器 | 14 个工具调用，基线 vs 混合 | 最后一次出站载荷约 210 → 114 kB。逐请求验证调用与结果配对，重开后回读历史文本与 PNG，新会话和另一模型收到更新后的 3.30 V。模拟模型固定完成，不能评价真实任务成功率或成本。 |
| 合成原理图轨迹回放 | 3 个固定数据种子，200 组调用/结果 | 原始投影 869,954 字节；滑窗 88,003，丢失早期约束及早期精确证据；纯 masking 192,313，保留早期约束但不可回读精确证据；混合最多 180,733（含固定记忆，−79.2%），保留 200 组配对及可检索证据。这里统计序列化投影，不是供应商用量。 |

真模型试跑中，使用长内容哈希且未标注页码时，基线 2/2，归档 0/2（均用完三次模型调用上限）。改用短引用、页码和非严格的可选参数声明后，再用上面的对照验证回查质量。一次中间试跑的共享 HTTP 请求上限耗尽，未把该次基线计作模型失败。短引用的内部存储仍用内容哈希验真；旧完整哈希引用能经数据库升级回读。

## 研究结论和后续验收

| 策略 | Boardx 的取舍与待验收项 |
| --- | --- |
| A 原始 Pi / B 滑窗 / C Observation Masking | A 是真实基线；B、C 做离线相同轨迹对照。B 易丢设计源头，C 仍需证据引用。 [The Complexity Trap](https://arxiv.org/html/2508.21433v3) 的 SWE-bench 成本结果不能直接外推到工具输出不同的 EDA；[OpenClaw](https://docs.openclaw.ai/concepts/session-pruning) 同样采用只改观察结果、保护近邻回合和按缓存窗口剪枝的方式。 |
| D LLM 摘要 / E 结构化增量记录 | D 复用 Pi 已有 compaction，和 [OpenHands](https://docs.openhands.dev/sdk/guides/context-condenser) 一样能处理整段历史，但允许信息衰减；E 先保存精确约束和独立版本。[ACE](https://arxiv.org/html/2510.04618v3) 支持增量经验但不证明自动生成的 EDA 事实可靠。 |
| F 外部存储检索 / G Agent 主动管理 | F 已验证同会话恢复；分级核心记忆与按需检索也见 [Letta](https://docs.letta.com/v1-sdk/memory/archival-memory)。G 目前允许 Agent 主动查证，不允许自主裁剪或写入确认事实。[Focus](https://arxiv.org/html/2601.07190v1) 仅测试 5 个软件任务且依赖积极提示；[ACM](https://arxiv.org/html/2607.23809v1) 与 [Context-Folding](https://arxiv.org/abs/2510.11967) 的性能结论包含额外训练，不作为无需训练即可取得的预期。 |
| H 混合策略 | 已接入用户确认约束、保留工具协议的结果外存和 Pi 原生兜底。以 [LongMemEval](https://arxiv.org/html/2410.10813v2) 的提取、时间推理、多会话、更新和拒答维度扩展测试：旧芯片替换、资料版本改动、同位号不同工程，以及缺证据时不自动继续。 |

另须用留出任务验收真实 SCH、PCB、仿真与 SI/PI 长任务，评估 A–H 全部配置的真实成功率、约束回忆和单位成功成本；比较固定前缀与版本变更后的实际缓存计费。首轮静态工具和提示负载仍大；优先测量工具分层后模型发现工具的准确性与缓存差异。后续再补设计工件导出/恢复、资料 FTS、专用 Agent 的并发交接、跨版本图片定位、原始归档可回收与存储增长曲线。官方 [OpenAI](https://developers.openai.com/api/docs/guides/prompt-caching) 和 [Claude](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) 的结算和断点规则分别适用；不能替兼容网关推定相同规则。
