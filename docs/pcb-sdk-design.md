# Boardx PCB SDK：首版开发规格

状态：阶段 A 已在隔离两层板验证嘉立创原生读写、物理接触、DRC 和保存重开；已实现[离线内核](#9-阶段-b离线内核)、[只读嘉立创接入](#10-嘉立创活动-pcb-只读接入)、[本地可信脚本执行](#11-可信脚本执行与独立复验)和[Agent 规划及读回验收](#12-agent-规划原生核对与恢复)。旧 PCB 写入口使用持久写入账本。SDK 候选原生提交尚未开放。

## 1. 首个可交付切片

在**已从原理图同步、目标明确、活动画布无人工草稿的本地两层 PCB** 中，Agent 运行 Python，在本地评估一组器件位置和关键走线；将选出的变更自动提交到目标板；依据实际焊盘、铜形、电气连接、DRC 和保存结果分别给出回执。选两层板是为了先证明坐标、版本、焊盘、提交与恢复，板模型仍保留任意层序及过孔跨度。

| 首版能力 | 边界 |
| --- | --- |
| 读取与规划 | 绑定目标、快照和规则来源；查询器件、焊盘、板框、走线、过孔、覆铜、区域与网络；在本地候选中摆位、查障碍、比较结果。缺少可靠数据的对象和区域标为未覆盖。 |
| 精确编辑 | 移动已同步的器件（同面，支持经验证的角度），按明确点列绘制直线。通孔过孔的跨度、孔径、环宽、落盘与回读通过实测再开启。曲线、覆铜和盲埋孔即使能读取，也不因此获得写入能力。 |
| 可核验提交 | 检查受影响网络的物理连通、任务工程约束和原生 DRC；独立确认持久化。部分写入或超时先核对，不重复执行；有充分证据时才生成逆变更。 |
| 后续扩展 | 引导走廊与绕障、精确圆弧、扇出、局部拆线、总线/差分、覆铜重算、SI/PI/热及非活动 PCB 写入。按后端往返证据开放。 |

首版不修改原理图、网表、工艺规则、层栈或板框。PCB 目录管理及现有小操作保留在 `pcb_operations`。候选生成与真实提交在产品策略允许时可自动连续执行，沿用 `DEC-023` 的直接写入与醒目回执。

### 已有条件与未验证能力

- [`easyeda-pcb.ts`](../apps/pi-runtime/src/easyeda-pcb.ts) 有目录、器件姿态、基础直线的写入和回读实现。当前 `read_objects` 的焊盘中心和编号不足以验证每层真实铜形；现有文档助手会切换标签，新 SDK 不沿用此行为。
- [`server.ts`](../apps/pi-runtime/src/server.ts) 的会话工具已用 `DesignDocumentWriteLock` 的 `pcb:writes` 队列串行化 PCB 写入。它是进程内队列，不保护进程重启后未知的原生调用，也不等同于冻结人工编辑。两条 PCB 写入路径必须接入共同服务和恢复状态。
- 原理图 SDK 使用 `run(project, sch)`，直接包装原生 SDK/CLI。PCB 对齐命名、脚本工作区、目标绑定和回执；原理图图页绑定、文件同步及后台写入等待接口不可直接搬到 PCB。
- 嘉立创 [官方 CLI](https://prodocs.easyeda.com/cn/api/guide/cli.html) 与本机 `4.1.140.8cc86230` 的 `doc api` 列出板层、网表、规则、详细 DRC、器件引脚枚举、Pad 状态和保存操作。[第 8 节](#8-阶段-a嘉立创隔离实测)区分已验证的图元与仍未证明的封装内嵌对象、非活动页写入等能力。
- 之前本机 10 次空 `invoke` 端到端中位约 2.35 秒，编辑器计时中位 3 ms。批量读取、本地搜索、分批写入；这项测量不是大型 PCB 的读写吞吐量。

## 2. 模块与执行边界

```mermaid
flowchart LR
    A[Pi Agent] --> I[pcb_inspect]
    A --> R[pcb_sdk_run]
    R --> W[Python：本地查询和候选]
    I --> S[快照、候选与证据仓]
    S --> W
    W --> S
    A --> C[pcb_apply]
    A --> H[pcb_history]
    H --> S
    C --> T[共享 PCB 写入服务与恢复账本]
    O[pcb_operations 写操作] --> T
    T --> E[嘉立创适配器和官方 CLI]
    E --> S
```

**Python 做设计，Pi Runtime 做真实写入。** 内置 `pcb` 包提供坐标、快照、候选编辑及本地几何。`boardx.pcb_sdk_runner` 调用项目 `.py` 的 `run(project, pcb)`，只给选定快照、资料与可编辑范围，不给 CLI 可执行路径、原生会话、宿主凭据或编辑器句柄。宿主验证结构化输出，保存带摘要的 `candidateId`。提交器只接受宿主登记的候选，使用固定适配器代码，脚本不能提供 EDA JavaScript 或自定义保存操作。

`pcb_inspect(live)` 不为查询自动切页。适配器可读目标的保存版或隔离副本，规划不要求 EDA 一直在线；首版实际提交须在目标干净、活动且身份明确的会话内执行。在无法确认原生状态时，可以保留候选供后续提交，不替换目标板。

受信内部脚本可在隔离测试项目中先跑原型。一般模型生成代码要启用自动运行和提交，必须隔离工程原件、敏感凭据、网络及 EDA 端点。Windows 优先测试受限身份/容器与 Job Object：面向 worker 只开放解释器、选定只读输入和临时输出，限制子进程、时间、内存、候选数与结果体积。验证包含凭据文件、项目外路径、回环 EDA 连接、CLI 子进程及超时退出。普通进程或同用户 ACL 不是完整隔离。宿主不依赖脚本的自述证据，始终按目标、范围、规则和操作形状重新校验。

## 3. 数据契约和物理判定

| 对象 | 最小字段与约束 |
| --- | --- |
| `BoardKey` | `projectUuid`, `pcbUuid`。当前 EDA 会话与工程路径仅由宿主管理，会话变化时重新校验。位号、标签、工程名只供显示。 |
| `BoardSnapshot` | `schemaVersion`, `snapshotId`, `target`, `source: live│saved│detached`, `revision`, `capture`, `coverage`, `layers`, `outline`, `parts`, `pads`, `copper`, `areas`, `logicalNets`, `rules`。每类字段有 `complete / partial / unavailable`，能定位到影响的层或区域。空数组只表示已查明无对象。 |
| `revision` | `geometry`, `connectivity`, `rules`, `capabilities` 分别保存规范化摘要。用于防止人工编辑、上游 ECO、规则或后端能力改变后仍使用旧计划。快照来源另存；同内容的保存版不冒充实时画布。 |
| `Part` / `Pad` | 组件及原生 ID、位号、封装版本、锚点、姿态、层、锁定；焊盘归属、编号、逻辑端子映射、分层铜形和孔。`part.pad("1")` 要求唯一；同号焊盘用 `part.pads("1")` 并明确物理关系。 |
| `Copper` / `Area` | 铜对象包括网络、层、几何和来源身份。覆铜定义与实际填充岛分开；板框、孔、禁区及适用层保留。只有经验证的孔/过孔可形成跨层电气连接。 |
| `LogicalNet` | 网络 ID、显示名、端点映射和原理图来源；区别明确 NC、未知网、实际连接需求。同编号物理焊盘不自动合并，按封装及上游端子契约判定。 |
| `ChangeSet` | `target`, `baseSnapshotId`, `baseRevision`, `scopeId`, `scopeRevision`, `operations[]`, `requiredConnections[]`，只支持枚举的操作与固定参数；范围 ID 相同但内容改变时也需重规划。原生身份变化或对象映射歧义需重新解析，不能以近邻替换。 |

**坐标。** XY 存整数纳米，V1 协议可接收 `abs(x_nm), abs(y_nm) ≤ 1_000_000_000`；角度是带单位的定点值。Python 使用 `mm()`、`mil()`、`deg()` 显式单位，`1 mil = 25_400 nm`。板坐标定义为顶视 `+X` 向右、`+Y` 向上，逆时针为正；底面局部点按 `World = Translate(anchor) × Rotate(theta) × MirrorX × Local` 转换，`MirrorX` 指局部 `x → -x`。原生坐标和屏幕坐标只由适配器转换，不能从截图生成精确坐标。几何谓词的中间乘积使用足够宽的运算或经验证的鲁棒算法。以实测原生网格量化后再验一次几何、电气和净空；量化容差不得放宽制造间距。

**版本。** 候选 V1 对全板相关摘要做保守的前置校验，暂不对人工编辑自动重基。实时快照在同一目标内批取，靠可信版本栅栏或受支持的稳定回读发现跨批变化；没有可靠证据则不标为可写完整基线。读保存版应将工程清单与板文件绑定到同一次观测，不返回文件替换期间的混合数据。布局候选由基线加增量表示，更新不影响此前候选。

**编辑范围。** `scopeId` 由宿主登记可移动的组件、可以新加铜的网络、允许层和几何范围。验证看器件移前移后占地及实际线宽/净空，而非只看中心线。边界外同网铜可作为指定端点，不因此获得删除或移动权限。移动已布线器件必须保持其原有的受保护端点连通；无法安全重连时，仅允许本地尝试。

**约束。** V1 内置板框、庭院/禁区、线宽、铜间距、合法层及连通检查。规则保存 `id / kind / scope / parameters / source / strength`，结果枚举 `pass / fail / unknown / stale / not_applicable`。模型评分用于候选排序，不能替代硬规则。局部查询先用按层空间索引粗筛，再精确检查铜形和间距。未知铜形、叠层或规则不能被解释为无障碍。

**连通。** 用原理图端点集合定义期望，用按层真实铜接触、过孔可达层与原生覆铜岛计算实际连通，两者分别保存。跨网接触单列短路；合法 Net Tie 须有经过验证的显式转换规则。删除铜或重铺区可能拆分连接分量，应重算受影响网络。EDA 对线段的翻转、合并或分割可保留相同铜形：回读以 `(net, layer, width)` 下的中心线/扫掠铜形及端点拓扑为准，不能以数量或 ID 单独判定成功。

**局部交付。** 允许其余区域未布完，但本批必需连接必须通过，不得引入新增硬违规或破坏受保护端点，旧未完成项单列。必需的原生 DRC、受影响铜形或电气证据未知时，不能把批次标为完成。首版优先选择已有完整输入、无需覆铜副作用的隔离板；重铺在未证实覆盖和恢复能力前不是隐式步骤。

## 4. Agent 工具与 Python API

| 工具 | 请求 | 返回或效果 |
| --- | --- | --- |
| `pcb_inspect` | `{target, snapshotId?}`；可用 `compareSaved`、`compareSchematic`、`checkDrc`、`compareDrcTo` 或 `connection` 做专项核对 | 带来源和覆盖的快照摘要、文件引用或专项证据。详见 [§12](#12-agent-规划原生核对与恢复)。 |
| `pcb_sdk_run` | Agent 用 `{target, snapshotId, scope, source? , scriptPath?}`，源码或文件二选一；也可仅传 `{target, planId}` 重放已有计划。 | 解释受限 `run(project, pcb)` 并独立复验，返回计划 ID、候选或拒绝原因。 |
| `pcb_sdk_run` 发布副本 | `{target, planId, publish:{artifactId,directory}}`；只读核对可在 `publish` 内加 `checkOnly:true`，或传 `{target,publicationId}`。 | 将已验收副本发布到工作区内的新目录，不覆盖活动源板或现有目录。 |
| `pcb_apply` | 拟实现 `{target, candidateId, operationId}` | 校验候选、目标、权限及版本，进入共享写入队列。当前不注册。 |
| `pcb_history` | `{action, pcbUuid?, operationId?, evidenceId?}`；`list`, `get`, `reconcile`, `inspect_recovery`, `resolve_recovery` | `reconcile` 只查询原会话终止回执并核对保存证据；原会话关闭后的未决移动可以先只读核对，再经用户确认接受当前状态。自动撤销与逆候选尚未实现。 |

面向 LLM 的简短指引拟通过 `load_skills` 按需加载 `pcb-sdk`。初始工具不列出全部几何原语；需要时查询签名和例子。脚本 `project` 为只读工程上下文，`pcb` 为绑定的源快照和候选工厂。以下为本地命令可读取的请求和离线夹具脚本：

```json
{
  "target": {"projectUuid": "fixture-project", "pcbUuid": "fixture-pcb"},
  "snapshot": {"detachedPath": "fixture.json"},
  "scriptPath": "scripts/pcb/place_decoupling.py",
  "scope": {
    "id": "decoupling-u1",
    "areaNm": [[4000000, 4000000], [30000000, 4000000], [30000000, 26000000], [4000000, 26000000]],
    "movableParts": ["c1"],
    "nets": ["VDD"],
    "layers": ["Top", "Bottom"]
  }
}
```

```python
from pcb import deg, mm, point


def run(project, pcb):
    supply = pcb.part("U1").pad("1")
    capacitor = pcb.part("C1")
    candidates = []

    for x in (12, 13):
        draft = pcb.fork(f"c1-x{x}")
        draft.move(capacitor, anchor=point(mm(x), mm(11)), rotation=deg(0))
        input_pad = draft.part("C1").pad("1")
        draft.trace(
            net=supply.net,
            layer=pcb.layers.top,
            width=mm("0.25"),
            points=[supply.center, point(mm(11), mm(11)), input_pad.center],
        )
        draft.require_connection(supply.id, input_pad.id)
        report = draft.check()
        if report.passed:
            candidates.append(draft.candidate(score=report.trace_length_nm))

    return pcb.rank(candidates, minimize=True)
```

点列不隐式吸附、绕障或更换网络；候选移动后查询的是当前候选的实际端点预测。宿主将在原生移动后再次读出焊盘，若量化偏移或封装异常破坏精确路径契约，停止画铜并按已移动状态核对。同一脚本固定快照、预算与候选排序时可复现；需要严格回放时使用已记录的变更集，不重跑搜索。

失败结果包含 `code`、版本、目标对象、坐标、要求与实测及证据引用。至少区分 `STALE_SNAPSHOT`, `DRAFT_PRESENT`, `AMBIGUOUS_PAD`, `INCOMPLETE_COVERAGE`, `NATIVE_UNSUPPORTED`, `CHECK_FAILED`, `EXECUTION_UNKNOWN`, `PERSISTENCE_UNVERIFIED`。“还不能判断候选”只影响规划；“原生写入已发出但结果未知”还会影响后续写入权限。

## 5. 落图、回读与恢复

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> rejected: 未启动原生写入
    queued --> applying: 日志落地后发送命令
    applying --> verifying: 本批结束
    applying --> reconcile_required: 超时或断连
    verifying --> persisting: 图元、连通与检查通过
    verifying --> reconcile_required: 差异或证据不足
    persisting --> complete: 独立核对保存结果
    persisting --> reconcile_required: 保存失败或未证实
    reconcile_required --> verifying: 确认原生调用终止且可回读
    reconcile_required --> partial: 已核实只执行了部分
    reconcile_required --> rejected: 已核实无副作用
```

1. **预检与受理。** 所有真实 PCB 写入口共享队列和恢复保护。持久记录 `operationId`、目标、候选、基线和批次计划，再发送原生命令。核对活动目标、草稿状态、几何/网表/规则/能力版本；对未证实的草稿状态保守停写。一期约束单写入宿主；启动恢复账本之后才能启用现有和新 PCB 写入口。跨宿主协调不能依赖内存队列。
2. **有界批次。** 先移动器件，独立回读姿态和焊盘，再编译已明确的铜线操作。批前复核目标与上批后预期前态，批后保存实际执行证据。受保护对象变化、窗体/工程切换、草稿冲突或失败时停止后续批次。嘉立创 `.eprj3` 在本机实测会在显式保存前同步写盘，不能用“未调用 `save()`”标记“从未写入磁盘”。原生命令组已在隔离工程验证可跨 CLI 调用回滚两种试验修改；把它作为可探测的优化，不承诺和人工编辑并发时的事务隔离或超时后的自动回滚。生产应用前还须验证提交、关窗、超时及草稿交互。
3. **验证和保存。** 用独立只读读取器核验实际姿态、铜形、物理端点连通、受保护区域与原生 DRC；保存成功响应后，对本地已保存板文件及工程绑定再核对语义。`save() = true`、mtime 和大小变化均不能独立证明持久化。回执单列 `applicationStatus`, `verificationStatus`, `nativeDrc`, `persistenceStatus`, `affectedNets`, `recovery`。已有未完成网络也在回执单列。
4. **处理中断。** 嘉立创 `invoke --timeout` 只停止等待，编辑器脚本仍可能继续执行。必须先有终止证据或隔离会话已可靠停止，再比对基线、实际和期望；数次相同回读不能证明迟到写入已经结束。状态未知时锁住受影响 PCB；若范围不清则扩大到对应工程或整条 PCB 写入队列。确认已做完就补验或保存；确认仅缺部分就用已回读状态生成新候选；有人工编辑则保留差异而不自动覆盖。SDK 不强制关闭用户窗口。
5. **逆向变更。** 只有实际效果可识别、原生分段可映射、无后续冲突且逆操作已经实测时才可自动撤销。否则只提供精确差异、快照和记录，不能直接用文件覆盖活动 PCB。`partial` 只在能明确区分副作用与未执行操作时给出，后续任意写入仍要重新经过草稿和版本检查。

项目 `.boardx/pcb/` 保存 SQLite 元数据与内容文件，SQLite 记录受理、意图、批次及证据；快照、图像与候选先完整落盘并原子公布，再写入有效引用。调用前日志和调用后核验之间如果进程崩溃，重启后按未知判断，不能靠重新发送掩盖状态。用户脚本与导出使用 `scripts/pcb/` 和 `artifacts/`；数据库不取代 EDA 工程文件。

## 6. 开发顺序与退出条件

| 工作包 | 结果 | 通过条件 |
| --- | --- | --- |
| **A．嘉立创取证** | 用隔离 `.eprj3` 测板框与孔洞、翻面/旋转、组件焊盘分层铜形、层栈和过孔、真实覆铜、网表、原生 DRC、活动/保存态。能力记录分 `documented / probed / verified / unsupported`，读和写分开。 | 目标、首个切片的焊盘/板框/铜形与规则能稳定读取并往返；若不能完整提取，缩小已验证板型或保留只读，不造几何替代证据。 |
| **B．本地内核** | 实现 `pcb` 类型、快照、整数坐标、局部索引、候选与变更、几何和端点连通；先用离线向量驱动。 | 规则和负例确定可复现，局部候选查询不触发 CLI；未知覆盖不能被表达成一块无障碍空板。 |
| **C．共享写入服务** | 统一 PCB 实际写入口及回执，接入显式活动目标、批次账本、保存验证、恢复。 | 隔离两层实板完成移动→独立读焊盘→直线布通→DRC→保存重开；错误及中断不误报成功。 |
| **D．接入 Agent** | 工具、按需 `pcb-sdk` 技能、Python 执行器，以及普通聊天、前台长任务和回执接线。 | 只读模式不注册提交能力；真实用户模式启用前通过隔离与回执验收，所有入口使用同一写入保护。 |
| **E．引导搜索与复杂板** | 局部 45° A*、走廊/必经点/换层窗口、拥塞与候选比较；再加层间逃逸、差分/时延和专业分析。 | 在同模型、相同预算的对照中提高工程通过率或降低每块合格板成本，精确路线与保护项无退化。 |

建议 `apps/pi-runtime/src/` 放置工具、快照和写入服务，复用现有 `easyeda-pcb.ts` 可核验的原生能力。Python 采用内置 `site-packages/pcb` 与 `site-packages/boardx/pcb_sdk_runner.py`。适配器先约定 `capture / capabilities / apply / verify / persist` 五类边界；第二后端有实测需求再提炼通用接口。不将全部底层 EDA 枚举暴露给模型。

## 7. 验收夹具与比较方法

**最小离线向量 `DECPL-2L`。** 板框 40 × 30 mm，顶/底铜层。固定 U1.1 在 `(10,10) mm`，C1 原锚点在 `(13,14) mm`，C1.1 的局部坐标为 `(0,0) mm`；两端属于 `VDD` 且尚未物理接通。其他已验证的障碍不入示例扫掠范围。候选 A 把 C1 放到 `(12,11)`，B 放到 `(13,11)`，均经 `(11,11)`，线宽 `0.25 mm`。同一硬约束下 A 的线长约 `2.414 mm`，B 约 `3.414 mm`，应选 A。真实隔离板须另有多焊盘封装、规则和实际铜形，不能用离线两端点替代实机验收。

| 编号 | 场景 | 通过条件 |
| --- | --- | --- |
| PCB01 | 读取活动版、保存版、同目标重复读取 | 报告目标、来源和版本。不切页、不保存；混合或过期数据不能冒充可写基线。 |
| PCB02 | 凹板框、孔洞、底面镜像、旋转、英制转换、同号焊盘 | 往返符合原生精度；非铜和孔洞不能当可用区域，歧义不猜测。 |
| PCB03 | 执行 `DECPL-2L` 并复跑，调整基线或评分 | 选择预期候选，可回放同一变更；软评分不能覆盖硬违规；范围外对象不变。 |
| PCB04 | 注入跨网障碍、未知铜形、错误网络、错误过孔 | 几何不合法、逻辑错误与证据未知能分别发现。 |
| PCB05 | 真实移动并布线，原生分段，保存重开 | 姿态、焊盘、铜形、电气、DRC、持久化各有证据；同一铜形的等价分段通过，不等价失败。 |
| PCB06 | 人工改板、未保存草稿、换 PCB、同名工程、改网表 | 严格绑定，旧候选拒绝；写入中仅停止后续变更，不覆盖用户草稿。 |
| PCB07 | 开始前取消、原生调用后超时仍写入、进程重启、重复提交 | 未知状态拦住旧工具和 SDK 写入；明确区分未执行、部分、真实完成且不重复落图。 |
| PCB08 | DRC 不完整、已有未布线、保存返回成功但文件未变 | 局部与全板报告分开，未验证的原生 DRC 或持久化不标为完成。 |
| PCB09 | 过孔、反向变更和冲突 | 启用前逐项通过层跨度、孔/环宽、连通、可逆与回读；不确定时只给差异和证据。 |
| PCB10 | 脚本访问项目外数据、调用 CLI/回环 EDA、拉起子进程、超时输出 | 一般模型脚本自动执行前完成隔离验收；异常脚本不能改变真实 EDA。 |

用同一模型和预算比较 `pcb_operations` 逐条执行、Python 精确控制、Python+引导搜索三组，另加确定性引擎和人工参考。按板族划分开发/隐藏测试，固定网表、锁定项、规则和后端版本。分别报告几何合法、连通完整、原生 clean pass、工程全项通过、每块合格板耗时/token/工具次数和异常恢复率。不足以证明高速或制造性能的结果写明验证覆盖。[PCBWorld](https://arxiv.org/abs/2607.05915) 可用作固定布局的路由对照，[DeepPCB](https://arxiv.org/abs/2612.22897) 可用于组织电气、热与布局工程验收。

## 8. 阶段 A：嘉立创隔离实测

2026-12-27，嘉立创 EDA 专业版 `4.1.140.8cc86230`，Windows。取已有 USB-C/UART 测试工程的 `.eprj3` 副本，使用独立 **OFFLINE + headless** CLI 会话。副本工程名和会话路径双重核对，所有实际写入额外核对目标 PCB UUID 与活动文档。结束后只关闭本次两个会话，复查原测试工程文件 SHA-256、用户存活会话的 ID、模式与路径均保持一致。实验工程和原始证据保存在本机临时目录 `opencode/boardx-pcb-phase-a-8zi9Qk/`；`probe.cjs` 可查看各步骤，`comparison.json`、`sch-to-pad-evidence.json`、`group-evidence.json`、`via-evidence.json`、`isolation-evidence.json` 为结果摘要。它们是原生能力实验，不是产品 SDK 验收测试。

| 路径 | 本机结果 | 对首版实现的影响 |
| --- | --- | --- |
| **目标与快照** | 9 个器件、50 个实际焊盘；通过独立原理图网表核对 **50/50 个 `ref + pin` 对应关系**，包括空网名。CLI `open` 返回可早于工程绑定；一次 `openDocument`/就绪链超时后，后续只读回查发现目标 PCB 已激活。副本工程或文档身份须从开会话后实际读取；储存的 `PCB1.epcb2` 内层文档也按当前 PCB UUID 匹配。 | 已激活时直接复用；就绪只重试只读探测，不重复打开或提交写入。网表解析实际出现 `pinInfoMap`，不能只接受示例文档中的 `pins`；空网名仍不能单独证明是有意 NC。 |
| **焊盘与板框** | `getAllPinsByPrimitiveId()` 读出 24 个矩形、2 个圆/椭圆、20 个椭圆长圆型和 4 个多边形焊盘，11 个焊盘有孔。`pcb_PrimitivePad.getAll()` 也返回这 50 个 ID。通过板框层折线读回外框、内孔两条闭合路径，顶/底铜层和中间介质可从 `getStackup()` 识别。 | 按原生 ID 去重，优先保留器件归属。`MULTI` 不当作物理层，须展开合法铜层。解析保存版时按辖域区分 `DOCHEAD`，首个头可能是内嵌库对象而不是 PCB；`PAD_NET` 给的实例映射与铜几何不能混同。器件焊盘枚举不覆盖封装内嵌 `FILL` 等，不能标作全板实体覆盖。 |
| **旋转、换面与数值** | `C2` 同一 ID 移至 `(850, -140) mil`，顶面 `90°` 的焊盘 `1` 回读为 `(850, -167.6) mil`。不对称 `U1` 在原生角度 `0°` 从顶层换到底层时，局部 Y 反转、X 保持；例如焊盘 4 从 `(727.4, -283.8)` 到 `(727.4, -386.2)`，中心为 `(690, -335)`。另有 `-167.6` 回读为 `-167.59999999999997` 的浮点尾差。 | 规范内部 `MirrorX` 不能直接套用原生角度；以该样本原生 `0°` 的映射为例，在 `MirrorX` 表达下需配合 `180°` 偏置获得同一几何。持续用非对称焊盘的 0/90/180/任意角样本确认约定；比较量化后的规范坐标，不能按原始 JSON 数值字面比较。 |
| **精确走线与独立 DRC** | 移动后读取实际端点，以 `10 mil` 顶层直线四段连接 `C3.1 → C2.1 / +3V3`；由独立 `getConnectedPrimitives()` 回读两个焊盘的实际接触，四段铜连成连续路径。DRC 基线与变更后均为 **42 项既有问题、0 项检查失败**，按规则、对象对及层比较未见新增；工程并非整板 DRC 通过。 | 导通证据由实际铜与端点产生，不能只比较网络名。用按对象的 DRC 差异及未完成网报告局部成果；不要把计数不变单独视为通过。 |
| **原生保存与重开** | 显式 `save()` 前磁盘已更新，`save()` 返回 `true` 但前后哈希相同。独立解析保存版找到预期的四个 `LINE` 及器件姿态，关闭再重开后，器件/焊盘、走线、逻辑网表、规则和接触记录与保存前一致。`isUnSaved` 在重开与有改动后分别观察到缺省和数值 `0`，尚未验证人工脏值。 | 验证内容，不要求 `save()` 改变哈希；`0`、布尔值或缺省均不能只由真值判断。打开用户画布的生产写入门依然须通过人工草稿对照。 |
| **原生命令组与通孔探针** | 在一个命令组内翻转 `U1`，跨另一个 CLI 调用读到临时底面姿态，`rollbackCommandGroup` 后恢复，期间观测的磁盘摘要不变。另在命令组内建立 `15 mil` 孔、`30 mil` 外径的 `+3V3` 通孔，两层各连一条 `10 mil` 同网铜线；原生过孔邻接同时返回顶和底，未见新增 DRC，回滚后原四段路线保持。 | 支持探索原生组撤销和两层通孔，但**未验证命令组提交并重开或通孔持久化**，也未证明组能隔离同一会话的人工修改。先保持通孔写入能力关闭，优先作为候选与检查输入。 |

小板几何、规则、网表与 DRC 合并探测，本机约 **3.87–7.25 秒/次端到端**；此范围含可变的 DRC 成本，不单独表示采集吞吐量。仍需 Stage A/C 联合覆盖：复杂封装非 Pad 铜形、覆铜实体与更新时序、原理图 ECO 的实际导入、通孔持久化、大板及跨版本、生产模式下的人工草稿并发、原生写入超时与重启恢复。阶段 B 可以据已取证的两层板路径实现纯本地快照、候选、坐标与连通；真实产品写入口在相关验收完成后再开放。

## 9. 阶段 B：离线内核

实现位于 [内置 Python 的 `pcb` 包](../src-tauri/resources/python/Lib/site-packages/pcb/__init__.py)。不增加运行时依赖，不调用 CLI、EDA 或其他进程。可用预先规范化且明确覆盖状况的离线 JSON 构造 `BoardSnapshot.from_dict(data)`，再用受信编辑范围构造 `Board(snapshot, scope)` 并传给脚本。`BoardSnapshot.to_dict()` 输出可交换输入；加载时重新计算身份和版本。

| 已实现 | 当前边界 |
| --- | --- |
| 快照与坐标 | 不可变快照、整数纳米、显式长度/角度单位、顶底坐标转换与 90° 倍数旋转。实现中的层是有序铜层 ID，还没有根据信息不全的原生文件推断层映射。 |
| 脚本设计 | `part/pad` 查询、候选分支、同面器件移动、精确直线点列、分层区域查询、SVG 预览；候选不改基线。 |
| 几何与电气 | 单层圆形或简单多边形 SMD 铜形、直线宽度、凹板框与挖孔、庭院、禁区及同层触点连通，验证已有连接不会被移动悄悄拆断。按层分桶粗筛；间距使用整数和有理数判定。SVG 仅用于查看，不作为核验输入。 |
| 可复现变更 | `ChangeSet.to_dict()` / `from_dict()` 往返；`Board.verify()` 对重放重新检查快照、编辑范围摘要、几何和连通。评分仅供排序；缺失规则、几何或网表覆盖时，结果为 `unknown` 而非通过。 |

通孔、复杂封装内嵌铜、覆铜、任意角旋转、原生网格量化与真实板的适配尚未进入内核。适配器不得丢掉这些对象后再声明覆盖完整；本地 `passed` 仅表示已知输入内的候选检查通过，不代表原生 DRC 或保存。原生提交与 AI 脚本的宿主运行隔离分别属于后续阶段。

```powershell
python -B -m unittest discover -s tests
& .\src-tauri\resources\python\python.exe -B tests/test_pcb_sdk.py
```

[`tests/test_pcb_sdk.py`](../tests/test_pcb_sdk.py) 直接执行第 4 节的 `run(project, pcb)`；`DECPL-2L` 从两条均合法的候选中稳定选择约 **2.414 mm** 的方案。17 项 PCB 用例使用 Boardx 内置 Python 通过，整套 Python 回归 48 项通过；另做了 1,200 项直线中心距/间距的 Shapely 对照，不将 Shapely 引入内置依赖。

## 10. 嘉立创活动 PCB 只读接入

[`pcb-inspect.ts`](../apps/pi-runtime/src/pcb-inspect.ts) 为已绑定 EDA 工程的 Boardx 会话提供 `pcb_inspect`。新采集要求明确的 `projectUuid` 和 `pcbUuid`，只读取当前活动 PCB，未激活时返回结果而不主动打开或切换。它在同一次 CLI 调用内重复采集并比较已观察对象，两次结果或目标位置变化时拒绝生成快照。这是稳定回读而非 EDA 原子读；两次均未观察到的数据没有因此获得覆盖。

摘要区分 `observed` 和 `unavailable`；`observed/count=0` 只说明对应枚举接口返回空，不证明底层工程没有其他实体。原生 mil 数值、焊盘归属/铜形、通孔和圆弧、覆铜定义与填充、层栈、PCB 逻辑网表和规则作为工作区快照保存。返回 `draftState`、`limits` 和 `readyForWrite: false`；不做 DRC、不确认落盘，也不将 PCB 自身网表当作独立原理图对照。快照位于 `.boardx/pcb/snapshots/<snapshotId>.json`，`snapshotId` 由实际文件内容计算。指定 ID 时按目标与摘要检查后返回原观察，不调用 EDA；`cached: true` 表示历史结果。

Python 从原生快照投影到本地数据模型：

```python
import json
from pathlib import Path
from pcb.easyeda import project_observation

snapshot = project_observation(json.loads(Path(snapshot_path).read_text(encoding="utf-8")))
```

投影支持可证实的简单直线板框和开孔、物理铜层序、顶面直角贴片焊盘与直线。嘉立创 `OVAL` 贴片焊盘以圆端线段（胶囊形）参与查询、接触、间距、板框和 SVG 检查；无法用整数纳米或直角变换表示的形状保持未覆盖。未读到的庭院不以包围盒冒充；其他焊盘、通孔、封装内嵌铜、特殊板框和规则仍以原生快照为证据。缺少外框时仍可获得原生观察，但不生成可供本地几何检查的 `BoardSnapshot`。结果保留原始观察摘要，任何未投影几何变化也会更新身份。原生来源的投影固定不具备生产写入所需的完整覆盖。

**2026-12-27 实测：**在第 8 节的嘉立创离线副本，通过实际 `pcb_inspect` 工具函数取到 **9 个器件、50 个原生焊盘、4 段走线、2 条板框闭合路径**，PCB 层栈、网表和规则均可观察；两次全量调用约 **16.5 / 12.4 秒**，快照 ID 一致。内置 Python 读取快照后精确投影 9 个器件、23 个受支持焊盘、4 段走线和 1 个挖孔，复核 `C3.1`、`C2.1` 坐标与 `+3V3`。关闭隔离会话后仍能用 ID 回读旧快照，未访问 CLI，`.eprj3` 和 `.epcb2` 哈希及用户会话未变。未激活真实 PCB 时会拒绝；真实人工草稿未写保护仍需产品提交测试，本轮的已打开草稿读取、采集中切换、路径重定向和缓存篡改由模拟测试覆盖。重新采集的性能仍有优化空间，分析和重复读取应优先复用快照。

同一缓存启用 `OVAL` 后，投影从 23 增至 **39/50 个焊盘**，新增 U2 的全部 16 个圆端焊盘。原先仅因覆盖不足而待原生试验的一条 GND 候选，现在在 Python 阶段就被判定触碰 `U2.16 / +3V3`，不进入原生写入。

## 11. 可信脚本执行与独立复验

从仓库根目录运行 [本地 `pcb_sdk_run`](../apps/pi-runtime/src/pcb-sdk.ts)，参数依次是工作区和相对于工作区的请求文件：

```powershell
npm --silent --prefix apps/pi-runtime run pcb_sdk_run -- <workspace> request.json
```

请求采用 §4 的格式。`snapshot.detachedPath` 读取 `BoardSnapshot.to_dict()` 导出的 `detached` 快照；也可以改为 `snapshot: { "snapshotId": "<pcb_inspect 返回的 ID>" }`，读取该工作区的嘉立创历史快照。两种输入都核对工程和板 ID。`scope` 显式指定编辑多边形（整数纳米）、可移动的原生器件 ID、网络与层。脚本从工作区 `scripts/pcb/` 读取，入口为 `run(project, pcb)`；可以返回 JSON 分析、一个 `Candidate`，或按脚本优先顺序返回多个 `Candidate`。

[`boardx.pcb_sdk_runner`](../src-tauri/resources/python/Lib/site-packages/boardx/pcb_sdk_runner.py) 先在内置 Python 中执行脚本；宿主在新进程中传入原始快照与范围，只复验结构化变更，不加载脚本，不采信脚本给出的检查报告。合格项附变更集、候选 ID 和重算线长；几何违规或覆盖不足列入 `rejected`。无效的变更协议、目标不匹配或过期范围使请求报错。`observationId` 表示原始缓存，`boardSnapshotId` 表示 Python 投影版本，`scriptRevision` 与 `scopeRevision` 分别标记实际执行的源码和范围。结果由本地调用者保存，候选 ID 尚未登记为可提交记录。

此本地入口供操作者运行已经信任的脚本。两个进程各有执行预算且不继承宿主凭据环境，但仍在同一操作系统账户下运行，不能当作文件、网络或 EDA 的隔离。`edaWriteAttempted: false` 仅说明 Boardx 没有发出原生写入。Agent 使用 [§12](#12-agent-规划原生核对与恢复) 中的独立受限入口。

**2026-12-27 验证：**实际命令在 `DECPL-2L` 上独立复验两条路线（约 2.414 mm、3.414 mm）；使用 §10 的真实历史快照再次运行，候选因覆盖和可用规则不足而拒绝。后续 Runtime 增加受限 Agent 子集、计划 ID 往返与候选拒绝测试。最终 Runtime **151/151**、项目 Python **52/52**、内置 Python PCB **21/21**，类型检查通过；一轮更早的 Runtime 搜索用例出现网络测试不稳定，最终全量运行通过。

Agent 入口把候选登记为内容寻址的 `planId`。`pcb_sdk_run {target, planId}` 重验既有计划，只读取原始缓存和记录的编辑范围，不重新执行脚本。可按原投影回读受 `OVAL`、原生通孔或镀通孔焊盘投影扩展影响的旧计划；若 `projectionOutdated: true`，应使用同一原始快照重新规划后再运行原生试验。可信本地命令返回可序列化变更集，不登记 Agent 计划。

## 12. Agent 规划、原生核对与恢复

绑定工程的普通聊天和前台任务可以加载 `pcb-sdk` 技能后调用 `pcb_sdk_run`。Agent 源码经 [PCB Python 子集解释器](../src-tauri/resources/python/Lib/site-packages/boardx/pcb_sdk_script.py) 处理：只接受白名单语句和 PCB 对象访问，不编译或执行输入源码，不开放文件、网络、进程、自由导入或 Python 对象内省。每次运行受语法、步骤、草稿、复验和输出上限约束；宿主再独立重放变更集。真实缓存验证 `+3V3` 的 `C3.1 → C2.1` 两端坐标，`DECPL-2L` 验证 §4 的脚本在受限解释器中也得到预期排序。模型端工具链与任意 Python 沙箱不是同一能力。

| 核对 | 调用与实机结果 |
| --- | --- |
| 保存语义 | `pcb_inspect {target, compareSaved: true}` 在活动板双采集前后复查 `.eprj3` 和 `.epcb2`，核对清单、板 UUID 和原生对象。实机 **9 器件、50 焊盘网络、4 走线、2 板框折线**全一致；另可核对普通通孔位置、尺寸、网络和锁定，以及支持的镀通孔焊盘铜形和孔径。有层覆盖的通孔、盲埋孔及缝合过孔不计为已核验。 |
| 原理图同步 | `pcb_inspect {target, snapshotId, compareSchematic: true}` 只读已活动的关联原理图，独立导出网表并从两侧以位号+编号检查。实机 **50/50**；缓存 PCB 不等同于当前 PCB，空网名不推定为有意 NC。 |
| 原生 DRC | `checkDrc: true` 采集详细结果；`compareDrcTo` 在相同 EDA 版本、层栈和规则下用违规对象、类型、层和测量值比较多重集，检查失败或数据不齐为 `unknown`。实机连续检查均 **42 项既有违规，新增 0**。 |
| 物理连通 | `connection` 提供两个 `{partId, padNumber}`。以焊盘报告的接触走线为端点，遍历同网、互相报告邻接的图元；在两层板可经普通通孔与受支持的镀通孔焊盘跨层。`path` 按顺序返回真实图元，另提供 `lineIds`、`viaIds` 和 `throughPadIds`；未取得路径为 `unknown`。实机在顶层 `C3.1 → C2.1 / +3V3` 核对过 4 段线；另一副本核对了 3 段顶层线、1 个通孔和 2 段底层线组成的连续路径，只移除通孔后返回 `unknown`。 |

**圆形镀通孔焊盘：**两层板的顶面器件，若 `MULTI` 焊盘有同心 `ROUND` 钻孔、镀铜、圆形或直角矩形外铜且无层覆盖，可在两面查询外铜减去开孔后的铜形。`PlacedPad.through` 和 `drill_diameter`（纳米）可供规划读取。验算只在接触铜环时建立连通，镀铜孔壁连接两层；还检查底面跨网短路、已知规则下的铜间距、以及候选过孔到焊盘的钻孔间距。嘉立创原始快照仍不提供完整离线规则，副本原生试验在写前另读实际钻孔间距规则。槽孔、偏心孔、非镀孔、单层多边形钻孔、特殊焊盘和其他层叠仍不列入此覆盖。

保存版在目标 PCB 的 `PAD_NET` 记录取得实例 ID，从归属器件的 `Footprint` 引用到 `.epcb2` 内嵌 `FOOTPRINT/PAD`，并应用器件位姿；与画布的组件焊盘和全局焊盘两路核对。画布中心和外铜尺寸按该接口的 **0.1 mil** 精度核对，圆孔直径按纳米换算核对。不支持的焊盘不计入 `checked.throughPads`。连通核对支持此类焊盘作为端点或跨层中继；路径中的中继列于 `throughPadIds`。

**H1 夹具验收：**两圆形外铜和一矩形外铜，三个圆孔均为 43.308 mil（1,100,023 nm），保存和画布 **3/3** 匹配；仅改读回的孔径为 44 mil 即检出差异。投影从 **39/50 增至 42/50**。基于真实观察生成的孔内走线报告 `COPPER_INSIDE_PAD_DRILL` 与 `CONNECTION_OPEN`，底面跨网走线报告 `COPPER_SHORT`，重叠钻孔报告 `PAD_DRILL_SPACING`。显式把夹具的原生 `Track → TH Pad` 门限 0.15200122 mm 传入离线检查时，底面 5.5 mil 铜间距报告 `COPPER_CLEARANCE`，7.5 mil 不报告。非重叠但只有 0.846 mil 钻孔间距的候选，被约 0.300 mm 的原生孔距规则在写前拒绝。

嘉立创实测器件 `ComponentPad.getConnectedPrimitives(false)` 返回 H1 上、下两面接触线，但线的 `getAdjacentPrimitives()` 不返回 H1；全局 `Pad` 对象也只有几何，没有连通接口。跨层路径要求从核实身份和几何一致的器件焊盘取得原生邻接。线侧缺失时，仅在直线端点位于已观察孔中心、中心线穿出钻孔并穿过完整铜环的情形补足反向邻接。仅处于孔中的线不能补足证据。若无法证实完整路径，副本试验不提交，并独立核对撤回。

正例经 `pcb_sdk_run {trial:true}` 在新隔离副本提交、保存、关板重开。`C2.2 → C3.2 / GND` 路径依次通过顶层、普通通孔、底层、H1.3 镀通孔焊盘和顶层线路；重开后仍是同一物理路径，保存版匹配，DRC **42→41、零新增**。未获原生连通证据的早期试验撤回并恢复相同 PCB 文件字节。源工程和用户会话未改动。证据见本机临时目录 `opencode/boardx-pcb-phase-a-8zi9Qk/` 的 `sdk-plated-pad-baseline-and-plans.json`、`sdk-plated-pad-copper-clearance.json` 和 `sdk-plated-pad-verified-on-copy.json`。

**USB‑C 镀铜槽孔：**两层板、顶面器件、无独立层覆盖且外铜为 `OVAL` 的直角 `SLOT` 可投影。画布的 `Hole` 按 `[SLOT, 短轴, 长轴]` 返回；保存封装的 `hole.width` 是长轴、`hole.height` 是短轴，`relativeAngle` 对应画布 `HoleRotation`，`padOffsetX/Y` 对应焊盘局部的孔偏移。四枚槽孔短轴均为 **31.496 mil**、长轴为 **47.244 或 59.055 mil**。原生旋转 `USBC1` 90° 后保存重开，`HoleRotation` 和局部偏移字段未变，板上槽轴由纵向转横向；两个姿态的 `checked.platedSlots` 都为 **4/4**。单独改读回的方向、偏移符号、孔长或外铜会导致 `different`。板中心和默认外铜仍以画布的 0.1 mil 精度核对；离线模型用整数纳米的圆端线段表示外铜和偏移开孔。

槽孔铜环可在两面连通，槽内查询不返回铜。真实快照的候选复验可拦截完全在孔内的走线、底面跨网短路及与槽孔重叠的钻孔。显式使用夹具规则离线复验时，距槽心同为 38 mil 的新钻孔在侧方通过、在槽端违规；底面铜距 4.4 mil 违规、7.9 mil 通过。原生试验写前按槽轴检查孔距，并为 0.1 mil 的画布中心精度留出保守余量；无重叠但只有约 8.25 mil 的孔距被原生约 0.300 mm 的规则拒绝，副本板文件未变。正例 `R1.1 → C3.2 / GND` 经 `USBC1.4` 镀铜槽孔、底层线和一枚普通过孔，保存重开后路径相同，DRC **42→41、零新增**。画布投影由 **42/50 增至 46/50**。仍不覆盖非镀孔、任意角度、异形外铜、单层钻孔、多层自定义外铜和覆铜。

证据见本机临时目录 `opencode/boardx-pcb-phase-a-8zi9Qk/` 的 `sdk-usbc-slot-rotation.json`、`sdk-usbc-slot-axis-clearance.json`、`sdk-usbc-slot-native-gap-rejection.json` 和 `sdk-usbc-slot-verified-on-copy.json`。受限 Python 可读取 `pad.slot_width` 和 `pad.slot_endpoints`，圆孔接口保持不变；旧投影计划可只读重验，原生试验要求按当前投影重规划。

**USB‑C 多边形焊盘的孔证据：**原 `USBC1` 的四个单层多边形焊盘，保存封装的孔径为 0，画布却报告约 14.17 mil。原生 Gerber 在这些位置输出实心顶铜、无底铜，PTH/NPTH 文件均无对应钻孔。隔离对照中只把 `A1B12` 的单层保存孔径设为 14 mil，画布仍报告约 14.17 mil，制造导出仍无孔；把同一焊盘的保存记录设为 `MULTI` 并指定 14 mil 圆孔后，画布才报告 14 mil，Gerber 在顶底两面有多边形铜，PTH 导出新增 0.35560 mm 钻孔。不能把单层多边形的 `getState_Hole()` 当成实际钻孔。源板上的四个焊盘继续保留为未覆盖几何。

**多边形镀通孔投影：**仅建模两层板、顶面器件、无独立层覆盖或孔偏移、圆孔完整落在简单闭合直线铜形之内的 `MULTI` 焊盘。保存版将 `PAD_NET` 引用的封装轮廓转换为板坐标，按纳米比较顶点，忽略起点和绕向；钻孔中心以画布显示的 0.1 mil 精度核对。原生路径验证只证明受支持的直角线段多边形接触。用真实观察独立复验时，孔内假连通、底面跨网短路和钻孔重叠均拒绝；显式载入夹具的 `Track → TH Pad` 铜距门限时，底面间隙 4.423 mil 违规、7.423 mil 通过。旧计划可按原投影只读重验。

正例 `R1.1 → USBC1.A1B12 / GND` 在隔离副本中以三段顶层线接触多边形镀通孔外铜，保存重开后路径和板文件版本一致，DRC **42→42，零新增**。改动读回的孔径、轮廓边或铜层均检出差异。原工程与用户会话未改动。证据见本机临时目录 `opencode/boardx-pcb-phase-a-8zi9Qk/` 的 `sdk-usbc-polygon-manufacturing-and-clearance.json`、`sdk-usbc-polygon-candidates.json` 和 `sdk-usbc-polygon-verified.json`。

**原夹具的实心单层多边形：**`pcb_inspect {target, verifyTopPolygons:true}` 在本地两层文件夹工程中读取保存记录、双读画布并用嘉立创本地制造导出核验。只接受保存记录的零孔径、同一 `PAD_NET` 和闭合轮廓与两路画布一致、顶铜具有对应实心多边形闪绘，且焊盘范围无底铜和 PTH/NPTH 钻孔证据的焊盘。无法核验的制造格式直接拒绝；常规快照保持原有保守投影。快照记录焊盘 ID、板文件和清单摘要及制造包摘要。原生试验还会复查保存版本；此证据不等于完整生产覆盖。

USBC1 的 `A1B12`、`B1A12`、`A4B9`、`B4A9` 全部通过，原夹具焊盘投影 **46/50→50/50**。`R1.1 → USBC1.A1B12 / GND` 的三段顶层线保存重开仍连通，DRC **42→42、零新增**。同网候选从另一端经普通过孔换到底层并到达焊盘投影中心，唯一硬违规是 `CONNECTION_OPEN`；顶层跨网接触报告短路，使用夹具 `Track → SMD Pad` 门限时 4 mil 违规、8 mil 通过。证据位于本机临时目录 `opencode/boardx-pcb-phase-a-8zi9Qk/` 的 `sdk-usbc-solid-top-final-verified.json`、`sdk-usbc-solid-top-independent-reopen.json` 和 `sdk-usbc-solid-top-clearance.json`。

**两层独立圆形非镀通孔（NPTH）：**嘉立创保存版 `PCB/PAD` 的 `plated:false` 与重开画布 `Metallization:false` 逐项匹配，30 mil 圆孔只进入 `Drill_NPTH_Through.DRL`（0.76200 mm），在 PTH 文件中无对应钻孔。两层分别闪绘 6、30、60 mil 圆形外形的夹具表明：直径不超过钻孔时没有残留铜；60 mil 外形在顶底各保留一圈无网络铜，孔壁不导通。支持的范围是空网、独立于器件、同心圆孔、圆形外铜且没有层覆盖的焊盘。保存版在 `checked.nonPlatedHoles` 独立计数；Python 快照 `non_plated_holes` 保存开孔及可选外铜直径，`pcb.region` 在两层均返回 `non_plated_hole`，有铜时另返回 `npth_land`。

**两层独立非镀槽孔：**支持空网、无偏移、主轴为水平或垂直、名义圆形外铜完全落在槽孔内的独立槽。保存记录的 `hole.width`/`height` 为长/短轴，画布 `SLOT` 数组为短/长轴，槽方向为焊盘角度加相对孔角。保存版与画布匹配后，候选以精确的线段扫圆检查铜接触和钻孔间距，槽壁不构成电气连通。生产隔离试验在写前和保存重开后独立核对制造包中唯一的 NPTH `G85` 切槽、工具直径及双端点，并拒绝与镀铜钻孔重叠。偏心槽、非直角槽、孔外残铜及封装 NPTH 仍不在此覆盖内。

**非镀槽孔实机验收：**嘉立创离线副本中的 MS1（竖向）和 MS2（横向）均为 **20 × 60 mil**，保存记录、关闭重开的画布和 `Drill_NPTH_Through.DRL` 三方互证：刀径 **0.508 mm**，刀具沿主轴移动 **1.016 mm**，名义总长 **1.524 mm**。改动读回方向、孔宽或镀属性均检出差异。`pcb_sdk_run {trial:true}` 按原生 `Other Spacing` **0.300 mm** 孔距规则，在写入前拒绝距横槽圆端 **8.5 mil** 的过孔，副本板文件字节不变。孔距 **17.5 mil** 的绕槽候选新增 5 段线、2 枚镀通孔，`C1.2 → U1.2 / GND` 跨层路径保存重开一致，制造核验仍为 **2/2** 槽，DRC **45→45、实际新增 0**。源工程及用户会话未改动。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-npth-slot-product-verified.json`。

**顶面封装内非镀槽孔：**对两层板的无偏移、无残铜正交槽，保存版用器件的 `Footprint` 属性、封装 `PAD` 模板和 `PAD_NET` 实例记录确定归属，用器件姿态换算孔中心和主轴。重开后按同一图元 ID 核对器件焊盘列表与全局焊盘清单；全局读数为 `ParentComponentPrimitiveId:null` 时，以器件焊盘列表证明归属。Python 保留槽孔归属，但不把开孔当作电气端子；目前禁止候选移动带此固定开孔的器件。制造钻孔只校验物理位置、刀径、走刀方向和非镀，器件归属由保存文件与画布独立证明。

**封装非镀槽实机验收：**嘉立创隔离副本在一个嵌入封装加入局部中心 `(-92, 93) mil` 的 **20 × 60 mil** `MS1`，再由编辑器移动 C2、保存并关闭重开。同一槽模板在 C1、C2、C3 上分别得到 `(720, -560)` 水平、`(767, -232)` 竖直、`(55, -11)` 水平三枚槽；保存和画布 **3/3**，制造 NPTH 文件含 **3 条**刀径 **0.508 mm** 的 `G85` 切槽，PTH 无相同切槽。原生试验按 **0.300 mm** 最小孔距，在发送任何候选写入前拒绝距 C1 槽端 **8.5 mil** 的过孔，副本板文件字节不变。源文件和用户会话未改动。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-footprint-npth-product-verified.json`。

**底面封装非镀槽实机验收：**在新隔离副本用原生接口翻转 C2 到底面，器件中心 `(860, -140) mil`、姿态 90° 和槽图元 ID 不变，封装模板及实例归属不变。将模板局部 Y 反向后旋转 90°，孔中心由 `(767, -232)` 变为 `(953, -232) mil`，主轴仍竖直，与保存重开后的两份焊盘读数相符。NPTH 文件以 **0.508 mm** 刀径记录 `X24.2062Y-6.4008G85X24.2062Y-5.3848`（mm）；原顶面位置的切槽已消失，PTH 无对应切槽。距镜像后槽端 **8.5 mil** 的过孔按 **0.300 mm** 原生规则被写前拒绝，副本板文件和工程清单逐字节不变。Python 将底面槽保留为归属已知的固定开孔，不投影底面器件铜形或庭院。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-bottom-npth-product-verified.json`。

**底面直角矩形贴片焊盘：**按保存版 `Footprint` 与 `PAD_NET` 实例还原局部 Y 镜像、四分之一圈旋转后的矩形。比较器件和全局焊盘两份读数，按画布 0.1 mil 精度核对中心及尺寸；隔离试验写前和保存重开后，以保存几何核对底层 Gerber 的唯一矩形闪绘，排除重叠钻孔。Gerber 不携带网络身份，网络由 `PAD_NET`、画布和原生 PCB 网表分别核对。Python 只投影无孔、无特殊铜的直角矩形；底面器件保持固定。产品写前核对默认 `Safe Spacing` 的 Bottom `Track / SMD Pad` 规则（没有 Bottom 表时采用参考层表），再计算走线边到异网矩形的距离；区域覆盖或无法验证规则时不写副本。

**C2 底层铜实机验收：**复用翻面夹具，C2 局部两枚焊盘中心均在镜像轴上。按保存模板和 90° 姿态算得 C2.1 / `+3V3` 在 `(860, -167.56) mil`，C2.2 / `GND` 在 `(860, -112.44) mil`，画布分别为 -167.6、-112.4 mil；底层 Gerber 在对应坐标闪绘 **0.9 × 0.8 mm** 矩形，2/2 一致。穿过 C2.1 的 GND 候选被 Python 报为跨网短路；未接触 C2.1 的另一候选距铜边 **134925 nm**，小于原生 **152002 nm**，产品返回 `trialWriteAttempted: false`，副本板和清单字节不变。正例用 2 段底层线、1 枚通孔和 3 段顶层线连通 `C2.2 → C1.2 / GND`，保存重开保持路径和底层闪绘，DRC **43→42，新增 0**。独立复核 Gerber、保存文件、网表及提交回执，源工程和用户会话未改动。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-bottom-pad-product-verified.json`。

**底面长圆贴片焊盘：**使用嘉立创 `OVAL` 的直边与半圆端形状。保存与画布沿用底层矩形的姿态、归属及网络核对；制造包必须有相同位置、尺寸和方向的 `O`（长圆）闪绘。Python 用线段扫圆核验接触，产品按走线中心线到焊盘轴线的距离减两者半径计算跨网铜距。矩形外接框的圆角空白不计入铜形。当前范围是无孔、无特殊铜、主轴正交的长圆焊盘。

**底面长圆贴片焊盘实机验收：**在已翻面夹具的隔离副本中把 C2 的共享封装焊盘改为 `OVAL 24 × 48 mil`，将 C2 移至 X=870 mil 后保存关闭。重开后 C2.1 / `+3V3` 与 C2.2 / `GND` 的保存、画布与网表一致，底层 Gerber 在两个中心闪绘 **1.2192 × 0.6096 mm** 水平长圆。只进入外接矩形空角的走线在规划复核中报 `CONNECTION_OPEN`。产品入口把距 C2.1 圆端 **83307 nm** 的跨网候选按 **152002 nm** 原生规则写前拒绝，副本板和清单字节不变。正例走线止于 `(847, -112.4) mil`，接触长圆端且未延至焊盘中心；经 5 段走线、1 枚镀通孔连通 `C2.2 → C1.2 / GND`，保存重开路径与底层闪绘一致，DRC **43→42，新增 0**。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-bottom-oval-product-verified.json`。

**封装内嵌圆头铜线：**从嵌入的封装 `LINE` 和器件实例映射归属；底面局部 Y 镜像后再旋转和平移，并交换铜层。画布核对封装 UUID、图元 ID、网络、线宽和世界坐标；Gerber 按正确铜层的圆形孔径和唯一线段绘制核对铜轮廓。规划沿用直线铜形；隔离试验在发出修改前按原生 `Track / Track` 默认规则比较两中心线距离减两线半宽。当前范围为显式有网、正交、无钻孔相交的封装直线；需要可确认的默认规则且无区域覆盖。试验保持原器件姿态，只允许新增走线以及与全部封装铜线同网络的通孔。

**封装内嵌圆头铜线实机验收：**C2 共享封装 `868adda1280d3077` 的 `e7f3 / GND` 在底面变换为 `(815, -112.5) → (855, -112.5) mil`。保存和独立重开画布确认 C2 归属、网络和端点，原生网表核对 C2.2 与 C1.2 同网；底层 Gerber 两次均以 **0.381 mm** 圆形孔径绘制该段。正例止于 `(810, -112.5) mil`，只接触内嵌线端，无直接焊盘接触。`C2.2 → C1.2 / GND` 经内嵌铜线、5 段新增线、1 枚镀通孔连通，重开仍为同一路径，DRC **45→44，新增 0**。跨网接触在规划复验中报告 `COPPER_SHORT`；未接触的跨网候选实测 **88900 nm** 小于原生 **101999 nm**，产品返回 `trialWriteAttempted: false`，板与清单字节未改。嘉立创保存时可能省略无网槽孔绑定的记录体；只有保存与画布均核对为无网封装非镀槽孔时才接受。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-embedded-line-product-verified.json` 和 `sdk-embedded-line-independent-reopen.json`。

**封装内嵌实心填充实机验收：**在嘉立创离线副本中以 `FILL / SOLID` 定义封装 `868adda1280d3077` 的矩形 `e7f2 / GND`。`pcb_Primitive.findPrimitives` 核对 C2 归属、底层、网络及画布包围盒；`pcb_SelectControl.getSelectedPrimitives` 能读出世界坐标处的实际轮廓，`pcb_PrimitiveFill.get/getAll` 没有枚举这个子图元。局部 Y 镜像和 90° 旋转后，保存记录、画布轮廓和底层 Gerber 区域对齐：`[815, 855] × [-120, -105] mil`，即 **1.016 × 0.381 mm**。实机正例止于 `(815.5, -112.5) mil`，通过填充、5 段走线及 1 个镀通孔连通 `C2.2 → C1.2 / GND`；重开后由 Gerber 和镀通孔钻孔独立核对八个铜接合处，原生 GND 飞线 **13→12**（填充端点的飞线消失），DRC **44→43，新增 0**。`+3V3` 负例距 Gerber 铜边 **88900 nm**，原生含 0.2 mil 描边的包围盒给出保守下界 **86360 nm**，均低于默认 `Track / Fill Region/Teardrop` 的 **152002 nm**。隔离试验驱动在调用写入前拒绝，副本板与清单字节不变。该验收使用独立试验驱动；`pcb_sdk_run {trial:true}` 仍对这种填充拒绝写入，待接入制造核验、规划几何和连通复核。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-solid-footprint-fill-native-acceptance.json`。

**封装内嵌矩形填充产品验收：**`pcb_inspect {verifyFootprintFills:true}` 在无选区的活动两层文件夹工程核对保存记录、实例网络与轮廓、Gerber 实心区域与钻孔，并将证据绑定到板文件和清单修订。Python 将无描边的实铜矩形纳入规划，并固定其所属器件。`pcb_sdk_run {trial:true}` 要求最新证据，并在隔离副本按原生 `Track / Fill Region/Teardrop` 及较保守的包围盒写前核对；使用真实矩形与受支持的底层焊盘、同网走线核对铜接触。正例返回 `verified_on_copy`，保存重开路径经过 C2 底层填充、5 段新增走线和 1 枚镀通孔，DRC **44→43，新增 0**；负例以原生 **152002 nm** 规则拒绝 **86360 nm** 包围盒间距（Gerber **88900 nm**），`trialWriteAttempted: false`，副本板和清单字节未变。只支持有明确网络、无桥接、无孔相交、单轮廓的正交实心矩形；试验只新增正交走线和受约束的普通通孔。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-solid-fill-product-verified.json`。

**网络专用与区域安全间距产品验收：**同一 GND 候选接近 C2.1 / `+3V3`，实际底层铜边距离 **1060351 nm**。默认 `copperThickness1oz` 的 `Track / SMD Pad` 为 **152002 nm**，`pcb_sdk_run {trial:true}` 返回 `verified_on_copy`，保存重开仍连通，DRC **43→42，新增 0**。仅在 GND 绑定 `BX_Fixture_1p15`，或仅在底层矩形区域 `BX_Fixture_Region` 绑定该规则时，产品分别记录 `source: net` 与 `source: region`，要求 **1150001 nm**（原生规则值按纳米向上取整），两组均在发写入前拒绝，`trialWriteAttempted: false`，各自副本全部 **5 个文件**与试验源 SHA-256 一致。原生 DRC 在另建副本上复现相同规则；把命名规则绑定在焊盘的 `+3V3` 网络上也会触发该原生违规。区域按图元 ID、名称、铜层和正交矩形轮廓对应，边界相交时保守取更大间距。这组对照只验收底层直线对受支持贴片焊盘的单网与区域间距。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-rule-override-product-verified.json`。

**网络类与网络对矩阵安全间距产品验收：**底层 `Track / SMD Pad` 的写前核对读取类规则和成员自身规则，把矩阵端点按原生 `net`／`netClass` 类型展开后双向匹配实际网络，并在回执标明类名或原生两端选择器。原生 DRC 定标：默认规则下目标线段无安全间距违规；`BX_Power` 类、`+3V3 / GND` 网络对及 `BX_Power / BX_Ground` 类对均报 `BX_Matrix_1p15`。同一候选在新的默认产品副本按 **152002 nm** 放行并返回 `verified_on_copy`，保存重开连通且修订一致，DRC **43→42，新增 0**；三组负例均因实测铜距 **1060351 nm** 小于规则 **1150001 nm** 被写前拒绝，`trialWriteAttempted: false`，各副本 5 个文件 SHA-256 均与试验源一致。这组对照不区分规则冲突的优先级。等长组选择器、不明确的身份与其他未经核验的原生规则组合继续受保护。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-rule-matrix-native.json`、`sdk-rule-matrix-product-verified.json`。

**网络类与精确网络对的冲突优先级：**在相同的 GND 底层走线与 C2.1（`+3V3`）贴片焊盘间距 **1060351 nm** 上，交换两条规则的阈值；类 1350000 nm／网络对 1150001 nm、类 1150001 nm／网络对 1350000 nm 的原生 DRC 和 `pcb_sdk_run {trial:true}` 均选 `BX_Pair_Spacing`。两个产品负例均在写前拒绝（`trialWriteAttempted: false`），各副本的 5 个文件 SHA-256 与试验源一致。类保持 1350000 nm、网络对降到 850001 nm 时，原生 DRC 对此铜对没有安全间距违规。产品仅在命中唯一 `net / net` 精确网络对、一侧的类与成员引用同一规则、另一侧无独立覆盖、且没有区域竞争时采用这一优先级；其他已识别组合仍保守取较严阈值。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-rule-priority-native.json` 和 `sdk-rule-priority-product-verified.json`。

**矩形区域与精确网络对的冲突优先级：**在 GND 底层走线与 C2.1（`+3V3`）贴片焊盘的同一铜对上交换阈值：区域 1350000 nm／网络对 1150001 nm、区域 1150001 nm／网络对 1350000 nm，原生 DRC 和 `pcb_sdk_run {trial:true}` 均选择矩形区域 `BX_Copper_Region` 的 `BX_Region_Spacing`。产品两组均因铜距 1060351 nm 小于区域阈值写前拒绝（`trialWriteAttempted: false`）；拒绝副本各 5 个文件的 SHA-256 与试验源一致。区域降至 850001 nm、网络对仍为 1350000 nm 时，原生 DRC 无该铜对的安全间距违规。产品仅在一个已核验正交区域完整包含走线线段和焊盘实铜的包围盒、一个精确 `net / net` 网络对命中且没有单网或网络类覆盖时采用区域优先；相交、贴边、重叠或其他组合保守取较严阈值。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-region-pair-native.json` 和 `sdk-region-pair-product-verified.json`。

**底层走线与异网普通通孔的安全间距：**两个独立离线夹具只改变原生下三角矩阵里的 `Via / Track` 单元格。GND 底层线与 `+3V3` 通孔的铜边距为 **764540 nm**；`BX_Track_Via_Spacing` 取 **499999 nm** 时无该铜对间距违规，取 **1000001 nm** 时原生 DRC 命中该精确网络对规则。写前按圆形通孔外铜和圆端直线测距，使用底层矩阵、默认规则和适用绑定；未定标的竞争规则取最大间距，沿用贴片焊盘专属优先级的范围不扩展。原生证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-track-via-pair-native.json`。

产品负例使用完整 GND 路径，同一通孔到竖直段更近，为 **444500 nm**。`pcb_sdk_run` 按 **1000001 nm** 的精确网络对规则写前拒绝，结构化回执指向该通孔及竖直段，`trialWriteAttempted: false`，副本 5 个文件的 SHA-256 与源一致，见同目录 `sdk-track-via-pair-product-high-receipt.json`。约 0.4 mm 的完整路径正例在嘉立创打开或激活隔离工程时中止，未取得产品写入或保存重开回执。

**完整路径正例补验：**在全新离线源副本只读确认目标已激活、原生命令空间可用并读回 **0.3999992 mm**；第一次产品副本在写前因 `command-space-missing` 中止，5 个文件哈希不变。同一计划随后在另一新副本 `boardx-pcb-trial-uU3Is9` 返回 `verified_on_copy`，选中 **400000 nm** 的精确网络对规则。保存重开版匹配，C2.2 → C1.2 的 GND 路径经过新增的 15/30 mil 普通通孔，5 段线和通孔逐项匹配候选，原生 DRC **44→43、零新增**；5 个文件的 SHA-256 与可发布凭证一致，源工程未变化。证据见同目录 `sdk-track-via-pair-product-lowFullRoute-independent-proof.json`。

**普通通孔与底层异网贴片焊盘的安全间距：**两个独立离线夹具只改变原生下三角矩阵的 `Via / SMD Pad` 单元格。`(805, -167.6) mil` 的 GND 普通通孔与 C2.1 长圆焊盘（`+3V3`）的外铜间距约 **660400 nm**；`BX_Via_Pad_Spacing` 在 **400000 nm** 时无该铜对违规，在 **1000001 nm** 时命中。提交前对候选普通通孔用外铜圆与已核验的底层矩形／长圆贴片焊盘测距，核对底层默认及适用绑定；未定标的竞争规则保守取较严值。证据见同目录 `sdk-via-pad-pair-native.json`。

**通孔与贴片焊盘的产品试验：**`pcb_sdk_run` 按 **1000001 nm** 的精确网络对规则拒绝铜距 **660400 nm** 的候选，回执 `spacingViolation` 指向 `draft-via-1` 及 C2.1，`trialWriteAttempted: false`，副本 5 个文件 SHA-256 与源一致。相同候选在 **400000 nm** 下返回 `verified_on_copy`：保存重开版本匹配，C2.2 → C1.2 的 GND 路径经过新增 15/30 mil 通孔，5 段线和通孔逐项符合计划，原生 DRC **43→42、零新增**；源文件不变，副本 5 个文件摘要与发布凭证匹配。产品回执与副本内的 `trial-receipt.json` 一致，后台驱动取消后用现有文件离线复核。证据见同目录 `sdk-via-pad-pair-product-evidence.json`。

**矩形线宽区域：**嘉立创原生回读 `BX_Track_Region` 绑定 `BX_Regional_Track`，最小线宽为 8 mil。原生 `Track Error` 命中完全在区域内的 5 mil 探针；区域内 10 mil、区域外 5 mil 及本次跨边界 5 mil 探针均未报告线宽违规。产品核对原生区域 ID、名称、底层、正交轮廓和规则字段，仅接入只绑定 `Track` 的约束区域；对走线实铜包围盒相交的线段同时检查网络和区域宽度范围，边界相交保守检查。5 mil 产品负例返回 `widthViolation`（127000 nm < 203200 nm、区域 ID 和可能相交的线段），`trialWriteAttempted: false`，拒绝副本 5 个文件的 SHA-256 与试验源一致。10 mil 候选通过写前检查；产品调用超时并保留 `trial_incomplete`，关闭后从副本板文件读出全部五个线段和一枚通孔。该区域没有间距、通孔尺寸或孔距绑定，继续使用相应已核验的默认或网络规则。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-track-region-native.json` 及 `sdk-track-region-product-evidence.json`。

**矩形线宽正例超时后的只读复验：**在不重发原写入的情况下重开同一 10 mil 试验副本，保存版与画布匹配，C2.2 至 C1.2 的 GND 铜路径连通，原生 DRC **43→42，新增 0**。源和副本的板及清单 SHA-256 在只读复验前后不变。补充证据见 `sdk-track-region-product-inside10-reconciled.json`；原 `trial_incomplete` 回执保留，未取得 `verified_on_copy` 产品回执。

**矩形通孔尺寸区域：**嘉立创底层正交矩形 `BX_Via_Region` 只绑定 `Via Size`，规则 `BX_Regional_Via` 的孔径和外径下限分别为 **18 mil（457200 nm）**、**32 mil（812800 nm）**。原生 DRC 对区域内 15/30 mil 报该规则；区域内 20/36 mil 与区域外 15/30 mil 无尺寸违规，区域外 5/12 mil 命中全板 `viaSize`。产品核对区域身份、层和轮廓，对铜环包围盒可能相交的普通通孔同时检查网络与区域孔径、外径上下限；区域边界相交保守检查。15/30 mil 产品负例返回 `viaSizeViolation`、`trialWriteAttempted: false`，拒绝副本的 5 个文件 SHA-256 与源一致。20/36 mil 正例落盘一枚普通通孔和全部五段计划走线，独立只读重开后保存版与画布匹配，C2.2 → C1.2 的 GND 路径经过该通孔，DRC 43→42、零新增；产品第一次试验因嘉立创命令空间未就绪保留 `trial_incomplete`。该区域不改变线宽、铜间距或孔距绑定。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-via-region-product-evidence.json`。

**通孔尺寸正例的新副本产品回执：**同一计划在维护前已于全新副本 `boardx-pcb-trial-V37gBU` 返回 `verified_on_copy`。回执选中 `BX_Regional_Via`（18/32 mil 下限），原生命令组已提交，保存版和重开版本匹配；C2.2 → C1.2 的 GND 路径经过新增的 20/36 mil 普通通孔，DRC 43→42、零新增。独立文件复算确认 5 段走线和 1 枚通孔匹配计划、5 个文件的 SHA-256 与发布凭证一致。首份 `trial_incomplete` 回执及另外两次写前中止的回执均保留。参见上述证据的 `replay` 条目。

**矩形孔距区域：**嘉立创底层正交矩形 `BX_Hole_Region` 只绑定 `Other Spacing`，且 `BX_Regional_Holes` 相对默认规则只调整 `hole2Hole`，下限 **30 mil（762000 nm）**。原生 DRC 对区内和跨边界的 **20 mil** 孔边距命中区域规则；区内 **39 mil**、区外 **20 mil** 无孔距违规，区外 **10 mil** 命中默认 `otherClearance`（约 11.811 mil）。产品对普通通孔候选检查现有钻孔及同一候选的其他钻孔；两个钻孔及之间的包围盒可能与已核验区域相交时，保守取默认和匹配区域中的最大下限。其他字段或区域轮廓无法核验时拒绝试验。原生证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-hole-region-native.json`。

孔距负例使用已在默认规则下通过的同一候选：普通通孔到 C1 的非镀槽原生边距为 **17.5 mil**，SDK 保守下界 **444499 nm**。`pcb_sdk_run` 返回 `holeSpacingViolation`（`BX_Regional_Holes`、区域及两孔 ID）和 `trialWriteAttempted: false`；拒绝副本的 5 个文件 SHA-256 与源一致。

孔距正例把通孔移动到 `(775, -650) mil`。副本新增 5 段走线和一枚 15/30 mil 普通通孔，逐项匹配计划，原有线段及通孔未变。独立只读重开后保存版与画布匹配，C2.2 → C1.2 的 GND 路径经过该通孔，原生 DRC 43→42、零新增。板文件及清单哈希在只读复验前后不变。保留原 `trial_incomplete` 回执；证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-hole-region-product-evidence.json`。

**孔距正例的新副本产品回执：**同一 `planId` 在全新副本返回 `verified_on_copy`，回执选中 `BX_Regional_Holes`（762000 nm），记录原生组已提交、保存版与重开版本匹配、C2.2 → C1.2 经新增通孔连通，DRC 43→42、零新增。独立复算确认该副本的 5 个文件 SHA-256 与 `artifactId` 绑定的清单逐项一致，并核对了实际写入的走线和通孔。原试验回执与副本保留，未重发原试验写入。证据追加到上述 `sdk-hole-region-product-evidence.json` 的 `replay` 条目。

**固定实心覆铜与避空：**在两层本地副本上用嘉立创建立一个 GND 覆铜边框和一条只禁覆铜的区域。重铺后 `PCB/POURED` 和重开画布按子岛 ID 匹配 **2/2**。两者的覆铜结果坐标单位都是 10 mil；边框和区域定义仍用 mil。顶层 Gerber 有两条独立 `G36/G37` 填充轮廓，并各自使用 **8 mil（0.2032 mm）** 的圆孔径描边；底层没有对应覆铜。计入描边后两岛之间的净避空为 **80.2 mil**。SDK 按填充结果和真实描边建模，每个岛是单独的铜图元。

`pcb_inspect {target, verifyPouredCopper:true}` 将三方证据绑定到板与清单版本；普通快照不会据覆铜边框推定铜。用 `pcb_sdk_run` 复验 `C1.2 → C2.2 / GND`：两段走线经同岛接触，候选无硬违规；终点落在避空或另一同网岛均只报告 `CONNECTION_OPEN`。对照移除制造证据后，正例也报告开路。按夹具 `Track → Copper/Plane Zone` **0.254 mm** 规则检查：顶层 **6 mil** 报告 `COPPER_CLEARANCE`，**12 mil** 通过；同一位置的底层线不与该覆铜比较。证据见本机临时目录 `opencode/boardx-pcb-phase-a-8zi9Qk/` 下 `sdk-pour-channel-evidence.json`、`sdk-pour-candidates.json` 和 `sdk-pour-clearance.json`。此范围只覆盖制造核验的简单直线实心铜岛；圆角的封闭避空、网格铜、复杂 Gerber 和重铺后的原生路径验收仍未覆盖。

**覆铜实时回执：**在同一份隔离夹具的受控离线会话中，经正式工程定位和默认时限执行 `pcb_inspect {target, verifyPouredCopper:true}`，实时完成首读画布、Gerber 导出、复读画布三段，分别用时 4.534、4.993、6.067 秒。三次调用回读同一 EDA 会话 ID，两次完整画布 SHA-256 相同；保存版 `checked.poured` 为 **2/2**，刚导出的制造包确认两枚铜岛及各自的 0.2032 mm 描边。复核了实际 ZIP、快照及回执摘要，板文件与清单字节未变。之前在制造导出调用中观察到 35 秒超时，单独探测还在工程就绪和 PCB 激活阶段观察到超时；成功复跑不需要调整原时限，未确认统一根因。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-pour-live-tool-default.json`。

**重铺后铜路径实机验收：**在该夹具的新隔离副本中，原生试验驱动按已登记候选 `ee2c8293561f758b6f023b7dc1262462ae23f6f81e03cf585ab12f528cf1c9f6` 写入九段 6 mil 顶层 GND 线，仅重铺、保存各一次。独立回读结合原生焊盘和走线邻接、保存记录及新 Gerber，核对 `C1.2 → 三段走线 → 左侧铜岛 → 六段走线 → C2.2`。从回读模型移除此覆铜时仍报开路。重铺重新分配两岛的 ID，轮廓和 **80.2 mil** 铜间避空不变。原生 DRC **44→42→42**，按图元 ID 比较新增 1、移除 3；右侧孤岛新增的 `No Connection` 是同一父覆铜、层、网络、轮廓与位置下的既有告警。按上述几何身份独立核对则新增 0、移除 2（左岛和 C2.2 的失连）。保存后关闭，在另一会话只读重开，板文件版本、画布物理摘要、邻接、两份新 Gerber 的铜岛和九段线、DRC 差异均一致。源夹具及用户会话未改动。证据索引 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-pour-rebuild-complete.json` 指向两份回执、两个 Gerber 包和 `independent-drc.json`。本次使用独立试验驱动；产品 `pcb_sdk_run {trial:true}` 尚未接入自动重铺或新旧铜岛身份对照。

**产品隔离重铺试验：**`pcb_sdk_run {target, planId, trial:true}` 对已核验的两层矩形实心覆铜，允许只新增水平或垂直走线并指定必需端点。副本原生命令组中创建走线、重铺一次；复核走线尺寸、图元与逻辑网表，要求重铺后全部铜岛按父覆铜、层、网络、轮廓一一匹配，制造包同时核验描边和无重叠钻孔。连通证据包括原生焊盘、直线邻接及直线与已核验铜岛的接触；不同铜岛不直接连边。DRC 只有已匹配的孤岛 `No Connection` 且位置相同时才按旧 ID 对照，原始差异保留。保存后重开再导出核验制造包，并重新核对铜路径与 DRC；证据不完整或重铺几何变化时拒绝认证。对同一候选实际返回 `verified_on_copy`：九段线落盘，见证路径经八段线和一枚铜岛；重开保存版匹配，两岛制造复核为 2/2，避空仍为 80.2 mil；DRC 44→42，实际新增 0、移除 2。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-pour-product-verified.json`。源夹具和用户会话不变，活动原板不提交。

新铜接触开孔报告 `COPPER_NPTH_OVERLAP`，钻孔重叠或不足报告 `NPTH_DRILL_SPACING`。跨层同网走线终止于同一孔中心，仍报告 `CONNECTION_OPEN`；已经与开孔相交的旧铜不作为已证明的物理路径。按夹具 `hole2Hole≈0.300 mm` 复验，8.5 mil 边缘间距违规、17.5 mil 通过；8.5 mil 的原生试验在发写入前拒绝，副本字节未变。绕孔经两枚真正的镀通过孔连接 `C1.2 → U1.2 / GND`，保存重开后路径匹配，NPTH 对照仍为 **2/2**，DRC **42→42、零新增**。证据见本机临时目录 `opencode/boardx-pcb-phase-a-8zi9Qk/` 的 `sdk-npth-manufacturing.json`、`sdk-npth-explicit-spacing.json`、`sdk-npth-native-gap-rejected.json` 和 `sdk-npth-bypass-trial.json`。

现有 `pcb_operations` 写入通过 [SQLite 账本](../apps/pi-runtime/src/pcb-write-journal.ts) 在发送前登记全局工程级待完成操作。明确传相同 `operationId` 和同一请求可回读原回执；同 ID 不同请求拒绝。发生不明结果时写入保护持续跨进程。隔离工程实测 CLI 超时后器件移动迟到执行：重开账本拒绝后续写入；`pcb_history/reconcile` 从原会话取得终止回执并独立核对活动对象与保存版后恢复，重试同 ID 只回读同一结果。会话列表确认原会话缺失时，返回 `recoveryState: original_session_unavailable` 并保留待核对状态；打开同一工程的新会话也不能替代原会话的终止回执。没有终止回执，或保存证据不一致时继续阻止写入。该恢复只验证已发生的动作，不把未知草稿状态转成写入许可。

**原会话关闭后的实机验收：**在新的 `.eprj3` 隔离副本里，经 `pcb_operations` 实际将 C1 从 628 移至 629 mil。试验驱动独立保存 EDA 返回的成功回执，故意不交给 Boardx，再关闭原 EDA 会话及 SQLite 连接。重开工程时会话 ID 已改变，`.epcb2` 与画布仍匹配，C1 仍在 629 mil；重开 SQLite 后原操作保持 `reconcile_required`，`pcb_history/reconcile` 在新会话开板前后都报告 `original_session_unavailable`。重复原请求只返回账本中的待核对回执，新的操作 ID 被拒绝，原生命令总计只发送一次。源工程和用户会话未变。证据保存在本机临时目录 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-original-session-loss-full-evidence.json`。本试验验证保留未决状态和防重发，未验证原会话丢失后解除写入保护。

**显式解除写入暂停：**支持已失去原 EDA 会话的未决 `moveComponent`、`placeComponent` 和直线 `route`。调用 `pcb_history {action:"inspect_recovery", operationId}` 可只读获取目标板、原请求、当前器件姿态、放置身份或走线逐段匹配、保存版核对及 `recoveryEvidence.evidenceId`。走线按网络、铜层、线宽和双向端点匹配，返回每段的匹配 ID 或 `null`。匹配只说明当前有同样的线段，不证明由原操作创建；未匹配也不等于没有被拆段或合并的同形铜。歧义保持暂停。只有当前会话和原会话身份可辨、板级原生观察可用、支持的保存项目均匹配且草稿状态为 `clean` 或已识别的 `unmarked` 才出具证据。`resolve_recovery` 要求同一操作和证据 ID，还必须通过 Boardx 确认对话选择“接受当前状态并解除暂停”；Agent 参数不能代替选择。确认后重新采集并比对绑定的当前会话、画布、磁盘和账本记录。变化、不匹配、原会话未结束或用户拒绝均保持暂停。接受时只将该记录写为 `resolved_by_user`，保留旧回执与证据，`originalOutcome` 仍为 `unknown`；重复原操作仍不重发。此操作不写 EDA、不补做未执行的操作、不解除其他写入条件、不启用 `pcb_apply`。

**多段走线部分落盘实机验收：**通过 `pcb_operations` 在嘉立创隔离副本发送三段 GND 走线。试验夹具让首段原生保存后在第二次创建前注入失败，截留返回结果并关闭原会话；没有修改产品的走线写入代码。新会话的保存版和画布一致，线段总数 **4→5**，原请求只匹配首段 `0a177bfd1a45ece6`；`reconcile` 确认原会话不可用，新写入仍暂停。使用真实 Boardx 提问事件和模拟客户端选择，错误证据 ID 与拒绝均保持暂停；显式接受并再次只读取证后，SQLite 记录 `resolved_by_user`、`originalOutcome: unknown`。重开 SQLite 后重复原 ID 仍只返回账本回执；新 ID 可登记，未向 EDA 发送测试写入。原请求发出 **1 次**，恢复阶段 **0 次原生写入**，夹具文件和清单在恢复期间字节不变，源板和用户会话未变。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-partial-route-recovery-verified.json`。

**器件放置的恢复证据：**`placeComponent` 每次只处理单个器件。原会话关闭后，要求请求姿态（坐标、铜层、角度）唯一匹配活动画布中的器件；画布器件与库 UUID 必须匹配原请求，画布器件与封装 UUID 必须匹配同一图元 ID 的 `.epcb2` 属性。无唯一匹配、器件或封装不符、保存版不一致时继续暂停。匹配只证明当前保存状态，不证明原命令结果。用户显式接受后既不重发原请求，也不自动补做后续放置。

**放置序列部分落盘实机验收：**嘉立创离线隔离副本通过 `pcb_operations` 放置首件 R0603。试验驱动在首件原生保存后、操作回读前注入失败，截留回执；第二次独立放置被未决账本拦截。关闭原会话后用新会话核验：器件 **9→10**、焊盘 **50→52**；唯一新增 R3（`0f2213314ac1aa97`）在 `(1040, -335) mil`、顶层、90°，器件和封装 UUID 在保存版与画布一致。通过真实 Boardx 提问事件提交模拟选择，拒绝保持暂停，显式接受后重取证并保存 `resolved_by_user`、`originalOutcome: unknown`。重开 SQLite 后旧 ID 只回读同一回执，新 ID 可登记，未执行第二次放置。原请求发送 **1 次**、恢复期间 EDA 写入 **0 次**，源工程、用户会话和恢复期副本文件未变。独立校验磁盘摘要及 SQLite 回执，证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-partial-placement-recovery-verified.json`。

嘉立创隔离夹具用同一个未决操作及独立账本副本验证：只读读出 C1 位于 `(629, -467) mil`、保存版与画布匹配；错误证据拒绝，拒绝确认保持暂停，接受并复查后账本持久保存 `resolved_by_user`，新操作可登记，恢复过程中 **0 次原生写入**。正式工程定位逻辑实测在板文件未变的情况下仍拒绝重开前的会话证据，新证据才可确认。试验通过 Boardx 提问事件与回答校验链路提交模拟选择，未实测桌面点击。原板、副本文件、原始账本和用户会话均未变。

**隔离原生试验入口：**Agent 可通过 `pcb_sdk_run {target, planId, trial:true}` 触发；操作者也可运行 `npm --silent --prefix apps/pi-runtime run pcb_sdk_trial -- <workspace> <manifest.eprj3> <projectUuid> <pcbUuid> <planId>`。入口在 `%LOCALAPPDATA%\Temp\opencode` 下复制工程文件并校验源工程不变，只在新建且归属经核验的 `OFFLINE + headless` CLI 会话中写入试验副本。只接受无本地硬违规、范围受限的顶层直角移动和双面直线，或两层板普通通孔与走线。复核实际焊盘、指定图元、未修改对象、必需端点连通、完整 DRC 差异、保存版语义及关闭重开一致。该入口不针对原工程下发写入，并返回 `readyForWrite: false`。所有副本与试验/失败回执保留在临时目录供检查。

**实机试验：**本地命令和 Agent 工具（使用独立核验的夹具路径）均用第 8 节工程副本移动 C1 1 mil，并添加 C3.2→C2.2 的 GND 直线。保存对照核验 9 个器件、50 个焊盘网络、5 段直线和 2 条板框路径，重开后保存修订一致；原生邻接证实新线连接两个 GND 焊盘，DRC 从 42 项降到 41 项且无新增。源 `.eprj3`、`.epcb2` 文件哈希和用户会话均未变，临时会话均已关闭。启动与激活可重试读回探测，不重发原生修改。`trialWriteAttempted` 标记副本是否已进入写入步骤，失败时保留副本和回执。

**命令组和规则：**首轮试验写前按原生网络规则和铜层读取线宽上下限；当时尚未核验区域覆盖。嘉立创详细 DRC 在夹具上没有报告 1 mil 走线的宽度问题，独立规则检查依照 `copperThickness1oz` 的 5–100 mil 范围在写入前拒绝；10 mil 走线通过前置检查。副本使用原生命令组，先独立核对草稿和 DRC，再提交、保存，提交后重新核对 DRC 和几何。故意新增一条导致原生 `No Connection` 的走线，检查失败后撤回；画布恢复、保存版语义一致、`.epcb2` SHA-256 与基线一致。写入或提交没有可信返回时不重发，也不自动撤回尚可能运行的原生调用。回执以 `nativeCommandGroup.status` 和 `rollbackVerified` 区分提交和经核实的撤回。

直接图元写入在原生调用内检查目标板已活动、草稿为 `clean` 或已识别版本的 `unmarked`；模拟用例验证有草稿、不活动或检查后切走目标板时，不主动切页、不改对象或保存。**生产提交的隔离缺口已复现：**试验副本中，客户端 A 开启命令组并移动 C1，独立 CLI 客户端 B 在同一 EDA 会话另行移动 R1；A 撤回时两次移动均被撤回。现有命令组按活动文档收集操作，不能作为 Boardx 独占的提交事务。需要可证明的独占编辑边界，才能用命令组对用户活动板回滚。部分写入和 EDA 会话丢失后的自动恢复也仍待验收。当前嘉立创投影不能宣告完整铜形、规则或可提交基线；`pcb_apply` 仍不注册。

**独占编辑验收条件：**A 提交或回滚期间，第二个原生客户端的编辑必须被编辑器拒绝、排到事务结束之后，或者作为独立事务保存且不会被 A 的提交或撤销卷入。Boardx 自己的 SQLite 写入排队不能限制其他原生客户端；会话 ID、无头窗口、活动板检查和命令组 ID 也不代表取得编辑所有权。受支持的嘉立创文档、编辑器、工程和窗口 API 中，目前只见命令组及历史撤销接口，未找到文档级独占编辑接口。

**单次 CLI 调用的实机反例：**隔离 `.eprj3` 副本中，A 把开启命令组、移动 C1 和提交或回滚放在同一次 `invoke`。在 A 尚未结束且命令组仍打开时，B 用独立 CLI 进程在同一会话把 R1 从 195 移到 197 mil。提交分支把两次修改一并落盘，单次撤销 A 的组又撤销了 B 的修改；回滚分支同样撤销了两次修改。源工程哈希和用户会话不变；副本恢复后重开，保存版与画布匹配。证据见本机临时目录 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-single-invoke-isolation-negative.json`。把整组写入合并到单次调用也不能解决隔离缺口，`pcb_apply` 保持未注册。

**严格协作和图层锁复验（嘉立创 4.1.140.8cc86230，OFFLINE）：**已安装版本的 CLI API 文档未列出文档独占或按预期版本提交的接口。`save()` 不接收版本，`commitCommandGroup(groupId)` 只接收命令组 ID。隔离副本调用 `modifyProjectCollaborationMode(..., STRICT)` 返回 `false`，前后未读到协作模式；此结果仅适用于本地离线工程。A 锁定顶层，原生回读为 `locked: true`。在 A 核对基线后，独立 CLI 进程 B 在同一窗口把 R1 从 195 移到 197 mil，返回 `saved: true`，画布和磁盘均确认修改生效。试验驱动发现保存版摘要变化，在发出候选写入前拒绝执行；拒绝来自驱动的复查，图层锁没有拦截 B，也不能消除最终复查之后的并发窗口。

**两个编辑器会话的复验：**两个可见窗口可同时打开同一路径。A 核对 R1=197 mil 后，B 将其写到 199 mil；A 连续五次回读仍为 197 mil。用产品的离线会话重新打开后，保存版与画布匹配，R1=199、C1=628 mil。另一个隔离副本用两个独立无头会话重做同一顺序：A 的顶层为锁定，B 的顶层仍未锁定；B 返回 `saved: true`，R1 从 195 移至 197 mil。A、B 的画布和保存文件均读出 R1=197、C1=628 mil。A 的基线摘要变化后在发送候选前停止，候选写入为零。`.eprj3` 清单只变化了该板的 `version` 与 `updateTime`；关闭两个会话后用产品离线会话重开，文件摘要仍与 B 保存后相同，9 个器件、50 个焊盘、4 段线和 2 条板框路径保存对照均匹配。源工程和用户会话未改动。两组结果表明锁定状态不等于独占，且画布可能落后于保存版。证据索引：`opencode/boardx-pcb-phase-a-8zi9Qk/sdk-exclusive-edit-probe.json`。

**不使用共享命令组的文件边界：**Windows 实测表明，持有不允许删除共享的文件句柄时，`File.Replace` 也被阻止；允许删除共享后，第二进程可原子替换该路径，即使普通写入被拒绝。因此不能把文件共享标志或“先核对哈希、再原子替换”当作文档独占或按版本提交。新目录发布的承诺不同：暂存工程只可发布到尚不存在的同卷目录；源工程路径和已有目的地不参与替换。发布回执缺失时，先核对目录和保存版，不能直接重发。

**文件锁与实际嘉立创保存复验：**在离线副本已打开后，用独立进程对 `.epcb2` 与 `.eprj3` 同时持有只共享读取的 Windows 文件句柄。嘉立创仍接受 C1 从 628 到 629 mil 的内存编辑，`save()` 返回 `false`；持锁期间及刚释放时两文件 SHA-256 未变。释放后未重发保存，只关闭试验会话，磁盘随后写入该编辑；独立重开为 C1=629 mil，保存版与画布匹配。文件锁既不阻止编辑器内存修改，也不能把失败回执变成确定未执行或赋予所有者排他的提交权限。当前离线版本的公开 `save()` 不接收预期版本，`pcb_apply` 保持未注册；证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-native-file-exclusion-probe.json`。

**原生布局 JSON 的版本冲突复验：**`importAutoLayoutJsonFile(File)` 无预期版本参数。无冲突对照只改 JSON 中 C1 的横坐标，导入和保存返回 `true`，重开 C1 从 628 到 629 mil、保存版匹配。冲突对照中，A 核对旧版，保持 A 与 B 两个独立离线会话打开；B 先保存 C1=632、R1=197 mil，确认板和清单摘要后，A 发送相同 JSON。驱动超时，未取得可信的导入回执。两个会话关闭后，磁盘已变为 C1=629、R1=195 mil；候选覆盖了 B 对 C1 的修改，也覆盖了 JSON 中未改动的 R1。原生布局导入不能用作按预期版本提交。证据见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-native-layout-import-cas.json`。

**严格协作签出的适用范围：**本机安装包的 PCB 界面在严格协作时按签出状态判断编辑权限，签出和签入由在线项目服务处理。离线文件夹工程的 CLI 打开选项与公开扩展 API 未提供签出入口。在线验收需要隔离团队工程，分别测试另一名协作者及同一签出账号的第二个客户端；还需在签入、另一客户端保存并再次签出后验证旧候选被拒绝，关闭重开后保存版保持第二客户端的修改。公开接口及安装包核对见 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-active-pcb-checkout-surface.json`。

**活动板替换反例：**A 读到基线 `R1.x=195 mil`；B 的独立嘉立创 CLI 在核对与替换之间将 R1 改为 197 mil 并成功保存。A 用已验证的候选调用 `File.Replace`，返回成功；活动画布及重开的保存版都回到 195 mil，候选通孔落盘，但 B 的编辑在活动目标上消失。替换生成的前一版备份另行复制重开可找回 197 mil；不能在活动会话上自动恢复备份，因为还可能覆盖替换后的新编辑。

**发布独立副本实测：**A 将同一已验证候选暂存到独立目录，B 在源夹具保存 R1=197 mil。目标目录已存在时，同卷目录移动失败，暂存件、既有目标和 B 的编辑均保留。发布到新目录时，在移动完成后让发布进程以 73 退出，模拟成功回执丢失；通过预先记录的逐文件摘要及嘉立创重开验收找回发布结果，无需再发起发布。B 重开仍为 197 mil；A 的副本保存版匹配，两通孔铜路径保持连通，DRC 42→41、零新增。该试验验证独立工程发布及进程退出恢复，不证明原板的按版本提交或断电持久性。`pcb_apply` 保持关闭。证据：本机临时目录 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-no-shared-command-group-evidence.json`。

**产品发布入口（Windows）：**成功的 `trial:true` 返回 `artifactId`，绑定工程、计划、候选、原生保存版和副本目录清单；发布时按清单重新核对所复制的路径和文件 SHA-256。`directory` 是工作区下的新目录名，不能落在源 EDA 工程目录内。Boardx 先持久登记绑定工作区及目的地的 `publicationId`，然后进行唯一一次同卷、不替换已有目录的移动。`published_copy` 回执给出 `.eprj3` 路径和文件清单摘要，`readyForWrite` 仍为 `false`。成功回执丢失时，使用相同发布参数加 `checkOnly:true`（即使还没有看到 `publicationId`），或直接用 `publicationId` 核对。若目的地不存在、与记录冲突、文件已变化，分别报告 `publication_unconfirmed`、`destination_conflict`、`published_files_changed`；已登记的发布不会自动重发。发布操作不调用 EDA，断电恢复不在当前验收范围。

**产品入口实机验收：**两层候选在嘉立创离线副本里验收后生成包含 5 个文件的凭证；已有目的地的文件保留，正常发布返回 `published_copy`。另一次发布在目录移动后以 73 退出且没有输出回执；新进程通过 `checkOnly:true` 返回 `published_copy`，同请求及 `publicationId` 均核对为同一发布。嘉立创重开该 `.eprj3` 后，保存版匹配，`C3.2 → C2.2 / GND` 仍经同两枚通孔连通。源工程和用户会话未变。证据见本机临时目录 `opencode/boardx-pcb-phase-a-8zi9Qk/sdk-product-publication-verified-recovery.json`。

**通孔持久化：**用原生探针在单独副本提交一个 `+3V3` 通孔（15 mil 钻孔、30 mil 外径）及两面走线。`.epcb2` 有实际 `VIA/NORMAL` 记录，原生画布关闭重开后仍返回同一过孔、尺寸和顶底层走线邻接；DRC 保持 42 项，新增 0 项。保存版核对实测匹配 1/1，在内存调整观察孔径即可检出差异，板文件哈希不变。源文件与用户会话未变。

**离线跨层规划：**两层板的草稿可调用 `draft.through_via(net=..., at=point(...), drill=mil(...), diameter=mil(...))`，再显式指定两面的 `draft.trace(...)` 和所需端点。变更集增加 `placeThroughVia {id, net, atNm, drillNm, diameterNm}`；独立进程校验两层范围、孔径下限、环宽下限、孔间距、铜间距和物理连通。过孔内孔不会被当成实心铜；顶底层只经已建模的普通镀通孔互连。规范化规则扩展为 `min_via_drill`、`min_via_ring` 和 `via_drill_clearance`，均为整数纳米；三者不齐时不能通过通孔候选离线复验。旧的无通孔快照、规则和变更集仍可读取。嘉立创历史快照可投影两层板上的普通有网通孔供规划和避让；原生规则、特殊过孔、其他带孔铜形及底面器件几何尚非完整覆盖。

用本地 `pcb_sdk_run` 在规则完整的双层夹具上实际复验两段线与一个 0.30/0.60 mm 通孔，端点通过该通孔连通。在嘉立创的实际缓存中，试图把新 15 mil 钻孔放在已有 15 mil 钻孔旁 10 mil 处，Agent 规划和脚本无关的重验均报告 `VIA_DRILL_SPACING`，并指出已有的原生过孔 ID。

**通孔候选副本试验：**支持两层板上的普通通孔和走线，要求指定连通端点，且同批不移动器件。先核对适用的原生网络孔径、外径上下限和 `Other Spacing` 孔间距；可核对的直角镀槽及独立非镀槽按圆端切槽计算，其余可辨槽孔使用包含孔偏移的保守外接圆。若存在不可解析的规则或板级区域覆盖，不写副本。检查每个新增过孔的精确尺寸、坐标、类型和网络，以及所有新增过孔均在要求的原生铜路径上，再核对 DRC、保存版和重开后的路径。下层未设置独立走线宽度规则时使用嘉立创的参考层表。这个路径会返回 `readyForWrite: false`，并不宣告制造规则或原板提交已验收。

实机通过 `pcb_sdk_run {target, planId, trial:true}` 在隔离副本提交 `C3.2 → C2.2 / GND` 的顶层线、15/30 mil 通孔、底层线、第二个 15/30 mil 通孔和顶层线。保存版和重开均匹配，两个通孔都在重开后的跨层路径上，DRC 42→41、无新增。5 mil 钻孔低于实机约 0.30 mm 的下限，写入前拒绝；有顶层捷径、未取得过孔路径证据的候选被撤回，副本 PCB 字节与基线一致。源工程文件、用户会话未变。

### 首版验收状态

| 场景 | 已验证 | 待验证 |
| --- | --- | --- |
| PCB01–PCB02：快照与几何 | 活动采集、历史回读、保存版绑定、真实板框及挖孔；顶面简单贴片焊盘、制造核验的实心单层多边形和底面正交矩形、长圆贴片焊盘；两层板上的同心圆孔、椭圆外铜镀槽孔、独立圆形 NPTH，以及独立与顶底面封装内的直角无残铜 NPTH 槽；封装内嵌正交圆头铜线。 | 其他偏心孔、带残铜或非直角 NPTH 槽、封装内圆形 NPTH 及特殊焊盘；封装内嵌填充等其他铜形。 |
| PCB03–PCB04：候选和负例 | `DECPL-2L` 可复现；候选按目标、基线和范围复验；越界、跨网接触、缺证据不放行；区分铜环、孔内空区和非镀孔；制造核验的实心覆铜岛支持接触、避空和铜间距检查。 | 曲线及网格覆铜、重铺后的原生路径、更复杂结构及嘉立创通孔规则的完整解析。 |
| PCB05、PCB08：写入与核验 | 隔离副本中的移动、精确走线、物理路径、原生线宽规则、DRC 差异、命令组提交及撤回、磁盘语义、关板重开。 | 用户活动工程中的候选提交；重复/相邻线段引起的原生合并和分段等价。 |
| PCB06–PCB07：并发与恢复 | 模拟草稿和活动板变化拦截、真实 CLI 迟到回执；实机验证原会话关闭后的器件移动、放置序列和直线走线部分落盘，显式接受当前保存状态后解除暂停、原请求不重发；单次 `invoke` 命令组仍会纳入另一个客户端的编辑。 | 生产环境独占编辑或操作级事务能力；其他操作类型及无法核验保存版的部分落盘恢复。 |
| PCB09：过孔及反向变更 | 普通通孔的原生回滚、提交保存及重开经过实测；产品只读工具返回完整跨层路径。SDK 候选已实测在隔离副本提交两通孔、三条线，并核验原生规则、跨层路径、保存版及重开。 | 非常规过孔、常规历史撤销和逆候选。 |
| PCB10：脚本执行边界 | Agent 解释 Python 子集、独立复验，禁用自由 Python、文件、网络和进程访问，并限制执行预算。 | 任意 Python 的 OS 沙箱不在当前实现；本地入口仅运行可信源码。 |
