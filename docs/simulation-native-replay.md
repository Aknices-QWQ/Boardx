# 嘉立创原生双网表采集与离线仿真

## 历史单页网表回放

`REQ-081` · 在 `SDK-LIVE-07` 的隔离工程 `BoardxSDKCases-ed9fd0af / Schematic1 / P1` 上，既有采集通过官方 `SCH_ManufactureData.getNetlistFile(..., 'Protel2')` 和 `SCH_Netlist.getNetlist('JLCEDA')` 获得两份原始网表。采集回执同时保存了工程/页 UUID、画布实例和引脚、保存页 SHA-256，及画布与保存版差异为零的结果。

本次从该采集工件重建离线快照，核对工程路径摘要、画布位号/实例、双网表 Unique ID、逐脚成员，以及当前 `P1.esch2` 摘要与原回执一致：`eadfe3dfc83d220d548413ed7436120fc9b66b12e9073f2578bd050b0882a751`。三件器件、六个引脚都参与清单核对；其中两个网络各有两个已连接引脚：

| 网络 | 两种格式一致的成员 |
| --- | --- |
| `SDK_PAIR` | `R41.2`、`R42.1` |
| `SDK_KEEP` | `R41.1`、`R42.2` |

离线 `inspect_snapshot` 核对两个网络分组后，`submit` 在这两个原生网络间施加 1 V，将两个电阻作为并联支路。测试台显式给出电阻值，判断 `i(vtest)` 是否落在 −2.001 到 −1.999 mA。负号对应 ngspice 电压源的电流参考方向。

| 测试候选 | 解析电流 | ngspice 实测 | 指标 |
| --- | ---: | ---: | --- |
| 1 kΩ ∥ 1 kΩ | −2.000000 mA | −2.000000 mA | 达标 |
| 3 kΩ ∥ 1 kΩ | −1.333333 mA | −1.333333 mA | 未达标 |

引擎启动 2 次，实际求解 2 次。另用捆绑 Python 从两份 raw 回读并复算电流，核对 SHA-256。回放前后，历史采集和复制工程的八个设计文件逐字节一致。

### 复跑历史回放

输入目录需要自己的已完成原生 `SDK-LIVE-07` 产物：`reconnect-after.json`、`reconnect-receipt.json` 及其对应的 `BoardxSDKCases-…` 子目录。若证据与保存页不再匹配，脚本会停止。

```powershell
Push-Location apps/pi-runtime
node --import tsx ../../tests/simulation_easyeda_replay.mjs 'C:\path\to\sdk-reconnect-evidence'
Pop-Location
```

输出含 `native-snapshot.json`、`report.json` 与 ngspice 网表、日志和波形。报告把来源标记为 `archived_native_capture`。

此前用同一 SDK 模板做的多次新采集在渲染器启动或工程上下文阶段失败。`doctor` 报本地桥接 `connected=true`、`versionMatch=true`、`resultChannel=true`（`4.1.140.8cc86230`），但已知合格夹具及不传工程路径的可见、离屏空会话曾返回 `BRIDGE_NOT_READY`（`command-space-missing`）。失败的 SDK 副本未导出网表，源工程和原理图文件摘要保持不变。

## 实测：原生双页实时采集 → 仿真

证据目录：`%LOCALAPPDATA%\Temp\opencode\boardx-simulation-easyeda-PBYgHF`。嘉立创 `4.1.140.8cc86230` 的独立离屏会话中，P1 (`b04e28e9304e045e`) 和 P2 (`b34c74329116ea70`) 分别确认画布就绪，各自导出的 Protel2 与 JLCEDA 均含 **4 组相同的逐脚成员**：

| 网络 | 两页两种导出的成员 |
| --- | --- |
| `LINK_IN` | `J31.1`、`R31.1` |
| `LINK_SIG` | `R31.2`、`R32.1`（跨页） |
| `LINK_OUT` | `R32.2`、`J32.1` |
| `LINK_RET` | `J31.2`、`J32.2`（跨页） |

