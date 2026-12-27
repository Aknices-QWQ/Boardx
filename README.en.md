# Boardx

[简体中文](README.md) · English

An autonomous hardware-design workbench built with Tauri, React, Rust, and Pi Runtime.

![Under construction — a chibi engineer soldering a circuit board.](docs/assets/under-construction.svg)

## Current milestone

Pi can run a task independently through its official TypeScript SDK. The React desktop workbench submits a task to the local runtime and displays the result. The runtime uses Pi's configured provider credentials and executes in the repository working directory.

## Run locally

Install dependencies from the repository root and from `apps/pi-runtime`. Add OpenAI compatible model services in Settings. The existing `PI_API_BASE_URL`, `PI_API_KEY`, and `PI_MODEL_ID` values in the ignored `apps/pi-runtime/.env` remain available as a fallback. Start both services with:

```powershell
npm run dev:stack
```

Open the browser at `http://127.0.0.1:1420`. To launch the native desktop window, run `npm run tauri dev`.

### Boardx development CLI (Windows)

Install the current workspace into the current user's `PATH`:

```powershell
npm run dev:install-cli
```

Open a new terminal, then use `boardx-dev status`, `boardx-dev start`, `boardx-dev stop`, or `boardx-dev restart` from any directory. The command stays bound to the workspace used during installation. `stop` only terminates a process tree that `boardx-dev` started and verified; it leaves externally started Boardx instances running. Runtime logs and the CLI's process record are stored under `%LOCALAPPDATA%\Boardx\dev-cli`. Re-run the installer from the desired workspace to update or rebind the command; run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts/Install-Boardx-Dev.ps1 -Uninstall` to remove the command from the current user's `PATH` while retaining its logs.

Run `boardx-dev update` from any directory to build and start the development app from local sources. It checks dependencies and builds the frontend before stopping a managed instance, then builds the Rust debug target incrementally. It also restarts this workspace's Pi Runtime, including a server left running by an earlier window. Finish active replies before updating. If the CLI cannot verify the owner of port 4180, it stops the update and leaves that process running. Tauri launches Pi, and the CLI waits up to three minutes for Vite, the new desktop window and a healthy new Pi process. Build or startup failures return a nonzero exit code and print log paths. The command does not pull Git changes.

MCP servers are configured in the ignored root `.mcp.json` file. Copy `.mcp.example.json` and replace the example commands and URLs with installed EDA, simulation, or parts-catalog servers. The runtime exposes connected MCP tools to Pi and reports connection status from `/health`.

### Inspect legacy Pi chat logs (troubleshooting)

Boardx now stores chat history in local SQLite. When troubleshooting older chat records, look for JSONL files under `%USERPROFILE%\.pi\agent\boardx-chats\`; each file name matches the `conversationId` sent to Pi Runtime. Each line is a Pi session entry: `session`, `model_change`, `thinking_level_change`, or `message` (with `role` set to `user`, `assistant`, or `toolResult`). To read the most recently written legacy session from PowerShell:

```powershell
$chats = Join-Path $env:USERPROFILE '.pi\agent\boardx-chats'
$latest = Get-ChildItem $chats -Filter *.jsonl | Sort-Object LastWriteTime -Descending | Select-Object -First 1
$latest.FullName
Get-Content -LiteralPath $latest.FullName -Encoding UTF8 -Tail 20
```

For a readable timeline (OpenCode/Node is already required by the runtime):

```powershell
node -e "const fs=require('fs'),p=process.env.USERPROFILE+'/.pi/agent/boardx-chats';const f=fs.readdirSync(p).filter(x=>x.endsWith('.jsonl')).map(x=>[x,fs.statSync(p+'/'+x).mtimeMs]).sort((a,b)=>b[1]-a[1])[0][0];for(const l of fs.readFileSync(p+'/'+f,'utf8').split(/\r?\n/)){if(!l.trim())continue;const e=JSON.parse(l);if(e.type!=='message')continue;const m=e.message;const t=(typeof m.content==='string'?m.content:(m.content||[]).map(c=>c.type==='text'?c.text:c.type==='toolCall'?'TOOL['+c.name+']':c.type==='toolResult'?'RESULT':'').filter(Boolean).join(' ')).replace(/\s+/g,' ');console.log(e.timestamp,m.role,t.slice(0,200))}"
```

The same directory also contains older sessions; the newest file is the most recently active chat, not necessarily the currently selected session. Tool output and reasoning entries can be large, so read with `-Tail` or limit the number of lines. Other runtime logs stay under `%LOCALAPPDATA%\Boardx\dev-cli\logs` (development stack) and `%LOCALAPPDATA%\Boardx\temporal\*.log` (Temporal).

For the optional Temporal development environment on Windows, put the Temporal CLI on `PATH` or in `%LOCALAPPDATA%\Boardx\temporal\1.10.2`, then run `npm run temporal:start`. This starts the local development server and worker, with persistent data and logs under `%LOCALAPPDATA%\Boardx\temporal`. Run the command again after rebooting.

## Delivery sequence

1. Pi Runtime independent task execution.
2. MCP tools for EDA, parts research, and simulation.
3. LangGraph multi-agent design collaboration.
4. Temporal durable workflows for long-running designs.

See the [documentation index](docs/README.md) for architecture, SDK guides, and hardware design examples. [Architecture](docs/architecture.md) describes component boundaries and the integration model.

## Schematic simulation (Windows)

Open the target schematic in JLCEDA and ask the Pi chat to run a simulation. For example: “Simulate R1 and R2 as a divider. Drive R1 pin 1 at 5 V, ground R2 pin 2, and adjust R1 to get 2.50 ± 0.01 V at OUT. Compare with the original.” The bundled ngspice engine runs each candidate in a temporary directory. The project keeps the inputs, model references, changes and results under `.boardx` for later comparison.

The Agent can use an exported Ngspice deck or build a test bench from Protel2 connectivity and actual page pins. The latter supports ideal R/C/L values and self-contained `.model` or `.subckt` files in the project or at public text URLs. Supply the model pin order and device documentation when the mapping is unclear. Encrypted files and external includes are unsupported.

To apply a simulated R/C/L value change, ask for the candidate by its run ID, then select and confirm the change in chat. Test sources, loads, replacement models and raw netlists are simulation-only. The schematic writer reports verification and save status separately.

## Component reference search

The workbench can plan manufacturer and distributor searches with Pi, then use Tavily Search and Extract after saving a key under Settings → Research. The settings page supports a real connection test (which may consume Tavily usage), saving and removing the key. Credentials stay in the local Boardx backend configuration directory; changes apply immediately and survive restarts. `TAVILY_API_KEY` environment values are no longer read or migrated. Search snippets remain marked as unverified until engineers review the source document. Without Tavily configuration, the public HTML search provider remains available and webpage extraction is unavailable.

The platform presets open persistent WebView2 windows for user sign-in. Taobao and LCSC use direct connections. Other presets use the Windows system proxy. Login and verification URL paths raise a prompt in the workbench.

## License

Boardx first-party source code is licensed under the [GNU Affero General Public License v3.0 only](LICENSE), with the [source-attribution and modified-version terms](LICENSE-ADDITIONAL.md) under section 7. Third-party components and separately licensed subprojects retain their own licenses, including the [Apache-2.0 EasyEDA extension](apps/easyeda-l2-extension/LICENSE) and [bundled ngspice components](src-tauri/resources/ngspice/THIRD-PARTY-NOTICES.md).

The copy of the [Schematic SDK bundled with Boardx](src-tauri/resources/python/Lib/site-packages/schematic/UPSTREAM.md) is covered by the same Boardx license and additional terms.
