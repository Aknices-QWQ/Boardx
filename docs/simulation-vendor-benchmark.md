# 原厂 SPICE 对照：onsemi 2N7002K

`REQ-081` · 用 Boardx 的 `ngspice_simulate` 查找并登记 [onsemi 2N7002K SPICE3 文件](https://www.onsemi.com/download/models/txt/2n7002k.sp3.txt)，再通过 `simulation_experiment` 从隔离的离线夹具运行两个真实 ngspice 47 瞬态分析。[2N7002K/D Rev. 21 数据手册](https://www.onsemi.com/download/data-sheet/pdf/2n7002k-d.pdf)第 1 页给出 SOT-23 封装脚序 `1=G、2=S、3=D`；模型文件头给出子电路端口 `1=D、2=G、3=S`。因此模型绑定封装脚号 `3, 1, 2`，候选工件核对实际漏、栅、源节点。模型文件头标注 2012-07-17；数据手册修订号与模型版本分别记录。

按手册第 2 页的两行导通电阻工况设定 25 °C、100 µs 脉宽、10 ms 重复周期（标称 1% 占空比），取首个电流脉冲内的 90 µs 读数。以 1 Ω 串联电流检测电阻的两端压差从原始波形核对漏电流，然后用 `VDS / ID` 计算 `RDS(on)`。

| VGS / ID | 模拟 VDS | 模拟 RDS(on) | 手册典型 / 最大 | 相对典型值 |
| --- | ---: | ---: | ---: | ---: |
| 10 V / 500 mA | 0.683110 V | 1.366220 Ω | 1.19 / 1.60 Ω | +14.8% |
| 4.5 V / 200 mA | 0.395285 V | 1.976425 Ω | 1.33 / 2.50 Ω | +48.6% |

两个模拟值均低于相应的最大值；尤其在 4.5 V 工况，该模型对手册典型值的偏差不适合忽略。85–95 µs 内 VDS 峰峰变化分别为 5.70 µV 和 13.05 µV。用 Python/NumPy 从保留的二进制波形独立重算，与 Runtime 报告一致。该结果只验证这两组工况和已登记的模型文件；实物、公差分布、开关特性、自热和其他温度不在本次验收内。

## 复跑

将官方模型文件保存为 `2n7002k.lib`，PDF 保存为 `2n7002k-d.pdf`，放在同一工作区外的下载目录。脚本核对两份文件的 SHA-256，若厂商更新文件则报告版本不一致。厂商文件不随仓库分发。

```powershell
Push-Location apps/pi-runtime
node --import tsx ../../tests/simulation_vendor_benchmark.mjs 'C:\path\to\download-directory'
Pop-Location
```

输出目录由脚本打印。`report.json` 记录模型及手册链接和摘要、模型登记 ID、绑定脚号、测试条件、两个 `runId`、原始波形摘要及数据路径。各候选同时保存实际求解网表、模型映射、引擎日志和归档快照。一次完整跑测启动引擎 2 次、实际求解 2 次，每次结果 274 点。
