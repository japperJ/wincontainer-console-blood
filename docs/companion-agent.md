# Companion Agent

The Companion Agent is the .NET 10 C# host for the LAN-facing side of Wincontainer Console. It implements device identity, the Pairing and Device Token lifecycle, the authenticated reverse proxy to loopback Wincontainer, and the loopback Console Gateway that pairs and manages Remote Devices.

## Solution layout

- `WincontainerConsole.slnx` — solution containing:
  - `src/WincontainerConsole.Core` — protocol constants, DTOs, DPAPI helper, and SPKI fingerprint helper.
  - `src/WincontainerConsole.App` — console executable `wincontainer-console-host.exe`. Agent mode, Console Gateway mode, settings, identity/registry stores, HTTPS/HTTP hosts, authenticated upstream proxy, and CLI live here.
  - `tests/WincontainerConsole.Tests` — black-box process/HTTP/CLI integration tests (xUnit), plus narrow internal unit tests for failure-mapping branches that registry normalization makes unreachable through a process. Tests launch the real executable on ephemeral loopback ports with temporary state.
- The Blood package in the repository root remains the Console server implementation. Host packaging and installation do not modify Wincontainer.

The host targets `net10.0-windows` with RID `win-x64` and is configured for self-contained single-file publishing. The release script publishes the single artifact used by both Agent and Gateway modes:

```powershell
dotnet build WincontainerConsole.slnx
dotnet test WincontainerConsole.slnx
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\publish-release.ps1
```

`scripts\publish-release.ps1` clears its output directory, publishes to `publish\win-x64` by default, and verifies the directory contains exactly one `wincontainer-console-host.exe`. It supports `-OutputDirectory`, `-Version`, and `-DryRun`. `-Version` accepts a semantic version such as `v1.0.0` or `1.2.3-rc.1`, strips a leading `v`/`V`, validates the value, and embeds it as the assembly version (`-p:ConsoleBuildVersion=<version>`); builds published without `-Version` use the development fallback `0.0.0-dev`. Informational `+commit` metadata is omitted from the reported version. The equivalent direct publish (for a release build) is:

```powershell
dotnet publish src/WincontainerConsole.App/WincontainerConsole.App.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:DebugType=None -p:DebugSymbols=false -o publish/win-x64
# Release workflow equivalent with an embedded build version:
dotnet publish src/WincontainerConsole.App/WincontainerConsole.App.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:DebugType=None -p:DebugSymbols=false -p:ConsoleBuildVersion=1.0.0 -o publish/win-x64
```

Installation scripts create non-elevated per-user sign-in tasks and the explicit firewall rule; see [operator-guide.md](operator-guide.md).

## CLI contract

```text
wincontainer-console-host agent [run] [--state-dir <path>] [--port <port>] [--upstream <url>]
wincontainer-console-host agent status [--state-dir <path>] [--port <port>] [--upstream <url>]
wincontainer-console-host agent pair [--state-dir <path>] [--port <port>] [--upstream <url>]
wincontainer-console-host agent unpair [--state-dir <path>] [--port <port>] [--upstream <url>]
wincontainer-console-host agent renew-cert [--state-dir <path>] [--port <port>] [--upstream <url>]
wincontainer-console-host agent reset [--state-dir <path>] [--port <port>] [--upstream <url>]
wincontainer-console-host update apply --target <installed-exe> --source <downloaded-exe> --sha256 <hex> --pid <old-pid> --version <semver> [--task-name <name>] [--state-dir <path>]
wincontainer-console-host gateway [run] [--state-dir <path>] [--port <port>] [--bind <address>]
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
- `update apply` is the self-update helper invoked by the staged new executable (not normally run by hand). It validates its arguments, waits up to 30 seconds for the installing Agent process to exit, backs up the installed executable, copies and verifies the staged executable, and restarts the Agent scheduled task (falling back to a detached `agent run --state-dir ...` process if task start fails). It writes one JSON result object to stdout; copy/verification failures restore the previous executable, and exit code is `0` only on success. See **Remote self-update** below.
- `gateway` and `gateway run` start the loopback-only Console Gateway HTTP listener and run until Ctrl+C. They serve management APIs only (no Console UI), described under **Console Gateway** below.
- Exit codes: `0` success, `1` state/data/IO/crypto failure, `2` invalid usage/configuration, `3` listener port already in use. Errors go to stderr; stdout stays clean for JSON output.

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
{"product":"Wincontainer Companion Agent","protocolVersion":"1","version":"1.0.0"}
```

`version` is the Agent executable's own build version embedded at publish (`0.0.0-dev` for builds published without `-Version`). The Agent and Gateway share one executable but can be updated independently, so the Agent reports its own version here while the Gateway reports its own version from `GET /api/gateway/version`. No other fields, headers requiring credentials, or certificate details are exposed by this endpoint.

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

