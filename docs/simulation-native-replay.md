# 嘉立创原生双网表离线回放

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

## 复跑

输入目录需要自己的已完成原生 `SDK-LIVE-07` 产物：`reconnect-after.json`、`reconnect-receipt.json` 及其对应的 `BoardxSDKCases-…` 子目录。若证据与保存页不再匹配，脚本会停止。

```powershell
Push-Location apps/pi-runtime
node --import tsx ../../tests/simulation_easyeda_replay.mjs 'C:\path\to\sdk-reconnect-evidence'
Pop-Location
```

输出含 `native-snapshot.json`、`report.json` 与 ngspice 网表、日志和波形。报告把来源标记为 `archived_native_capture`。

## 新采集的状态

本轮用同一 SDK 模板另复制了三个离线工程。可见和离屏各一轮在 `open` 返回 `BRIDGE_NOT_READY`（`command-space-missing`），八个源与副本设计文件摘要均一致。另一次只在副本预设默认页，可见会话打开后两次读取工程上下文超时，随后四次返回空；关闭后默认页字段回到源工程的值，源文件以及副本原理图文件摘要保持不变。这三轮均未取得新的双网表。以上通过项是同一历史原生工程的离线回放，实时双网表采集稳定性及多页提取仍需验收。