实时画布清单为 P1 上的 J31/R31 与 P2 上的 J32/R32，共四件、八脚。源与隔离副本各六个设计文件的 SHA-256 逐项不变，实验会话已关闭。驱动只使用本轮的新数据生成 `results/native-snapshot.json`。`LINK_IN` 注入 5 V、`LINK_OUT` 作参考地；两个电阻继续保持原生跨页连接，测试台在候选中显式指定阻值。两次独立 ngspice OP 得到 `LINK_SIG` **2.500000 V（1 kΩ / 1 kΩ，达标）**、**1.250000 V（3 kΩ / 1 kΩ，未达标）**。Python 独立核对四份导出、快照及两份波形 SHA-256，复算分压，并从输入工件检查两个电阻来自不同原生页、共用交接节点。

另两个独立尝试分别在 `open` 时报 `BRIDGE_NOT_READY`，以及 P1 画布就绪后因应用日志占用报 `FS_ERROR / EBUSY`；这两次均无网表或求解成绩。通过项覆盖这一份原生平面双页设计的实时导出和快照复算，适用范围不包括任意层级自动展开。

### 复跑实时采集

以 [两页信号交接的原生保存基线](agent-orchestration.md#桌面界面接管) 中的 `DrawingLab-C-reconcile-…` 清单为输入。驱动先复制源工程，再用官方 `doctor` 和最小脚本验证桥接与渲染器。每页按保存 UUID 激活并核对活动工程、图页、就绪状态。不执行保存。分别从 P1 和 P2 取得 Protel2、JLCEDA 与本页实际引脚；要求双格式和四组预期网络逐脚一致，然后检查源/副本 SHA-256，关闭渲染器并用刚采集的快照启动独立 OP。输出目录保留每页原始文件、引脚清单、逐阶段 CLI 回执和离线运行报告。

```powershell
Push-Location apps/pi-runtime
node --import tsx ../../tests/simulation_easyeda_live.mjs 'C:\path\to\DrawingLab-C-reconcile-id\DrawingLab-C-reconcile-id.eprj3'
Pop-Location
```

## 产品采集入口

`simulation_experiment` 与本机 `/api/simulation/experiment` 共用同一个 `capture_snapshot` 操作：

```json
{"action":"capture_snapshot","target":{"projectUuid":"<已绑定工程 UUID>","sheetId":"<当前活动图页 UUID>"}}
```

适用于已保存的本地 `.eprj3` 文件夹工程、目标所属的一张原理图（最多 16 页）。采集拒绝草稿、未完成持久化、工程/图页在读取时切换、各页网络分组不一致和保存版与画布结构不一致。会读取同一原理图内的其他图页，并恢复最初的活动页；不会调用保存或修改对象。用返回的 `snapshotPath` 和 `netlistHash` 作为 `schematic_snapshot` 的 `snapshotPath` 和 `baseNetlistHash`；可用 `inspect_snapshot` 分页查引脚。归档包含首个图页导出的原始 Protel2 文本和解析后的 JLCEDA，以及各页保存文件、双格式导出和清单的 SHA-256。当前仍由嘉立创官方导出提供已展开的网络连接；快照不会推断未核对的隐藏脚和任意层级关系。

上面的实机复验脚本可加 `--product` 直接运行新增入口；默认模式继续保留每页原始导出，便于独立核对。

**产品入口实测：** `boardx-simulation-easyeda-IhMeVa` 的新离屏副本返回 `captured`，包含两页与四组一致的网络。关闭嘉立创会话后直接用返回路径提交实验，`runId=4328c5a5-0feb-4f7d-839d-f87b368a9d29`，两次求解仍为 2.50/1.25 V。`independent-audit.json` 独立核对六个设计文件、每页已保存的源文件、缓存/归档快照及波形摘要，并验证运行工件保留了原生来源。两次更早的新副本因 `BRIDGE_NOT_READY` 未进入采集。另用归档的双页原生数据复验新增组装路径，改变第二页一个 JLCEDA 引脚分组时拒绝生成快照；该负例未调用原生 EDA。

## 实测：同一子图的两个原生实例

证据目录：`%LOCALAPPDATA%\Temp\opencode\boardx-native-hierarchy-uGznMb`。在嘉立创 `4.1.140.8cc86230` 的独立离屏工程中，`Root` 放了两个指向同一 `Divider / Cell` 模板的块符号 `X1` 和 `X2`。模板上只有两只 10 kΩ 电阻、`IN` / `RET` 端口和内部 `LOCAL_MID`；父页给两个实例分别连 `SUPPLY_1 / RETURN_1`、`SUPPLY_2 / RETURN_2`。官方 CLI 核对活动工程和图页，分别从根页和模板页读取画布引脚，并保存两页各自的 Protel2 和 JLCEDA。采集会话已关闭，清单和四个设计源文件的 SHA-256 均未变化。

| 实例 | 两种原生格式的位号 | 两种原生格式中局部网 | 局部网成员 |
| --- | --- | --- | --- |
| `X1` | `R1$X1`、`R2$X1` | `$1I1\LOCAL_MID` | `R1$X1.2`、`R2$X1.1` |
| `X2` | `R1$X2`、`R2$X2` | `$1I2\LOCAL_MID` | `R1$X2.2`、`R2$X2.1` |

根页双格式共有 **6 组网络，8 个已连接电阻引脚**。同时核对了两个 `SUPPLY` 网和两个 `RETURN` 网分别接在正确的实例及引脚上；模板双格式自身有 3 组网络。JLCEDA 为两个实例提供了不同的 `Group ID`；Protel2 用展平位号及网络名区分，`Group ID` 字段为空。这些导出值不是完整的编辑器实例页 UUID。将 JLCEDA 的两个 `LOCAL_MID` 合成一组时，双格式校验变为 6 对 5，拒绝通过。

在另一个新副本 `boardx-native-instance-reopen-xnPbsB` 中，根页对照就绪并回读到 `X1`、`X2`。对按官方格式构造的两个完整实例路径，`dmt_EditorControl.openDocument` 均未返回标签页。该接口未取得实例画布回执；这一结果与根页双网表能够区分两个实例是两个独立结论。副本会话已关闭，源与副本的五个文件摘要均不变。

回放脚本只在核验逐脚关系后，将六个原生网络映射成六个 SPICE 节点，从原生证据生成四只电阻的网表，再给测试台注入两组直流电压。独立解析参考为 `Vmid = Vin × 10 kΩ / (10 kΩ + 10 kΩ)`。

| `X1` / `X2` 输入 | 解析中点 | ngspice OP 中点 |
| --- | --- | --- |
| 5 V / 2 V | 2.50 V / 1.00 V | 2.50 V / 1.00 V |
| 5 V / 8 V | 2.50 V / 4.00 V | 2.50 V / 4.00 V |

`runId=e97ef767-a41e-4bc1-a828-748c94d8ec3d`：2 次引擎启动、2 次实际求解；改变 X2 的输入没有影响 X1。`independent-hierarchy-audit.json` 用捆绑 Python 从两份 raw 独立复算，核对四份原生导出和五个设计源文件的摘要，并查验两份生成网表。

此验收使用 `simulation_experiment` 的独立网表输入。产品 `capture_snapshot` 仍未接入层级实例画布与 SPICE 安全位号的对应关系；结果没有覆盖多级嵌套或批量复用。

### 复跑双实例证据

以保留了 `fixture.json`、`saved-hashes.json`、根页/模板页的原始双网表与画布清单、以及 `HierarchyFixture` 源文件的采集目录为输入。脚本核对源摘要、重新校验分组并运行两组 OP，写出 `hierarchy-solve-report.json` 和独立运行工件。需在采集记录原位置回放，因为工程 UUID 取自目录路径。

```powershell
Push-Location apps/pi-runtime
node --import tsx ../../tests/simulation_easyeda_hierarchy_replay.mjs "$env:LOCALAPPDATA/Temp/opencode/boardx-native-hierarchy-uGznMb"
Pop-Location
```

### 只核验实例映射（不求解）

在上面的命令末尾加 `--mapping-only`。它把当前的五份设计文件和四份原生网表摘要与已验收的 `hierarchy-solve-report.json` 核对，再按保存版 `Symbol` 属性将根页画布的 `X1`、`X2` 图元关联到同一个 `Divider` 模板。输出包括父块的 `IN` / `RET` 端口映射，以及每个实例的模板器件 ID、展平位号、双网表 Unique ID、Group ID 和逐脚网组。

| 实例 | `expectedPath` | 导出 Group ID | 已映射电阻引脚 |
| --- | --- | --- | ---: |
| `X1` | `b5e764e3b0ea205a_$176c9313e6d81e21~d1850b48a9ce665c_$30c127992477bfda` | `$1I1` | 4 |
| `X2` | `b5e764e3b0ea205a_$176c9313e6d81e21~cace42c593347873_$30c127992477bfda` | `$1I2` | 4 |

调换 JLCEDA 器件顺序不影响结果。错误的模板符号、重复父块 ID、缺失画布脚号、重复实例分组均被拒绝；即使同时篡改两种网表使其仍逐脚一致，把两条局部网络短接也会因与模板成员关系不符而被拒绝。

输出标记 `pathEvidence: derived_from_saved_ids` 和 `pinEvidence: template_canvas_and_native_netlists`，明确路径为保存版推导、脚号来自模板画布并与根页双网表对应。`--mapping-only` 不启动 EDA 或 ngspice、不写采集目录。产品接入前仍需在已登记沙箱中读取原生**活动实例页**的完整路径与引脚，并逐实例比对；归档映射不能代替这个回执。

### 从同一归档核验层级快照

```powershell
Push-Location apps/pi-runtime
node --import tsx ../../tests/simulation_easyeda_hierarchy_replay.mjs "$env:LOCALAPPDATA/Temp/opencode/boardx-native-hierarchy-uGznMb" --snapshot-only
Pop-Location
```

该测试以归档替代 `capture_snapshot` 的 EDA 读取回调，走真实的产品快照校验、内容寻址保存、`inspect_snapshot` 回读和候选网表编译。它使用临时工作区；不写归档目录，不提交求解。版本 2 的 `archived_hierarchy` 保留根页和模板的 Protel2 文本及 JLCEDA 数据，同时保留归档报告摘要作为外部证据链接。电气节点按原生分组查找，`R1_X1` 等是可用于候选改值的 SPICE 位号，原生 `R1$X1` 和推导的实例路径仍在回执与映射中；引脚来源写为 `template_canvas`。

实测返回 `captured`，4 个器件、8 个引脚，快照 SHA-256 为 `e9907a92b313dca6d710393f0659f728ee8d06dc2eddc0d4b8b3a35d8a9216fd`。两个 `LOCAL_MID` 生成不同节点 `n1` / `n4`；候选将 `R1_X2` 从 `10k` 改到 `20k`，另外三行电阻网表保持一致。错误工程、错误根页、实例值不符、引脚缺失均在快照发布前被拒绝。引擎启动和求解均为 0；实机层级读取仍待活动实例页证据，当前离线格式只覆盖一层、同一模板的重复实例。

### 活动实例页回执的离线对照

同一复跑命令可改用 `--receipt-only`。`instanceCanvasReadScript` 只读已经激活的实例页：先确认工程和完整活动路径，等待画布同步，检查保存状态，从画布读器件与脚号，读取后再次确认身份。`verifyInstanceCanvasReceipts` 将两个独立回执与双网表映射对照，要求完整路径、独立位号、Unique ID、脚号及脚名一致。该脚本不打开或切换标签页。

离线对照用合成画布回调对接已归档的两份原生格式，核对 X1/X2 各两件四脚。十项拒绝场景覆盖模板页、工程不符、读中切页、草稿、落盘未完成、画布未同步、重复回执、串用实例器件、脚名不符及结束标签不符。输出明确标记 `liveReceipts: 0`。实际编辑器能否返回完整实例页路径、展平位号和对应 Unique ID，仍需受管沙箱验证。
