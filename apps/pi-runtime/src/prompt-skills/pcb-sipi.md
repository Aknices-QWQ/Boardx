# Boardx PCB SI/PI

1. `pcb_inspect` 读取绑定 PCB 得到 `snapshotId`。调用 `pcb_sipi {method:"extract", model:{}, board:{target:{projectUuid,pcbUuid},snapshotId}}`。原始快照与所选对象才是版本证据，不能把布局候选当作活动板。修改后重采集，`{resultId,compareTo}` 对照，确认方法、对象对应关系、材料、端口和工况等价。
2. 所有物理模型用 SI（m、Hz、Ω、A、F、H、S/m）；只有注明 `Nm` 和原生字段例外。关键参数用原厂/板厂资料、实测或用户确认的假设，说明频率和温度条件；缺失关键输入就报告缺项。显式假设与已测值分开。几何、等效电路、二维静电、三维全波、测量数据分开报告。通用经验和模型结果都不是协议合规。
3. 数组、完整几何、波形等在 `.boardx/sipi/<resultId>.json`；模型收到摘要；`{resultId,objectId}` 定位，`{resultId,region:{boundsM:[xmin,ymin,xmax,ymax],layer?}}` 只取矩形候选、节点和热点，报原生 ID、net、层及版本。Python 做批处理、优化、绘图时使用 `from boardx.sipi import run`，或读取 JSON 工件，只返回摘要。给出有用、有证据的优化候选；PCB 写、保存及验证仍走原有 EDA 路径。
4. 分析 `pcb_sdk_run` 候选时，在同一 `board` 旁传 `planId`。先用 `extract` 获取候选局部对象表：`drawTrace` 每段 ID 是 `draft-trace-N#1` 等，via 用 `draft-via-N`。只支持新增线与普通通孔的叠加，若基线或投影变化需重新规划。`coverage_unknown` 表示 DRC/规则/覆盖缺证；它可以做条件物理比较，不表示符合规则、可写或已验证的制造数据。
5. 活动 EDA 不可用且项目工作区已有文件夹工程时，可传 `savedBoard:{manifestPath:"relative/project.eprj3",pcbUuid:"..."}`。保存版和活动快照二选一；只支持提取、路径、微带线和走线 DC。结果含清单和板文件摘要，不能当作活动画布、脏稿或制造数据；模式不会启动 EDA 或写盘到源工程。

## 快速模型

- `extract`：空模型。`route`：`{paths:[["traceID1","traceID2"]]}`；每条路径明确排序，跨层加入确证通孔 ID；可加 `delayByLayer:{"1":{sPerM:5e-9,source:"..."}}`。中心线相接不是铜连通或回流证明，延迟不含过孔。
- `reference`：`{objectIds,referenceIds,referenceLayer,referenceNet}`；须是 `pcb_inspect.verifyPouredCopper` 证据下的已投影铜岛。报告中心线未覆盖和分岛，不能证明有效回流。
- `microstrip`：`{signalLayer:1,referenceLayer:2,assumeBare:true,referenceEvidence:"...",material:{er:4.2,source:"...",bandHz:[1e6,1e9]},objectIds:["..."]}`。布线前可用 `widthM`，或 `synthesis:{targetOhm,widthRangeM:[min,max],manufacturingPitchM}` 在用户/板厂的宽度范围和离散粒度内求宽。只适用于外层、邻铜层假定连续及一层介质；没有 mask 修正。
- `cross_section`：`{halfWidthM,heightM,topBoundary:"open"|"plane",strata:[{toM,er,source,bandHz}],conductors:[{name,role:"signal"|"ground",rectM:[xmin,ymin,xmax,ymax]}]}`。底面为地，strata 自下向上充满盒子，open 上部必须是空气。可建不对称带状线、覆盖介质、同层地、对称差分；检查网格和边界敏感性。`retainPotential:true` 将每个独立激励的静电电位网格保存到工件并生成预览；不是全波电磁场。
- `channel`：`{source,referenceOhm,bandHz:[start,stop],points,sections:[{lengthM,lHPerM,cFPerM,rOhmPerM,gSPerM}],loadOhm?}`，双端口同参考阻抗。`coupled_channel`：`{section:<cross_section model>,channel:{source,referenceOhm,bandHz,points,lengthM}}`，仅对称无损均匀对，近+/近−/远+/远−，其余端口匹配，不声称时域眼图。
  - 频变材料/导体损耗可用已标定的 `sections:[{lengthM,source,rlgcCurve:[[Hz,R_per_m,L_per_m,G_per_m,C_per_m],...]}]`；不外推、不将线性频域插值当作因果时域模型。
