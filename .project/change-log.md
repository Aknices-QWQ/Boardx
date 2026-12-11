# 状态变更日志

本日志按时间追加。每个状态或实质记录变更都应有可定位的条目。

### 2026-12-05 | CHANGE-001
- 对象：工作流规则及 `.project/` 初始化
- 变化：新增
- 依据：用户明确要求建立 Intent-Driven Development Workflow，并授权创建工作流文件
- 操作者：Codex

### 2026-12-05 | CHANGE-002
- 对象：`REQ-001`，`.project/requirements.md` 和 `.project/project-state.md`
- 变化：新增，状态为已确认
- 依据：用户明确提出工作流目标、交付文件和验收要求
- 操作者：Codex

### 2026-12-05 | CHANGE-003
- 对象：`REQ-002`，`.project/requirements.md`；`DEC-001`，`.project/decisions.md`
- 变化：新增；需求状态为已确认，决策状态为已决定
- 依据：用户确认 Boardx 项目绑定嘉立创EDA工程、每个项目可有多个会话、打开项目自动打开工程，并将 SCH 等工程内容管理留待后续
- 操作者：Codex

### 2026-12-05 | CHANGE-004
- 对象：`REQ-002`，`.project/requirements.md` 和 `.project/project-state.md`；项目与会话管理实现，`src/App.tsx`、`src/App.css`、`src/project-store.ts`、`src/easyeda-bridge.ts`
- 变化：需求状态“已确认” -> “已完成”；实现完成并通过生产构建
- 依据：用户确认范围并授权实施；`npm run build` 成功
- 操作者：Codex

### 2026-12-05 | CHANGE-005
- 对象：`REQ-002`，`.project/requirements.md`；`PROP-001`，`.project/proposals.md`；`DEC-002`，`.project/decisions.md`；`.project/project-state.md`
- 变化：REQ-002 范围扩展，状态“已完成” -> “实施中”；新增已接受方案和已决定事项
- 依据：用户要求从 Boardx 创建时在嘉立创EDA创建同名工程，接受 Beta API 并授权实施
- 操作者：Codex

### 2026-12-05 | CHANGE-006
- 对象：`REQ-002`，`.project/requirements.md` 和 `.project/project-state.md`；`src/App.tsx`、`src/easyeda-bridge.ts`、`src/App.css`
- 变化：REQ-002 状态“实施中” -> “已完成”；增加 Boardx 创建同名嘉立创EDA工程并打开的流程
- 依据：用户接受 Beta API 并明确授权实施；`npm run build` 成功
- 操作者：Codex

### 2026-12-05 | CHANGE-007
- 对象：`REQ-003`、`REQ-004`，`.project/requirements.md`；`PROP-002`、`PROP-003`，`.project/proposals.md`；`DEC-003`、`DEC-004`、`DEC-005`，`.project/decisions.md`；`.project/project-state.md`
- 变化：新增并确认模型管理、IDE 工作台和 Windows 窗口联动需求；新增已接受方案和已决定事项；需求状态为“实施中”
- 依据：用户明确要求添加 OpenAI 兼容模型管理、VS Code 气质而不照搬的固定布局，并确认嘉立创EDA窗口同步移动/最小化/恢复及随 Boardx 启动
- 操作者：Codex

### 2026-12-05 | CHANGE-008
- 对象：`REQ-003`、`REQ-004`，`.project/requirements.md` 和 `.project/project-state.md`；模型设置与 IDE 布局，`apps/pi-runtime/src/ai-models.ts`、`apps/pi-runtime/src/server.ts`、`src/ModelSettings.tsx`、`src/App.tsx`、`src/App.css`；Windows 窗口联动，`src-tauri/Cargo.toml`、`src-tauri/src/lib.rs`、`src-tauri/src/window_pair.rs`
- 变化：REQ-003、REQ-004 状态“实施中” -> “已完成”；增加模型服务管理、固定 IDE 工作台和嘉立创EDA窗口联动
- 依据：用户确认实施范围；前端构建、Pi Runtime TypeScript 类型检查和 Windows Release cargo check 成功
- 操作者：Codex

