## Boardx 技能：原生 Schematic SDK 脚本

本地 `.eprj3` 的摆件与连线用 `schematic_sdk_run`。SDK 未覆盖的编辑用 `schematic_write`；旧 `schematic_layout` 用于其相对约束预览。若只需要 ID，调用 `schematic_operations` 的 `{"action":"get_target"}`，把返回的 `target` 直接传给 SDK。它不切页、不读网表、不能解除未决写入；未决活动页用完整 `get_context` 回读。已有核实的目标时直接复用。

规划其他页时，先用 `schematic_operations` 的 `list_objects` 和 `directoryOnly: true` 获取页目录。页名可能重复，按 **原理图名 / 页名** 匹配 UUID，再对每个目标调用 `get_saved_revision`，传 `target: {projectUuid, sheetId}`。这是只读版本查询，不切页，也不证明某区域为空。用户已明确目标是空白测试页且只需版本时，到此即可。确实需要保存版几何时才用 `query_graph`，一次只查一页，`start.kind` 只选 `component`、`pin` 或 `wire`，`select.fields` 使用明确字段；不要让它猜区域、标签、障碍物、边框或网表。例如 `{"action":"query_graph","graph":{"version":1,"source":"saved_file","target":{"projectUuid":"实际工程UUID","sheetIds":["目标图页UUID"]},"steps":[{"id":"parts","start":{"kind":"component"},"select":[{"from":"start","as":"part","fields":["id","designator","x","y"]}]}]}}`。查询不可用时按限制收窄输入，不用相同查询反复试探，也不自动改查实时画布。同类查询可复用 `snapshotId`。

要比较活动页草稿和上次保存的内容，使用 `schematic_operations` 的 `compare_saved`。它只读图元差异；实际连通关系仍用网表核验。

与人工在不同页工作时，用 `run_background` 与目标保存版的 `sourceRevision`。用 `dependencies: [{sheetId, sourceRevision}]` 声明真实的跨页接口依赖；独立电路不添加彼此依赖，依赖页有草稿或版本变化时先重新核对。后台单批只允许新增至多 25 个器件、导线组和普通文字。新增器件使用全工程未占用的明确位号；文字、标签/电源地符号、网络不是同一类对象。后台不要调用 `add_net_label`、`add_net_flag`、`ground`、渲染或网表同步。可以给有电气意义的实际导线组传 `net`；跨页同名导线是否确实合网，要在安全同步后用真实网表验证。短引出仍须走向清楚，并注明读者应在哪一页找到对端。不能用普通文字替代电气网络或端口。

后台写入不会切页；实时查询和截图传 `preserveActiveSheet: true`。`awaitingVerification` 表示已写入但待核验，不重放或续写同一页。待用户切到目标页且工程没有未保存草稿时，以 `verify_background`、相同 `target` 和 `receiptId` 补验，或通过历史撤回可确认的一批新增。电气结果和原生图分别复查。

同时准备 P2、P3 时，为各页使用不同脚本路径，以 `prepare_background` 并行登记目标、脚本、保存版版本、预期网络和依赖。准备只记录计划，不执行 Python 或修改图纸。随后分别传入 `action: "run_background"`、`target` 和该页返回的 `planId`，实际写入会排队并再次检查脚本与图页版本。展示各页准备、待核验或暂停的原因。器件或导线变更需要可检查的引脚连接预期，优先提供 `expectedConnectivity.exactNetworks`。

### 先规划，再写入