## Authenticated proxy

- **Allowed surface:** only `/api/*` paths and the exact `/mcp` endpoint are proxied to the configured loopback upstream. Every other path outside the dedicated agent endpoints returns HTTP `404` with `{"error":"...","code":"not-found"}` and never reaches Wincontainer. The dedicated endpoints are `GET /agent/health`, `POST /agent/pair` (both unauthenticated), and the authenticated `POST /agent/self-update`. Other `/agent/*` paths require a valid Device Token first (`401` when missing or invalid) and return `404` when authenticated. `GET /agent/health` and `POST /agent/pair` are the only unauthenticated endpoints.
- **Authentication:** `/api/*` and `/mcp` require a valid `Authorization: Bearer <deviceToken>` header. A missing, malformed, or no-longer-active token returns HTTP `401` with `WWW-Authenticate: Bearer` and `{"error":"...","code":"unauthorized"}`. The response never reflects the presented credential, and unauthenticated requests are never forwarded upstream. Because authentication reads persisted state per request, re-pairing, `unpair`, and `reset` revoke the previous token immediately.
- **Request forwarding:** every HTTP method is forwarded to the configured loopback upstream with the raw path and query string preserved. Target validation rejects traversal and non-origin-form targets (dot segments, encoded slashes/backslashes, control characters, malformed percent-encoding) with `404` before proxying. The Device Token is removed entirely by stripping the inbound `Authorization` header; it is never forwarded upstream. The `Host` header is rewritten to the upstream authority. Other end-to-end headers, request bodies, and content headers are preserved; hop-by-hop headers (including headers nominated by `Connection`) and `Expect` are not forwarded.
- **Response forwarding:** upstream status codes, reason phrases, headers (including multi-value headers such as `Set-Cookie`), and bodies are returned unchanged except that hop-by-hop and Connection-nominated response headers are removed. Redirects are not followed, cookies are not stored, and automatic decompression is disabled so streams pass through as-is.
- **Streaming:** requests and responses stream incrementally without buffering the complete body. Upstream response headers are awaited with `ResponseHeadersRead`, response buffering is disabled, and each upstream read is written and flushed immediately, preserving REST SSE and MCP NDJSON streaming without truncation.
- **Upstream unavailable:** if Wincontainer is stopped or unreachable before response headers arrive, proxied calls return HTTP `502` with `{"error":"Wincontainer upstream is unavailable.","code":"upstream-unavailable"}`. The agent process stays running and continues to answer `GET /agent/health`, pairing, and authenticated agent routes. If a streaming response fails after headers are sent, the proxied connection is aborted.
- **Secret handling:** the Device Token is only accepted on inbound requests, never forwarded upstream, and never written to logs, state files, error responses, or status output. The host clears logging providers so request credentials are not emitted.

## Remote self-update

- `POST /agent/self-update` requires a valid Device Token (Bearer). It accepts only `Content-Type: application/octet-stream`, exactly one `X-Wincontainer-Update-Version` header containing a normalized semantic version without a leading `v` (for example `1.2.3` or `1.2.3-rc.1`), and exactly one lowercase 64-character `X-Wincontainer-Update-Sha256` header. The body must be a non-empty Windows executable (`MZ` header) of at most 300 MiB.
- Validation/error responses use the structured `{"error":"...","code":"..."}` format: `415 unsupported-media-type`, `400 update-invalid` (missing/invalid headers, empty/incomplete body, not a Windows executable), `413 update-too-large`, `409 update-unsupported` (the running executable is not an installed file named `wincontainer-console-host.exe`), `400 update-hash-mismatch`, `409 update-in-progress` (one update at a time), `500 update-failed` (staging I/O failure), and `500 update-launch-failed`. Older Agents without this endpoint return `404`.
- On success the Agent stages the verified executable at `<state>\updates\staged-<guid>\wincontainer-console-host.exe`, writes `updates\pending-update.json`, launches the staged executable as the `update apply` helper, returns `202` with `{"status":"accepted","version":"...","sha256":"..."}`, and shuts down after a short delay. The helper waits for the old process to exit (up to 30 seconds; on timeout the installed executable is left unchanged), backs up the target to `<target>.update-backup`, copies the staged executable, and verifies the copied SHA-256. Copy/hash failures restore the previous executable (reporting `rollback-failed` with the backup path if restoration also fails). It then restarts the scheduled task named by the Agent (the recorded `agent-task-name` marker or the default `Wincontainer Companion Agent` name), falling back to a detached `agent run --state-dir ...` process if the task cannot be started. A restart failure reports `restart-failed` with the new executable applied but the Agent not running.
- Self-update replaces only the Agent executable and does not rotate identity or modify `state.json`, keys, certificate, pairing, or configuration. Pairing identity and state are preserved; no re-pairing or manual setup rerun on the VM is needed. If the helper or restart fails, rerun the manual installer as recovery. The update helper does not cover the Gateway, Console server, Wincontainer, or containers.

