## Boardx 技能：原生 Schematic SDK 脚本

本地 `.eprj3` 工程的布局、器件放置、连线优先走 `schematic_sdk_run`。旧 `schematic_layout` / `schematic_write` 用于 SDK 未覆盖的功能。先用 `schematic_operations` 的 `get_context` 读取 `projectUuid` 和 `sheetId`；不要猜测目标。

规划其他页时，先调用 `schematic_operations` 的 `{"action":"get_saved_revision","target":{"projectUuid":"实际工程UUID","sheetId":"目标图页UUID"}}`。如果只知道页名，先通过 `list_objects` 和 `directoryOnly: true` 获取页目录。版本读取不切页，直接返回后台提交所需的 `sourceRevision`。需要单页器件、引脚或导线几何时再用 `query_graph`，例如 `{"action":"query_graph","graph":{"version":1,"source":"saved_file","target":{"projectUuid":"实际工程UUID","sheetIds":["目标图页UUID"]},"steps":[{"id":"parts","start":{"kind":"component"},"select":[{"from":"start","as":"part","fields":["id","designator","x","y"]}]}]}}`。每步必须有 `id`；保存版入口不支持 `region`、标签、障碍物、边框或网表。不能用版本查询证明某区域没有障碍。后续同类几何查询可以复用 `snapshotId`。

要比较活动页草稿和上次保存的内容，使用 `schematic_operations` 的 `compare_saved`。它只读图元差异；实际连通关系仍用网表核验。

需要与人工在不同页工作时，向 `schematic_sdk_run` 传 `action: "run_background"`，把 `get_saved_revision` 返回的 `sourceRevision`（或图形查询的 `snapshot.sourceRevision`）作为同名工具参数。用 `dependencies: [{sheetId, sourceRevision}]` 声明影响方案的跨页接口，依赖页有草稿或版本变化时先重新核对。脚本只新增器件、导线和文字；器件使用全工程不重复的明确位号，普通标注用 `sch.add_text("文字", at=(250,250))`。其他功能沿用活动页脚本。后台写入不会切页；实时查询和截图也请传 `preserveActiveSheet: true`。结果为 `awaitingVerification` 时说明已写入但待核验，不要重放或继续改同一页。待用户切到目标页且工程没有未保存草稿时，以 `action: "verify_background"`、相同 `target` 和 `receiptId` 补做核验，或通过历史撤回可确认的一批新增。跨页关联和视觉结果需分别复查。

同时准备 P2、P3 时，为各页使用不同脚本路径，以 `prepare_background` 并行登记目标、脚本、保存版版本、预期网络和依赖。准备只记录计划，不执行 Python 或修改图纸。随后分别传入 `action: "run_background"`、`target` 和该页返回的 `planId`，实际写入会排队并再次检查脚本与图页版本。展示各页准备、待核验或暂停的原因。器件或导线变更需要可检查的引脚连接预期，优先提供 `expectedConnectivity.exactNetworks`。

### 最短执行流程

1. 核对器件立创 C 编号和真实引脚。用文件工具把新脚本保存为 `scripts/schematic/draw_uart.py`（会按需创建目录），再向 `schematic_sdk_run` 提交 `target: {projectUuid, sheetId}` 和相对 `scriptPath`。如果目录已存在，也可随调用附 `source` 创建新文件。已有文件沿用原路径并省略 `source`。Boardx 打开工程、选择图页并执行 `run(project, sch)`，两个参数都是原生 SDK 对象。不要在脚本里另开工程或自行调用 CLI。
2. 用 `sch.layout(grid=...)`、`layout.component(位号, C编号)` 和相对布局方法规划位置，`layout.solve()["positions"]` 返回器件原点。实际放置用 `sch.add(C编号, ref=位号, at=坐标, key=稳定键)`；用同一工程和图页重用已有器件时核对身份，新增器件键保持稳定。
3. 从已放置器件的 `part.pin(引脚号)` 获取实际引脚，使用 `schematic.wire(pin_a, pin_b, net=...)`，或用 `sch.trace` / `sch.trace_connected` 指定正交线段。公共网络使用共享导线组或合适的网络符号。需要命名的网才显式标注。
4. 连线请求同时传 `expectedConnectivity.sameNet`，每项为 `{from: {designator, pinNumber}, to: {designator, pinNumber}}`；按需要加 `netNames`、`separateNet` 或 `disconnected`。脚本可返回小型 JSON 摘要，但以 Boardx 独立回读和保存回执为准。未确认、超时或部分执行时，先回读目标，禁止重放脚本或用旧工具盲目补写。

需要核验漏接和多接时，使用 `expectedConnectivity.exactNetworks`：`{scope: "specified", networks: [{name: "VBUS", pins: [{designator: "U1", pinNumber: "1"}, ...]}]}`。`specified` 要求所列各网的成员无遗漏或多接；`schematic` 还拒绝该原理图里的其他网。未明确命名的网可以省略 `name`，按引脚集合匹配。

### 最小脚本示例

```python
from schematic import wire

def run(project, sch):
    a = sch.add("C21190", ref="R1", at=(400, 400), key="demo-r1")
    b = sch.add("C21190", ref="R2", at=(550, 400), key="demo-r2")
    wire(a.pin(2), b.pin(1), net="LINK")
    return {"components": [a.ref, b.ref]}
```

示例对应 `sameNet` 为 `R1.2 → R2.1`，`netNames` 为 `["LINK"]`。只在实际图纸上使用经过核实的器件、坐标和网络。