### 2026-12-05 | CHANGE-009
- 对象：`REQ-003`，`.project/requirements.md` 和 `.project/project-state.md`；模型代理设置与请求，`src/ModelSettings.tsx`、`src-tauri/src/window_pair.rs`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/ai-models.ts`；Pi Runtime 自动启动，`src-tauri/src/pi_runtime.rs`、`src-tauri/src/lib.rs`
- 变化：REQ-003 增补 Windows 系统代理开关、代理用于模型发现和运行时请求、桌面启动 Pi Runtime；添加模型发现请求显式使用已配置的 Undici dispatcher
- 依据：用户要求增加 AI 模型服务系统代理开关，并在同一实施范围内修复模型设置页无法连接本地 Pi Runtime 的问题；前端构建、Pi Runtime 类型检查和 Windows Release cargo check 成功，Pi Runtime 健康接口返回 ready
- 操作者：Codex

### 2026-12-05 | CHANGE-010
- 对象：`REQ-001`，根目录 `AGENTS.md`、四个 Skill、`.project/README.md`、`.project/requirements.md`、`.project/project-state.md`、`.project/workflow-validation.md` 和本变更日志
- 变化：`REQ-001` 验收条件补充实施必须使用明确命令 `执行<REQ-ID>`；同步更新技能路由、执行规则和行为场景
- 依据：用户于 2026-12-05 明确要求，除非明确提到“执行XXX-XX”，否则不开始实施，也不根据推断的修改意图直接修改
- 操作者：Codex

### 2026-12-05 | CHANGE-011
- 对象：`REQ-005`，`.project/requirements.md`；`DEC-006`，`.project/decisions.md`；`.project/project-state.md`
- 变化：新增已确认需求并置为“实施中”；新增已决定事项；摘要更新当前实施状态
- 依据：用户当前指令明确确认新增 REQ-005（工作区侧栏默认收起，可手动展开），并发出 `执行REQ-005`
- 操作者：Codex

### 2026-12-05 | CHANGE-012
- 对象：`REQ-005`，`.project/requirements.md` 和 `.project/project-state.md`；侧栏控制，`src/App.tsx`、`src/App.css`
- 变化：REQ-005 状态“实施中” -> “已完成”；应用启动时默认收起工作区侧栏，顶部工具栏可切换显示；生产构建通过
- 依据：用户当前指令中的 `执行REQ-005`；`npm run build` 和 `git diff --check` 成功
- 操作者：Codex

### 2026-12-05 | CHANGE-013
- 对象：`REQ-006`，`.project/requirements.md`；`DEC-007`，`.project/decisions.md`；`.project/project-state.md`
- 变化：新增已确认需求并置为“实施中”；新增已决定事项；摘要更新当前实施重点
- 依据：用户当前指令明确确认 REQ-006（会话工作区改为聊天界面，项目与执行信息通过可展开区域及消息详情呈现），并发出 `执行REQ-006`
- 操作者：Codex

### 2026-12-05 | CHANGE-014
- 对象：`REQ-006`，`.project/requirements.md` 和 `.project/project-state.md`；会话聊天界面，`src/App.tsx`、`src/App.css`
- 变化：REQ-006 状态“实施中” -> “已完成”；工作台改为会话聊天布局，历史任务以消息形式呈现，项目与运行详情改为可展开查看
- 依据：用户当前指令中的 `执行REQ-006`；`npm run build` 和 `git diff --check` 成功
- 操作者：Codex

### 2026-12-05 | CHANGE-015
- 对象：`REQ-006`，`.project/requirements.md` 和 `.project/project-state.md`；聊天区域 Markdown 渲染
- 变化：REQ-006 范围增加助手回复 Markdown 渲染，状态“已完成” -> “实施中”
- 依据：用户当前指令要求将聊天区域 Markdown 渲染加入 `REQ-006` 并执行 `执行REQ-006`
- 操作者：Codex

### 2026-12-05 | CHANGE-016
- 对象：`REQ-006`，`.project/requirements.md` 和 `.project/project-state.md`；`src/App.tsx`、`src/App.css`、`package.json`、`package-lock.json`
- 变化：REQ-006 状态“实施中” -> “已完成”；助手回复支持 Markdown 与 GFM 表格、删除线等语法
- 依据：用户当前指令要求将聊天区域 Markdown 渲染加入 `REQ-006` 并执行 `执行REQ-006`；`npm run build` 成功，`npm run lint` 完成并报告 6 条位于本次改动之外的警告
- 操作者：Codex

### 2026-12-05 | CHANGE-017
- 对象：REQ-007，.project/requirements.md 和 .project/project-state.md
- 变化：新增已确认需求；状态摘要更新为等待实施授权
- 依据：用户确认在整个界面调节字号，并确认默认 100%、范围 80%–150%、步进 5%、立即生效、重启后保留及窄窗口可用性
- 操作者：Codex
### 2026-12-05 | CHANGE-018
- 对象：REQ-007，.project/requirements.md 和 .project/project-state.md；src/App.tsx、src/App.css
- 变化：REQ-007 状态“已确认” -> “已完成”；设置中增加界面字号百分比滑块，全局文字按比例缩放并在本机持久保存
- 依据：用户当前指令中的 `执行REQ-007`；`npm run build` 和 `git diff --check -- src/App.tsx src/App.css` 成功；`npm run lint` 完成并报告 6 条警告
- 操作者：Codex

### 2026-12-05 | CHANGE-019
- 对象：`REQ-003`，`.project/requirements.md` 和 `.project/project-state.md`
- 变化：REQ-003 状态“已完成” -> “实施中”；增加 Pi Runtime 不可达后的自动恢复和 API Key 跨重启持久化验收条件
- 依据：用户当前指令明确发出 `执行REQ-003`，要求 Pi Runtime 不可达时由程序重启 Runtime
- 操作者：Codex

### 2026-12-06 | CHANGE-020
- 对象：`REQ-008`、`REQ-009`，`.project/requirements.md`；`.project/project-state.md`
- 变化：新增两项已确认需求；摘要更新为等待实施授权
- 依据：用户确认每个项目按当前 Windows 用户名生成并独立配置 AI 工作路径，创建后可修改且修改时询问是否移动文件；用户确认聊天流式输出、工具调用和命令展示、LLM 简短提示及可展开详情
- 操作者：Codex

### 2026-12-06 | CHANGE-021
- 对象：`REQ-010`，`.project/requirements.md`；`PROP-004`，`.project/proposals.md`；`DEC-008`，`.project/decisions.md`；`.project/project-state.md`
- 变化：新增已确认需求、已接受方案和已决定事项；摘要更新为等待实施授权
- 依据：用户确认立创商城筛选器仅由 AI 对话调用，并选择 Boardx 管理的 WebView2 无窗口模式；用户说明 CDP 仅用于探索
- 操作者：Codex

### 2026-12-06 | CHANGE-022
- 对象：`REQ-011`，`.project/requirements.md`；`.project/project-state.md`
- 变化：新增已确认需求；摘要更新为等待实施授权，并记录技术评估未决项
- 依据：用户确认 Agent 在稀疏及拥挤原理图中规划连线路径，并要求纳入模型服务状态和 EDA 工具接入条件；用户明确暂不确认技术方案
- 操作者：Codex

### 2026-12-06 | CHANGE-023
- 对象：`REQ-010`，`.project/requirements.md`；`.project/project-state.md`
- 变化：补充登录/验证时暂停任务、在聊天和顶部提示用户，并在同一 WebView2 会话登录后恢复原任务的范围与验收条件；需求仍为“已确认”
- 依据：用户明确要求遇到登录时在聊天和应用顶部提示用户登录
- 操作者：Codex

### 2026-12-06 | CHANGE-024
- 对象：`REQ-001`；根目录 `AGENTS.md`、需求工程 Skill、`.project/README.md`、`.project/requirements.md`、`.project/project-state.md`、`.project/workflow-validation.md` 和新增的 `.project/requirement-drafts.md`
- 变化：`REQ-001` 增加跨会话需求草稿能力；草稿使用 `DREQ-###` 编号，可由用户明确要求整理或保存，确认后关联至正式 `REQ-###`
- 依据：用户明确要求增加需求草稿层用于跨会话同步，并在当前指令发出 `执行REQ-001`
- 操作者：Codex

### 2026-12-06 | CHANGE-025
- 对象：`REQ-011`，`.project/requirements.md`；`DREQ-001`，`.project/requirement-drafts.md`；`.project/project-state.md`
- 变化：`REQ-011` 从“已确认”更正为“已撤回（误登记）”；相同内容转入待确认草稿 `DREQ-001`；摘要同步更正
- 依据：用户明确指出原理图布线内容仍是草稿，要求将 `REQ-011` 放入 DREQ
- 操作者：Codex

### 2026-12-06 | CHANGE-026
- 对象：`REQ-010`，`.project/requirements.md` 和 `.project/project-state.md`
- 变化：需求状态“已确认” -> “实施中”；当前重点更新为实施立创商城 WebView2 筛选
- 依据：用户当前指令明确发出 `执行REQ-010`
- 操作者：Codex

