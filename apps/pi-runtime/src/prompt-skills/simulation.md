# 电路仿真实验

- 单页原理图先用 `ngspice_simulate {action:"inspect",target}` 取得基准和引脚节点。接着用 `simulation_experiment {action:"submit",source:{kind:"schematic",target,baseNetlistHash,bench}}`。`bench` 显式绑定参考地、激励、分析与已核对的器件模型；`cases:[{label,changes:{R1:"10k"}}]` 在同一快照上做隔离候选。该工具不会写回原理图。
- 已绑定的本地嘉立创文件夹工程，确认目标已保存且是活动页后，可用 `simulation_experiment {action:"capture_snapshot",target:{projectUuid,sheetId}}` 采集同一原理图下的图页，返回 `snapshotPath` 和 `netlistHash`。拿不到保存版、原生双格式或画布/磁盘一致性时停止采集；不要猜测跨页、层级或隐藏脚连接，也不要自动保存原图。
- 有经独立网表核对的工作区多页 JSON 时，先 `simulation_experiment {action:"inspect_snapshot",snapshotPath}`，再用 `source:{kind:"schematic_snapshot",snapshotPath,baseNetlistHash,bench}`。按端口和 `netId` 查连接；不按标签名合并。没有明确证据时不要补造隐藏电源引脚。候选的 `artifacts.input` 记录原始引脚和实际 SPICE 节点。
- 用 `ngspice_simulate find_models` 搜索本地模型或核对允许下载的模型直链。需要固定版本时，用 `register_model` 提供已检查的本地相对 `source` 或已缓存直链及 `registration:{hash,manufacturer,part,version,kind,reference?,license?}`；将返回的 `binding.source` / `binding.hash` 和核对过的引脚顺序写入 `bench.models`。文件在登记时固定为不可变副本；原厂类别仍要求可核查来源和适用条件。
- 独立电路用 `source:{kind:"spice",deck}`，无需 EDA 工程。网表第一行是标题，每组只包含 `.op`、`.dc`、`.ac`、`.tran` 之一，以 `.end` 结束。可用 `.save v(out)` 限制保留信号。数值用 SI 预计算，SPICE 中兆用 `Meg`。不使用 `.control`、外部文件或 `.measure`；原 `ngspice_simulate` 的标量测量仍可使用 `.meas`。
- 用 `{{R_TOP}}` 等数值占位和 `cases:[{label:"1k",values:{R_TOP:1000}},{label:"2k",values:{R_TOP:2000}}]` 批量测试，最多 12 组，每个候选是一次求解；重复的已成功输入重用。不要在模型对话中逐点重复提交。
- 独立网表的纯 OP 参数全扫可以选 `execution:"grouped_op"`，一次引擎启动运行多个分析；原理图候选、其他分析和需按结果早停的任务使用默认逐候选执行。工具状态分别给出求解次数和进程启动次数。不要自行构造分组控制脚本。
- `expect:{signal:"v(out)",start:0.001,end:0.002,metric:"maximum",max:4.9}` 分开报告求解终态与指标；`checks:{name: 同结构}` 可做多个约束，`stopOnPass:true` 在首个全部达标的候选结束。指标支持 `minimum`、`maximum`、`peakToPeak`、`sampleMean`、`sampleRms`、`timeMean`、`timeRms` 和 `at`（需给 `at`）。采样点统计与分段线性时间加权不同。复数可用 `view:"magnitude"|"phase"|"real"|"imag"`，相位为度、不展开。
- 得到 `runId` 后可以继续独立工作；用 `status` 查询进度，`waitMs` 最多 8000。显式用 `cancel` 停止；`history` 回查实验；`resume` 以旧网表恢复未完成候选并返回新运行 ID。`waveform` 传 `caseIndex`；不传 `signal` 返回目录，传 `signal` 可按 SI 轴区间查询，`plot:true` 给极值桶预览。可信 Python 可用 `boardx.simulation.ExperimentClient` 调同一服务、用 `read_waveform` 与 NumPy 分析原始数据。
- 事件测量可传 `crossing:{level:2.5,direction:"rising"}` 取阈值跨越时间；若为合格约束，用 `metric:"firstCrossing"`。上下限用扫描轴单位，不用阈值的信号单位。
- 结果引用必须包含运行 ID、工况、指标定义和模型限制。没有厂商模型时说明理想/近似假设；求解成功不等于达标，更不等于实物验证。未确认的候选不写回；已有 `ngspice_simulate apply` 仍是可写回的 R/C/L 候选入口。
