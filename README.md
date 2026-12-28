# Wincontainer Console (Blood)

A Blood implementation of the Wincontainer Console server, maintained separately from the original Go console at `japperJ/wincontainer-console`. It ports the Go HTTP API surface and serves the bundled `web/` frontend assets.

## Status

Implemented:
- **Explicit Device context**: every device-scoped browser API route requires `X-Wincontainer-Device` and resolves the device per request (missing gives structured `400 device-required`). `local` is the immutable Local Device ("This PC"); any other id is routed to the Console Gateway, which owns the Remote Device registry and returns structured errors such as `404 device-not-found`. Remote calls to local-only routes return `403 device-local-only`.
- Device-independent routes work without the header: static assets, `/healthz`, and device management (`GET /api/devices`, `PUT /api/devices/active`, `POST /api/devices`, `PUT/DELETE /api/devices/{id}`, `POST /api/devices/{id}/test`). Management requests and errors are forwarded to the Console Gateway with their structured bodies preserved.
- **Remote safety guardrails**: Device-Local routes (image build start/status/cancel, build-context folder browsing, image recreate, container LAN access-info, and runtime process statistics) return `403` with code `device-local-only` and message `Not available on a Remote Device in this version` for Remote Devices, while Local Device behavior is unchanged and API-backed container access updates remain available through the Gateway. The UI disables those Remote controls with the same inline notice, surfaces direct backend rejections, and never presents Console PC device-local data for a Remote Device. Local image build jobs are keyed to the Local Device and keep running across device switches for monitoring and cancellation. Destructive confirmations and action surfaces name the Active Device before confirming.
- **Local vs Remote routing**: the Local Device talks directly to Wincontainer via existing `WINCONTAINER_MCP_URL` / `WINCONTAINER_API_URL` settings (with `WINCONTAINERS_SERVICE_TOKEN` and custom Host forwarding) and keeps working when the Gateway is down. Remote Devices route REST and MCP through the Gateway at `/d/{deviceId}/api/...` and `/d/{deviceId}/mcp`; the Console stores no remote tokens or TLS material.
- Console Gateway URL resolution: `WINCONTAINER_GATEWAY_URL` (alias `WINCONTAINER_CONSOLE_GATEWAY_URL`), otherwise derived from the Gateway bind/port settings (`WINCONTAINER_GATEWAY_BIND`/`WINCONTAINER_GATEWAY_PORT`, default `http://127.0.0.1:5444`). When the Gateway is unreachable, remote data calls and device management return structured `503 console-gateway-unavailable`.
- Stateful Streamable HTTP MCP relay (`WINCONTAINER_MCP_URL` for Local, Gateway `/d/{deviceId}/mcp` for Remote) with lazy per-device `Mcp-Session-Id` sessions and independent JSON-RPC request id sequences. Sessions are never shared across devices and a device's MCP state is evicted when the device is removed through Console management. SSE parsing, NDJSON list normalization, and live inspect/logs/exec/action calls are unchanged.
- REST base URL precedence for the Local Device: `WINCONTAINER_API_URL`, otherwise derived from `WINCONTAINER_MCP_URL` (with `/mcp` removed), default `http://127.0.0.1:5123`. Remote REST bases are Gateway `/d/{deviceId}` prefixes.
- **Persistent Device switcher**: the top bar shows the Active Device's display name, Remote Device host/IP, connection state, and Wincontainer/WSLC version when known. The menu lists the Local Device and paired Remote Devices, highlights the active one, and links to Manage Devices and Add Windows Device. Inactive Remote Devices are probed when the menu opens, after a switch, and by Edit (address changes only) or Test Connection (about three-second timeout); adding a device uses the pairing response's probe result, and a display-name-only edit contacts no device. Switching stops timers and in-flight read polling, closes detail views and dialogs, clears previous-device data, persists the Active Device, reloads all views, and reattaches polling without stale-data flash. Switching is blocked only while a foreground mutation is running; background reads and local builds never block it. The last Active Device is restored on reload; missing or removed devices fall back to the Local Device. Fixture Mode exposes only the synthetic demo device.
- **Add Windows Device and Manage Devices UI**: the Add dialog collects display name, host/IP, port (default `5443`), pairing code, and certificate fingerprint confirmation, validates them client-side, and surfaces validation, fingerprint mismatch, pairing, connection, and Gateway errors without partial saves. A successful pair adds the device to the switcher and Manage list with its state, Wincontainer version, and container count when available; pairing succeeds while Wincontainer is stopped and reports `wincontainer-not-running` instead of failing the add. Manage Devices lists the Local Device (no edit, test, or remove actions) and Remote Devices with Add, Edit, Test Connection, and Remove actions and per-state explanations for failures. Editing a display name works offline without contacting the device. Editing host/port keeps the Gateway-stored credentials and certificate pin, probes the new address through the Gateway, saves an unreachable new address offline, rejects a different certificate key while retaining the old address, and never re-pins automatically. Remove requires confirmation that only the local record and credentials are forgotten, and falls back to the Local Device when the removed device was active. Gateway unavailability is reported explicitly for management actions; Device Tokens, pairing secrets, and certificate pins are never stored in or displayed by the browser.
- Structured connection errors (for example `502 wincontainer-not-running`) with no automatic fixture fallback. The web UI shows an explicit offline alert naming the active device and a Retry action on every page, while the switcher remains usable and never substitutes fixture data.
- **Explicit read-only Fixture Mode**: opt-in only with `WINCONTAINER_CONSOLE_FIXTURES=1`. Exposes one synthetic read-only `demo` ("Demo Device") backed by fixture data without contacting the Console Gateway or Wincontainer, marks responses and the UI as fixture-sourced, rejects mutations with `403 fixture-read-only`, and shows a persistent Fixture Mode banner with mutation controls disabled. Real devices never fall back to fixture data.
- Live container/image/network/volume normalization for the existing frontend
- **Stacks / Compose Projects**: `/api/stacks`, `/api/stacks/review`, `/api/stacks/apply`, `/api/stacks/import` bridged to Wincontainer's REST API (`/api/compose/projects*`), with a Stacks page in the web UI for listing saved projects, pasting a Compose YAML to import, requesting the redacted Compatibility Review, and applying Up / Restart / Stop / Down / Remove with the single-use review token
- **Containers and Images tabs** mirror the Wincontainer `.exe`: grouped container list with start/stop/remove actions, LAN access, and Logs/Inspect/Shell/Files detail tabs; image list with in-use indicators, inspect, delete, update/pull with container recreation, and Build from Dockerfile with masked build arguments, output, and cancellation

- **Diagnostics**: `/api/diagnostics` reports the requested device, resolved/active device identity, device kind, and connection state (`ready`, `wincontainer-not-running`, `device-not-found`, `device-offline`, `pairing-revoked`, `console-gateway-unavailable`, etc.) without exposing tokens, credentials, or TLS material.

Still pending:
- Live template catalog fetch and Compose parsing (`/api/templates`)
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

To serve Remote Devices, run the Console Gateway (`wincontainer-console-host gateway run`) and point the Console at it:

```powershell
$env:WINCONTAINER_GATEWAY_URL = "http://127.0.0.1:5444" # optional if using default bind/port
.\console.exe
```

Device management and all Remote Device API/MCP traffic then go through the Gateway. If the Gateway is stopped, Remote Device calls and device management return structured `503 console-gateway-unavailable`, while Local Device REST/MCP stays direct and continues to work.

To run the explicit read-only demo without a Wincontainer runtime, set `WINCONTAINER_CONSOLE_FIXTURES=1` before starting the server. Fixture Mode is off unless the variable is exactly `1`, and all live device paths remain disabled while it is on; Fixture Mode makes no Gateway or Wincontainer calls regardless of configured URLs.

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