### 2026-12-06 | CHANGE-029
- 对象：`REQ-010`，`.project/requirements.md` 和 `.project/project-state.md`；`apps/pi-runtime/src/lcsc-selection.ts`、`apps/pi-runtime/src/lcsc-browser-bridge.ts`、`apps/pi-runtime/src/server.ts`、`src-tauri/src/lcsc_browser.rs`、`src-tauri/src/lib.rs`、`src-tauri/Cargo.toml`、`src/App.tsx`、`src/App.css`
- 变化：接入 Boardx 管理的后台 WebView2 会话、Pi Runtime 浏览器命令桥、登录暂停/恢复通道、聊天和顶部登录提示；REQ-010 保持“实施中”，商城登录端到端验证待完成
- 依据：用户当前指令中的 `执行REQ-010`；前端生产构建、Pi Runtime 类型检查和 Windows 目标 cargo check 通过
- 操作者：Codex

### 2026-12-06 | CHANGE-027
- 对象：`REQ-009`，`.project/requirements.md` 和 `.project/project-state.md`
- 变化：状态“已确认” -> “实施中”；开始实施流式任务事件、聊天增量显示和工具调用详情
- 依据：用户当前指令明确发出 `执行REQ-009`
- 操作者：Codex

### 2026-12-06 | CHANGE-028
- 对象：`REQ-009`，`.project/requirements.md`、`.project/project-state.md`；`apps/pi-runtime/src/server.ts`、`src/App.tsx`、`src/App.css`、`src/project-store.ts`
- 变化：状态“实施中” -> “已完成”；Pi Agent 任务支持流式回复、按序工具调用/命令事件、调用说明和可展开参数/结果详情
- 依据：用户当前指令中的 `执行REQ-009`；`npm run build`、Pi Runtime `npm run typecheck` 和 `git diff --check` 成功
- 操作者：Codex

### 2026-12-06 | CHANGE-030
- 对象：`CHANGE-027` 和 `CHANGE-029`，`.project/change-log.md`；`REQ-010`，`.project/requirements.md`；`.project/project-state.md`
- 变化：因并行更新导致 CHANGE-027 重号，将 REQ-010 实施记录更正为 CHANGE-029；REQ-009 保留 CHANGE-027，摘要和关联记录同步更正
- 依据：发现 CHANGE-027 同时关联 REQ-009 与 REQ-010，按追加日志规则保留两项工作并消除编号冲突
- 操作者：Codex

### 2026-12-06 | CHANGE-031
- 对象：`REQ-003`，`.project/requirements.md` 和 `.project/project-state.md`；`package.json`
- 变化：开发启动脚本不再并行启动第二个 Pi Runtime，Runtime 由 Tauri Rust 监控器统一启动；故障注入后确认监控器重新拉起服务并恢复健康状态；API Key 在重启后仍可读取，实际模型调用诊断发现已保存值含非 ASCII 字符，REQ-003 保持实施中
- 依据：用户报告 Pi Runtime 未自动恢复并要求继续处理；`npm run build`、`cargo check --manifest-path src-tauri/Cargo.toml`、`git diff --check -- package.json` 通过；通过终止监听进程验证自动恢复
- 操作者：Codex

### 2026-12-06 | CHANGE-032
- 对象：`REQ-010`，`.project/project-state.md`；立创商城筛选端到端验证
- 变化：筛选登录流程仍待端到端验证；记录当前运行的 Boardx `app.exe` 早于新增 Tauri 命令，真实筛选请求因浏览器命令未被前端轮询而超时
- 依据：用户告知已登录后发起分类查询；Pi Runtime 返回“Boardx WebView2 未能在 30 秒内完成立创商城操作”；检查进程启动时间早于桥接实现
- 操作者：Codex

### 2026-12-06 | CHANGE-033
- 对象：`REQ-009`，`.project/requirements.md` 和 `.project/project-state.md`；`apps/pi-runtime/src/hardware-design-graph.ts`、`apps/pi-runtime/src/server.ts`、`apps/temporal-worker/Cargo.toml`、`apps/temporal-worker/src/main.rs`、`apps/temporal-worker/src/workflow.rs`、`src/App.tsx`、`src/project-store.ts`
- 变化：补充 LangGraph 节点和 Temporal 持久工作流的流式事件转发；聊天现在显示三种执行模式的回复增量及工具调用详情
- 依据：用户当前指令中的 `执行REQ-009`；前端 `npm run build`、Pi Runtime `npm run typecheck`、Temporal Worker `cargo check`、`cargo fmt --check` 和 `git diff --check` 成功
- 操作者：Codex

### 2026-12-06 | CHANGE-034
- 对象：`DREQ-001`、`REQ-012`，`.project/requirement-drafts.md` 和 `.project/requirements.md`；`PROP-005`，`.project/proposals.md`；`DEC-009`，`.project/decisions.md`；`.project/project-state.md`
- 变化：用户确认原理图 L2 操作 API、改动预检和 Review、区域及增删改展示、轻量 Review 状态、导线线宽和主电流路径加粗；`DREQ-001` 转为已确认的 `REQ-012`；技术方向登记为 `PROP-005` 和 `DEC-009`。符号库引脚排列、位置和间距编辑明确排除在当前范围外。
- 依据：用户于 2026-12-06 逐项确认上述范围，并明确暂不确认符号或引脚间距调整。
- 操作者：Codex

### 2026-12-06 | CHANGE-035
- 对象：`DREQ-002`，`.project/requirement-drafts.md`；`.project/project-state.md`
- 变化：新增待确认需求草稿，记录 Boardx 分发包自带 ngspice、按需仿真及成熟参考电路跳过仿真的范围和验收条件；同步摘要及开放问题
- 依据：用户于 2026-12-06 确认接入 ngspice、说明成熟且直接采用数据手册或可信来源的电路无需仿真，并要求用户下载的 Boardx 软件自带仿真引擎；“继续”承接先整理需求草稿的阶段
- 操作者：Codex

### 2026-12-06 | CHANGE-036
- 对象：`DREQ-002`，`.project/requirement-drafts.md`；`.project/project-state.md`
- 变化：待确认草稿补充以 Boardx 原理图为输入、由 Agent 判定仿真需要，以及在用户要求改进且没有成熟参考电路时自主规划并迭代仿真调整；平台和候选方案写回方式保留为待确认事项
- 依据：用户选择 Boardx 原理图作为首版仿真输入，并选择由 Agent 判定成熟参考电路可跳过仿真；用户补充无成熟电路时希望 AI 自主规划并通过仿真调整
- 操作者：Codex

### 2026-12-06 | CHANGE-037
- 对象：`DREQ-002`，`.project/requirement-drafts.md`；`.project/project-state.md`
- 变化：明确首发平台为 Windows；仿真优化候选应用至原理图时沿用 `REQ-012` Review 流程；移除已解决的平台及候选写回未决事项
- 依据：用户选择 Windows 作为仿真引擎首发平台；Boardx 原理图改动遵循用户已确认的 `REQ-012` Review 范围
- 操作者：Codex

