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

MCP servers are configured in the ignored root `.mcp.json` file. Copy `.mcp.example.json` and replace the example commands and URLs with installed EDA, simulation, or parts-catalog servers. The runtime exposes connected MCP tools to Pi and reports connection status from `/health`.

Choose `LangGraph` in the task composer for a requirement-to-review multi-Agent workflow. For durable runs, start Temporal locally with `temporal server start-dev`, then run `npm run temporal-worker` in another terminal and choose `Temporal` in the composer. The Rust worker calls the Pi/LangGraph service at `AGENT_RUNTIME_URL`, runs a heartbeat-enabled activity, and waits for a design approval signal before completing.

## Delivery sequence

1. Pi Runtime independent task execution.
2. MCP tools for EDA, parts research, and simulation.
3. LangGraph multi-agent design collaboration.
4. Temporal durable workflows for long-running designs.

See [docs/architecture.md](docs/architecture.md) for component boundaries and the planned integration model.

## Component reference search

The workbench can plan manufacturer and distributor searches with Pi, then use Tavily Search and Extract when `TAVILY_API_KEY` is configured in the ignored `apps/pi-runtime/.env` file. Search snippets remain marked as unverified until engineers review the source document. Without Tavily configuration, the public HTML search provider remains available.

The platform presets open persistent WebView2 windows for user sign-in. Taobao and LCSC use direct connections. Other presets use the Windows system proxy. Login and verification URL paths raise a prompt in the workbench.
