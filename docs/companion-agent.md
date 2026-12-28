# Companion Agent

The Companion Agent is the .NET 10 C# host for the LAN-facing side of Wincontainer Console. It implements device identity plus the Pairing and Device Token lifecycle; later tickets add the authenticated proxy/API and Gateway mode to the same artifact.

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
wincontainer-console-host agent pair [--state-dir <path>] [--port <port>] [--upstream <url>]
wincontainer-console-host agent unpair [--state-dir <path>] [--port <port>] [--upstream <url>]
wincontainer-console-host agent renew-cert [--state-dir <path>] [--port <port>] [--upstream <url>]
wincontainer-console-host agent reset [--state-dir <path>] [--port <port>] [--upstream <url>]
```

- `agent` and `agent run` start the HTTPS listener and run until Ctrl+C.
- `agent status` is headless: it loads or creates the identity, probes upstream reachability, writes one JSON object to stdout, and exits. It does not start the listener.
- `agent pair` is headless: it loads or creates the identity and issues a new random, single-use, eight-character Pairing Code valid for five minutes, replacing any previous unused code. It writes one JSON object to stdout and exits without starting the listener:

```json
{
  "pairingCode": "ABCD2345",
  "lanUrl": "https://192.168.1.20:5443",
  "fingerprint": "XXXX XXXX XXXX XXXX XXXX XXXX XXXX XXXX"
}
```

  `lanUrl` uses the first active non-loopback IPv4 address (skipping link-local addresses), falling back to `127.0.0.1`. The output never includes a Device Token.
- `agent unpair` revokes the active Device Token and clears any pending Pairing Code, then prints the same status JSON. Repeated unpair is a successful no-op.
- `agent renew-cert` reissues the self-signed TLS certificate with the existing key pair, preserves `DeviceId` and pairing state (including the active Device Token), then prints the same status JSON.
- `agent reset` is the explicit identity reset/reinstall: it generates a new RSA key pair, certificate, `DeviceId`, and SPKI fingerprint, clears pairing state (revoking the active Device Token), preserves `config.json`, then prints status JSON.
- Exit codes: `0` success, `1` state/data/IO/crypto failure, `2` invalid usage/configuration, `3` listener port already in use. Errors go to stderr; stdout stays clean for JSON output.
- Gateway mode is reserved for later tickets on the same executable.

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
- `state.json` — device and pairing state. A fresh or unpaired state only contains the stable device UUID; paired/pending fields are omitted when absent:

```json
{
  "deviceId": "<stable-device-uuid>",
  "deviceTokenHash": "<64-uppercase-hex-sha256>",
  "pairingCodeHash": "<64-uppercase-hex-sha256>",
  "pairingCodeExpiresAt": "<ISO-8601 UTC>",
  "lastConsumedPairingCodeHash": "<64-uppercase-hex-sha256>"
}
```

  `state.lock` serializes cross-process state updates. `deviceTokenHash` is the SHA-256 digest of the single active Device Token; the plaintext token is returned only once by `POST /agent/pair` and is never stored. Pending Pairing Codes are stored only as their SHA-256 digest plus expiry, never in plaintext. `AgentStateStore` validates the UUID and hex hashes and writes state atomically.
- `config.json` — optional operator settings described above.

First run generates the key pair, a self-signed TLS certificate, and a new `DeviceId`. The certificate uses CN `Wincontainer Companion Agent`, SHA-256/RSA, `serverAuth` EKU, a one-year validity, and subject alternative names covering the PC DNS hostname/machine name and current IPv4 addresses (loopback plus active interface/DNS IPv4 addresses). The serving certificate is loaded into memory through PKCS#12 with a random ephemeral password; private key material is never written as an unprotected file.

If an existing certificate is missing, corrupt, belongs to another key, expires within 30 days, or lacks the required SAN entries, it is reissued with the **existing key pair**, preserving the SPKI fingerprint and `DeviceId`. `agent renew-cert` forces that same-key reissue while preserving pairing state and the active Device Token. Only `agent reset` or deleting/reinstalling into empty state generates a new key pair and rotates the fingerprint; it also clears pairing state. Missing key/state files are reported as incomplete identity state; run `agent reset` to recover.

## Pairing and Device Tokens

- The `agent pair` command generates an eight-character uppercase alphanumeric Pairing Code (unambiguous alphabet) valid for five minutes. Issuing a new code replaces any previous pending code. The code is single-use.
- `POST /agent/pair` is unauthenticated, accepts `{"pairingCode":"ABCD2345"}`, and does not contact the upstream Wincontainer endpoint, so it succeeds while Wincontainer is closed or unreachable. On success it returns HTTP 200:

```json
{
  "deviceId": "<stable-device-uuid>",
  "deviceToken": "<random-256-bit-token>",
  "protocolVersion": "1"
}
```

  `deviceId` is the stable UUID from `state.json`; it does not change on re-pair or certificate renewal. `deviceToken` is the standard Base64 encoding of 32 cryptographically random bytes (256 bits); the plaintext is returned only in this response and only stored as its SHA-256 hash.
- Only one Device Token is active. A successful re-pair immediately replaces `deviceTokenHash`, so the previous token is rejected on its next request. `agent unpair` clears the active token hash and any pending code; `agent reset` clears them and creates a new device UUID/key/certificate. Revocation is observed by the running listener on the next request because authentication reads persisted state.
- Invalid, expired, and already-used codes return structured errors with no `deviceToken` and never echo the submitted code:

| Condition | HTTP status | `code` |
| --- | --- | --- |
| Missing/blank/unknown code | `400` | `invalid-pairing-code` |
| Expired code | `410` | `pairing-code-expired` |
| Previously consumed code | `409` | `pairing-code-used` |
| Malformed JSON body | `400` | `invalid-request` |

  Error bodies use `{"error":"<message>","code":"<code>"}`.
- Plaintext Device Tokens and Pairing Codes are never written to stored state, logs, `status`/`pair`/`unpair`/`reset` output, or error responses. The agent host clears logging providers, so it does not emit request credentials.

## Listener, health, and status

- Listener: HTTPS via Kestrel bound to `0.0.0.0:<port>` (all IPv4 interfaces), default `5443`, configured by the resolution rules above. If the port is in use, the process prints `Port <n> is already in use...` to stderr and exits `3`; it never silently remaps the port.
- `GET /agent/health` is unauthenticated and returns only:

```json
{"product":"Wincontainer Companion Agent","protocolVersion":"1"}
```

No other fields, headers requiring credentials, or certificate details are exposed by this endpoint.

- Status JSON (stdout of `agent status`, `agent unpair`, `agent renew-cert`, `agent reset`):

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

`paired` is `true` exactly when an active Device Token hash is stored, and `false` after unpair/reset or before pairing (a pending unused Pairing Code does not make the device paired). `upstreamReachable` is a short-timeout (1 s) `GET /` probe: any HTTP response counts as reachable, and connection/proxy failures count as unreachable. `fingerprint` is the short grouped SPKI fingerprint: SHA-256 over the certificate's SubjectPublicKeyInfo, first 16 bytes, uppercase hex in eight 4-character groups separated by spaces. Status output never includes the private key, Device Token, pairing code, or other secrets.

- Other `/agent/*` paths require a valid `Authorization: Bearer <deviceToken>` header and return HTTP `401` with `{"error":"...","code":"unauthorized"}` when the token is missing, malformed, or no longer active. `/api/*` and `/mcp` are gated the same way; requests with a valid token reach the later proxy routes (currently `404`), while paths outside `/api/*`, `/mcp`, and the dedicated agent endpoints return `404` without exposing data. `GET /agent/health` and `POST /agent/pair` are the only unauthenticated endpoints. A missing/invalid token response also includes `WWW-Authenticate: Bearer` and never reflects the presented credential.

## Extension seams for later tickets (#6–#8, #14)

- **Shared artifact and solution**: add Gateway mode under the same `WincontainerConsole.App` executable and share protocol DTOs/constants in `WincontainerConsole.Core`. CLI dispatch in `CliApplication` already includes `agent pair` and `agent unpair`.
- **Settings**: extend `AgentSettings.Resolve`/`AgentSettings` with any gateway settings using the same CLI > env > config > default precedence and validation-to-exit-2 behavior.
- **Identity and pairing**: `AgentIdentityStore` owns key/certificate/state lifecycle (`LoadOrCreate`, `RenewCertificate`, `Reset`). `AgentStateStore` owns the locked, atomic `state.json` schema, and `AgentPairingService` owns code issuance/consumption and unpair. `Reset` clears pairing state; renewal preserves it.
- **HTTP host**: `AgentHost` owns the Kestrel HTTPS listener, `/agent/health`, `/agent/pair`, and the Bearer token gate (`AgentTokenAuthenticator`). Add proxy/passthrough routes inside the authenticated `/api/*` and `/mcp` surface and keep `/agent/health` unauthenticated and minimal. Preserve `AgentPortInUseException` and exit-code mapping.
- **Status**: `AgentStatusService` is the single place that assembles status JSON; `paired` reflects the persisted active Device Token hash. Keep the six-field redacted shape/extensions documented.
- **Testing**: black-box tests use `TestSupport.cs` (`AgentProcess`, `RunCliAsync`, `StubHttpServer`, ephemeral ports, and `.test-tmp/` temp state). Keep tests on public process/HTTP/CLI seams and avoid admin/firewall changes.