### 2026-12-06 | CHANGE-038
- 对象：`DREQ-002`、`REQ-013`，`.project/requirement-drafts.md` 和 `.project/requirements.md`；`.project/project-state.md`
- 变化：用户确认的 `DREQ-002` 转为正式需求 `REQ-013`；草稿保留并标记为已转正式，摘要更新为等待明确实施授权
- 依据：用户于 2026-12-06 明确回复确认 `DREQ-002` 符合需求
- 操作者：Codex

### 2026-12-06 | CHANGE-038
- 对象：`REQ-003`，`.project/project-state.md`；`apps/pi-runtime/src/ai-models.ts`、`apps/pi-runtime/src/server.ts`
- 变化：模型发现和凭据保存拒绝非 ASCII API Key；模型设置将此类 Key 标为未配置；活动模型解析和任务调用返回清楚的凭据格式错误
- 依据：用户反馈仍无法连接 Runtime；健康接口正常，任务请求 502 的 Pi 诊断显示凭据字符不能转换为 HTTP Header 字符串；Pi Runtime 类型检查、前端构建以及重启后的故障恢复与诊断响应验证通过
- 操作者：Codex

### 2026-12-06 | CHANGE-039
- 对象：`CHANGE-038`，`.project/change-log.md`；`REQ-013` 和 `DREQ-002` 的关联记录，`.project/requirements.md`、`.project/requirement-drafts.md` 和 `.project/project-state.md`
- 变化：更正 `CHANGE-038` 编号冲突；将 DREQ-002 转为 REQ-013 的记录编号修正为 CHANGE-039，CHANGE-038 保留给 REQ-003 的模型凭据格式修复
- 依据：完成需求登记时发现与并行记录的 CHANGE-038 重号；保留两项历史变化并以新日志编号消除关联歧义
- 操作者：Codex

### 2026-12-06 | CHANGE-040
- 对象：`REQ-013`，`.project/requirements.md` 和 `.project/project-state.md`
- 变化：状态“已确认” -> “实施中”；开始实施随 Windows 版 Boardx 分发 ngspice 仿真引擎
- 依据：用户当前指令明确写出 `执行REQ-013`
- 操作者：Codex

### 2026-12-06 | CHANGE-042
- 对象：`REQ-008`，`.project/requirements.md` 和 `.project/project-state.md`；`src/project-store.ts`、`src/App.tsx`、`src-tauri/src/lib.rs`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/command-harness.ts`、`apps/temporal-worker/src/main.rs`、`apps/temporal-worker/src/workflow.rs`
- 变化：状态“已确认” -> “已完成”；项目保存独立 AI 工作路径，新项目按当前 Windows 用户目录创建默认路径，旧项目首次打开时补齐路径；单 Agent、LangGraph 和 Temporal 任务与审批命令均使用对应项目路径；项目菜单可查看、修改路径，并选择移动目录内容或保留文件位置只更新设置
- 依据：用户当前指令明确写出 `执行REQ-008`；前端生产构建、Pi Runtime 类型检查、Tauri 和 Temporal Worker cargo check、Tauri lib.rs rustfmt 检查及 git diff --check 通过
- 操作者：Codex

### 2026-12-06 | CHANGE-043
- 对象：`REQ-012`，`.project/requirements.md` 和 `.project/project-state.md`
- 变化：状态“已确认” -> “实施中”；开始接入原理图 L2 操作工具、Review 和网表验证。
- 依据：用户当前指令明确写出 `执行REQ-012`。
- 操作者：Codex

### 2026-12-06 | CHANGE-044
- 对象：`REQ-012`，`.project/requirements.md` 和 `.project/project-state.md`；`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/server.ts`、`src/SchematicReview.tsx`、`src/App.tsx`、`src/App.css`
- 变化：接入 `schematic_operations` Agent 工具，支持读取工程/图页上下文、器件搜索、放置器件、指定引脚连线、网络符号、图元修改/删除、走线线宽和用户栅格约束；增加待审阅、审批/拒绝、基准过期检测、串行执行、部分失败状态、线网回读及 Boardx Review 视图。符号库引脚编辑不在本次实现范围。REQ-012 保持“实施中”。
- 依据：用户当前指令明确写出 `执行REQ-012`；`npm run build`、Pi Runtime `npm run typecheck`、`git diff --check` 通过；连通 API 的空白原理图只读上下文、预览不写入、栅格拒绝和过期预览拦截已验证。目标 EasyEDA 版本上的写入和模型端到端尚未验证。
- 操作者：Codex

### 2026-12-06 | CHANGE-045
- 对象：`REQ-012`，`.project/requirements.md` 和 `.project/project-state.md`
- 变化：明确记录当前 L2 工具通过已有 API Gateway 接入 Pi Runtime；独立 L2 `.eext` 插件包尚未构建，真实 EDA Beta 写入和网表回读仍待验证。
- 依据：完成实现范围复核后，区分了 Pi Runtime 操作工具与可安装的 EasyEDA 扩展包，并记录端到端验证状态。
- 操作者：Codex

### 2026-12-06 | CHANGE-046
- 对象：`DREQ-004`，`.project/requirement-drafts.md`；`.project/project-state.md`
- 变化：新增待确认草稿，区分 Bug 修复和功能需求，并记录紧急修复授权作为待评估方案；摘要同步更新
- 依据：用户于 2026-12-06 要求 Bug 修复等事项区别处理，并提出可申请全部权限、先处理后补手续
- 操作者：Codex

### 2026-12-06 | CHANGE-041
- 对象：`DREQ-003`，`.project/requirement-drafts.md`；`PROP-006`，`.project/proposals.md`；`DEC-010`，`.project/decisions.md`；`.project/project-state.md`
- 变化：新增待确认需求草稿；记录用户审核通过的架构图驱动 AI 模块化设计方案及对应决策；同步项目摘要
- 依据：用户提出架构图生成、编辑、逐步细化、电源树、以图驱动 AI 后续设计和按模块绘制原理图；审核通过完整方案后要求继续需求整理
- 操作者：Codex

### 2026-12-06 | CHANGE-047
- 对象：`REQ-013`，`.project/requirements.md` 和 `.project/project-state.md`；`src-tauri/tauri.conf.json`、`src-tauri/src/pi_runtime.rs`、`src-tauri/resources/ngspice/`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/ngspice.ts`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/hardware-design-graph.ts`
- 变化：Windows MSI 随包包含 ngspice 47 x64、依赖 DLL、仿真模型、初始化文件、许可证和对应源码；Pi Runtime 可从 EasyEDA 导出的 Ngspice 网表运行批处理仿真，并校验候选网表基准哈希及仿真状态；REQ-013 保持“实施中”，成功 EDA 导出和端到端仿真待验证
- 依据：用户当前指令明确写出 `执行REQ-013`；Pi Runtime TypeScript 类型检查、隔离目录 Tauri Windows 构建、MSI bundle、MSI 管理提取、随 MSI 资源启动 ngspice 的分压仿真通过；EasyEDA 当前活动页的 `getSimulationNetlistFile` 返回未定义
- 操作者：Codex

### 2026-12-06 | CHANGE-048
- 对象：`DREQ-004`，`.project/requirement-drafts.md`；`.project/project-state.md`
- 变化：记录用户认可的只读、可移除、限定当前 Bug 且不改变业务行为的诊断插件免逐次授权方向；明确该方向尚未成为生效规则，其他修复授权问题继续待确认
- 依据：用户对诊断方案评估回复“好的”
- 操作者：Codex

### 2026-12-06 | CHANGE-049
- 对象：`DREQ-004`，`.project/requirement-drafts.md`；`.project/project-state.md`
- 变化：新增待确认的 Bug 快速修复建议；用户明确要求修复后可先实施最小可回退改动，再补建 `BUG-###` 记录；明确该建议尚未改变当前执行门槛
- 依据：用户要求继续推进 Bug 修复流程设计；根据其“先上车后补票”提议整理为范围受限的建议方案
- 操作者：Codex

