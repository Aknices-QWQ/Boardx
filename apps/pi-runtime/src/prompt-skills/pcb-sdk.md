# Boardx PCB SDK

1. 用 `pcb_operations.get_context`（工具名 `pcb_operations`，`action: "get_context"`）核对工程和板 ID。用 `pcb_inspect` 获取已绑定工程的活动 PCB 快照；它不打开或切换标签。后续用返回的快照 ID，无需重新采集。
2. 调用 `pcb_sdk_run`，提供 `target`、`snapshotId`、`scope`，以及 `source` 或 `scripts/pcb/` 下已有文件的 `scriptPath`。范围 `scope` 有 `id`、`areaNm`（整数纳米多边形点列）、`movableParts`（原生器件 ID）、`nets`、`layers`。分析请求可以把 `movableParts` 和 `nets` 留空数组。
3. 规划解释受限 Python，必须有 `def run(project, pcb):`。支持 `from pcb import mm, mil, deg, point`，简单字面量、赋值、布尔条件、有限 `for` 和 `return`。用 `pcb.part(ref).pad(number)` 查看焊盘；`pcb.layers.top/bottom/copper` 提供层；`project.project_uuid` 是工程 ID。禁止任意 Python 导入、文件或外部进程操作。若需持久留档，把源码作为项目文件保存。
4. 用 `pcb.fork(label)` 建草稿，`draft.move(part, anchor=point(...), rotation=deg(...))` 移动，`draft.trace(net=..., layer=..., width=..., points=[...])` 指定精确线段，`draft.require_connection(a.id, b.id)` 检查端点。`draft.check()` 返回 `passed`、`issues`、`trace_length_nm`；用 `draft.candidate(score=...)` 返回已通过的候选，用 `propose(draft, label, score)` 交给独立进程列出未知或失败原因。分支只能修改候选。

```python
def run(project, pcb):
    pad = pcb.part("C1").pad("1")
    return {"padId": pad.id, "net": pad.net, "centerNm": [pad.center.x, pad.center.y]}
```

候选复验、原生 DRC、保存和真实写入是不同的证据。读取或规划结果不能视为已落图。原生结果不明时，用 `pcb_history` 读取或核对历史回执，不能切换到另一个入口重发。可用 `pcb_inspect` 的 `compareSaved: true` 比对活动画布与已保存文件，查看报告实际核对的类别。

`recoveryState: original_session_unavailable` 表示原会话不可用。对于未决器件移动，先以 `pcb_history {action:"inspect_recovery", operationId}` 读取当前器件姿态、保存版/画布核对和 `recoveryEvidence.evidenceId`。需要解除暂停时，用同一操作的证据 ID 调用 `pcb_history {action:"resolve_recovery", operationId, evidenceId}`；Boardx 会弹出确认，只有用户明确接受且复查证据未变才解除。`resolved_by_user` 表示接受当前状态，原操作结果仍是 `unknown`，不能报告为成功或重新发送。

- 用仅包含 `target` 和 `planId` 的 `pcb_sdk_run` 重新验证缓存候选。用 `{target, planId, trial: true}` 在当前文件夹工程的临时副本中做真实 CLI/EDA 试验；它不写源工程。只在回执 `status: "verified_on_copy"` 时报告该候选在副本上已保存、复开核验通过。`readyForWrite: false` 仍成立；目前没有 SDK 候选提交到用户 PCB 的工具。
- 若旧计划的重验结果为 `projectionOutdated: true`，用同一 `snapshotId` 重新规划再试验，不能用旧的 `planId` 写入副本。
- 两层板上已建模的圆形镀通孔焊盘可用 `pad.through` 与 `pad.drill_diameter`（纳米）识别。走线必须实际接触铜环；同网名或落在钻孔里不会构成连通。原生连通回执的 `throughPadIds` 列出路径中的跨层焊盘。
- 已建模的镀铜槽孔同样返回 `pad.through`；`pad.slot_width` 是孔宽（纳米），`pad.slot_endpoints` 是槽孔中心线的两个板坐标。槽孔外铜与开孔分别参与核对，不以包围圆替代槽轴。
- 缺少实心单层多边形焊盘时，对当前两层文件夹工程调用 `pcb_inspect {target, verifyTopPolygons:true}` 并使用新 `snapshotId`。只有保存零孔径与本地制造导出一致的焊盘进入顶层投影；不能从画布孔字段推断实际钻孔或底层连通。
- 两层板的独立圆形 NPTH 有开孔且没有导电孔壁；即使顶底都有铜环，也不能用于跨层。需要换层时放置普通过孔，并与 NPTH 保持钻孔边缘间距。
- 需要检查固定覆铜时，先用 `pcb_inspect {target, verifyPouredCopper:true}`，再用新的 `snapshotId`。只将保存版、重开画布与 Gerber 一致的实心铜岛计入候选；同一覆铜边框下隔着避空的铜岛不连通，候选检查不会重新铺铜。
- 需要经过封装内嵌实心矩形填充时，清空画布选区后用 `pcb_inspect {target, verifyFootprintFills:true}` 取得新 `snapshotId`。它核对实例归属、轮廓、网络和 Gerber；试验复验到受支持的底层焊盘的实际铜路径，并在写入前核对 `Track / Fill Region/Teardrop` 安全间距。
- `verified_on_copy` 结果中的 `artifactId` 可用 `pcb_sdk_run {target, planId, publish:{artifactId,directory}}` 发布到工作区的全新目录，已有目录不覆盖。回执为 `published_copy` 才报告已发布。回执丢失时用同一请求加 `checkOnly:true`，或传 `{target,publicationId}` 只读核对。副本发布不提交原板。

- `pcb_inspect` 的 `compareSchematic: true` 与 PCB 快照 `snapshotId` 一起使用。需要对应原理图页处于活动状态，用其实时网表比对 PCB 缓存的焊盘网络。
- `checkDrc: true` 采集原生 DRC；变更后用 `compareDrcTo: <基线快照 ID>` 比较新增违规。`no_new_violations` 不等于整板 DRC 通过。
- `connection: [{partId, padNumber}, {partId, padNumber}]` 可读取两个贴片焊盘之间的铜路径；两层板支持普通通孔跨层。`path` 按顺序列出实际走线和过孔，`lineIds` 和 `viaIds` 分别列出相应 ID。相同网名不能证明已走通，`unknown` 表示尚未取得受支持的连通证据。
- 两层板的草稿可用 `draft.through_via(net=..., at=point(...), drill=mil(...), diameter=mil(...))` 指定普通通孔；编辑范围须包含顶层、底层和目标网络。用 `draft.trace(...)` 指定走线，`draft.require_connection(...)` 指定连通端点。通孔副本试验不能同时移动器件；需要核验原生尺寸和孔间距，并证明每个新增通孔都在实测路径上。回执须为 `verified_on_copy` 才能报告副本验收成功。
