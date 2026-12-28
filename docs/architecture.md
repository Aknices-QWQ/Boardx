# Boardx Architecture

## Current architecture

1. **Pi Runtime** provides the independently executable agent. The Node service embeds the official Pi TypeScript SDK and uses the selected Boardx project's working directory for its chat. Tauri and React provide the desktop workbench.
2. **Engineering tools** run through Boardx project binding, the official JLCEDA CLI and domain SDKs. Separate MCP integrations cover services such as the component catalog; the runtime discovers configured stdio and Streamable HTTP tools from `.mcp.json`.
3. **Foreground design** keeps new multi-stage work in the current Pi chat. Boardx records checkpoints and write receipts, attaches independent review, and resumes through later messages with readback of uncertain writes.
4. **Legacy design endpoints** retain LangGraph and the optional Temporal Rust worker for explicit callers. New chat tasks do not transfer to them. Asynchronous deterministic jobs such as ngspice experiments have their own runtime lifecycle and artifacts.

See [Agent Runtime audit and architecture experiments](agent-orchestration.md) for the execution path, orchestration choices and measured results.

## Runtime boundaries

- `src-tauri` is the native desktop host and owns operating-system integration, including approval-gated process execution.
- `src` is the React workbench.
- `apps/pi-runtime` runs as a local Node process. It embeds Pi, connects configured MCP servers, provides component research, and hosts the LangGraph design graph.
- `apps/pi-runtime/src/research.ts` defines `ResearchPlanner`, `ResearchProvider`, and `ResearchFetcher` contracts. The UI calls the local search and extraction API, while providers can be adapted to MCP tools without coupling search logic to the workbench.
- LangGraph is a JavaScript/TypeScript state graph. Each specialist node starts a Pi session and can call MCP tools discovered at runtime.
- `apps/temporal-worker` uses the Temporal Rust SDK. Its activity calls the Pi design-stage HTTP endpoint and heartbeats while waiting; the workflow retains stage checkpoints and approval signals.

## Current boundary

The single-agent endpoint runs a task through Pi. The LangGraph endpoint returns each specialist's result. Temporal requires a running server and the separate Rust worker process. Boardx uses the official JLCEDA CLI for schematic and PCB operations; the separate MCP integrations cover capabilities such as the LCSC catalog.

## Boardx 项目工作区

每个项目单独保存 `workspacePath`，默认是 `%USERPROFILE%\Documents\Boardx\<项目名>`，可在项目设置中更改。同一项目的多个聊天共享这个文件夹。桌面端把路径传给 Pi Runtime，Pi 文件工具、普通 Python 和 SDK 脚本的工作目录以该项目为准。该目录是用于协作的工作目录，不是操作系统沙箱。

新文件按用途放置，目录按需创建；已有文件继续从原位置读取：

```text
<Boardx 工作区>/
├── refs/                  原厂手册、参考电路等输入资料
├── scripts/
│   ├── schematic/         可重跑、可编辑的原理图 SDK 脚本
│   └── pcb/               PCB SDK 脚本
├── artifacts/             用户需要的导出、网表报告与仿真输出
└── .boardx/               Boardx 管理的缓存、快照、版本和历史
```

嘉立创 EDA 工程有自己的工作路径。Boardx 按 EDA 工程 UUID 与图页或 PCB UUID 绑定目标，工作区内的脚本和导出物不是设计的唯一真实来源。不要把 SDK 依赖、EDA 工程源文件或 `.schematic-sdk.json` 搬进上述用户产物目录；后者由现有原理图 SDK 在 EDA 工程路径旁管理。已有脚本仍可从原相对路径运行。

### PCB SDK 接入设计

沿用原理图的做法：Agent 用 Boardx 提供的工具获取当前事实，少量操作直接调用，成组工作保存为脚本。现有 `schematic` Python 包是原理图专用；PCB 应增加自己的对象接口，复用 Boardx 的执行管理与经验证的官方 CLI 操作。

| 入口 | 首期分工 |
| --- | --- |
| 只读工具 | `pcb_inspect` 版本化采集或回读快照，支持保存版、原理图网表、原生 DRC 和同层直线连通核对。`pcb_operations` 保留目录和兼容查询。 |
| 少量直接写入 | `pcb_operations` 的原生写入在发送前登记账本，未知结果阻止同工程后续写入。`pcb_history` 可核对原会话及已保存效果。 |
| PCB SDK 脚本 | 本地 `pcb_sdk_run` 运行可信 Python，Agent 入口解释受限 Python 子集。两者都在绑定快照上分析和规划，由另一进程复验候选。 |

首个切换点是批量放置与走线。先复用 `easyeda-pcb.ts` 已验证的图元操作与回读语义，做通一次完整的脚本闭环：解析 `projectUuid` 和 `pcbUuid` → 校验已选会话和目标 → 共享写入锁 → 执行 → 独立回读器件姿态、焊盘连接、走线和保存状态。由 Boardx 按目标与能力选择入口；SDK 执行中断或结果未知时，先回读，不通过旧工具自动补写。上游 PCB 规则、网表同步与 DRC 按实测分阶段补齐。

首版接口、板级数据契约、嘉立创适配与中断恢复详见 [Boardx PCB SDK 开发规格](pcb-sdk-design.md)。Python 生成本地候选；候选原生提交仍待接入。

## Command execution harness

The first command harness keeps the model loop in Pi and splits command execution across three boundaries.

1. Pi exposes `exec_command` with a program and argument array. The default `bash` and `powershell` tools are disabled so the model cannot skip the command policy.
2. `apps/pi-runtime` validates the requested working directory against the configured workspace and holds the tool call until a decision arrives. Requests expire after five minutes. The policy has three modes: manual approval, auto-approval for a small read-only diagnostic allowlist, and automatic approval for all commands.
3. React displays the exact executable, arguments, working directory, and timeout. After approval, it calls the Tauri command. Rust canonicalizes the workspace and working directory, rejects paths outside the workspace, starts the process without a shell, clears inherited environment variables except a small operating-system allowlist, and caps captured output and runtime.
4. React returns exit status and captured output to Pi. A denied, expired, or failed command becomes a tool error so the model can adjust its next step. The selected policy is stored in the WebView's local storage and synchronized with the runtime.

This is an approval-gated local process runner, not an operating-system sandbox. An approved executable can still access files and services available to the desktop user. Workspace scoping applies to the process working directory, and stronger filesystem or network isolation requires an OS sandbox.

## AI model providers

The settings page manages OpenAI compatible providers and discovers model IDs through the OpenAI SDK. Pi Runtime registers the saved providers with `ModelRuntime` and stores API keys in its credential file under the Boardx user data directory. Provider metadata is kept separately and does not contain API keys. The existing `PI_API_BASE_URL`, `PI_API_KEY`, and `PI_MODEL_ID` variables remain a fallback when no settings page model is active.

## IDE workbench

The workbench uses a fixed activity bar, project and session sidebar, editor style page tabs, main workspace, and status bar. Panel dragging and floating windows are outside the current scope.

## Windows EDA window pairing

On Windows, the Tauri host locates or launches `lceda-pro.exe`, places the 嘉立创EDA main window to the left of Boardx at an approximately 2:1 width ratio, and follows Boardx moves and resizes. Minimize and restore state is mirrored between both windows. Other operating systems do not enable this native window pairing.
