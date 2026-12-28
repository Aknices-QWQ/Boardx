# 状态变更日志

本日志按时间追加。每个状态或实质记录变更都应有可定位的条目。

### 2026-12-13 | CHANGE-141
- 对象：`REQ-027`、`LOCK-010`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-027 已确认 -> 实施中；取得独占实施锁 `LOCK-010`。
- 依据：用户当前指令明确写出 `执行REQ-027`。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-124
- 对象：`BUG-005`，`.project/bugs.md`；`apps/pi-runtime/src/easyeda-cli.ts`、`apps/pi-runtime/src/ask-user.ts`、`apps/pi-runtime/src/server.ts`；`.project/project-state.md`
- 变化：新增并修复；多个已识别嘉立创 EDA 会话现在通过 Boardx `ask_user` 单选询问目标，选择后继续原 CLI 操作；并发任务的选择回调按调用上下文隔离
- 依据：用户当前指令明确要求修复“没有触发让用户指定”的 Bug；Pi Runtime 类型检查和 20 项测试通过
- 操作者：Codex

### 2026-12-12 | CHANGE-125
- 对象：新增 `REQ-030`（`.project/requirements.md`）；新增 `DEC-024`（`.project/decisions.md`）；更新 `REQ-010`（`.project/requirements.md`）和 `.project/project-state.md`
- 变化：新增已确认需求与决策：接入附件 lcsc-agent 全部 13 个 MCP 工具并归为一个工具组，优先承接立创商城请求；保留现有 WebView2 检索实现但默认关闭；不创建 Git 分支。同步更新 `REQ-010`，注明其 WebView2 实现保留但默认关闭，并由 `REQ-030` 约束启用行为。等待 `执行REQ-030`。
- 依据：用户明确确认接入所有工具、统一放在一个工具组、商城请求优先使用该组，并保留但默认关闭 WebView2 实现；明确要求不创建分支。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-126
- 对象：`REQ-025`、`REQ-030`、`LOCK-002`、`LOCK-006`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：按用户明确指示释放 `REQ-025` 的 `LOCK-002`，将 `REQ-025` 标记为暂停；按当前指令 `执行REQ-030` 将需求置为实施中并取得 `LOCK-006`。
- 依据：用户明确要求“解锁LOCK-002”，随后明确发出 `执行REQ-030`；`REQ-025` 未完成工作暂停，避免遗留锁阻塞获准的 `REQ-030` 实施。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-127
- 对象：`REQ-030`、`LOCK-006`、`apps/pi-runtime/src/mcp-tools.ts`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/agent-policy.ts`、`src/LcscSettings.tsx`、`src/App.tsx`、`.project/project-state.md`
- 变化：REQ-030 实施中 -> 已完成；新增独立立创商城 MCP 客户端和 `mcp__lcsc` 单一工具组，设置页保存并校验 API Key；13 个工具按服务端 schema 动态注册；WebView2 检索默认关闭并可在设置中显式启用；释放 LOCK-006。
- 依据：用户当前指令明确执行 `REQ-030`；Pi Runtime 类型检查、20 项测试、前端生产构建和差异检查通过。未配置有效 API Key，真实服务端 tools/list 活体验证待用户配置后执行。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-128
- 对象：`REQ-012`、`REQ-030`、`.project/project-state.md`
- 变化：修正更新 REQ-030 时误改的 REQ-012 状态，恢复为实施中；REQ-030 从已完成更正为实施中，保留 LOCK-006 已释放的记录。
- 依据：REQ-012 依 CHANGE-108 仍在实施中；REQ-030 真实服务端连接、工具及业务调用尚未验证，schema 不匹配状态处理尚需核实。
- 操作者：OpenCode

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

### 2026-12-12 | CHANGE-087
- 对象：工作区记忆迁移；新增 `.opencode/opencode.jsonc`、`.opencode/skills/intent-analysis/SKILL.md`、`.opencode/skills/solution-evaluation/SKILL.md`、`.opencode/skills/requirement-engineering/SKILL.md`、`.opencode/skills/implementation/SKILL.md`；根目录 `AGENTS.md`
- 变化：将 Codex 创建的工作区记忆迁移为 OpenCode V2 原生结构——技能复制到 `.opencode/skills/` 并在 `opencode.jsonc` 显式登记 `AGENTS.md` 指令来源；`AGENTS.md` 技能路由路径由 `.agents/skills/` 改为 `.opencode/skills/`；原 `.agents/skills/` 保留为兼容副本
- 依据：用户于 2026-12-12 选择“迁到 .opencode/ 原生目录”并保留 `.agents/`
- 操作者：OpenCode

### 2026-12-12 | CHANGE-088
- 对象：根目录 `AGENTS.md`
- 变化：新增“网络访问约定”小节，规定对 GitHub 的默认访问使用系统代理
- 依据：用户于 2026-12-12 要求将该记忆写入当前工作区并确认一并写入
- 操作者：OpenCode

### 2026-12-12 | CHANGE-089
- 对象：新增 `REQ-020`（`.project/requirements.md`）；更新 `.project/project-state.md`
- 变化：登记已确认的聊天图片展示需求，状态为“已确认”，等待明确执行命令
- 依据：用户于 2026-12-12 明确要求将传入 AI 的图片展示在聊天框中，并直接要求登记需求
- 操作者：Codex

### 2026-12-12 | CHANGE-090
- 对象：`REQ-020`，`.project/requirements.md` 和 `.project/project-state.md`
- 变化：已确认 -> 实施中
- 依据：用户明确发出 `执行REQ-020`
- 操作者：Codex

### 2026-12-12 | CHANGE-091
- 对象：`REQ-020`，`.project/requirements.md`、`.project/project-state.md`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/chat-images.ts`、`src/App.tsx`、`src/App.css`、`src/project-store.ts`、`src/chat-image-store.ts`
- 变化：实施中 -> 已完成。聊天按模型请求顺序展示图片预览，通过本地存储恢复历史图片，预览不可用时显示占位。
- 依据：按 `执行REQ-020` 实施。前端生产构建、Pi Runtime 类型检查和 3 项既有测试通过。真实 EDA 图页与模拟模型验证概览和热点图的请求内容及纯文本能力提示，生产前端浏览器验证实时顺序、历史恢复、占位及窄窗口布局。
- 操作者：Codex

### 2026-12-12 | CHANGE-092
- 对象：新增 `REQ-021`（`.project/requirements.md`）；更新 `.project/project-state.md`
- 变化：新增正式需求，状态为“已确认”，等待明确的 `执行REQ-021` 命令
- 依据：用户要求先优化现有查询，再增加批量和链式调用，并确认通用查询需求，覆盖用户读图和 AI 画图上下文，明确不使用专用 `TraceKind` 电路枚举
- 操作者：Codex

### 2026-12-12 | CHANGE-093
- 对象：`REQ-021`，`.project/requirements.md` 和 `.project/project-state.md`
- 变化：已确认 -> 实施中
- 依据：用户明确发出 `执行REQ-021`，要求先优化现有单次读取，再实现批量和链式查询。
- 操作者：Codex

### 2026-12-12 | CHANGE-094
- 对象：`REQ-021`、`apps/pi-runtime/src/schematic-query*.ts`、`schematic-netlist.ts`、`easyeda-schematic.ts`、`easyeda-cli.ts`
- 变化：单次连通性接入 Protel2 网络块索引，同名块独立。新增共享快照、字段投影、批量状态、类型化对象与路径引用、跨页遍历、证据回查、局部几何和库引脚。现有 Review 回读复用网络块索引。
- 验证：Universal PSU 300 返回 `C11-1 → VIN`、`C11-2 → GND`，核实 `R29/R54/R71/R72` 四个 2.2 Ω 串阻、`PWM1A/B`、`PWM2A/B`、`RUN` 和 `CLR_N`。C11 局部查询取得引脚 `920,2810`、库符号两脚和候选位置 `988,2810`，候选位置创建现有 Review 预览后拒绝。隔离 Pi Runtime HTTP 路径通过实例 ID 查询、图片来源回查、无效引用及快照过期检查。Runtime 类型检查与 7 项测试通过。
- 度量：十页五步链式请求实测约 31.3 秒，1 次工具调用、2 次 CLI 命令、68 次 EDA API 调用。证据回查命中缓存，0 次 CLI 和 EDA API 调用。同份机器结果紧凑 JSON 5,999 字节、2,269 个 `o200k_base` token，TOON 7,269 字节、2,497 个 token。供对照的原始整页 `get_context.details` 为 98,241 个 token，内容范围不同。C11 旧单次查询和新查询分别使用 3 和 2 次 CLI 命令。引脚状态、正确网名与证据使模型文本从 319 字节、110 个 token 增至 645 字节、206 个 token。
- 待验证：嘉立创 CLI 区域读取实测返回空数组，当前几何查询按目标图页、图元类别采集后过滤。现有 Ngspice 导出仍无有效网表。真实写入和应用后回读待按 `REQ-012` 审批验证。原理图连接证据无法确定 PWM 死区、频率及固件启动时序。
- 操作者：Codex

### 2026-12-12 | CHANGE-095
- 对象：`DREQ-006`（`.project/requirement-drafts.md`）；新增 `REQ-022`（`.project/requirements.md`）；新增 `DEC-017`（`.project/decisions.md`）；更新 `.project/project-state.md`
- 变化：`DREQ-006` 待确认 -> 已转正式并关联 `REQ-022`；登记 Boardx 开发管理 CLI 的 `boardx-dev` 命令、Boardx 开发栈范围、当前用户 PATH、安装时绑定工作区、四项操作、进程归属保护和字符画要求。REQ-022 等待明确执行命令。
- 依据：用户于 2026-12-12 确认 CLI 需求草稿及其中的范围选择，并补充 Boardx 字符画要求；本次仅进行需求和决策登记。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-096
- 对象：`REQ-012`（`.project/requirements.md`），`.project/project-state.md`
- 变化：新增已确认的临时范围调整。隐藏 Review 入口，停用预览、审批和应用，保留原理图只读查询和现有 Review 实现。等待 `执行REQ-012`。
- 依据：用户要求暂时关闭 Review 并留待后续开发，随后明确确认上述范围。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-097
- 对象：`REQ-012`、`.project/requirements.md`、`.project/project-state.md`、`shared/schematic-review.ts`、`src/App.tsx`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/ngspice.ts`、`apps/pi-runtime/src/hardware-design-graph.ts`
- 变化：临时关闭范围从已确认变为已实施。共享开关隐藏 Review 入口，从 Agent 工具中移除 Review 操作，拒绝旧 API 的预览、审批、应用和结果查询请求。保留只读工具和 Review 实现。`REQ-012` 整体仍为实施中。
- 依据：用户发出 `执行REQ-012`。前端生产构建、Pi Runtime 类型检查、14 项既有测试、浏览器入口检查和本地 HTTP 拒绝检查通过。开发版 Pi Runtime 已重新加载。只读工具与 HTTP 入口仍可用，本轮没有活动的嘉立创 EDA CLI 会话可用于实图回归。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-098
- 对象：新增 `REQ-023`（`.project/requirements.md`），更新 `.project/project-state.md`
- 变化：新增已确认需求，限定内置 Agent 本地空间用于当前项目文件、代码与 Boardx 仿真，禁止无关操作、其他 EDA 通道和用自绘图片交付原理图；保留嘉立创 EDA 原图读取与聊天预览，要求指令和工具执行共同约束。等待 `执行REQ-023`，尚未实施。
- 依据：用户要求增加约束，在助手列明范围并请求确认及登记后回复“继续执行”。根据仓库的一般需求启动门槛，该回复支持登记上述需求，但不替代具体的 `执行<REQ-ID>` 命令。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-099
- 对象：`REQ-023`、`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/hardware-design-graph.ts`、`.project/requirements.md`、`.project/project-state.md`
- 变化：REQ-023 已确认 -> 已完成；按用户更正将原工具强制约束改为仅系统提示词约束。增加 Boardx Agent 追加系统提示词，覆盖新会话、恢复会话和设计流程阶段，明确本地项目用途、允许写项目代码、仅使用嘉立创 EDA、不得用图片替代原理图成果，并保留现有文件、命令、MCP 和仿真能力。同步修正原理图及 PCB 阶段中与约束冲突的 MCP 提示。
- 依据：用户发出 `执行REQ-023`，随后明确要求“只对提示词限制，因为有的时候我的 agent 还要写代码什么的”。原工具强制隔离范围由此被本次提示词范围取代，保留 `CHANGE-098` 记录原始范围。
- 验证：Pi Runtime 类型检查及 14 项现有测试通过。通过实际 Pi SDK 创建新会话和带旧消息的恢复会话，确认系统提示词包含项目代码、EDA、图片交付和当前 Review 状态约束，且保留 read/write/edit/exec_command/schematic_operations/ngspice_simulate 工具定义。本轮未调用真实模型验证行为遵循，未进行真实 EDA 或仿真运行；未改动前端和工具实现。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-100
- 对象：`REQ-022`、`scripts/boardx-dev.ps1`、`scripts/boardx-dev-runner.ps1`、`scripts/Install-Boardx-Dev.ps1`、`package.json`、`README.md`、`.project/project-state.md`
- 变化：REQ-022 已确认 -> 实施中。新增 `boardx-dev` PowerShell CLI、运行器和当前用户安装/卸载脚本；配置工作区绑定、PATH 更新、带令牌的进程归属验证及 Boardx 字符画，提供状态、启动、停止和重启。安装入口加入互斥、UTF-8 控制台设置和可逆 PATH 移除。补充 `npm run dev:install-cli` 和 README 使用说明。
- 验证：三个 PowerShell 脚本语法解析、定向 `git diff --check`、隔离 CLI 生命周期及隔离安装/重复安装/卸载用例通过。命令已绑定当前工作区并加入当前用户 PATH；从仓库外目录的已安装 shim 查询状态成功。实机启动后确认 runner、Tauri app.exe 和 Vite 1420 端口；`status` 显示 CLI 管理，`restart` 更换 runner/app PID，`stop` 结束 Tauri/Vite 进程树并移除状态记录。Pi Runtime 的 4180 端口在停止前后保持运行。已有外部 Tauri 窗口时 `start`、`stop`、`restart` 返回退出码 3 且不干预该进程。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-101
- 对象：`REQ-021`、`apps/pi-runtime/src/schematic-query-source.ts`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/easyeda-schematic-image.ts`、`apps/pi-runtime/src/schematic-query.test.ts`、`.project/requirements.md`、`.project/project-state.md`
- 变化：REQ-021 保持实施中；补充实图查询范围、页签恢复和原生/回退 PNG 对比结果，增加非原理图活动文档回退、无效页查询和原生 PNG 超限回退回归测试。原生 PNG 字节数组长度现二次核验，避免文件大小元数据不符时越过 CLI 输出限制。
- 依据：用户于 2026-12-12 发出 `执行REQ-021`。Universal PSU 300 实测覆盖活动页、显式图页和跨页查询，以及上下文、连通性、概览图、热点图和目标页恢复。当前 11 页原理图的活动页查询约 3.4 秒、9 次 EDA API 调用；显式页约 5.4 秒、14 次调用；跨页约 9.4 秒、84 次调用。`功率级` 原生 PNG 6039×6075、2,796,335 字节，旧回退 4096×4120、2,393,664 字节，坐标元数据相同，热点像素映射差异小于 1 像素。Pi Runtime 15 项测试、类型检查、前端生产构建和 `git diff --check` 通过。
- 待处理：嘉立创 EDA 区域 API 对实图已知图元范围返回空数组，局部几何仍需按页采集后过滤；历史单独导出超时后续未复现但诱因未确认。真实写入及应用后回读仍待 `REQ-012` 恢复 Review 后验证，因此不将 REQ-021 标为完成。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-102
- 对象：`REQ-022`、`.project/requirements.md`、`.project/project-state.md`
- 变化：实施中 -> 已完成。记录 PATH 安装、工作区绑定、隔离生命周期和安装器验证，以及实机 Boardx 开发栈启停、重启和外部进程保护结果。
- 依据：REQ-022 全部验收项完成。实测 CLI 管理的 Tauri/Vite 启动、状态、重启和停止；Pi Runtime 端口保持在线，外部实例保护通过。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-103
- 对象：`REQ-012`、`DEC-018`、`shared/schematic-review.ts`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/hardware-design-graph.ts`、`apps/pi-runtime/src/ngspice.ts`、`src/SchematicReview.tsx`、`.project` 项目记录
- 变化：恢复原理图 Review；注册独立 `schematic_write`，批准后应用、核验并保存目标图页；工程和库对象管理继续暂停。
- 依据：用户选择“执行REQ-012，新增写入工具”。
- 验证：前端构建、Runtime 类型检查、15 项现有测试通过。Pi SDK 新会话和续聊工具检查通过，运行中服务已重载。真实图页网络符号预览后拒绝；模拟通过器件放置、引脚连线、网表核验、保存成功/失败、拒绝、过期及切页保护场景。真实写入与保存待用户批准具体改动后验证。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-104
- 对象：新增 `REQ-024`（`.project/requirements.md`）、`DEC-019`（`.project/decisions.md`），更新 `.project/project-state.md`
- 变化：新增已确认需求和已决定方案。设置与 AI 模型服务合并为同一入口并提供分类导航；Tavily 支持密钥配置、实际检索测试、保存、移除和即时生效；停止读取 Tavily API Key 环境配置，不迁移或删除既有 `.env` 值。保留未配置时的公开搜索回退。实施状态为等待 `执行REQ-024`。
- 依据：用户于 2026-12-12 明确选择“需要测试、需要导航、不保留 env”，并对助手列明的完整范围回复“同意”。本阶段仅登记需求和方案决策。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-105
- 对象：BUG-003、apps/pi-runtime/src/easyeda-schematic.ts、apps/pi-runtime/src/schematic-query.test.ts、.project/bugs.md、.project/project-state.md
- 变化：新增 BUG-003 并标记已修复；只读工具将全空或全空白 target 按未指定处理，不完整或类型错误目标返回参数提示；补充最小调用示例和无关字段说明，增加回归测试。
- 依据：用户报告正确连接仍报工程不一致，诊断确认会话传入空目标后明确要求“修改”。
- 验证：Runtime 类型检查及 16 项测试通过；当前 Runtime 的真实 HTTP 工具入口对 111 / P1 验证省略、全空、空白和有效目标成功，部分目标提示参数不完整，错误工程仍拒绝。未修改 EDA 设计；占位字段生成来源未确定。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-106
- 对象：REQ-024、.project/requirements.md、.project/project-state.md、src/App.tsx、src/App.css、src/ResearchSettings.tsx、src/ResearchView.tsx、apps/pi-runtime/src/research-settings.ts、apps/pi-runtime/src/server.ts、README.md
- 变化：REQ-024 从等待执行变为代码实施完成、部分实测待验。合并设置入口与内部导航，接入 Tavily 本机凭据保存/移除/真实搜索测试接口，按请求获取即时配置，不读取 Tavily API Key 环境变量。保留既有模型与应用设置。后续新增工具、网络与 Jina 范围仅讨论，未实施。
- 依据：用户明确指令“执行REQ-024”。
- 验证：前端构建、Runtime 类型检查及既有测试通过；隔离验证覆盖环境变量不启用、重建实例恢复、移除恢复、并发写入、状态脱敏、测试错误脱敏和真实 HTTP 设置接口。浏览器确认模型与 Tavily 设置显示。Lint 通过并报告既有警告。未使用用户密钥发起有效密钥联网测试；桌面窄窗口待实测。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-107
- 对象：新增 REQ-025、DEC-020，更新 .project/requirements.md、.project/decisions.md、.project/project-state.md
- 变化：从新增范围讨论转为独立已确认需求，登记 Agent 联网检索工具、Tavily/Jina 配置与来源选择、系统代理 WebView2 DuckDuckGo 和百度/必应中国回退、连通性缓存与网络代理设置。等待执行命令，未实施新增业务代码。
- 依据：用户先后提出检索与网络能力，在助手列明完整范围并请求确认新增后回复“新增”。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-109
- 对象：新增 `REQ-026`（`.project/requirements.md`），更新 `.project/project-state.md`
- 变化：新增已确认需求，定义 Agent 询问用户工具、自由填写/单选/多选、输入框上方问题卡片、逐题修改、最终补充说明和确认后继续当前任务；实施状态为等待 `执行REQ-026`。
- 依据：用户提出增加类似 Codex 的询问工具并列明交互范围，随后回复“可”确认需求整理结果。本阶段仅登记需求，未实施业务代码。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-108
- 对象：`REQ-012`、`DEC-018`、新增 `DEC-021`、`.project/requirements.md`、`.project/decisions.md`、`.project/project-state.md`、`shared/schematic-review.ts`、Pi Runtime 的原理图工具、服务注册与 Agent 提示词。
- 变化：由用户批准后应用改为 `schematic_write` 直接写入、回读核验和保存。关闭 Review 界面、预览及审批入口，保留写入结果回查。工程和库对象管理继续暂停。`DEC-018` 由 `DEC-021` 取代，`REQ-012` 保持实施中。
- 依据：用户确认取消审批并明确指示“确认并执行REQ-012”。
- 验证：Runtime 类型检查、16 项既有测试、前端构建和目标文件差异检查通过。运行中的 Runtime 已注册 `schematic_write`，旧审批接口返回 HTTP 409。模拟验证覆盖直接写入、图元核验、保存、结果回查、部分写入、核验失败、保存失败和预检过期。真实 EDA 图页的直接写入及保存仍待验证。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-110
- 对象：`REQ-026`、`.project/requirements.md`、`.project/project-state.md`
- 变化：`REQ-026` 保持已确认、等待执行。补充关键规格缺失或冲突时必须先核对资料、询问并等待答复的约束，以及空白 DC/DC 图页不得按猜测规格检索、选型或改图的验收场景。
- 依据：用户指出 P1 空白不应成为自定降压规格的依据，随后对将该约束加入 `REQ-026` 的建议回复“加”。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-111
- 对象：新增 `.project/locks.md`、`DEC-022`（`.project/decisions.md`）；根目录 `AGENTS.md`；`.project/README.md`；`.project/project-state.md`
- 变化：新增 REQ 实施状态锁——实施中 REQ 须在 `locks.md` 登记持有者，锁存续期间其他 agent 不得修改该 REQ 范围内的代码与记录；新增锁记录文件、决策记录、工作流规则、文件用途说明和项目摘要更新
- 依据：用户于 2026-12-12 要求“增加状态锁，在一个 agent 在开发一个 REQ 功能时不允许其他 agent 操作，写入 md”
- 操作者：OpenCode

### 2026-12-12 | CHANGE-112
- 对象：REQ-026、LOCK-001、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-026 从已确认转为实施中；当前 OpenCode 会话取得独占实施锁 LOCK-001。
- 依据：用户当前指令明确为“执行REQ-026”；目标需求状态为已确认且无其他活动锁。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-113
- 对象：REQ-025、LOCK-002、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-025 由已确认转为实施中并取得 LOCK-002。验收范围新增 WebView2 验证提示、显示窗口、等待用户完成且最长 60 秒、超时后继续回退。
- 依据：用户执行 `REQ-025` 并补充“所有显示验证的都可以提示用户通过验证并设置超时，如 60s 超时”，确认等待上限为 60 秒。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-114
- 对象：新增 `REQ-027`（`.project/requirements.md`）；更新 `.project/project-state.md`
- 变化：新增已确认的独立需求，范围为 Agent 创建/编辑 Footprint 和绘制 Symbol；等待明确执行命令。
- 依据：用户要求作为新的 REQ 登记，并明确确认创建/编辑封装（Footprint）和绘制器件符号（Symbol）均需支持。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-117
- 对象：`REQ-026`、`LOCK-001`、`apps/pi-runtime/src/ask-user.ts`、`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/ask-user.test.ts`、`apps/pi-runtime/src/agent-policy.test.ts`、`src/App.tsx`、`src/ChatQuestion.tsx`、`apps/pi-runtime/package.json`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-026 从实施中更新为代码实施完成、桌面窄窗口实测待完成；释放 LOCK-001。增加 ask_user 挂起/校验/续跑、取消与断连处理、聊天问题卡片及答案历史记录；Agent 策略要求先澄清缺失规格，不得按空白 EDA 页猜测参数开展依赖工作。
- 依据：用户当前指令 `执行REQ-026`；实施符合已确认需求范围。
- 验证：前端生产构建和 Pi Runtime 类型检查通过；Agent 策略及询问工具专项测试 3 项通过，改动文件 Oxlint 无新增诊断，`git diff --check` 通过。全量 Runtime 测试 20 项中 19 项通过，`research.test.ts` 一项国内来源回退断言未通过，报告没有预期验证码原因并超时；与本次询问功能无关。窄窗口真实桌面交互未测。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-115
- 对象：新增 `REQ-028`（`.project/requirements.md`）；更新 `.project/project-state.md`
- 变化：新增已确认需求，移除独立资料检索页和工作台导航入口；保留 WebView2 只读诊断能力及聊天中的器件资料查找；说明实施后由 `REQ-028` 取代 `REQ-003` 中保留独立资料检索入口的验收条件。等待 `执行REQ-028`。
- 依据：用户提出删除独立资料检索页，确认移除页面入口并保留诊断能力，随后回复“好的”确认整理后的范围。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-116
- 对象：`REQ-028`、`LOCK-003`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-028 由已确认转为实施中；当前 OpenCode 会话取得独占实施锁 LOCK-003。
- 依据：用户当前指令明确为 `执行REQ-028`；需求已确认且无该需求的活动锁。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-117
- 对象：`REQ-028`、`LOCK-003`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-028 由实施中恢复为已确认；LOCK-003 实施锁已释放。由于 `REQ-025` 的活动锁覆盖联网检索与网络设置共享代码，本次未修改业务代码，实施受阻并等待冲突解除。
- 依据：实施范围涉及 `src/App.tsx` 与网络设置代码，当前 `LOCK-002` 仍为 `REQ-025` 活动锁；按状态锁规则停止重叠范围写操作。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-118
- 对象：`REQ-028`、`LOCK-004`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-028 由已确认转为实施中并取得 LOCK-004；此前阻塞解除。LOCK-002 保持有效且未覆盖。
- 依据：用户在当前指令中明确裁定“允许你跳过阻塞”，授权本会话在共享代码锁冲突下继续执行 REQ-028。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-119
- 对象：`REQ-028`、`LOCK-004`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`、`src/App.tsx`、`src/NetworkSettings.tsx`、删除 `src/ResearchView.tsx`
- 变化：REQ-028 实施中 -> 已完成；释放 LOCK-004。移除工作台独立资料检索导航和页面路由，删除页面组件；将原页面中的立创商城 WebView2 只读诊断按钮和状态移入“设置 > 网络与代理”。聊天器件资料查找保持原状；更新 REQ-003 验收条件以引用 REQ-028 的取代范围。
- 依据：用户明确执行 `REQ-028`，并裁定本次可越过与 `REQ-025` 共享代码的阻塞；按用户指令保留 `LOCK-002`，未覆盖或释放该锁。
- 验证：前端 `npm run build` 通过；Pi Runtime `npm run typecheck` 通过；源码导航与路由搜索未发现独立资料检索页引用；定向 `git diff --check` 通过。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-120
- 对象：新增 `REQ-029`（`.project/requirements.md`）、新增 `DEC-023`（`.project/decisions.md`）；更新 `.project/project-state.md`
- 变化：新增已确认的 Agent PCB 接口需求，支持 PCB 查询与对象管理、器件放置/移动及走线；确定写入无需 Review 或逐批批准，并须在每次写入后醒目报告目标、实际内容、核验和保存状态。等待明确的 `执行REQ-029` 命令。
- 依据：用户确认“都先支持”，接受 PCB 写入直接执行，并补充要求“写入了什么需要强提示”。本阶段仅登记需求和决策，未实施业务代码。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-121
- 对象：`REQ-029`、`LOCK-005`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-029 由已确认转为实施中；当前 OpenCode 会话取得独占实施锁 LOCK-005。
- 依据：用户当前指令明确发出 `执行REQ-029`；需求已确认且无其他针对 REQ-029 的活动锁。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-122
- 对象：`REQ-029`、`LOCK-005`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`、`apps/pi-runtime/src/easyeda-pcb.ts`、`apps/pi-runtime/src/easyeda-cli.ts`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/hardware-design-graph.ts`
- 变化：新增 pcb_operations 官方 CLI 工具及 Agent 注册和行为约束；完成本阶段部分实现并释放 LOCK-005。支持 PCB 上下文/目录及基础对象读取、PCB 对象管理、器件放置/移动、走线，写入回读和保存状态回报。关联 PCB 删除因官方 SDK 可能连带删除原理图或复用模块而停止执行，故 REQ-029 保持实施中；无活体 EDA 会话测试。
- 依据：用户明确执行 `REQ-029`；按官方 SDK 定义限定删除行为，避免超范围数据删除。
- 验证：Pi Runtime 20 项测试通过、Pi Runtime 类型检查通过、根目录生产构建通过、定向 `git diff --check` 通过。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-123
- 对象：BUG-004、`src-tauri/src/research_search.rs`、`.project/bugs.md`、`.project/project-state.md`
- 变化：新增 BUG-004 并标记已修复；将搜索互斥锁 guard 的生命周期限制在不跨越 await 的同步词法作用域，并移除未使用的窗口计数递增。
- 依据：用户报告 boardx-dev 启动器故障，诊断发现 Tauri 开发构建因 `MutexGuard` 跨 await 而无法满足 `Send`；用户随后明确要求“fix it”。
- 验证：`cargo check --manifest-path src-tauri/Cargo.toml`、`cargo build --manifest-path src-tauri/Cargo.toml` 和定向 `rustfmt --check` 通过。用户提供的 `boardx-dev restart` 结果为退出码 0；随后检查确认记录中的 runner 存活、Vite 已就绪，stderr 无编译错误。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-129
- 对象：REQ-031、requirements.md、project-state.md
- 变化：新增 -> 已确认，项目级设计记忆、Agent 和前端、EDA 联动与验证。
- 依据：用户明确确认上一轮完整范围并指定执行REQ-031。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-130
- 对象：REQ-031、LOCK-007、requirements.md、locks.md、project-state.md
- 变化：已确认 -> 实施中，取得独占锁 LOCK-007。
- 依据：当前用户命令“执行REQ-031”，无冲突锁。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-131
- 对象：`BUG-006`、`src/LcscSettings.tsx`、`.project/bugs.md`、`.project/project-state.md`
- 变化：新增并修复商城设置 HTML 响应解析异常；重启旧 Pi Runtime 后，4180 商城设置接口从 HTML 404 恢复为 JSON 200。
- 依据：用户明确同意修复并重启验证；异常响应及实际设置读取验证通过，组件 Oxlint 与前端构建通过。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-132
- 对象：`PROP-007`、`.project/proposals.md`、`.project/project-state.md`
- 变化：新增待确认方案，记录原理图先写后看、普通/YOLO/Sleep 模式、快照恢复及彩框分类。
- 依据：用户要求登记方案，明确黄色仅用于器件或值的改动，同一对象先删后加须分两次显示。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-133
- 对象：`BUG-007`、`REQ-029`、`.project/bugs.md`、`.project/requirements.md`、`.project/project-state.md`
- 变化：登记并修复 PCB 目录、属性回读、复用模块保护及聊天回执故障；`REQ-029` 保持实施中，更新真实 CLI 验证及桌面验收待办。
- 依据：用户明确要求修复检查中复现的问题并授权真实 EDA 操作；29 项 Pi Runtime 测试、前端生产构建及真实临时 PCB 验证通过。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-134
- 对象：`PROP-007`、`DEC-025`、`.project/proposals.md`、`.project/decisions.md`、`.project/project-state.md`
- 变化：`PROP-007` 待确认 -> 已接受；新增 `DEC-025`，记录已选方案。待整理并确认正式需求及验收条件。
- 依据：用户明确回复“确认方案”。
- 操作者：OpenCode