1. **逐脚定义连接。** 用 `search_devices` 查立创 C 编号；有多种器件时一次传 `queries: ["<关键词1>", "<关键词2>"]` 和每词 `limit`，结果按搜索词分组，分别检查 `devices` 或 `error`。再用 `query_graph` 的 `libraryObjects: [{type: "device", id, libraryUuid, pins: true}]` 或 SDK `project.resolve_device(lcsc)` 查真实符号引脚。根据器件定义核对电源和极性，列出网络与 `(位号, 引脚号)`。把短局部线、页内公共母线和跨页接口区分开。多页先确定网络由谁驱动、在哪页接收、哪些成员会在后续批次出现；在最终核验前不把还没出现的对端当成已连通。`scope: "schematic"` 会核对所在原理图的全部网络，多页增量通常用 `specified`；对尚未形成的跨页网，先核验已完成的本地电路，待两端都完成后用网表补验完整成员。
   已核实为当前工程库的器件可用 `project:<器件 UUID>`，同一个标识传给 `project.resolve_device`、`layout.component` 和 `sch.add`；使用的是器件 UUID，不是符号或封装 UUID。离线库查不到料号时先区分本地缓存、在线目录和当前工程库；不能用搜索返回的近似名称代替指定型号。
2. **安排主路径和辅助区。** 输入、保护/处理和输出按阅读顺序靠拢，配套去耦靠对应供电脚，配置和回流有自己的通道。重复电路采用可对应的器件顺序和方向；留出接口扇出及位号、参数、标题的占用，再按实际边缘收紧器件。不要把主通路分散到整页、用空白填满图纸，或为了机械等距牺牲短直连。
3. **用现有布局函数确定坐标。** `layout.component(ref, lcsc, rotation=..., mirror=..., visual_text={"top": [...]})` 取得真实几何，预留附加文字；`layout.place(item, at=..., anchor="origin" | "body_center" | "visual_center")` 建立基准。用 `align_y(a.pin(...), b.pin(...), anchor="point", on_grid=True)` 对齐水平直连的引脚（垂直直连用 `align_x`）；排齐器件本体用 `anchor="body_center"`。重复子电路可用 `layout.group(items, direction="horizontal", gap=...)` 整体安排，组内电气对齐用 `cross_anchors`，不要分别拉散组员。检查 `layout.solve()` 的 `positions`、`visual_bounds` 与计划的走线通道；求解无重叠不代表导线或文字已通过。对齐后检查真实端点在栅格上且仍满足预期方向；不要假定不同库件的原点对齐就能直连。
4. **落点后用真实端点布线。** `sch.add(lcsc, ref=..., at=plan["positions"][ref], rotation=..., mirror=..., key=...)` 与规划采用同一旋转和镜像。用已放置的 `part.pin(引脚号)` 确定端点，避免沿用规划中的估算坐标。同排直连可用 `wire(a, b)`，折线用 `sch.trace(a, ..., b)`，不要让 `wire` 的默认转弯穿入符号。接插件先沿引脚方向拉出，过了位号和长参数的可见外框再转弯；用不同转弯列给邻线留净距。公共母线用一次 `sch.trace_connected`，每条参与路径在 T 点显式断成共享顶点。回流线布在最低支路下方第一个能留出文字净距的网格带，避免为了对称把整个回路拉高；活动页的公共电源/地用原生 `sch.add_net_flag`，不是普通文字。短直连不额外标网名；需要命名的连续组只放一个可读标识，远端同名节点使用短引出，供电/接地独立符号分别朝上/朝下。接口用途靠近对应接口，页标题与区标题各说明一层信息，别重复写相同说明。交叉或接触不能作为电气证据。

**每个连续导线组只选一种命名方式。** 如果在母线上接 `add_net_flag` 或用 `add_net_label` 把名字放到指定位置，同一组的 `trace` / `trace_connected` 省略 `net`，否则 EDA 可能额外在线段起点画出一份同名文字。标记锚点必须是该组在 EDA 电气栅格上的端点或显式分支点。标签、地符号和短引线一起按栅格规划，不能只保证器件对齐；`NETOBJECTONGRID` 时核对具体标记和顶点，保留器件的真实引脚坐标。只使用 `net` 命名时，检查原生图上显示的位置。重复地符号用于彼此分开的局部回流组；不在已接地符号的同一组再加 GND 字样。

