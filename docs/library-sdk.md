# Boardx 器件库 SDK

本 SDK 让 Agent 从资料生成可编程的 Symbol、Footprint、Device 草案，独立验证，预览，生成嘉立创原生候选，并在隔离工程中试验。它也能在绑定工程中搜索库、读取几何与导出当前库源码。实现状态见 `REQ-027`、`REQ-084`。

## 1. 架构决定

采用**共享基础设施，分离领域操作**。Python 包 `boardx.library` 是一个发现入口；`Symbol` 和 `Footprint` 提供各自的绘制及编辑方法，`Device` 表示型号、依赖及物理端子映射，库目录和生命周期由 Pi 工具及 EDA 适配器承担。符号、焊盘和 Device 不共享一份万能图元对象。当前一个 Pi Agent 管完整工作流，按需加载 `library-sdk` 指南。资料读取复用 `pdf`，计算复用 `python_run`，不会为了每条线或每个 pad 发送独立 Tool Call。

| 方案 | 表达、模型负担和效率 | 开发、维护和扩展 | 结论 |
|---|---|---|---|
| A. 完全统一对象和操作 | 发现简单；二维形状语义有重叠，但层、钻孔、电气端点和机械数据约束混在一起，容易把 PCB 制造值误填入符号或反过来 | 简单形状可复用；验证和适配需要在每个通用接口重新分支 | 只统一入口和工件生命周期 |
| B. 独立 SDK 与独立 Agent | 局部提示短，操作类型清晰；跨域映射增加交接与重复上下文 | 各自扩展容易；重复实现验证回执、版本和资料来源，分开写入增加不一致风险 | 不分开运行时；测试有收益之后可再设评审 Agent |
| C. 分领域接口、共享运行时和基础设施 | 地址、来源、工件、报告相同；符号与封装语义在方法上可见。动态 Python 将操作压缩成一份候选 | 与 SCH/PCB SDK 的 CLI、Python、目标核验相容；新后端或规则可独立加入 | 已实施 |
| D. 完全依赖官方 API 或纯文件格式 | 直接 API 适合调研与原生信号；纯格式便于离线批处理/差异审阅。二者都没有高层资料及硬门 | Beta 行为与客户端版本相关；纯格式嵌入并不证明库登记和重复放置 | 保持可切换的适配器边界，格式候选与原生业务验收分开 |

几何只共享没有领域歧义的操作（旋转、排列、数学与 PCB 单位转换）；原理图连接端点和 PCB 制造数学各自保留。中间模型以文档引用、端子 ID、草案对象和来源记录表示设计；原生格式只在边界生成。真实 Token 开销、调用次数和跨模型差异还没有端到端对照统计，架构表中的模型成本是工程预期。

## 2. 能力矩阵与版本