## Console Gateway

`wincontainer-console-host gateway [run]` runs the Console Gateway in the same executable. It is a headless, loopback-only HTTP control point for the persistent per-user Device Registry; it serves no Console UI (UI paths return `404`).

### Gateway settings

Resolution order is **CLI flag > environment variable > `config.json` in the Gateway state directory > built-in default**.

| Setting | CLI flag | Environment variable | `config.json` key | Default |
| --- | --- | --- | --- | --- |
| State directory | `--state-dir <path>` | `WINCONTAINER_GATEWAY_STATE_DIR` | — (file lives there) | `%LOCALAPPDATA%\Wincontainer\ConsoleGateway` |
| Listen port | `--port <port>` | `WINCONTAINER_GATEWAY_PORT` | `listenPort` (number) | `5444` |
| Bind address | `--bind <address>` | `WINCONTAINER_GATEWAY_BIND` | `bind` (string) | `127.0.0.1` |

- Only loopback bind addresses are accepted: `localhost`, any loopback IPv4/IPv6 literal such as `127.0.0.1`, `127.0.0.2`, or `::1`. A non-loopback address (for example `0.0.0.0`, `::`, or a LAN IP) is refused with exit code `2` and a message on stderr; the listener is never started.
- Ports must be `1..65535`; invalid values or malformed `config.json` exit `2` on stderr.
- A port already in use exits `3` on stderr with no silent remapping.
- The listener binds only the resolved loopback address and port.

### Device Registry storage

The Gateway state directory is created and protected with a dedicated ACL granting full control only to the current user (inheritance protected, no other principals), and `registry.json` inherits that protection. `registry.lock` serializes cross-process updates; registry writes flush a temporary file to disk and atomically move it over `registry.json`. Registry and management responses never contain Device Tokens, token hashes, or certificate pins except where the registry file itself stores its protected metadata.

`registry.json` layout:

```json
{
  "schemaVersion": 1,
  "activeDeviceId": "local",
  "devices": [
    {
      "id": "local",
      "kind": "local",
      "displayName": "This PC"
    },
    {
      "id": "<remote-device-uuid>",
      "kind": "remote",
      "displayName": "Lab PC",
      "host": "192.168.1.20",
      "port": 5443,
      "pinnedSpkiSha256": "<64-uppercase-hex-sha256-of-SPKI>",
      "protectedDeviceToken": "<base64-current-user-DPAPI-blob>",
      "protocolVersion": "1",
      "addedAt": "<ISO-8601 UTC>",
      "updatedAt": "<ISO-8601 UTC>",
      "pairedAt": "<ISO-8601 UTC>"
    }
  ]
}
```

- The Local Device is always present as `id: "local"`, `kind: "local"`, `displayName: "This PC"`, with no host, port, protocol version, timestamps, Device Token, or certificate pin. Tampered Local Device fields in the file are rewritten to this canonical form on startup. It cannot be edited or deleted.
- Each Remote Device's Device Token is encrypted at rest with current-user Windows DPAPI (`ProtectedData.Protect`, `DataProtectionScope.CurrentUser`) and persisted only as `protectedDeviceToken`. No plaintext Device Token is written to disk, logged, or returned by any management response.
- `activeDeviceId` must be `local` or the UUID of a registered Remote Device. Missing or invalid values (including unknown UUIDs) fall back to `local` at startup and the file is rewritten.
- Remote entries are validated and normalized on load; corrupt registry files exit `1` with a message on stderr.

### Management API

All endpoints exchange JSON (`application/json`) and return structured errors as `{"error":"<message>","code":"<code>"}`. Response DTOs omit null fields. Tokens, token hashes, and pins are never included in responses; the host clears Kestrel logging providers so request bodies and credentials are not logged.

- `GET /api/gateway/version` — returns the Gateway's own build metadata. It exposes no registry state, tokens, or pins:

```json
{"product":"Wincontainer Console","version":"1.0.0","protocolVersion":"1"}
```

  `version` is the build version embedded at publish (`0.0.0-dev` for builds published without `-Version`, with `+commit` metadata omitted).

- `GET /api/devices` — returns the resolved active device id and the registry with the Local Device first:

```json
{
  "activeDeviceId": "local",
  "devices": [
    {"id":"local","kind":"local","displayName":"This PC"},
    {"id":"<uuid>","kind":"remote","displayName":"Lab PC","host":"192.168.1.20","port":5443,"protocolVersion":"1","addedAt":"...","updatedAt":"...","pairedAt":"..."}
  ]
}
```