### 2026-12-12 | CHANGE-135
- 对象：`REQ-032`、`PROP-007`、`DEC-025`、`.project/requirements.md`、`.project/proposals.md`、`.project/decisions.md`、`.project/project-state.md`
- 变化：新增已确认的 `REQ-032`，记录写后彩框、三种模式、快照恢复及验收条件；同步方案、决策关联和项目摘要，等待执行命令。
- 依据：用户回复“确认需求”，确认上一轮完整验收条件及普通模式核验通过即保存、可保留或撤回的规则。
- 操作者：OpenCode

### 2026-12-12 23:09 +08:00 | CHANGE-136
- 对象：REQ-031、LOCK-007、requirements.md、locks.md、project-state.md
- 变化：REQ-031 保持实施中。写入项目 `.boardx` 版本快照、并发校验、统一工具及界面、资料缓存、EDA 只读导入与绑定查询、PCB 约束检查。结束本轮实施并释放 LOCK-007。
- 依据：承接 CHANGE-130 的实施授权。35 项 Pi Runtime 测试、类型检查、前端构建及差异检查通过。真实模型新会话返回存储的布局约束，520 px 界面完成批量确认，立创商城资料查找及 8 页 PDF 后台缓存、文字读取通过。真实 CLI 验证空白原理图及 PCB 读取，带器件工程的绑定、焊盘量测和写后核验仍待验收。
- 操作者：OpenCode Design Memory 当前会话

### 2026-12-12 23:12 +08:00 | CHANGE-137
- 对象：`REQ-032`、`LOCK-008`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：已确认 -> 实施中，取得独占锁 `LOCK-008`。
- 依据：用户明确发送 `执行REQ-032`。
- 操作者：OpenCode REQ-032 当前会话

### 2026-12-12 | CHANGE-138
- 对象：`REQ-033`、`DEC-026`、`.project/requirements.md`、`.project/decisions.md`、`.project/project-state.md`
- 变化：新增已确认的 `REQ-033` 和已决定的 `DEC-026`，登记资料查证触发条件、项目资料与原厂资料查找顺序、PDF 本地索引和图文证据传输，以及带出处和适用条件的设计记忆。等待 `执行REQ-033`。
- 依据：用户批准方案并明确要求记录完整查找和 PDF 使用流程。去耦示例按用户更正记录为 LLM 根据器件用途提出的建议。
- 操作者：OpenCode

### 2026-12-12 23:14 +08:00 | CHANGE-139
- 对象：`REQ-033`、`LOCK-009`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：已确认 → 实施中，取得独占锁 `LOCK-009`。
- 依据：用户明确指令“执行 REQ-033”。
- 操作者：OpenCode REQ-033 当前会话

### 2026-12-12 23:43 +08:00 | CHANGE-140
- 对象：`REQ-033`、`LOCK-009`、`.project/requirements.md`、`.project/project-state.md`、`.project/locks.md`
- 变化：实施中 → 已完成，释放 `LOCK-009`。交付按需查证提示、项目 PDF 本地索引、原文及局部截图工具、带文档版本和工况的结论记录与复核提示。
- 依据：35 项 Runtime 测试、Runtime 类型检查、前端构建、目标文件 lint 和差异检查通过。隔离工程实测真实模型只改位号时不查料、先查项目缓存、无资料时查商城；真实商城手册的局部截图已在模型请求中确认。自动化覆盖表头和目标行、无文字页面、跨会话复用、工况不匹配及封装变更复核。
- 操作者：OpenCode REQ-033 当前会话

### 2026-12-13 | CHANGE-143
- 对象：`REQ-013`、`.project/requirements.md`、`.project/project-state.md`
- 变化：扩展实施中需求范围，加入用户单独指定仿真内容与目标、Agent 查找并评估器件 SPICE 模型、隔离候选迭代与结果比较；候选写回原理图前须由用户选择并确认。将过时的 Review 引用更新为按当时适用的 `REQ-012` 写入、回读核验和保存流程。扩展范围等待 `执行REQ-013`，未实施代码。
- 依据：用户于 2026-12-13 确认上述整理范围并要求“登记”。
- 操作者：OpenCode

### 2026-12-13 01:35 +08:00 | CHANGE-144
- 对象：`REQ-013`、`LOCK-011`、`.project/locks.md`、`.project/project-state.md`
- 变化：取得仿真扩展实施锁，需求保持实施中。
- 依据：用户发出 `执行REQ-013`。现有原理图写入与库编辑实现由其他需求维护，仿真通过现有接口接入。
- 操作者：OpenCode REQ-013 当前会话

### 2026-12-13 01:53 +08:00 | CHANGE-145
- 对象：`REQ-013`、`LOCK-011`、`.project/requirements.md`、`.project/project-state.md`、`.project/locks.md`、`README.md`、`apps/pi-runtime/package.json` 和 Runtime 的 ngspice、spice-circuit、spice-models、design-store、design-resources、server、agent-policy、hardware-design-graph 与测试。
- 变化：仿真扩展已接入，需求保持实施中，释放 `LOCK-011`。增加 Protel2 测试电路、项目和原厂直链模型读取、映射检查、实测指标与隔离候选历史。用户选择并确认后可通过现有写图接口应用 R/C/L 改值。替代型号和完整网表不自动转换为写图操作。
- 依据：按 `执行REQ-013` 实施。真实图页 Beta 导出为空；通过官方 CLI 只读获取连接和引脚，临时施加 5 V，内置 ngspice 的 OUT 从原图参数 3.401361 V 变为隔离候选 2.5 V，仿真输入哈希前后一致。Runtime 类型检查、41 项测试及差异检查通过。真实原厂联网查模、Beta 成功导出和用户确认后真实写回待验收，未修改用户图页。
- 操作者：OpenCode REQ-013 当前会话

### 2026-12-13 02:09 +08:00 | CHANGE-146
- 对象：`REQ-032`、`LOCK-008`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`、`apps/pi-runtime/src/schematic-history.ts`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/agent-policy.test.ts` 和相关桌面聊天历史界面。
- 变化：REQ-032 实施中 → 已完成，释放 `LOCK-008`。对 EDA 异步重排的导线 NET/Relevance zIndex 增加有限规范化，保留其余原生正文冲突检测；原理图快照增加完整行校验。Sleep 提示在规格缺失时停止，不要求交互询问。完成真实 P1 混合写入、网络变更、端点冲突、YOLO、Sleep 成功与失败回滚、普通桌面队列模式传播、预览、标记定位、保留/撤回、项目切换隔离、手工改动保护、历史撤回和指定快照恢复。最后删除测试器件与导线并保存，P1 仅剩原始 drawing frame，零导线和临时标记；正文 SHA-256 与原始备份均为 `545458986bd836b48e12a3c87af701d85dd730f2aed65d2e39fa0f98633ce26b`。
- 依据：用户当前会话明确发送 `执行REQ-032`。Pi Runtime 类型检查、全量测试及应用构建通过；真实 EDA 原语、Protel2 网表、历史回执及恢复后摘要逐项回读验证。
- 操作者：OpenCode REQ-032 当前会话

### 2026-12-13 | CHANGE-147
- 对象：`BUG-008`、`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/ask-user.ts`、`.project/bugs.md`、`.project/project-state.md`
- 变化：新增并修复。仅对关键缺项或冲突追问，续聊沿用简化交付范围，复用必要依据并合并记忆写入。
- 依据：用户明确要求先修复 DC/DC 会话的过度询问和过度设计。类型检查、42 项 Runtime 测试及 6 种提示加载组合通过，真实模型待复测。
- 操作者：OpenCode 当前会话

### 2026-12-13 | CHANGE-148
- 对象：`REQ-034`、`.project/requirements.md`、`.project/project-state.md`
- 变化：新增 `REQ-034`，状态为已确认。登记工具原始返回与模型侧 TOON 表示的范围、回退规则和续聊验收条件，同步更新项目摘要。
- 依据：用户要求保留工具原始返回，并转换为 TOON 后传给 LLM，在需求说明后明确回复“确认”。
- 操作者：Codex

### 2026-12-13 02:32:28 +08:00 | CHANGE-149
- 对象：`REQ-034`、`LOCK-012`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-034 已确认 → 实施中，取得 LOCK-012。
- 依据：用户明确发出 `执行REQ-034`。
- 操作者：Codex `ses_d947ce0e8ffeQFrCYXSvuAbUCv`

### 2026-12-13 02:46 +08:00 | CHANGE-152
- 对象：`BUG-009`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/schematic-history.ts`、`apps/pi-runtime/src/schematic-query.test.ts`、`.project/bugs.md`、`.project/project-state.md`
- 变化：新增并修复。放置后在单次 EDA 脚本中有界轮询，等待位号和唯一 ID 分配及稳定；继续拒绝无关图纸修改、已分配 ID/位号变化以及超时。
- 依据：用户明确要求修复。检测到 P1 自动写入 C3/gge7 延迟数秒；类型检查、50 项测试、真实 P1 只读脚本执行和源码前后相同性验证通过。当前 EDA 图纸未由验证改动。
- 操作者：Codex 当前会话

### 2026-12-13 02:47 +08:00 | CHANGE-153
- 对象：`BUG-009`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/schematic-history.ts`、`apps/pi-runtime/src/schematic-query.test.ts`、`.project/bugs.md`、`.project/project-state.md`
- 变化：新增并修复。放置后在单次 EDA 脚本中有界轮询，等待位号和唯一 ID 分配及稳定；继续拒绝无关图纸修改、已分配 ID/位号变化以及超时。
- 依据：用户明确要求修复。检测到 P1 自动写入 C3/gge7 延迟数秒；类型检查、50 项测试、真实 P1 只读脚本执行和源码前后相同性验证通过。当前 EDA 图纸未由验证改动。
- 操作者：Codex 当前会话

### 2026-12-13 02:39 +08:00 | CHANGE-150
- 对象：`REQ-034`、`LOCK-012`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/toon-tool-results.ts`、`apps/pi-runtime/src/toon-tool-results.test.ts`、`apps/pi-runtime/package.json`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-034 实施中 → 已完成，释放 LOCK-012。Pi Runtime 会话的 `convertToLlm` 对工具结果创建 TOON 模型视图，保留会话原始消息和原始文本结果。仅转换可解析的 JSON 对象/数组；图片和普通文本原样保留，重复处理稳定，编解码不等价时回退原文。
- 依据：用户明确发出 `执行REQ-034`。专项 4 项测试、Runtime 全量 46 项测试、TypeScript 类型检查通过；`git diff --check` 通过。
- 操作者：Codex `ses_d947ce0e8ffeQFrCYXSvuAbUCv`

### 2026-12-13 02:39:14 +08:00 | CHANGE-151
- 对象：`REQ-034`、`LOCK-013`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：更正 CHANGE-150 的完成判断，REQ-034 已完成 → 实施中，取得 LOCK-013。
- 依据：本次 `执行REQ-034` 的验收发现空对象会被模型适配器替换成无输出，JSON 解析可能先丢失数字精度。继续处理原需求的无损回退及续聊验证。
- 操作者：Codex `ses_d947ce0e8ffeQFrCYXSvuAbUCv`

### 2026-12-13 02:43:52 +08:00 | CHANGE-152
- 对象：`REQ-034`、`LOCK-013`、`apps/pi-runtime/src/` 下的 `agent-policy.ts`、`server.ts`、`toon-tool-results.ts`、`toon-tool-results.test.ts`，以及 `.project/requirements.md`、`.project/project-state.md`、`.project/locks.md`
- 变化：REQ-034 实施中 → 已完成，释放 LOCK-013。用 Pi 上下文及压缩前扩展替换首版 `convertToLlm` 包装。空对象及精度损失按块保留原文，内部详情仅保留在原始层。
- 依据：按 `执行REQ-034` 完成验收。本地拦截 OpenAI 兼容适配器生成的请求并模拟响应，验证工具结果、调用参数、磁盘续聊、压缩和原始回执。Runtime 49 项测试（含 5 项专项测试）及类型检查通过。
- 操作者：Codex `ses_d947ce0e8ffeQFrCYXSvuAbUCv`

### 2026-12-13 10:16 +08:00 | CHANGE-154
- 对象：`REQ-035`、`DEC-028`、`LOCK-014`、`.project/requirements.md`、`.project/decisions.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：新增需求并确认 → 实施中，记录更新方案并取得 `LOCK-014`。范围为 `boardx-dev update`、安装提示、说明及相关记录。
- 依据：用户提出编译更新命令，对“是否按这个方案实施”回复“是”。本次按对该具体任务的直接答复实施，未授予会话总括写入权限。
- 操作者：Codex `ses_d92d3b583ffebOsouH1VjjRwDr`

