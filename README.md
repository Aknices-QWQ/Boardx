# Boardx

An autonomous hardware-design workbench built with Tauri, React, Rust, and Pi Runtime.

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

MCP servers are configured in the ignored root `.mcp.json` file. Copy `.mcp.example.json` and replace the example commands and URLs with installed EDA, simulation, or parts-catalog servers. The runtime exposes connected MCP tools to Pi and reports connection status from `/health`.

Choose `LangGraph` in the task composer for a requirement-to-review multi-Agent workflow. For durable runs, start Temporal locally with `temporal server start-dev`, then run `npm run temporal-worker` in another terminal and choose `Temporal` in the composer. The Rust worker calls the Pi/LangGraph service at `AGENT_RUNTIME_URL`, runs a heartbeat-enabled activity, and waits for a design approval signal before completing.

## Delivery sequence

1. Pi Runtime independent task execution.
2. MCP tools for EDA, parts research, and simulation.
3. LangGraph multi-agent design collaboration.
4. Temporal durable workflows for long-running designs.

See [docs/architecture.md](docs/architecture.md) for component boundaries and the planned integration model.

## Schematic simulation (Windows)

Open the target schematic in JLCEDA and ask the Pi chat to run a simulation. For example: “Simulate R1 and R2 as a divider. Drive R1 pin 1 at 5 V, ground R2 pin 2, and adjust R1 to get 2.50 ± 0.01 V at OUT. Compare with the original.” The bundled ngspice engine runs each candidate in a temporary directory. The project keeps the inputs, model references, changes and results under `.boardx` for later comparison.

The Agent can use an exported Ngspice deck or build a test bench from Protel2 connectivity and actual page pins. The latter supports ideal R/C/L values and self-contained `.model` or `.subckt` files in the project or at public text URLs. Supply the model pin order and device documentation when the mapping is unclear. Encrypted files and external includes are unsupported.

To apply a simulated R/C/L value change, ask for the candidate by its run ID, then select and confirm the change in chat. Test sources, loads, replacement models and raw netlists are simulation-only. The schematic writer reports verification and save status separately.

## Component reference search

The workbench can plan manufacturer and distributor searches with Pi, then use Tavily Search and Extract after saving a key under Settings → Research. The settings page supports a real connection test (which may consume Tavily usage), saving and removing the key. Credentials stay in the local Boardx backend configuration directory; changes apply immediately and survive restarts. `TAVILY_API_KEY` environment values are no longer read or migrated. Search snippets remain marked as unverified until engineers review the source document. Without Tavily configuration, the public HTML search provider remains available and webpage extraction is unavailable.

The platform presets open persistent WebView2 windows for user sign-in. Taobao and LCSC use direct connections. Other presets use the Windows system proxy. Login and verification URL paths raise a prompt in the workbench.
