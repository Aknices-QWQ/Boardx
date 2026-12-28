# Boardx 信号完整性与电源完整性

首个可用闭环：从不可变嘉立创 PCB 快照提取板级模型，执行 SI/PI 计算，保存带出处的结果，再按快照和原生对象 ID 核对或比较。计算可在离线、无活动 EDA 窗口时重放。改变 PCB 的决策与现有 EDA 写入、核验机制仍独立。

## 快速运行

Agent 先调用 `load_skills` 加载 `pcb-sipi`。有 PCB 时先 `pcb_inspect`，再给 `pcb_sipi` 传 `{method,model,board:{target,snapshotId}}`。没有 PCB 时可用独立几何、RLC、Touchstone 或传输线模型。`{resultId,objectId}` 查对象，`{resultId,region:{boundsM:[xmin,ymin,xmax,ymax],layer?}}` 查局部，`{resultId,compareTo}` 打开同方法对照。工具卡片显示降采样曲线、可选层/对象的局部平面图和指定模型的波形。原始 JSON 在工作区 `.boardx/sipi/<resultId>.json`，带内容校验，图、Agent 和 Python 共用同一份计算结果。工具状态 `computed` 表示在声明模型下已算出，不是通过协议或产品验收。

Windows 开发环境：

```powershell
# runtime CLI：请求文件含 method/model，以及需要时的 board 或 touchstonePath
npm --prefix apps/pi-runtime run pcb_sipi -- <workspace> <request.json> [EDA-project-UUID]

# 同一 Python 库：request 包含 method/model，独立模式不需要 observation
& ./src-tauri/resources/python/python.exe -B -m boardx.sipi request.json result.json

& ./src-tauri/resources/python/python.exe -B tests/test_sipi.py -v
$env:OPENBLAS_NUM_THREADS = '1'
& ./src-tauri/resources/python/python.exe -B tests/sipi_benchmark.py
npm --prefix apps/pi-runtime run test:sipi
```

Agent 和 `python_run` 的 [模型字段与示例](../apps/pi-runtime/src/prompt-skills/pcb-sipi.md)。纯 Python 用 `from boardx.sipi import run` 或导入 `microstrip`、`cross_section`、`solve_dc`、`sweep_pdn`；适合扫描宽度、去耦参数组合、换层方案、多个负载和自定义目标。动态脚本沿用 `python_run` 的可信本地工作流；无需为每种任务增加 Tool。比较完整候选时，应固定用途、端口、网格、边界、材料版本和判据，留一份 JSON 汇总，避免把整套矩阵、时间序列送给模型。

### 已验证的真实 PCB 快照

嘉立创真实离线试验板 `PCB1` 快照 `943344b04b669cd0c8c09b13b9f1ea210d4017ae0ed65f1e48092affe9b24de4`，按原 Native JSON 和摘要校验后走正常 Runtime CLI。快照含 9 个器件、53 枚原生 pad 记录、7 段直线、2 个板框轮廓、无覆铜，局部几何内核投影 46 枚器件焊盘。识别到 35.0266 µm 顶铜、1.5100 mm 介质、35.0012 µm 底铜及两侧约 10 µm 阻焊。顶面/底面铜厚是编辑器设计值；FR4 的 Dk `4.5` 没有厂商测试条件，未据此签核阻抗。

- `route`：`b6f01afc2386e5d7 → d736f05e16e628df → c9a6f7fa494d6c18 → 0ddc0841506e68eb`，`+3V3`、顶层、10 mil、总长 27.23388 mm。
- `dc_trace`：上面四段加底层 GND `0b217370bca605fce7f3`；显式理想 3.3 V 入口和 0 V 回流入口，负载 0.5 A，铜电导率假设 58 MS/m、20 °C。模型输出负载 3.2729544 V、压降 27.0456 mV、铜损 13.5228 mW，KCL 残差 1.74×10⁻¹³ A。最长段贡献 19.9504 mV。该回流走线实际出自快照；端点电气终端、额定负载、材料及铜皮以外的回路不是实测。
- `dc_board_sheet`：另一个快照 `b2ad38eea7a33e24aebc3bb4bb38230a905a66828e3ef0236015af19b985ffab` 的制造互证顶层 GND 铜岛 `366e4ad1ca13f76a`（2.33426 × 5.7658 mm 中心轮廓、0.2032 mm 外描边、35.0266 µm 标称铜厚）。以矩形电极在岛两端施加 1 A，假设 58 MS/m。100→50 µm 网格压降变化 28.18 µV，细网格得 0.91691 mV、4,796 节点、9,545 支路；KCL 最大残差 2.95×10⁻¹⁴ A。是指定电极离散模型，未量测实板铜阻。
- 当地已缓存原件位于嘉立创隔离测试工作区 `boardx-embedded-line-product-0Esf5C/.boardx/pcb/snapshots/`。持有本地 `.eprj3` 时可运行 `node --import ./apps/pi-runtime/node_modules/tsx/dist/loader.mjs tests/sipi_easyeda_example.mjs <manifest.eprj3>`；脚本只打开新副本，查同一原生目标且检查前后项目文件摘要。实时命令桥不就绪时，已缓存快照仍可独立运行。