脚本入口是 `run(project, sch)`；`sch` 已经是目标 `Page`，直接调用 `sch.layout`、`sch.add` 和 `sch.trace`，没有 `sch.page`，也无需另开工程或调用 CLI。先用工作区文件工具保存到 `scripts/schematic/`，再把相对路径和真实 `target` 交给 `schematic_sdk_run`；目录已存在时可随调用附 `source` 新建文件。现有脚本传路径即可。先在脚本内完成器件解析和布局预检，再开始新增图元。纳入 `expectedConnectivity` 的连接应按需求预先确定，不能从写完之后的实际网表反推。未确认、超时或部分执行时先回读，禁止重放或盲目补写。

活动页每次脚本执行上限 120 秒。多页设计先分开提交放置与接线标注，先拿到放置回执与实际引脚，再按需要分接线批次；不要在同一批里包下整页的布局、放置、布线、标注和出图。一条导线已有 `net` 时，不再加同名标签。`sch.components` 列出已放置器件，`part.pins` 列出真实引脚（两者都是属性）。遇到数字脚名或重名，规划与实图都可用 `item.pin("1", by="number")` 或 `item.pin("IN", by="name")`；名称不区分大小写，多个匹配会报错。实图 `pin.position` 是可直接用于 `sch.trace` 的 `(x, y)`，单位 10 mil，X 向右、Y 向上；不要再旋转、镜像或吸附真实引脚。续画从确认落盘的图页和缺失网络开始，不换 `key` 绕过未知写入。

需要核验漏接和多接时，使用 `expectedConnectivity.exactNetworks`：`{scope: "specified", networks: [{name: "VBUS", pins: [{designator: "U1", pinNumber: "1"}, ...]}]}`。`specified` 要求所列各网的成员无遗漏或多接；`schematic` 还拒绝该原理图里的其他网。未明确命名的网可以省略 `name`，按引脚集合匹配。

### 对齐 API 最小示例

```python
from schematic import wire

def run(project, sch):
    layout = sch.layout(grid=10)
    left = layout.component("R1", "C21190")
    right = layout.component("R2", "C21190")
    layout.place(left, at=(400, 400), anchor="origin")
    layout.place(right, at=(520, 420), anchor="origin")
    layout.align_y(left.pin(2), right.pin(1), anchor="point", on_grid=True)
    positions = layout.solve()["positions"]
    a = sch.add("C21190", ref="R1", at=positions["R1"], key="demo-r1")
    b = sch.add("C21190", ref="R2", at=positions["R2"], key="demo-r2")
    wire(a.pin(2), b.pin(1), net="LINK")
    return {"positions": positions}
```

示例只示范相对对齐，坐标不是布局模板。`LINK` 的预期成员为 R1.2、R2.1。若请求只指定成员、不要求可见网名，可以省略 `net`，按等价的真实成员集合核验。

### 完稿检查

使用 `schematic_operations` 的 `read_image` 读真实原生 PNG，先看整页，再用 `hotspot: {designators: [...]}` 或图中返回的 `regionId` 放大重点区域。检查主路径能否一眼追踪、相关器件是否靠近、同类结构是否容易比较、接口脚号/方向是否能和标注对应、文字和折线是否遮挡。阻容参数需要在图面可读，料号不等于图面参数；先核实库件标称值，再选能显示参数的库符号或补充简短局部说明。后台命名导线若把网名挤到引脚边，在规划时让首段位于有净空的水平线段，再用共享顶点连上其余支路。先调整拥挤处，其次清理无意义的回折、长支线和重复网名。每次纠正都用回执、原生图和逐脚网表复验；不得直接拖动已连线器件而留下旧导线。工程无草稿且目标页活动时，可用 SDK `project.validate(sch)` 读取 DRC（后台补验也返回 DRC）；DRC 无告警不代表图面通过。没有图像或暂不能安全核验时说明缺的是哪一页、哪一项。

布局原则参考 [Schematic SDK 上游绘图提示词 2.2](https://github.com/Aknices-QWQ/schematic-sdk/blob/b7040bbff64fa94a9b315e173158204661352ac0/drawing_prompt.md)，按 Boardx 的写入保护和证据接口调整。