### 2026-12-13 10:23 +08:00 | CHANGE-155
- 对象：`REQ-035`、`LOCK-014`、`scripts/boardx-dev.ps1`、`scripts/Install-Boardx-Dev.ps1`、`README.md`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-035 实施中 → 已完成，释放 LOCK-014。安装 `boardx-dev update`，新增前端和 Rust 编译日志，检查新窗口及 Vite 进程归属和 HTTP 响应。
- 依据：用户确认的本地编译更新方案，见 CHANGE-154。实机从工作区外两次更新成功，验证旧进程替换、独立 Runtime 保持运行、前端失败保留旧实例及外部实例保护。帮助输出和定向差异检查通过。
- 操作者：Codex `ses_d92d3b583ffebOsouH1VjjRwDr`

### 2026-12-13 10:41 +08:00 | CHANGE-156
- 对象：`BUG-010`、`.project/bugs.md`、`.project/project-state.md`、`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/schematic-query.test.ts`
- 变化：新增 → 代码已修复，待用户重启 Runtime。Responses 显式保留原理图读取工具的可选参数，get_context 过滤无关分支并识别双 unused，单侧占位拒绝。
- 依据：用户明确要求修复反复误报工程不一致。旧服务复现 400；模拟 Responses 与真实 P1 只读验证通过，错误工程仍拦截。类型检查通过，提供测试代理后 51 项通过。用户选择稍后自行重启。
- 操作者：OpenCode 主会话

### 2026-12-13 12:22 +08:00 | CHANGE-157
- 对象：`BUG-010`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/schematic-query.test.ts`、`.project/bugs.md`、`.project/project-state.md`
- 变化：补充修复双 x 和跨字段重复占位，仍待用户重启独立 Pi Runtime。
- 依据：用户反馈原故障持续并提供新参数。完整请求在独立进程直调、预处理后均成功读取真实 P1，错误工程仍拒绝。类型检查与 18 项原理图测试通过。核实更新桌面后仍复用旧服务。
- 操作者：OpenCode 主会话

### 2026-12-13 12:28 +08:00 | CHANGE-158
- 对象：`REQ-035` 后续调整、`BUG-010`、`scripts/boardx-dev.ps1`、`README.md`、本机 `boardx-dev-cli.ps1`、`.project/project-state.md`
- 变化：`update` 从复用独立 Pi 改为同步重启绑定工作区的 Pi。核对 4180 监听进程、工作区 tsx 路径、启动参数、进程创建时间与健康状态，等待本次开发栈的新 Pi 就绪。已备份和替换本机 CLI 脚本。原安装的运行记录及用户的当前进程保留。
- 依据：用户发现桌面更新后仍运行旧 Pi，明确要求“增加同步重启pi”。隔离端口实测进程替换、就绪检查、其他工作区及外部进程保护，模拟验证更新顺序和健康检查失败保留旧栈。本机脚本哈希、帮助、状态和现有服务识别通过。按用户选择未对当前桌面执行完整更新。
- 操作者：Codex 主会话

### 2026-12-13 | CHANGE-159
- 对象：`REQ-036`、`.project/requirements.md`、`.project/project-state.md`
- 变化：新增 `REQ-036`，状态为已确认。登记工具卡片默认显示模型实际收到的 TOON 内容、可切换原始工具输出，以及旧记录不迁移的范围。
- 依据：用户确认卡片预览与原始输出的区分，并明确旧记录暂不处理。
- 操作者：Codex

### 2026-12-13 13:02:46 +08:00 | CHANGE-160
- 对象：`REQ-036`、`LOCK-015`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：已确认 → 实施中，获取 `LOCK-015`。
- 依据：用户明确发出 `执行REQ-036`。
- 操作者：Codex `ses_d947ce0e8ffeQFrCYXSvuAbUCv`

### 2026-12-13 13:10:26 +08:00 | CHANGE-161
- 对象：`REQ-036`、`LOCK-015`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/toon-tool-results.ts`、`src/project-store.ts`、`src/App.tsx`、`src/App.css`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-036 实施中 → 已完成，释放 `LOCK-015`。工具事件增加模型可见结果，卡片默认展示模型输入并支持切换原始输出；没有模型字段的历史记录继续走旧展示。
- 依据：复用 REQ-034 的 TOON 投影并移除模型不可见的 `details`；覆盖工具流式更新、结束事件和恢复轮询。Pi Runtime 类型检查、前端生产构建和 `git diff --check` 通过。
- 操作者：Codex `ses_d947ce0e8ffeQFrCYXSvuAbUCv`

### 2026-12-14 | CHANGE-162
- 对象：新增 `REQ-037`（`.project/requirements.md`）；更新 `.project/project-state.md`
- 变化：新增已确认需求，登记愿望式硬件设计的长程模型编排、快速模型池工具执行、质量模型阶段把关、EDA 写入串行与回读、检查点恢复和工具效率观测；无需先建立性能基线，本期不含外壳。等待 `执行REQ-037`。
- 依据：用户于 2026-12-14 明确回复“确认需求”，并说明无需性能基线；需求范围按本轮已确认文本记录。
- 操作者：OpenCode

### 2026-12-14 | CHANGE-163
- 对象：新增 `REQ-038`（`.project/requirements.md`）；更新 `.project/project-state.md`
- 变化：新增已确认需求，登记原理图器件组整体平移、内部导线跟随、边界连接安全断开、断开结果反馈及写入后回读核验范围；等待 `执行REQ-038`。
- 依据：用户在当前对话对拟登记的需求内容回复“确认”。本次仅登记需求，不启动实施。
- 操作者：OpenCode 当前会话

### 2026-12-14 | CHANGE-164
- 对象：`REQ-037`、`LOCK-016`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-037 已确认 → 实施中，取得 `LOCK-016`；开始实现长程模型编排与工具执行范围。启动记录修正 `REQ-024` 状态为已完成。
- 依据：用户当前指令明确写出 `执行REQ-037`。`REQ-027` 的 `LOCK-010` 仍有效，实施时避开其器件库绘制工作范围。
- 操作者：OpenCode 当前会话

### 2026-12-14 | CHANGE-165
- 对象：`REQ-038`、`LOCK-017`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-038 已确认 → 实施中，取得 `LOCK-017`；开始实现原理图器件组整体平移、内部导线跟随、边界连接安全处理和结果回执。
- 依据：用户当前指令明确写出 `执行REQ-038`。实施范围限定在 `REQ-038`，与现有其他需求锁定范围分离。
- 操作者：OpenCode 当前会话

### 2026-12-14 | CHANGE-166
- 对象：`REQ-037`、`LOCK-016`、`.project/locks.md`、`.project/project-state.md`
- 变化：`REQ-037` 保持实施中；按用户明确指示由本会话接管 `LOCK-016`，继续推进长程模型编排实现。
- 依据：用户当前指令为 `执行REQ-037 接管锁`。保留工作区现有未提交改动，实施范围限于 `REQ-037`。
- 操作者：OpenCode 本会话

### 2026-12-15 | CHANGE-167
- 对象：新增 `REQ-039`（`.project/requirements.md`）；更新 `.project/project-state.md`
- 变化：新增已确认需求，登记上下文压缩后同一会话恢复已启动实施、核验会话/锁/范围并禁止跨会话凭旧状态续接；等待 `执行REQ-039`，本次不启动实施。
- 依据：用户确认将“同一会话实施授权在上下文压缩后可续接”的范围登记为正式需求。
- 操作者：OpenCode

### 2026-12-15 | CHANGE-168
- 对象：`REQ-039`、`LOCK-018`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-039 已确认 → 实施中，取得 `LOCK-018`；锁记录启动命令、稳定会话 ID 和授权范围。
- 依据：用户当前指令明确写出 `执行REQ-039`；目标需求已登记为已确认，且无其他 REQ-039 活动锁。
- 操作者：OpenCode `ses_d8ab90a20ffeWvb9KuqBgCEvn7`


### 2026-12-15 | CHANGE-169
- 对象：`REQ-038`、`LOCK-017`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/schematic-query.test.ts`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：完成 `moveComponentGroup` 组移动写入计划、内部导线同步平移、简单边界导线删除、网表/对象回读核验和组级结构化结果回执；共享、相交及分叉连接在预检阶段拒绝；Pi Runtime 类型检查和 56 项全量测试通过。释放 `LOCK-017`，REQ-038 保持实施中，等待真实 EDA 验证。
- 依据：此前有效启动命令 `执行REQ-038`；本次为同一 OpenCode 会话继续实施。真实嘉立创 EDA 写入与保存未执行，未将需求标记为完成。
- 操作者：OpenCode `ses_d8af70aedffeFVaYaHNrqazV4B`

### 2026-12-15 | CHANGE-170
- 对象：`REQ-037`、`LOCK-016`、`.project/locks.md`、`.project/project-state.md`
- 变化：`LOCK-016` 从先前会话转交至当前 OpenCode 会话；补全稳定会话 ID、启动命令和授权范围，REQ-037 继续实施中。
- 依据：用户当前明确要求接管 `LOCK-016`；本会话此前已用 `执行REQ-037` 启动该需求，实施继续限定于 REQ-037 的已确认范围。
- 操作者：OpenCode `ses_d8b0f5cd6ffeFvAikSPgNH7EUv`

### 2026-12-15 | CHANGE-171
- 对象：`REQ-039`、`LOCK-018`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：REQ-039 实施中 → 已搁置；释放 `LOCK-018`。本次停止依靠状态锁续接实施授权的方案；用户提出删除整个状态锁机制，扩大范围待重新整理。
- 依据：用户明确选择“删除整个锁机制”。该范围超出 `REQ-039`，未据此删除现有锁机制或修改其他需求的锁。
- 操作者：OpenCode `ses_d8ab90a20ffeWvb9KuqBgCEvn7`

### 2026-12-15 | CHANGE-172
- 对象：新增 `REQ-040`（`.project/requirements.md`）；更新 `.project/project-state.md`
- 变化：新增已确认需求，范围为停用后续需求实施状态锁、保留 `.project/locks.md` 作为不具授权效力的历史审计档案，并同步工作流规则；等待 `执行REQ-040`。
- 依据：用户确认停用状态锁机制并选择保留历史档案供审计；本次明确仅登记需求，不启动实施。
- 操作者：OpenCode `ses_d8ab90a20ffeWvb9KuqBgCEvn7`

### 2026-12-15 | CHANGE-173
- 对象：`REQ-038`、`.project/requirements.md`、`.project/project-state.md`
- 变化：修正 `REQ-038` 验证状态记录，移除过时的“类型检查通过”和“56 项全量测试”表述；记录当前 Runtime 全量 63 项测试通过、相关原理图测试 22 项通过，类型检查仍有其他并行未提交改动文件中的两处错误，真实嘉立创 EDA 写入/回读/保存仍阻塞于缺少获准测试工程 UUID、图页 ID 与写入/保存授权。`LOCK-017` 保持已释放。
- 依据：同一会话 `执行REQ-038` 授权范围内复核验证状态；本轮未修改业务代码，未在真实 EDA 执行任何写入或打开未授权工程。
- 操作者：OpenCode `ses_d8af70aedffeFVaYaHNrqazV4B`

### 2026-12-15 | CHANGE-174
- 对象：`REQ-037`、`LOCK-016`、`apps/pi-runtime/src/ai-models.ts`、`apps/pi-runtime/src/hardware-design-graph.ts`、`apps/pi-runtime/src/design-orchestration-store.ts`、`apps/pi-runtime/src/design-document-write-lock.ts`、`apps/pi-runtime/src/server.ts`、`apps/temporal-worker/src/main.rs`、`apps/temporal-worker/src/workflow.rs`、`src/App.tsx`、`src/WorkflowQuestionForm.tsx`、`src/project-store.ts`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：完成 REQ-037 代码实施并释放 LOCK-016；阶段工作项共享工具调用预算，质量门接收当次工具回执，最终审查必须明确 PASS，失败会升级；EDA 写入经共享锁串行，检查点恢复禁用写工具并拒绝复用不同输入的工作流 ID。Pi Runtime 类型检查及 67 项测试、前端构建、Temporal Worker `cargo check`/2 项测试/格式检查和 `git diff --check` 通过。REQ-037 保持实施中，真实模型和嘉立创 EDA 长程验收待进行。
- 依据：当前会话继续实施此前有效的 `执行REQ-037`；代码范围实施已完成。未执行真实 EDA 写入或外部模型任务，因此不将 REQ-037 标为完成。
- 操作者：OpenCode `ses_d8b0f5cd6ffeFvAikSPgNH7EUv`

### 2026-12-15 | CHANGE-175
- 对象：`REQ-038`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/schematic-query.test.ts`、`.project/requirements.md`、`.project/project-state.md`
- 变化：REQ-038 实施中 → 已完成。修正真实图页导线 `getState_Net()` 为空时的网表归属推导，计划结果填入 Protel2 网络名；新增 2 个空网络回归用例。通过 `schematic_write` 对真实工程 `111` 的 `P1` 图页执行 `R1`、`R2` 向左移动 30mil（`dx=-3, dy=0`）：回读确认 `R1` `(960,620)→(957,620)`、`R2` `(925,565)→(922,565)`、`C1` 不动；内部导线 `da07e66a45d0665d` 平移至 `[937,620,922,620,922,585]`，边界导线 `0fae1a6807d6dd44` 删除；网表仅保留 `$1N25`（`R1-1`、`R2-1`），`$1N26`（`R1-2`、`C1-1`）断开。历史回执 `1797269921051-c636d227-281c-4bd2-908f-a964c658fc27` 为 `written=all`、`verified=true`、`saved=true`，恢复哈希与图页快照哈希均经独立回读核对一致。原理图查询测试 24 项、Runtime 全量 67 项、类型检查通过，`git diff --check` 仅含既有换行提示。
- 依据：同一 OpenCode 会话此前有效的 `执行REQ-038` 及用户当前验证指令“测试当前图页 r1 r2 向左移动30mil”；未改动其他未提交工作。
- 操作者：OpenCode `ses_d8af70aedffeFVaYaHNrqazV4B`

### 2026-12-15 | CHANGE-176
- 对象：`REQ-037`、`LOCK-019`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：按用户当前指令 `执行REQ-037` 启动模型触发长程设计入口实施，取得 `LOCK-019`；补充范围为聊天仅保留发送入口、由 Pi Agent 显式工具调用启动 Temporal 并回到当前聊天、服务不可用时给出可读失败状态。
- 依据：用户报告长程设计入口 `Failed to fetch`，明确要求仅保留发送并由模型触发；随后在当前指令发出 `执行REQ-037`。本机检查确认 Temporal HTTP 4181 连接被拒绝且未找到 Temporal CLI。
- 操作者：OpenCode `ses_d8b0f5cd6ffeFvAikSPgNH7EUv`

### 2026-12-15 | CHANGE-177
- 对象：`DEC-029`、`AGENTS.md`、`.opencode/skills/`、`.agents/skills/`、`.project/README.md`、`.project/workflow-validation.md`、`.project/decisions.md`、`.project/project-state.md`
- 变化：新增当前对话“最高权限”规则：用户在当前对话明确说出“最高权限”四个字一次即生效，仅当前对话有效、上下文压缩后仍有效、其他来源无效；免除用户审批，计划、需求、方案及 `REQ-ID` 由模型自行审批，不获取、登记、检查、等待或释放状态锁，不登记授权记录。同步更新根协作规则、实施/意图/需求/方案评估技能及 Codex 兼容副本、项目记录说明与验证场景。
- 依据：用户于 2026-12-15 确认规则内容并要求“你直接写入”；本次仅修改规则与项目记录，未改动业务代码。
- 操作者：OpenCode 当前会话

### 2026-12-15 | CHANGE-178
- 对象：`REQ-037`、`apps/pi-runtime/src/temporal-workflow-tool.ts`、`apps/pi-runtime/src/ai-models.ts`、`apps/pi-runtime/src/server.ts`、`src/App.tsx`、`src/ModelSettings.tsx`、`src/App.css`、`.project/requirements.md`、`.project/project-state.md`
- 变化：完成模型触发长程设计、聊天会话工作流回链、Temporal 启动失败的可读反馈，以及设置页快速/质量模型显式映射；长程设计按钮已从聊天输入区移除，发送保持单一主入口。对聊天输入区与设置页做响应式、间距、焦点态和层级整理。新增工作流工具启动/失败测试及模型映射测试；REQ-037 继续实施中，真实长程/EDA 验收待基础服务可用后进行。
- 依据：用户要求继续完成模型触发长程设计，并在设置中复用现有模型配置器增加模型配置、优化界面。本机确认 4181/7233 未监听、Temporal CLI 不可用且 Docker daemon 未运行，故如实保留真实工作流验收为待办。
- 操作者：OpenCode `ses_d8b0f5cd6ffeFvAikSPgNH7EUv`

### 2026-12-15 | CHANGE-179
- 对象：`REQ-037`、`scripts/Start-BoardxTemporal.ps1`、`package.json`、`README.md`、Pi Runtime 阶段接口、聊天记录及项目摘要
- 变化：本机长程服务不可用 → 官方 CLI 1.10.2 经 SHA-256 校验并启动持久开发服务，Worker 就绪。修正可选工程 ID 为 null 导致的 HTTP 500，关联原回复并去除重复用户消息。快速和质量角色分别保存为 gpt-6.2-sol 和 gpt-6.3-astra。真实聊天按显式工具请求启动 `9d9b0444-c4c2-4417-9205-657f500a85fc`，规划通过后暂停，质量模型调用一次，阶段工具调用零次。
- 依据：用户要求完成长程入口和模型设置。隔离规划测试未操作 EDA，完整 PCB 验收仍待进行。
- 操作者：OpenCode

### 2026-12-15 | CHANGE-180
- 对象：`REQ-037`、`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/server.ts`、需求记录和项目摘要
- 变化：聊天分流指令移入系统提示。真实模型直接回答电阻计算题，整板请求首个工具为 `start_long_design`。工作流 `301b81f8-2d2e-4ac7-bb93-eca50a2d1db7` 的规划检查点通过，状态已暂停，阶段内工具调用零次。
- 依据：首次自然语言整板测试进入命令等待，调整后用相同输入复测。类型检查、70 项测试、开发版更新通过。
- 操作者：OpenCode

### 2026-12-15 | CHANGE-181
- 对象：`REQ-041`、`.project/requirements.md`、`.project/project-state.md`
- 变化：新增已确认需求“多模型提供商共存与快速/质量模型跨提供商选择”：支持添加、编辑、删除多个模型提供商，快速模型与质量模型可分别在不同提供商中选择模型，并保留自动匹配和旧配置兼容；登记验收条件，等待 `执行REQ-041`。
- 依据：用户先提出“允许添加多个模型提供商 大小模型可以选择不同提供商的不同模型”，确认“大小模型”指快速模型和质量模型，审阅整理后的范围与验收条件后回复“确认 直接添加到需求”。本次仅登记需求，未修改业务代码。只读检查发现当前工作区已有相关未提交基础实现，尚待完整验收。
- 操作者：OpenCode

### 2026-12-15 | CHANGE-182
- 对象：`REQ-041`、`LOCK-020`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：`REQ-041` 状态由“已确认”转为“实施中”；登记 `LOCK-020`，授权范围为按已确认需求补齐多模型提供商共存与快速/质量模型跨提供商选择的实现、失效提示与验收验证。
- 依据：用户于 2026-12-15 在当前指令发出 `执行REQ-041`。
- 操作者：OpenCode `ses_d85db1799ffeR5hI2c4SNglHad`

### 2026-12-15 | CHANGE-183
- 对象：新增 `REQ-042`（`.project/requirements.md`）、新增 `PROP-008`（`.project/proposals.md`）、新增 `DEC-030`（`.project/decisions.md`）、`.project/project-state.md`
- 变化：新增已确认需求“原理图绘制全链路提示词与美观约束”，登记提示词优先复用现有原理图读取、写入、回读和保存工具的方案及对应决策；状态为已确认，等待 `执行REQ-042`。
- 依据：用户要求分析当前原理图工具、设计绘制案例和全链路、优化分区与美观并拟定约束提示词；用户确认方案方向后明确回复“确认需求”。本次只登记需求及方案记录，未修改业务代码或对真实 EDA 图纸执行写入。
- 操作者：OpenCode

### 2026-12-15 | CHANGE-184
- 对象：`REQ-041`、`LOCK-020`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`、`apps/pi-runtime/src/ai-models.ts`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/ai-models.test.ts`、`src/ModelSettings.tsx`
- 变化：`REQ-041` 由实施中转为已完成，释放 `LOCK-020`。补齐多提供商凭据持久化与重启校验、快速/质量模型跨提供商解析和实际请求隔离、编辑移除模型与删除引用提供商时的 `clearedDesignModels` 明确失效提示、加载失效配置提示、缺少有效 API Key 时禁止保存/选择/执行、自动匹配过滤无效凭据、编辑已保存服务时复用本机凭据获取模型列表，以及设置页“提供商 · 模型”和不可用状态展示；新增 6 项核心验收测试。
- 依据：用户 `执行REQ-041` 授权实施。验证：`npm --prefix apps/pi-runtime run typecheck` 通过；`apps/pi-runtime` 全量测试仅 `research.test.ts` 1 项既有失败，`ai-models.test.ts` 8 项、`toon-tool-results.test.ts` 5 项通过；根目录 `npm run build`、`npm run lint`（仅既有警告）和 `git diff --check` 通过；独立进程探针验证多提供商配置与 API Key 跨重启可用且快速/质量解析到各自 Base URL 与 API 类型。
- 操作者：OpenCode `ses_d85db1799ffeR5hI2c4SNglHad`