### 2026-12-06 | CHANGE-051
- 对象：`DEC-011`，`.project/decisions.md`；`DREQ-004`，`.project/requirement-drafts.md`；`.project/project-state.md`
- 变化：用户确认 Bug 快速修复流程；记录为已决定事项，并从草稿未决项移至已确认方向；正式工作流规则尚未更新
- 依据：用户于 2026-12-06 回复“确认”，确认用户明确要求后可先做最小可回退修复，再补建 `BUG-###` 记录
- 操作者：Codex

### 2026-12-06 | CHANGE-050
- 对象：`REQ-003`，`.project/requirements.md` 和 `.project/project-state.md`；`apps/pi-runtime/src/ai-models.ts`
- 变化：修复 OpenAI SDK 使用原生 Fetch 搭配 Undici dispatcher 的不兼容；REQ-003 状态“实施中” -> “已完成”
- 依据：用户当前指令明确发出 `执行REQ-003`；Pi Runtime 类型检查和前端生产构建通过；使用已保存凭据和系统代理获取 9 个模型；活动模型通过代理调用返回 `OK`；Runtime 健康检查正常
- 操作者：Codex

### 2026-12-06 | CHANGE-052
- 对象：`REQ-014`，`.project/requirements.md`；`.project/project-state.md`
- 变化：新增已确认正式需求，规定批准的命令运行期间 Boardx 界面保持可操作，Agent 等待命令结束并接收退出码、输出及超时状态；摘要同步更新
- 依据：用户于 2026-12-06 确认需求内容“执行命令时保持 Boardx 界面可操作”，并确认 Agent 等待命令结果
- 操作者：Codex

### 2026-12-06 | CHANGE-055
- 对象：`REQ-001`，根目录 `AGENTS.md`、意图分析/方案评估/需求工程/实施 Skills、`.project/README.md`、`.project/bugs.md`、`.project/requirement-drafts.md`、`.project/requirements.md`、`.project/decisions.md`、`.project/project-state.md` 和 `.project/workflow-validation.md`
- 变化：将 `DEC-011` 纳入生效规则；增加限定范围的只读诊断授权、用户明确要求后的最小可回退 Bug 快速修复、`BUG-###` 事后记录和行为验证场景；一般需求仍使用 `执行<REQ-ID>`
- 依据：用户于 2026-12-06 明确发出 `执行REQ-001`；Bug 快速修复流程已由用户确认
- 操作者：Codex

