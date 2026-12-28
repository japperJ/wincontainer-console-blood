# Companion Agent

The Companion Agent is the .NET 10 C# host for the LAN-facing side of Wincontainer Console. Ticket #4 introduces the single executable foundation; later tickets add pairing, the authenticated proxy/API, and Gateway mode to the same artifact.

## Solution layout

- `WincontainerConsole.slnx` — solution containing:
  - `src/WincontainerConsole.Core` — protocol constants, DTOs, DPAPI helper, and SPKI fingerprint helper.
  - `src/WincontainerConsole.App` — console executable `wincontainer-console-host.exe`. Agent mode, settings, identity store, HTTPS host, and CLI live here.
  - `tests/WincontainerConsole.Tests` — black-box process/HTTP/CLI integration tests (xUnit). Tests launch the real executable on ephemeral loopback ports with temporary state.
- The Blood package in the repository root remains the existing console implementation and is unchanged by the host work.

The host targets `net10.0-windows` with RID `win-x64` and is configured for self-contained single-file publishing:

```powershell
dotnet build WincontainerConsole.slnx
dotnet test WincontainerConsole.slnx
dotnet publish src/WincontainerConsole.App/WincontainerConsole.App.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:DebugType=None -p:DebugSymbols=false -o publish/win-x64
```

## CLI contract

```text
wincontainer-console-host agent [run] [--state-dir <path>] [--port <port>] [--upstream <url>]
wincontainer-console-host agent status [--state-dir <path>] [--port <port>] [--upstream <url>]
wincontainer-console-host agent renew-cert [--state-dir <path>] [--port <port>] [--upstream <url>]
wincontainer-console-host agent reset [--state-dir <path>] [--port <port>] [--upstream <url>]
```