- `PUT /api/devices/active` — accepts `{"deviceId":"local"}` or a device UUID. Validates the id (malformed/empty returns `400 invalid-request`), requires the device to exist (`404 device-not-found`), persists the canonical selection, and returns `{"activeDeviceId":"<resolved-id>"}`.
- `POST /api/devices` — pairs a Remote Device. Request body:

```json
{
  "displayName": "Lab PC",
  "host": "192.168.1.20",
  "port": 5443,
  "pairingCode": "ABCD2345",
  "fingerprint": "XXXX XXXX XXXX XXXX XXXX XXXX XXXX XXXX"
}
```

  `port` defaults to `5443`. `displayName` is required (trimmed, 1–256 characters), `host` is a hostname or IP literal, `pairingCode` is a non-empty code, and `fingerprint` must contain 32 hex characters (the 16-byte short SPKI fingerprint; spaces, `-`, and `:` separators are ignored, case-insensitive).

  Pairing connects to the Companion Agent over TLS without using OS trust, validates the presented leaf certificate's SubjectPublicKeyInfo SHA-256 against the confirmed short fingerprint **before** sending the Pairing Code or storing anything, and pins only the matched full SPKI hash. On mismatch, pairing fails with `409 identity-changed` and stores nothing; the Pairing Code is never sent and the mismatch is rejected before `POST /agent/pair`. Pairing first checks `GET /agent/health` for protocol compatibility, then calls `POST /agent/pair`, saves the encrypted token and pinned metadata only on success, and probes the new device. The request does not require Wincontainer to be running, so pairing succeeds while the upstream is stopped.

  A new UUID returns `201`; pairing an already-known UUID updates that record in place (preserving `addedAt`, refreshing `pairedAt`/`updatedAt`, replacing metadata, pin, and encrypted token) and returns `200`. Success response:

```json
{
  "device": {"id":"<uuid>","kind":"remote","displayName":"Lab PC","host":"192.168.1.20","port":5443,"protocolVersion":"1","addedAt":"...","updatedAt":"...","pairedAt":"..."},
  "test": {
    "deviceId":"<uuid>",
    "state":"ready",
    "wincontainerVersion":"WinContainers WSLC",
    "wslcVersion":"wslc 3.0.5.0",
    "gatewayVersion":"1.0.0",
    "agentVersion":"1.0.0",
    "containerCount":2
  }
}
```

  In a `test` result, `wincontainerVersion` is Wincontainer's reported `/api/health` `appVersion` (which upstream may provide as a product label such as `WinContainers WSLC` rather than a semver), `wslcVersion` is the WSLC runtime version, `gatewayVersion` is the Gateway's own build version, and `agentVersion` is the remote Companion Agent's `GET /agent/health` `version` (absent for older Agents that do not report it). Each version field is present only when the probe is `ready` and that component reported a useful value; failure states omit all version fields and `containerCount`. Pairing failures: `400 invalid-request` for validation errors; `409 identity-changed` for fingerprint mismatch; `409 incompatible-companion` for an unsupported/missing Companion protocol or health response; `502 device-offline` when the Companion is unreachable or times out; `4xx` Agent pairing errors (`invalid-pairing-code`, `pairing-code-used`, `pairing-code-expired`) are propagated with their status and code; malformed/invalid upstream responses return `502 pairing-failed`. Nothing is written to the registry on any failure.

- `PUT /api/devices/{id}` — edits a Remote Device. Body may contain any non-empty subset of `{"displayName":"...","host":"...","port":5443}`; at least one field is required. Display-name-only edits (or host/port equal to the current address) update metadata without contacting the device and return `{"device": {...}}` with no `test` field. When `host` or `port` changes, the candidate address is probed first using the retained pinned SPKI and decrypted Device Token (about 3 s timeout):
  - If the candidate presents a different certificate key (`identity-changed`), the edit is rejected with `409 identity-changed`, and the existing name, address, pin, and token are retained unchanged.
  - Otherwise the new name/address is saved while preserving the pinned SPKI hash, encrypted Device Token, `addedAt`, and `pairedAt`, and the response is `200` with `{"device": {...}, "test": {"deviceId":"...","state":"..."}}`. An unreachable candidate is still saved and reported as `device-offline`.
  - `local` returns `403 local-device-immutable`; malformed or unknown ids return `404 device-not-found`; validation failures return `400 invalid-request`.

- `DELETE /api/devices/{id}` — removes only that Remote Device record. If it was active, `activeDeviceId` falls back to `local`; other devices and active selection are preserved when deleting a non-active device. Returns `{"removedDeviceId":"<uuid>","activeDeviceId":"<resolved-id>"}`. `local` returns `403 local-device-immutable`; malformed or unknown ids return `404 device-not-found`. The device is not contacted.