### 2026-12-06 | CHANGE-056
- 对象：`REQ-012`，`.project/requirements.md` 和 `.project/project-state.md`；`apps/easyeda-l2-extension/`、`apps/pi-runtime/src/easyeda-extension-bridge.ts`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/server.ts`、`src/SchematicReview.tsx`、`src/App.tsx`、`src/App.css`、`package.json`
- 变化：构建 `boardx-schematic-l2_v0.1.0.eext`，加入版本化 JSON WebSocket API 的 `getContext`、`searchDevices`、`getSimulationNetlist` 和 `applyOperation` 白名单方法；Pi Runtime 插件连接时通过 RPC 调用，未连接时继续兼容 API Gateway。Review 视图显示插件连接状态并提示手动安装及连接步骤。REQ-012 保持实施中。
- 依据：用户要求打包 `.eext`；`npm run build:easyeda-extension` 生成包，SDK zip 清单含扩展入口和配置；`npm run build`、Pi Runtime `npm run typecheck` 通过；WebSocket RPC 与 Review 预览的隔离验证通过。目标 EasyEDA 中的导入和写入仍待用户导入插件后验证。
- 操作者：Codex

### 2026-12-06 | CHANGE-054
- 对象：`REQ-014`，`.project/requirements.md` 和 `.project/project-state.md`；`src-tauri/src/lib.rs`
- 变化：REQ-014 状态“已确认” -> “已完成”；Tauri 命令处理器改为异步等待，子进程监控放入阻塞任务线程，保留原结果结构，并在超时后尝试收集输出；项目摘要同步更新
- 依据：用户当前指令明确发出 `执行REQ-014`；`cargo check --manifest-path src-tauri/Cargo.toml` 通过
- 操作者：Codex

### 2026-12-06 | CHANGE-057
- 对象：`BUG-001`，`.project/bugs.md`；`.project/project-state.md`；`src-tauri/src/lib.rs`、`src-tauri/src/lcsc_browser.rs`
- 变化：新增 Bug 记录；资料平台窗口操作改为异步命令并派发到主线程；立创商城 WebView2 窗口创建改为主线程派发，脚本回调等待移到阻塞任务线程；增加默认关闭的命令耗时诊断日志
- 依据：用户报告资料平台新窗口黑屏并卡住，随后提供立创商城 WebView2 30 秒超时报错并明确要求修复；Tauri Rust 检查、Pi Runtime 类型检查、Rust 文件格式检查和 `git diff --check` 通过；实际桌面复测仍待完成
- 操作者：Codex

### 2026-12-06 | CHANGE-058
- 对象：`BUG-001`，`.project/bugs.md` 和 `.project/project-state.md`
- 变化：Bug 状态“修复已实施，等待桌面复测” -> “已修复，桌面端已验证窗口加载和登录暂停”；记录 Boardx 主界面保持响应及登录后筛选恢复待验证
- 依据：新编译的 Boardx 桌面实测中，立创商城页面正常渲染，Boardx 主窗口保持响应；只读筛选请求约 12 秒进入登录暂停提示，没有出现 30 秒命令桥超时
- 操作者：Codex

### 2026-12-06 | CHANGE-059
- 对象：`DREQ-005`，`.project/requirement-drafts.md`；`.project/project-state.md`
- 变化：新增待确认需求及具体实施说明；项目摘要标记为等待用户审批
- 依据：用户要求先写工具调用提示按对话顺序跟随助手文字的具体实施说明，再由用户审批
- 操作者：Codex

### 2026-12-06 | CHANGE-060
- 对象：`DREQ-005`、`REQ-015`，`.project/requirement-drafts.md`、`.project/requirements.md` 和 `.project/project-state.md`
- 变化：DREQ-005“待确认” -> “已转正式”；新增已确认的 REQ-015 并置为“实施中”；项目摘要更新为正在实施
- 依据：用户当前指令确认 `DREQ-005` 并发出 `执行REQ-015`
- 操作者：Codex

### 2026-12-06 | CHANGE-061
- 对象：`REQ-012`，`.project/requirements.md` 和 `.project/project-state.md`
- 变化：扩展 REQ-012 范围，加入工程/Board/原理图/图页/PCB 及 Device/Symbol/Footprint 的 ID 查询、创建、重命名、删除和 Review；明确插件无目标参数时解析当前 EDA 工程/文档，唯一候选可自动选择，多候选须返回供用户选择。REQ-012 状态保持“实施中”。
- 依据：用户于 2026-12-06 明确要求将这些增删、重命名和 ID 读取接口纳入 REQ-012。
- 操作者：Codex

### 2026-12-06 | CHANGE-062
- 对象：REQ-015，.project/requirements.md 和 .project/project-state.md；src/App.tsx、src/App.css、src/project-store.ts
- 变化：REQ-015 状态“实施中” -> “已完成”；流式助手文字与工具活动按事件顺序保存和显示，工具活动状态及结果原位更新，历史旧记录使用兼容显示
- 依据：用户当前指令中的 `执行REQ-015`；`npm run build` 与目标文件 `git diff --check` 成功；`npm run lint` 完成并报告 8 条警告，均位于本次时间线实现之外
- 操作者：Codex

### 2026-12-06 | CHANGE-063
- 对象：`BUG-001`，`.project/bugs.md` 和 `.project/project-state.md`；`src-tauri/src/lcsc_browser.rs`
- 变化：Bug 范围补充立创商城统一认证弹窗；商城登录 WebView2 增加 HTTP(S) 新窗口创建/显示/聚焦处理，弹窗复用商城配置目录和直连设置；记录状态更新为弹窗代码已编译、桌面验证待完成
- 依据：用户报告商城登录窗口点击登录后无法弹出第二个窗口，并说明登录通过页面内统一认证完成；用户认可弹窗复用 WebView2 会话方案。Rust `cargo check` 和格式/差异检查通过；桌面自动化复测期间用户按 Escape 中止
- 操作者：Codex

### 2026-12-06 | CHANGE-064
- 对象：`BUG-001`，`.project/bugs.md` 和 `.project/project-state.md`；`src-tauri/src/lcsc_browser.rs`
- 变化：根据用户反馈登录状态没有共享，将商城 WebView2 主窗口和认证弹窗显式设为同一 profile；Bug 状态调整为认证状态共享待桌面验证
- 依据：用户指出“没有共享登录状态”；Tauri/Wry 文档说明共享 data directory 的 WebView2 可使用 profile 共享浏览数据，代码进一步在主窗口和弹窗上设置相同 profile 标识。桌面复测尚未完成
- 操作者：Codex

### 2026-12-06 | CHANGE-065
- 对象：`REQ-012`，`.project/requirements.md`、`.project/project-state.md`；`apps/easyeda-l2-extension/src/index.ts`、`apps/easyeda-l2-extension/README.md`、`apps/pi-runtime/src/easyeda-extension-bridge.ts`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/server.ts`、`src/SchematicReview.tsx` 和生成的 `.eext` 插件包
- 变化：插件加载后自动发现并连接 Pi Runtime 的 4180 端口 L2 服务，检查服务身份并用心跳重连；与 API Gateway 的 49620–49629 端口范围和 `easyeda-bridge` 服务身份区分。未指定目标时自动解析当前工程和唯一图页，多候选返回供选择。加入工程及库对象清单、管理 Review、基准过期检查、审批执行与结果回读，并在 Review 页面显示管理操作
- 依据：用户已授权执行 `REQ-012` 并将工程对象增删改查和目标自动解析纳入范围。Pi Runtime `npm run typecheck`、Boardx `npm run build` 和 `npm run build:easyeda-extension` 通过；EasyEDA 插件自动连接及实际读写仍待导入新包后桌面验证
- 操作者：Codex

### 2026-12-06 | CHANGE-066
- 对象：`REQ-012`，`.project/requirements.md`、`.project/project-state.md`；`apps/easyeda-l2-extension/src/index.ts`、`apps/easyeda-l2-extension/extension.json`、`apps/easyeda-l2-extension/README.md`、`apps/pi-runtime/src/easyeda-schematic.ts` 和重新生成的 `.eext` 插件包
- 变化：EasyEDA 实测自动发现连接正常，Pi Agent 可读取当前工程、Board、原理图、图页、PCB 和库对象清单。测试发现当前文档是 PCB、唯一图页存在时，`0.1.0` 未自动选图页；修正插件及 API Gateway 兼容脚本的唯一候选解析，并将扩展版本更新为 `0.1.1`
- 依据：用户告知已安装插件。Pi Agent 对 `get_context` 和 `list_objects` 发起无写入调用；已确认 `0.1.0` 返回 `selectionRequired`，修复后生成 `0.1.1`，等待导入后复测。Pi Runtime 类型检查通过
- 操作者：Codex

### 2026-12-06 | CHANGE-067
- 对象：`REQ-012`，`.project/requirements.md` 和 `.project/project-state.md`
- 变化：更新插件验证状态为 `0.1.1` 已导入但尚未在当前 EasyEDA 会话加载；Runtime 仍报告 `0.1.0`，target 自动选择复测待扩展重新加载
- 依据：用户告知已导入更新包；Pi Runtime 插件状态接口仍返回 `extensionVersion: 0.1.0`，只读 `get_context` 仍返回 `target: null`。`.eext` 内 `extension.json` 已核实版本字段为 `0.1.1`
- 操作者：Codex

