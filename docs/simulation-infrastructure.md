# Boardx 电路仿真基础设施

`REQ-081` · 现有 `REQ-013` 的仿真、候选核验和确认后写回继续可用。新增的 `simulation_experiment` 支持独立 SPICE、绑定的单页原理图和已展开的离线多页快照，把原始波形、测量、候选和运行进度保存在项目内。开始做批量实验不需要先创建一个嘉立创工程。

## 1. 现有架构及复用

| 功能 | 现有接口与数据流 | 仿真边界 |
| --- | --- | --- |
| Pi、工具和上下文 | `apps/pi-runtime/src/server.ts` 创建项目范围的 Pi 会话、工具注册、流式事件；`prompt-skills.ts` 按需加载技能；聊天及部分设计检查点使用 SQLite。 | 原生工具与本机 HTTP 调同一实现。仿真任务由 Runtime 持有，不继承单条聊天的取消信号；用户可按 `runId` 查询或取消。 |
| SCH、EDA、网表 | `schematic-query-source.ts` 通过官方 CLI 读取 Protel2、图页实例、引脚、属性与库链接；`schematic-netlist.ts` 可用 JLCEDA 成员关系独立核对；`schematic-sdk.ts` 提供编辑、保存和回读路径。L2 WebSocket 是另一路 EDA 扩展。 | `ngspice_simulate inspect` 取绑定的单页基准；`simulation_experiment inspect_snapshot` 验证已展开的离线多页快照。二者都由 `spice-circuit.ts` 生成隔离网表；从原生层级自动提取多页快照仍待验证。 |
| 器件与库 | 原理图读取得到位号、实例 ID、制造商料号、Device/Symbol/Footprint 链接、引脚和器件值。Python `boardx.library` 提供可移植器件库草稿；`spice-models.ts` 已支持项目内自包含模型、来源检查和按摘要缓存。 | Device/Symbol/Footprint 负责身份、引脚与封装；仿真绑定负责模型内容、顺序、许可、声明的适用条件。模型缺失或端口错误时拒绝编译，理想 R/C/L 为显式的模型类别，不给其他器件静默替代。 |
| 脚本与进程 | Tauri 分发 ngspice、内置 Python/NumPy/SciPy/Matplotlib；`python_run` 面向可信工作区代码。JavaScript 原生 EDA 操作由官方 CLI 在目标会话执行；PCB Agent 另有受限脚本入口。 | 仿真进程独立、工作目录隔离、环境清理、限制网表指令和文件依赖。Python 工作目录和进程 ACL 都不是 OS 沙箱；不把不可信脚本直接交给通用执行器。 |
| 产物与追踪 | `design-store.ts` 保有旧仿真历史、模型缓存与项目数据；SCH DEV 已能记录工具和模型请求。`simulation-experiment.ts` 保存实际网表、日志、二进制和结果。 | 模型只接收状态、测量和可选预览。真实波形留在工作区，以 `rawHash` 核对；GUI 和脚本使用同一原始数据。Temporal 保留独立业务用途，本地仿真无需 Temporal 服务。 |
| PCB、SI/PI、前端 | PCB SDK 工作于板级快照。Python `boardx.sipi` 提供等效网络、PDN 网表、二维静电、Touchstone 等；React 有工具活动和图像反馈。 | SPICE 负责器件/集总等效电路，PCB 寄生提取、场求解和几何约束有各自边界条件。共享快照身份、任务、产物格式和证据；不会把 PCB 或电磁场流程塞入同一仿真 SDK。 |

### 选型依据