实机：**JLCEDA Pro 4.1.140.8cc86230**。来源是本机 `--help`、`doc api`、`doc format`、官方公开 [CLI Skill `0bbcd31`](https://github.com/easyeda/easyeda-cli-skill/tree/0bbcd31e0903db6b4ca2db35129d8a68fea27bb0)、[扩展稳定性](https://prodocs.lceda.cn/cn/api/guide/stability.html)、[原生文件规范](https://github.com/easyeda/easyeda-eprj3-format)。下列 `public` / Beta 为方法级标记，未推断各接口最早版本。

| 领域 | 官方入口 | 证据和运行边界 |
|---|---|---|
| CLI / 运行模式 | `open` 含 `.elib` 和本地工程、`invoke`、`doc api/external/format`、`format validate`；没有独立库 CRUD 命令组 | 本机 `open --mode` 分会话、`mode query --session` 可核对状态。已分别实测全离线工程副本和半离线本地库；线上鉴权和团队库未验证。`open` 成功后项目仍可能暂时为 `null`。 |
| Library / Category | `LIB_LibrariesList.get*LibraryUuid/getAllLibrariesList` 为 `public`；就绪状态、扩展库注册、`LIB_Classification` 树为 Beta | SDK 可按绑定工程列库。需区分权限、库未就绪、未知和无结果；未验证分类写入及跨团队同步。 |
| 搜索 | `LIB_{Symbol,Footprint,Device}.search/searchByProperties`、`LIB_Device.batchSearchDevices/getByLcscIds`，Beta | 批量及属性精确 Device 检索不覆盖工程库；官方降级结果可能不应用所有过滤。`library_sdk search` 提供分类型分页，未封装未验证的属性检索与远程写入。 |
| Symbol / Pin | [LIB_Symbol](https://prodocs.lceda.cn/cn/api/reference/pro-api.lib_symbol.html) 的 `create/get/modify/copy/delete/getGeometry`、`SCH_PrimitivePin` 为 Beta；图形亦有 `SCH_Primitive*` | SDK 支持几何、端点、文字、引脚样式、电气类型、可见性、子单元及属性草案；原生重开已验收 DBV 单单元的端点与名称。多单元文件生成和一次放置各子单元的端到端能力分开。 |
| Footprint / Pad | [LIB_Footprint](https://prodocs.lceda.cn/cn/api/reference/pro-api.lib_footprint.html) CRUD/几何 Beta；`PCB_PrimitivePad.create/delete` 是 `public`，读改多数 Beta | `create` 参数覆盖形状、层、孔、偏移、金属化和阻焊/钢网。几何投影不等同于完整源码。SDK 编译覆盖基础孔与铜轮廓，复杂镀槽及偏心孔需要另外校验制造结果。 |
| 库源码 / 编辑器 | `LIB_{Symbol,Footprint}.getDocumentSource/updateDocumentSource`、`openInEditor`、`DMT_EditorControl.openLibraryDocument`，Beta | 3.0 `esym/efoo`；`getDocumentSource` 可能返回当前未保存内容，`undefined` 不区分空条目和失败。半离线 `.elib` 已验证在活动编辑器中绘制符号和封装并保存、独立会话读回；封装允许重复放置。无编辑器的源码写回与全离线工程库持久化仍未通过。`SCH_Source*` 只证明页/实例的 Source 能力；未发现单独的公开库 Source 家族。官方 Skill 将部分 PCB/DMT Source 标为 Alpha。 |
| Wizard / 预览 | `generate*ByWizard` Beta，`≥4.1.109`；`getRenderImage` Beta | 向导要求活动库编辑页，会清空当前页/子单元；封装向导使用 mm，遇确认框时可能先返回 `false` 且之后执行。Symbol 预览支持 PNG/SVG。SDK 自己的 SVG 只表示草案几何。 |
| Device / Component / Model | [LIB_Device](https://prodocs.lceda.cn/cn/api/reference/pro-api.lib_device.html) CRUD/绑定、`LIB_3DModel`、`LIB_SimulationModel` CRUD Beta | `symbol` / `footprint` 关联接收 `(libraryUuid, uuid)`，另有 3D 模型和图像；装配和位号属于实例。SDK 不推断模型偏移或已关联状态。`Material` 未找到独立通用库接口，搜索只匹配材质渲染和板材一类。 |
| Pin-to-Pad | 官方 [引脚属性](https://prodocs.lceda.cn/cn/symbol/side-panel-right-pin-property/) 说明按编号匹配并允许逗号多编号；设备关联签名没有任意映射字段 | SDK `pin_map` 映射物理 pad ID，并转换／校验是否可用原生编号表达。支持在草案中表达重复编号、无连接、机械孔和多单元；复杂关系需实际 SCH→PCB 验证。 |
| 文件交换与版本 | [`SYS_FileManager.importLibrary`](https://prodocs.lceda.cn/cn/api/reference/pro-api.sys_filemanager.importlibrary.html) Beta，`≥4.1.117`；器件文件导出 `public`，符号/封装对应接口 Beta | `.elibz/.elibz2` 导入只支持个人库、可写团队库；不支持 `project`、系统库或收藏视图。同名导入按更新处理，属性可覆盖，须先核对冲突。导出说明含团队库下载权限。真实导入及依赖往返未验收。`.eprj2` 不直接修改；`.eprj3` 支持受控副本和文件级留痕。 |
| 项目嵌入及转换 | `doc format` 说明 `SYMBOL` / `FOOTPRINT` / `DEVICE` 块及 Pin/Pad/Attr；`PCB_Document.importChanges(schematicUuid?, force?)` 为 `public` | 本轮真实离线验证嵌入器件出现在原理图、向 PCB 导入、盘上留存并在新会话读回。独立库能否搜索／再次放置不等价于已嵌入对象。原生强制导入的成功返回必须配合 PCB 图元和网表回读。 |

`.eprj3` 的 `DOCHEAD.version`、`ticket`、对象 UUID、库 UUID、实例 ID 和工件内容摘要用途各异。`patch` 保留未知原子、引用与原始记录，生成候选；不把预检查摘要视为 EDA 原生并发条件更新。临时连接失败时保留证据，先回读再操作，禁止自动重发未知结果的写入。

## 3. API 和运行方式

用现有 `python_run` 或内置 Python 导入：

```python
from boardx.library import Bundle, Device, Footprint, Hole, Source, Symbol, mm, mil, pcb_view, rotate, row, validate
```

- `Symbol.pin(number, name, at, inward=..., length=..., electrical=..., source=...)`：`at` 为线接入的外端，`inward` 从外端指向本体，0° 向右，90° 向上。坐标用 **10 mil**，Y 向上。图元是 `line/path/polygon/rect/circle/arc/text`；支持 `attribute`、`edit_pin`、`edit_graphic` 和 `remove`。`units` 是有序子单元名。不要把写盘角度直接当原生画布 API 的角度。
- `Footprint.pad(number, at, size, shape=..., source=...)`：存储整数 **nm**、PCB 顶视 +Y 向上，用 `mm` 或 `mil` 换算。`shape` 为 `rect/roundrect/circle/ellipse/oval/polygon`；自定义多边形是本地坐标。`Hole` 明列长、短轴、镀层、偏移、相对旋转和来源。`mask`、`paste` 为顶/底扩展值，`None` 意味继承板级规则。支持 `graphic`、`edit_pad`、`edit_graphic` 和 `remove`。`corner_radius` 在草案中仍是 nm；4.1.140 的 Gerber 使用原生 `defaultPad.radius` 作为半短边的百分比。将原生文档中标注的 mil 直接写入会得到尺寸正确、圆角偏小的铜盘。
- 显式钢网开口可用 `Footprint.graphic("rect", [左下, 右上], layer="top_paste", solid=True, width=0, corner_radius=mm(0.05), source="stencil")`。角半径严格小于半短边；对应原生 `FILL` 的四段圆弧。此图元会和焊盘自带的开口一起出现在默认导出中。`sn74lvc1g04dbvr.py <draft.json> --explicit-stencil` 可生成五个独立开口，用于试验工程的钢网单层导出。
- `EPCB_LayerId` 常用映射：顶/底铜 1/2、丝印 3/4、阻焊 5/6、钢网 7/8、装配 9/10、多层 12、文档 13、机械 14、孔 47、元件外形 48。未发现 `COURTYARD` 独立枚举。草案上层角色与 EDA 物理层是显式映射；原生 PCB 文件使用 **mil**，4 位小数，单次舍入小于 1.27 nm。
- `Device` 的 refs 使用草案文档 ID，`pin_map` 使用草案引脚 ID → 物理焊盘 ID。`Bundle.sources` 区分 `pin_table/mechanical/land_pattern/formula/user/board_rule`；`formula` 的依据可追溯。`expected_pins` 与 `expected_lands` 应独立录入。任何未解决的资料矛盾归入 `unresolved`，可预览但阻止编译。
- 工具 `library_sdk`：`libraries/search/get`（绑定工程）；`validate/preview/compile/inspect/patch/embed`（可以离线）。后者读取工作区相对路径，生成到 `artifacts/library/candidate-*`，包含报告和可按需打开的 SVG/源码。`embed` 另需 `sheetPath`、`designator`，以及单单元的 `at` 或多单元的 `unitsAt: {"A":[300,-250],"B":[390,-250],"PWR":[350,-330]}`，只输出候选 `.esch2`。`patch` 文件为 `{ "revision": "…", "uuid": "…", "edits": [["PAD", "原生图元ID", {"centerX": 10.75}]] }`，是低层源文件候选，不替代制造审核。
- 本地版本库：`catalog_save` 保存通过校验的 Boardx 草案，`catalog_list` 按名称、料号、厂商和封装搜索，`catalog_get` 导出指定修订，`catalog_clone` 分配新的器件／图元身份并保留映射，`catalog_archive` 可归档和恢复。活动条目按厂商、料号和封装唯一；不同修订不改变引用；修改需携带上一修订号，完全相同的重复保存幂等。新料号的复制件从待确认草案开始。数据库在项目 `.boardx/library-sdk.sqlite`，不写任何 EDA 数据库。
- `project_copy` 在 `embed` 的请求之上加 `manifestPath`，接受工作区根目录或子目录内的 `.eprj3` 工程和关联 `.esch2`。严格源校验成功、复制前二次核对源工程文件一致后，返回新目录及 `copiedManifest`。该副本不自动打开；`isolated_project_copy` 不是原生保存重开回执。超出已知目录或重定向不作为工程内容复制。

- `verify_device` 只读绑定的原生工程会话，输入 `libraryUuid`、`uuid` 和器件精确 `name`。它分别验证搜索结果、Device `get` 和 Symbol／Footprint 的库引用与源码身份；使用所有符号子单元的真实引脚编号和封装 PAD ID，展开逗号多编号及重复焊盘编号，列出未映射端点和无编号焊盘。回执标记当前编号关系、源码摘要和 `persistedVerified:false`、`manufacturingVerified:false`，因为当前源码可能含未保存改动。封装搜索使用独立于 Symbol／Device 的五参数分页契约。

- `elib_dependencies` 对工作区内已关闭的 `.elib` 副本读取依赖，输入 `inputPath`、`kind`（`symbol` 或 `footprint`）、32 位库件 `uuid`，可选 `limit`。Device 的 UUID 属性与结构化引用一致、且源字段指向同库时才计为确认；另列出目标的歧义引用和未解析的库内记录计数。回执带副本字节摘要，只覆盖该 `.elib`；未扫描工程或其它库，也不授予原生删除许可。

- `project_usage` 在同样输入上增加一份已保存的文件夹工程 `manifestPath` 与准确的源 `libraryUuid`（如 `默认`，与库副本文件名可以不同）。按清单核对原理图和 PCB 的保存文档，从放置实例沿 Device 及主 Symbol／Footprint 关联找到内嵌 `META.source`，与 `.elib` 反向依赖交叉核对。结果区分确认、缺少证据、冲突和无法归属，附清单与图纸摘要；清单缺页或文档身份不符时整次失败。仅覆盖该副本的保存图纸及主关联，不检查变体、其他工程或其他库；`deletionVerified` 始终为 `false`。

- `publish_copy` 接收 `inputPath` 及工作区内 `templateLibraryPath`。模板是已关闭、没有事务旁文件的 SQLite 格式 `.elib` 副本；目标是新注册的 `Boardx-Library-<id>.elib`，默认位于 Windows `Documents/LCEDA-Pro/libraries`（其它受信的个人库目录可由运行环境配置 `BOARDX_JLCEDA_LIBRARY_DIR`）。先过 SDK 制造硬门与嘉立创源码格式检查，再通过官方 CLI 半离线写入新库的活动编辑页。分别保存并在独立会话核对两项图元和 Device 依赖后，才返回 `persisted_on_library_copy`。中断或不一致保留候选、库副本和 `native-publish.json`，返回 `library_copy_reconcile_required`，不重发。`export_device` 可通过官方接口把指定器件导出为 `.elibz2` 或 `.elibz`；目标库访问或下载权限不足时返回失败。

- `import_device_copy` 接收单器件交换包路径 `inputPath`、预期精确 `name` 和 `templateLibraryPath`。使用 `extractLibInfo` 核对一个 Device、一个 Symbol、一个 Footprint，查询模板确认无同名条目后才派发官方导入。只接受新建 `.elib` 的 `create` 回执，独立会话再核对新 UUID、依赖和原生几何。首次发布、交换包往返、工程放置与制造批准分别记录。

```powershell
$py = 'src-tauri/resources/python/python.exe'
New-Item -ItemType Directory -Path artifacts/library/ti-demo
& $py -I -X utf8 docs/examples/library/sn74lvc1g04dbvr.py artifacts/library/ti-demo/draft.json
& $py -I -X utf8 -m boardx.library validate artifacts/library/ti-demo/draft.json
& $py -I -X utf8 -m boardx.library preview artifacts/library/ti-demo/draft.json artifacts/library/ti-demo
& $py -I -X utf8 -m boardx.library compile artifacts/library/ti-demo/draft.json artifacts/library/ti-demo
```

## 4. 资料、验证和 Benchmark

**真实器件：** [TI SN74LVC1G04DBVR 脚本](examples/library/sn74lvc1g04dbvr.py) 使用 [TI SCES214AF 数据手册](https://www.ti.com/lit/ds/symlink/sn74lvc1g04.pdf)：p3 的 DBV 顶视图和引脚表；p34 的机械轮廓；p35 的 PCB land pattern；p36 的钢网。`±1.300 mm` 列中心、`0.950 mm` 行距、`1.100 × 0.600 mm / R0.050 mm` 焊盘均来自推荐板图，未把机械引脚尺寸当 land pattern。独立原生 `format validate` 为 **0 错误，0 警告**。真实 `.eprj3` 副本中 `U77` 有 5 个引脚、5 个 PCB 焊盘，源码生成、SCH 图面回读、原生 PCB 导入和新会话回读匹配。第二份隔离副本在引脚 2、3、4、5 上建立四个不同网名，PCB 画布及原生网表保存重开后仍逐脚匹配，引脚 1 保持空网；显式 PCB 保存返回 `true`。完整记录为 `Temp/opencode/boardx-lib-live-0a113c9c/net-transfer-evidence.json`。

**原生视觉：** 隔离副本保存并重开后用 `sch_Document.renderRegion` 得到 DBV 的 PNG。首轮直接暴露标签重叠；修改符号比例并让实例沿用 `Designator/Name` 的显式标签配置后，图像进一步暴露原生 `POLY.closed` 未画出最后一条边。显式写入闭合顶点后，原生图上三角形、反相圆圈、NC、五个脚号及电源引脚连接均可读。复验记录和图像：`Temp/opencode/boardx-lib-live-26d728de/{live-evidence.json,native-symbol.png}`。

**制造导出：** 新隔离副本经 SCH→PCB、保存、独立重开，再由 `pcb_ManufactureData.getGerberFile` 导出。`tests/library_dbv_gerber.py` 对照独立资料：五个铜盘 `1.100 × 0.600 mm / R0.050 mm`、五个阻焊开口 `1.200 × 0.700 mm / R0.100 mm` 均通过；旧编码的铜圆角仅 `0.005905 mm`。三个顶层文件的中心位置均通过，20 nm 量化容差；纯贴片试样没有钻孔文件。**钢网未达标**：五个开口宽高均为 `1.100 × 0.600 mm`，但导出为直角；TI p36 要求示例圆角 `R0.050 mm`。复验命令为 `python.exe -I -X utf8 tests/library_dbv_gerber.py <native-gerber.zip> <live-evidence.json>`；当前整体返回失败，并保留逐层测量及五个钢网差异，见 `Temp/opencode/boardx-lib-live-b91abaf6/gerber-datasheet-check.json`。不能据此批准该试样生产。

额外的显式钢网轮廓试验生成了五个 `R0.050 mm` 圆角区域，但客户端同时输出了同样宽高的五个直角闪点；两者叠加后的外缘仍为直角。第二份副本将 PCB 封装内的助焊扩展改为 `−0.100 mm`，重新读取后的默认导出仍有原尺寸直角闪点。复验脚本逐弧核对区域，并拒绝任何超出圆角轮廓的叠加闪点。实验记录：`Temp/opencode/boardx-lib-live-{a14b848e,e3b34046}/gerber-datasheet-check.json`。

**单独导出顶层钢网已通过。** 用官方 `getGerberFile` 的 `layers`／`objects` 参数，仅导出顶层钢网及实心区域，排除自动 `Pad` 闪点。Boardx SDK 直接生成的新试样通过 SCH→PCB、保存、独立重开和实机复验：五个 `1.100 × 0.600 mm / R0.050 mm` 圆角区域的中心均与 PCB 回读一致，无额外闪点。对同一副本执行默认导出，五个直角闪点仍出现。复验脚本：`node tests/library_sdk_live.mjs <project.eprj3> <draft.json> U77 --stencil-only`、`python.exe -I -X utf8 tests/library_dbv_gerber.py <native-stencil.zip> <stencil-evidence.json> --stencil-only`。直接生成试样记录在 `Temp/opencode/boardx-lib-live-fdc22b11/{live-evidence.json,stencil-datasheet-check.json,gerber-datasheet-check.json}`；原生库源码严格检查为 0 错误、0 警告。此过滤是整层生效；混用显式开口和自动焊盘开口的板会遗漏后者，当前 SDK 不会自动替换全板默认 Gerber 或标记可生产。

**非镀槽压力用例：** 另在合成 DBV 试样增加一个无编号机械槽，非原厂器件的一部分。保存重开后，Excellon 只生成 `Drill_NPTH_Through.DRL`，`G85` 的 Ø0.500 mm 刀具和 1.000 mm 端点距离形成 1.500 mm 槽，总长、方向和定位均匹配。顶铜和底铜仍各生成一个额外 Ø0.400 mm 铜闪点；即使名义上落在槽的钻削范围内，也不能把原始铜层称为无铜。这将钻孔几何通过与铜层未达预期分别记录在 `Temp/opencode/boardx-lib-live-a01c05e8/npth-measurements.json`。

**多单元 SOIC：** [LM358BDR 脚本](examples/library/lm358bdr.py) 用 SLOS068AB p3、p54、p55。独立原生严格校验 **0 错误、0 警告**；嘉立创识别 `LM358B.1/.2/.3` 三单元共用同一 `Unique ID`。原理图显示 3+3+2 个引脚，PCB 仅导入一个 `U77`、8 个编号及中心正确的焊盘，PCB 显式保存成功，新会话重复得到相同结果。此用例未连接信号网；记录为 `Temp/opencode/boardx-lib-live-107dacaa/live-evidence.json`。

**硬门：** 不以视觉分数抵消引脚、映射、尺寸、方向或来源错误。输入限定、文件格式检查、草案验证、原生回读是四层。丝印重叠目前使用保守的包围盒提示；复杂铜形间距、带孔和复合铜面的制造验证、实物公差、装配工艺和生产审批仍需工程验证。

**Benchmark：** `tests/library_sdk_bench.py` 给出可重跑的本地工件、预览、编译与复查性能，另含 [Vishay CRCW0603](examples/library/crcw0603.py) 和 [TI LM358BDR](examples/library/lm358bdr.py)。前者用原厂回流推荐焊盘尺寸并验证两端对称；后者用三个子部件共享同一个封装、八个独立引脚。九次/组的样本（Windows 内置 Python，本地中位数，毫秒）：

| 用例 | 引脚／焊盘 | 验证 | 编译（含验证） | 源码回读 | SVG |
|---|---:|---:|---:|---:|---:|
| TI DBV0005A | 5 / 5 | 0.551 | 2.256 | 0.996 | 0.798 |
| Vishay CRCW0603 | 2 / 2 | 0.317 | 1.502 | 0.496 | 0.321 |
| TI LM358BDR | 8 / 8 | 0.624 | 2.944 | 1.399 | 1.174 |
| 合成网格 2×2 | 4 / 4 | 0.256 | 1.718 | 0.559 | 0.554 |
| 合成网格 8×8 | 64 / 64 | 6.778 | 15.901 | 12.778 | 8.175 |
| 合成网格 16×16 | 256 / 256 | 72.996 | 106.751 | 48.999 | 44.745 |

观察到密集用例的间距全对枚举后，改用按 X 轴边界扫查。用 256 个随机包围盒在 4 种间距阈值下和全对枚举核对，命中集合一致。新版九次本地复跑，16×16 的校验中位数 **19.696 ms**、编译 **47.833 ms**；上表为优化前基线。新版另用原生严格格式检查通过组合 `STRING`、圆填充、三点弧和无铜非镀槽的结构（0 错误、0 警告）；该组合仍非制造导出证据。

反例：故意镜像焊盘被 `land_dimensions` 拒绝；另保留 [TI YZP0005 双资料差异](../tests/fixtures/library-yzp0005-holdout.json)：p3 的 YZP 图、表对 `A1` 标注不同，且 PCB land pattern 未显示表内的 `B2`，SDK 必须阻止把冲突当确定的生产输出。这是带已知答案的资料冲突回归。

**未知器件真实 Agent：** `tests/library_agent_live.mjs` 启动独立 Pi Runtime，外部连接限定本机系统代理。TI TPS7A2012PYCJR DSBGA 为独立输入，模型只看到 PDF 和试题，不提供引脚/几何参考答案。第一次 `gpt-6.2-sol` 在 **190.2 s** 对话时限内完成草案和 SVG，结束消息超时。人工复核四个引脚名、四个映射、0.350 mm 间距、四个 Ø0.180 mm 铜面和页码均匹配；阻焊、钢网及制造间距未知被 SDK 阻止编译。工具开始 29 次，其中 PDF 16 次、Python 6 次；由观测发现模型花多次读取 SDK 签名，随后在按需提示中加入最小构造签名和结果边界。此轮无完整对话、Token 或跨模型排名，不视为产品全流程通过。记录：`Temp/opencode/boardx-library-agent-6yptGr/`。

同模型资料提取基线（标准 JSON，不生成可供 EDA 使用的原生工件）两次通过：**77.05 s / 14 次工具**、**94.48 s / 24 次工具**。第二轮记录 11 次模型请求，供应商返回 47,241 非缓存输入、3,121 输出、295,186 缓存读取，合计 345,548 Token。SDK 第二轮 **221.43 s / 34 次工具**，草案通过独立几何与映射评分、回复完成，制造条件仍明确阻止编译。快速模型 `deepseek-v4.1-flash-1214` 返回 403 `insufficient_user_quota`，无可评分输出。两条路线产物不同，此对照只支持资料提取、工具与上下文成本的观察，不能用耗时直接排名生产全链路。记录：`Temp/opencode/boardx-library-agent-{Dtkhiz,hsgFSl,NDogOX,kgMWow}/benchmark.json`。

第三轮 SDK 带调用追踪：**230.87 s / 33 次工具 / 21 次模型请求**，草案也通过独立评分。供应商返回 67,423 非缓存输入、7,110 输出、984,093 缓存读取，共 1,058,626 Token；原生编译仍被资料硬门阻止。此轮原始摘要 `Temp/opencode/boardx-library-agent-UnCXnM/benchmark.json`，SHA-256 `e5c1fcbcd0a5d5e82a9d9135a38613492941898e9b1425aace75cc576d5b30a6`。PDF 页查找、运行时自我发现与重复读取源码是主要观察项，当前证据不支持宣称 SDK 降低对话成本。

`gpt-6.2-astra` 的同题 raw 基线完成回复并通过独立评分，**90.98 s / 26 次工具 / 12 次模型请求**。SDK 路线 **211.01 s / 37 次工具 / 21 次模型请求**，生成可评分草案和符号／封装 SVG，独立几何、来源与映射通过，制造条件不足正确阻断编译，最终回复超时。供应商用量分别覆盖 **11/12** 与 **20/21** 次请求，已观测 **342,577** 与 **839,817** Token，仅作部分用量。运行器随后等待完成态追踪落盘并按请求 ID 关联，不将缺失值补零。证据：`Temp/opencode/boardx-library-agent-{6pafo1,B1UK51}/benchmark.json`。

**同交付范围复跑。** `sdk-projection` 和 `raw-projection` 只评分同一个 `deliverable.json`：同版资料、240 秒预算、同四脚顶视、铜盘及 Pin-to-Pad、同独立评分器；预览、原生编译和制造不在这一比较范围。四条有效运行都完成并通过，供应商用量覆满：

| 模型 | 路线 | 墙钟（s） | 有用量请求 | 总 Token |
|---|---|---:|---:|---:|
| `gpt-6.2-sol` | SDK | 209.969 | 11/11 | 362,658 |
| `gpt-6.2-sol` | 标准库基线 | 123.053 | 7/7 | 183,721 |
| `gpt-6.2-astra` | SDK | 207.490 | 10/10 | 303,368 |
| `gpt-6.2-astra` | 标准库基线 | 199.306 | 13/13 | 363,890 |

两条 SDK Trace 实际调用 `boardx.library`；两条入表基线均未加载 SDK 指南、调用 SDK 工具或导入 SDK。较早两条基线调用了 SDK 指南，作为控法失败保留，不能纳入上表；其中 Sol 另一次在 240 秒中止，用量仅 11/12。运行器对基线隐藏 `library_sdk` 并拒绝 Trace 中偏离方法的运行，仍保留部分工件与用量证据。每格只有一次有效样本，不说明跨器件的速度或费用排序。证据目录：`Temp/opencode/boardx-library-agent-{Ilm8MF,eytBRw,8p77j0,fmCKoG,5BvoFS}/`。

**复验命令：** `python.exe -I -X utf8 tests/test_library_sdk.py`，`npm run test:library`（`apps/pi-runtime` 下），`python.exe -I -X utf8 tests/library_sdk_bench.py`。`tests/library_sdk_live.mjs` 仅允许运行在 `Temp/opencode/boardx-lib-live-*/` 的新副本；它记录每步官方回执、耗时、项目绑定与会话清理。见[机器可读验证摘要](examples/library/validation-results.json)。

## 5. 已知缺项

**半离线布局方向反例。** 首轮 `library_sdk.publish_copy` 对 `SN74LVC1G04DBVR` 严格格式检查 0/0，符号、封装、Device 写入隔离库后可在新会话读回。两类 `LIB_*.updateDocumentSource` 直接写回均未持久化候选图元，活动编辑页的 `SYS_FileManager.setDocumentSource` 加域内保存则成功。隔离模板与 `默认.elib` SHA-256 不变，SQLite 只读核对同库关联、原厂料号和数据手册链接。然而将首轮库件实际放进工程后，符号的原生 Y 坐标与草案方向相反；保存重开只能证明此前写入了数据，不能支持该副本通过。产品发布现将编译坐标转换到独立编辑页坐标，并在建立 Device 关联前和独立重开后分别核对各单元的原生引脚方向、标签及端点。反例：`Temp/opencode/boardx-library-publish-6e14c0b7/runtime-publish-1798424236179.json` 和 `Temp/opencode/boardx-lib-live-published2ac90d10/published-device-evidence.json`。

**修正版产品发布和实际转板。** 新库 `Boardx-Library-ade9a3a97c519a46` 的 TI DBV 草案通过原生格式 0/0，两次原生引脚坐标验证和独立库会话。由该库放置 `U77` 时，5 个原理图引脚端点与草案一致，VCC 位于 GND 上方；PCB 转换及保存返回 `true`。独立读取磁盘原理图及 PCB，其三项嵌入源引用都指回本次 `.elib`，原件散列未变；四个有名网逐脚正确，引脚 1 的 `PAD_NET` 为空。产品回执：`Temp/opencode/boardx-library-publish-6e14c0b7/runtime-publish-1798425187123.json`。工程试验和磁盘报告：`Temp/opencode/boardx-lib-live-published4e982d8a/`。`tests/library_sdk_live.mjs` 使用 `--published-device <native-publish.json>` 在新隔离工程放置、布网及转板，使用 `--published-device-reopen <native-publish.json>` 复验已保存的同一工程。

**半离线发布器件的默认 Gerber 正例。** 独立重开同一 `.eprj3` 后，回读 5 个引脚、焊盘及网络通过，由原生 `getGerberFile` 默认参数导出。独立脚本核对顶层 **5 个圆角铜盘、5 个阻焊开口、5 个圆角钢网开口**，差异为 0、未使用钢网对象过滤。测得铜与钢网均为 `1.100 × 0.600 mm / R0.050 mm`，阻焊为 `1.200 × 0.700 mm / R0.100 mm`。此结果只覆盖本试样及其导入路径；旧直接嵌入夹具的直角钢网反例仍成立，两路径差异的因果尚未定标。重开回执 `published-device-reopen-e9fed59b.json` 和审核 `published-gerber-datasheet-check.json` 同目录可查。原生 PNG 确认反相符号轮廓闭合、反相圈和 NC 可见；用于电气测试的网标与文本有重叠，未把该截图记为版面合格。

**半离线发布路径的合成非镀槽对照。** 将同一合成槽夹具通过 `publish_copy` 写入新库，并在独立 `.eprj3` 放置、连线、转板、保存重开。五个电气焊盘的网络和无编号槽正确；默认制造包中唯一 Excellon 槽被归为 NPTH、宽 `0.500 mm`、长 `1.500 mm`、刀具行程及位置正确。DBV 五个圆角钢网通过，但原始顶/底铜各有一个 Ø`0.400 mm` 闪点，几何上完全落在切槽内；顶/底阻焊也各有一个额外 Ø`0.5016 mm` 开口。离线复验补齐了底层阻焊检查；仅有底阻焊异常的合成包也会被拒绝。复验：`tests/library_dbv_gerber.py <archive> <receipt> --npth-fixture`；报告 `Temp/opencode/boardx-lib-live-npthpublished29cf21/published-npth-manufacturing-two-sided.json`。

**离线验收基准。** 从上述原始归档的四个受影响层各移除唯一的槽位闪点，得到干净合成对照；原始 Excellon、钢网及其他归档成员逐字节保留。干净包通过；顶铜、底铜、顶阻焊、底阻焊各单独恢复一个闪点时均拒绝。这个双面验收要求底层铜和阻焊文件显式存在，空文件层须有有效 Gerber 头尾；缺层不能作为无图元证据。从归档可确定性重建：`python -I -X utf8 tests/library_npth_replay.py <native-gerber.zip> <published-device-evidence.json> <new-output-directory>`。报告和五个 ZIP 见 `Temp/opencode/boardx-library-npth-controls-v1/`。该干净包只验收审计器；实机复验仍须用未改写的新原生 Gerber、Excellon 和相符回执运行 `library_dbv_gerber.py --npth-fixture`。

该槽夹具的 Excellon 验收只接受明确非镀、单位与精度匹配、绝对坐标的一条 `G85`，用实际刀径和行程计算总长。附加铣削、切换到增量坐标、冲突的镀属性、不明确的坐标精度及异常刀具定义一律阻断；此规则只适用于该夹具。两个原始归档的非镀槽仍测得 `0.500 × 1.500 mm`，整包判定仍因原始铜和阻焊图元失败。

**受管制造回执绑定（离线验证）。** `tests/library_managed_export.py` 额外核对所选工程清单、保存版 PCB、保存回执原始字节和未改写的制造 ZIP，再调用上述双面审计。会话／工程／PCB ID 和本次采集 ID 必须来自独立的受管目标与采集上下文。保存回执 `kind: boardx-managed-pcb-save-v1` 需要 `sessionId`、`captureId`、`saved: true`、`snapshot`；快照含 `projectUuid`、`pcbUuid`、`manifestSha256`、`pcbSha256`。导出回执 `kind: boardx-managed-gerber-v1` 需要同一会话与采集 ID、默认原生导出 `method: pcb_ManufactureData.getGerberFile/default`、一致的 `before`/`after` 快照、`saveReceiptSha256`、`archive: {sha256, bytes}` 和 `placement: {instanceId, designator, rotation}`。审计坐标取自落盘 PCB 的器件位置。

使用捆绑 Python 运行 `tests/library_managed_export.py <archive> <manifest> <save-receipt> <export-receipt> --session-id <id> --project-uuid <id> --pcb-uuid <id> --capture-id <32-hex> --designator U77`。退出码 `0` 表示绑定与制造均通过，`1` 表示绑定通过但制造不合格，`2` 表示回执或输入不匹配、未进入制造审计。它验证可信采集路径所保存工件的一致性，不认证任意 JSON 的来源。当前报告使用离线模拟回执：干净合成包通过，旧原生 ZIP 即使回执绑定匹配仍有四层制造差异。尚无新受管原生回执。

**原生产品读取与导出。** `verify_device` 实机核对旧双脚夹具的两项原生映射；`export_device` 使用官方接口导出该器件 `.elibz2`（7,332 字节），并核对工件 SHA-256。源库未改变。回执：`Temp/opencode/boardx-library-publish-6e14c0b7/runtime-read-1798424444139.json`。导出与新库导入分别验收。

**TI DBV 交换包经产品接口往返。** 从已发布库核对五个 Pin-to-Pad 后，`export_device` 生成 8,595 字节 `.elibz2`。`import_device_copy` 在另一新库 `Boardx-Library-e201dd3e5ad06e1f` 得到三项新 UUID，关闭后按名读回器件关联以及符号／封装几何；源库、交换包与输入模板的散列均不变。回执：`Temp/opencode/boardx-library-publish-6e14c0b7/{runtime-read-1798425880061.json,product-import-1798426456403.json}`。

**原生器件生命周期隔离对照。** 在独立 `.elib` 副本中 `LIB_Device.copy` 新建器件，独立会话证实它与原器件共用符号和封装 UUID。`LIB_Device.modify` 先只给新名称，再传分类与描述，均返回 `false`；重新按旧、新名称读回确认未改名。仅对本轮生成的复制品执行 `delete`，返回 `true`；独立重开按名称及 UUID 均不可见，原器件和共享依赖仍可读，源库散列不变。复制与删除的对照不开放已有库写入。证据：`Temp/opencode/boardx-library-publish-6e14c0b7/Boardx-Library-98485a500aa2ddb3-lifecycle-resume-{1798426845318,1798426917080}.json`。

**3D 文件写入和库对象注册仍须分开验收。** `LIB_3DModel.create` 为非对称合成 OBJ 返回 `文件名|目录`，文件确实落盘；同一会话与独立会话按标识不能读回对象，按目录搜索无项，按隔离库搜索遇超时。另在测试副本将创建回执的标识交给 `LIB_Footprint.modify`，方法返回 `true`，但独立会话的封装元数据和源码均无该模型引用。不能把这条路径作为持久化绑定，也未验证板级 3D 导出。证据：`Temp/opencode/boardx-library-publish-6e14c0b7/Boardx-Library-9fab1db85137c87e-model3d-verify-1798428098663.json`。

**半离线 `.elib` 已可保存 Symbol 和 Device 关联。** 在既有 `默认.elib` 中用 `LIB_Symbol.create/openInEditor` 新建符号、绘制两个被动引脚 `1/A`、`2/B` 及矩形轮廓。`SCH_Document.save()` 返回 `true`；关闭后新会话按 UUID 与精确名称读回符号，并匹配几何及原生源码。用公开 `LIB_Device.create` 的两个 `{uuid, libraryUuid}` 引用把该符号和既有双焊盘封装关联。创建会话销毁后，隔离工程的新会话可按名称和 UUID 找到同一器件；`LIB_Device.search` 回显器件及两项依赖的 `libraryUuid` 都为 `默认`。`get` 对同库对象可能回显 `null` 或空字符串，库归属需用指定库的搜索及原 UUID 交叉核对。只读检查 `.elib` 的三条库项及器件 `Symbol` / `Footprint` 属性，均指向原 UUID。CLI 回执和试验脚本：`Temp/opencode/boardx-elib-device-live-9c0a74ed/`。

**同一 `.elib` 器件通过半离线 SCH→PCB 与保存重开。** 在新 `.eprj3` 副本内将按名称检索的同一 Device 放置两次。客户端创建后回显的默认位号都是 `X`，唯一 ID 为空；用 `SCH_PrimitiveComponent.modify` 显式写入 `X1`、`X2` 和各自唯一 ID，再按实际引脚坐标连四条独立网络。原理图和 PCB 保存均返回 `true`；`PCB_Document.importChanges(undefined, true)` 返回 `true`。新会话的原理图网表、PCB 网表、四个焊盘的归属、编号、坐标、形状和 `PAD_NET` 落盘记录一致。两实例引用同一个工程内嵌封装 `2503b79030e63fa4`；SCH、PCB 保存文件中的 `SYMBOL`、`DEVICE`、`FOOTPRINT` 元数据均以 `源项 UUID|默认` 回指同一独立库，且 PCB 与 SCH 共用该内嵌器件关联。工程放置及转换前后 `.elib` 的 SHA-256 不变；仅隔离副本的清单、P1 和 PCB1 改变。证据：`Temp/opencode/boardx-elib-device-live-9c0a74ed/device-summary.json`。该目录 `device.mjs reopen` 可只读复验现有副本，`disk_check.py` 独立核对落盘；创建与转板阶段不应在已验收副本上复跑。

**半离线本地库封装可直接重复放置。** 从 `默认.elib` 按名称和 UUID 确认原封装后，使用官方 `PCB_PrimitiveComponent.create({libraryType:'4',libraryUuid:'默认',uuid},…)` 在新的 PCB1 副本以 0°、90° 各放置一次。保存返回 `true`；独立会话读回相同的两个实例 ID、各两个焊盘及正确的旋转坐标。客户端在 PCB 内将库封装映射为共享的嵌入 UUID `b076f2cd241e19ad`，不同于独立库 UUID `8e56837b4d6f45a5a7d851359c74ce9f`；两次放置的 PAD 后缀与 `.elib` 原始焊盘 ID 匹配，落盘嵌入文档也保留两个焊盘的形状和尺寸。试验只改变副本 `PCB1.epcb2` 和工程清单的 `profile`，源 `.elib` 的 SHA-256 不变。证据：`Temp/opencode/boardx-elib-place-e732a037/placement-summary.json`。

**半离线 `.elib` 已通过独立封装的保存重开验证。** [客户端 FAQ](https://prodocs.lceda.cn/cn/faq/client/#创建元件库) 说明半离线和全离线的个人库都保存在本地，使用开始页「新建元件库」或「文件 → 新建 → 元件库」创建；[器件库 FAQ](https://prodocs.lceda.cn/cn/faq/library/#如何打开elib离线库) 区分本地 `.elib` 库与交换压缩包。用户指定器件库实机验证默认使用半离线（CLI `--mode half_offline`）。CLI 4.1.140 对不存在的 `.elib` 路径执行 `open`，半离线和全离线均不创建文件、不注册试验库。对应回执：`Temp/opencode/boardx-elib-cli-half-0HVgFJ/cli-half-offline-library-probe.json` 和 `Temp/opencode/boardx-elib-cli-LRMbbC/cli-library-probe.json`。

用户用客户端新建空白 `默认.elib` 后，CLI 在 `HALF_OFFLINE` 下打开该文件，以 `getAllLibrariesList()` 确认库 UUID 为 `默认`，定向搜索确认空库。随后创建封装 `Boardx_ELIB_Probe_RGxry9`（UUID `8e56837b4d6f45a5a7d851359c74ce9f`，本地个人库返回 32 位十六进制），通过 `PCB_PrimitivePad.create` 绘制两个顶层焊盘：`1: RECT 42×24 @ (-31,19)`、`2: ELLIPSE 30×30 @ (37,−7)`（mil）。`PCB_Document.save()` 返回 `true`；关闭编辑器及 CLI 会话后，新会话按 UUID 读取几何和源码均验证两焊盘的位置、尺寸和编号，精确按名称搜索返回同一 UUID。另以只读 SQLite 查询确认 `.elib` 中有该 UUID 的封装元数据。回执：`Temp/opencode/boardx-elib-half-live-RGxry9/persistence-summary.json`。这是对人工创建测试库的 CLI 探测；产品写入只使用新建的隔离副本。

**直接绘制的工程库封装未持久化。** 在离线的新 `.eprj3` 副本 `boardx-lib-live-94837b09` 中，通过 `LIB_Footprint.create/openInEditor` 激活封装 `4a2b4cafcb130992`。`PCB_PrimitivePad.create` 在空封装中创建两个顶层焊盘，返回两个图元 ID；画布回读为 `1: RECT 42×24 @ (-31,19)`、`2: ELLIPSE 30×30 @ (37,−7)`（mil）。`PCB_Document.save()` 返回 `true`。关闭后虽然有数次桥接未就绪，但最终成功在新的离线 session 中打开同一路径并核对同一工程 ID：按原 UUID 的 `getGeometry`、`getDocumentSource` 均无结果，按唯一名称的工程库搜索返回 `[]`。七个工程文件与原夹具逐一 SHA-256 相同。在该版本、离线 `.eprj3` 和这条保存路径下，只验证了编辑器内绘制；重复放置没有可供选择的库项，因此未执行。回执：`Temp/opencode/boardx-lib-live-94837b09/footprint-persistence-summary.json`。复验入口为 `tests/library_sdk_live.mjs ... --footprint-canvas`；遇桥接失败可用原副本 `--footprint-verify` 只读恢复验收。

**独立于 PCB 保存的库源码写回也未持久化。** [官方 `LIB_Footprint.updateDocumentSource`](https://prodocs.lceda.cn/cn/api/reference/pro-api.lib_footprint.updatedocumentsource.html) 按库 UUID、封装 UUID 和源码写回，示例使用个人库，未说明离线工程库的持久化约定。[`SYS_FileManager.importLibrary`](https://prodocs.lceda.cn/cn/api/reference/pro-api.sys_filemanager.importlibrary.html) 明确排除工程库；[`registerExtendLibrary`](https://prodocs.lceda.cn/cn/api/reference/pro-api.lib_librarieslist.registerextendlibrary.html) 只注册扩展提供的外部库。本机 `doc api --search 库` 还能找到 `importLibraryByProjectUuid`，但 `doc api` 拒绝提供其 Alpha 签名，公开 `SYS_FileManager` 方法表未列出，无法据名称推断支持写入离线工程库。

两个新离线副本均先等待原生活动封装就绪并读回两个焊盘，再调用 `updateDocumentSource`，未运行 `PCB_Document.save()`：

| 输入 | 更新回执 | 独立新会话按同一 UUID／名称查验 |
|---|---|---|
| `84b76…` 工程中的封装 `8cfc2b5fe4f6d0f3`：按官方示例原样提交 `SYS_FileManager.getDocumentSource`；在本机返回 `docType: PCB` | `false` | 几何 `null`、源码 `null`、搜索 `[]` |
| `55771…` 工程中的封装 `04e9d325ce03372e`：从当前库文档取其 `FOOTPRINT` 元数据和两个实际绘制的焊盘，去掉重复文档头和 PCB 编辑器设置；原生严格格式 0 错误／0 警告 | `true` | 几何 `null`、源码 `null`、搜索 `[]` |

两份工程副本各有 7 个文件，与原夹具逐路径 SHA-256 相同。重复放置仍没有库项可选。回执：`Temp/opencode/boardx-lib-live-{f632a398,94ac3e72}/footprint-source-persistence-summary.json`。复验入口为 `--footprint-source-save`；使用严格校验的 `FOOTPRINT` 输入前设置 `BOARDX_LIBRARY_FOOTPRINT_SOURCE=validated`。`--footprint-source-verify` 可在打开异常后只读复验已写入的同一副本。

团队／已有个人库／项目库的写回、原生改名、跨库与在用工程的全量依赖核查、完整 3D 和更广模型基准仍待验证。隔离 `.eprj3` 的 `getProjectLibraryUuid()` 返回字面量 `project`；这不是工程 UUID。空库项创建后，两类原生 `updateDocumentSource` 均拒绝直接覆盖生成的内容；在保留原生空条目 `DOCHEAD` 的基线上追加也均返回 `false`，源内容逐字不变。Footprint 可原样写回空条目，也可打开并激活编辑器；打开后编辑器源码已变，该轮按基线检查停止写入。Symbol 未成功建立活动编辑页。回执为 `Temp/opencode/boardx-lib-live-edf9867b/library-source-evidence.json`。原生库件按独立库注册、几何读回、关闭重开、库搜索和再次放置分别验收。