- `POST /api/devices/{id}/test` — probes a Remote Device without modifying the registry (about 3 s timeout, no partial writes). Returns `{"deviceId":"<uuid>","state":"<state>"}` plus, only when `ready` and reported, `wincontainerVersion`, `wslcVersion`, `gatewayVersion`, `agentVersion`, and `containerCount`. `local` returns `400 invalid-request`; malformed or unknown ids return `404 device-not-found`.
- `GET /api/devices/{id}/update` — returns the latest update job for a Remote Device (see [Remote Companion Agent updates](#remote-companion-agent-updates)), or `{"deviceId":"<uuid>","status":"idle"}` when that device has no job in the current Gateway process. Jobs are retained in memory per device; a Gateway restart returns `idle`. `local` returns `400 local-device-unsupported`; malformed or unknown ids return `404 device-not-found`.
- `POST /api/devices/{id}/update` — starts a self-update for a Remote Device. The JSON body is optional: `{}` or `{"releaseTag":"latest"}` targets the latest stable release, and `{"releaseTag":"v1.2.3"}` targets an exact release tag (strict `vMAJOR.MINOR.PATCH` with optional `-`/`.` pre-release suffix, no surrounding whitespace). Accepted requests return `202` with the job in `queued` state. Errors: `400 invalid-request` for a malformed/non-object body or non-string `releaseTag`; `400 invalid-release-tag`; `400 local-device-unsupported`; `404 device-not-found`; `409 update-in-progress`; `503 update-cancelled` while the Gateway is shutting down. See [Remote Companion Agent updates](#remote-companion-agent-updates).

Probe/test states (`test.state` and the `test` object in pairing/edit responses):

| State | Meaning |
| --- | --- |
| `ready` | TLS certificate matches the pinned SPKI, Companion health reports protocol `1`, and authenticated `/api/health` and `/api/containers` succeeded. |
| `device-offline` | Connection failed, timed out (about 3 s), or the device could not be reached. |
| `identity-changed` | The presented leaf certificate SPKI does not match the pinned SPKI; the token is not sent and a pairing/edit mismatch stores nothing. |
| `pairing-revoked` | The Companion rejected the stored Device Token (`401`/`403`), or the stored DPAPI token could not be decrypted. |
| `wincontainer-not-running` | The Companion is reachable and authenticated, but Wincontainer is unavailable/stopped (`5xx` or unhealthy `/api/health`). |
| `incompatible-companion` | Companion health failed, protocol version is not `1`, or the endpoint returned an unexpected `4xx`. |
| `console-gateway-unavailable` | Returned by the Console backend (HTTP `503`) when the Console cannot reach the Gateway for device management or Remote Device data-plane calls; Local Device operations remain direct. |
| `console-gateway-timeout` | Returned by the Console backend (HTTP `504`) when a Remote Device Compose stack review, apply, or import request through the Gateway exceeds the Console request timeout (30 minutes). |
| `wincontainer-timeout` | Returned by the Console backend (HTTP `504`) when a Local Device Compose stack review, apply, or import request exceeds the Console request timeout (30 minutes). |

Version and `containerCount` fields are omitted for every non-`ready` probe state; a component reporting `unknown`, `unavailable`, or `not available` is treated as not reported.

### Remote Companion Agent updates

A Gateway-managed update replaces only the `wincontainer-console-host.exe` Companion Agent executable on one registered Remote Device. Gateway, Console server, Local Device, Wincontainer, and containers are not updated, and protocol 1 compatibility is unchanged.

- **One-time prerequisite:** an Agent installed from a release before self-update existed has no `POST /agent/self-update` endpoint and returns `404`. The job fails with `update-not-supported`; manually update that Agent once with the new release setup package, after which updates can be started from Console Diagnostics.
- **Release resolution and authentication:** the Gateway resolves `latest` from `https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/latest` or the exact tag from `/releases/tags/{tag}`, using a GitHub token from `GITHUB_TOKEN`, then `GH_TOKEN`, then `gh auth token` on the Gateway PC (the repository is private; run `gh auth login` for that user). The resolved token is cached in memory until the Gateway restarts and is never returned or logged. Only the fixed project asset `wincontainer-console-host.exe` is accepted; its GitHub SHA-256 digest (`sha256:<hex>`) and size are required, and executable content is capped at 300 MiB. A missing token or GitHub `401`/`403` fails with `github-auth-failed`; missing releases/assets/digests fail with `release-not-found`, `release-asset-missing`, or `release-digest-missing`.
- **Download and verification:** the Gateway downloads the asset to a temporary file under `<gateway-state>\updates\<jobId>.download.exe`, re-verifies size and SHA-256 (`update-too-large`, `update-checksum-mismatch`, `release-download-failed`), then sends it over pinned TLS to the Remote Device's `POST /agent/self-update` with the Device Token and the verified version/SHA-256 headers. Pin mismatch fails with `identity-changed`, an unreachable device with `device-offline`, rejected pairing (`401`/`403`) with `pairing-revoked`, `404` with `update-not-supported`, and Agent rejections/errors with `update-rejected`, `update-in-progress`, `update-too-large`, or `update-send-failed`.
- **Apply and restart:** the Agent stages and verifies the executable, launches the staged exe as the `update apply` helper, returns `202`, and shuts down. The helper backs up the installed executable, copies and verifies the new one, rolls back the file if copy/verification fails, and restarts the scheduled task (with a detached-process fallback). Pairing identity, keys, certificate, registry state, and configuration are preserved; no re-pairing or rerun on the VM is needed. If the helper or restart fails, rerun the manual installer as recovery.
- **Polling and job state:** the Gateway polls `GET /agent/health` every 2 seconds for up to 90 seconds until the reported Agent version matches the target (`completed`). Otherwise the job fails with `update-restart-timeout` and notes that the update may still finish. Gateway shutdown cancels an active job (`update-cancelled`). A job is rejected with `409 update-in-progress` while another update is active for the same device. Each job has `jobId`, `deviceId`, `status`, `requestedTag`, resolved `releaseTag`, target `version` (without leading `v`), `sha256`, `sizeBytes`, `currentVersion`, optional `error`/`code`, and `createdAt`/`updatedAt`/`completedAt` timestamps (null fields omitted). Statuses progress through `queued`, `downloading`, `sending`, `restarting`, and end at `completed` or `failed`. The latest job per device is kept in Gateway memory and returned by `GET /api/devices/{id}/update`; no job history is persisted across Gateway restarts.

### Remote data plane

The Gateway exposes path-prefixed remote data-plane routes on its loopback listener:

- `ALL /d/{deviceId}/api/{path}` forwards to the paired Remote Device's Companion Agent `/api/{path}`.
- `ALL /d/{deviceId}/mcp` forwards to the Companion Agent `/mcp`.
- Only `deviceId` values matching a registered Remote Device UUID are accepted. Unknown ids, `local`, malformed ids, and path targets outside `/api/...` or `/mcp` are rejected with a structured error (`404 device-not-found` or `404 not-found`) without contacting any device.

Each remote request is handled independently and reads the device's current `host`, `port`, and pinned full SPKI hash from the registry, so host/port edits take effect immediately without restarting the Gateway. The request opens a fresh TLS connection using only the pinned leaf certificate SPKI SHA-256 as its trust decision (the OS trust store and public CAs are ignored). No connection, MCP session, or token is shared between devices or requests.

- **Pin match**: the Gateway attaches `Authorization: Bearer <Device Token>` (replacing any client-supplied `Authorization`), preserves the method, raw path, query string, request body, end-to-end request/response headers, upstream status code, and reason phrase, and streams response bodies incrementally with `ResponseHeadersRead` and per-read flushes so REST and MCP SSE responses are neither buffered whole nor truncated. Hop-by-hop headers, `Host`, `Content-Length`, and `Expect` are handled appropriately; `Host` is rewritten to the device authority. Streaming failures after response headers have been sent abort the client connection.
- **Pin mismatch**: the TLS handshake is rejected before any HTTP request is sent, so the Device Token is never transmitted. The request returns `409 identity-changed`; the stored pin and registry are never updated (no automatic re-pinning), and neither the old nor presented pin is returned or logged.
- **Failure mapping**: responses are mapped to the documented device states in a structured `{"error":"...","code":"..."}` body without modifying the registry:
  - Companion `401`/`403` (Device Token rejected) → same status with `code: "pairing-revoked"`; an unreadable stored DPAPI token → `401 pairing-revoked`.
  - Companion `502` with `code: "upstream-unavailable"` (Wincontainer unreachable) → `502 wincontainer-not-running`.
  - Connection failure, TLS transport failure, or timeout before response headers → `502 device-offline`.
  - Invalid/missing stored pin on a matched connection or presented SPKI mismatch → `409 identity-changed`.
  - Stored Companion protocol version is not `1` → `409 incompatible-companion` without contacting the device.
  - Other upstream statuses (including `4xx`, `5xx`, and non-`upstream-unavailable` `502` responses) pass through with their status, headers, and body unchanged.
- **Secret handling**: Device Tokens and certificate pins are never included in data-plane responses, error bodies, or Gateway logs. A rejected request or failed pin check never discloses credentials.

### Console backend routing through the Gateway

The Blood Console backend (`wincontainer_console.main`) resolves the device context per browser request from `X-Wincontainer-Device`:

- `local` stays on the direct Local Device path, using the existing `WINCONTAINER_MCP_URL`, `WINCONTAINER_API_URL`, `WINCONTAINERS_SERVICE_TOKEN`, and Host header configuration. Local REST/MCP works even when no Gateway is running.
- Every other device id is a Remote Device and is routed through the Gateway. REST calls use `/d/{deviceId}/api/...` and MCP calls use `/d/{deviceId}/mcp`. The Console holds no remote Device Tokens, pins, or TLS material; the Gateway injects the device token and owns pin verification.
- All device-scoped views (overview/snapshot, containers and actions/inspect/logs/exec/access, images, templates, stacks, diagnostics, health/version through diagnostics) accept the same device context. Local-only operations (image build, recreate, filesystem browsing, access-info, runtime stats) return structured `403 device-local-only` for Remote Devices without calling the Gateway.
- Device management routes (`GET /api/devices`, `PUT /api/devices/active`, `POST /api/devices`, `PUT/DELETE /api/devices/{id}`, `POST /api/devices/{id}/test`) are forwarded to the Gateway's management API, preserving structured JSON bodies and status codes (including `device-offline`, `device-not-found`, `identity-changed`, `local-device-immutable`, `pairing-revoked`, and `incompatible-companion`).
- Remote Agent update routes (`GET/POST /api/devices/{id}/update`) are device-independent Console proxies to the Gateway. The POST body must be at most 64 KiB and, when non-empty, a JSON object containing only an optional string `releaseTag`; the Console rebuilds the forwarded JSON from that validated field (empty/missing means latest), returns `400 invalid-request` for invalid JSON/types/oversized bodies, and does not forward cookies, Authorization, or device headers. Gateway JSON responses and status codes are relayed; invalid/non-JSON upstream responses become a safe `502` JSON error without reflecting raw HTML, and an unreachable Gateway remains `503 console-gateway-unavailable`.
- The Console resolves the Gateway URL from `WINCONTAINER_GATEWAY_URL` (alias `WINCONTAINER_CONSOLE_GATEWAY_URL`), otherwise from `WINCONTAINER_GATEWAY_BIND`/`WINCONTAINER_GATEWAY_PORT` (default `http://127.0.0.1:5444`). If the Gateway is unreachable, Remote Device calls and device management return structured `503 console-gateway-unavailable`; Local Device operations continue to work.
- The Console server binds loopback `127.0.0.1` by default. `WINCONTAINER_CONSOLE_BIND` accepts an IPv4 literal override, but a non-loopback value logs a clear warning that the Console has no built-in authentication and must not be exposed to untrusted networks; an invalid value warns and keeps loopback. The Console Gateway never accepts a non-loopback bind (exit `2`).
- Per-device MCP relay state (MCP session id and JSON-RPC request-id sequence) is created lazily, kept independently per device, never shared between devices, and evicted when that device is removed through Console management. Existing tool names and result normalization are unchanged.
- `/api/diagnostics` identifies the requested device, resolved device identity, and connection state without exposing tokens, credentials, host internals, or TLS pins (`401 pairing-revoked` is reported as a state, not a secret). It also includes additive `gatewayVersion`, `wincontainerVersion`, and `wslcVersion` fields (omitted when unavailable): Gateway version comes from Gateway `GET /api/gateway/version`; Wincontainer version comes from `/api/health` `appVersion`; WSLC version comes from `/api/runtime/version` (or snapshot `wslcVersion`/health `wslcVersion` fallbacks). Local and Remote Device diagnostics both query the local loopback Gateway version endpoint; if that endpoint is unreachable, Local diagnostics still return with `gatewayVersion` absent, while diagnostics return `503 console-gateway-unavailable` only when all remote REST probes are unreachable.
- `/api/snapshot` keeps `version` as the WSLC runtime version and adds `wincontainerVersion` (`appVersion`) and `wslcVersion`; `/api/diagnostics` and snapshots intentionally keep these values separate. Older clients that only read `version` continue to see the WSLC runtime version. The UI's legacy compatibility layer treats a legacy probe containing only `wincontainerVersion` as WSLC-only data rather than relabeling it as the Wincontainer version.
- Fixture Mode (`WINCONTAINER_CONSOLE_FIXTURES=1`) runs entirely in-process and makes no Gateway or Wincontainer calls. Its remote update GET returns a fixture-marked `idle` job with a Fixture Mode message, update POST returns `403` read-only, and the UI shows a Fixture Mode notice instead of update controls.

## Implementation seams and packaging (#6–#8, #14)

- **Shared artifact and solution**: Agent and Gateway modes share the same `WincontainerConsole.App` executable and protocol DTOs/constants in `WincontainerConsole.Core` (`AgentProtocol`, `GatewayProtocol`), and build version metadata from `ConsoleBuildInfo`. CLI dispatch in `CliApplication` handles `agent`, `gateway`, and the internal `update apply` helper. `scripts\publish-release.ps1` verifies the published `win-x64` single-file output contains exactly `wincontainer-console-host.exe`; the release workflow passes `-Version $env:RELEASE_TAG` so published builds embed the release version (dev builds fall back to `0.0.0-dev`). `AgentHost` reports `ConsoleBuildInfo.Version` in `/agent/health`, and `GatewayHost` serves it from `GET /api/gateway/version`.
- **Settings**: `AgentSettings.Resolve` and `GatewaySettings.Resolve` both use CLI > env > config > default precedence with validation-to-exit-2 behavior.
- **Identity and pairing**: `AgentIdentityStore` owns key/certificate/state lifecycle (`LoadOrCreate`, `RenewCertificate`, `Reset`). `AgentStateStore` owns the locked, atomic `state.json` schema, and `AgentPairingService` owns code issuance/consumption and unpair. `Reset` clears pairing state; renewal preserves it.
- **HTTP host and proxy**: `AgentHost` owns the Kestrel HTTPS listener, routes `/agent/health`, `/agent/pair`, `/agent/self-update`, and the rest of the surface, and enforces the Bearer token gate (`AgentTokenAuthenticator`) for `/api/*`, `/mcp`, and other `/agent/*` paths. `AgentRoutes` defines the allowed path surface, `AgentSelfUpdateService` owns self-update validation/staging/helper launch, and `AgentProxy` owns request target validation, header/token stripping, Host rewriting, and incremental response streaming. Keep `/agent/health` unauthenticated and minimal. Preserve `AgentPortInUseException` and exit-code mapping.
- **Gateway**: `GatewayHost` owns loopback Kestrel startup, management routes, and the data-plane middleware; `GatewayDataPlane` owns `/d/{deviceId}/api/...` and `/d/{deviceId}/mcp` forwarding, per-request pinned TLS, Bearer injection, streaming, and failure mapping; `GatewayUpdateService` owns per-device remote Agent update jobs, `GitHubGatewayReleaseSource` resolves/downloads and verifies the private release asset, and `GatewayUpdateTransport` sends it over pinned TLS to the Agent and polls health; `UpdateApply` is the staged helper executable path; `GatewaySettings` owns configuration; `DeviceRegistryStore` owns ACL-protected, locked, atomic `registry.json` persistence and DPAPI-protected tokens; `GatewayDeviceService` owns pairing/active/edit/delete/test behavior; `GatewayAddress`, `PinnedCertificateState`, `PairingPinState`, and `GatewayPinnedHttpClientFactory` own address handling, certificate/pairing pin state, and the shared pinned HTTP handler, while `GatewayProbeService` owns 3 s probing.
- **Status**: `AgentStatusService` is the single place that assembles status JSON; `paired` reflects the persisted active Device Token hash. Keep the six-field redacted shape/extensions documented.
- **Packaging and installation**: `scripts\install-common.ps1` shares per-user task registration, dry-run task XML/runner generation, SYSTEM/`S-1-5-18` rejection, installed-process/task replacement, and state-preserving behavior between `scripts\install-agent.ps1` and `scripts\install-gateway.ps1`. Both run under the current interactive account with `InteractiveToken` and `LeastPrivilege`, never elevate, and never change firewall rules. `scripts\install-firewall.ps1` owns the explicit firewall step: dry-run JSON, strict rule-name and `-ConsoleIp` IPv4 validation, `Private` profile TCP `5443` scoped to `LocalSubnet` or the Console IP, and a firewall-only `Start-Process -Verb RunAs` helper when not already elevated.
- **Testing**: black-box tests use `TestSupport.cs` and `GatewayTestSupport.cs` (`AgentProcess`/`GatewayProcess`, `RunCliAsync`, `StubHttpServer`/`StubCompanionServer`, ephemeral ports, and `.test-tmp/` temp state) and `StubUpstreamServer` for controllable loopback upstream responses and streaming. `tests\packaging-checks.ps1` validates publish, installer dry-runs, runner/task XML, firewall dry-run/static behavior, and the published executable's `agent status` and Gateway `/api/devices` without registering real tasks, changing real firewall rules, or triggering UAC. Keep integration tests on public process/HTTP/CLI seams and reserve internal tests for narrow failure-mapping branches that registry normalization makes unreachable through public seams; avoid admin/firewall changes. The full operating runbook, manual UAC smoke check, and limitations are in [operator-guide.md](operator-guide.md).