### 2026-12-06 | CHANGE-068
- 对象：`REQ-012`，`.project/requirements.md`、`.project/project-state.md`；`apps/pi-runtime/src/easyeda-extension-bridge.ts`；EasyEDA 工程 `111` 中 `Schematic1` 的预览图页
- 变化：Pi Runtime 选择最近心跳的 L2 连接，清理超时连接并按连接隔离待处理请求。遵照用户要求改用 EDA 原生画布预览，在图页 `5V Divider Preview`（UUID `58b349a4d55eea55`）放置两个默认值 10K 的 Res_0603、电源符号和连接线；原 `P1` 未改动。Boardx 原 Review 因旧插件目标解析失败在首项前停止，状态为“需核对”，实际应用数为 0
- 依据：用户报告 L2 连续请求超时，要求分压电路在 EDA 中预览并明确“不自绘”。Runtime 类型检查通过；EDA 实际网表显示 `5V` 接 R1-1、`2.5V` 接 R1-2/R2-1、`GND` 接 R2-2；P1 保持原样
- 操作者：Codex

### 2026-12-06 | CHANGE-068
- 对象：`BUG-001`，`.project/bugs.md` 和 `.project/project-state.md`；`src-tauri/src/webview_profile.rs`、`src-tauri/src/lib.rs`、`src-tauri/src/lcsc_browser.rs`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`
- 变化：资料窗口和商城后台/认证窗口按 Public Suffix List 解析的注册主域名共用独立 WebView2 数据目录；不同主域名分离；LCSC 主域复用既有后台数据目录；直连平台继续为同域窗口及弹窗应用一致的直连参数。新增 4 项主域名配置测试。
- 依据：用户明确选择“同一主域名共享”；`cargo check`、目标 Rust 格式检查、差异检查通过；4 项主域名归组测试通过；桌面复测期间用户按 Escape 中断，弹窗和登录状态仍待实际验证。
- 操作者：Codex

### 2026-12-06 | CHANGE-069
- 对象：`BUG-001`，`.project/bugs.md` 和 `.project/project-state.md`；`src-tauri/src/webview_profile.rs`、`src-tauri/src/lib.rs`、`src-tauri/src/lcsc_browser.rs`
- 变化：同一主域名的数据目录中的资料主窗口、认证弹窗和 LCSC 后台窗口显式使用相同 WebView2 profile 标识；不同主域名仍用不同数据目录；记录用户反馈登录状态仍显示未登录及最新绑定待桌面验证
- 依据：用户明确指出仍显示未登录，并要求不再探测其环境；在不访问用户界面的前提下将同域共享从数据目录复用强化为显式 profile 绑定。Rust 编译及 4 项域名配置测试通过
- 操作者：Codex

### 2026-12-06 | CHANGE-070
- 对象：`BUG-001`，`.project/bugs.md` 和 `.project/project-state.md`；新构建的 `src-tauri/target/debug/app.exe`
- 变化：将同域 WebView2 profile 绑定修复编译进开发版应用，并更新 Bug 验证状态为等待使用新构建确认登录状态
- 依据：用户表示仍显示未登录并明确要求不要再探测其环境；`cargo build` 成功，4 项主域名配置单元测试、`cargo check`、格式检查和差异检查通过；未操作桌面
- 操作者：Codex

### 2026-12-06 | CHANGE-071
- 对象：`REQ-012`，`.project/requirements.md`、`.project/project-state.md`；`apps/easyeda-l2-extension/src/index.ts`、`apps/easyeda-l2-extension/extension.json`、`apps/easyeda-l2-extension/README.md` 和 `.eext` 插件包
- 变化：L2 对指定图页的读取和写入流程在 `openDocument` 后激活目标文档，并验证当前页 UUID；发布扩展版本 `0.1.2`
- 依据：用户要求分压电路直接在原图创建并明确要求使用 L2。实测旧连接未激活目标页，P1 检查与实际活动预览页存在不一致；为防止再写错页面，修正目标激活流程。Pi Runtime 类型检查和扩展构建通过；当前 L2 连接状态为空，尚未在 P1 执行写入
- 操作者：Codex

### 2026-12-06 | CHANGE-072
- 对象：`REQ-016`，`.project/requirements.md` 和 `.project/project-state.md`；`DEC-012`，`.project/decisions.md`
- 变化：新增已确认需求及独立桌面小窗口方案决策；需求状态为“已确认”，等待实施命令
- 依据：用户确认开发服务启动器，选择独立桌面小窗口及 Boardx 开发栈和可选 Temporal 服务范围，并要求包含停止操作
- 操作者：Codex

### 2026-12-06 | CHANGE-073
- 对象：`REQ-016`，`.project/requirements.md` 和 `.project/project-state.md`；`scripts/Dev-Service-Manager.ps1`、`Start-Dev-Service-Manager.cmd`
- 变化：状态“已确认” -> “已完成”；新增独立 Windows 服务管理窗口，提供状态查看、启动、停止和重启，并限制停止操作只针对本窗口启动的进程树
- 依据：用户当前指令中的 `执行REQ-016`；Windows PowerShell 5.1 成功解析并启动桌面窗口，`git diff --check` 通过；没有启动服务进行端到端操作验证
- 操作者：Codex

### 2026-12-06 | CHANGE-074
- 对象：`BUG-001`，`.project/bugs.md` 和 `.project/project-state.md`；`src-tauri/src/lcsc_browser.rs`、`src-tauri/src/lib.rs`、`src/ResearchView.tsx`、`src/App.css`
- 变化：新增按需调用的 LCSC WebView2 只读诊断接口和资料检索页诊断入口，返回窗口及 profile 目录存在状态、当前主机、readyState、登录提示/入口/账户标记和筛选任务等待状态；不返回完整网址、页面文本、Cookie 或令牌
- 依据：用户明确要求增加直接 WebView2 调试接口；Rust `cargo check`、前端 `npm run build`、Rust 格式检查、`git diff --check` 及 4 项域名归组测试通过
- 操作者：Codex

### 2026-12-06 | CHANGE-075
- 对象：`BUG-001`，`.project/bugs.md` 和 `.project/project-state.md`；`apps/pi-runtime/src/lcsc-browser-bridge.ts`、`apps/pi-runtime/src/server.ts`、`src/ResearchView.tsx`
- 变化：将只读诊断暴露为本机 REST 连接器 `GET /api/debug/lcsc-webview`，资料检索页按钮也通过此连接器读取；组合账户链接、问候语和登录提示判断认证状态，并兼容旧版响应
- 依据：用户澄清需要 Codex 直接连接和操作调试接口。通过 Node 连接器请求本机 Pi Runtime，返回页面 `readyState=complete`、主机 `www.szlcsc.com`、账户链接和问候语可见、登录提示不可见，Pi Runtime 登录等待为假。`npm run typecheck`、`npm run build` 和 `git diff --check` 通过
- 操作者：Codex

### 2026-12-11 | CHANGE-076
- 对象：`REQ-017`，`.project/requirements.md` 和 `.project/project-state.md`；`DEC-013`，`.project/decisions.md`
- 变化：新增已确认需求及界面按钮启停窗口联动的决策；需求等待实施命令
- 依据：用户要求增加吸附到嘉立创EDA的按钮，明确选择窗口联动，并要求跳过需求草稿直接登记正式需求
- 操作者：Codex

### 2026-12-11 | CHANGE-077
- 对象：`REQ-017`，`.project/requirements.md` 和 `.project/project-state.md`；`src/App.tsx`、`src/App.css`、`src-tauri/src/lib.rs`、`src-tauri/src/window_pair.rs`
- 变化：需求状态“已确认” -> “已完成”；状态栏新增窗口联动按钮，窗口配对监视器支持暂停和恢复
- 依据：用户当前指令明确发出 `执行REQ-017`。`npm run build`、`cargo check`、修改文件的 Rust 格式检查和 `git diff --check` 通过；Tauri 开发应用自动重建并运行
- 操作者：Codex

### 2026-12-11 | CHANGE-078
- 对象：`REQ-012`，`.project/requirements.md` 和 `.project/project-state.md`；`DEC-014`，`.project/decisions.md`
- 变化：修订实施中的 REQ-012，将嘉立创 EDA 官方 CLI 确认为操作入口，并保留 L2 操作能力和 Boardx Review；登记用户方案决策
- 依据：用户明确确认使用嘉立创 EDA 提供的 CLI 操作 EDA，并确认保留既有 L2 操作和 Review 方案
- 操作者：Codex

### 2026-12-11 | CHANGE-079
- 对象：`REQ-012`，`.project/requirements.md` 和 `.project/project-state.md`；`apps/pi-runtime/src/easyeda-cli.ts`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/server.ts`、`apps/easyeda-l2-extension/README.md`、`src/SchematicReview.tsx`
- 变化：接入官方 CLI 会话枚举和 `invoke --code-file -` 调用；原理图和工程对象操作按目标工程/图页选择会话；移除 Runtime WebSocket 入口及插件状态查询；Review 页标注 CLI 操作方式。REQ-012 保持“实施中”，等待目标工程的客户端操作与 Review 回读验证
- 依据：用户当前指令明确发出 `执行REQ-012`。Pi Runtime 类型检查、前端 `npm run build`、`git diff --check` 通过；本机嘉立创 EDA CLI `4.1.128.eafc08c8` 的会话列表、stdin 代码调用、EDA API 基础读取和脚本错误传递通过。唯一打开的 EDA 会话没有工程，未执行设计写入
- 操作者：Codex

