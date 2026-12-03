# Forge Lab Architecture

## Delivery sequence

1. **Pi Runtime** provides the first independently executable agent. The Node service embeds the official Pi TypeScript SDK and scopes its working directory to the repository. Tauri and React provide the desktop workbench.
2. **MCP** adds separately permissioned EDA, component catalog, and simulation tools. The Pi runtime connects to stdio and Streamable HTTP servers from the local `.mcp.json`, lists their tools, and registers them as Pi custom tools.
3. **LangGraph** composes requirement analysis, component selection, schematic, simulation, and PCB agents. Checkpointed graph state and approval interrupts coordinate work that must be reviewed.
4. **Temporal** runs long-lived design workflows, retries external tool activities, records progress durably, and resumes after application or machine restarts. A Rust worker owns durable workflow orchestration.

## Runtime boundaries

- `src-tauri` is the native desktop host and owns operating-system integration, including approval-gated process execution.
- `src` is the React workbench.
- `apps/pi-runtime` runs as a local Node process. It embeds Pi, connects configured MCP servers, provides component research, and hosts the LangGraph design graph.
- `apps/pi-runtime/src/research.ts` defines `ResearchPlanner`, `ResearchProvider`, and `ResearchFetcher` contracts. The UI calls the local search and extraction API, while providers can be adapted to MCP tools without coupling search logic to the workbench.
- LangGraph is a JavaScript/TypeScript state graph. Each specialist node starts a Pi session and can call MCP tools discovered at runtime.
- `apps/temporal-worker` uses the Temporal Rust SDK. It calls the LangGraph endpoint as an activity, heartbeats during long runs, and waits for a human approval signal before completing.

## Current boundary

The single-agent endpoint runs a task through Pi. The LangGraph endpoint returns each specialist's result. Temporal requires a running server and the separate Rust worker process. Schematic, simulation, and PCB artifact generation depend on the EDA and simulation MCP servers configured by the user.

## Command execution harness

The first command harness keeps the model loop in Pi and splits command execution across three boundaries.

1. Pi exposes `exec_command` with a program and argument array. The default `bash` and `powershell` tools are disabled so the model cannot skip the command policy.
2. `apps/pi-runtime` validates the requested working directory against the configured workspace and holds the tool call until a decision arrives. Requests expire after five minutes. The policy has three modes: manual approval, auto-approval for a small read-only diagnostic allowlist, and automatic approval for all commands.
3. React displays the exact executable, arguments, working directory, and timeout. After approval, it calls the Tauri command. Rust canonicalizes the workspace and working directory, rejects paths outside the workspace, starts the process without a shell, clears inherited environment variables except a small operating-system allowlist, and caps captured output and runtime.
4. React returns exit status and captured output to Pi. A denied, expired, or failed command becomes a tool error so the model can adjust its next step. The selected policy is stored in the WebView's local storage and synchronized with the runtime.

This is an approval-gated local process runner, not an operating-system sandbox. An approved executable can still access files and services available to the desktop user. Workspace scoping applies to the process working directory, and stronger filesystem or network isolation requires an OS sandbox.