- `line_step`：`{source,lineOhm,delayS,riseS,stepV,sourceOhm,loadOhm,stopS,points}`；一个无损均匀线段、显式戴维南驱动和阻性终端，输出近端、远端及反射电压；源匹配时另有带限时域反射系数。非 IBIS 模型；不据此推断眼图或抖动。
- `eye` 仅折叠已有接收机端波形，传 `waveformPath:"artifacts/receiver.csv"`（UTF-8，列 `time_s,voltage_v`），以及 `model:{source,driver,receiver,channel,excitation,bits,bitRate,firstBitCenterS,lowMaximumV,highMinimumV}`。四项模型和波形出处必须明确，声明用于折叠的实际发送位序、符号率和接收端采样相位。少于 16 样本/UI 或窗口不足会拒绝。只报告该捕获的中心开口和阈值错点，不推断实际 BER、抖动模板或协议合规。
- `openems_microstrip`：`{source,heightM,widthsM:[inputWidth,outputWidth],lengthM,referenceOhm,er,bandHz}`；需外部运行时，局部零厚 PEC 微带宽度阶跃，只有正向 S11/S21。需要网格、边界和时域能量衰减均有证据才报告该模型通过数值检查。其它三维几何用有模型及校准的外部脚本。
- `openems_through_via`：`{source,dielectricHeightEachM,traceWidthM,landDiameterM,barrelOuterDiameterM,antipadSideM,referencePlaneOffsetM,referenceOhm,er,bandHz,absoluteSTolerance}`。显式对称双面结构：上、下微带共用中间参考铜面，信号通孔穿过方形反焊盘。参考面偏移是端口平面到通孔中心的距离，S11/S21 包含此段走线。只做指定 PEC 通孔夹具的正向求解；没有原生 PCB 自动提取、孔壁损耗或连接器。只在粗/细/扩边界和三轮能量衰减通过时报告数值检查通过。
  - 两侧参考面分离时，用 `separateReferences:{source,dielectricHeightsM:[top,bottom],traceWidthsM:[top,bottom],antipadSidesM:[top,bottom],planeGapM,stitches:[{xyM:[x,y],diameterM}]}` 替代单参考面的三个几何字段；显式通孔只连接两个内部参考面。默认对向直线；也可加 `sameSideLaunches:[topVerticesM,bottomVerticesM]`，两条中心线从 `[0,0]` 沿 +x 前进，每个末点后续接到 +x 边界的均匀直线，端口须离开转弯区。仍是均匀无损介质与 PEC 局部几何；不能套用单参考面的 `boardEvidence` 或把合成工件当作实板。
  - 可在 `separateReferences` 中加 `intermediateCopper:[{zM,signalAntipadSideM,stitchAntipadSideM}]`（底→顶，最多 6 层）。`zM` 相对两参考面的中点；每层分别给出信号孔的居中方形反焊盘。`stitchAntipadSideM:null` 明确接通所有回流孔，正值表示以每个回流孔为中心逐一避空。中间铜面延伸至局部仿真盒边界；不自动推断真实网络、铜岛、分割或回流接触。
  - 多层 `openems_through_via` 可在请求外层显式给 `timeoutSeconds`（1–900，默认 240）；每个 Runtime 同时最多一个超过默认时限的通孔求解。用会话取消或直接运行 CLI 时按 Ctrl+C。失败返回 `.boardx/sipi/<resultId>.attempt-<id>.json` 诊断路径，里面是日志和已保存的部分原件，不是有效的 S 参数结果；重新求解需显式发起，不会自动重试。

## 电源及 RF

- `dc_trace`：`{objectIds,copper:{source,temperatureC,conductivitySm},barrels?:[{id,source,platingM,finishedHoleM,lengthM}],fixed:{"net|layer|xNm|yNm":V},loads:[{id,nodes:[positive,return],amps}]}`。先省略 fixed/loads 得到 model_only、节点与电阻；不要猜源、负载和过孔镀铜。同名网络不自动跨越未建模的铜与焊盘。
- `dc_network`：`{source,branches:[{id,nodes:[a,b],ohm}],fixed:{[node]:V},loads:[{id,nodes:[positive,return],amps}]}`；`dc_sheet`：另给 `sheets:[{id,layer,net,source,outerM:[[x,y],...],holesM?:[...],thicknessM,conductivitySm,electrodes:{[name]:[[xmin,ymin],[xmax,ymax]]}}]`、`cellM`（电极节点 `id@name`）、可选 `links`（同 resistor branch + `source`）及 `checkLoadToleranceV`。`dc_board_sheet` 从制造互证铜区 ID 取形状、层、网络和铜厚，其 sheets 输入只需 `{id,source,conductivitySm,electrodes}`。限制网格，检查导体连续区是否被栅格误删。
- `pdn`：`{source,referenceNode,branches:[{nodes:[a,b],rOhm,lH,cF}],ports:[{nodes:[positive,reference]}],sweep:[startHz,stopHz,count]}`。串联 RLC，未装电容传 `cF:null`，零寄生明确填 0；把电容的 ESR、ESL 及安装路径写进模型；可用 `target:{source,allowedRippleV,stepA}` 或 `target:{source,curve:[[fHz,ohm],...]}`。扫频采样峰值不等于时域压降。
- `pdn_step`：同样的 `source,referenceNode,branches`，加 `supplyNode,supplyV,loadNodes:[a,b],idleA,activeA,delayS,riseS,stopS,maxStepS`。ngspice 计算有限上升沿负载阶跃，需要供电及回流实际边界。
- `electrothermal`：`{source,toleranceK,maxIterations,electrical:{fixed,loads,branches:[{id,nodes,ohm,thermalNode,tempCoeffPerK,referenceC}]},thermal:{source,initialC,fixedC,links:[{id,nodes,kelvinPerW}],sourcesW?:[{node,watts}]}}`。仅显式稳态热阻网络，先给热接触、散热边界和数据来源；不得从电流密度或材料名自动推出温升。缺少原型热测量时报告为模型估算。
- `touchstone`：`touchstonePath:"refs/channel.s2p"` 置于外层；`model:{source,deembedding,ports:[{name,positive,reference},...]}`，端口按文件顺序。首版离线读 Touchstone 1.x S/RI、MA、DB，单一实参考阻抗。可加 `mixedModePairs:[[1,2],[3,4]]` 显式指定正负极并计算模式转换。多参考阻抗、2.x 和重归一化用独立 Python 环境中的 scikit-rf。缺驱动器/激励和经验证通道，不生成眼图、测量型 TDR、协议合规与时序裕量。
  - 可加 `reflectionPort` 及 `transmission:{from,to,maxDelayS?}` 显式选择文件端口；提供有依据的单程时延上界、相位采样及传输幅度均满足时才计算群延迟。