**直接读保存版。** 工作区中的嘉立创文件夹工程可以提供 `savedBoard:{manifestPath:"project/project.eprj3",pcbUuid:"…"}`，与 `board` / `planId` 互斥。该入口读取 `.epcb2` 并稳定复核板和清单摘要，无需打开 EDA。真实隔离 PCB1 保存版（板文件 SHA-256 `a447e260bbc36f213c590dbbbc1430add32cb21d1f67104b9f52a33e445c36e2`）读出 4 条原生线、2 个轮廓、双铜层和中间介质；铜厚、介质厚度与已缓存的原生 API 值一致。供电支路用 0.5 A 得 26.38881 mV，最大分量仍在 `d736f05e16e628df`。源副本项目文件摘要前后一致。该版没有附加 GND 回流边，所以不能与含回流的 27.0456 mV 当作同一工况。保存版不会标记焊盘、覆铜、缺失通孔类型和脏稿为已观测。

### 布线与去耦候选对照

- 真实 `PCB1` 历史快照 `65df02f4eaafa9c73bce7b16bd40765235b9a96105853868a49f8cf7d94b395e` 上，`pcb_sdk_run` 重新规划同一段 GND 路线：3 段铜线、2 个普通通孔，走线总长 17.15672 mm。`pcb_sipi` 绑定 plan ID 和基线快照；两版只改变底层中间段 10→15 mil，指定 1 A，铜 58 MS/m、20 °C，桶长 1.58 mm、孔 0.35 mm、镀层 25 µm。模型压降 35.11909→25.67670 mV，降低 9.44239 mV（26.9%）。两份依据的候选仍是 `coverage_unknown`，未重新原生 DRC/提交；已保存的候选回执和物理对照都不表示允许实际写板。
- 真实 `gpt-6.2-sol` 比较用同一原生基线：首次会话 80 s 中断，两个数值工件和比较回执已出现，未达到完整会话验收；限定数据来源和必要步骤后，四次工具调用（技能、两次 DC、一次对照）在 41.61 s 完成，94,530 Token，比较工件 `78903b41544f8ca689a317b8c32383ff2c912820099c771292fd6686613c13de`。可通过 `tests/sipi_agent_benchmark.mjs --candidate-workspace <path> <10mil-plan-id> <15mil-plan-id>` 复跑本地夹具。
- [动态 Python 去耦扫描](examples/sipi/pdn_decoupling.py) 跑四种安装路径和两个有效容值角，按用户目标阻抗排序。合成算例最优为两个低安装电感回路；标称角 601 点全部低于目标，0.6 倍容值角有 35 点超出，最坏为目标的 1.257 倍，不能作全工况通过。扫描未代替负载阶跃仿真或真实寄生量提取。

### 可选 openEMS