### 2026-12-15 | CHANGE-185
- 对象：`REQ-042`、`LOCK-021`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：`REQ-042` 状态由“已确认”转为“实施中”；登记 `LOCK-021`，授权范围为按已确认需求更新原理图 Agent 系统提示词与相关加载入口、增加代表性模拟场景验证；不新增工具 API，不对未指定真实工程执行写入。
- 依据：用户于 2026-12-15 在当前指令发出 `执行REQ-042`。
- 操作者：OpenCode `ses_d85cec5e4ffeKG5J4G6GVg2Eam`

### 2026-12-15 | CHANGE-186
- 对象：`REQ-042`、`LOCK-021`、`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/agent-policy.test.ts`、`apps/pi-runtime/src/hardware-design-graph.ts`、`apps/pi-runtime/src/hardware-design-graph.test.ts`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：`REQ-042` 实施中 -> 已完成；新增共享原理图绘制指南，并接入 Boardx 系统提示词、新会话/续聊资源加载、长程 schematic 阶段和有界 schematic 工作项；加入 USB-C 5V / 3.3V MCU 传感器板流程示例及分区、栅格、正交布线、器件/文本避让、目标与规格澄清、分批回读、电气/视觉审查和回执约束；释放 `LOCK-021`。
- 依据：用户当前指令 `执行REQ-042`。验证：Pi Runtime 类型检查通过；定向策略和硬件设计图测试 11/11 通过；全量测试 77/78，通过者含本次新增用例，唯一失败为既有 `research.test.ts` 搜索重试次数断言；`git diff --check` 通过。未调用真实模型或真实 EDA 写入。
- 操作者：OpenCode `ses_d85cec5e4ffeKG5J4G6GVg2Eam`

### 2026-12-15 | CHANGE-187
- 对象：新增 `REQ-043`（`.project/requirements.md`）、新增 `LOCK-022`（`.project/locks.md`）、`.project/project-state.md`
- 变化：`REQ-043` 已确认 -> 实施中；登记 `LOCK-022`，授权范围为按已确认需求实现本机项目加入/退出、单项目激活、嘉立创EDA强绑定校验与状态展示。
- 依据：用户确认需求草稿并明确发出 `执行REQ-043`。
- 操作者：OpenCode

### 2026-12-15 | CHANGE-188
- 对象：新增 `REQ-044`（`.project/requirements.md`）、新增 `DEC-031`（`.project/decisions.md`）、`.project/project-state.md`
- 变化：新增已确认需求“窗口联动窗口句柄失效时重新检查并自动续联”：句柄失效时先检查 Boardx 与嘉立创EDA窗口是否仍存在，均存在则更新句柄并自动恢复联动；确认窗口不存在才停止联动并显示准确提示，且不自动重启嘉立创EDA。同步登记 `DEC-031` 采用方案 A。
- 依据：用户报告窗口联动提示“嘉立创EDA或 Boardx 窗口已关闭，窗口联动已停止。”；在方案 A/B/C 中选择 A，并在确认 EDA 确实不存在时只停止提示、不自动重启后指示“登记”。本次仅登记需求，未修改业务代码。
- 操作者：OpenCode

### 2026-12-15 | CHANGE-189
- 对象：`REQ-044`、`LOCK-023`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`、`src-tauri/src/window_pair.rs`
- 变化：`REQ-044` 已确认 -> 已完成，登记并释放 `LOCK-023`。窗口联动中已记录句柄失效时先重新枚举 Boardx 与嘉立创EDA窗口，均存在则更新句柄、重新并排摆放并恢复联动且不显示关闭提示；确认缺失才按缺失方显示准确提示并停止，不自动重启 EDA。手动停止联动时不触发恢复或提示；补充 EDA 专业版标题识别和缺失提示单元测试。
- 依据：用户于 2026-12-15 发出 `执行REQ-044`。验证：`cargo check` 通过，`cargo test` 6/6 通过，`rustfmt --check src-tauri/src/window_pair.rs`、`git diff --check -- src-tauri/src/window_pair.rs` 通过；`npm run build` 因既有未提交的 `src/App.tsx` 中 `activeProjectStatus` 未使用而失败，与本次改动无关。未执行真实窗口关闭/重建端到端手动验证。
- 操作者：OpenCode `ses_d85b191ccffeAXJ3FcvqoDWQUV`
### 2026-12-16 | CHANGE-191
- 对象：新增 `REQ-045`（`.project/requirements.md`）、新增 `LOCK-024`（`.project/locks.md`）、`.project/project-state.md`
- 变化：`REQ-045` 已确认 -> 实施中，登记 `LOCK-024`。将 EDA 桥接与项目工程管理从 API Gateway 切换为嘉立创EDA 官方 CLI，提供 Runtime 工程管理接口，保留既有项目绑定与切换行为。
- 依据：用户于 2026-12-16 指示“把桥接改为cli 工程管理也用cli cli可以打开工程”，并在当前指令发出 `执行REQ-045 本对话全部切入`。
- 操作者：OpenCode `ses_d85b191ccffeAXJ3FcvqoDWQUV`

### 2026-12-16 | CHANGE-192
- 对象：`REQ-045`、`LOCK-024`、`apps/pi-runtime/src/easyeda-cli.ts`、`apps/pi-runtime/src/server.ts`、`src/easyeda-bridge.ts`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：`REQ-045` 实施中 -> 已完成，释放 `LOCK-024`。新增官方 CLI 工程管理方法，Runtime 暴露当前工程读取、打开工程、创建工程接口；前端桥接移除 49620–49629 端口探测与 API Gateway 提示，改为调用 Runtime CLI 接口，导出签名与既有项目绑定/切换行为保持不变。
- 依据：用户于 2026-12-16 发出 `执行REQ-045 本对话全部切入`。验证：`npm run build` 通过；`npm --prefix apps/pi-runtime run typecheck` 通过；`npm --prefix apps/pi-runtime test` 77/78 通过（`research.test.ts` DuckDuckGo 断言为既有失败）；`npm run lint` 仅既有警告；`git diff --check` 通过；真实 CLI 会话读取并重新打开工程 `111` 成功。未执行真实创建工程验证。
- 操作者：OpenCode `ses_d85b191ccffeAXJ3FcvqoDWQUV`

### 2026-12-16 | CHANGE-193
- 对象：`REQ-042`、真实嘉立创 EDA 工程 `111` / `Schematic1` / `P1`、`.project/requirements.md`、`.project/project-state.md`
- 变化：补充真实模型与 EDA 端到端验证结果。Boardx Agent 在测试前无器件的 P1 绘制两只 10kΩ Res_0603 分压器；独立 Protel2 回读确认 `5V → R1-1`、`R1-2/R2-1 → VOUT`、`R2-2 → GND`，最终连接批次 verified/saved 均为 true。中间网络符号写入批次 needsReconcile 且 saved=false，模型重读后分批连接成功。尝试按历史恢复起始页时，系统因未核实/手工变化保护而拒绝；随后按精确对象 ID 删除本次测试 7 个新增图元，删除批次 applied=7/7、verified=true、saved=true。独立终态回读确认仅保留原有图框与一条导线，Protel2 网表为空。记录当前质量模型不支持图片输入，视觉审查仅依据几何数据。
- 依据：用户要求在已打开原理图上进行真实实测，并在当前对话授予“最高权限”；按启动前说明完成测试后恢复原始图面内容。最终真实状态由官方 CLI/Runtime 只读回读核验。
- 操作者：OpenCode `ses_d85cec5e4ffeKG5J4G6GVg2Eam`

### 2026-12-15 | CHANGE-190
- 对象：`REQ-043`、`LOCK-022`、`src/project-store.ts`、`src/App.tsx`、`src/App.css`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：`REQ-043` 实施中 -> 已完成，释放 `LOCK-022`。项目存储增加 `joined` 状态并兼容旧数据（缺省视为已加入），新增 `hasBoundEdaProject`；项目管理器分为“工作区已加入项目”和“全部本机项目”，支持退出项目移回全部本机项目、重新加入、单项目激活、空工作区从全部本机项目加入；加入/切换时校验并打开绑定嘉立创EDA工程，不一致时明确确认，取消/打开失败/校验不一致时不激活到错误工程并保留原激活状态，启动恢复校验失败时暂停激活并提示；未绑定工程的项目可正常激活并显示未绑定提示；菜单与选择器显示激活状态、加入状态、会话数量、EDA绑定与校验状态，退出保留项目、会话、工作路径与绑定数据。
- 依据：用户于 2026-12-15 发出 `执行REQ-043`。验证：`npm run build` 通过（仅有既有 chunk 体积提示），`npm run lint` 仅 `src/App.tsx` 既有 effect 相关警告，无本次新增错误，`git diff --check` 通过；未执行真实嘉立创EDA多项目切换与桌面端手动端到端验收。
- 操作者：OpenCode

### 2026-12-16 | CHANGE-194
- 对象：`REQ-046`、`DEC-032`、`.project/requirements.md`、`.project/decisions.md`、`.project/project-state.md`、Pi Runtime、共享历史类型和聊天界面
- 变化：新增决策及需求，完成实施。原理图写入回执独立于主动发布的功能组，单项定位时才显示彩框。前端构建、Runtime 类型检查和 42 项定向测试通过，真实模型和桌面联调待验证。
- 依据：用户要求取消自动添加 Review 并选定方案 1。
- 操作者：OpenCode

### 2026-12-16 | CHANGE-196
- 对象：`REQ-048`、`.project/requirements.md`、`.project/project-state.md`、`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/hardware-design-graph.ts`、`apps/pi-runtime/src/easyeda-schematic.ts`、相关测试
- 变化：新建 REQ 并进入实施中。补充普通导线省略显式网络名、局部共地母线、实测间距起点、镜像/旋转、标签避让和调后双重复核；质量门最多执行两次只读原理图检查，图像支持可用时检查原生图，不支持时关闭图像检查工具并标记视觉验收未完成。原理图写入 schema/EDA 调用支持 mirror；读取 snapshot 返回可见 labels 并将 mirror/labels 纳入恢复哈希；modifyObject 支持 nameX/nameY/designatorX/designatorY 并回读核验；禁止带线器件的直接移动；匿名普通导线按路径和网表端点核验，保护自动内部网名。
- 验证：Pi Runtime 全量测试 81/81，typecheck、`npm run build`、`git diff --check` 通过。DeepSeek V4.1 Flash 1214 只读审查确认长程阶段此前缺少图面验收和可用读图门，最终方案由 OpenCode 复核。
- 未完成：尚未用本轮实现对真实 EDA 写入匿名普通导线，尚未验证标签属性在 CLI 序列化、recoveryHash 与 restore 回读中的实际稳定性。此前启动的 4180 Runtime 可能仍运行旧进程，需重启后做这些真实核查。
- 操作者：OpenCode

### 2026-12-16 | CHANGE-195
- `REQ-047` 新增并完成。修改 `apps/pi-runtime/src/server.ts`、`.project/requirements.md`、`.project/project-state.md`，保留 `P1-LDO.png`。
- 用户要求直接调用工具并在测试页进行工程实测。OpenCode 增加本机直写接口，类型检查通过，无效参数和带 Origin 请求分别返回 400 和 403。工程 111 的 P1 绘制 6 个器件、5 个电源符号，执行 10 项连接，核对原生截图和 4 个网络的 14 个引脚。按 ID 清理并保存，回读哈希与起始一致。
- 通用电阻关闭 BOM/PCB 后等待编号超时。LED 旋转属性更新后引脚未变，重新放置纠正。替换 LED 和放置电源符号时出现读取冲突，重读确认。仅改线宽后 LED_A 变为自动网名，同时指定线宽和网名后核验保存通过。

### 2026-12-16 | CHANGE-197
- `REQ-048` 从实施中转为已完成。OpenCode 根据五轮实绘反馈完成 Runtime 绘图规则、写入脚本、引脚和标签核验、历史校验及审查预算。DeepSeek Flash 1214 协助补充工具行为测试，主助手修正模拟对象并复验。
- `111/P1` 实测 C1 名称横坐标 610 → 615 → 610，两次均核验保存。临时 C4/C5 分别镜像和正常放置，普通导线未传网名，Protel2 确认两端同属 `$1N59`。历史恢复核验保存通过，图页与恢复哈希均回到基线。保留第五版 C6186、图框与原短导线。复核四网 14 个引脚及 `P1-LDO-v5-verified.png`，PNG 与第五版字节一致。
- Runtime 测试 89/89、typecheck、build、diff-check 通过。质量门仅在有核验保存回执及可用工具时分配至多两次只读调用。当前质量模型不支持图片，由主助手直接复核原生截图。

### 2026-12-16 | CHANGE-198
- 对象：新增 `REQ-049`（`.project/requirements.md`）、`.project/project-state.md`
- 变化：新增已确认需求“内置 Python 运行时与 Agent 受控 Python 工具”：运行时与 numpy/scipy/matplotlib 随 Windows 安装包内置分发；仅提供 Agent 受控 Python 工具，支持代码片段和工作区脚本，可导入 Boardx 官方内置库并允许开发时扩展；脚本可读写文件并联网，内置运行环境只读、不污染系统 Python。
- 依据：用户于 2026-12-16 提出“内置python runtime”，补充“两者都有 预设一些库 我们可以自己写库”，并在提问窗口确认运行时形态、工具入口、预装库、自定义库范围、平台与隔离边界，最终选择“确认并登记需求”。本次仅登记需求，未修改业务代码。
- 操作者：OpenCode

### 2026-12-16 | CHANGE-199
- 对象：`REQ-049`、`LOCK-025`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`
- 变化：`REQ-049` 已确认 -> 实施中；登记 `LOCK-025`，授权范围为内置 Python 运行时与预装库、Agent 受控 Python 工具、Boardx 官方内置库及只读保护。
- 依据：用户于 2026-12-16 在当前指令发出 `执行REQ-049`。
- 操作者：OpenCode `ses_d80a81bb5ffeaDLI56fp72JpGz`

### 2026-12-16 | CHANGE-200
- 对象：`REQ-049`、`LOCK-025`、`.project/requirements.md`、`.project/locks.md`、`.project/project-state.md`、`apps/pi-runtime/src/python-runtime.ts`、`apps/pi-runtime/src/python-runtime.test.ts`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/agent-policy.test.ts`、`apps/pi-runtime/package.json`、`src-tauri/src/pi_runtime.rs`、`src-tauri/tauri.conf.json`、`src-tauri/resources/python/`
- 变化：`REQ-049` 实施中 -> 已完成，释放 `LOCK-025`。内置 Python 3.14.3 Windows amd64 运行时、`numpy 2.4.2`、`scipy 1.17.1`、`matplotlib 3.10.8` 及依赖和 Boardx `boardx` 官方库（electronics/plotting）加入 `src-tauri/resources/python/`；新增 `python_run` Agent 工具支持代码片段/工作区脚本、参数、工作区内运行目录、超时、结构化输出和修改/生成文件列表；Tauri 资源打包 `resources/python/` 并向 Pi Runtime 注入 `BOARDX_PYTHON_RUNTIME_DIR`；脚本执行期间对运行时根目录设置临时只读 ACL 并串行恢复，兼容无系统 Python/无 `PATH` 环境。验证：Pi Runtime 定向测试 10/10、全量测试 96/96、typecheck、前端 build、`cargo check` 通过；清空 `PATH` 的内置运行时导入测试通过；`npx tauri build --debug --no-bundle` 因现有运行中的 `app.exe` 锁定目标文件未完成重链接，`target/debug/python/` 资源清单与源目录一致。已知边界：只读保护不防御拥有 ACL 修改权限的同用户脚本主动解除限制。
- 依据：用户于 2026-12-16 发出 `执行REQ-049`。
- 操作者：OpenCode `ses_d80a81bb5ffeaDLI56fp72JpGz`

### 2026-12-16 | CHANGE-201
- 对象：`REQ-046`、`.project/requirements.md`、`.project/project-state.md`、`apps/pi-runtime/src/agent-policy.ts`
- 变化：同步更新原理图绘图提示词，明确写入回执自动记录但不自动生成 Review/彩框；LLM 按功能阶段创建批次、从实际回执挑选关键变化发布；Review 不审批、不替代核验和恢复。Runtime 全量测试 97/97、类型检查、前端构建和差异检查通过。
- 依据：用户要求把提示词同步修改为新的 Review 逻辑。
- 操作者：OpenCode

### 2026-12-17 | CHANGE-204
- 对象：新增 `REQ-050`（`.project/requirements.md`）、新增 `DEC-033`（`.project/decisions.md`）；更新 `.project/project-state.md`；`src/App.tsx`、`src/App.css`、`src/DesignMemory.css`、`src/assets/project-board.svg`
- 变化：新增 REQ-050、DEC-033 并完成代码实施；Boardx 全局界面转为 Engineering field guide 视觉，重点适配与嘉立创 EDA 并排的窄窗口；摘要已反映真实桌面验收状态。
- 依据：用户此前要求全面 UI 重设计、确认暗色 IDE 和并排窄窗优先并委托助手选定方向；当前会话已生效的“最高权限”覆盖本项目需求确认及实施启动门槛。生产构建通过；浏览器验证 400/520/1440px 无文档横向溢出，截图记录于 `.impeccable/review/field-guide-narrow.png`、`field-guide-drawer.png`、`field-guide-settings-narrow.png`。原生 Tauri/EDA 集成验收待进行。
- 操作者：OpenCode `ses_d808431c1ffewEIThgY8YDymv2`

### 2026-12-17 | CHANGE-202
- 对象：新增 `REQ-051`（`.project/requirements.md`）、新增 `DEC-034`（`.project/decisions.md`）、更新 `.project/project-state.md`
- 变化：登记“Boardx 项目可选绑定嘉立创EDA工程”，由实施中开始实施；修改 Boardx 项目模型为可选绑定、取消项目生命周期中的强制 EDA 校验、在真正 EDA 操作前复用官方 CLI 切换并核验绑定工程，并明确未绑定项目的设计记忆本地能力与 EDA 错误提示；部分修订 `REQ-002`/`REQ-043` 的强制绑定与加入/切换校验范围。
- 依据：当前对话已生效“最高权限”，由模型自行审批需求及实施范围；不登记授权/审批记录、不获取状态锁。历史需求与变更记录保持不变。
- 操作者：OpenCode

### 2026-12-17 | CHANGE-203
- 对象：`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/agent-policy.test.ts`、`apps/pi-runtime/src/temporal-workflow-tool.ts`、`apps/pi-runtime/src/temporal-workflow-tool.test.ts`、`src/App.tsx`、`.project/project-state.md`
- 变化：新增通用失败汇报约束（只报告失败原因一句和用户下一步一句，不自我辩护、不列能力表、不主动展开后续方案）；收紧 `start_long_design` 工具说明与设计分流提示（失败后结束本轮、不再调用其他工具、不重复回执）；缩短启动失败错误文案并移除前端“长程设计状态待确认”前缀。
- 依据：当前对话已生效“最高权限”，用户要求收敛工具失败时冗长的防御性回复。定向测试 7/7 通过，Pi Runtime typecheck、前端生产构建和差异检查通过；全量测试 95/96，唯一失败是修改文案后同步更新的既有断言（已修复）。
- 操作者：OpenCode

### 2026-12-17 | CHANGE-205
- 对象：`REQ-037`、`DEC-035`、`.project/requirements.md`、`.project/decisions.md`、`.project/project-state.md`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/agent-policy.test.ts`、`apps/pi-runtime/src/ask-user.ts`、`apps/pi-runtime/src/foreground-design.ts`、`apps/pi-runtime/src/foreground-design-store.ts`、`apps/pi-runtime/src/foreground-design.test.ts`、`apps/pi-runtime/src/foreground-review.ts`、`apps/pi-runtime/src/foreground-review.test.ts`、`apps/pi-runtime/package.json`、`src/App.tsx`、`src/project-store.ts`
- 变化：`REQ-037` 的新多阶段设计任务改为当前聊天 Pi 前台持续执行，不再调用 `start_long_design` 交接 Temporal；进度与工具活动保持同一聊天，检查点折叠至任务详情。新增独立质量模型复核工具；本机 SQLite 按聊天/前台任务持久化质量检查点、EDA 写入意图及回执，关键写入必须先通过同阶段复核，中断后必须回读原 EDA 目标并禁止直接重复提交。用户停止、切换离开聊天或关闭应用会中止前台请求，未增加后台恢复调度。更新正式需求实施方向、登记 `DEC-035` 并刷新项目摘要。DS1214 在指定范围实现质量复核工具及策略；OpenCode 完成 SQLite、服务端接线、前端及整合。
- 依据：用户在当前对话明确要求同一聊天中的 Pi 自然持续推进、任务不在后台执行，并授权引入 SQL；当前对话已生效“最高权限”，模型据此审批对 `REQ-037` 的实施及方向补充。Runtime 全量测试 109/109、Pi Runtime typecheck、前端生产构建通过；本次文件范围 `git diff --check` 通过。全工作区 `git diff --check` 仍报告既有未触碰的 `apps/pi-runtime/src/easyeda-schematic.ts:1195` 尾随空格。lint 无错误但报告警告。真实模型/EDA 写入与关闭应用后的桌面恢复尚未端到端验收。
- 操作者：OpenCode；DS1214（`agent-policy.ts`、`agent-policy.test.ts`、`foreground-review.ts`、`foreground-review.test.ts`）