- `agent` and `agent run` start the HTTPS listener and run until Ctrl+C.
- `agent status` is headless: it loads or creates the identity, probes upstream reachability, writes one JSON object to stdout, and exits. It does not start the listener.
- `agent renew-cert` reissues the self-signed TLS certificate with the existing key pair, preserves `DeviceId`, then prints the same status JSON.
- `agent reset` is the explicit identity reset/reinstall: it generates a new RSA key pair, certificate, `DeviceId`, and SPKI fingerprint, while preserving `config.json`, then prints status JSON.
- Exit codes: `0` success, `1` state/data/IO/crypto failure, `2` invalid usage/configuration, `3` listener port already in use. Errors go to stderr; stdout stays clean for JSON output.
- Reserved command names for later tickets are `agent pair`, `agent unpair`, and Gateway mode (not implemented in ticket #4). Keep these on the same executable.

### Defaults, environment, and config overrides

Resolution order for every setting is **CLI flag > environment variable > `config.json` in the state directory > built-in default**. Explicit non-empty environment/CLI values override config and defaults. Relative state directories are resolved to absolute paths before reading `config.json`.

| Setting | CLI flag | Environment variable | `config.json` key | Default |
| --- | --- | --- | --- | --- |
| State directory | `--state-dir <path>` | `WINCONTAINER_AGENT_STATE_DIR` | — (file lives there) | `%LOCALAPPDATA%\Wincontainer\CompanionAgent` |
| HTTPS listen port | `--port <port>` | `WINCONTAINER_AGENT_PORT` | `listenPort` (number) | `5443` |
| Loopback upstream | `--upstream <url>` | `WINCONTAINER_AGENT_UPSTREAM` | `upstream` (string) | `http://127.0.0.1:5123` |

Example `config.json`:

```json
{
  "listenPort": 5443,
  "upstream": "http://127.0.0.1:5123"
}
```

Validation: ports must be integers `1..65535`; upstream must be an absolute `http` or `https` URL whose host is `localhost` or a loopback IP, with no userinfo, path, query, or fragment (trailing `/` is normalized away). Invalid config, port, or upstream exits `2` with a message on stderr and no stdout. Environment variables and `config.json` are intended to make test runs and non-default installs deterministic without modifying per-user defaults.

## Identity and TLS

State directory files:

- `identity.key.dpapi` — PKCS#8 RSA-2048 private key protected with current-user Windows DPAPI (`ProtectedData.Protect`, `DataProtectionScope.CurrentUser`). No plaintext PEM/DER private key is written to disk or emitted by the CLI.
- `identity.cert.der` — self-signed DER TLS certificate (public certificate only, no private key).
- `state.json` — device state, currently `{ "deviceId": "<guid>" }`.
- `config.json` — optional operator settings described above.

First run generates the key pair, a self-signed TLS certificate, and a new `DeviceId`. The certificate uses CN `Wincontainer Companion Agent`, SHA-256/RSA, `serverAuth` EKU, a one-year validity, and subject alternative names covering the PC DNS hostname/machine name and current IPv4 addresses (loopback plus active interface/DNS IPv4 addresses). The serving certificate is loaded into memory through PKCS#12 with a random ephemeral password; private key material is never written as an unprotected file.

If an existing certificate is missing, corrupt, belongs to another key, expires within 30 days, or lacks the required SAN entries, it is reissued with the **existing key pair**, preserving the SPKI fingerprint and `DeviceId`. `agent renew-cert` forces that same-key reissue. Only `agent reset` or deleting/reinstalling into empty state generates a new key pair and rotates the fingerprint. Missing key/state files are reported as incomplete identity state; run `agent reset` to recover.

## Listener, health, and status

- Listener: HTTPS via Kestrel bound to `0.0.0.0:<port>` (all IPv4 interfaces), default `5443`, configured by the resolution rules above. If the port is in use, the process prints `Port <n> is already in use...` to stderr and exits `3`; it never silently remaps the port.
- `GET /agent/health` is unauthenticated and returns only:

```json
{"product":"Wincontainer Companion Agent","protocolVersion":"1"}
```

No other fields, headers requiring credentials, or certificate details are exposed by this endpoint.

- Status JSON (stdout of `agent status`, `agent renew-cert`, `agent reset`):

```json
{
  "paired": false,
  "listener": "https://0.0.0.0:5443",
  "upstream": "http://127.0.0.1:5123",
  "upstreamReachable": false,
  "protocolVersion": "1",
  "fingerprint": "XXXX XXXX XXXX XXXX XXXX XXXX XXXX XXXX"
}
```

`paired` is currently `false` because pairing is introduced by later tickets. `upstreamReachable` is a short-timeout (1 s) `GET /` probe: any HTTP response counts as reachable, and connection/proxy failures count as unreachable. `fingerprint` is the short grouped SPKI fingerprint: SHA-256 over the certificate's SubjectPublicKeyInfo, first 16 bytes, uppercase hex in eight 4-character groups separated by spaces. Status output never includes the private key, Device Token, pairing code, or other secrets.

## Extension seams for later tickets (#5–#8, #14)

- **Shared artifact and solution**: add Gateway mode under the same `WincontainerConsole.App` executable and share protocol DTOs/constants in `WincontainerConsole.Core`. CLI dispatch in `CliApplication` is the place to add `agent pair`, `agent unpair`, and `gateway` mode.
- **Settings**: extend `AgentSettings.Resolve`/`AgentSettings` with any pairing or gateway settings using the same CLI > env > config > default precedence and validation-to-exit-2 behavior.
- **Identity**: `AgentIdentityStore` owns key/certificate/state lifecycle and exposes `LoadOrCreate`, `RenewCertificate`, and `Reset`. Pairing state should live alongside `state.json` (or extend it with backward-compatible defaults) and must be cleared by `Reset`; renewal must continue preserving the key pair and `DeviceId`.
- **HTTP host**: `AgentHost` owns the Kestrel HTTPS listener and currently maps only `/agent/health`. Add authenticated/pairing/proxy routes there; keep `/agent/health` unauthenticated and minimal. Preserve `AgentPortInUseException` and exit-code mapping.
- **Status**: `AgentStatusService` is the single place that assembles status JSON; replace the `paired: false` placeholder with real pairing state and keep the six-field redacted shape/extensions documented.
- **Testing**: black-box tests use `TestSupport.cs` (`AgentProcess`, `RunCliAsync`, `StubHttpServer`, ephemeral ports, and `.test-tmp/` temp state). Keep tests on public process/HTTP/CLI seams and avoid admin/firewall changes.