| 方案 | 角色及比较结论 |
| --- | --- |
| [ngspice CLI](https://ngspice.sourceforge.io/docs.html) | 默认真实求解器，已有 Windows 离线包和许可说明。独立进程易复现及隔离崩溃。Linux/macOS 可配置本地引擎，尚未跨平台验收。参考 [分发组件与源码](../src-tauri/resources/ngspice/THIRD-PARTY-NOTICES.md)。 |
| [ngspice 共享库](https://ngspice.sourceforge.io/shared.html)、[控制语言](https://ngspice.sourceforge.io/ngspice-control-language-tutorial.html) | 共享库适合向量回调、外部源和交互，但需要 ABI 管理、隔离 Worker 及生命周期证据。控制语言实测适合复用启动，但模型输入继续仅接受声明式网表；首版只由后端注入固定的 raw 编码指令。后续可对照受信生成的有界批脚本。 |
| [Xyce](https://github.com/Xyce/Xyce)、[Sandia 下载页](https://xyce.sandia.gov/downloads/) | 独立 SPICE 数值求解器，面向并行；Windows 发布列为串行，开源版 GPLv3。不同模型方言和分发边界值得独立验收。当前不引入第二引擎。 |
| [PySpice](https://github.com/PySpice-org/PySpice)、[Qucs-S](https://github.com/ra3xdh/qucs_s) | PySpice 是 ngspice/Xyce 的 Python 层和部分网表解析，项目列 GPLv3；Qucs-S 是多引擎图形前端，项目列 GPL-2.0。前者可作 SDK 对照，后者可作人工对照；二者不是替代求解器。 |
| [MCP](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)、[Tasks](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/tasks) | 有跨 Agent 发现和结构化调用价值；所查 2025-11-25 Tasks 仍为实验性。Waveform blob 不放进 Tool JSON。等授权、状态和取消语义稳定后评估薄适配，复用已有 MCP 客户端和统一结果服务。 |
| 原生 Tool、TypeScript、Python、Rust | TypeScript 负责现有 Pi 集成、校验和任务。Python 可用 NumPy 进行复杂分析和自定义优化；原生 Tool 适合发现、项目边界和可追踪回执。Rust 可用于确需的 OS 限额或热点解析。现阶段不引入三套领域 SDK 与重复工作队列。 |

## 2. 运行和操作示例

工具可在普通聊天、仿真设计工作项中使用；模型按需加载 `load_skills {skills:["simulation"]}`。以下输入 JSON 可直接发给 `simulation_experiment`，或包装进本机 `POST /api/simulation/experiment` 的 `operation`。HTTP 请求同时传 `workspacePath`、可选 `projectId`（Boardx 项目 UUID）和 `edaProjectUuid`，并保持与当前聊天项目一致；未传 `projectId` 的调用按 EDA 绑定或独立工作区存储。

```json
{
  "action": "submit",
  "source": {
    "kind": "spice",
    "deck": "Divider experiment\nVin in 0 5\nR1 in out {{R_TOP}}\nR2 out 0 1k\n.op\n.save v(out)\n.end",
    "cases": [
      {"label": "2k", "values": {"R_TOP": 2000}},
      {"label": "1k", "values": {"R_TOP": 1000}},
      {"label": "820", "values": {"R_TOP": 820}}
    ]
  },
  "checks": {
    "lower_bound": {"signal": "v(out)", "metric": "minimum", "min": 2.49},
    "upper_bound": {"signal": "v(out)", "metric": "maximum", "max": 2.51}
  },
  "stopOnPass": true,
  "waitMs": 1000
}
```

1. 持有 `runId`；`status` 支持最多 8 秒等待、返回候选进度、实际求解尝试数和已发布路径。`history` 返回同项目最近的实验 ID。`cancel` 终止后台执行；`resume` 生成关联的新实验，只重试没有成功产物的候选，使用原来的网表和模型字节，不回读或重写原理图。重启后已完成的结果仍可读取；未确认结束的任务显示 `interrupted`，不会自动重放。
2. `waveform {runId,caseIndex}` 不传 `signal` 时分页返回信号目录。`waveform {runId,caseIndex,signal:"v(out)",buckets:96,plot:true}` 返回区间统计及极值预览，直接工具调用可收到 PNG，本机 HTTP 可取得同图。聊天卡支持查看进度、取消、切换候选和信号、输入查询范围及显示波形。它只显示原始数据的降采样可视化。
3. 原理图路线：调用 `ngspice_simulate inspect` 和 `find_models`，使用 `source:{kind:"schematic",target,baseNetlistHash,bench,cases}`。`bench` 的 `ground`、`sources`、`analysis`、`models` 沿用已有定义；候选可给 `changes:{R1:"10k"}`。测试源、边界负载、模型替代和改值都保存在实验副本。需要应用原理图时走 `REQ-013` 既有选择、确认、基准核对及保存回读过程。
4. 模型绑定保存来源、文件摘要、料号、端口顺序及依据。`ngspice_simulate register_model` 将 `find_models` 已核对的项目相对文件或已缓存直链登记为不可变版本（`registration:{hash,manufacturer,part,version,kind,reference?,license?}`）；`find_models` 把项目登记和可用文件一并返回。将回执的 `binding.source` 和 `binding.hash` 用于 `bench.models`。可声明支持的 ngspice 分析、工况和限制；已声明的分析与本次不匹配会拒绝。`vendor` 是来源类别，仍需可核实的厂商、封装和版本依据。目前没有完整厂商目录、依赖树或厂商模型兼容性矩阵。

### 离线多页连通快照

已绑定的本地嘉立创文件夹工程可用 `simulation_experiment {action:"capture_snapshot",target:{projectUuid,sheetId}}` 从已保存、已激活的目标页采集同一原理图。用返回的 `snapshotPath` 和 `netlistHash` 直接提交离线候选。见[采集约束与复跑](simulation-native-replay.md#产品采集入口)。

`simulation_experiment {action:"inspect_snapshot",snapshotPath:"refs/circuit-snapshot.json"}` 读取工作区内的版本 1 JSON，回执提供 `netlistHash`、图页/实例/引脚、网络、端口和双网表核对结果。再用 `submit` 的 `source:{kind:"schematic_snapshot",snapshotPath,baseNetlistHash,bench,cases}` 运行原有求解和波形接口。完整样例见 [两页端口和隐藏电源夹具](../tests/fixtures/simulation-multipage.json)。快照保存一个已经展开的连通域、图页实例及两个格式的成员关系；当前不从端口字符串自动建立层级。

- Protel2 的网络成员决定电气分组；同名网络可以各有节点，JLCEDA 输出可使用不同名称，必须逐脚互证。端口证据关联到本页已经连通的器件引脚；隐藏电源脚还需明确的图页/实例/引脚归属声明并通过双网表核对，不能按 `VCC` 等名称猜测。
- 两页离线夹具中，`FB` 两端共用节点；两个 `LOCAL` 端口同名但分属 **1.00 V / 3.00 V**。U1 的隐藏 8 脚接 4 V，模型引脚顺序核对后，基线和隔离改值的分压为 **2.50/1.25 V**、缓冲输出为 **2.00/1.00 V**。在两个真实 OP 求解后，输入 JSON 逐字节不变。负例覆盖隐脚声明缺失或归属错误、端口跨页归属错误、双网表不同、工程不匹配及旧快照哈希拒绝。
- 运行级 `snapshot.path` 和 `snapshot.hash` 指向按原字节归档的输入 JSON 与 SHA-256。恢复核对归档摘要，不重读工作区的可变输入。成功候选 `artifacts.input` 保留原图身份、引脚映射和实际 SPICE 节点；参考地的 `spiceNode` 为 `0`，与原网络名分别保留。离线候选不可以写回原图。

### 编程分析、单位和边界

```python
import numpy as np
from boardx.simulation import ExperimentClient, read_waveform

# 使用项目工作区和 runId；在聊天中创建的实验还需传同一 project_id。
client = ExperimentClient(workspace, project_id=project_id)
status = client.wait(run_id, seconds=30)

# 使用状态回执给出的 case.artifacts.raw 与 case.rawHash。
wave = read_waveform(raw_path, sha256=raw_hash)
volts_at_1ms = np.interp(0.001, wave.axis, wave.signal('v(out)'))
```

支持 OP、DC、AC、TRAN，各候选一个分析。瞬态 PULSE、PWL 和初始条件可写在声明式网表，AC 保留复数输出。`at` 用唯一相邻原始点线性插值；`minimum`/`maximum`/`peakToPeak` 用指定窗口内的实际采样点；`sampleMean`/`sampleRms` 是点加权；`timeMean`/`timeRms` 在实际覆盖的时间范围内对分段线性信号和信号平方积分。`crossing:{level,direction}` 计算指定方向的阈值跨越，返回总数和前 32 个插值位置；`firstCrossing` 可直接作为指标，单位取扫描轴。相位为度，未展开；显示桶保留其中的极值、限 128 桶，不用于精确测量。复合上升时间、相位裕度、稳态纹波与 THD 可由可信 Python 用原始数据和明确实验定义实现；稳定性须以环路注入点及符号为依据，FFT 须明确重采样、基频、窗口及谐波数。

每次最多 12 个候选；Runtime 最多两个实验同时执行、队列与准备合计有界；每个实验最多 180 秒、每个引擎最多 120 秒；原始文件 32 MiB/候选、64 MiB/实验。项目产物按 512 MiB 预算准入，同时检查可用磁盘空间；运行期间定期核对实际输出，不自动删历史。Windows Job Object 限制每个引擎进程的提交内存为 384 MiB、同一作业最多一个进程，Runtime 退出时关闭作业；回执记录可读到的峰值提交内存。这不是 OS 权限沙箱，其他平台没有同等作业限制。默认每个候选单独启动；独立网表可在无需温度变化和结果早停时选择 `execution:"grouped_op"`，由后端生成固定批脚本，一个进程求解多个 OP 候选。重复网表在本实验中重用，不算额外求解。状态的 `completed` 表示求解计划执行完成或已按条件早停；每个设计判定单独返回 `passed`、`not_met` 或 `unavailable`。原始结果只验证输入模型与工况，不能代替硬件验证。

`-b -r` 在 ngspice 47 实测会略过 `.measure` 却正常退出；因此波形入口从 raw 测量，旧标量入口继续支持 `.meas`。Windows 包的系统 `spinit` 即使用 `-n` 仍可能指定 ASCII，波形入口显式指定二进制；读取器校验单一 plot、尺寸、编码和 SHA-256。ngspice 某些奇异矩阵可返回退出码 0 和数据行；运行器同时检查日志和结构完整性。

## 3. 实际 Benchmark

```powershell
npm --prefix apps/pi-runtime run test:simulation
& .\src-tauri\resources\python\python.exe -B tests\simulation_benchmark.py --sweep --output C:\path\to\new-benchmark-folder
Push-Location apps/pi-runtime
node --import tsx ../../tests/simulation_strategy_benchmark.mjs
Pop-Location
```

脚本保存每例实际网表、原始波形、日志、引擎版本、耗时、独立参考值、容限及最终判定。固定电路是确定性正确性夹具；模型 Token 和请求记录来自下表的独立试验，不写入未使用模型的 Benchmark 记录。以下为 Windows x64、随包 ngspice 47 的真实输出。

| 电路/指标 | 测量值 | 理论值与容限 |
| --- | ---: | --- |
| 两只 1 kΩ 分压 | 2.500000 V | 2.500000 V；±10 nV |
| 1 kΩ/1 µF，1 ms 充电／放电 | 3.160603248／1.839396752 V | 3.160602794／1.839397206 V；±1 mV |
| 1 kΩ/100 nF 低通／高通截止 | 1591.5185／1591.5813 Hz | 1591.5494 Hz；±0.25 Hz，100 点/十倍频程 |
| 串联 RLC 共振 | 5033.0 Hz | 5032.9212 Hz；±0.11 Hz，0.2 Hz 网格 |
| VCVS 反相／同相 | −9.999890／10.999879 V | 有限开环增益公式；±1 µV |
| 理想有源低通／比较器摆幅 | 1591.5185 Hz／5.000000196 V | 1591.5494 Hz（±0.25 Hz）／5 V（±5 µV） |
| BJT 集电极／限压线性稳压宏模型 | 4.917952／3.280120 V | 电流指数模型与电压分压；±2 mV／±0.1 µV |
| 理想同步整流后的 RC 滤波谷值 | 2.032895 V | 2.032899 V，实际关断至采样点按 RC 放电；±5 mV |
| 一级 MOSFET 饱和导通 | 5.500000 V | 平方律 5.5 V；±5 mV |
| 理想同步 Buck／Boost（连续导通） | 4.821411／10.026998 V | 4.8／10 V；±0.06／0.10 V。有限开关电阻、斜率和测量窗口造成偏差 |
| 20 万点瞬态 | 200,011 点／3,200,410 B | 单次映射及插值约 4.9 ms，无采样点进入模型上下文 |

**17/17 数值用例通过。** 异常另经单测及隔离试验验证：缺失模型、错引脚、模型源文件变更、非法单位、无参考地/浮空、`.measure` 缺失、取消、进程启动失败。本机 HTTP 集成使用受控本地模型响应，经真实 Pi 工具分发、ngspice、PNG 并重启后复查同一结果；同一测试用 Python 扫描 680/1000/1500 Ω，按实际原始结果选出 1000 Ω。Edge 隔离组件测试在 460 px 成功绘出 RC 窗口（100 点，2.97105–3.33551 V）。开关级 Buck/Boost 为理想拓扑回归，产品电源仍需模型与实物验证。

进程中断测试另将真实 Pi Runtime 在未确认结束的长瞬态期间停止。重启后旧 `runId` 显示 `interrupted`；显式恢复创建带 `parentRunId` 的新实验，新实验可取消，原运行证据保持独立。完成的邻近实验仍能按原 `rawHash` 回读。

### 嘉立创原生离线副本

在 `apps/pi-runtime` 下运行 `node --import tsx ../../tests/simulation_easyeda_live.mjs <隔离 SDK 夹具的 .eprj3> --visible --diagnose`。探针记录打开、桥接、工程上下文、页面目录、激活和双网表导出等阶段；超时的图页激活只做只读回查。两次轮次复现最小 `return 1` 超时；其中一轮最终进入正确工程并列出三页，两张同名 `P1` 通过父原理图消歧，随后图页激活仍超时。后续一轮打开时返回 `BRIDGE_NOT_READY`。三轮均核对输入与副本的八个设计文件哈希，未取得新原生双网表或求解结果。

[原生双页实时采集与历史回放](simulation-native-replay.md)中，新的隔离离屏副本分别从 P1、P2 实时导出 Protel2 与 JLCEDA，四组成员一致；读取两页画布四件八脚，经 `schematic_snapshot` 对跨页 `LINK_SIG` 复算出 2.50/1.25 V，六个源与副本设计文件摘要保持不变。启动和日志锁仍间歇失败；该试验不代表原生任意层级已能自动展开。

### 原厂模型对照

[onsemi 2N7002K 原厂 SPICE 对照](simulation-vendor-benchmark.md)验证了从模型登记、封装脚号排序到真实 ngspice 瞬态与数据手册复核。两组模拟导通电阻分别为 1.366220 Ω、1.976425 Ω，均低于对应最大值，但较典型值高 14.8% 和 48.6%。

### 调用路线的同题对照

| 路线 | 本机观察 | 能据此判断的范围 |
| --- | --- | --- |
| CLI 与 Python 循环 | 同一 12 点分压，逐点启动 12 个 CLI 中位数 5.30 s；固定受信控制段一次启动完成 12 次求解，中位数 0.214 s。三轮。 | 短分析有可见进程启动成本。直接原型不含任务服务和结果持久化。 |
| 产品 `isolated` vs `grouped_op` | `simulation_strategy_benchmark.mjs` 同一 12 点分压、交替顺序各三轮，实际求解均为 12 次，启动 12 次/1 次。包含产物和测量的墙钟中位数 10.41 s／4.93 s；执行阶段 8.09 s／2.53 s；峰值提交内存中位数约 7.03／7.09 MiB。一次独立的早期原型重复得到墙钟中位数 3.36 s／3.18 s。 | 共享进程确实减少启动；小样本时序随落盘与系统调度变化。继续保留默认独立执行。 |
| TypeScript 编译/引擎函数 vs 既有结构化 Tool | 同一连接夹具、每轮 12 个真实求解，三轮中位数约 6.29 s／10.32 s；后者包括历史、比较与持久化，约 66 kB 结果 JSON。 | 保留紧凑回执；差额含 Windows 调度、存储和查询，不能视作 Tool 框架开销。新增通用 SDK 未参加这项试验。 |
| 真实模型 `gpt-6.2-sol` 的 CLI 和结构化调用 | 同一个 1 ms RC 目标，A/C 均得到 3.1606 V。A：1 次请求／1 次工具／1 次求解，5,367 个供应商报告 tokens，Schema 63 tokens/请求。C：3／3／1，19,981 tokens，Schema 819 tokens/请求。 | C 有图页检查和一次测量下限/上限预检，时间步长与 A 不同。单例只定位交互摩擦，不作为总体成功率或求解性能。快速模型供应商返回 403，未获得模型行为或 token。 |
| 真实模型调用新增产品入口 | `gpt-6.2-sol` 直接使用产品工具契约，三点搜索只调用工具 1 次、启动引擎 1 次、实际求解 3 次；含最终回复为 2 次模型请求，共 6,267 tokens。实际结果 2.976190／2.500000／2.000000 V，正确选择唯一达标的 1 kΩ。 | 证明单工具内可编排批量与约束。与上面的 RC 题和调用方法不同，token 不可直接作 A/C/E 成本排名。 |
| [双模型同题对照](simulation-model-benchmark.md) | `gpt-6.2-sol` 与 `gpt-6.2-astra` 使用同一 RC 瞬态输入和工具契约，各三轮、答案均 3/3；每模型 6 次请求、3 次工具、9 次引擎启动与实际求解。 | 18 份 raw 独立复算，唯一达标候选均为 1 kΩ。当前结果覆盖固定夹具的调用和读数，不能外推模型选型。 |
| 现有 `boardx.sipi` 复用 | 理想 PDN 负载从 0.1 A 到 0.5 A，实际为 4.94059 V → 4.90099 V，符合独立等效电路计算。原草稿测量恰在最后一个时间点会失败，改在稳态窗口内即可对照。 | 同一原始波形契约可复用到 SI/PI 等效电路；不代表 PCB 电磁场域已验收。 |

## 4. 后续验收

- 从原生导出生成多页快照，补齐重复层级实例、多单元和原理图/保存版差异的验收。需要数字系统级模型时按适用性明确局部模拟、行为模型与真实器件证据。实现项目库模型的可认证导入、依赖展开和版本撤回。
- 以实际需求选择高级分析：温度/容差可由结构化多工况或 Python；Monte Carlo 要固定种子、分布和置信区间；Noise/THD/Sensitivity 和稳定性要独立的物理参考及单位。平均/开关模型和厂商模型应分别标注。建立比较器、BJT、整流滤波、线性稳压和实物负载瞬态基线。
- 继续验收 Windows Job Object 对强制进程退出和达到内存限制的行为，以及低权限进程、多 Runtime 共享磁盘和其他平台。当前缓存只复用同次实验内完全相同的网表；跨实验缓存需要引擎、模型依赖、工况和测量算法版本全纳入键。需要进一步提高吞吐时，在同一输入上与独立共享库 Worker 对照。
- 延续多模型、多任务对照，并分开保存模型请求、Token、工具次数、实际求解、进程启动、峰值内存、正确性、失败恢复和实际硬件限制。补足完整多信号叠图、波形游标、原理图反向定位和报告导出。外部工具优先先验证本地 HTTP 的调用契约，再决定 MCP 暴露方式。
