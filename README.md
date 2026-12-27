# Boardx

简体中文 · [English](README.en.md)

Boardx 是基于 Tauri、React、Rust 和 Pi Runtime 的自主硬件设计工作台。

![正在施工中 — Q 版工程师正在焊接电路板。](docs/assets/under-construction.svg)

## 当前进展

Pi 可以通过官方 TypeScript SDK 独立执行任务。React 桌面工作台将任务提交给本地运行时并展示结果。运行时使用 Pi 中配置的模型服务凭据，在仓库的工作目录中执行任务。

## 本地运行

分别在仓库根目录和 `apps/pi-runtime` 安装依赖，然后在设置中添加兼容 OpenAI API 的模型服务。被 Git 忽略的 `apps/pi-runtime/.env` 中的 `PI_API_BASE_URL`、`PI_API_KEY` 和 `PI_MODEL_ID` 仍可作为回退配置。启动开发服务：

```powershell
npm run dev:stack
```

在浏览器中打开 `http://127.0.0.1:1420`。要启动原生桌面窗口，运行 `npm run tauri dev`。

### Boardx 开发 CLI（Windows）

为当前工作区安装 CLI，并将其添加到当前用户的 `PATH`：

```powershell
npm run dev:install-cli
```

打开一个新终端，即可在任意目录运行 `boardx-dev status`、`boardx-dev start`、`boardx-dev stop` 或 `boardx-dev restart`。命令绑定到安装时使用的工作区。`stop` 只结束由 `boardx-dev` 启动且已核实的进程树。运行日志和 CLI 的进程记录保存在 `%LOCALAPPDATA%\Boardx\dev-cli`。在目标工作区重新运行安装命令即可更新或重新绑定；运行 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/Install-Boardx-Dev.ps1 -Uninstall` 可从当前用户的 `PATH` 移除命令，同时保留日志。

在任意目录运行 `boardx-dev update`，可用本地源码构建并启动开发版。它先检查依赖并构建前端，再停止受管理的实例、增量编译 Rust 调试目标，并重启当前工作区的 Pi Runtime，包括之前窗口留下的服务。更新前请先等待正在生成的回复结束。如果无法确认 4180 端口由谁占用，CLI 会中止更新并保留该进程。Pi 由 Tauri 启动，CLI 最多等待三分钟，检查 Vite、新桌面窗口和新的 Pi 进程是否就绪。构建或启动失败时会返回非零退出码并打印日志路径。该命令不会拉取 Git 更新。

MCP 服务配置在被 Git 忽略的根目录 `.mcp.json` 中。复制 `.mcp.example.json`，把示例命令和 URL 换成实际使用的 EDA、仿真或元件目录服务。运行时会向 Pi 提供已连接的 MCP 工具，并通过 `/health` 报告连接状态。

### 查看旧版 Pi 聊天记录（故障排查）

当前 Boardx 使用本地 SQLite 保存聊天记录。排查旧版记录时，可查看 `%USERPROFILE%\.pi\agent\boardx-chats\` 下的 JSONL 文件。文件名对应工作台传给 Pi Runtime 的 `conversationId`。每行是一条 Pi 会话记录：`session`、`model_change`、`thinking_level_change` 或 `message`（`role` 可为 `user`、`assistant` 或 `toolResult`）。用 PowerShell 读取最近写入的旧版会话：

```powershell
$chats = Join-Path $env:USERPROFILE '.pi\agent\boardx-chats'
$latest = Get-ChildItem $chats -Filter *.jsonl | Sort-Object LastWriteTime -Descending | Select-Object -First 1
$latest.FullName
Get-Content -LiteralPath $latest.FullName -Encoding UTF8 -Tail 20
```

使用 Node 输出便于阅读的时间线：

```powershell
node -e "const fs=require('fs'),p=process.env.USERPROFILE+'/.pi/agent/boardx-chats';const f=fs.readdirSync(p).filter(x=>x.endsWith('.jsonl')).map(x=>[x,fs.statSync(p+'/'+x).mtimeMs]).sort((a,b)=>b[1]-a[1])[0][0];for(const l of fs.readFileSync(p+'/'+f,'utf8').split(/\r?\n/)){if(!l.trim())continue;const e=JSON.parse(l);if(e.type!=='message')continue;const m=e.message;const t=(typeof m.content==='string'?m.content:(m.content||[]).map(c=>c.type==='text'?c.text:c.type==='toolCall'?'TOOL['+c.name+']':c.type==='toolResult'?'RESULT':'').filter(Boolean).join(' ')).replace(/\s+/g,' ');console.log(e.timestamp,m.role,t.slice(0,200))}"
```

最新写入的文件未必是当前选中的会话。工具输出可能很长，建议用 `-Tail` 或限制读取行数。开发服务日志位于 `%LOCALAPPDATA%\Boardx\dev-cli\logs`，Temporal 日志位于 `%LOCALAPPDATA%\Boardx\temporal\*.log`。

如需启动可选的 Temporal 开发环境，确保 Temporal CLI 位于 `PATH` 或 `%LOCALAPPDATA%\Boardx\temporal\1.10.2`，然后运行 `npm run temporal:start`。本地开发服务器和 worker 会启动，数据和日志保存在 `%LOCALAPPDATA%\Boardx\temporal`。重启电脑后可再次运行此命令。

## 开发路线

1. Pi Runtime 独立执行任务。
2. 提供 EDA、器件检索和仿真的 MCP 工具。
3. LangGraph 多 Agent 设计协作。
4. 用于长时间设计任务的 Temporal 持久化工作流。

通过[文档索引](docs/README.md)查看架构、SDK 指南和硬件设计案例。[架构说明](docs/architecture.md)介绍各组件的职责和集成方式。

## 原理图仿真（Windows）

在嘉立创 EDA 中打开目标原理图，在 Pi 聊天中提出仿真请求。例如：“仿真由 R1 和 R2 组成的分压电路。给 R1 的 1 脚施加 5 V，R2 的 2 脚接地，调整 R1，使 OUT 达到 2.50 ± 0.01 V，并与原方案对比。”内置 ngspice 会在临时目录运行各候选方案，输入、模型来源、改动和结果保存在项目的 `.boardx` 下，方便对比。

Agent 可以使用导出的 ngspice 网表，或根据 Protel2 连通关系和实际图页引脚搭建测试电路。后者支持理想 R/C/L 元件值，以及项目内或公开文本 URL 上不依赖外部文件的 `.model` 或 `.subckt` 文件。引脚映射不明确时，请提供模型引脚顺序和器件文档。暂不支持加密文件和外部包含项。

要把仿真得到的 R/C/L 参数变更写回原理图，请在聊天中指定运行 ID，再选择并确认改动。测试源、负载、替代模型和原始网表仅用于仿真。原理图写入工具会分别报告核验和保存状态。

## 器件资料检索

工作台可以通过 Pi 规划面向厂商和分销商的检索。在“设置 → 资料检索”保存密钥后，可以使用 Tavily Search 和 Extract。设置支持连接测试（可能消耗 Tavily 额度）、保存和移除密钥。凭据保存在本地 Boardx 后端配置目录，变更立即生效，重启后仍保留。旧的 `TAVILY_API_KEY` 环境变量不会被读取或迁移。搜索摘要在工程师核对原文前会标为未验证。未配置 Tavily 时仍可使用公开网页搜索，但无法提取网页正文。

预设平台会打开保留登录状态的 WebView2 窗口供用户登录。淘宝和立创商城使用直连，其余预设使用 Windows 系统代理。遇到登录和验证页面时，工作台会提示用户处理。

## 许可证

Boardx 自有源码采用 [GNU Affero 通用公共许可证第 3 版（仅该版本）](LICENSE)，以及依据第 7 条制定的[来源署名和衍生版本标识条款](LICENSE-ADDITIONAL.md)。第三方组件和单独授权的子项目保留各自的许可证，包括采用 [Apache-2.0 的 EasyEDA 扩展](apps/easyeda-l2-extension/LICENSE)和[随包分发的 ngspice 组件](src-tauri/resources/ngspice/THIRD-PARTY-NOTICES.md)。

[随 Boardx 分发的原理图 SDK 副本](src-tauri/resources/python/Lib/site-packages/schematic/UPSTREAM.md)适用同一许可与附加条款。
