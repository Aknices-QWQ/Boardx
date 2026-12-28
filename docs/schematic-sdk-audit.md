# 原理图 SDK：调用面、缺陷与实验

本报告的对照基线是 Boardx `a65ecef` 加调查开始时正在进行的 SCH DEV 工作区内容；Python `schematic` 包以 `b7040bbff64fa94a9b315e173158204661352ac0` 为上游。官方基线是 [`easyeda-cli-skill` `0bbcd31e`](https://github.com/easyeda/easyeda-cli-skill/tree/0bbcd31e0903db6b4ca2db35129d8a68fea27bb0) 和本机嘉立创专业版 `4.1.140.8cc86230`。文中分开列出代码确认、模拟测量、实机测量和历史模型样本。

## 1. Agent 的实际调用路径

1. [`server.ts`](../apps/pi-runtime/src/server.ts) 构建本轮 Pi 会话，按工程绑定、写入状态和工作项授予工具。前台长任务记 SQLite 检查点；聊天历史、工作项与 SCH DEV 证据用途不同。
2. [`agent-policy.ts`](../apps/pi-runtime/src/agent-policy.ts)、[按需技能](../apps/pi-runtime/src/prompt-skills/schematic-sdk.md)和工具 schema 组成模型可见契约。技能从下一次请求注入，不跨回复继承。TOON 投影只影响模型收到的文本，不改变原始证据或图片。
3. [`schematic-sdk.ts`](../apps/pi-runtime/src/schematic-sdk.ts) 核对项目、会话、图页和脚本路径。`prepare_background` 绑定脚本摘要与保存版基线。实际写入经过共享串行化；`verify_background` 读取原回执及同一目标。
4. Python runner 给脚本 `run(project, sch)` 传入 `Project` 和目标 `Page`。`Project.refresh` 以原生工程树和 `.esch2` 重建状态，Source API 提供实际器件与引脚。SDK 的稳定 ID 帐本与 EDA 图元 ID、原理图/图页 UUID 是不同命名空间。
5. Python [适配器](../src-tauri/resources/python/Lib/site-packages/schematic/native.js) 经官方 CLI 运行 JS。Source 负责按图页地址写和等待落盘；Canvas 负责原生渲染、网表、DRC 与交互。仓库的扩展/WebSocket 入口没有参与普通 SCH SDK 工作流。
6. Runtime 用原生源码、差异、网表校验和历史回执判定写入状态。后台要先核对保存变化，再在目标页活动且安全时补验画布；回执分别报告保存、网表、DRC 和视觉的可用证据。SCH DEV 的 `native.returned` 不能替代图页回执。

## 2. 能力清单和选择路径

| 任务 | 模型可用的入口 | 语义与限制 |
| --- | --- | --- |
| 目标与工程目录 | `schematic_operations.get_target`、`list_objects(directoryOnly=true)` | 前者是元数据，返回可直接用于 SDK 的 `target`；不会切页。多页同名按所属原理图和 UUID 匹配；无法唯一定位时询问。 |
| 观测图元与网络 | `get_context`、`query_graph`、`get_connectivity`、`get_saved_revision`、`compare_saved` | 全量上下文用于编辑与未决写入回读；图区、链式查询、证据引用和缓存由 query graph 提供。保存版只支持一个图页及指定器件、引脚、导线字段，几何命中不能证明电气连通。 |
| 选件、真实器件与库 | `search_devices`、`query_graph.libraryObjects`、`project.resolve_device`、`sch.add`、`sch.add_centered` | `search_devices` 支持单词 `query` 和批量 `queries`。通过库引用匹配引脚，工程库用 `project:<器件 UUID>`；图页已嵌入的符号不一定能从工程库再次放置。原生替换和库管理未形成完整的 Agent 工作流。 |
| 器件姿态与属性 | `Component.move/rename/lock_ref`、`sch.transaction`、`Project.reassign`、`schematic_write.modifyObject` | 支持绝对位置、偏移、方向、放置时镜像、属性及改号。事务面向移动/位号等有限操作；已接线器件移动需要显式处理旧线。多单元器件没有经过覆盖验收。 |
| 布局与几何 | `sch.layout()` 下的本体/视觉边界、原点、锚点、对齐、群组、通道、间距、分布；`layout.solve()` | 布局由模型提出。`solve` 做碰撞检查，但规划视觉边界和文字预留是估算；发生重叠时会抛错。旧 `schematic_layout` 是独立相对约束语言、计划和 SVG 入口，坐标与应用语义不同。 |
| 已放置引脚 | `part.pins`、`part.pin(id, by=...)`、`Pin.position/side/length/set_no_connect` | 用实际 EDA 回读坐标；规划 `LayoutItem.pin` 使用相同显式选择，返回规划锚点。重复名称需要编号，重复编号可枚举实际脚而不能默认取第一项。 |
| 手动布线与网络 | `sch.trace`、`trace_connected`、`wire`、`bus`、`add_net_label`、`add_net_flag`、`label`、`ground` | 明确控制正交点和分支。`wire` 可给不对齐端点补一个固定折点，不避障；`bus` 创建带名称的各段，不是 EDA 多信号总线。纯交叉不视为连接，T 点显式分段。局部更改可用 `schematic_write` 的删除/修改与精确 `via`；需逐脚复验。 |
| 绘图、验证与仿真 | `read_image`、`sch.render`、`project.validate`、`sch.verify_netlist`、`expectedConnectivity.exactNetworks`、`get_simulation_netlist` | 图页可分别验证实际 Pin 集合、原生 DRC、视觉和仿真。按名字或匿名网端点集合核验漏接和多接。几何推导不能替代第二份原生网表。 |
| 状态、持久化与恢复 | `prepare_background` / `run_background` / `verify_background`、`schematic_review`、历史快照与单批撤回 | 后台只支持新增器件、导线和普通文字。待核验或未知写入不能重放；按已核实的原生回执继续。`schematic_layout.undo` 恢复计划版本，不恢复 EDA 图页。 |
| 代码组合 | 普通可信 Python 支持函数、循环、数据组织；`schematic` 导出可选的 `Schematic` 门面、patterns、状态和编号辅助 | Agent 不需要用门面包裹目标 `Page`。自由写代码可保留，重复的机械几何工作宜在可组合辅助层完成。当前产品的写入与恢复都不建立在模型任意调用裸 CLI 上。 |

### 常见调用

```json
{"action":"get_target"}
```

把返回 `target` 原样交给 `schematic_sdk_run`。需要几何、网表或恢复时改用相应读取；`get_target` 不证明保存或电气状态，也不解除未决写入。

```python
def run(project, sch):
    parts = {part.ref: part for part in sch.components}
    a = parts["R1"].pin("2", by="number")
    b = parts["R2"].pin("1", by="number")
    bend_x = a.x + 40  # 由脚本决定；示例尚未检查通道净空
    sch.trace(a, (bend_x, a.y), (bend_x, b.y), b, net="LINK")
    return {"endpoints": [a.position, b.position]}
```

示例用于已知位置、未连接的引脚；不要在未知状态重放。图页坐标为 10 mil，X 向右、Y 向上；真实引脚位置无需再次旋转或吸附。配合工具的 `expectedConnectivity.exactNetworks` 核验 `LINK` 只有 R1.2、R2.1。`by="name"` 不区分大小写；旧唯一选择无需迁移。旧规划脚本若隐式依赖重名引脚的第一项，现在应改按编号或给出无歧义的名称。

## 3. 官方 API 对照与抽象取舍

本机 `doc api --search → --class-name → --method-name` 按需给出签名、结构化类型和版本。`invoke --code-file -` 可以在一个会话内组合任意合法 Source 调用；顶层 `ok:true` 只代表脚本运行成功。`REQUEST_TIMEOUT` 不停止已经执行的编辑器代码。磁盘证据用 `SCH_SourceDocument.waitForPersistReady`，画布/网表证据用 `SCH_Document.waitForAllDocsConsistent`；后者需要适当的活动原理图环境。当前安装版 `mode switch` 是按 CLI 会话，而技能的旧全局语义不适用。

| 场景 | 官方能力 | Boardx 的取舍 |
| --- | --- | --- |
| 读取一页的一个器件 | Source 按工程、原理图、页和图元 ID 或唯一位号读；可同脚本取 world pins | 核验过 OFFLINE 副本 1 次、2 个脚带方向、活动页及文件哈希不变。Python 提供稳定身份，`get_target` 只承担轻量寻址。全页重建仍在。 |
| 元件/导线修改 | 本机文档有 `replace`、`updateAttribute`、`removePinWires`、更新/删除网标及 Canvas 导线修改 | 产品保留旧受核验编辑入口。新增窄接口前先测真实器件和连接边界，不能仅因底层存在就认为可用于活动页。 |
| 原生线形与连接 | 本机 Source `Wire.add` 文档承诺保留显式正交点；Canvas 导线创建、交叉及分支归组规则有差异 | `trace` 和 `trace_connected` 保留模型指定路径。把路径协议收敛成可复用的点与路径检查，保留原生回读网表判据。 |
| 组合批次与状态 | JavaScript 可在单次 CLI 派发内组合读取、写入、等待和回读，并返回原生错误码 | 优先采用可限定目标的读操作做对照。写入能力进入生产前需要同样的草稿保护、写入归属和故障回执。 |
| 通用辅助与证据 | Source/Canvas 暴露底层动作；不会替调用者定义设计合同 | 保留 Boardx 的确定性几何、逐脚预期、前后版本、反馈和恢复。重复高层接口先验证替代覆盖再精简。 |

## 4. 第一轮改动及原始依据

| 改动 | 根因与证据 | 代价与剩余边界 |
| --- | --- | --- |
| `get_target` | 仅取 ID 的真实任务用 `get_context` 读整页；历史执行中该调用 45.9 秒。复用已有元数据解析路径，通过 schema 暴露轻量入口。 | 多一个 action，兼容原先请求。只替代“取目标”，完整恢复和实际读图仍走原有入口。 |
| 同一引脚选择契约 | 原实图同时匹配名称和编号而拒绝冲突，原规划则可静默选择第一项。测试使用“1 号脚为 IN、2 号脚叫 1”及重复 GND。 | 补显式 `by` 和枚举；旧唯一选择保持，模糊选择在规划阶段提前报错。 |
| `Project.refresh` 索引 | 每个引脚扫描所有图页线组并反复查找对应观测与几何。用 `(page, x, y)` 索引保留每个线组一次的原始身份线索；器件与引脚索引保存同样的采集顺序。 | 需要一个本地索引，不减少原生 `project/get_many` 次数；保留同版取证、原生几何和冲突检查。 |
| 后台恢复回归 | 受控历史重开确认，派发前的 `.start` 已设 `pendingVerification:true`。读回失败不会被归为零写入；原审查对默认值的疑虑已排除。 | 新增回归测试，未改变恢复协议。实机超时仍需要追加迟到保存和已关闭会话的恢复覆盖。 |

取证样例：真实模型历史 A 首请求包含 19 个工具、42,627 字节工具定义；技能加载后系统消息从 22,387 到 33,737 字节。4 次模型调用合计 78,914 Token（含缓存读取），在原生图阶段无确认写入。历史 B `query_graph` 12 次中 9 次失败，五次超出保存版查询表示能力，四次未确认已保存几何。样本证明入口和反馈值得改进，不能据此归因模型能力或判断接口可以删除。历史 SDK 轨迹 13 次 `project`、10 次 `get_many`；仍需按原生子调用区分排队、CLI 往返、持久化和渲染。

## 5. 可复跑的基准与验收

```powershell
$python = '.\src-tauri\resources\python\python.exe'
& $python -B -m unittest discover -s tests -p 'test_schematic*.py'
& $python -B tests/schematic_sdk_refresh_bench.py --baseline-sdk '<基线 checkout 的 src-tauri/resources/python/Lib/site-packages/schematic>' --repeats 15
```

性能基准固定输入、Source 返回和初始身份序列，在两个独立 Python 进程中执行，比较每组实际样本、最终状态与身份摘要、原生调用次数。无自动布局、布线、原生 CLI 或模型调度；它测量 `refresh` 从相同保存源码与模拟 Source 投影重建状态的 CPU/本地读取成本。

| 模拟 Source 夹具 | 每组样本 | 基线 p50 | 候选 p50 | 一致性 |
| --- | ---: | ---: | ---: | --- |
| 1 页，4 器件，16 脚，6 组线 | 15 | 3.72 ms | 4.20 ms | 状态及稳定身份摘要一致；小样本差值不足 1 ms |
| 1 页，24 器件，1,536 脚，200 组线 | 15 | 581.49 ms | 156.85 ms | 摘要一致；减少约 73% |
| 6 页，144 器件，2,304 脚，288 组线 | 15 | 697.06 ms | 325.89 ms | 摘要一致；减少约 53% |

所有结果的原生模拟请求计数都是 `project:15、get_many:15`。另一次 7 次/组复跑，三组 p50 分别为 3.93→5.43、641.51→164.19、528.01→274.43 ms，摘要仍一致。小图页未获加速；保留索引是因为密集与多页结果在两次对照中一致改善。

模型端到端性能需要另测。实机基线 [`schematic_sdk_live.mjs`](../tests/schematic_sdk_live.mjs) 的首次批次在 120 秒脚本上限后只观察到 R41 部分写入，`saved:false` 仅表示未确认，没有重放。轨迹：首次工程读 14.28 秒、一次写前工程读 40.87 秒、首次新增 13.72 秒、随后工程读 19.42 秒，终止前已经进入 `get_many`。由此可见本地计算优化本身不足以消除原生等待。

实机绘图脚本使用自己创建或复制的隔离工程。模型 `A/B/C` 和保留题 `D` 的评分见[实验题](../tests/fixtures/schematic-agent-drawing.md)及 [SCH DEV 工程契约](sch-agent-dev-contract.md#83-隔离模型实验)。全量并行 Runtime 基线 202/203，唯一失败与多测试进程共用 Windows 临时 Python ACL 一致；独立副本上串行运行这两份测试 `python-runtime` 与 `schematic-layout`，共 13/13。实机和模型对照使用各自的目录和工程。

候选验证：项目原理图 Python 35/35、固定上游 Python 用例 81/81、SCH DEV 集成 11/11；Runtime 非 ACL 分组 193/193，两个涉及 ACL 的测试文件逐项通过（同次串行运行在第 9 项后达到外部时限，剩余 4 项单独通过），类型检查通过。通过模拟 provider 检查实际模型请求包含 `get_target` 的 schema，且按需注入的技能包含显式 Pin 选择。

第一轮使用 `schematic_target_live.mjs` 比较同一离线会话中的两个原生查询脚本，未包含 Pi Runtime 寻址用时。现驱动已升级为第 6 节的完整 `get_context` 对照，仍复制试验夹具并核对保存文件。

```powershell
node --import tsx ../../tests/schematic_target_live.mjs '<隔离夹具>/BoardxSDKCases-xxxxxxxx.eprj3' 3
```

首次完整产品 SDK 基线在写入 R41 后超时，首个候选尝试在命令空间初始化时报 `BRIDGE_NOT_READY`，两个结果不可用于比较图纸质量。真实模型的一个候选探索样本通过系统代理完成首次请求（14,844 Token），实际选择 `get_target` 并得到结果；同一批 `exec_command` 等待审批直到 120 秒实验结束，保存文件未变。`get_target` 的端到端工具时延在该样本为 72.6 秒，包含 CLI 寻址与排队；不能用它和不同初态的历史 `get_context` 做加速比。隔离模型驱动现会按同一规则拒绝实验自己工作区的待审批命令，并分别记录启动与本轮时限。未确认的模型费用或中断请求 Token 不补估。

同模型复跑中，基线和候选均启动隔离 Pi Runtime、记录了相同模型指纹，随后嘉立创均在创建夹具的命令空间准备阶段返回 `BRIDGE_NOT_READY`（各 1 次、0 次模型绘图请求）。直接目标查询驱动改为复用已验证的独立会话，以排除 Runtime 的会话搜索；在本次复测中仍在打开隔离副本时报同一错误，输出 0 对，模板和副本工程文件哈希不变。真实成功率、成本和视觉差值仍无可比较样本。

改用已建立的空白 A 夹具再复制时，`gpt-6.2-sol` 基线完成 2 次有计量的请求（33,286 Token），`get_context` 耗时 103.3 秒；随后在 125 秒的绘图轮次预算内未完成查库/读图，也未写入。相同模型指纹的候选启动了 Pi Runtime，但在 CLI 读取副本工程身份时超时，未请求模型、未写入。档案 `boardx-drawing-A-dUdoWf`、`boardx-drawing-A-aPY0no` 分别保留两次结果，不构成可比较的成功/失败样本对。

跨模型运行时设置 `BOARDX_SCH_EXPERIMENT_MODEL_ROLE=fast` 或 `quality`，分别用同一角色跑基线和候选。角色采用本机已明确配置的 provider/model，只改实验副本；默认 `active`。运行报告保留实际角色和模型指纹，不能仅凭“快”或“质量”角色名认定能力差距。当前 `quality` 和 `active` 都配置为 `gpt-6.2-sol`，不能当作两个模型。`fast` 的一次实测成功打开空白离线夹具，并通过代理向配置模型 `deepseek-v4.1-flash-1214` 发起请求；供应商返回 `insufficient_user_quota`，没有用量或图面，不能计为一次模型设计失败。评分器区分图纸未通过和未发出任何设计操作的供应商配额失败。

### 后续评价与缺项

| 任务族 | 当前可执行入口或证据 | 尚缺验收 |
| --- | --- | --- |
| 基础放置、器件查询与编辑、精确路径 | `SDK-LIVE-01/03`、目标读对照、SDK Python 及 Runtime 查询测试 | 同一活动页上对照变更后的工具时延和写入能力；直接 Source 编辑对照 |
| 常见电路、重复模块、优化图面 | 模型 A：双通道 RC；已有原生图、独立双网表规则 | 成对重复、无提示的保留布局、同尺度盲评 |
| 密集引脚、复杂多模块、长程 | 模拟 Source 密集与多页夹具；历史 RP2350A 实绘 | 参数化真实夹具，从空白到交付的模型对照及中断后续画 |
| 多原理图与跨页交接 | 模型 B/C、隔离活动页草稿及独立电气核验 | 现版本成对通过，原生跨页端口与同名网的正负例 |
| 局部移位、手动重布线、网络修改 | 旧工具组移动/导线修改的回归；`SDK-LIVE-03/04`、分支多接负例；`SDK-LIVE-07` 提供局部重接复跑 | 存在人工改动时保留不相干导线的实测；显式路径与最终逐脚网表均匹配 |
| 失败恢复、反馈后修改 | `SDK-LIVE-05/06`、中断回执重开、迟到落盘故障注入、反馈/证据绑定模拟 | 独立的模型反馈修订任务和未参与调优的保留集 |

- **硬门**：目标、草稿保护、最终落盘，以及预先定义的原生逐脚匹配。引脚漏接、跨网短接等关键错误独立判失败。几何可独立量测线长、折点、实体间距及不连接的几何交叉；文字轮廓与视觉层级、功能组可读性按同尺度原生图审查，视觉缺失记为待评。
- **下一轮实验**：在环境稳定后补官方 Source 整图、局部删线重接、密集引脚、长程及保留题 D 的模型实测。固定模型、题面、设备和预算，分别报告硬门成功率、原生调用、用时、Token/成本和视觉质量。现有证据还不足以验收中低能力模型、评估官方 API 作为 Agent 对照组或给出跨模型结论。

## 6. 全量上下文的单次读取与 EDA 阶段计时

原 `get_context` 未提供 `target` 时，先通过 CLI 定位目标，再开启一次独立 CLI 查询读取图页。单一已开启会话也会做两次 `session list` 和两次 `invoke`，活动页在两次调用之间还可能变化。现在在同一原生脚本内完成页定位与完整快照，继续复用 `get_target` 的无歧义判定。未指定图页且多个页可选时仍要求选择；仅有一页且当前是 PCB 时，仍遵守草稿禁止切页、`preserveActiveSheet` 和原活动文档恢复。结束时核对工程 UUID，避免不同副本具有相同图页 UUID 时将结果记到错误工程。`get_target` 仍是只取标识的轻量入口。

在固定模拟 EDA 响应上通过真实 `schematic_operations.execute` 验证：一次默认的全量入口和先 `get_target`、再显式 `get_context` 返回相同工具结果；单会话的 `session list + invoke` 总调用数为 **4 → 2**。另验收了同名页歧义不读画布、草稿不切页、单页回退时恢复活动页，以及读途中切到同页 UUID 的另一工程会被拒绝。

开启项目的 SCH DEV 诊断后，`run stats --project <UUID>` 会按工具/action/阶段列出 `edaTiming`。`eda.queue` 测排队到进入队列，`eda.cli` 记录会话列表、会话探测、SDK 绑定、普通原生调用和原生图渲染请求的主进程耗时、输出大小与结果；CLI envelope 可用时独立保留 `durationMs`。统计分列超时与 `BRIDGE_NOT_READY`，渲染阶段测的是整个原生请求，并不等同于纯绘制耗时。未结束调用只在事件列表中呈现开始，不补造用时。同批探测可以并行，几个阶段的总和不代表工具墙钟时间。时延记录不保存脚本、工程路径、会话标识或原生正文。

[`schematic_target_live.mjs`](../tests/schematic_target_live.mjs) 交错运行“分两次读取”和“合并读取”，逐对检查完整 Runtime 快照相同，并打印启动、工程/画布就绪、排队和 CLI 轨迹。输入必须是 Boardx 既有实验夹具，运行前会复制，结束时比对源和副本文件。默认使用离屏渲染，设置 `BOARDX_SCH_BENCH_VISIBLE=1` 可在自己的离线副本上用可见窗口复跑（模型驱动复制夹具时也支持此选项）。离屏一次实测在 `open` 阶段耗时 31.697 秒后报 `BRIDGE_NOT_READY`，没有查询样本，源与副本哈希不变；同一安装的 `doctor` 确认桥接进程已连接，对夹具的离线 `format validate` 正常结束。由此可将渲染器打开失败与 CLI 完全不可用区分开。

可见离线副本 `boardx-target-live-KMFyzQ` 取得 1 个完整配对：**分步 17.02 秒、合并 7.37 秒**，CLI 命令 **4 → 2**，模型可见快照逐字段相同（JSON 均为 1,032 字节），活动页及源和副本文件哈希不变。打开、工程就绪和画布就绪分别为 12.87、33.27、10.49 秒，单独计量。另一有多会话的副本 `boardx-target-live-W4QiJb`，分步读取 60.74 秒，其中完整快照的 CLI 进程 29.04 秒、CLI 自报 11.29 秒；该轮合并侧超时，未计作配对。真实墙钟收益只代表单个完整配对，不能据此推断长程绘图的成功率。

带有器件和导线的另一离线副本 `boardx-target-live-5CHlBM` 按相反顺序各测一次：

| 顺序 | 分步 | 合并 | CLI 进程调用（分步 → 合并） | 完整快照 |
| --- | ---: | ---: | ---: | --- |
| 先合并 | 58.27 s | 60.60 s | 7 → 5 | 6,752 字节，逐字段相同 |
| 先分步 | 161.41 s | 56.90 s | 10 → 5 | 6,752 字节，逐字段相同 |

两次合并侧均有其他会话探测超时（48.28 / 50.12 秒）；两侧会话列表中的活跃会话数在重复间变化，不能把差值单独归因于合并。三组完整配对及未配对超时均保留。没有使用跨调用会话缓存，也没有跳过写入的全会话确认。

## 7. 批量器件搜索与局部编辑验收

另一次真实模型 A 轨迹 `boardx-drawing-A-magEcC`（关联 `REQ-083`、`CHANGE-313`）记录 2 次请求、41,077 Token，无保存变化。`get_target` 约 81.67 秒，其中 `session list` 18.28 秒，最慢一次会话探测超时 50.19 秒；`get_context` 约 29.32 秒，最后的原生 `invoke` 为 2.70 秒。在下一批中，模型分别发送三个 `search_devices`，第一项入队已等 29.33 秒，轮次截止前未完成检索。此轨迹不能比较模型质量、费用或 SDK 写入性能。

`search_devices` 保留 `query` 的原数组结果。`queries` 支持一次搜索最多六个词，同一 `limit` 分别应用于各词（默认 10，最多 20）。返回有序的 `{query, devices}` 或 `{query, error}`；一个词的库服务错误不丢弃其他已完成词。整个 CLI 请求超时或目标工程改变时，整次工具读取失败。整组仍经同一次队列和会话选择，每个词仍实际调用原生库查询。单会话模拟中三个词预期的 `session list + invoke` 为 6 → 2；测试覆盖保序、部分失败和工程切换拒绝。

```powershell
# 从 apps/pi-runtime 运行；参数必须是已有的隔离试验夹具。
$env:BOARDX_SCH_BENCH_VISIBLE = '1'
node --import tsx ../../tests/schematic_target_live.mjs '<隔离夹具>.eprj3' 2 search
node --import tsx ../../tests/schematic_sdk_live.mjs '<BoardxSDKCases 隔离夹具>.eprj3'
```

真实三词搜索配对 `boardx-target-live-Q9SffK` 搜索 `C21190`、`C14663`、`C124386`，每词最多三件。逐字段结果相同，均为 4,641 字节且各词非空。`session list` 3 → 1、`invoke` 3 → 1、CLI 进程总数 10 → 5（活跃会话数不同）；分步 **28.04 秒**、批量 **30.74 秒**。批量侧的会话探测 14.16 秒、原生调用 14.55 秒，不支持宣称墙钟加速。源、副本文件和活动页不变。

`SDK-LIVE-07` 在既有真实夹具的写入副本中准备一条独立网络，再用 `schematic_write` 在一批内仅拆换指定线组，并核对指定折点、两份网表、未更改线组 ID、器件、其他保存图页以及目标保存版与画布的一致性。无参数仍运行原来的六项 SDK 试验。重新创建夹具的尝试停在 `Test project not ready`；改用副本后，驱动 480 秒超时，事后只读核对到 `SDK_PAIR` 仍为 R41.2/R42.1 之间的原直线、`SDK_KEEP` 已保存且只含 R41.1/R42.2；标签无草稿、无待保存项目。已关闭该独立试验会话。证据在 `boardx-sdk-cases-tiAf2B/aborted-copy-readback.json`；只计为预备状态。用该状态两次另建副本，`boardx-sdk-cases-FUuboq` 在读取工程身份时 `ETIMEDOUT`，`boardx-sdk-cases-laYMsB` 在 `open` 时 `BRIDGE_NOT_READY`，均未派发重接。复跑总是创建新副本并检查原直线路径和双网表；诊断事件改为逐条留存。

迟到落盘故障注入使用真实 Runtime 后台写入、文件回读和重开的持久化历史；原生会话与编辑器返回由固定响应模拟。先令原生派发超时且文件暂时不变，随后写入迟到的磁盘版本，再在替换会话读取。结果仍为 `written:unknown`、`pendingVerification:true`；验证没有进入画布接受路径，撤回和重放均被拦截，派发仍只有第一次，其他页不变。此证据不等同于实机延迟保存复现。

保留题 D 用同一隔离模型驱动复跑：`node --import tsx ../../tests/schematic_agent_drawing_live.mjs D`；已有空白 `DrawingLab-*` 副本也可作模板。初版用双网表、原生 DRC 和三个分别到达 `TAP` 显式接点的物理分支判定；随后才发图面反馈，保存版必须恰好多一处普通 `TEST OUT` 文字，既有图元不可改动，画布与保存 ID 对应，电气成员复验通过。单元回归区分真实三支路、未显式分段的交叉、同名网跳接和两条候选分支实际汇合。D 的首次试验 `boardx-drawing-D-vh7kFB` 启动了隔离 Runtime，但在副本工程身份读取时 `REQUEST_TIMEOUT`。第二次 `boardx-drawing-D-qLXf4y` 为只读探测留出 35 秒/次，三次仍超时或未就绪。两次均在构建模型题目之前停止，未调用模型或写图，列为基础设施失败；D 暂无实际模型及盲评得分。

验证：Runtime/原理图定向 87/87、SCH DEV 合同和集成 12/12、共享 CLI 和工程上下文相关 31/31、原理图 Python 35/35、Runtime 完整 TypeScript 检查通过。实验写入限定在独立副本；原 SDK 模板与此前已通过哈希门的只读副本重新比对，8 个工程文件一致。

## 8. 局部重接：保存夹具的模拟 EDA 回归

用 `boardx-sdk-cases-tiAf2B` 的已保存双网图页建立两份隔离副本。测试执行真正的 `schematic_write`、`get_context`、`compare_saved` 和图页历史，CLI 子进程与底层 EDA API 使用固定模拟。模拟器从已保存的线组、器件和内嵌符号读取坐标，保持画布和 `.esch2` 各自独立；只有产品调用 `save()` 才更新副本文件。Protel2 和 JLCEDA 格式的响应来自同一模拟几何，另对 Protel2 注入错误以检验拒绝保存的路径。模拟与 `SDK-LIVE-07` 共用两个预期网络和显式重接路径生成合同。

| 模拟场景 | 产品回执 | 独立回读和磁盘证据 |
| --- | --- | --- |
| 正例 | `applied`，`verified:true`、`saved:true` | 删除 `98316fd71624beea`，原旁线 `7b080bf28fed89fc` 的 ID、网名和路径不变。新线五段：`(420,400) → (440,400) → (440,450) → (520,450) → (520,400) → (540,400)`。`SDK_PAIR` 仍为 R41.2/R42.1、`SDK_KEEP` 仍为 R41.1/R42.2；双格式比对通过，保存版与画布差异 **0**，仅副本 `Schematic1/P1.esch2` 改变。 |
| 负例：Protel2 回读少一个脚 | `needsReconcile`，`verified:false`、`saved:false` | 两次图元操作仍有回执；逐脚合同失败，双格式结果不一致，未调用保存。磁盘修订不变，`compare_saved` 实测检出 **10** 条画布差异。 |

原双网夹具所有文件前后 SHA-256 一致。工作区和隔离的已提交 Runtime 代码均通过两种场景；工作区证据在 `boardx-reconnect-sim-GQHpur/{verified,wrong-netlist}/evidence.json`，已提交 Runtime 的独立复跑在 `boardx-reconnect-sim-MHrq3h/`。本回归不计入嘉立创实机或模型成绩。

```powershell
# 从 apps/pi-runtime 运行，选用已保存 SDK_PAIR 和 SDK_KEEP 的隔离 SDK 夹具。
node --import tsx ../../tests/schematic_reconnect_simulated.mjs '<隔离双网夹具>.eprj3'
# 原生渲染器就绪时，在另一个副本上以同一合同验证真实结果。
node --import tsx ../../tests/schematic_sdk_live.mjs '<隔离双网夹具>.eprj3'
```

### 实机重接入口的写前检查

`SDK-LIVE-07` 先核对新副本的工程 UUID、确实活动的 `Schematic1 / P1`、标签草稿和原生落盘状态，再对比保存版与画布；任何一步失败均不触发重接。通过后分别留存 `reconnect-before.json`、`reconnect-receipt.json`、`reconnect-after.json`，`results.json` 标明最后阶段。仅工程身份的只读查询在暂时超时后可重查；产品写入不自动重发。若派发后无法核验，保留该副本的原会话供只读核对。

复测可见离线副本 `boardx-sdk-cases-YZrivT`：桥接 `doctor` 返回 `connected:true`、版本匹配，`session list` 在首次 20 秒超时后于 5.827 秒返回。副本 `open` 和离线模式确认成功，但第一次只读工程 UUID 查询在 34.750 秒报 `REQUEST_TIMEOUT`。结果为 `project_identity`、0/1；派发前停止，未打开活动页也没有发出重接。输入与该副本全部 8 个工程文件的 SHA-256 保持一致。

### 嘉立创实机结果：SDK-LIVE-07 通过

设置 `$env:BOARDX_SCH_BENCH_VISIBLE = '0'`，在另一个无头离线副本 `boardx-sdk-cases-1J32GS` 运行同一 `schematic_sdk_live.mjs` 合同。渲染器确认副本工程及活动页身份，标签为 `unmarked`，原生报告无待落盘项，写前保存版和画布差异为 **0**。产品回执 `1798401933623-ccda2628-7b66-4094-94ad-e1573968683b` 为 `applied`、`written:all`、`verified:true`、`saved:true`。

- 旧线 `98316fd71624beea` 不再存在；新线 `4095b0db6af7f0a1` 的五段坐标与模拟合同完全相同。旁线 `7b080bf28fed89fc` 的 ID、网名和路径不变，器件与其他图页不变。
- Protel2 与 JLCEDA 独立导出均为两个网络，逐脚匹配：`SDK_PAIR` 为 R41.2/R42.1，`SDK_KEEP` 为 R41.1/R42.2。
- 写后目标保存版和画布差异为 **0**；试验会话关闭后再次对磁盘取 SHA-256，仍为 `eadfe3dfc83d220d548413ed7436120fc9b66b12e9073f2578bd050b0882a751`。副本仅 `Schematic1/P1.esch2` 与清单的 `profile` 改变，输入夹具 8 个工程文件不变。

运行退出码 0，`Passed 1/1`。完整证据在 `boardx-sdk-cases-1J32GS/{reconnect-before.json,reconnect-receipt.json,reconnect-after.json,results.json,sdk-observations.ndjson}`，含前后原生网表和产品回执。本条计入局部重接实机验收；保留题 D、官方 Source 整图和跨模型对照尚待验收。

## 9. 保留题 D：无头离线模型实测

将已经可用的 `--headless --mode offline` 启动方式用于空白 `DrawingLab-*` 副本。模型请求前以只读方式检查副本 UUID、安全活动页、无待落盘项、无普通器件或导线，且保存版和画布无结构差异。预检单独写入 `read-only-gate.json`。初图是否保存、双网表及 T 接点、原生 DRC、原生图分别记证据；只有初图硬门通过才发送同一会话的图面反馈。反馈评审检查保存源码增量、实际文字、双网表、DRC 及保存版和画布，并分别留存反馈前后的源码与 PNG。

```powershell
# 从 apps/pi-runtime 运行；指向现有的空白隔离夹具目录。
$env:BOARDX_SCH_BENCH_VISIBLE = '0'
$env:BOARDX_SCH_EXPERIMENT_MAX_TURN_MS = '360000'
$env:BOARDX_SCH_EXPERIMENT_MAX_CALLS = '15'
$env:BOARDX_SCH_EXPERIMENT_MAX_TOKENS = '310000'
$env:BOARDX_SCH_EXPERIMENT_END_MS = [string]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 900000)
node --import tsx ../../tests/schematic_agent_drawing_live.mjs D '<空白 DrawingLab 目录>'
```

首轮 `boardx-drawing-D-IB6QjQ` 在无头离线副本 `DrawingLab-D-199a022` 通过只读门禁：P1 活动、0 器件、0 导线、无待落盘项、保存版与画布差异 0。`gpt-6.2-sol` 的 5 次有痕模型请求均收到 HTTP 200，5 次用量合计 **125,783 Token**，实际计费未知。`get_target` 97.84 秒（一个会话探测约 50.25 秒超时）、`get_context` 61.58 秒、批量 `search_devices` 116.60 秒、库详情 `query_graph` 64.32 秒；部分调用重叠，不可相加。模型随后发起 SDK 里的布局预检 `t_pad_preflight.py`，360 秒轮次在该工具的会话探测期间耗尽。持久化轨迹无 `sdk.python`、`sdk.native` 或 `sheet.state` 事件，未取得保存回执，磁盘图页 SHA-256 仍为 `529dfa4ded48c0986a41ee633f9ccac6020c3e9844ebf619e96a7891d93af0c0`。

该轮新增了真实模型和工具证据，未产生双网表、DRC、原生图或反馈差异。`read-only-gate.json`、`draw.ndjson`、`collaboration.json`、`experiment-trace.json` 和 `sch-dev/trace.sqlite` 均已留存。Token 以请求 ID 复核，不把模型请求成功计为绘图成功。

加长轮次的两个新副本 `boardx-drawing-D-ERda3M` 和 `boardx-drawing-D-2tWqZH` 都在 `open` 遇到 `BRIDGE_NOT_READY`（20 秒命令空间等待）；未到只读门禁或模型阶段。三个副本各 4 个设计文件与模板逐个哈希一致，模板清单未变。首轮是已进入模型的预算耗尽样本；后两轮仅为渲染基础设施失败。首轮五次响应均实际报告用量：未缓存输入 25,067、缓存读取 99,661、输出 1,055 Token，未知实际费用。

### 分开计量渲染启动、会话发现和模型轮次

实验可用 `BOARDX_SCH_BENCH_OWNED_SESSION=1` 将隔离 Runtime 限定到本轮创建的无头离线副本。启动时先走真实 `session list`，确认该路径恰有一个 CLI 创建的离线、无头会话；实验内的 Runtime 会话列表只包含该会话，编辑和审查仍走真实嘉立创。此模式只用于实验；实验内快速会话列表不计作产品默认发现的实机时延。`fixture-cli-timing.json` 记录驱动真实 CLI 阶段，`*-turn-timing.json` 记录模型所在轮次的墙钟，SCH DEV 独立保留模型请求、排队和原生命令。可从仓库根目录运行 `node tests/schematic_drawing_timing.mjs '<证据目录>'` 展开这三类时间；并发阶段的耗时求和不代表墙钟。

范围检查用假的会话清单执行一次真实 Runtime 选择器：能确认副本会话存在，指定其他会话的请求在派发前被拒绝。该检查没有向嘉立创发送操作。

用归档 `boardx-drawing-D-IB6QjQ` 验证只读报告重现 5 次模型请求、125,783 Token、5 条 HTTP 200。五次模型结果耗时分别为 4.30、6.19、6.28、4.40、12.22 秒；真实会话列表 6 次合计 92.03 秒，最慢一次 33.04 秒；会话探测 22 次开始、19 次有终点、最长 50.25 秒并超时。新副本 `boardx-drawing-D-5W0b1Z` 在 `open` 耗时 25.059 秒后返回 `BRIDGE_NOT_READY`，未到会话唯一性、活动页门禁或模型请求；其 4 个设计文件和模板相同。

独立的**无工程**无头离线探针能够启动（38.829 秒），只读 `invoke` 在 13.823 秒返回 `alive:true, project:null`，并正常关闭。它证明命令空间可以在这台机器上启动；空渲染器回执不能代替打开指定副本及活动图页的门禁。

随后新的 `DrawingLab-D-e1c8ece` 无头离线副本通过只读门禁：启动 16.278 秒、真实 `session list` 5.580 秒、模式核验 16.244 秒；活动 P1 有 0 器件和 0 导线，保存版与画布差异为 0。启动阶段的三个时延独立于模型轮次。

该副本的最终证据 `boardx-drawing-D-LUur94`：绘图轮次 **563.127 秒**，12 次供应商请求均 HTTP 200，12 次结果用时合计 **88.738 秒**，用量 **404,707 Token**。390,000 Token 是在后续派发前检查的上限；第 12 次结果跨过上限后，第 13 次派发被阻止。限定清单的 Runtime `session_list` 12 次合计 **8.297 秒**，本轮没有 `session_probe`；真正进入官方 CLI 的 18 次 `invoke` 主进程用时合计 296.080 秒，CLI 自报合计 36.099 秒；另有 3 次工程绑定合计 70.549 秒。阶段有重叠，不能加和或把不同运行的网络、模型及总墙钟直接比较为加速比。

Python SDK 已派发一次 `add`，原生返回约耗时 36.83 秒；写后 `get_many` 序列中触发 SDK 执行时限。产品回执 `1798403690508-1e6e941d-8346-43ec-ac28-5c7e3b11d78f` 为 `written:partial, verified:false, saved:false`。独立磁盘复核确认仅 `J41`（`9413ac897f1ba17a`）实际落盘，目标页无导线，其他 3 个副本设计文件与模板一致。`get_saved_revision` 和 `compare_saved` 回读的 SHA-256 与磁盘 `7d250e3138e495b1c5d109e6400b9ccc70596feb844a72b77d1b9fe2bdd83a41` 一致，部分图页画布与保存版差异 0；`get_context` 的 Protel2 没有网络。评审器另外在查询活动页时被官方 CLI 超时拦截，没有 JLCEDA、DRC 或 PNG 回执。未派发文字反馈，也未重发未完成的写入。完整取证见 `draw.ndjson`、`draw-turn-timing.json`、`timing-report.json`、`partial-disk-audit.json` 和 `sch-dev/trace.sqlite`。

### 相邻写入的回读开销

复算 `LUur94` 的 Python `sdk.native` 事件：J41 `add` 返回后，写后 `project`（9.843 秒）和 `get_many`（12.067 秒）均已结束；第二次新增的写前 `project`（14.623 秒）也结束，随后重复读取已有器件的 `get_many` 只记录了开始，第二次 `add` 并未派发。计时报告新增 `sdkNative` 序列，保留仅有开始的事件，便于与 Runtime 的 CLI 计时分开核对。

候选优化限于活动单页的 `add`、`trace` 和 `trace_connected`：复用最近回读前核对清单与保存图页摘要；实际派发再次核对磁盘摘要，并在原生命令内核对工程、活动页、草稿、待落盘状态和画布内容。写后工程读取可携带已知器件 ID，一次取回页信息及引脚；如果返回 ID 与保存文件不完全吻合，仍执行原有 `get_many`。后台及多页保持完整回读。模拟空白页连续新增两器件并接一条线，初始化加各写入合计 **7 次**适配器调用（3 次写），按旧路径的写前与写后完整回读需 **15 次**；这不是实机加速比。实际生成的连线 JS 用模拟 EDA 执行，稳定页写 1 次，画布变化、草稿、落盘未完成及切页各写 0 次。Python 原理图 37/37、固定上游 81/81、Runtime 定向 77/77 和 TypeScript 检查通过。

维护前的新副本 `boardx-drawing-D-tn1Iqd` 已通过空白页门禁、进入模型只读阶段；按维护指令停止时没有派发写入，P1 仍匹配空白基线。这轮未覆盖优化后的写入。反馈驱动已修正为对照真正独立审核过的保存页字节，再发 `TEST OUT`；未通过初图硬门时不会触发反馈。

### 维护后的初图通过原生验收

新无头离线副本 `boardx-drawing-D-bEExYo/DrawingLab-D-0879166` 经空白门禁后，由 `gpt-6.2-sol` 选件、布局和连线。原生启动、会话清单和模式核验分别为 3.727、2.462、2.838 秒，单列于模型轮次。两条写入回执（放置 `1798420272374-0a82e1cc-8dab-408d-b9d6-79aeb4249633`、连线 `1798420349992-47b4fd69-d870-4a46-a889-65b757ef47c2`）均为 `written:all, verified:true, saved:true`。放置的 Python 原生事件跨度 42.690 秒：5 次 `add`、2 次器件查询、6 次 `project`，没有独立 `get_many`；连线及标注跨度 30.064 秒。不同运行的 CLI 基础开销也有变化，不能把模型轮次从 563.127 到 285.773 秒的变化归因于单项优化。

独立审核从嘉立创导出两份网表并验证全部 **5 器件、4 组导线和 4 个网络**。`FEED` 为 `J41.1/R41.1`，`TAP` 为 `R41.2/R42.1/R43.1`，`LOAD` 为 `R42.2/J42.1`，`RET` 为 `J41.2/J42.2/R43.2`；`TAP` 显式三支路通过，DRC 零项，画布与保存版零结构差异。保存 SHA-256 `34e8ba1ec2e9bd145910bbe60cc9d0869ec92263e33e5df3779f30a26bd9563e`。原生全图与裁图已导出；裁图上输入、输出、阻值和回路线均可辨，尚未做盲评。

初图模型轮次 285.773 秒，13 次 HTTP 200、413,425 Token（未缓存输入 108,433、缓存读取 302,041、输出 2,951），供应商实际金额未报告。下一次派发被实验预算拒绝；最终聊天回复未完成，实验原进程退出 1，跳过图面反馈，初图保存及硬门仍成立。证据：`draw.ndjson`、`timing-report.json`、`Schematic1-P1.json` 和原生 PNG。首次恢复 `boardx-drawing-D-NZwAzN` 保留原 Pi 对话，官方 CLI 已启动正确路径的离线会话，但三次只读结果均未得到已加载工程。未发反馈请求，复核初图磁盘 SHA-256 不变。

### 保留原 Pi 对话后通过图面反馈

定向运行 `boardx-drawing-D-ULDOnv` 在新的无头离线嘉立创会话中，按已验证路径和 UUID 显式打开原隔离工程。`feedback-project-open.json` 记录 `notLoaded → opened:true / ready:true`。恢复原 Pi 对话、核对首次保存 SHA，并再做一次双网表、DRC、三支路、原生图检查后，仅发送一次 `TEST OUT` 指令。没有重发绘图操作。复跑时，`BOARDX_SCH_BENCH_PRIOR_FEEDBACK` 指向已有初图审核并尚未发送反馈的 D 证据目录，设置 `BOARDX_SCH_BENCH_OWNED_SESSION=1`、`BOARDX_SCH_BENCH_VISIBLE=0` 和新的实验预算；仍从 `apps/pi-runtime` 运行 `node --import tsx ../../tests/schematic_agent_drawing_live.mjs D`，不传空白模板。派发前独占记录反馈尝试，未知结果不重发。

模型反馈轮次 76.095 秒，5 次 HTTP 200，共 220,092 Token，供应商实际金额未报告。回执 `1798420712588-a8cd3fc4-92e0-4b3e-a4c2-fb5f4c7358c4` 为 `saved:true, verified:true`。独立评审确认只新增普通 `TEXT` `c576627313fd829e`，内容为 `TEST OUT`；原有图元不变、四网逐脚一致、DRC 零项、保存与画布零差异。原生图显示文字在 J42 右侧，无可见重叠。会话关闭后磁盘摘要仍为 `b388c9eeb747d7766fb478c00ec4a0ecde2c3800e173c5b4b5d90a0b533048e7`。恢复运行退出码 0；证据见 `feedback.ndjson`、`feedback-before.esch2`、`feedback-after.esch2`、`feedback-audit.json`、`Schematic1-P1-feedback.png` 与 `timing-report.json`。结论为同一 Pi 对话跨嘉立创新会话完成初图与反馈，初图单轮的最终聊天仍曾因预算中断。

### 官方 Source API 整图受控复跑

从 `apps/pi-runtime` 运行 `node --import tsx ../../tests/schematic_d_source_live.mjs '<已核验的空白 DrawingLab 目录>'`。驱动使用新无头离线副本，按清单中的 P1 UUID 绑定目标，在目标页只读确认空白及画布与磁盘一致后，才用官方 Source API 分别执行放置和布线/标注批次。器件型号、5 组坐标/旋转/镜像、10 个引脚坐标、4 组显式路径（15 段）、4 个网名和两处文字来自已审核的模型初图，离线逐项核对一致。运行不包含模型选件或规划，也不生成 Boardx 的脚本回执和恢复历史，因而只用于比较固定设计的执行阶段。结果仍用原生画布、Protel2、JLCEDA、DRC、三支路结构、保存字节及 PNG 独立审查。

两次前置试验 `boardx-source-D-66jIk1`、`boardx-source-D-HZHos3` 均成功建立无头离线会话，分别在原生工程激活和确认 P1 时失败，无 Source 写入；两份副本的 P1 SHA-256 均保持空白基线。这两次记录只计入基础设施。旧模板默认页 UUID 指向非 P1 的记录，驱动仅在新副本清单中设置确切 P1 为默认页，并要求原生返回相同 UUID 后才允许写入。

`boardx-source-D-iwsaHl` 从空白 P1 到保存成功：5 个器件、4 组线、15 段路径与已验收 SDK 初图相同，Protel2/JLCEDA 精确匹配四网，`TAP` 三支路通过，DRC 零项，画布与磁盘零差异。关闭试验会话后 P1 SHA-256 仍为 `5f678b04af489e5740a7b4097c37283d4a1ad6118ca9fd0c774df1774567f431`；空白模板和副本内其余设计文件的摘要检查通过。官方 Source 和模型 SDK 初图的原生全图 PNG、区域裁图 PNG 分别逐字节相同，SHA-256 为 `595ef901a871d9e6df77331457aa095e9399e438d02a11bbb1098d8112145986`、`1ebb6be217bf6bd8577fde59cf88b094e5f692fb2b504a50c4596a152d22cb90`。见 `timing.json`、`audit.json`、`placement.json`、`drawing.json` 和两份 PNG。

第二份空白副本 `boardx-source-D-3i9nZ4` 再次通过相同的硬门并正常关闭，P1 保存 SHA-256 `0a9b863b2357d673720972349d4a5cf6d2b14bc96316f8d4a94d815a9a33d9f8`。两个 Source 样本的全图与裁图 PNG 分别和 SDK 初图逐字节相同。

| 固定设计的执行阶段 | Source 第一次通过 | Source 第二次通过 | SDK 初图历史样本 |
| --- | ---: | ---: | ---: |
| 放置 | 12.952 秒（CLI 自报 4.059 秒） | 6.958 秒（自报 3.206 秒） | 42.690 秒（13 次 Python 原生调用跨度） |
| 布线及标注 | 25.130 秒（CLI 自报 20.143 秒） | 4.613 秒（自报 1.122 秒） | 30.064 秒（16 次 Python 原生调用跨度） |
| 两阶段调用数 | 2 次官方 CLI `invoke` | 2 次官方 CLI `invoke` | 29 次 Python 原生调用 |

双方各完成相同 15 项变更。Source 驱动把读写与批次落盘放在一条原生命令内；SDK 包括逐步回读、持久 ID 和可组合对象合同。独立审核与原生出图另计（分别为 10.243/5.555 秒与 5.449/5.413 秒）。即使执行相同驱动，Source 两次实机用时也相差明显；阶段口径略有不同，可确认批处理可行及调用减少，尚不能量化生产墙钟收益或得出跨模型结论。

### 交替配对：同驱动、同模板、同审核

从 `apps/pi-runtime`，对**同一个**空白模板依次运行 `node --import tsx ../../tests/schematic_d_source_live.mjs '<空白 DrawingLab 目录>' sdk`、`source`、`sdk`、`source`（每次单独传方法）。SDK 组走随附 Python、Boardx SDK 执行器与稳定 ID，每段各启动一次脚本；Source 组每阶段各派发一次原生批次。双方使用同一固定器件、标注和显式路径，不调用模型，不纳入 Pi、模型等待、聊天写入回执与撤回历史的开销。每轮先创建独立无头离线副本并查验真实会话、工程、活动页、无待落盘项和空白摘要；两组共享原生审查代码，失败样本不纳入性能统计。启动按 `open` 到空白门禁的原生步骤耗时合计，写入按放置与连线/标注分开，画布/双网表/DRC 与原生出图分别计量。

从仓库根目录运行 `node tests/schematic_d_replay_report.mjs '<SDK-1 证据目录>' '<Source-1 证据目录>' '<SDK-2 证据目录>' '<Source-2 证据目录>'`。汇总核对真实编辑器版本、CLI 程序摘要、模板设计文件、每份关闭后的 P1 磁盘、四网与三支路，并分别报告原生全图/裁图在每对内部及跨对的字节一致性。

同一嘉立创 `4.1.140`、同一 CLI 可执行文件摘要 `972ff53eb424e51ad834c8b30e738178540e0efd6f93e2f6435590f5eeb18465`、同一模板连续交替执行，4/4 从空白页完成。每轮五器件、四网、15 条分段与 `TAP` 三支路均通过，DRC 零项，画布与保存版零差异，关闭后保存文件摘要仍匹配。四轮未调用模型，也没有模型 Token 或费用数据。

| 轮次 | 启动/只读门禁（`open`） | 放置 | 连线及标注 | 独立审核 | 原生出图 |
| --- | ---: | ---: | ---: | ---: | ---: |
| SDK 1 `boardx-sdk-D-AoD6pi` | 30.881（5.231） | 59.498 | 61.992 | 2.733 | 6.066 |
| Source 1 `boardx-source-D-BYTNkn` | 42.221（3.806） | 8.422 | 5.406 | 4.218 | 14.236 |
| SDK 2 `boardx-sdk-D-7Pm7Gc` | 39.461（4.147） | 77.008 | 61.339 | 12.005 | 6.768 |
| Source 2 `boardx-source-D-2XB8jV` | 35.837（21.166） | 6.091 | 5.377 | 11.201 | 6.629 |

单位均为秒。写入阶段（放置＋连线及标注）配对为 **121.490 → 13.828 秒**、**138.347 → 11.468 秒**。变化与固定设计的批次执行有关；两个样本不代表产品端到端性能。每对内两种方式的原生全图和裁图各自逐字节相同。跨对配色不同；第二对的透明 PNG 在深色查看器下看不到 `INPUT`/`OUTPUT` 和脚号。四轮的 `INPUT`/`OUTPUT` 在画布源码和保存文件均存在，坐标分别为 `(405,535)`、`(695,535)`（保存坐标），文字样式字段相同。后续只读重渲染和像素复核见下节。原生 PNG 和源码均保留；汇总为 `boardx-sdk-D-AoD6pi/paired-report.json`。

### 只读重渲染与同尺度盲评准备

第二对两个已保存的 P1 分别复制到 `boardx-render-D-X0Gv5A`、`boardx-render-D-QvgxLY`，在嘉立创 4.1.140 的独立无头离线窗口重开。五种原生导出均返回有效文件；只设置副本的工程名和默认页，未执行设计写入或保存。两个原工程与两份重开副本各 5 个设计文件在渲染前后哈希相同，P1 在读前和读后分别与画布结构一致。早期 `boardx-render-D-cwC8Dq` 在工程就绪前报原生网络错误，无导出、无设计文件变更。

`renderRegion` 的两份 1700×740 PNG 逐字节相同（SHA-256 `712518305b0a32bcefdd804f3c2a2d8a19b334c4100627c5020e6546d892f7e8`）。像素核对显示黑色文字有非零 alpha（区域背景透明）；原始第二对裁图和重新渲染的 PNG 铺不透明白底后均看得到 `INPUT`、`OUTPUT` 和 J41/J42 的 `1`、`2`。区域 SVG 中也确实存在这些文本节点。差异是透明图在深色背景下的对比度，图元和渲染文件里都有这些文字；不同会话为何使用不同颜色仍未确认。

盲评选文档级 `getExportDocumentFile('drawing', 'PNG', {theme:'Black on White', lineWidth:'Always 1px'}, 'Current Schematic Page')`。白底 PNG 原生尺寸 2362×1672；用同一像素视窗 `(780,540,1650,910)` 裁成 870×370，去掉图框和标题栏且不重采样。两份初图和 SDK 初图另一次独立重开 `boardx-render-D-gk3TrK` 的裁图逐像素相同；反馈图 `boardx-render-D-BrIWZh` 与初图的差异只在裁图内 `(727,110,796,120)` 的 `TEST OUT`。四份均显示 `INPUT`、`OUTPUT` 和连接器脚号，渲染前后设计摘要一致。在 `apps/pi-runtime` 运行 `node --import tsx ../../tests/schematic_d_render_live.mjs '<已保存的隔离 .eprj3>' '<P1 SHA-256>' white-png` 可重复验证；缺省也取区域 PNG/SVG、白底 SVG 和兼容原生 PNG 作对照。

盲评图包位于 `%LOCALAPPDATA%/Temp/opencode/boardx-blind-D-3fdce4d3/schematic-blind-review.zip`，SHA-256 `922c5c11990760f3e29bfec174f3a738eebabc40c99c9695c0d6ecfb7259a548`。图包仅含两张随机编号的不同图、五维 `REVIEW.md` 和空白 `scores.csv`；相同像素的两种初图只选一张，不重复计样本。PNG 无来源元数据，来源映射在 ZIP 外单独保存。以随附 Python 运行 `tests/schematic_d_blind_pack.py --method white-png --crop 780 540 1650 910 <新目录> <初图渲染证据目录> <反馈渲染证据目录>` 可复建。包内图像已验收可读性和像素保真；尚无独立评审者填写的盲评评分。

### 跨模型：固定 D 题面的真实复跑

使用已配置的同一个 OpenAI Responses 供应商与应用存储的同一凭据；只在隔离实验子进程使用 `BOARDX_SCH_EXPERIMENT_MODEL_ID=gpt-6.2-astra`，不改桌面模型设置。通过系统代理并阻断隔离 Runtime 外网直连。复用 Sol 的空白模板、题面、无头离线门禁、工具入口及试验预算（轮次 720 秒、18 次请求、390,000 已报告 Token 的派发前阈值；试验总时限 18 分钟）。继续由模型决定器件和显式走线；不要求复制 Sol 的 15 段固定设计。

`node tests/schematic_d_model_pair_report.mjs '<Sol 证据目录>' '<另一模型证据目录>'` 复核首个实际供应商请求中的工具 schema/名称、归一化题面、空白摘要，并分别读取绘图轮次用量、回执、四网/分支/走线、DRC、原生 PNG 和保存证据。当前首个 Astra 档 `boardx-drawing-D-2WuZmt` 在 36.334 秒报 `BRIDGE_NOT_READY`，未通过空白门禁、未发模型请求；4 个设计文件保持空白模板摘要。此档仅计基础设施故障，不计模型质量或模型开销。

新的 `boardx-drawing-D-yPePNq` 通过空白门禁，供应商真实响应标识 `gpt-6.2-astra`。首请求归一化后的题面与空白 SHA-256 均与 Sol 相同，22 个工具名称、排列顺序和全部原理图工具 schema 相同。完整工具 schema 仍有两处差异：`library_sdk` 和 `pcb_sipi`。这组证据按原理图工具与预算配对，不视为完整工具契约完全相同的模型比较。

Astra 绘图轮次 **611.803 秒**，13 次 HTTP 200、391,012 Token，再次派发被预算拒绝，实际金额未知。Sol 初图轮次为 285.773 秒、13 次 HTTP 200、413,425 Token，均使用同一派发前预算。Astra 的模型响应耗时合计 98.888 秒；Runtime 的 26 次原生 `invoke` 主进程耗时合计 276.507 秒（CLI 自报合计 63.140 秒），不把两轮墙钟差归因于模型本身。`read_image` 因模型配置为仅文本被拒绝，模型没有图像输入证据；这是端到端工具能力差异。

**Astra 的 D 结果为部分落盘，未通过任务验收。** 120 秒内执行完 5 次器件放置、4 次连线；最后一次连线已返回，随后 `project` 回读只记录开始，未派发网名与普通文字。写入回执 `1798423819880-d25668d1-e72a-4b7e-ba69-bbec776c46ef` 为 `written:partial, saved:false, verified:false`。会话关闭后，磁盘 SHA-256 `87d151e41ec81a1606adb66ca1177c0eac19d015d9ba8c2d9cb7aa9cc019b873` 与独立审查相同，其余 3 个设计文件与模板一致。Protel2/JLCEDA 的四组引脚成员均正确，但为 `$1N1`—`$1N4`；四组共 16 段正交线，`(580,460)` 的物理三支路单独验证通过，按 `TAP` 名称筛选的硬门未通过。DRC 零项、画布与保存零差异、原生 PNG 已归档；白底复核能读到连接器引脚号，接口用途和网名确未落盘。未提交或重发未知写入，也未发送反馈。证据见 `model-pair-report.json`、`timing-report.json`、`Schematic1-P1.json`、`Schematic1-P1-crop-on-white.png`。

配置支持图片输入的同供应商 `gpt-6.1-sol` 在全新空白副本 `boardx-drawing-D-X91aNR` 复跑结束。题面、空白页摘要、22 个工具名称、原理图 schema 和预算与 6.2 Sol 匹配；`library_sdk` 和 `pcb_sipi` 仍有历史版本差异。绘图轮次 **471.813 秒**、12 次 HTTP 200、399,483 Token，下一次派发被预算拒绝，实际金额未知。配置允许图片，但这轮没有图像请求，不能据此比较读图表现。Runtime 的 16 次 `invoke` 主进程耗时合计 195.938 秒，模型响应耗时合计 98.712 秒；两者是分段统计，不能直接相减或将整轮差异归因于模型。

6.1 Sol 获得放置回执 `1798424640844-12f1de92-326e-4423-9bce-5792ce22849b`（`written:all, saved:true, verified:true`），但预算拦截前没有任何连线派发。独立复核关闭后的 P1 仅 5 个器件、0 导线，Protel2 与 JLCEDA 一致为空，没有四网或 `TAP`。DRC 两项警告 `ATTRMATCHCODE` 和 `CHECKFLOATPIN`，后者含全部 10 个未接引脚。原生图、画布与磁盘零差异；保存 SHA-256 `1d13d7574bbe7afa606c7bd835c7027df2095016ad77bfa865098b69ad1074aa`，其余 3 个设计文件与模板一致。初图硬门失败，未派发反馈。证据见该目录 `model-pair-report.json`、`timing-report.json`、`Schematic1-P1.json` 和原生 PNG。

三个实际进入模型的 D 初图样本中，6.2 Sol 通过，6.2 Astra 落盘了正确的四组匿名网络，6.1 Sol 只确认保存了放置。每模型只有一个样本；可以确认本次的验收结果，不能据此排序模型或分离 SDK 时限与模型行为的影响。匿名图包尚无指定独立评审者或收件地址，未发送，无评分回传。

**Astra 图片能力复核：** 用户指出 Astra 支持图片。Boardx 当时存储的 `gpt-6.2-astra.supportsImages=false` 是本地拦截原因，不是供应商能力结论。通过 Windows 系统代理向同一 OpenAI Responses 服务发送随机排序的六色 PNG；HTTP 200、响应模型 `gpt-6.2-astra`、状态 `completed`、140 Token。正确识别图片顺序 `GREEN,YELLOW,BLUE,ORANGE,RED,PURPLE`；颜色顺序没有写进提示。复跑可使用 `BOARDX_SCH_EXPERIMENT_MODEL_ID=gpt-6.2-astra` 与 `BOARDX_SCH_EXPERIMENT_ENABLE_IMAGES=1` 仅为该次隔离 Runtime 启用图片，仍需用实际请求的图像事件证明绘图模型收到了图。桌面模型设置未更改，旧 Astra 部分落盘档保留。

首次启用图片的新 D 副本 `boardx-drawing-D-S3BzXN` 在 37.596 秒报 `BRIDGE_NOT_READY`，未到图页门禁或模型请求。4 个设计文件与空白模板一致。该失败不影响独立的图片识别证据；绘图复跑另用空白副本继续。

启用图片的 Astra 在新副本 `boardx-drawing-D-2jYxTY` 通过空白门禁并完成 14 次 HTTP 200，共 **393,683 Token**，实际金额未知。绘图请求在 720 秒截止时取消（驱动记录 721.933 秒，诊断 run 墙钟 728.281 秒）；无预算派发拒绝事件、无图像进入模型请求。归一化题面、空白页、工具名称和原理图 schema 与 6.2 Sol 相同，非原理图的 `library_sdk` / `pcb_sipi` schema 仍不同。已经验证供应商的图片识别，但这轮 D 没有验证模型读图。

初图仍未通过：第一次 SDK 写入超时，回执 `written:partial, saved:false, verified:false`。第二次 SDK 调用的聊天流只有开始事件；原生轨迹显示回流线已派发，无返回或失败事件。首轮独立审核用的早期磁盘摘要 `b90a2e348441b5804babefe7e4ba155e7ac881bbda505cda2eb2fcd120ba40ff` 较画布缺回流导线及 8 条分段（9 条记录）。会话结束后只读复核，回流线已落盘；最终 P1 SHA-256 `658ee0498a9b80556e78cff348c969cc44c3054bc65c570ad42a0ca86feb9b94` 与**先前归档的原生画布**结构零差异，另 3 个设计文件不变。最终 5 件、4 组线共 16 段，双网表的四组成员正确但网名仍匿名，物理三支路通过，DRC 有 1 项 `ATTRMATCHCODE` 警告，原生图已取得。未重发该写入或派发 `TEST OUT`。证据为 `model-pair-report.json`、`Schematic1-P1.json`、`closed-disk-audit.json` 及原生 PNG。

#### 离线诊断：区分聊天流、Runtime 回执与原生子步骤

用 `node tests/schematic_drawing_timing.mjs '<归档目录>'` 从只读 SQLite 按调用 ID 关联 `tool.started`、`tool.finished` 与 `sdk.native`，并用供应商工具调用 ID 对照聊天 `.ndjson`。新的 `turns[].sdkCalls` 把客户端是否得到结束事件、Runtime 是否给出终态、原生步骤是否返回分别列出。没有终点的原生步不填时长；诊断不会修改旧回执或归档来源文件。

据此更正早期 `closed-disk-audit.json` 仅从聊天流得出的“最后一次没有回执”：`boardx-drawing-D-2jYxTY` 的最后调用在 SQLite 中实际结束，Runtime 耗时 **63.904 秒**，回执 `1798426074843-fdee0237-de92-4b06-b39a-0cc2005321ee` 为 `written:partial, saved:false, verified:false`，提示 SDK 已取消、可能已落盘；客户端未收到该回执。其原生 `wire` 步 92 只有 `started / dispatching`。因此最终磁盘证据不改变产品的未确认状态。新汇总见该目录 `timing-with-sdk-calls.json`。同时复算早期 Astra 与 `LUur94` 的写后读中断、Sol 两条成功保存回执，以及桥接失败档无 SDK 调用。这些结果均来自离线归档，未启动 EDA 或重发写入。

#### 离线计时：确认哪一段占用绘图时间

同一脚本的 `sdkCalls[].nativeSummary` 按原生操作统计开始、派发、返回、失败、缺失终态及已测时长；`runtimeCli` 单列同一 SDK 调用下的外层 CLI 操作。`firstNativeDelayMs` 从 Runtime 工具开始到首个观测到的原生步骤，包含写前取证等开销，不等于 Python 启动时间。外层 CLI 在执行前后都有活动，各列不相加为总墙钟。

| 归档中的写入调用 | Runtime 墙钟 | 至首个原生步骤 | Python `project`/`get_many` 已测合计 | Python 原生写入已测合计 |
| --- | ---: | ---: | ---: | ---: |
| 6.2 Sol 放置 | 59.655 s | 12.897 s | 16.788 s（6/6） | 21.192 s（5/5） |
| 6.2 Sol 连线及标注 | 43.525 s | 10.280 s | 9.178 s（6/6） | 20.652 s（10/10） |
| 6.2 Astra 首次实际绘图 | 194.061 s | 69.158 s | 42.584 s（9/10） | 67.175 s（9/9） |
| 启用图片的 6.2 Astra 初次写入 | 148.428 s | 19.979 s | 49.101 s（8/9） | 51.539 s（8/8） |
| 同轮 Astra 最后一次回流写入 | 63.904 s | 39.086 s | 10.542 s（2/2） | 未测（已派发，0/1） |
| 6.1 Sol 放置 | 138.465 s | 22.786 s | 50.142 s（6/6） | 32.830 s（5/5） |

按 6 份归档复核，其中 1 份桥接失败、没有 SDK 调用。`boardx-drawing-D-2jYxTY/sdk-stage-timing.json` 保留较细分项。两次 Astra 初次写入都终止在 `project` 回读，已测工程/器件回读合计 42.584 s、49.101 s；之后没有网名写入。它们与首个原生步骤前的耗时是两个可独立优化的对象。结合已通过的官方 Source 两批对照，下一项产品试验优先验证**同一写入范围内，把持久化屏障与写后工程投影放入同一原生调用**，仍须保留活动页/草稿检查、显式路由、独立保存核验和取消后的未知写入判定。已测回读时间不是可直接扣除的收益，本轮没有改写逻辑或实测加速。

#### 合并持久化与写后回读的离线夹具

[`tests/schematic_sdk_persist_projection.test.mjs`](../tests/schematic_sdk_persist_projection.test.mjs) 对同一条预定显式导线比较拆分与合并命令。在模拟 Source API 中，拆分路径为 2 次派发、2 道持久化等待；候选为 **1 次派发、1 道持久化等待**，且返回同样的项目树、目标页、器件/引脚投影和保存页内容。注入不同的 `DOCHEAD.updateTime`，按现有内容比较规则处理；候选读前后重新核对活动页、草稿和落盘状态。调用真正的 `applySchematicSdkScript`，仅替换 EDA 子进程与 API：成功路径仍独立读取前后网表并执行原生保存，候选返回的投影本身不产生保存回执。

五项夹具全部通过：① 合并投影与拆分等价，现有 Runtime 确认保存；② 写前草稿拦截，零原生写和持久化等待；③ 写后读取期间出现草稿，磁盘虽有线但保存未确认；④ 投影完成但独立网表不满足预期，仍拒绝确认；⑤ 派发后取消，先得到 `unknown / saved:false / verified:false`，晚到的有效投影和落盘与画布吻合，重新打开历史仍不升级，同一 Runtime 的立即重发被挡在派发前。候选仅存在于测试，未接入 SDK 或 EDA 产品路径；记录的是夹具中的派发次数，不是嘉立创速度收益。

从 `apps/pi-runtime` 运行 `node --import tsx --test --test-timeout=30000 ../../tests/schematic_sdk_persist_projection.test.mjs src/schematic-sdk.test.ts src/schematic-query.test.ts`：64/64 通过（含新增 5 项），无宿主 CLI 或真实 EDA。
