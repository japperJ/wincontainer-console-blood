# Wincontainer Console (Blood)

A Blood implementation of the Wincontainer Console server, maintained separately from the original Go console at `japperJ/wincontainer-console`. It ports the Go HTTP API surface and serves the bundled `web/` frontend assets.

## Status

Implemented:
- **Explicit Local Device**: every device-scoped browser API route requires `X-Wincontainer-Device` and resolves the device per request (missing gives a structured `400 device-required`, unknown gives `404 device-unknown`). The only device is the immutable Local Device `local`, displayed as `This PC`.
- Device-independent routes work without the header: static assets, `/healthz`, `/api/devices`, `/api/devices/active`, and the device management placeholder routes (`/api/devices/{id}`, `/api/devices/{id}/test`).
- Stateful Streamable HTTP MCP relay (`WINCONTAINER_MCP_URL`) with server-side per-device, lazily initialized `Mcp-Session-Id` sessions, SSE parsing, NDJSON list normalization, and live inspect/logs/exec/action calls
- REST base URL precedence: `WINCONTAINER_API_URL`, otherwise derived from `WINCONTAINER_MCP_URL` (with `/mcp` removed), default `http://127.0.0.1:5123`. `WINCONTAINERS_SERVICE_TOKEN` and custom Host forwarding are preserved.
- Structured connection errors (for example `502 wincontainer-not-running`) with no automatic fixture fallback. The web UI shows an explicit offline alert naming the active device and a Retry action.
- **Explicit read-only Fixture Mode**: opt-in only with `WINCONTAINER_CONSOLE_FIXTURES=1`. Exposes one synthetic read-only `demo` ("Demo Device") backed by fixture data without contacting the Console Gateway or Wincontainer, marks responses and the UI as fixture-sourced, rejects mutations with `403 fixture-read-only`, and shows a persistent Fixture Mode banner with mutation controls disabled. Real devices never fall back to fixture data.
- Live container/image/network/volume normalization for the existing frontend
- **Stacks / Compose Projects**: `/api/stacks`, `/api/stacks/review`, `/api/stacks/apply`, `/api/stacks/import` bridged to Wincontainer's REST API (`/api/compose/projects*`), with a Stacks page in the web UI for listing saved projects, pasting a Compose YAML to import, requesting the redacted Compatibility Review, and applying Up / Restart / Stop / Down / Remove with the single-use review token
- **Containers and Images tabs** mirror the Wincontainer `.exe`: grouped container list with start/stop/remove actions, LAN access, and Logs/Inspect/Shell/Files detail tabs; image list with in-use indicators, inspect, delete, update/pull with container recreation, and Build from Dockerfile with masked build arguments, output, and cancellation

Still pending:
- Live template catalog fetch and Compose parsing (`/api/templates`)
- Remote Device transport, management, and routing (placeholder management routes return structured `503 console-gateway-unavailable`)
- Embedding the `web/` assets into the compiled binary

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

Without `WINCONTAINER_MCP_URL`, the server talks directly to Wincontainer's REST API at `WINCONTAINER_API_URL` (default `http://127.0.0.1:5123`). If the Local Device cannot be reached, the API returns a structured connection error and the UI shows an offline banner with Retry; no fixture data is served. `PORT` overrides the default `8080`; `WINCONTAINER_CONSOLE_WEB` overrides the `web` asset directory.

To run the explicit read-only demo without a Wincontainer runtime, set `WINCONTAINER_CONSOLE_FIXTURES=1` before starting the server. Fixture Mode is off unless the variable is exactly `1`, and all live device paths remain disabled while it is on.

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

Open `http://localhost:8096` for the live console. The relay must stay running while the container is in live mode; without a reachable runtime the consolidated device-scoped API reports a structured `502 wincontainer-not-running` error and the UI shows the offline/Retry state.

## Companion Agent (.NET 10 host)

The .NET 10 C# companion host lives in `WincontainerConsole.slnx` (`src/WincontainerConsole.Core`, `src/WincontainerConsole.App`, `tests/WincontainerConsole.Tests`) and builds as `wincontainer-console-host.exe`.

```powershell
dotnet build WincontainerConsole.slnx
dotnet test WincontainerConsole.slnx
.\src\WincontainerConsole.App\bin\Debug\net10.0-windows\wincontainer-console-host.exe agent
.\src\WincontainerConsole.App\bin\Debug\net10.0-windows\wincontainer-console-host.exe agent status
```

See [docs/companion-agent.md](docs/companion-agent.md) for commands, environment/config overrides, state and DPAPI details, `/agent/health`, status JSON, renewal/reset behavior, and extension seams for later tickets.