推荐官方 [openEMS Project Windows 包](https://github.com/thliebig/openEMS-Project/releases) `v0.37.0`，解压到独立目录，取匹配 CPython 的 CSXCAD/openEMS wheel，在独立虚拟环境安装 wheel、NumPy、SciPy、h5py。Boardx 启动进程的 `BOARDX_OPENEMS_PYTHON` 指向该环境的绝对 `python.exe`，Windows `BOARDX_OPENEMS_DLL_DIR` 指向随包 DLL 的目录。`openems_microstrip` 和 `openems_through_via` 按指定几何和激励运行，不会自动联网或安装。核心方法仍使用随 Boardx 打包的 Python 和 ngspice。

产品结果保留完整正向 S11/S21、求解日志及三轮原始 XML/端口探针（`data.rawFiles` 包含 gzip/base64、原始 SHA-256）。实测保留 39 个文件，解压前原始内容共 390,038 字节。也可运行 `tests/sipi_benchmark.py --openems-output <new-directory>` 直接保存原生文件，使用可导入外部 wheel 及 Boardx `boardx.sipi` 的 Python（将 Boardx `Lib/site-packages` 加在外部依赖之后）。端口按左/右顺序，50 Ω 是归一化参考；参考面按 launch shift 定义并吸附到网格，未去嵌入制造连接器。

**局部通孔夹具。** [请求 JSON](examples/sipi/openems_through_via.json) 描述两面各 0.5 mm 的对称介质（εr=4.2）、0.95 mm 微带、0.8 mm 圆焊盘、0.4 mm PEC 等效实心通孔和内层参考铜面的 1.4 mm 方形反焊盘。端口 1 为上层朝 +x，端口 2 为下层朝 −x，共用内层参考平面，测量面分别为 x=−2 mm、+2 mm。S 参数按 50 Ω 归一化，含测量面到通孔之间两段微带。扩盒仅在细网格外增加横向单元，保持通孔和端口附近网格一致。

```powershell
npm --prefix apps/pi-runtime run pcb_sipi -- <工作区> (Resolve-Path docs/examples/sipi/openems_through_via.json).Path
```

Windows 本地两线程，3–15 GHz、81 点，实际结果 `de69a0ebe73031d470701f0bbe6f7b4c8b94844b5ef9408d993065a078d3173c`（`sipi-7`）：

| 阶段 | 求解器报告网格数 | 阶段秒数 | 日志最终能量变化 |
|---|---:|---:|---:|
| 粗网格 | 81,345 | 9.00 | −63.89 dB |
| 细网格 | 111,259 | 31.25 | −50.75 dB |
| 细网格 + 横向扩盒 | 177,801 | 30.80 | −50.22 dB |

网格和边界的最大复数 S 差异为 0.022664 和 0.015319，低于输入门 0.08。工件保留三组复数 S 参数、39 个原始文件（606,042 字节）、求解日志和端口位置；解压复算摘要、XML 网格和差异值均一致，重复请求命中缓存。`tests/sipi_benchmark.py --openems-via-output <new-directory>` 的独立复跑也通过（0.022664/0.015463；进程峰值工作集约 120 MiB），可保存未压缩原件和终端日志。本夹具只验证显式理想模型的数值敏感性；没有孔壁/介质损耗、背钻、缝合地孔、实际板过孔提取或仪器定标。

**原生通孔入口核对。** 对既有嘉立创隔离副本 `PCB1` 的 `GND` 通孔 `8135c785fb94e438`（x=19.685 mm、y=−14.224 mm），已将保存版、独立重开记录和制造文件交叉核对。Excellon 有唯一的 Ø0.381 mm 镀通钻孔记录，非镀孔表无重叠；顶、底 Gerber 各有同中心 Ø0.762 mm 圆形闪绘，分别与原生走线 `403c6fa1b01b74c4`、`d4afeb73327d79b2` 的中心线及 0.127 mm 线宽相符。Gerber 尺寸和钻孔程序表示设计制造资料，不是对成品孔径或镀层的测量。

- 保存版 PCB SHA-256 `b56fd6e89cc29604a669ce88a85aa4ed98d7cee44404058ea70dc611dd0de0ff`，清单 SHA-256 `867e6197e4f6a83f54baf39268e1e6d66fdaf5f26436ea09a1c2a32099c6c4b8`，独立重开源修订 `a13bdb3ed27c20d8bb36ccb2824c45ee2ac56f97ac55c488a7d1f00f2bf1486d`。原重开记录绑定 ZIP 路径；本轮另计算当前 ZIP SHA-256 `e8b35d0b20d6fa4a8f349c9b98d014218975e788c530e7cba3a794769c1d56ce`，并校验成员尺寸与几何。项目五个文件的摘要前后一致。
- 物理叠层为约 35 µm 顶铜、1.510 mm 标称 FR4（编辑器 εr=4.5）、约 35 µm 底铜；制造包只有两面铜层。逐层反焊盘为“不适用：无内铜层”。缺少两个端口共用的内层回流面，本板判定为 `blocked_missing_reference_plane`，`solverRuns: 0`。沿用理想夹具的内层方形反焊盘会新增板上不存在的铜，不能作为该原生通孔的物理复验。

```powershell
node --import ./apps/pi-runtime/node_modules/tsx/dist/loader.mjs tests/sipi_via_evidence.mjs <manifest.eprj3> <pcbUuid> <viaId> <manufacturing.zip> <reopen-capture.json>
```

审计验证普通通孔外层尺寸、镀通钻孔和独立重开时核对的两面接入走线。重开记录须引用同一保存版修订、ZIP 路径及原生通孔和走线 ID。多层板还须提供导出时的 `exportDigest`，并在同一重开记录加上 `multilayer`：

```json
{
  "innerCopperMembers": [{"layer": 15, "name": "Gerber_Inner1.G1"}, {"layer": 16, "name": "Gerber_Inner2.G2"}],
  "reference": {"layerId": 15, "pourId": "materialized-island-id", "net": "GND"},
  "windowNm": [-3000000, -2000000, 3000000, 2000000],
  "portOffsetNm": 2000000
}
```

`windowNm` 为板坐标下 `[xmin,ymin,xmax,ymax]`，`portOffsetNm` 沿保存版两段对向直线从通孔起算。示例数字和层号仅作说明。审计逐一核对保存版启用内铜层与制造包成员；参考层必须有保存版已铺实的、与通孔异网的铜岛，Gerber 在窗口内须依次给出深色矩形铜面、清除反焊盘和可选的同心圆焊盘。当前核对单个矩形开口，拒绝不支持的图形、局部额外内铜或钻孔，以及端口离开铜面窗口/进入反焊盘的请求。输出包括各层成员摘要、铜面和反焊盘边界、环形净空、参考网络和两个端口的坐标。

合成四层回归夹具通过保存版 → 制造包 → CLI 核对：反焊盘 1.4 × 1.4 mm，0.6 mm 焊盘至反焊盘最近边距 0.4 mm，端口 x=±2 mm。测试拒绝错误摘要、缺少一层映射、错误极性、改变反焊盘边、额外铜/钻孔和落在开口内的端口。该结果为 `reference_artwork_verified`，仍是 `solverRuns: 0`；不表示有限窗口向外的回流、材料或实际焊盘堆叠已进入全波模型。扫描当前本地试验副本，含通孔的 32 份保存板均为双层。执行三轮全波复验仍需要符合该端口拓扑的真实 `.eprj3`、同修订制造资料和叠层参数。

**从审计准备求解。** 在审计命令末尾加 `solver-settings.json`，成功时可将回执中的 `solverRequest` 单独保存，交给现有 `pcb_sipi` CLI。设置包含 `approximation:"lossless_pec_no_mask"`，以及显式的 `materialSource`、`barrelSource`、`barrelOuterDiameterM`、`er`、`referenceOhm`、`bandHz`、`absoluteSTolerance`。保存版与制造包提供焊盘、线宽、介质高度、反焊盘和端口位置；钻孔程序直径不自动替代孔桶外径。入口只接受同材料等高介质、同宽对向走线、无内层信号焊盘的居中方形反焊盘，并将窗口与两面铜、保存版矩形板框和制造板框再次核对。请求绑定板、清单、铜图、钻孔、重开记录和输入设置摘要。求解器在启动前确认完整的扩边界计算域落在已核对的窗口和实际直线范围内；声明较小审计窗口不能绕过这一步。

**立创·泰山派 3M（RK3576）开发板。** 实际运行 `pcb_sipi` 离线提取与路线计算，保存版 `PCB.epcb2` SHA-256 为 `310d32f9d11a712d2856da2ef40ff124ea8b34cbcc9d39bc370f98d8e6335480`。读取 **10 层铜、24,114 条线及 2,052 条原生过孔焊盘栈记录**；支持读出带删除记录的大板，复杂板框和全板过孔连通仍标为未覆盖。所选 `TYPE_C_DM` 通孔 `e1665` 的保存版钻径为 0.2032 mm、焊盘为 0.3556 mm，记录中列出 8 个未使用内层焊盘；两面连接 `e1808`、`e1806` 分别为 23.162 µm、1.717334 mm，同向离开通孔。路线工件 `e380adc6df606aa0bde4741012448669d2612560090aadc8db350a8b3d350950`；这些是原生设计尺寸，未用旧制造包证明过孔或回流。

现有 `JLC_TANSHANPAI3M.zip`（SHA-256 `04330ffc7f3ade61c5869ceae0efe402aa6a9b94ec8c0ddbf1fe2fde50239888`）两面各 2,065 个通孔闪绘，与保存版 2,052 条记录不一致，不能绑定为同一修订。新离线副本导出超时，核对 35 个源文件和副本文件摘要均一致。物理叠层含 `GND02`、`GND09`，中心介质两侧是 `PWR05`、`POWER06`；这块板不存在当前算法所要求的单一等距内层铜面。即使获得同修订制造包，仍需支持不同参考面和实际回流路径的模型。该板本轮全波 `0/3`。

**双参考面全波夹具。** [`openems_separate_references.json`](examples/sipi/openems_separate_references.json) 使用不同的顶、底介质高度（0.55/0.40 mm）、线宽（0.95/0.80 mm）及反焊盘边长（1.40/1.25 mm）。参考铜面 z=±0.15 mm，端口测量面 x=±2.40 mm；两枚 Ø0.25 mm 的显式回流孔只跨接两参考面，孔轴固定在网格线上，横向采用 PML，避免 PEC 侧壁接触两铜面形成未声明的并联回流。使用前面的 `pcb_sipi` 命令替换请求文件即可复跑。仍为对向直线、均匀无损介质及 PEC 模型，不能复用单参考面的制造审计声明。

Windows openEMS 0.37.0 的 `sipi-8` 工件 `f45123ae2e62c67f4ec518a338cdf5c4b0e1974ce5ade34bd1ae1deb42c761af` 在 3–15 GHz 的 81 个频点上，粗→细和细→横向扩域的最大复数 S 差异分别为 **0.038090 / 0.004395**（门槛 0.08）；三轮能量衰减为 −53.79、−50.09、−56.80 dB（门槛 −50 dB）。工件的 39 个原始文件（537,850 字节）解压复算摘要一致，XML 核实两枚回流孔跨接两面且轴线落在网格线上、细网格核心在扩域时保留；三组复数 S 参数独立复算得到相同差异。

泰山派保存版回流候选：相对 `e1665`，最近两枚没有把 `GND02`/`GND09` 标为未使用的 `GND` 过孔为 `e1582`（1.20065 mm）和 `e1583`（1.22937 mm）；这只据原生记录筛选，不等于与两层实铺铜建立接触。`rk3576-return-candidates.json` 保留了板摘要、层 ID、候选坐标和孔径。可见离线副本在打开阶段返回 `BRIDGE_NOT_READY`（`command-space-missing`），未进入导出；35 个源文件与副本文件摘要均未变。实际同向走线、其它内层铜及这些孔的接触仍需同版本数据核对，不能替换为双参考面夹具。

维护后单次续跑：`doctor` 成功，官方 CLI 建立了归属明确的无头 `OFFLINE` 副本会话；JS 调用已能执行，但目标工程 `waitForReady` 在 22 秒窗口内返回未就绪（`EXECUTION_ERROR: project not ready`）。未打开目标 PCB 标签、未导出制造包、未重发。该会话已关闭并核对无存活的本轮会话，源工程与副本各 35 个文件的摘要保持一致；完整阶段回执保留于本机 `boardx-rk3576-resume-AOnDni/capture.json`（PCB SHA-256 与前次相同）。同一保存版的 `GND02` 覆铜对象 `e14323` 的填充清单是空的；`GND09` 对象 `e29685` 有一个含圆弧轮廓的实填记录和 44 条描边记录。该现象只描述磁盘保存状态，不能当作制造铜图或 `e1582`/`e1583` 的接触证明。实板同向端口不在现有对向直线模型范围内，实板全波仍为 0/3。

后续以工程、活动文档和目标 PCB 的直接只读身份查询替代等待探针。新的副本离线会话已建立，但身份查询返回原生 `EXECUTION_ERROR: Cannot read properties of undefined (reading 'find')`，未返回任何身份字段。未打开板页或导出；会话已关闭，源工程和副本 35 个设计文件的摘要保持一致。阶段证据：`boardx-rk3576-identity-NVYMLG/capture.json`。保存版中心线另做了连续端点追踪：`e1665` 两侧均向 +Y 出线，顶层 `e1808` 走 23.162 µm 后进入 `e1810` 的 45° 转弯，底层 `e1806` 走 1.717334 mm 后进入 `e1807` 的另一方向 45° 转弯（`boardx-rk3576-path-btVYK4/path.json`）。这使同向且带转弯的局部几何要求明确；仍未确认回流孔接触或三轮全波。

**同向转弯端口。** [`openems_same_side_bends.json`](examples/sipi/openems_same_side_bends.json) 在双参考面模型中通过 `sameSideLaunches` 显式给出两面中心线（SI 单位），从共同的通孔原点沿 +x 前进，PEC 走线按各自线宽描出并保留圆形接合。最后顶点是均匀微带端口段的起点；测量面留在转弯之后，位置与横向偏移保存到工件。输入拒绝倒走、偏离通孔或伸入测量段的路径。本夹具不补造泰山派的内层几何或端口接入。另对历史制造包做了局部对照：`e1582`、`e1583` 在历史 `GND02`/`GND09` 铜图各有距保存坐标不足 4 nm 的过孔闪绘；闪绘与铺铜接触尚未验证，且历史包的全板修订仍不匹配。

Windows `pcb_sipi` 工件 `d28435a3d121bf9bba5465851f24795de0920d20c0dd40b9d6c33af7d0f837c7` 完成 3–15 GHz、81 点的三轮 openEMS 0.37.0 求解。最大复数 S 网格/边界差分别为 **0.047091 / 0.004926**（限 0.08），能量衰减 **−52.82 / −55.09 / −56.02 dB**。复核 39 个原始文件、细网格核心、实际探针坐标（两端 x=2.4 mm，y=−0.85/+0.95 mm）和原始复数 S 参数。泰山派的 `GND02`/`GND09` 中间另有 6 个铜层，夹在两者之间的标称介质总厚 0.957 mm，外层邻参考介质仅 0.137 mm；因此即使当前入口支持同向转弯，也不能用两块连续铜面的夹具替代真实多层回流。

**显式中间铜层。** [`openems_multilayer_bends.json`](examples/sipi/openems_multilayer_bends.json) 延用同向转弯端口，放置 6 层中间铜。每层显式声明相对两参考面中点的 `zM`、信号孔方形反焊盘 `signalAntipadSideM`、回流孔方形反焊盘 `stitchAntipadSideM`（`null` 表示该层连接两枚回流孔）。合成跨距 0.70 mm，6 个层位和信号反焊盘边长均不同；4 层接通回流孔、2 层分别在两枚回流孔周围避空。中间层均为延伸到局部仿真盒的理想铜面；不使用真实工程的逐层分割、介质损耗或孔壁数据。层位不按底→顶排列、层间距不足、反焊盘互相重叠或孔桶净空不足时拒绝。

Windows openEMS 0.37.0 在 3–15 GHz、81 点完成粗网格、细网格与扩边界，最大复数 S 差 **0.040637 / 0.011663**（限 0.08），三轮最终能量衰减 **−51.57 / −50.32 / −51.61 dB**。三相总用时约 460 秒（不含 Benchmark 其它用例），峰值工作集约 138 MiB；Runtime 的 240 秒限制内未完成。独立复核了 39 个原始文件、每轮 XML 中 6 层铜及其开口面积、实际端口位置、保留的细网格核心，并由三组复数 S 曲线复算差值。`result.json` SHA-256 为 `e9d9ffe363a26d8b42037844841e0cf39a25a190909137f50f32c7ee6a5ce80c`。工件、原始文件摘要及日志位于本机 `benchmark-six-interlayers-20261228-094640/`。

在外置 openEMS Python 下设置 `PYTHONPATH` 指向 Boardx `Lib/site-packages`，Windows 同时设置 `CSXCAD_INSTALL_PATH` 为匹配的 DLL 目录。指定模型可避免使用默认的单参考面夹具：

```powershell
& $openemsPython tests/sipi_benchmark.py --repetitions 1 --openems-via-output <新目录> --openems-via-model docs/examples/sipi/openems_multilayer_bends.json
```

此结果只验证了合成多层夹具。泰山派实板仍未取得同版本逐层制造铜图及候选回流孔的接触证据，三轮全波仍为 0/3。

**产品 Runtime 长时求解。** `openems_through_via` 请求可在 `model` 外层设置 `timeoutSeconds`（整数 1–900 秒，默认 240 秒）；六层样例显式选用 850 秒。用正常 `pcb_sipi` CLI 调用，或由 Runtime 工具调用并使用会话取消。CLI 前台可按 Ctrl+C，Windows 上经现有 Python 执行器结束求解器进程树。超过 240 秒的通孔请求在同一 Runtime 进程中最多执行一个，不排队；时限不改变物理结果 ID。

超时、取消或求解进程异常退出时，结果回执给出 `.boardx/sipi/<resultId>.attempt-<uuid>.json` 路径。诊断含终止原因、时限、实际耗时、已确认衰减阶段数、求解器日志及能取得的有界原始文件，并附内容摘要。诊断单独保存，`resultId` 查询或重复计算不会将它作为已完成缓存命中。已有完整结果仍可用原 ID 读取，无需再次长算。

六层样例通过产品 CLI 完成三轮，实际耗时 **747.608 秒**（上限 850 秒），结果 ID `77ba87ba1d36b9b603848ce1307a8cab1937a44fe54d7c062f6a56af75519655`（`sipi-9`）。3–15 GHz、81 点的粗→细和细→扩域最大复数 S 差为 **0.040622 / 0.011663**；能量衰减 **−50.87 / −50.32 / −51.61 dB**。复核了 39 个原始工件（1,812,605 字节）、每轮六层铜和反焊盘、端口探针、细网格核心，以及缓存回读。真实进程的限时与取消测试分别保存独立诊断，运行中取消保留粗网格 XML；同一 Runtime 的第二个长时请求被拒绝。泰山派仍未取得同版制造证据，本次为合成验证。

## 当前仓库和数据边界

| 子系统 | 实际接入 / 可复用接口 | SI/PI 限制或工作边界 |
|---|---|---|
| PCB SDK、Data Model、几何 | `pcb` 几何采用整数 nm，Disk/Stroke/Polygon/PolygonRegion、线/板框/过孔及部分焊盘/孔/铜岛；`pcb_sdk_run` 产候选并可在副本验证 | 保守的候选内核不等于完整 Gerber 布尔模型；分析读取 immutable `pcb_inspect`，复用已有投影和制造证据，不能从活动板推断新候选已写入 |
| SCH SDK / Device / Library | `schematic_sdk_run`、`schematic_operations`、Protel2 网表、Pin/Designator、器件查找、原厂 PDF 和原生导出；本地库能力与 PCB 元件身份可相互核对 | 网表并不提供 IBIS 驱动角、封装模型、负载动态、去耦 ESR/ESL；这些需要器件模型和工况明确提供 |
| EDA Extension / Source API | `easyeda-cli.ts` 目标保护、双采样；`pcb-inspect.ts` 用 `pcb_Primitive*`、`pcb_Layer.getStackup`、`pcb_Net.getNetlist`、`pcb_Drc`；保存版、制造文件可独立核验 | 不切换活动画布；原生对象 ID 属于一个版本，重铺、导出和重开可能改变派生铜岛 ID；没有以名称替代版本绑定 |
| Simulation SDK、Python、Worker | `ngspice-engine.ts` 批处理、超时、取消；`ngspice_simulate` 用独立候选、模型绑定和原理图网表；随附 NumPy/SciPy、`python_run`、进程执行；当前新的 `simulation_experiment` 负责独立电路波形试验 | SI/PI 复用 ngspice 执行层，不经原理图回写路径。高计算量 FDTD 仅可选、局部、进程隔离；未引入后台长期作业或无限队列 |
| Tool Registry / Agent / Context | `server.ts::createSession`、`designTools`、PCB 阶段 allowlist、`load_skills`、TOON 结果摘要 | 不注入求解矩阵和预览数据；保留模型选择、布局和布线决策。工具在 `TOON` 转换之前返回简明、可定位数据 |
| Artifact / Frontend | `.boardx/sipi` 内容寻址结果、Runtime SQLite 聊天、React 展开卡片；同一结果无需再调用求解器 | 支持局部平面图、原始 ID、幅度、时域、显式反射端口 Smith、二维电位、理想线时域反射和已提供波形的折叠眼图。嘉立创画布联动高亮及三维场浏览待补 |

### PCB 数据可获取性矩阵

| 数据 | 原生可读 | 需要推导 / 实测状态 | 另需材料或人工依据 |
|---|---|---|---|
| PCB Outline / Cutout | Layer 11 的线、弧、多段线轮廓 | 支持已闭合直线轮廓及内部洞的独立投影；曲线或多个外框不作已验证 | 路由/仿真区域与真实板边制造公差 |
| Stackup / Copper | `getStackup` 提供 z 顺序、厚度、ID、名、类型 | 以 `unit: mil` 显式转换，多层与不对称可记录；不能仅从层名认定连续参考 | 版次、最终铜厚、导电率及其温度、粗糙度模型 |
| Dielectric | 厚度、材料名、Dk、tanδ 字段 | 软件标称值；0 tanδ 不被自动当作材料无损实测 | 批次、各向异性/频率依赖、Dk 测试方法、Dk/Df 表 |
| Solder Mask | 层、厚度、Dk/tanδ 设计值 | 裸微带算法不包含 mask；截面可显式加介质层 | 覆盖、阻焊实际厚度和固化频率参数 |
| Trace / Arc | 线段、弧端点、线宽、网络、层、`ArcAngle` | 线段长度与串接已核对，弧弦/扫角长度；曲线铜面积尚不用于二维栅格和中心线回流筛查 | 成品蚀刻偏差、局部电气参考、设计边沿 |
| Via | 位置、网络、外径、孔径、类型、盲孔规则名 | 已明确的标准通孔可绑定外层，长度/镀层须显式；盲埋、背钻、残桩、anti-pad 不能用估猜 | 成品孔径、镀铜厚度、逐层 padstack、背钻或微孔工艺 |
| Pad / Footprint / Component | ID、父组件、位号、旋转、焊盘形状及孔；部分场景组件/封装 UUID | 原生形状数组、中心和所有权可追溯；已有本地几何只覆盖已核实的轮廓与孔型；嵌入铜需证据 | 引脚参考面、安装/封装寄生、器件模型 |
| Copper Pour / Plane | `pours` 定义、`poured` 实际岛，以及 Gerber 证据 | 不用 Pour 声明当铜；实心、简单、证据绑定岛进入参考筛查/电阻片；热焊盘、复杂孔/曲边、网格、完整回流仍未覆盖 | 从 PCB 拆局部边界、地网络连接、焊盘注入面 |
| Keepout / Rules | 原生 regions、约束及部分网络、区域、网络对绑定 | 禁布区域不等同于铜洞，DRC 结果不等同于 RF 阻抗与回损 | 协议版本、速率、原厂拓扑和工程验收阈值 |
| Net / Differential Pair | 网络名、引脚网表；编辑器可能记录差分规则 | 核对信号/回流角色；新分析接受显式目标和有序对象。未可靠提取差分对声明，也不从 `_P`/`_N` 猜差分对 | 两端端口、极性、参考地、终端、驱动/接收配置与边沿 |

## 实现选型及升级条件

采用**统一结果契约 + Python 数值 SDK + 一个板级 Tool + 可选外部求解器**。原生 SDK 更适合稳定的单位转换、拓扑投影、矩阵和残差检查；Tool 更适合版本校验、取证、取消、缓存和前端；`python_run` 更适合自定义扫描、优化、统计及多场景比较；外部求解器保留网格、边界、驱动等底层控制。实现保留 CLI 用于复现。原生 Rust 可降低冷启动时间，但此处会复制已有数值库及包装；首轮没有证据表明需要改语言。MCP 可便于编辑器之外的消费，也会重复 Boardx 的 workspace/取消/授权/缓存和 Schema；先用已有 Tool，等外部消费者确定再复用同一契约。独立 SI/PI Agent 增加上下文与交接成本；先用 PCB Agent 按任务选方法，跨模型成本由基准实测后评估。

| 精度层 | 能回答的问题 | 升级触发 |
|---|---|---|
| 几何 | 已选路径长度/偏斜、转层 via 数、宽度变化、已选参考岛中心线间隙 | 缺参考证据/孔槽/换层、目标接近限制或用户需要物理量 |
| 解析 | 连续邻面、裸微带阻抗和每米传播延迟；需求给定宽度扫描 | 存在覆盖层、CPW、差分耦合、各种非对称叠层、局部不均匀介质 |
| 等效 / 波形 | 显式 DC 支路、频变 RLGC S 参数、带端接瞬态、Touchstone 模式转换；PDN 频域/负载阶跃；给定热阻的 DC 电热；有限样本眼图 | 铜皮显著分流、参考形状变化、RLC 模型不能描述谐振/包封/接口；不能用热阻网络替代三维热场或用折叠代替生成驱动波形 |
| 数值 | 二维横截面空气/实际介质两次电容矩阵，`L = C_air⁻¹/c²`，给出对称奇偶模；电阻片网格求 DC 电位和面平均密度 | 窄颈、槽、via/反焊盘、BGA/连接器、局部宽度过渡；建模/网格费用用局部窗口控制 |
| 全波 | 可选 openEMS 三维 PEC 裸微带宽度阶跃及显式对称通孔，正向 S、网格和边界差异 | 原生 PCB 通孔/反焊盘提取、复杂回流、连接器及仪器对照待补 |

输入模型的 `source`、温度/频率等条件、边界、注入端口个数、版本依据、方法、已解范围和收敛证据随结果保存。要素（板快照 ID、输入和文件摘要、求解契约版本）进缓存键；有效缓存复用，任何一个变化起新结果。该实现是**结果复用**，未做矩阵级增量重求解。无依据的参考平面、没镀层的过孔、缺关键有源激励、失败网格不会被悄悄补全。静电 2D 仍限矩形和沿 z 分层；PDN 电阻片只按明确端电极和连接链接组装。

### 高速接口建模与验收

| 家族 | 独立必备输入 |
|---|---|
| DDR3 / DDR4 | JEDEC/芯片版本与速度档、fly-by/点对点以及 ODT 场景、byte lane/时钟分组、每组采样电压与时序限制 |
| LPDDR4 / 4X / 5 | 实际电压、速率、封装和通道拓扑，区分 LPDDR5 的 WCK 和版本特定训练/驱动支持 |
| CSI、DSI、D-PHY | 先核实 PHY 类型和版本及 lane mode；D-PHY 的 HS 差分与 LP 单端需独立模型，不把 CSI/DSI 上层协议当成物理规范 |
| USB 2.0 / USB 3.x | 独立线对、速率、端接、连接器/线缆、均衡和实际频域/时域合规流程 |
| PCIe / HDMI | 代际、lane 速率、Tx/Rx/封装、连接器损耗预算、均衡及实际眼图/抖动模板；HDMI 核实 TMDS 或 FRL |
| Ethernet / LVDS | 确定 Ethernet PHY（板级接口与 MDI 不混），源负载、隔离磁件和合规端口；LVDS 明确拓扑及端接 |
| eMMC / SDIO | 版本、速率/模式、电压、时钟与数据映射、端接和厂商提出的板级时序条件 |

在记录中引用适用版本和厂商原文。当前工具不内置协议合规阈值；用户可用模型可编程自定义约束。`eye` 仅折叠有明确驱动器、接收器、激励、通道和采样相位的接收端波形，不会自动从任意几何、`S21` 或协议名生成眼图，不给 BER/抖动合规结论。

## 数值证据

Windows、CPython 3.14.3、NumPy 2.4.2/SciPy 1.17.1，预热库后重复 5 次；峰值内存为该基准进程截至该试验的工作集峰值，包含 Python/依赖和先前用例，不作逐求解器峰值比较。

| 实验 | 参考与验收 | 实测 |
|---|---|---|
| 50 Ω、1 ns 理想线 | ABCD 闭式、失配 Γ、群延迟 | 401 点中位 4.91 ms，最大延迟误差 7.51×10⁻²³ s，进程峰值 64.0 MiB |
| 同质带状对线 | 同介质 TEM `εeff=εr`；能量正交和奇偶模关系 | 中位 214.9 ms，εeff 最大代数误差 1.07×10⁻¹⁴；网格 0.933%、边界 0.027%；峰值 75.9 MiB。仅验证 TEM 关系，不证明制造阻抗精度 |
| 单线 H–J 实现 | scikit-rf 2.3.0 `MLine` 同公式、无色散 | 0.38 mm、h=0.2 mm、铜厚 35 µm、Dk=4.2：48.92851099071135 对 48.92851099071136 Ω；仅是实现交叉核对 |
| 裸微带二维静电 | 扩盒及网格变化，另算 H–J | 同尺寸静电 48.984 Ω；两组 C 矩阵变化 1.84% / 2.06%；不能从与解析接近推定实测精度 |
| RLC PDN | 闭式并联 RLC、转移 Z、反谐振频点误差不超过一次对数步距 | 301 点中位 20.04 ms、最大 Z 误差 7.94×10⁻¹⁵ Ω，进程峰值 75.9 MiB |
| DC 双电源、并联、多个负载、铜条与缩颈 | 节点闭式、均匀铜条 `R=L/(σwt)`（按电极单元中心间距）、KCL/功率守恒；显式 R 网络交叉 ngspice `.op` | Python 和 Runtime 定向用例通过；真实 PCB 数值见上例 |
| RC 负载阶跃 | ngspice 47、明确有限上升沿，核对稳态 3.29→3.19 V、压降 0.10 V | Runtime 跨引擎定向测试，误差限 10 µV；原始波形 gzip/base64、原始 SHA-256 和实际 deck 随结果保存，可重开并预览 |
| SI 有限上升沿反射 | 匹配源 + 50 Ω 理想线 + 75 Ω 负载；独立 ngspice `T` 元件 | 1 ns 单程、Γ=0.2；在首次传输和反射之后，与 ngspice 近/远端瞬态电压差在 1 µV 设定容限内 |
| 零厚带状线解析对照 | [Polar Cohn 椭圆积分公式](https://www.polarinstruments.com/support/cits/IPC1999.pdf)，W=0.5 mm、b=1 mm、εr=4.2 | 独立有限体积以 1 µm 铜近似零厚：49.02202 Ω vs 49.00602 Ω，差 0.0327%；只验证同类理想截面 |
| 接收机波形折叠 | ngspice 47 明确 PWL 激励、50 Ω 源与终端、1 pF 线性通道；10 位已知样本 | 采样中心开口约 0.5 V、阈值错点 0/10；空驱动依据拒绝。不是统计 BER 或真实协议波形验收 |
| 显式稳态电热 | 2 A、0.1 Ω、导体 α=0.004/K、10 K/W 向 20 °C 边界，闭式电热固定点 | 温升 `4/(1−0.016)` K，闭式与数值在 10⁻⁷ K 内，热量平衡与未收敛回执检查通过 |
| 局部 3D 宽度阶跃 | openEMS 0.37.0 Windows 2 线程：1–7 GHz，宽 1.8→0.8 mm、h=1 mm、εr=4.2 | Runtime 运行收敛 3/3；18,249/35,451/63,630 cells，4.82/8.47/4.61 s；复 S 最大网格变化 0.01940、边界变化 0.02117，预设验证门 0.08；最大 S11 幅度 0.19931。初始 MUR/馈电配置未衰减且波能异常，已拒绝。非实板标定 |

更多可重复检验在 `tests/test_sipi.py`、`apps/pi-runtime/src/pcb-sipi.test.ts`：阻抗突变、损耗线、Touchstone 非互易端口顺序、参考岛缺口、双供应和回流。独立网格或仪器实测一致性仍是进阶门槛。真实模型实验 `tests/sipi_agent_benchmark.mjs` 独立进程经系统代理发送两个合成案例，记录实际 Token、用时、工具调用、终止和数值验收；不能用开发机单模型两例代表跨模型成功率。

真实 `gpt-6.2-sol` 首轮 2/2 达到数值验收：DC 14.39 s / 48,744 Token / 2 个工具调用；理想线 36.80 s / 85,232 Token / 4 个工具调用（其中两次 Python 回读）。将终端反射系数和群延迟范围移入摘要后，复跑仍 2/2：DC 24.82 s / 50,452 Token / 2 次；理想线 28.70 s / 50,717 Token / 2 次。Token 是会话回执含缓存输入的总和；供应商未提供可用于核算的金额。一组前后小样本不能代表稳定时延或跨模型改善。隔离浏览器检查以真实 DC 工件切换底层/电位，并用实际 Agent 产物显示 Smith 图；无浏览器异常。

第三轮加入真实 `PCB1` 缓存快照，3/3 达到数值验收。真实板例 43.57 s / 107,512 Token / 4 个工具调用（技能、快照回读、两次物理工具）；模型输出正确负载电压、绑定原始版本，并定位最大压降段 `d736f05e16e628df`。`tests/sipi_agent_benchmark.mjs <PCB1-snapshot.json>` 可复跑。分组验证覆盖 Python SI/PI 16 个、Runtime SI/PI 7 个、保存版对照 15 个、原有 Runtime 的后半分组 91 个和 Python Runtime 6 个用例；Runtime 类型检查与前端生产构建通过。隔离浏览器在窄窗口渲染 1,152 个二维电位预览单元，并切换 TDR 与查看眼图，无控制台错误和水平溢出。

## 后续验收顺序

1. 实机核验更多版型的源数据：弧、盲埋/背钻、铺铜岛空洞、完整多层 padstack；对照 Gerber、钻孔和板厂叠层，再做原生区域提取、逐层电阻片连接和独立 FEM 对照。
2. 局部 3D 通孔过孔和连接器：冻结独立参考平面和端口，网格/边界扫描、参考版去嵌入、与测量或第二求解器对照；占用预算和失败应进入分析准入。
3. 接通真实 IBIS/封装/通道与材料模型；本领域的频依损耗、真实边沿、时序/抖动及协议测试需补实测定标。电热现有稳态热阻模型，扩展到场求解前需要实际边界与材料，不能由支路电流直接断言安全温升。
4. 补正式 PCB 画布联动、三维场可视化和矩阵级增量重算。扩大真实测试到多种板、不同模型，与隔离副本原生 DRC/保存和仪器量测配对。

参见 [外部求解器调研矩阵](pcb-sipi-solvers.md)。
