# Wincontainer Console (Blood port)

An experimental Blood implementation of the Wincontainer Console server. It ports the Go HTTP API surface and reuses the existing `web/` frontend assets.

## Status

Implemented:
- Fixture adapter: `/healthz`, `/api/snapshot`, `/api/inspect`, `/api/logs`, `/api/exec`, `/api/action`, `/api/templates` (empty fixture), `/api/diagnostics`, and the static frontend
- Stateful Streamable HTTP MCP relay (`WINCONTAINER_MCP_URL`) with server-side `Mcp-Session-Id`, SSE parsing, NDJSON list normalization, and live inspect/logs/exec/action calls
- Live container/image/network/volume normalization for the existing frontend
- **Stacks / Compose Projects**: `/api/stacks`, `/api/stacks/review`, `/api/stacks/apply`, `/api/stacks/import` bridged to Wincontainer's REST API (`/api/compose/projects*`), with a Stacks page in the web UI for listing saved projects, pasting a Compose YAML to import, requesting the redacted Compatibility Review, and applying Up / Restart / Stop / Down / Remove with the single-use review token
- REST base URL comes from `WINCONTAINER_API_URL`, otherwise derived from `WINCONTAINER_MCP_URL` (default `http://127.0.0.1:5123`)

Still pending:
- Live template catalog fetch and Compose parsing (`/api/templates`)
- Diagnostics REST probes against the Wincontainer REST service
- Embedding the `web/` assets into the compiled binary
- Route-level tests for every API handler

## Run

```powershell
blood check
blood test
blood lint
blood build wincontainer_console.main -o console.exe
$env:WINCONTAINER_CONSOLE_WEB = "web"
.\console.exe
```

Open `http://127.0.0.1:8080`.

Connect to Wincontainer MCP:

```powershell
$env:WINCONTAINER_MCP_URL = "http://127.0.0.1:5123/mcp"
$env:WINCONTAINERS_SERVICE_TOKEN = "..." # optional, only when the service requires a token
.\console.exe
```

Without `WINCONTAINER_MCP_URL`, the server uses seeded fixture data and does not modify a runtime. `PORT` overrides the default `8080`; `WINCONTAINER_CONSOLE_WEB` overrides the `web` asset directory.
