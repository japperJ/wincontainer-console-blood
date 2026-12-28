# Wincontainer Console (Blood)

A Blood implementation of the Wincontainer Console server, maintained separately from the original Go console at `japperJ/wincontainer-console`. It ports the Go HTTP API surface and serves the bundled `web/` frontend assets.

## Status

Implemented:
- Fixture adapter: `/healthz`, `/api/snapshot`, `/api/inspect`, `/api/logs`, `/api/exec`, `/api/action`, `/api/templates` (empty fixture), `/api/diagnostics`, and the static frontend
- Stateful Streamable HTTP MCP relay (`WINCONTAINER_MCP_URL`) with server-side `Mcp-Session-Id`, SSE parsing, NDJSON list normalization, and live inspect/logs/exec/action calls
- Live container/image/network/volume normalization for the existing frontend
- **Stacks / Compose Projects**: `/api/stacks`, `/api/stacks/review`, `/api/stacks/apply`, `/api/stacks/import` bridged to Wincontainer's REST API (`/api/compose/projects*`), with a Stacks page in the web UI for listing saved projects, pasting a Compose YAML to import, requesting the redacted Compatibility Review, and applying Up / Restart / Stop / Down / Remove with the single-use review token
- **Containers and Images tabs** mirror the Wincontainer `.exe`: grouped container list with start/stop/remove actions, LAN access, and Logs/Inspect/Shell/Files detail tabs; image list with in-use indicators, inspect, delete, update/pull with container recreation, and Build from Dockerfile with masked build arguments, output, and cancellation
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

### Native Windows (recommended)

Wincontainer's service listens on Windows loopback only, so running the console natively on Windows gives a direct connection with no relay or container networking:

```powershell
.\run-native.ps1
```

The helper defaults to `PORT=8096` and `WINCONTAINER_MCP_URL=http://127.0.0.1:5123/mcp`, then opens `http://localhost:8096`.

Connect to Wincontainer MCP:

```powershell
$env:WINCONTAINER_MCP_URL = "http://127.0.0.1:5123/mcp"
$env:WINCONTAINERS_SERVICE_TOKEN = "..." # optional, only when the service requires a token
.\console.exe
```

Without `WINCONTAINER_MCP_URL`, the server uses seeded fixture data and does not modify a runtime. `PORT` overrides the default `8080`; `WINCONTAINER_CONSOLE_WEB` overrides the `web` asset directory.

## Run in Wincontainer

Build the Linux image (multi-stage: Ubuntu 24.04 + clang/lld + Blood v0.0.25 builds the binary, then a slim Ubuntu runtime copies it and `web/`):

```powershell
# Through the Wincontainer MCP server
build_image(tag="wincontainer-console-blood:latest", contextPath="C:\\path\\to\\wincontainer-console-blood")
```

Wincontainer's service listens on `127.0.0.1:5123` only, so a container cannot reach it directly. `tools/relay.py` is a small TCP relay on the Windows host that forwards a LAN-facing port to loopback and rewrites the `Host` header to the loopback authority so Wincontainer's authority check accepts it:

```powershell
python tools\relay.py   # listens on 0.0.0.0:15123 -> 127.0.0.1:5123
```

Run the container with the reachable Windows LAN address (example `192.168.50.159`):

```powershell
run_container(
  image="wincontainer-console-blood:latest",
  name="wincontainer-console-blood",
  ports="8096:8080",
  env="PORT=8080,WINCONTAINER_MCP_URL=http://192.168.50.159:15123/mcp,WINCONTAINER_API_URL=http://192.168.50.159:15123"
)
```

Open `http://localhost:8096` for the live console. The relay must stay running while the container is in live mode; without the env vars the container falls back to fixture mode.

## Companion Agent (.NET 10 host)

The .NET 10 C# companion host lives in `WincontainerConsole.slnx` (`src/WincontainerConsole.Core`, `src/WincontainerConsole.App`, `tests/WincontainerConsole.Tests`) and builds as `wincontainer-console-host.exe`.

```powershell
dotnet build WincontainerConsole.slnx
dotnet test WincontainerConsole.slnx
.\src\WincontainerConsole.App\bin\Debug\net10.0-windows\wincontainer-console-host.exe agent
.\src\WincontainerConsole.App\bin\Debug\net10.0-windows\wincontainer-console-host.exe agent status
```

See [docs/companion-agent.md](docs/companion-agent.md) for commands, environment/config overrides, state and DPAPI details, `/agent/health`, status JSON, renewal/reset behavior, and extension seams for later tickets.