### 2026-12-11 | CHANGE-080
- 对象：`BUG-002`，`.project/bugs.md` 和 `.project/project-state.md`；`apps/pi-runtime/src/lcsc-browser-bridge.ts`、`apps/pi-runtime/src/lcsc-selection.ts`
- 变化：新增 Bug 记录，修正商城登录判定、分类导航、商品卡片读取和枚举筛选提交。数值范围未获商城确认时返回错误。
- 依据：用户明确要求修复立创商城无法查询。Windows 桌面版实测分类列表、商品卡片、精确关键词、零结果和封装筛选通过；Pi Runtime 类型检查和 3 项现有测试通过。
- 操作者：Codex

### 2026-12-11 | CHANGE-081
- 对象：新增 `REQ-018`（`.project/requirements.md`）和 `DEC-015`（`.project/decisions.md`）；更新 `.project/project-state.md`
- 变化：登记已确认的立创商城器件详情和数据手册查找需求及方案决策；需求等待明确执行命令
- 依据：用户于 2026-12-11 确认器件详情与数据手册查找方案，并要求登记确认后的需求范围
- 操作者：Codex

### 2026-12-11 | CHANGE-082
- 对象：新增 `REQ-019`（`.project/requirements.md`）和 `DEC-016`（`.project/decisions.md`）；更新 `.project/project-state.md`
- 变化：登记 Pi Agent 聊天的停止、消息排队、插入功能，以及隐藏模式选择并统一由 Pi Agent 执行的决策；需求等待明确执行命令
- 依据：用户明确确认 Pi Agent 首版范围和模式选择行为，并要求登记需求
- 操作者：Codex

### 2026-12-11 | CHANGE-083
- 对象：`REQ-019`（`.project/requirements.md`）和 `.project/project-state.md`
- 变化：补充连续对话、跨重开恢复和按聊天顺序展示的验收条件；状态由已确认改为实施中
- 依据：用户要求将任务式交互改为连续对话，随后明确要求更新需求并发出 `执行REQ-019`
- 操作者：Codex

### 2026-12-12 | CHANGE-084
- 对象：`REQ-019`（`.project/requirements.md`）和 `.project/project-state.md`；`src/App.tsx`、`src/App.css`、`src/project-store.ts`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/command-harness.ts`
- 变化：实施中 -> 已完成。Pi Agent 使用按会话保存的连续上下文，新消息通过 Pi Agent 执行；聊天显示有序的用户消息、助手回复和工具调用，加入停止、消息排队和插入。
- 依据：按 `执行REQ-019` 实施。前端生产构建、Pi Runtime 类型检查、3 项现有测试和本地模拟模型端到端验证通过；桌面开发实例已重新加载 Pi Runtime，确认回复控制接口可用。
- 操作者：Codex

### 2026-12-12 | CHANGE-085
- 对象：`REQ-012`，`.project/requirements.md`、`.project/project-state.md`
- 变化：扩展实施中的 `REQ-012`，加入原理图概览、热点 PNG 读取和模型图片输入能力。
- 依据：用户明确确认范围并发出 `执行REQ-012`。
- 操作者：Codex

### 2026-12-12 | CHANGE-086
- 对象：`REQ-012`，`.project/requirements.md`、`.project/project-state.md`；Pi Runtime 的原理图读取、工具结果和模型注册；Boardx 模型服务设置
- 变化：完成概览、区域索引和热点 PNG 读取，可按区域编号、图面标签、位号和相对矩形取图；增加逐模型图片输入配置，纯文本模型返回能力提示；活动图页以 UUID 核验。REQ-012 保持实施中。
- 依据：按 `执行REQ-012` 完成扩展。在真实 `core` 图页和多页导出上验证概览及四种热点。通过本地模拟 Chat Completions 和 Responses 验证请求中的 PNG，通过前端构建、Pi Runtime 类型检查和 3 项既有测试。
- 操作者：Codex