### 2026-12-17 | CHANGE-206
- 对象：`REQ-052`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/schematic-query.test.ts`、`.project/requirements.md`、`.project/project-state.md`
- 变化：新增并完成 `REQ-052` 代码实施状态。原理图写入改为最多 5 项有界顺序 CLI 批次；保留器件放置独立等待，加入逐操作目标/源码基线校验、连续回执验证、外部编辑冲突防护，以及超时和写后读回失败的 unknown/禁止重试保护。失败批次源码仅供诊断，不替换最后可信基线。定向测试 40/40、Runtime 全量 111/111、typecheck、生产构建和文件范围 diff-check 通过。真实 `111/P1` 实测三项写入 3.027 秒，逐项恢复合计 8.341 秒；独立回读确认哈希和网表恢复。最终异常路径的实图复验因 EDA 当前未打开工程待后续进行。
- 依据：当前对话此前已生效“最高权限”，用户要求依据官方 CLI 绘图经验优化原理图写入；以已授权范围完成实现和项目记录。
- 操作者：OpenCode

### 2026-12-17 | CHANGE-207
- 对象：`REQ-053`、`src/App.css`、`src/index.css`、`src/DesignMemory.css`、`src/assets/project-board.svg`、`.project/requirements.md`、`.project/project-state.md`
- 变化：新增并完成 `REQ-053`。工作台和电路板插图改用石墨灰、蓝灰和冰蓝色。共用主按钮、选中态、焦点及状态色。生产构建和浏览器首页、设置页检查通过。
- 依据：用户提出更换配色，沿用 `REQ-050` 的暗色工作台和窄窗使用场景。
- 操作者：OpenCode

### 2026-12-17 | CHANGE-208
- 对象：新增 `REQ-054`（`.project/requirements.md`）；更新 `.project/project-state.md`；`src/App.tsx`、`src/App.css`
- 变化：登记并开始实施设置页面导航与表单层级优化，涵盖五类设置、AI 服务分组、控件与操作层级，以及窄窗/宽屏适配；保持现有设置功能和数据行为。后续记录将补充实际修改文件与验证结果。
- 依据：用户确认设置类别导航、表单层级与留白、已配置服务和长程模型分组及响应式可读性的需求范围；用户在当前对话明确说出“最高权限”，由模型审批需求与范围并直接实施，不获取状态锁。用户已有工作区改动予以保留。
- 操作者：OpenCode

### 2026-12-19 | CHANGE-209
- 对象：新增 `REQ-055`（`.project/requirements.md`）；更新 `.project/project-state.md`；`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/agent-policy.test.ts`、`apps/pi-runtime/src/hardware-design-graph.test.ts`
- 变化：大幅精简 `schematicDrawingGuide` 与 `boardxAgentPolicy`，只保留 Boardx 特定易错事实、必要底线和安全/真实性约束；按用户要求保留 10mil 小型电源模块参考坐标间距及相关调整原则；删除完整流程示例、模块内部布局示例、仿真参数微操作、Python 库清单、错误表达风格限制和重复规则。同步调整强绑定旧原文的测试断言。
- 依据：用户确认“主策略 + 原理图指南”“大幅精简”，并要求只保留“不知道就会反复排错的内容和一些必要的”，单独要求保留具体坐标间距；用户随后在当前对话明确说出“最高权限”，由模型审批需求并直接实施，不登记授权或锁记录。已有工作区改动予以保留。Runtime 全量测试 112/112、typecheck、指定文件 `git diff --check` 通过。
- 操作者：OpenCode

### 2026-12-19 | CHANGE-210
- 对象：新增 `REQ-056`（`.project/requirements.md`）；更新 `.project/project-state.md`；`src/App.tsx`、`src/App.css`、`src/easyeda-bridge.ts`、`apps/pi-runtime/src/easyeda-cli.ts`、`apps/pi-runtime/src/server.ts`
- 变化：新增 `/api/easyeda/projects` 与 `listEasyedaWorkspaceProjects` 读取当前工作空间全部 EDA 工程（工作空间树优先，团队工程列表回退）；侧栏与空状态页新增可见“添加工程”入口和工程选择弹层，选择后自动创建同名 Boardx 项目与工作区并校验打开绑定工程，重复 UUID 复用已有项目，名称重复/读取或打开失败给出中文提示且不创建半成品项目；旧“关联当前嘉立创EDA工程”“在 Boardx 新建同名嘉立创EDA工程”入口保留代码但隐藏；未打开项目时显示当天活跃项目（本地日期）及默认折叠的全部项目，点击项目自动打开绑定 EDA 工程并保留不一致时未保存修改确认。前端构建、Pi Runtime typecheck、全量测试 112/112 通过；本机当前无嘉立创 EDA CLI 会话，真实 EDA 实测待进行。
- 依据：用户确认工程管理需求细节并在当前对话明确说出“最高权限”，按 `DEC-029` 由模型自行审批需求与范围并直接实施；不登记授权或锁记录。已有工作区改动予以保留。
- 操作者：OpenCode

### 2026-12-20 | CHANGE-211
- 对象：新增 `BUG-011`（`.project/bugs.md`）；更新 `.project/project-state.md`；`src/project-store.ts`、`src/App.tsx`
- 变化：修复中止回复后工具活动残留 `running` 并永久显示“未完成”的问题。新增 `settleRunningActivities()`，在 `readProjects()` 与 `sendMessage()` 最终快照保存时将遗留 `running` 活动标记为 `failed`。前端 `npm run build` 与 `git diff --check` 通过；运行中的桌面端需刷新/重启前端生效。
- 依据：用户只读诊断后明确要求“修复”；属 Bug 快速修复范围。
- 操作者：OpenCode

### 2026-12-20 | CHANGE-212
- 对象：新增 `BUG-012`（`.project/bugs.md`）；更新 `.project/project-state.md`；`apps/pi-runtime/src/design-resources.ts`、`apps/pi-runtime/src/design-memory.test.ts`
- 变化：修复带前导空白/BOM 的有效 PDF 规格书被资料缓存误拒的问题。`isPdf()` 跳过可选 UTF-8 BOM 与 PDF 规范允许的前导空白后识别 `%PDF-`，保留 32 MiB 上限、纯文本分支和错误提示；新增回归测试。Pi Runtime typecheck 与全量测试 113/113 通过；实际文件头 `  %PDF-1.5` 的 893022 字节立创附件经 `downloadPublicFile` 返回 200；未重启运行中的 Pi Runtime。镜像链接 HTTP 403 与本次修复无关。
- 依据：用户明确要求“修复这个bug”；属 Bug 快速修复范围。
- 操作者：OpenCode

### 2026-12-23 | CHANGE-213
- 对象：新增 `REQ-057`（`.project/requirements.md`）、`DEC-036`（`.project/decisions.md`）；更新 `.project/project-state.md`；新增 `schematic_layout.py`、`tests/test_schematic_layout.py`、`tests/__init__.py`、`schematic_layout_demo.svg`、`docs/schematic-layout-sdk.md`；同步 `src-tauri/resources/python/Lib/site-packages/boardx/schematic_layout.py` 与 `boardx/__init__.py`
- 变化：交付 Python 标准库原理图相对布局与正交走线 SDK 首版，支持显式优先级约束、循环依赖检测、同名引脚消歧、模块组、四模式动态导线、`check()` 校验与 SVG 输出。回归测试 31/31 通过，示例 `demo().check()` 为 `ok=True`（0 errors / 0 warnings），`import boardx` 副本验证可运行。EDA 导出、自动避障与布线优化留待后续。
- 依据：用户明确要求实现该 SDK、采用显式优先级与同名引脚消歧，并在当前对话授予“最高权限”，由模型审批需求并直接实施；不登记状态锁。
- 操作者：OpenCode

### 2026-12-23 | CHANGE-214
- 对象：新增 `REQ-058`（`.project/requirements.md`）、`DEC-037`（`.project/decisions.md`）；更新 `.project/project-state.md`；新增/修改 `apps/pi-runtime/src/schematic-layout.ts`、`apps/pi-runtime/src/schematic-layout-python.ts`、`apps/pi-runtime/src/schematic-layout.test.ts`、`apps/pi-runtime/src/easyeda-schematic.ts`、`apps/pi-runtime/src/server.ts`、`apps/pi-runtime/package.json`
- 变化：将原理图相对布局 SDK 接入 Pi Runtime：新增 `schematic_layout` 工具、真实 EDA 几何/引脚适配与旋转坐标保持、几何哈希和布局版本存储、受限内置 Python 执行、计划编译校验（拒绝非引脚/带偏移端点、缺少 UUID、镜像翻转）以及经 `schematic_write` 的分阶段移动/放置/回读引脚/重算正交 via/连接应用；`undo` 仅恢复布局版本。定向测试 6/6、Runtime typecheck 通过，全量 118/119（唯一失败为既有外部搜索测试）；本机无可用嘉立创 EDA CLI 会话，真实 EDA 端到端写入与保存待验收。
- 依据：用户在当前对话要求实现该方向并明确说出“最高权限”，由模型审批需求并直接实施，不登记状态锁。
- 操作者：OpenCode

### 2026-12-23 | CHANGE-215
- 对象：新增 `REQ-059`（`.project/requirements.md`）；更新 `.project/project-state.md`；修改 `src/App.tsx`、`apps/pi-runtime/src/agent-policy.ts`、`apps/pi-runtime/src/agent-policy.test.ts`、`apps/pi-runtime/src/server.ts`
- 变化：按用户要求临时禁用设计记忆：移除活动栏“设计记忆”入口、组件视图分支与导入；移除系统提示词中的设计记忆提示块、Sleep 提示中的设计记忆引用及资源加载器 memory 参数；移除 `design_memory` 工具注册、会话记忆加载、聊天与任务提示词中的设计记忆摘要注入、工具标签和 PCB/原理图写入的记忆守卫/约束回读接线。保留 `DesignMemory.tsx`、设计记忆后端模块、`/api/design-memory` 接口与 `.boardx` 数据，未删除数据。
- 依据：用户当前对话提出“先禁用设计记忆 等待我换方案 去除提示词和模型入口”，随后在当前对话明确说出“最高权限”，由模型审批需求并直接实施，不登记授权或状态锁。
- 操作者：OpenCode

### 2026-12-23 | CHANGE-216
- 对象：新增 `BUG-013`（`.project/bugs.md`）；更新 `.project/project-state.md`；修改 `apps/pi-runtime/src/schematic-layout-python.ts`、`apps/pi-runtime/src/schematic-layout.ts`、`apps/pi-runtime/src/schematic-layout.test.ts`
- 变化：修复 `schematic_layout` 受限执行器仅提供顶层 `add_existing`/`add_part`、未提供 `Layout` 方法且工具说明未明确语法导致调用报 `AttributeError` 的问题；为 `Layout` 增加兼容方法并委托原助手，明确工具提示与组件元数据错误信息中的两种调用形式，新增回归测试。定向测试 7/7、Runtime typecheck 通过；全量 Runtime 测试 119/120（唯一失败为既有外部搜索测试）。未重启运行中的 Pi Runtime，未操作真实 EDA。
- 依据：用户报告该失败后明确回复“bug fix”；属 Bug 快速修复范围。
- 操作者：OpenCode

### 2026-12-26 | CHANGE-217
- 对象：新增 `REQ-060`、`DEC-038`，更新 `.project/project-state.md`。
- 变化：登记并实施 Boardx 包装原生 Schematic SDK 脚本执行；打包固定的上游 Python 包，接通 Agent 工具、工程/图页绑定及写入回执，进入真实 EDA 验收。
- 依据：用户明确选择 Boardx 包装原生 SDK、允许编写可信 `.py` 且不隔离，并要求直接实施。
- 操作者：OpenCode

### 2026-12-26 | CHANGE-218
- 对象：`REQ-060`（`.project/requirements.md`、`.project/project-state.md`）；Pi Runtime 的 SDK 工具、Python 执行器及原理图闭环。
- 变化：代码接入完成。真实 EDA 测试图页 `P1` 通过 Boardx 工具创建脚本、布局并放置两只电阻、走线、回读网表和保存，落盘源码独立核对通过。错误工程和图页被拒绝。SDK 单测 81/81、Pi Runtime 123/123、Runtime 类型检查、前端构建与 `cargo check` 通过。新 CLI 会话未加载已关闭的工程，重新打开后的 EDA 网表验收仍待进行。
- 依据：真实嘉立创 EDA Pro 4.1.140 工具回执、落盘源码核对和本地测试结果。
- 操作者：OpenCode

### 2026-12-26 | CHANGE-219
- 对象：`REQ-060`（`.project/requirements.md`、`.project/project-state.md`）。
- 变化：真实 EDA 验收进行中 -> 已完成。通过官方 CLI 新建可见会话并等待目标工程 `ready`，确认匹配 UUID 后用 SDK 回读 `P1` 的完整网表；`SDK_LINK` 精确对应 `R901.2` 和 `R902.1`，无缺失或意外连接。
- 依据：关闭原测试会话后，来自重新加载工程的新会话的实际网表。
- 操作者：OpenCode

### 2026-12-26 | CHANGE-220
- 对象：新增 `REQ-061`、`DEC-039`，更新 `.project/project-state.md`。
- 变化：登记嘉立创 EDA 启动确认、离线工作及多个窗口切换联动的正式需求并开始实施。
- 依据：用户明确要求在 EDA 未运行时询问是否启动，拒绝后进入离线模式，并要求多窗口识别和切换绑定。
- 操作者：OpenCode

### 2026-12-26 | CHANGE-221
- 对象：`REQ-061`、`.project/project-state.md`、Windows 联动、状态栏与离线 EDA 入口。
- 变化：实施中 -> 代码实施完成，待桌面实机验收。无可用窗口时仅在确认后启动；离线可访问绑定项目的本地内容并可重连；多窗口可选择与改绑。
- 依据：前端构建和 Runtime 类型检查通过，Runtime 124/124、Rust 6/6；400px Playwright 模拟确认、离线切换项目、窗口改绑及窗口关闭提示，离线项目切换未调用 EDA 接口。
- 操作者：OpenCode

### 2026-12-26 | CHANGE-222
- 对象：新增 `REQ-062`；更新 `.project/project-state.md`、Boardx 工程入口、Pi Runtime EDA 打开接口与 Windows 窗口联动。
- 变化：新增并完成代码实施。点击工程自动打开目标；切换前检查已打开的工程及未保存文件，提示保存、不保存或取消。保存失败不切换，源窗口或文件变化需重新确认；校验目标 UUID 后激活项目，复用或联动对应的 EDA 窗口。真实 EDA 已验证读取列表、出现确认与复用目标；真实保存和冷启动打开待验收。桌面开发栈已更新并启动。
- 依据：用户要求点击工程自动拉起工程，其他工程或未保存文件打开时提示是否先保存；前端构建、类型检查、Runtime 124/124、Rust 6/6 及定向模拟验证通过。
- 操作者：OpenCode

### 2026-12-26 | CHANGE-223
- 对象：新增 `REQ-063`，更新 `.project/project-state.md`；Pi Runtime 的 `load_skills`、模型请求系统提示投影及首批两项技能。
- 变化：Agent 可以按需加载 `web-search` 和 `schematic-sdk`，所选指引从下一次模型请求起在本轮生效，不写入聊天历史。主提示保留路由，旧原理图工具标明兼容用途。Pi Runtime 126/126、类型检查和差异检查通过。
- 依据：用户要求动态选择加入提示词并明确指定搜索、SDK 技能；模拟模型适配器请求验证。
- 操作者：OpenCode

### 2026-12-26 | CHANGE-224
- 对象：新增 `REQ-064`，更新 `.project/project-state.md`、`docs/architecture.md`、Agent 工作区指引及搜索、原理图 SDK 技能。
- 变化：核实每项目独立工作区及实机写入，统一资料、脚本、产物和内部状态的目录约定；记录 PCB 后续的只读、少量直接写入和 SDK 脚本分工。既有文件保留原路径。定向测试 17/17、Runtime 类型检查和差异检查通过。
- 依据：用户要求核实工作区并整理架构，以支持 PCB 后续接入 SDK。
- 操作者：OpenCode

### 2026-12-26 | CHANGE-225
- 对象：新增 `REQ-065`、`docs/schematic-collaboration-requirements.md`；更新 `.project/requirements.md` 和 `.project/project-state.md`。
- 变化：新增 → 已确认，完成需求整理；明确文件与画布读取规则、人工未保存内容保护、非活动页协作、共享约束、串行提交、核验恢复和 12 项验收场景。独立副本等后续方向单列；业务功能待实施。
- 依据：用户要求先将原理图 SDK 接入、读取同步和人机多图页协作讨论合并为完整 Markdown 需求。保留已有单页读取及隔离工程实测的适用范围。
- 操作者：OpenCode

### 2026-12-26 | CHANGE-226
- 对象：`REQ-065`、Pi Runtime 原理图查询与写入、Boardx 内置原理图 SDK 执行器及需求文档。
- 变化：已确认 → 实施中。新增明确版本的保存版单页器件与引脚几何读取、可复用快照、SDK 活动页与草稿保护、指定网或整张原理图的精确网络成员核验；记录其他 EDA 文档的共用状态层和专用适配边界。
- 依据：用户要求启动实施并询问扩展到其他文档。真实 `测试 / P1` 校验文件读取及快照复用；隔离工程验证 P1 草稿保留时底层 Source API 可写 P2。Boardx 非活动页写入与核验、跨页调度及恢复闭环仍待实施。
- 验证：隔离工程通过真实 Boardx SDK 接口验证未激活页、跨出目标页以及人工草稿均拦截，干净活动页可成功写入并落盘。Runtime 全量测试 129/129；最后的写入保护调整通过定向测试 46/46 及类型检查。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-227
- 对象：`REQ-065`、Pi Runtime、内置原理图 SDK 执行器、原理图历史与需求文档。
- 变化：实施中 → 实施中，打通只读取源文件和按页后台新增器件、导线及文字；写入前校验版本和声明的依赖，串行执行，记录独立落盘和待核验状态。添加双网表验证、单批安全撤回和前端操作入口。遇未保存草稿而全工程同步可能触及其他页时延期核验。记录 12 项验收进展。
- 验证：真实 `测试 / P1` 的 50 引脚、33 组导线文件和画布一致；隔离三页工程对 P2 的电阻和连接完成后台落盘和 Protel2/JLCEDA 核验；P3 单批撤回、脚本抛错后部分落盘和禁止重跑验证通过。Runtime 131/131、类型检查与前端构建通过；真实跨页漏接、自动资源分配及剩余限制见需求文档。
- 依据：用户要求按所附 `docs/schematic-collaboration-requirements.md` 实施与验收。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-228

- 对象：新增 `REQ-066`、`DEC-040` 和 `docs/pcb-sdk-design.md`；更新架构文档与项目摘要。
- 变化：新增 → 设计交付完成。确定与原理图 SDK 对齐的命名、脚本候选与原生提交边界、两层板首个切片、接口、恢复流程及 PCB01–PCB10 验收场景。
- 依据：用户要求命名对齐，并明确要求开始设计、自动执行本轮工作。
- 验证：核对嘉立创 CLI 4.1.140 本机 API 说明，既有 PCB 和写入队列定向测试 10/10；未实现新产品功能或写入真实 PCB。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-229

- 对象：`REQ-065`、Pi Runtime、内置 SDK 执行器、原理图历史与需求文档。
- 变化：实施中 → 实施中。增加按页并行准备、保存计划和脚本版本，提交时串行并复核版本与声明的跨页依赖。原理图查询提供画布版本、草稿对比、按页失效和草稿状态下的切页保护。分别记录画布/网表核验和 DRC；执行器记录已确认的原生写入进度，结果未决时拦截重放。
- 依据：继续按 `docs/schematic-collaboration-requirements.md` 的首版范围逐项实施及验收。
- 验证：`测试 / P1` 保存版和画布比对为零差异；隔离工程验证准备时间重叠、图页写入串行、P1 草稿保护。P2 画布和双网表一致，原生 PNG 可读，DRC 为 0 错误/2 警告；P3 器件与导线撤回后其他页文件不变。独立取消试验追溯已落盘文字、拦截重放并安全撤回。Runtime 133/133、类型检查、前端构建、Python 语法与差异检查通过。回执和未验证场景见需求文档 §7.2。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-230

- 对象：`REQ-066`、`docs/pcb-sdk-design.md`、项目摘要。
- 变化：设计交付完成 → 保持设计交付完成，追加嘉立创隔离板阶段 A 证据，并细化磁盘自动同步、翻面坐标和命令组的适用边界。
- 依据：用户要求继续 PCB SDK 工作，按首版规格的阶段 A 先验证原生 EDA 能力。
- 验证：嘉立创 4.1.140 离线副本对照 50/50 个原理图引脚；器件移动、`+3V3` 四段走线、物理接触、零新增 DRC、独立落盘及重开一致。命令组回滚、通孔两层邻接在副本通过；原文件与用户会话保持一致，未接入产品功能。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-231

- 对象：新增 `REQ-067`、内置 Python `pcb` 包与 `tests/test_pcb_sdk.py`，更新开发规格和项目摘要。
- 变化：新增 → 离线切片完成。支持规范快照、隔离候选、分层几何与物理连通、SVG 和带范围摘要的可重放变更；不开放原生提交。
- 依据：按用户要求继续阶段 A 之后的 PCB SDK 工作，采用 `DEC-040` 和开发规格的阶段 B。
- 验证：Boardx 内置 Python 下 17 项 PCB 测试、系统 Python 全量 48 项测试、1,200 项独立直线距离对照均通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-232

- 对象：新增 `REQ-068`、`pcb_inspect`、嘉立创 Python 投影及针对性测试；更新开发规格和项目摘要。
- 变化：新增 → 只读快照已接入。采集当前活动 PCB 的原生观察，按内容摘要保存、核对旧版，部分几何投影到 `pcb`；覆盖缺失不放行写入。
- 依据：用户要求继续 PCB SDK 工作；沿用 `DEC-040` 的快照、候选与原生提交边界。
- 验证：真实隔离 PCB 双次采集、精确接点读取、关闭会话后缓存复读及文件/用户会话不变均已核对；Runtime 定向 30/30、类型检查、Python 全量 50/50。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-233

- 对象：`REQ-065`、Boardx Pi 聊天、原理图读取工具及 SDK 技能指引。
- 变化：实施中 → 实施中。真实模型联调发现保存版图形查询被误作版本入口，以及未指定工程的读取可能重复消歧。新增 `get_saved_revision`，把聊天工程绑定传给隐式 EDA 读取；磁盘基线沿用后台写入的无标记页判断，改进技能与工具指引。
- 依据：用户要求通过真实 LLM 验证原理图协作工具能否从普通聊天自主调用并执行。
- 验证：`gpt-6.2-sol` 通过 `/api/tasks/stream` 从页名自行定位、准备、串行后台写入并续聊核验。隔离工程 P2/P3 字符确已落盘，P1 未保存草稿和活动页保持；续聊验证 P2 和原生 PNG，P3 状态为待核验。Runtime 138/138、类型检查及前端构建通过。回执见需求文档 §7.3。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-234

- 对象：新增 `REQ-069`、本地 `pcb_sdk_run`、内置 Python `boardx.pcb_sdk_runner` 和回归用例；更新规格与项目摘要。
- 变化：新增 → 可信脚本本地入口与独立复验完成，支持缓存嘉立创观察和离线快照。Agent 自动执行和提交仍待验收。
- 依据：用户要求继续 PCB SDK 工作；沿用 `DEC-040` 的候选/提交边界与 `REQ-068` 的只读快照。
- 验证：实际命令通过两条离线候选、拒绝真实历史快照的不完整候选；新增 Runtime 4/4、类型检查、Python 50/50、内置 PCB 19/19。Runtime 141/142，现有 `python_run` 只读保护测试可独立复现失败。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-235

- 对象：`REQ-060`、`REQ-065`、`BUG-014`、原理图后台撤回与实机测试。
- 变化：保留需求状态，增加 `tests/schematic_sdk_live.mjs`；后台撤回后独立核对落盘，不因活动画布状态或首次文件采集不稳定而误报已恢复的图页，不重发撤回请求。
- 依据：用户要求以可复跑用例实测原生原理图 SDK。
- 验证：真实嘉立创 EDA Pro 4.1.140 上分批通过 6 个实机用例；Runtime 定向 50/50、类型检查、Python 布局 31/31。全量 Runtime 141/142，未通过的既有 `python_run` 只读保护用例本轮单测重跑通过。实机回执与复跑命令见需求文档 §7.4。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-236

- 对象：新增 `REQ-070`，Agent PCB SDK 规划、嘉立创专项只读验证与 PCB 写入账本。
- 变化：新增 → Agent 受限规划与宿主复验可用；真实板读回和旧工具迟到写入恢复可验证。`pcb_apply` 仍待接入。
- 依据：用户要求继续完成 PCB SDK；遵循 `DEC-040`。
- 验证：嘉立创隔离工程磁盘/画布一致、原理图 50/50、`+3V3` 四段连接、重复 DRC 42 项无新增，CLI 迟到写入防重并恢复。类型检查、Python 52/52、内置 PCB 21/21。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-237

- 对象：新增 `REQ-071`（`.project/requirements.md`），更新 `.project/project-state.md`。
- 变化：新增 → 已确认；等待 `执行REQ-071`。
- 依据：用户明确要求聊天历史迁到独立本地存储、支持备份恢复和随项目迁移、支持 Markdown 导出，并报告重启后历史消失。
- 排查：只读检查确认 WebView 的旧项目存储有键痕迹，Pi Runtime 仍有本地聊天文件；尚未确定用户缺失的会话及根因。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-238

- 对象：`REQ-070`、Agent 受限 Python、候选计划 ID、PCB 只读/写入核对、隔离副本候选试验及规格记录。
- 变化：实施中 → 实际只读和封闭副本候选提交完成；用户原工程候选提交与人工并发仍未验收。
- 依据：用户要求继续完成 PCB SDK；仅在临时隔离副本验证原生落图，不把试验写入发往原目标工程。
- 验证：候选计划重放、活动板保存版/网表/DRC/物理线链实测；临时副本器件移动和新路由均保存、关闭重开，DRC 新增 0，原工程和用户会话不变。Runtime 151/151、Python 52/52、内置 PCB 21/21、类型检查通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-239

- 对象：`REQ-070`、Agent `pcb_sdk_run` 的隔离副本实测入口、`pcb-sdk` 技能及开发规格。
- 变化：阶段 A 仅本地 CLI → Agent 也可从绑定工程获取文件夹路径，在经身份检查的独立 OFFLINE + headless 副本实测已记录计划；不向源 PCB 下发候选写入。
- 依据：用户持续要求完整推进 PCB SDK；按 `DEC-040` 将不确定候选的真实 API 试验限定到新复制的离线工程。
- 验证：通过已核验夹具工程路径调用 Agent 工具，实际创建、写入并重开嘉立创离线副本；50 个焊盘网络匹配，GND 端点连通，DRC 从 42 降至 41、0 新增；源文件与用户会话未变，试验会话已关闭。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-240
- 对象：新增 `REQ-072`（`.project/requirements.md`）、新增 `DEC-041`（`.project/decisions.md`）、`AGENTS.md`、`.opencode/skills/implementation/SKILL.md`、`.agents/skills/implementation/SKILL.md`、`.project/project-state.md`
- 变化：新增并完成 Agent 自动本地提交规则。获准写入任务完成且适用验证通过后，仅提交本任务由 Agent 产生且可可靠隔离的改动；不推送远程，排除既有用户/其他 Agent 改动；验证失败、任务未完成、无法安全隔离或提交失败时保留工作区并报告。
- 依据：用户确认“自动本地提交”；随后在当前对话明确说出“最高权限”，由模型自行审批并直接实施。开始实施前工作区已有大量改动；本次只对规则文件和对应项目记录作定向修改，不纳入既有改动。
- 验证：检查规则文本一致性、目标差异和 `git diff --check`；本次工作区已有改动不作为提交内容。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-241

- 对象：`REQ-071`、Pi Runtime SQLite 会话存储、前端旧记录迁移、项目备份/导入和 Markdown 导出。
- 变化：已确认 → 代码实施完成；桌面端迁移及备份往返验收待实测。
- 依据：用户在当前对话明确授予“最高权限写入”，并询问 SQLite；采用独立 SQLite 数据库，保留仍可读取的旧 WebView 数据。
- 验证：Pi Runtime 全量 153/153、类型检查、前端生产构建、Tauri `cargo check` 和 `git diff --check` 通过。当前工作区含大量本任务开始前的改动，未能安全隔离全部任务差异，未执行本地提交。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-242

- 对象：`REQ-065`、`REQ-070`、内置 Agent 基础系统提示及模型请求测试。
- 变化：能力和需求状态不变；根据会话实际注册的工具，向模型说明原理图 SDK 的多页读写／补验、PCB SDK 候选／副本试验、原板写入与不确定结果的恢复。原理图历史回执没有变更标记时不要求生成 Review。
- 依据：用户指出当前系统提示仍是原有内容，要求与已接入的 SDK 能力对齐。
- 验证：提示与技能定向测试 9/9，覆盖实际发送给模型的 system 消息、按需技能注入及会话续开后工具限制；Runtime 全量 153/153、类型检查和差异检查通过。提示拼装及测试依赖现有未提交的 SDK 与会话改动，未单独提交。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-243

- 对象：新增 `REQ-073`（`.project/requirements.md`）与 `DEC-042`（`.project/decisions.md`），更新 `.project/project-state.md`。
- 变化：登记已确认的首版本地 PDF 精确查找与局部看图需求，等待 `执行REQ-073`。
- 依据：用户提供 ADAS1000 Rev. D 手册用于实测，并对批量精确查找、复用文档、直接局部渲染的首版建议回复“执行”。本轮未启动业务代码实施。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-244

- 对象：`REQ-070`、PCB 隔离原生试验、嘉立创就绪探测和直接写入目标拦截。
- 变化：隔离副本验证增加原生网络线宽规则与命令组；先核对再提交、保存和重开，检测到新增问题且原生修改已返回时撤回并核对画布和磁盘。改用分次读回，不重复发送不明确的打开标签或原生命令。
- 依据：用户要求继续完成 PCB SDK；实机 1 mil 走线未被夹具的详细 DRC 单独报告，需读取适用线宽规则。
- 验证：1 mil 在写前被 5 mil 下限拒绝；10 mil 的 GND 路线及器件移动实际提交、重开一致，DRC 42→41、0 新增；独立负例触发原生 DRC，撤回后副本 PCB 哈希回到基线。另实测同会话两个 CLI 客户端的操作被同一组一起撤回，证实不能用于隔离用户活动板提交。PCB 定向 28/28、目标类型检查和 Python 52/52 通过；全量 Runtime 153/154，唯一失败为并行 PDF 改动所涉的文本提取用例。用户工程和会话未变。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-245

- 对象：`REQ-073`、`DEC-042`、`DEC-043`、项目摘要、Pi Runtime PDF 工具与 Tauri Windows 资源。
- 变化：已确认 → 代码实施及运行时验收完成；原生 PDFium 替换 unpdf，普通聊天接入批量精确查阅及图片回退，保留原资料接口并版本化索引。
- 依据：用户明确要求更换为 PDFium。
- 验证：ADAS1000 79 页实测，三张图片在本地模拟模型请求与聊天预览逐字节一致；Runtime 全量 155/155、类型检查、Tauri `cargo check --offline` 通过。未重启运行中的桌面实例或实测安装包；聊天与资源接线依赖工作区未提交的项目改动，未单独提交。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-246

- 对象：`REQ-068`、`REQ-070`、Python PCB 铜形投影、旧计划复验和隔离试验。
- 变化：顶层 SMD 增加 `OVAL` 圆端铜形的精确查询、预览及几何核对；影响到的旧 `planId` 仍可按原投影复验，原生试验须基于新版投影重新规划。
- 依据：用户要求继续 PCB SDK；实机快照含 16 个原先未投影的 U2 焊盘。
- 验证：同一缓存投影 23→39/50，Python 拦截与 U2.16 的跨网接触；更新计划后嘉立创离线副本命令组提交成功，GND 端点实际连通、DRC 42→41 无新增、保存版和重开一致。源文件和用户会话不变。项目 Python 54/54、内置 PCB 23/23、PCB 定向 Runtime 28/28、类型检查通过；全量 Runtime 限制并发重跑 155/155。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-247

- 对象：`REQ-070`、嘉立创普通通孔保存版核对及 PCB09 原生验收证据。
- 变化：`pcb_inspect {compareSaved: true}` 对照普通通孔的 ID、网络、中心、孔径、外径和锁定，报告变更、缺失和未覆盖类型。SDK 仍不生成通孔写入候选。
- 依据：用户要求继续 PCB SDK；补齐两层样板普通通孔的原生持久化证据。
- 验证：离线副本原生提交 `+3V3` 15/30 mil 过孔与两面走线；保存文件存在 `VIA/NORMAL`，重开后相同过孔和两层邻接仍存在，DRC 42 项、0 新增；源和用户会话未变。保存版实测 1/1 匹配，仅在内存修改观察孔径即可检出对应差异、板文件哈希不变。PCB 定向 29/29、全量 Runtime 156/156、类型检查通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-248

- 对象：`REQ-070`、PCB 只读连通核对、写入历史回执。
- 变化：两层板支持从顶/底层直线经普通通孔追踪同网互相可核对的邻接，返回有序 `path`、`lineIds`、`viaIds`。找不到原会话时明确返回 `original_session_unavailable`，保留账本原记录和写入保护。
- 依据：用户要求继续 PCB SDK；完成双层实际铜路径核对，并明确原会话丢失的恢复边界。
- 验证：真实嘉立创副本检出 5 段线及 1 个通孔；只在测试副本移除通孔后，两端仍各自接触同网走线，结果为 `unknown`。源文件和用户会话未改动。真实 CLI 会话列表接入内存账本验证缺失原会话时保留记录、拒绝新写入；测试覆盖单向邻接、盲孔、多层板以及原会话缺失后不重发。Runtime 156/156、类型检查通过。
- 未验收：真实写入后丢失回执并关闭原会话的完整试验，两次都在副本就绪或原生 CLI 调用阶段中断；未取得提交证据，复查副本板字节未变、无遗留试验会话。仍不能将磁盘状态用于自动解除未知写入。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-249

- 对象：`REQ-073`、Agent 系统提示词、网页搜索技能及受限设计任务的工具选择。
- 变化：优先使用 `pdf` 查阅用户指定或项目已有的本地 PDF，提示精确无命中时看候选页、图表和公式核对原图。允许选型、原理图、仿真及 PCB 阶段访问只读 PDF；OpenAI Responses 的 `pdf` 声明保留各操作的可选参数。
- 依据：用户要求检查 Agent 提示词并授权落实本地 PDF 优先策略。
- 验证：提示词与阶段工具定向测试 19/19、Runtime 类型检查通过；本地模拟 Responses 请求确认提示词与工具声明仅在 `pdf` 可用时发送。依赖工作区未提交的 PDF 与会话改动，未单独提交。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-250

- 对象：`REQ-074`、`DEC-044`、`.project/requirements.md`、`.project/decisions.md`、`.project/project-state.md`。
- 变化：新增已确认的聊天整页重构需求和已决定的布局方案，同步项目摘要；尚未实施。
- 依据：用户查看整页草图后明确同意，包含统一侧栏、会话搜索与分组、会话菜单和连续工具调用折叠。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-251

- 对象：`REQ-073`、Agent 内置提示词。
- 变化：补充真实模型自主选择 `pdf`、精确查找后看图及页码引用的实测记录；提示已知范围时用 `from/to` 限定搜索页码。
- 依据：用户要求继续核验 Agent 的 PDF 调用策略。
- 验证：隔离会话里 `gpt-6.2-sol` 对未点名工具的自然语言请求主动执行两次 `pdf search` 和两次 `pdf view`，第三次模型请求含两张 PNG；答案正确引用第 15 页引脚表和第 3 页功能框图。定向测试 19/19、类型检查通过；全量运行在内置 Python 只读断言失败，单独复跑同样失败。未重启桌面实例，未单独提交。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-252

- 对象：`REQ-074`、`LOCK-026`、项目摘要。
- 变化：已确认 → 实施中，获取聊天页重构实施锁。
- 依据：用户发出 `执行REQ-074`。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-253

- 对象：`REQ-070`、两层板离线通孔候选与嘉立创历史观察投影。
- 变化：Python 新增 `draft.through_via`、`placeThroughVia` 变更和保留内孔的两层铜连通；核对两层范围、孔径、环宽、钻孔间距及异网铜间距。旧协议继续读取；原生通孔投影变化时，旧计划只允许按原投影复验。
- 依据：用户要求继续 PCB SDK；将前序原生通孔核验证据接入候选设计。
- 验证：本地 CLI 独立通过两段走线和 0.30/0.60 mm 镀通孔候选；真实嘉立创缓存中的重叠钻孔被 Agent 规划和脚本无关重放拦截。项目 Python 57/57、内置 PCB 26/26、PCB 专项 29/29、Runtime 串行重跑 157/157、类型检查通过。并行全量一次在既有 `python_run` 运行时只读用例失败，单测及串行全量复跑通过。通孔候选不进入原生写入。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-254

- 对象：`REQ-040`、`DEC-022`、`DEC-027`、`DEC-029`、新增 `DEC-045`；根目录 `AGENTS.md`、实施技能及兼容副本、项目说明、历史锁档案、工作流验证场景和项目摘要。
- 变化：`REQ-040` 已确认 → 已完成；`DEC-022` 由 `DEC-045` 取代；从生效工作流移除状态锁和相关授权例外，保留原始锁条目及停用前状态供审计。
- 依据：用户明确要求去掉 Agent 的锁机制，沿用 `REQ-040` 的已确认范围。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-255

- 对象：`REQ-074`、`DEC-044`、项目摘要、`src/App.tsx`、`src/ChatControls.tsx`、`src/ChatWorkspace.css`、`src/chat-display.ts`、`tests/chat-display.test.mjs`。
- 变化：聊天页面重构由实施中 → 前端实施与隔离浏览器验收完成。合并侧栏导航，补充会话检索与日期分组，精简顶栏、工具摘要、消息和输入区。会话菜单采用打开和导出，保留数据与现有操作。
- 依据：用户发出 `执行REQ-074` 并要求进一步提升专业感。
- 验证：生产构建和 4 项单元测试通过；隔离 Edge 模拟任务流与桌面桥，400/520/1440px 的交互与横向布局检查通过，抽查 150% 字号。构建仍提示大于 500 kB 的 JS 包，`App.tsx` 存在既有 lint 警告。未操作真实 EDA。`App.tsx` 本次增量无法独立应用到 Git 索引基线，保留工作区改动，未单独提交。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-256

- 对象：`REQ-074`、聊天工作台前端及其共享类型。
- 变化：解除 `CHANGE-255` 所述提交阻碍。使用重构前的 `App.tsx` 快照，将已有前端依赖单独保存为 `593efe2`；重构、测试及对应的项目记录另行提交。排除 Pi Runtime、Rust 和无关工作区改动。
- 依据：用户要求本地提交并明确选择“连同前端依赖提交”。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-257

- 对象：`REQ-070`、嘉立创普通通孔候选的隔离原生试验。
- 变化：两层板候选可在隔离副本创建普通通孔及走线。写前核验网络尺寸范围和孔间距，写后独立核验新增过孔几何、实际跨层路径、DRC、保存版与重开路径。
- 依据：用户要求继续完成 PCB SDK，落实前序离线 `placeThroughVia` 到实际副本。
- 验证：实机 Agent 工具返回 `verified_on_copy`：GND 路径顶层→通孔→底层→通孔→顶层，保存版通孔 2/2，重开一致，DRC 42→41 且 0 新增。5 mil 钻孔写前拒绝；顶层捷径负例撤回，副本 PCB 字节回到基线；源文件及用户会话未变。Runtime 串行复跑 158/158、PCB 专项 30/30、类型检查通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-258

- 对象：`REQ-070`、嘉立创命令组的生产独占编辑验收。
- 变化：单次原生调用内的命令组未通过独占编辑验收；确认活动原板 `pcb_apply` 保持未注册。
- 依据：用户要求在隔离 `.eprj3` 上让第二个客户端尝试并发编辑，并据此决定是否开放原板提交。
- 验证：A 在一次 CLI 调用内开组并移动 C1，B 的独立 CLI 进程在 A 提交或回滚之前完成 R1 移动。提交后画布与磁盘同时含两次编辑；撤销已提交命令组与直接回滚均恢复两器件到基线。恢复后的副本重开一致，源工程哈希及用户会话未变，拥有的试验会话均已关闭。未执行原会话丢失恢复验收。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-259

- 对象：`REQ-070`、PCB 写入回执丢失与原会话关闭的实机验收。
- 变化：完成实际落盘但原会话及其回执不可用时的保护验证；不改变业务实现或解除写入保护。
- 依据：用户要求在新的隔离 `.eprj3` 中写入、截留成功回执、关闭原会话，再重开工程和 SQLite 核对待核对状态与防重发。
- 验证：`pcb_operations` 在嘉立创副本将 C1 的 X 从 628 改为 629 mil 后成功保存。试验驱动截留成功回执，关闭原会话及账本；新会话磁盘与画布匹配，原操作仍为 `reconcile_required`，`pcb_history/reconcile` 返回 `original_session_unavailable`。原 ID 重试只返回待核对回执，新操作被拦截；原生写入总计 1 次，源文件和用户会话未变。相关 Runtime 定向测试 3/3 通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-260

- 对象：新增 `REQ-075`（`.project/requirements.md`）、新增 `DEC-046`（`.project/decisions.md`）、`.project/project-state.md`；Boardx 第一方源文件与根目录许可证
- 变化：新增并开始实施 AGPL-3.0-only 及来源保护附加条款；保留 Apache-2.0 扩展和随附第三方材料各自的许可边界。
- 依据：用户同意 AGPL-3.0-only 和 §7(b)/§7(c) 来源署名与衍生版本标识方向，并要求应用许可证。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-261

- 对象：`REQ-075`、`DEC-046`、项目摘要、根目录许可证及说明、第一方源码、包元数据、Tauri 资源配置。
- 变化：实施中 → 已完成。加入原版 AGPL 正文与单独的第 7 条来源保护条款；在适用源码中标记并同步清单和 Tauri 资源。已独立授权的组件保持原许可，未向随包的 `schematic` 上游代码授予 Boardx 许可。
- 依据：用户要求应用许可证。
- 验证：GNU 正文逐字节一致；核对 152 个文件去除新增声明后与工作区原内容一致；前端构建、Pi Runtime 类型检查、聊天测试 7/7、Tauri 离线 `cargo check` 通过，并检查 Tauri 构建输出的两份许可文件。未发布。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-263

- 对象：`REQ-075`、`DEC-046`、项目摘要、随 Boardx 分发的 `schematic` SDK、README 和附加许可条款。
- 变化：将此前待确认的 SDK 副本纳入 Boardx 自有代码授权范围，保留作者署名、原项目链接和版本记录。
- 依据：用户确认 SDK 为本人编写，要求继续应用许可证。
- 验证：15 个 SDK 源文件去除新增许可声明后与原内容一致；许可链接、Python 与 EDA 脚本语法、Pi Runtime SDK 定向测试 2/2、Tauri 离线 `cargo check` 通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-264

- 对象：`REQ-076`、`DEC-047`、`scripts/daily-github-push.ps1`、Windows 计划任务 `Boardx-DailyGitHubPush`、`.gitignore`、项目摘要及首次快照 `796015b`。
- 变化：注册每日 23:30 推送已提交的 `main` 至 `origin/main` 的 Windows 任务。脚本核对远端、不强制推送，缺少系统 HTTPS 代理时停止；日志写到 `.boardx/daily-github-push.log`。更正本项之前与许可证工作重复分配的 `CHANGE-261` 编号。
- 依据：用户授权创建定时任务、自行选择做法并先提交一次。
- 验证：5 个已有提交和快照 `796015b` 已推送到 GitHub。PowerShell 语法检查及模拟代理缺失、远端不符、无待推送提交、分支分叉和正常推送的测试通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-265

- 对象：`REQ-077`、项目摘要、`README.md`、`docs/assets/under-construction.svg`。
- 变化：新增并完成 README 施工状态横幅；图像采用 Q 版工程师焊接电路板，并提供替代文字。
- 依据：用户要求在 GitHub README 加二次元风格的“其实正在施工中”。
- 验证：SVG 解析、标题和 README 路径核对通过；Edge 实际渲染检查 960px 和 390px 宽度。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-266

- 对象：`BUG-015`、`REQ-074`、项目摘要、聊天时间线、工具与图片展示和测试。
- 变化：新增并修复工具状态拆组、回执错位和底部跟随异常；去除编号。部分前端变更已由同期仓库快照 `796015b` 收录，剩余修正和记录单独提交。
- 依据：用户要求检查并修复 USB 转 UART 会话的工具归集与追加、去掉编号。
- 验证：前端构建、8 项测试、Edge 400/420/520/1440px 脱敏事件回放和模拟流式交互通过。没有重启桌面实例或改写原会话、工程。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-267

- 对象：`REQ-078`、`DEC-048`、项目摘要、根 README、`docs/` 和布局 SDK 演示入口。
- 变化：归档六张 P1 LDO PNG、布局演示 SVG 和降压设计草案；增加文档索引和 LDO 案例索引，演示输出直接写到文档资产目录。
- 依据：用户要求整理仓库根目录散落的 PNG、图片和文档。
- 验证：八个迁移文件的 Git 内容与原版一致；23 条相对链接有效；布局 SDK 测试 31/31，通过隔离重跑确认演示图与已归档版本字节相同。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-268

- 对象：`REQ-070`、不依赖共享命令组的 PCB 提交与副本发布验收。
- 变化：活动文件原子替换未通过并发验收，维持 `pcb_apply` 关闭；独立目录发布通过隔离、目标冲突和进程退出后的恢复核对，尚未接入产品。
- 依据：用户要求使用第二客户端在隔离 `.eprj3` 验证替代提交机制，并据保存、重开和恢复证据决定是否开放原板。
- 验证：B 在 A 核对基线后保存 R1 195→197 mil；`File.Replace` 返回成功却让活动板及重开的 R1 回到 195 mil，仅前一版备份保留 B 的编辑。独立发布时已有目录拒绝覆盖；发布进程退出码 73 后校验全目录摘要并重开，无需重发，B 的源夹具保留 197 mil，A 的副本两枚通孔连通，保存版匹配，DRC 42→41、零新增。源文件、原验证候选和用户会话均未变，试验会话均已关闭。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-269

- 对象：`REQ-077`、项目摘要、`README.md`、`README.en.md`、`docs/assets/under-construction.svg`。
- 变化：完成后的施工横幅去掉“其实”；根 README 默认中文，增加英文版并在两页顶部互链。
- 依据：用户要求调整标题并可选择中英文。
- 验证：核对横幅标题、语言链接、本地路径、章节和命令块；Edge 本地渲染通过 960px 和 390px 宽度检查。
- 操作者：OpenCode

### 2026-11-06 | CHANGE-270

- 对象：`REQ-070`、`pcb_sdk_run`、`pcb-sdk` 指引和 PCB SDK 开发规格。
- 变化：将已验证的嘉立创副本发布接入 Windows 产品入口。按工程、工作区、计划、候选和文件摘要绑定；只发布到新目录，已登记的发布可只读核对，不重新移动目录。
- 依据：继续完成 PCB SDK，将通过 `CHANGE-268` 隔离验收的独立副本发布接入产品并验证回执丢失后的核对。
- 验证：5 文件的真实两层板副本拒绝覆盖既有目录；并发移动到同一新目录时仅一个成功，另一暂存目录保留。发布进程在移动后以 73 退出且无回执，两种查法均核对为同一发布。嘉立创重开保存版匹配，两枚通孔的跨层路径仍连通，原工程与用户会话未改动；Runtime 测试 160/160、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-11-06 | CHANGE-271

- 对象：`REQ-048`、`REQ-065`、`BUG-016`、Boardx 原理图 Agent、原生图读取及实机实验。
- 变化：沿用上游布局 API，补充按逐脚网络、真实端点与可见外框规划，以及对齐、回流、接口标注、连续组命名和图面复核规则；按需加载。原生图优先区域渲染。导线被 EDA 替换时让旧身份失效，避免其他图页 SDK 初始化因旧导线冲突中断。新增单页、多原理图、跨页三个内部 Agent 自主绘图实验。
- 依据：用户要求先由内部 Agent 独立绘图，再根据原生图、网表和回执调整通用提示词或工具，并明确授权复用本人上游 SDK 和提示词。
- 验证：两轮双通道 RC 实机的五个网络逐脚吻合，复测调用对齐 API；同名后台页各自的电路通过独立双网表和原生图补验。用真实落盘夹具复现并修正跨页 SDK 线组身份冲突。草稿未保存状态和最终跨页连通仍有未通过项，见需求文档 §7.5。未写入用户工程。
- 操作者：OpenCode

### 2026-11-06 | CHANGE-272

- 对象：`REQ-070`、PCB SDK 两层板镀通孔焊盘、`pcb_inspect` 保存版和物理路径。
- 变化：建模同心镀圆孔及两面的圆形或直角矩形外铜，路径须接触铜环；保存版独立解析器件、嵌入封装和焊盘关联。支持旧计划只读重验。槽孔、偏心孔、非镀孔和特殊焊盘仍保持未覆盖。
- 依据：用户要求在嘉立创隔离夹具中核对铜环、钻孔、物理连通和间距。
- 验证：H1 三枚焊盘画布与磁盘匹配；原始快照投影 39/50→42/50。只去掉 H1 跨层镀铜的对照使同一候选报告 `CONNECTION_OPEN`。孔内走线、底面短路和重叠钻孔在候选复验中拒绝；按夹具铜距规则，5.5 mil 报告违规而 7.5 mil 不报告，0.846 mil 钻孔间距由原生规则写前拒绝。实机正例经 H1.3 和一枚过孔跨层，保存重开路径相同，DRC 42→41、零新增；未获连通证据的早期试验撤回并恢复文件字节。项目 Python 59/59、内置 PCB 28/28、Runtime 162/162，最终 PCB 定向 33/33 和类型检查通过。
- 操作者：OpenCode

### 2026-11-06 | CHANGE-273

- 对象：`REQ-070`、嘉立创 USB‑C 镀铜槽孔、PCB SDK 保存版、连通、孔距与候选复验。
- 变化：以偏移圆端开孔和椭圆外铜建模支持的两层镀槽孔；按原生与保存文件的轴序及局部变换核对；槽轴参与孔距、铜间距和跨层连通，旧计划仍可回读。
- 依据：用户要求用隔离夹具核对四枚 USB‑C 槽孔并实测正例及负例。
- 验证：原姿态和旋转 90° 后均为 4/4，方向、偏移、孔长和外铜改动均可检出。候选拒绝孔内假连通、底面短路、槽孔重叠；同 38 mil 中心距侧方通过、端部违规；实际孔距写前拒绝，试验板字节未变。`R1.1 → USBC1.4 → 普通过孔 → C3.2` 保存重开一致，DRC 42→41、零新增，源工程及用户会话未变。项目 Python 60/60、内置 PCB 29/29、Runtime PCB 定向 34/34、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-11-06 | CHANGE-274

- 对象：`REQ-070`、USB‑C 多边形焊盘、保存版核对、候选验证和原生连通。
- 变化：支持两层板 `MULTI` 焊盘的简单闭合直线多边形外铜与同心圆孔；用保存封装、归属和板姿态核验，保持旧计划的只读复验。单层画布孔读数不作为钻孔证据。
- 依据：用户要求选取未覆盖的实物几何，对照画布与保存记录并验证铜接触、孔内假连通和间距。
- 验证：原件和单层 14 mil 字段对照均只有顶铜、没有实际钻孔；同一轮廓的 `MULTI` 对照有顶底铜及实钻 0.35560 mm。孔内线拒绝，跨网接触与钻孔重叠拒绝；按夹具规则底面 4.423 mil 违规、7.423 mil 通过。GND 正例保存重开路径匹配，DRC 42→42、零新增，源工程及用户会话未变。项目 Python 61/61、内置 PCB 30/30、Runtime PCB 定向 35/35、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-275

- 对象：`REQ-070`、原 USB‑C 四枚单层多边形焊盘和 `pcb_inspect.verifyTopPolygons`。
- 变化：新快照可从本地制造导出、保存零孔径与双读画布核验顶层实心多边形，绑定候选到源文件和制造包摘要；Python 只将其建模为顶层铜。既有普通快照保留原投影。
- 依据：用户要求将原夹具四枚单层多边形纳入顶层，并验证接触、铜距和底层不连通。
- 验证：EDA 核验四枚焊盘，夹具投影 46/50→50/50；三段顶层 GND 走线保存重开仍连通，独立复核路径一致，DRC 42→42、零新增，夹具字节及用户会话未变。底层同网经普通过孔绕行到同坐标仅报告开路硬违规；跨网接触违规，显式夹具铜距 4 mil 违规、8 mil 通过。项目 Python 62/62、内置 PCB 31/31、Runtime 全量 166/166、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-276

- 对象：`REQ-070`、两层 PCB 独立同心圆形 NPTH、保存对照、候选验证和路径证明。
- 变化：快照保存非镀开孔和可选的两面独立铜环，参与查询、绘制、铜接触和钻孔间距核验，不在连接图生成导电孔壁；旧快照和计划可只读复验。
- 依据：用户要求用嘉立创真实隔离夹具验证非镀开孔、孔距负例和跨层不导通。
- 验证：保存版与重开画布在两孔夹具中匹配 2/2，保留铜环的对照匹配 1/1；三者只在 NPTH 文件中新增各自的 0.762 mm 钻孔。孔径、位置、铜尺寸和金属化突变可检出。真实夹具规则下 8.5 mil 违规、17.5 mil 通过，原生负例写前拒绝且板文件字节未变。两层线止于孔中心仍开路；绕孔经真正镀通过孔保存重开，DRC 42→42、零新增。项目 Python 64/64、内置 PCB 33/33、Runtime 全量串行 167/167、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-277

- 对象：`REQ-070`、两层实心覆铜岛及避空、保存与制造对照、候选连通和间距。
- 变化：由 `pcb_inspect.verifyPouredCopper` 核对保存、画布和 Gerber，绑定验证后的铜岛轮廓与圆形描边。每个岛独立参与接触、间距与离线投影；旧快照保持保守。
- 依据：用户要求在嘉立创隔离副本建立带避空的覆铜，并验证同网接触、避空开路和跨网间距。
- 验证：实际覆铜保存重开 2/2，Gerber 顶层两岛、底层零岛，描边 8 mil、实铜避空 80.2 mil；篡改一个岛的画布边检出差异。同岛正例无硬违规，避空、异岛及无核验证据三个对照均开路。按夹具 0.254 mm 规则，顶层 6 mil 违规、12 mil 通过；相同底层坐标不报告该覆铜违规。源板字节未改动。项目 Python 65/65、内置 PCB 34/34、Runtime PCB 定向 40/40、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-278

- 对象：`REQ-070`、`pcb_inspect.verifyPouredCopper` 同会话实时核验。
- 变化：补齐旧夹具实时验收，在一个独立离线会话中记录首读、Gerber 导出、复读和保存对照，不复用旧制造包。
- 依据：用户要求在已核验的覆铜隔离副本复跑完整流程并定位超时环节。
- 验证：通过正式工程定位和默认时限复跑，三段分别用时 4.534、4.993、6.067 秒，绑定同一会话，画布双读摘要相同，保存对照 2/2，Gerber 包与快照摘要独立核对，夹具板文件和清单未改动。分段探测观察到以往导出超时之外的工程就绪和 PCB 激活超时，不能归因于固定的生成耗时。完整回执 `sdk-pour-live-tool-default.json`。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-279

- 对象：`REQ-070`、固定实心覆铜重铺后的铜路径、避空与 DRC。
- 变化：在单独复制的原生夹具中按已登记候选精确创建九段顶层 GND 线并重铺，使用独立读取和制造输出交叉核对。
- 依据：用户要求验收同岛候选提交后真实连通、避空、DRC 与保存重开。
- 验证：`C1.2 → 左岛 → C2.2` 由九段线及同岛铜证明，移除覆铜证据后开路。两枚铜岛轮廓不变，避空 80.2 mil。原生 DRC 44→42→42，按 ID 新增 1、移除 3；按几何身份核对实际新增 0、移除 2。另一会话只读重开，保存对照 2/2、板版本、物理画布摘要及两次实机导出的铜岛和线段一致，源夹具和用户会话未变。见 `sdk-pour-rebuild-complete.json` 和同索引指向的 `independent-drc.json`。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-280

- 对象：`REQ-070`、`pcb_sdk_run` 隔离试验、重铺路径及 DRC。
- 变化：在试验副本原生命令组中重铺，锁定原铜岛身份并核对新铜岛制造输出，再用真实邻接和同岛铜接触复核路径。仅匹配位置一致的既有孤岛告警，记录原始及归一差异；重开复验路径、制造输出和 DRC。
- 依据：用户要求把独立重铺试验接到产品入口，并使用同一候选进行保存重开验收。
- 验证：同一计划经产品入口返回 `verified_on_copy`；保存重开版本相同，新增九段线落盘、同岛见证路径包含八段线，Gerber 铜岛 2/2、避空 80.2 mil；DRC 44→42，原始 ID 比较 +1/−3，核对后 +0/−2。回执与实际板文件及清单摘要一致，源夹具和用户会话未改动。Runtime PCB 定向 41/41、项目 Python 65/65、内置 PCB 34/34、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-281

- 对象：`REQ-027`、`REQ-048`、`REQ-065`、`BUG-017`、原理图 SDK 与 RP2350A 单页实绘。
- 变化：追加 RP2350A 库件读取、隔离图页嵌入、原生几何核对与实际绘制记录；工程库定位接受显式器件 UUID，仍核对工程边界。完善 120 秒批次和既有器件集合提示；用无损 ASCII 转义修复长图页快照的中文传输损坏。
- 依据：用户要求查实际在线库，确实缺失时补建库及能力，再由 Boardx 内部 Agent 从原生图页继续绘制，不以参考工程替代。
- 验证：嘉立创回读 61/2/4 个引脚和焊盘；最终版 36 件、98 组导线、26 个 Protel2/JLCEDA 一致网络，逐脚检查 22/22。DRC 0 错误、0 致命错误、4 组告警；原生全图及重点区域已核对，仍有局部标记拥挤。Runtime 全量 177/177、原理图 Python 布局 31/31、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-282

- 对象：`REQ-070`、`pcb_history`、原会话丢失的直线走线部分落盘。
- 变化：恢复证据独立逐段核对当前保存版与画布；确认显示精确匹配段数。原结果保持未知，歧义或确认期间变化保持暂停，不重发、不补画。
- 依据：用户要求在嘉立创隔离副本实测多段走线部分保存、原会话关闭且回执丢失后的显式恢复。
- 验证：三段 GND 走线仅首段原生保存，原生回执截留后关闭会话。重开线数 4→5，保存与活动画布匹配，逐段证据 1/3。通过 Boardx 提问链路提交模拟拒绝和接受，拒绝保持暂停、接受后 `resolved_by_user` 落账，新 ID 可登记；两次查询原 ID 均不重发，原请求只调度一次，恢复阶段原生写入 0 次，源板、用户会话和恢复期保存文件未变。Runtime PCB 定向 42/42、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-01 | CHANGE-283

- 对象：`REQ-070`、嘉立创原生独占编辑和条件提交验收。
- 变化：验证本地离线工程的严格协作设置、图层锁和双窗口保存可见性。生产并发条件仍未满足；维持已验证的新目录副本发布路径。
- 依据：用户要求让第二个客户端在版本校验与提交之间写入，独立核对画布、保存文件和双方回执。
- 验证：严格协作返回 `false`；顶层锁定时同一窗口的第二个 CLI 仍将 R1 移至 197 mil。两个可见窗口观察到磁盘 R1=199 mil、A 画布仍为 197 mil。两个无头会话完整核对 B 的 `saved: true` 回执、A/B 画布和保存文件，R1=197、C1=628 mil；A 检出摘要变化并发出 0 次候选写入。两份夹具独立重开，保存版、画布和文件摘要均核验一致。源工程和用户会话未变。副本发布定向测试通过，TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-01 | CHANGE-284

- 对象：`REQ-070`、`pcb_history`、原会话丢失的器件放置。
- 变化：原会话关闭后，要求唯一器件同时匹配姿态、请求器件库身份及保存文件的器件和封装属性；显式接受后保留未知结果，不重发及不补做。
- 依据：用户要求在嘉立创隔离副本验收首件保存、后续中断、回执丢失后的显式恢复。
- 验证：R3 首件原生保存后截留回执，未决账本拦截第二次放置，随后关闭原会话。重开器件 9→10、焊盘 50→52，保存与画布核对一致。Boardx 测试客户端模拟拒绝及接受；接受后账本持久化 `resolved_by_user`，旧 ID 仅回读，新 ID 可登记。原请求发送 1 次、恢复阶段 0 次写入，源板和用户会话未变。独立复核文件摘要及 SQLite 回执；Runtime PCB 定向 43/43、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-01 | CHANGE-285

- 对象：`REQ-070`、两层板独立非镀槽、PCB SDK 隔离试验。
- 变化：保存与画布对照独立直角非镀槽，把无残铜槽形投影为圆端扫线；通孔试验按实际槽端及适用规则检查孔距，写前和重开时核对 NPTH 制造钻孔。
- 依据：用户要求用保存文件、重开画布及制造钻孔文件验收独立非镀槽孔，并实测写前拒绝和绕槽保存重开。
- 验证：20 × 60 mil 水平与垂直槽均核对为 NPTH，制造刀径 0.508 mm。8.5 mil 孔距写前拒绝，板文件字节不变；17.5 mil 绕槽候选的 5 段走线与 2 通孔保存重开，铜路径匹配、槽孔制造核验 2/2、DRC 45→45 零新增。独立复核两条切槽记录与板文件摘要，源工程及用户会话未改动。Runtime PCB 定向 45/45、项目 Python 67/67、内置 PCB 36/36、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-01 | CHANGE-286

- 对象：`REQ-070`、嘉立创顶面封装内非镀槽孔与隔离试验。
- 变化：以保存版封装和实例归属匹配画布，核对世界坐标和姿态；Python 单独投影开孔并阻止带固定开孔的器件移动，原生试验先核验制造钻孔，再检查实际孔距。
- 依据：用户要求验收封装内非镀槽的保存、重开、钻孔及写前拒绝。
- 验证：一个 20 × 60 mil 槽模板在 C1/C2/C3 产生三枚横/竖槽，保存和画布 3/3，独立核对 NPTH 三条 G85 均为 0.508 mm、PTH 无相同切槽；距 C1 槽端 8.5 mil 小于 0.300 mm 门限，`trialWriteAttempted: false`，副本板字节不变，源工程和用户会话未变。Runtime PCB 定向 46/46、项目 Python 69/69、内置 PCB 38/38、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-01 | CHANGE-287

- 对象：`REQ-070`、嘉立创底面封装内非镀槽孔与隔离试验。
- 变化：保存解析对底面封装槽施加局部 Y 镜像再旋转；用保存与双画布清单核对归属，Python 保留仅用于固定开孔归属的底面器件。
- 依据：用户要求验收已核对的封装槽翻到底面后的归属、位置、方向及孔距违规写前拒绝。
- 验证：C2 翻面保存重开，竖槽中心 `(767, -232) → (953, -232) mil`，实例 ID 不变，NPTH G85 及 0.508 mm 刀径匹配，PTH 无对应切槽。距翻面槽端 8.5 mil 的候选由 0.300 mm 原生规则拒绝，`trialWriteAttempted: false`；独立复核副本板与清单字节不变，源工程和用户会话未变。Runtime PCB 定向 46/46、项目 Python 70/70、内置 PCB 39/39、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-01 | CHANGE-288

- 对象：`REQ-070`、嘉立创底面矩形贴片焊盘及隔离试验。
- 变化：核对保存矩形、镜像坐标、网络和双画布清单；产品试验核验底层 Gerber，按原生 `Track / SMD Pad` 默认规则检查走线与异网矩形铜距。
- 依据：用户要求复用已翻面的 C2 验收底层焊盘、实际连通和跨网间距拦截。
- 验证：C2.1/+3V3、C2.2/GND 保存及网表一致、Gerber 0.9 × 0.8 mm 矩形 2/2；负例 134925 nm 小于 152002 nm，写前拒绝且副本板及清单不变。正例新增 5 段线及 1 通孔，C2.2 至 C1.2 保存重开路径一致，DRC 43→42 零新增，源工程和用户会话未变。Runtime PCB 定向 48/48、项目 Python 71/71、内置 PCB 40/40、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-01 | CHANGE-289

- 对象：`REQ-070`、嘉立创底面长圆贴片焊盘及隔离试验。
- 变化：保存与画布核对底面 `OVAL`，制造包按长圆 `O` 闪绘核对，规划和写前铜距按圆端实际外形计算。
- 依据：用户要求验收一种尚未覆盖的底面铜形、实际同网接触和跨网间距拦截。
- 验证：C2 两枚底层长圆闪绘 1.2192 × 0.6096 mm，保存、网表和重开画布核对 2/2。圆角空白规划报开路；接触圆端的 GND 路径保存重开，5 段线、1 通孔、DRC 43→42 零新增。负例 83307 nm 小于 152002 nm，`trialWriteAttempted: false`，副本板和清单字节不变。源工程和用户会话未变。Runtime PCB 定向 48/48、项目 Python 72/72、内置 PCB 41/41、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-290

- 对象：`REQ-070`、嘉立创封装内嵌圆头铜线及隔离试验。
- 变化：核对封装定义与器件实例、正交底面变换、网络和 Gerber 圆头描线；按原生 `Track / Track` 规则写前核对跨网铜距。对已核验的封装非镀槽孔，读取原生保存产生的空网络记录体。
- 依据：用户要求在嘉立创隔离副本验收一种内嵌铜形，并独立核对接触、间距、归属与制造数据。
- 验证：C2 底层铜线 `e7f3` 的端点和 0.381 mm 圆孔径在首次与独立重开 Gerber 一致，保存和原生画布确认归属、网络与几何。写前负例 88900 nm 小于 101999 nm，副本板和清单字节不变。正例由内嵌铜线、5 段新增线和 1 通孔连通 C2.2 至 C1.2，保存重开路径一致，DRC 45→44、零新增。源工程和用户会话未变。Runtime 全量 181/181、项目 Python 72/72、内置 PCB 41/41、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-27 | CHANGE-291

- 对象：`REQ-070`、嘉立创封装内嵌实心矩形填充的独立离线副本实机试验。
- 变化：记录公开查询和选择接口可读取的 `FILL / SOLID`，区分找到的图元实例、制造轮廓与写入前规则。保留产品试验入口的未核验填充保护。
- 依据：用户要求选取一种原生接口可读的实心填充，独立复核归属、变换、网络、制造数据、同网路径与跨网写前拦截。
- 验证：C2 底层填充归属、`GND` 网络和 1.016 × 0.381 mm 矩形与保存版及 Gerber 一致；经 5 段线和 1 个镀通孔连通 C2.2 与 C1.2，独立核对 8 处铜接合、原生 GND 飞线 13→12、DRC 44→43 零新增。Gerber 铜距 88900 nm，原生包围盒下界 86360 nm，低于规则 152002 nm；试验驱动拒绝写入，副本及源工程字节不变，用户会话未改动。产品未覆盖形状拒绝回执 `edaWriteAttempted: false`；Runtime PCB 定向 36/36。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-292

- 对象：`REQ-070`、`pcb_inspect.verifyFootprintFills`、Python 投影、`pcb_sdk_run {trial:true}`。
- 变化：接入保存版绑定的实心矩形填充、原生归属与轮廓、Gerber 实铜和钻孔核对、同网铜路径与原生 `Track / Fill Region/Teardrop` 写前检查。
- 依据：用户要求将已独立实测的封装内嵌实心填充接入产品入口，并重跑正负候选。
- 验证：实际接触跨网报 `COPPER_SHORT`，绕开填充的同网对照报 `CONNECTION_OPEN`。产品负例原生包围盒铜距 86360 nm、Gerber 铜距 88900 nm，低于 152002 nm，`trialWriteAttempted: false` 且副本字节不变。正例 `verified_on_copy`，路径经过 C2 填充、5 段线、1 枚镀通孔，保存重开一致；DRC 44→43、零新增。源工程与用户会话未改动。Runtime 全量 194/194（PCB 定向 51/51）、项目 Python 73/73、内置 PCB 42/42、TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-294

- 对象：`REQ-070`、嘉立创 `Track / SMD Pad` 网络及区域间距、`pcb_sdk_run {trial:true}`。
- 变化：候选基线包含安全间距覆盖绑定，按独立网络和经原生图元身份确认的底层矩形区域复验；回执记录规则、来源、涉及的铜对象和实际间距。
- 依据：用户要求用同一候选核对默认放行、覆盖拒绝和副本不变。
- 验证：默认 152002 nm 返回 `verified_on_copy`、保存重开连通、DRC 43→42 零新增；网络 `GND` 和区域 `BX_Fixture_Region` 分别选择 `BX_Fixture_1p15`，1060351 nm 小于 1150001 nm，`trialWriteAttempted: false`。独立复核两组各 5 文件 SHA-256 与试验源一致，原生 DRC 对照同一规则。PCB Runtime 定向 52/52，TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-295

- 对象：`REQ-070`、活动原板安全提交的 Windows 文件边界。
- 变化：把此前只验证文件替换的共享句柄约束用于真实嘉立创隔离副本，同时覆盖板和清单文件，核对持锁、解锁、关板后的状态。
- 依据：用户要求继续验收活动原板独占编辑或按预期版本原子提交。
- 验证：原生画布接受 C1 628→629 mil；`save()` 返回 `false`，持锁与释放当下板及清单 SHA-256 均不变。未再次调用保存，关板后两文件已变，独立重开读出 629 mil、保存版与画布匹配。软件公开保存签名无预期版本参数，未把该机制接入 `pcb_apply`。源工程和用户会话不变。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-296

- 对象：`REQ-070`、嘉立创原生布局 JSON 导入、严格协作签出入口。
- 变化：检查已安装版本的 CLI、公开 API 和在线签出边界；以同一份仅移动 C1 的布局 JSON 核对无冲突与跨会话版本冲突。
- 依据：用户要求在全新隔离副本中寻找能保护第二个客户端编辑的原生提交边界。
- 验证：无冲突导入和保存均返回 `true`，重开 C1=629 mil，保存版与画布匹配。双会话冲突时，B 保存 C1=632、R1=197 mil；A 导入同一旧 JSON 后驱动超时，无可信调用回执。会话关闭后独立回读为 C1=629、R1=195 mil，板与清单哈希均不同于 B 保存版。严格协作签出经在线项目服务处理，当前本地离线 CLI 无对应入口。SDK、保存版、检查、PCB 写入和提示词定向测试 48/48，Runtime 类型检查通过。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-297

- 对象：`REQ-070`、嘉立创 `Track / SMD Pad` 网络类和网络对矩阵、`pcb_sdk_run {trial:true}`。
- 变化：使用原生网络类成员及有类型的矩阵端点解析底层跨网间距；回执区分网络类和网络对来源，保守保留最严格阈值。
- 依据：用户要求在新离线副本用原生 DRC 定标网络类和矩阵，并以同一候选验证产品写前拦截与副本哈希。
- 验证：新建离线副本的原生 DRC 对默认规则未报目标段间距问题；类、网络对和类对三种绑定均对同一底层 `(775,-112.4) → (847,-112.4) mil`、5 mil 走线与 C2.1 报 `BX_Matrix_1p15`。同一候选在新默认产品副本返回 `verified_on_copy`，保存重开连通、DRC 43→42 零新增；三个负例均以 1060351 nm 小于 1150001 nm 写前拒绝，`trialWriteAttempted: false`，各 5 文件哈希与试验源一致。PCB Runtime 定向 53/53，TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-299

- 对象：`REQ-070`、嘉立创底层 `Track / SMD Pad` 网络类与精确网络对的冲突优先级。
- 变化：同一铜对象的网络类和精确网络对从一律取最大值改为按已定标组合优先选择精确网络对；其他叠加情况保留较严阈值。
- 依据：用户要求在新离线副本交换阈值，以原生 DRC 和产品回执核对优先级及拒绝副本哈希。
- 验证：原生 DRC 和 `pcb_sdk_run {trial:true}` 在两组交换阈值对照上均选 `BX_Pair_Spacing`；1150001 nm 和 1350000 nm 均拒绝 1060351 nm 候选，`trialWriteAttempted: false`，各副本 5 个文件的 SHA-256 与试验源一致。另将网络对降为 850001 nm，尽管类仍为 1350000 nm，原生 DRC 对目标铜对无安全间距违规。PCB Runtime 定向 54/54，TypeScript 类型检查通过。
- 操作者：OpenCode

### 2026-11-11 | CHANGE-302

- 对象：`BUG-018`、Pi Runtime 的兼容模型定义与回归测试。
- 变化：新增 → 已修复；`gpt-6.2-sol` 的上下文窗口从 128,000 修正为 500,000 Token。
- 依据：用户明确提供该模型的 500,000 Token 上下文容量，并要求更新内置 Runtime。
- 验证：修复前复现 128,000；普通聊天、设计模型、旧环境变量及其他模型默认回退验证通过，模型测试 10/10，Runtime 类型检查通过。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-301

- 对象：`REQ-070`、嘉立创底层 `Track / SMD Pad` 的矩形区域与精确网络对规则竞争。
- 变化：在一个已核验正交矩形完整包含两种铜形、且只有一个精确网络对和无其他竞争绑定时，按原生 DRC 优先采用区域规则；边界和其他叠加情况继续保守选较严阈值。
- 依据：用户要求在新离线副本交换这两种规则的阈值，并验收原生 DRC、产品规则选择及拒绝副本哈希。
- 验证：两组交换阈值的原生 DRC 和 `pcb_sdk_run {trial:true}` 均选 `BX_Region_Spacing`；区域阈值 1350000 nm 和 1150001 nm 均拒绝实测铜距 1060351 nm，`trialWriteAttempted: false`，各副本 5 个文件 SHA-256 与试验源一致。区域降至 850001 nm、网络对保持 1350000 nm 时，目标铜对无原生间距违规。PCB Runtime 定向 55/55，隔离工作区的 Runtime 类型检查通过；共享工作区中另有在改模块的类型错误。
- 操作者：OpenCode

### 2026-11-11 | CHANGE-306

- 对象：`REQ-083`、`DEC-051`、Pi 上下文、工程记忆 SQLite、开发者用量观测和隔离 Benchmark。
- 变化：新增 → 实施中。工程聊天可显式管理版本化记忆、传递失效；原理图和 PDF 的旧只读结果分批裁剪，保留原始会话证据和文本/图片恢复。请求体、分项估算、缓存 Usage 与可见首文本时间可选采集。
- 依据：用户要求在跨会话 EDA 任务中保留设计意图和精确证据，按实测选择压缩、存储和缓存方案，并持续推进。
- 验证：隔离 Runtime 重启、跨工程、撤销与诊断验证通过；真实合成 API 探针 9/9，加入 640×480 PNG 差 361 输入 Token；14 调用模拟请求末包约 210→114 kB，200 调用三组回放全配对。真实 GPT-6.2 Sol 长引用试跑 0/2，改短引用和页码后归档和完整历史各 2/2，累计输入 75,446→37,625 Token，时延一降一升。真实整板配对和实际账单未验收。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-305

- 对象：`REQ-070`、嘉立创底层矩形 `Track` 区域及试验线宽回执。
- 变化：按原生身份、铜层和正交矩形核对仅绑定线宽的区域，保守复核可能相交的线段。拒绝回执带 `widthViolation`；该区域没有独立间距、通孔尺寸或孔距绑定。
- 依据：在区域间距验收后继续推进生产规则覆盖，定标既有区域线宽保护。
- 验证：原生 DRC 只对区域内的 5 mil 探针报 `BX_Regional_Track`，原生下限 8 mil；10 mil、区域外 5 mil 和本次跨界 5 mil 无线宽违规。产品 5 mil 候选返回 `widthViolation`，`trialWriteAttempted: false`，5 个文件 SHA-256 与试验源一致。10 mil 候选通过写前检查，产品试验在进入写入后超时；副本关闭后独立文件回读确认 5 段走线和 1 枚通孔落盘，保留原 `trial_incomplete` 回执。PCB Runtime 定向 55/55，PCB TypeScript 及隔离 Runtime 类型检查通过。
- 操作者：OpenCode

### 2026-11-11 | CHANGE-310

- 对象：`REQ-083`、同会话归档目录、Pi 摘要后的精确回读及 PCB 只读观察。
- 变化：增加同会话按文件、页码、目标和工具查找归档，继续支持短引用和旧哈希；复制相同数据的不同来源位置独立可查。允许两项 PCB 只读操作的成功结果参与归档。重复确认完全相同的记忆不会升版或失效其依赖项。
- 依据：执行用户要求的持续推进；原生摘要可能不保留旧归档引用，必须支持从稳定线索重新找到原文。
- 验证：隔离 Runtime 和 Pi 模拟请求验证摘要后定位、项目和会话隔离、页码精确匹配和原文恢复。两组真实 GPT-6.2 Sol 的 22 页夹具，固定摘要后目录加回读与完整历史均 2/2，回查累计输入 75,552→5,725 Token；两组归档时延均增加，不含摘要生成成本。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-312

- 对象：`REQ-070`、矩形线宽区域 10 mil 候选的超时证据。
- 变化：将 `CHANGE-305` 的落盘回读补齐为重开后的画布、保存版、实际铜路径及原生 DRC 对照，产品原回执仍为 `trial_incomplete`。
- 依据：定标线宽区域产品正例的持久化与连通；对已确认落盘的超时试验不重发。
- 验证：副本保存版与画布 `matched`，C2.2 → C1.2 的 GND 路径 `connected`，DRC 43→42，新增 0；重开只读复验前后源和副本的板与清单 SHA-256 无变化。独立复算再次确认 5 mil 拒绝副本的 5 个文件哈希一致。
- 操作者：OpenCode

### 2026-11-11 | CHANGE-313

- 对象：`REQ-083`、上下文耗时观测、原理图绘制驱动和隔离工程实测。
- 变化：分别记录首个工具／文本输出增量与首个可见文本；原理图对照开启上下文观测或策略时使用独立项目范围。
- 依据：用户要求持续推进长任务 Benchmark，并用实际供应商、SDK 和 Runtime 请求区分开销来源。
- 验证：模拟 Responses 工具调用先记录首增量、无首文本；实际 Runtime 隔离重启集成和类型检查通过。新 Runtime 的真实原理图实验读取目标与原理图，41,077 Token 后等待器件检索耗尽预算；未写入，也没有发生归档。首次基线遇 `BRIDGE_NOT_READY`，未发送模型请求；原始夹具 6 文件哈希不变，不能比较整任务效果。
- 操作者：OpenCode

### 2026-11-11 | CHANGE-315

- 对象：`REQ-083`、真实嘉立创绘图对照的基线重试证据。
- 变化：补入相同冻结 Runtime、模型及离线初态的基线重试；产品实现无新增变化。
- 依据：首次基线因渲染命令空间未就绪退出，不能与已经发送模型请求的候选比较。
- 验证：重试基线与归档组各 2 次模型请求，总用量 41,095／41,077 Token，分别保存在 `boardx-drawing-A-Fsz0OI`／`boardx-drawing-A-magEcC`。两组均因 EDA 读取与检索耗尽 145 秒时限，未确认写入、未触发裁剪，保留为中断样本。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-316

- 对象：`REQ-070`、嘉立创只绑定 `Via Size` 的底层矩形区域和普通通孔试验。
- 变化：核对区域身份、底层、矩形轮廓与单独绑定；对可能相交的普通通孔同时按网络与区域查孔径及外径上下限，结构化拒绝回执包含实际尺寸、区域 ID 和规则。保留默认孔距核对。
- 依据：用户要求用区域内外的原生 DRC 与产品隔离试验核对尺寸规则、拒绝哈希和合规副本。
- 验证：原生区域内 15/30 mil 报 `BX_Regional_Via`，20/36 mil 无尺寸违规；区域外 15/30 mil 无尺寸违规，5/12 mil 报 `viaSize`。产品 15/30 mil 按同一区域规则写前拒绝，`trialWriteAttempted: false`，副本 5 个文件 SHA-256 与试验源一致。20/36 mil 正例的保存文件匹配计划的 5 段走线和 1 枚通孔，独立重开确认保存版与画布匹配、C2.2 至 C1.2 的 GND 路径经过该通孔、DRC 43→42 且零新增；只读重开前后源和副本的板及清单哈希不变。产品原回执仍为 `trial_incomplete`。PCB Runtime 定向 55/55，隔离 Runtime 类型检查通过。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-333

- 对象：`REQ-070`、嘉立创底层矩形 `Other Spacing` 的 `hole2Hole` 绑定。
- 变化：对已核验的矩形、单独绑定且只修改孔距的规则，在普通通孔试验写前保守核对默认与可能匹配的区域下限；拒绝回执记录所选区域、规则、孔 ID 和保守孔距下界。
- 依据：在隔离工程中定标区域内、外及跨边界的原生钻孔间距，并与同候选的默认规则证据对照。
- 验证：原生 DRC 区内及跨界 20 mil 命中 30 mil 区域规则，区内 39 mil 和区外 20 mil 合规，区外 10 mil 命中全板规则。产品 17.5 mil 通孔至非镀槽负例返回 `holeSpacingViolation` 和 `trialWriteAttempted: false`，副本 5 文件 SHA-256 与源一致。正例新增 5 段走线与一枚 15/30 mil 普通通孔，逐项匹配计划；独立重开保存版与画布匹配、GND 路径经过该通孔、DRC 43→42 且零新增，保留原 `trial_incomplete` 回执。定向 PCB Runtime 58/58、隔离 Runtime 类型检查通过；隔离 Runtime 全量 199/200，同一测试环境中去掉两个 PCB 区域改动后仍可复现 `design-memory.test.ts` 在 PDF 用例通过后以 Windows `0xC0000005` 退出。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-342

- 对象：`REQ-070`、矩形孔距正例的新离线副本产品回执。
- 变化：在新副本重放同一计划，补齐 `verified_on_copy` 和可发布的副本凭证；原 `trial_incomplete` 回执与独立只读证据保留。
- 依据：需分别证明候选、试验实际保存、重开铜路径、原生 DRC 和产品完整回执。
- 验证：回执选择 `BX_Regional_Holes` 762000 nm，原生组已提交，保存版与重开版本匹配。5 段线和 1 枚 15/30 mil 普通通孔匹配计划，C2.2 至 C1.2 的 GND 路径经过该通孔，DRC 43→42、零新增；5 个文件 SHA-256 与可发布副本凭证逐项一致，试验源不变，两份试验会话均关闭。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-348

- 对象：`REQ-070`、矩形通孔尺寸正例在维护前取得的产品回执。
- 变化：将原证据补为已验收的 `verified_on_copy`；保留首份 `trial_incomplete` 及另外两次写前中止回执。本轮仅只读复核，不重新运行候选。
- 依据：确认维护前最后一份回执覆盖的是矩形 `Via Size` 正例，并区分此前已完成的区域孔距试验。
- 验证：`boardx-pcb-trial-V37gBU` 选中 `BX_Regional_Via` 的 457200 / 812800 nm 下限，原生组已提交。保存版与重开版本匹配，20/36 mil GND 通孔和 5 段走线与计划一致，实际跨层路径经过该通孔，DRC 43→42、零新增；5 个文件 SHA-256 与发布凭证逐项一致，试验源未变化，两份中止副本各 5 文件摘要未变化。无本会话试验驱动或 CLI 调用留在后台。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-371

- 对象：`REQ-070`、底层 `Track / Via` 安全间距与精确网络对。
- 变化：隔离试验写前复核底层新增走线与异网普通通孔之间的安全间距，按原生矩阵读 `Via / Track` 单元格；未定标的规则竞争取较严值。
- 依据：扩充已用原生 DRC 定标并按几何独立核对的生产铜对。
- 验证：两个离线夹具仅改变同一单元格；764540 nm 铜距在 499999 nm 时无目标违规、在 1000001 nm 时原生 DRC 报 `BX_Track_Via_Spacing`。产品按同一规则拒绝完整候选中至异网通孔更近的竖直段（444500 nm），`trialWriteAttempted: false`，副本 5 文件 SHA-256 不变。隔离 Runtime 类型检查、PCB 定向 59/59 通过。完整路径正例在离线激活或命令空间就绪阶段中止，未调用产品试验写入；保存重开尚未验收。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-376

- 对象：`REQ-070`、底层 `Track / Via` 完整路径正例的产品回执。
- 变化：从保存重开待验收补齐为 `verified_on_copy`；保留先前写前中止的回执。
- 依据：用户要求先在新离线副本确认 PCB 激活及命令空间，随后经 `pcb_sdk_run` 验收约 0.4 mm 的完整路径。
- 验证：只读门禁读回 0.3999992 mm 和正确网络对；首次产品副本命令空间未就绪、写前退出，5 个文件哈希不变。另一副本 `boardx-pcb-trial-uU3Is9` 选中 400000 nm、原生组已提交，保存重开版匹配，C2.2 至 C1.2 经新增通孔连通，5 段线和 1 枚通孔逐项匹配，原生 DRC 44→43、零新增。5 个文件 SHA-256 匹配发布凭证，源文件未变，相关会话均关闭；PCB 定向 59/59。
- 操作者：OpenCode

### 2026-12-28 | CHANGE-386

- 对象：`REQ-070`、底层 `Via / SMD Pad` 安全间距及产品隔离试验。
- 变化：写前核对候选普通通孔外铜与已核验底层矩形／长圆贴片焊盘的间距，读取原生间距矩阵和适用绑定，未定标的竞争规则保守取较严值。
- 依据：按用户要求定标新的铜对，在相同候选上分别核对写前拒绝和保存重开；后台驱动取消后离线复核既有回执与板文件。
- 验证：原生 C2.1 铜距 660400 nm，在 400000 nm 下无间距违规，在 1000001 nm 下命中 `BX_Via_Pad_Spacing`。高阈值产品负例 `trialWriteAttempted: false`、5 个文件 SHA-256 不变。低阈值在 `boardx-pcb-trial-i4judW` 返回 `verified_on_copy`，副本内回执一致；5 段线和普通通孔匹配候选，C2.2 → C1.2 实际路径经过新增通孔，保存重开版匹配、原生 DRC 43→42 且零新增、5 个文件摘要与发布凭证一致。PCB 定向 59/59、隔离 Runtime 类型检查通过。续接未启动 EDA 或宿主 CLI，未重发写入。
- 操作者：OpenCode
