# Boardx Schematic L2 Extension

> This extension's WebSocket transport is retained for reference. Current Boardx versions use the official `lceda-pro` CLI directly and do not require this extension to operate on schematics.

This EasyEDA extension provides Boardx Pi Runtime with an allowlisted WebSocket API for project and library management, schematic context, device search, simulation netlists, and reviewed schematic operations.

## Build

From the Boardx repository root, run:

```powershell
npm run build:easyeda-extension
```

The extension package is written to `apps/easyeda-l2-extension/build/dist/boardx-schematic-l2_v0.1.2.eext`.

## Install and connect

1. In EasyEDA, open **Advanced → Extension Manager → Import** and select the `.eext` package.
2. Enable the extension's **External Interactions** permission so it can open a loopback WebSocket to Boardx.
3. Start Boardx Pi Runtime. The extension checks the Runtime discovery endpoint on port 4180 and connects automatically when it finds the matching Boardx service.
4. Confirm the Runtime shows the plugin connected before asking the Agent to edit a schematic.

The Runtime advertises `boardx-easyeda-l2` at `http://127.0.0.1:4180/api/easyeda/l2/discovery` and accepts the L2 WebSocket at `ws://127.0.0.1:4180/api/easyeda/l2`. API Gateway uses the separate 49620–49629 range and `easyeda-bridge` service identity, so the two services cannot be mistaken for each other. The extension retries discovery every five seconds and reconnects after a missed heartbeat. The Boardx menu remains available for manual reconnection.
