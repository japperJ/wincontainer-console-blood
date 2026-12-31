# Wincontainer Console Operator Guide

This guide covers deploying and operating Wincontainer Console in the supported multi-device v1 topology on Windows: the Console and Console Gateway on the Console PC, and the Companion Agent on each Remote Device.

For the host CLI, configuration, API contracts, and storage formats, see [companion-agent.md](companion-agent.md). For the Console's HTTP API surface, see the [README](../README.md).

## Topology and boundaries

- **Console PC**: runs the Console (the Blood HTTP server and `web/` UI) and the **Console Gateway**.
  - The Console UI/server listens on loopback only by default (`127.0.0.1:8080`, or `8096` through `run-native.ps1`).
  - The Console Gateway is a loopback-only control point (`127.0.0.1:5444` by default) that owns the Device Registry, Device Tokens, certificate pins, and pinned HTTPS connections to Remote Devices.
  - The Local Device ("This PC") is reached directly by the Console over loopback Wincontainer (`127.0.0.1:5123`) without the Gateway or an Agent.
- **Remote Device**: runs the existing Wincontainer installation and the **Companion Agent**.
  - The Agent is a per-user process started at sign-in under the same Windows account that runs Wincontainer. It listens for HTTPS on TCP `5443` on all IPv4 interfaces and forwards authenticated requests to loopback Wincontainer (`127.0.0.1:5123`).
  - Inbound firewall access is opt-in and only for TCP `5443` on the `Private` profile from `LocalSubnet` or one specified Console IP.
- **One host executable**: `wincontainer-console-host.exe` is a single self-contained `win-x64` executable containing both Companion Agent and Console Gateway modes and their CLI commands. The Console server/UI remains the separate Blood `console.exe` build described in the README.
- **Wincontainer is not modified**: neither packaging nor installation changes the Wincontainer repository, builds, release pipeline, services, or Wincontainer configuration. Use the existing installation under the same Windows account as the Companion Agent.

> **Legacy paths:** `Dockerfile`, container deployment, and `tools/relay.py` are legacy and unsupported for multi-device v1. See [Legacy deployment paths](#legacy-deployment-paths) below.

## Prerequisites

- Windows 10/11 x64 for both Console PC and Remote Devices.
- To build the host package: .NET 10 SDK and PowerShell 5.1 or later. Installed targets need no separate .NET runtime because the published executable is self-contained.
- Existing Wincontainer installed and used by the same interactive Windows account that will run the Companion Agent.
- A trusted LAN with the Remote Device's network profile set to **Private**. The firewall step intentionally does not allow Public networks.
- Normal installation, updates, and operation do **not** require elevation or an administrator account. Only the explicit firewall step requests elevation (UAC) for a firewall-only helper.

## Build and publish the single executable

From the repository root:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\publish-release.ps1
```

The script publishes the `Release`/`win-x64` self-contained single-file host into `publish\win-x64\wincontainer-console-host.exe`, clears that output directory first, and fails unless the directory contains exactly that one executable. The `win-x64` publish properties are defined in `src\WincontainerConsole.App\WincontainerConsole.App.csproj`.

Options:

- `-OutputDirectory <path>` publishes to another directory. The script refuses to clear a drive root, the repository root, or an empty path. Relative paths resolve against the current directory.
- `-Version <version>` embeds a semantic build version such as `v1.0.0` or `1.2.3-rc.1` (a leading `v` is stripped and the value is validated as `major.minor.patch` with an optional suffix). The Gateway and Agent report this value through `GET /api/gateway/version` and `GET /agent/health`. Without `-Version`, the host uses the development fallback `0.0.0-dev`; `.NET` `+commit` metadata is omitted.
- `-DryRun` prints the publish plan as JSON without running `dotnet publish`; the plan includes `version` only when `-Version` is supplied.

Copy the published executable to the Console PC and each Remote Device, or run the installer scripts from a checkout containing the `publish\win-x64` output. The executable provides both modes:

```text
wincontainer-console-host.exe gateway run ...
wincontainer-console-host.exe agent run ...
wincontainer-console-host.exe agent status|pair|unpair|renew-cert|reset ...
```

Run `wincontainer-console-host.exe` with no arguments (or see [companion-agent.md](companion-agent.md)) for the full command list.

## Install the Companion Agent on a Remote Device

Sign in as the **same Windows user that runs Wincontainer** and run the installer from a non-elevated PowerShell session:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-agent.ps1
```

By default the installer:

- Copies `publish\win-x64\wincontainer-console-host.exe` to `%LOCALAPPDATA%\Programs\Wincontainer\CompanionAgent\wincontainer-console-host.exe`.
- Writes a runner (`run-companion-agent.ps1`) in that install directory that executes `<mode> run --state-dir <state directory>`.
- Creates or replaces the per-user sign-in task **Wincontainer Companion Agent**. The task runs only as the current interactive account, at sign-in, with `InteractiveToken` and `LeastPrivilege`, hidden PowerShell runner, no time limit, and `IgnoreNew` duplicate-instance handling.
- Starts the task immediately unless `-NoStart` is given.
- Does **not** request elevation, modify firewall rules, register a service, or use `LocalSystem`/`SYSTEM`. Running it as `SYSTEM` or `S-1-5-18` is rejected.

Default state directory: `%LOCALAPPDATA%\Wincontainer\CompanionAgent`. It holds the DPAPI-protected private key, certificate, device identity, and pairing state.

Parameters:

| Parameter | Purpose |
| --- | --- |
| `-SourcePath <path>` | Published host executable to install. Defaults to `<repo>\publish\win-x64\wincontainer-console-host.exe`. |
| `-InstallDirectory <path>` | Installed executable/runner directory. Default `%LOCALAPPDATA%\Programs\Wincontainer\CompanionAgent`. |
| `-StateDirectory <path>` | Agent state directory passed to the runner. Default `%LOCALAPPDATA%\Wincontainer\CompanionAgent`. |
| `-TaskName <name>` | Scheduled task name. Default `Wincontainer Companion Agent`. |
| `-NoStart` | Register the task but do not start it now. |
| `-DryRun` | Print the install plan as JSON, including the generated task XML and runner contents, without changing files, tasks, or processes. |

Relative `-SourcePath`, `-InstallDirectory`, and `-StateDirectory` values resolve against the current working directory; absolute paths are recommended. Re-running the installer for an update stops the existing task/installed process, replaces the executable and runner, re-registers the same task, and restarts it while preserving the state directory and identity.

Verify the installation from the Remote Device's same user account:

```powershell
Get-ScheduledTask -TaskName 'Wincontainer Companion Agent' | Select-Object TaskName, State
Get-ScheduledTask -TaskName 'Wincontainer Companion Agent' | Get-ScheduledTaskInfo
& "$env:LOCALAPPDATA\Programs\Wincontainer\CompanionAgent\wincontainer-console-host.exe" agent status
Get-NetTCPConnection -LocalPort 5443 -State Listen -ErrorAction SilentlyContinue
```

`agent status` prints one JSON object (headless; it does not start the listener). `paired` is initially `false`, and `listener` shows `https://0.0.0.0:5443` by default. The listener is owned by the running sign-in task. If the task is not running or `Get-NetTCPConnection` shows no listener, see [Port-in-use troubleshooting](#port-in-use-troubleshooting).

## Allow inbound Companion Agent traffic (explicit firewall step)

The Agent installer never changes Windows Firewall. After installing the Agent on a Remote Device, run the separate firewall installer. This is the **only** step that requests elevation:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-firewall.ps1
```

By default it creates an enabled rule named **Wincontainer Companion Agent (TCP 5443)** with:

- Direction: `Inbound`
- Action: `Allow`
- Protocol: `TCP`
- Local port: `5443`
- Profile: `Private`
- Remote address: `LocalSubnet`

When the script is run from a non-elevated session, it starts a UAC-elevated PowerShell helper (`Start-Process -Verb RunAs`) solely for the firewall rule, waits for it, and propagates failure or UAC cancellation as a non-zero exit. The calling PowerShell session remains non-elevated. If the script is already running elevated, it applies the rule in-process. Existing rules with the same display name are removed before the new rule is created, so re-running the script updates the rule.

Restrict access to the Console PC's IP address instead of the whole local subnet:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-firewall.ps1 -ConsoleIp 192.168.1.10
```

`-ConsoleIp` accepts one specific unicast IPv4 address (not a hostname, CIDR range, `0.0.0.0`, multicast address, or the literal `LocalSubnet`). Omit `-ConsoleIp` to use `LocalSubnet`. Use a stable address or DHCP reservation for the Console PC if you narrow the rule; if its IP changes, re-run the firewall installer with the new `-ConsoleIp` (which replaces the rule) or remove the old rule.

Additional parameters:

- `-RuleName <name>` changes the display name. The name must be non-empty and contain no wildcards, quotes, or control characters. Use the same name when updating or removing a custom rule.
- `-DryRun` prints the planned rule as JSON without elevating, changing, or creating anything.

Dry-run output example:

```json
{
  "ruleName": "Wincontainer Companion Agent (TCP 5443)",
  "direction": "Inbound",
  "action": "Allow",
  "protocol": "TCP",
  "localPort": 5443,
  "profile": "Private",
  "remoteAddress": "LocalSubnet",
  "enabled": true,
  "requiresElevation": true,
  "dryRun": true
}
```

After a successful apply, the output has `dryRun: false` and `applied: true`.

Verify the rule from a normal PowerShell session:

```powershell
$rule = Get-NetFirewallRule -DisplayName 'Wincontainer Companion Agent (TCP 5443)'
$rule | Select-Object DisplayName, Enabled, Direction, Action, Profile
$rule | Get-NetFirewallPortFilter | Select-Object Protocol, LocalPort
$rule | Get-NetFirewallAddressFilter | Select-Object RemoteAddress
```

Expected values are `Enabled: True`, `Direction: Inbound`, `Action: Allow`, `Profile: Private`, `Protocol: TCP`, `LocalPort: 5443`, and `RemoteAddress: LocalSubnet` or the specified Console IP. Also confirm the active network profile is Private:

```powershell
Get-NetConnectionProfile | Select-Object InterfaceAlias, NetworkCategory
```

The rule applies only while the network is Private. Do not add a Public-profile rule or broaden the scope unless your network design requires it; do not set an untrusted network to Private just to make pairing work. Setting a network to Private requires elevation through Windows Settings or an elevated command and is not performed by these scripts.

### Manual UAC smoke check

The automated script checks use dry-run and static checks and never prompt for UAC or change the real firewall. To verify the real elevation path on a test machine:

1. In a non-elevated PowerShell session, choose a unique temporary rule name so the production rule is not touched, for example:
   `$smoke = "Wincontainer Firewall Smoke $env:USERNAME"`.
2. Run `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-firewall.ps1 -RuleName $smoke -DryRun` and confirm the JSON plan has `requiresElevation: true`, `dryRun: true`, and no rule exists yet (`Get-NetFirewallRule -DisplayName $smoke -ErrorAction SilentlyContinue` returns nothing).
3. First test cancellation: run the script without `-DryRun`. The UAC prompt should appear. Cancel it; the original non-elevated session should remain non-elevated, the command should exit non-zero, and no rule should exist.
4. Run it again and approve the UAC prompt. The elevated helper should create the rule and the command should exit `0` with JSON containing `"applied": true`. The PowerShell session that ran the script must still be non-elevated.
5. Verify the smoke rule with `Get-NetFirewallRule -DisplayName $smoke`, then remove it from an elevated PowerShell session with `Remove-NetFirewallRule -DisplayName $smoke`. Confirm `Get-NetFirewallRule -DisplayName $smoke -ErrorAction SilentlyContinue` returns nothing.

## Install the Console Gateway on the Console PC

Sign in to the Console PC as the Windows user who will run the Console UI and run the installer from a non-elevated PowerShell session:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-gateway.ps1
```

It uses the same per-user mechanism as the Agent installer and never elevates:

- Installs to `%LOCALAPPDATA%\Programs\Wincontainer\ConsoleGateway`.
- Writes `run-console-gateway.ps1`, which runs the executable with `gateway run --state-dir <state directory>`.
- Creates or replaces the sign-in task **Wincontainer Console Gateway** for the current interactive account (`InteractiveToken`, `LeastPrivilege`), and starts it unless `-NoStart` is used.
- Uses state directory `%LOCALAPPDATA%\Wincontainer\ConsoleGateway`, where the ACL-protected Device Registry and current-user DPAPI-protected Device Tokens are stored.
- Does not change firewall rules, request elevation, or run as a Windows service or `SYSTEM`.

It accepts the same `-SourcePath`, `-InstallDirectory`, `-StateDirectory`, `-TaskName`, `-NoStart`, and `-DryRun` parameters as the Agent installer. Use the same Windows account for the Gateway, the Console server, and the Console UI; the registry ACL and DPAPI protection are scoped to that account.

Verify the Gateway:

```powershell
Get-ScheduledTask -TaskName 'Wincontainer Console Gateway' | Select-Object TaskName, State
curl.exe -s http://127.0.0.1:5444/api/devices
```

The Gateway listens only on loopback (`127.0.0.1:5444` by default). It refuses non-loopback bind addresses with exit code `2`. Do not expose port `5444` or add a firewall rule for it.

### Register or repair the Gateway startup task from Diagnostics

`scripts/install-gateway.ps1` already creates the per-user sign-in task **Wincontainer Console Gateway** when it installs the Gateway. If you started a Gateway manually with `wincontainer-console-host.exe gateway run` (for example from a shell or a development build) instead of using the installer, or you want to repair an unregistered task, open **Diagnostics** in the Console UI and use **Install Gateway startup task** (or **Repair Gateway startup task** when it is already installed). No elevation or UAC prompt is needed.

- The status comes from the running local Gateway (`GET /api/gateway/startup-task`); the Console proxies this device-independent route and reports a status of **Installed**, **Not installed**, or **Unknown** when the Gateway is unreachable or cannot inspect the task. A running manual Gateway process is not considered task-managed until the task is registered.
- Registration writes a hidden PowerShell runner into the Gateway state directory and replaces the **Wincontainer Console Gateway** task for the current interactive user. It uses the running host executable path and current Gateway state directory, with the same task security properties as the installer (`InteractiveToken`, `LeastPrivilege`, `IgnoreNew`, starts on battery, no execution time limit).
- Registration only schedules the Gateway to start at the next interactive sign-in. It does **not** stop the currently running Gateway and does **not** start a second Gateway now, so there is no interruption or `5444` port conflict. The current process keeps serving until you sign out or stop it yourself; after the next sign-in, the task starts the Gateway.
- The control applies only to the local Console Gateway. The remote **Wincontainer Companion Agent** startup task is already installed on each Remote Device by the remote setup (`Install-WincontainerRemote.cmd` / `scripts/install-agent.ps1`); the Gateway Diagnostics control never modifies a Remote Device.
- Repairing the task does not update the Gateway executable; follow [Manual updates, reinstall, and identity reset](#manual-updates-reinstall-and-identity-reset) to update builds.

## Run the Console and connect to the Gateway

Build and start the Blood Console server on the Console PC as described in the README, for example with `run-native.ps1` or by setting `WINCONTAINER_CONSOLE_WEB=web` and running `console.exe`. The native Windows Console path and the Local Device remain supported.

The Console locates the Gateway through `WINCONTAINER_GATEWAY_URL` (or its alias `WINCONTAINER_CONSOLE_GATEWAY_URL`), otherwise from `WINCONTAINER_GATEWAY_BIND`/`WINCONTAINER_GATEWAY_PORT`, defaulting to `http://127.0.0.1:5444`. Open the Console in a browser on the Console PC, normally `http://127.0.0.1:8080` or `http://localhost:8096` with `run-native.ps1`.

### Console loopback default and `WINCONTAINER_CONSOLE_BIND`

The Console binds to loopback `127.0.0.1` by default and logs the actual address and port, for example `wincontainer console listening on 127.0.0.1:8080`.

`PORT` selects the Console HTTP port. `WINCONTAINER_CONSOLE_BIND` accepts an IPv4 literal override, but the Console has **no built-in authentication**, no TLS, and no user accounts:

- Setting it to a non-loopback address such as `0.0.0.0` is allowed only as an explicit override and emits:
  `WARNING: WINCONTAINER_CONSOLE_BIND=<addr> exposes the Console beyond loopback. The Console has no built-in authentication and must not be exposed to untrusted networks.`
- An invalid IPv4 value emits a warning and keeps loopback `127.0.0.1`.
- Leave `WINCONTAINER_CONSOLE_BIND` unset or set to `127.0.0.1` for normal operation. Do not use the override to expose the Console to the LAN, and do not put it behind a generic port forward or reverse proxy expecting it to be safe. Run the browser on the Console PC (or use RDP/remote desktop into the Console PC) instead.

The Console backend test suite verifies both the loopback default and that a non-loopback override works while emitting the warning. The Gateway never offers this override.

## Pair a Remote Device

1. On the Remote Device, while signed in as the Wincontainer user and with the Agent sign-in task running, run the installed executable to issue a Pairing Code:

   ```powershell
   & "$env:LOCALAPPDATA\Programs\Wincontainer\CompanionAgent\wincontainer-console-host.exe" agent pair
   ```

   For a custom `-StateDirectory`, pass `--state-dir <path>` (the installed runner already passes it to `agent run`). The command prints one JSON object containing `pairingCode`, `lanUrl`, and `fingerprint`. The code is eight uppercase characters, valid for five minutes, single-use, and replaces any previous unused code. Keep it private.

2. Read the fingerprint directly from the Remote Device (at its local keyboard or through your trusted remote session) and compare it out-of-band with what the Console shows. The short fingerprint is 32 hex characters formatted as eight groups of four separated by spaces. Confirm it matches the device you intend to pair. The Agent's `lanUrl` shows the address to use; if the Remote Device has multiple interfaces, use an IPv4 address reachable from the Console PC.

3. On the Console PC, open the top-bar Device switcher and choose **Add Windows Device** (also available from **Manage Devices**). Enter:
   - Display name (trimmed, 1–256 characters)
   - Host or IP literal of the Remote Device (not a URL; port is separate)
   - Port (default `5443`)
   - Pairing Code from step 1
   - Certificate fingerprint exactly as shown, or equivalently 32 hex digits with optional `-`, `:`, or space separators, case-insensitive

   Confirm the fingerprint comparison before submitting. The Gateway validates the presented leaf certificate's SubjectPublicKeyInfo SHA-256 against the confirmed short fingerprint **before** sending the Pairing Code or storing anything. On a mismatch it fails with `identity-changed`, stores nothing, and does not send the code. Do not retry by ignoring a fingerprint mismatch; re-read the fingerprint on the device or correct the address.

4. Pairing verifies protocol compatibility, exchanges the code for the Device Token, stores the full SPKI pin and DPAPI-protected token in the Device Registry, and probes the new device. A successful pairing is added to the switcher and Manage Devices with its state and, when the probe is `ready`, separately labeled Gateway version, Wincontainer version, WSLC version, and container count when available. Pairing succeeds even if Wincontainer is stopped; the new device then shows `wincontainer-not-running` until Wincontainer starts.

Failures store nothing: validation errors return `400 invalid-request`, fingerprint mismatch `409 identity-changed`, incompatible Agent `409 incompatible-companion`, unreachable Agent `502 device-offline`, and expired, used, or wrong codes are reported as pairing errors (`pairing-code-expired`, `pairing-code-used`, `invalid-pairing-code`). Issue a fresh code with `agent pair` if the code expires or has already been used.

A Remote Device keeps its identity and Device Token across Console UI restarts and Agent updates. Only one Device Token is active per Remote Device; re-pairing replaces the previous token immediately, so re-pairing from a different Console revokes the previous Console's access.

## Manage devices

Open the Device switcher or **Manage Devices** in the Console UI:

- The **Local Device** ("This PC") is fixed. It cannot be edited, tested through the Gateway, or removed; requests to edit or delete it return `403 local-device-immutable`. Its data comes directly from loopback Wincontainer, independent of the Gateway.
- **Add Windows Device** pairs a Remote Device as described above.
- **Switch** changes the Active Device. The selection is persisted in the Device Registry. Switching clears old device views and stops stale polling, and the last Active Device is restored on reload. If a saved device no longer exists, the Console falls back to the Local Device.
- **Edit**:
  - A display-name-only edit updates metadata without contacting the device and returns no probe result.
  - Changing host or port probes the new address using the retained pinned certificate and stored Device Token (about three seconds). If the new address presents a different certificate key (`identity-changed`), the edit is rejected and the old address, name, pin, and token remain unchanged. An unreachable new address is still saved and reported as `device-offline`, so it can be corrected later.
  - Editing never re-pins or replaces credentials automatically. If a device's address changes, update host/port; if its identity changed, use pairing with a fresh code and confirmed fingerprint rather than trying to bypass the mismatch.
- **Test Connection** probes the device without modifying the registry (about three seconds) and reports the current state and, when `ready`, the Gateway version, Wincontainer version, WSLC version, and container count when available. Inactive devices are also probed when the switcher opens or after a switch.
- **Remove** requires confirmation and deletes only the Console's local registry record, pin, and encrypted Device Token. It does not contact or change the Remote Device. If the removed device was active, the Active Device falls back to the Local Device. The Remote Device keeps its identity and token until you revoke it with `agent unpair` (or `agent reset`) on that device. Remove a decommissioned or reassigned device locally **and** run `agent unpair` on the Remote Device. Removing a device also evicts its Console MCP session state.

Device Tokens, Pairing Codes, and certificate pins are never displayed in the browser, returned by management APIs, or included in logs.

### Device states

These states can appear in the switcher/Manage Devices probe results, device API errors, and `/api/diagnostics`:

| State code | UI label | Meaning | What to do |
| --- | --- | --- | --- |
| `ready` | Ready | Pin matched, Companion protocol is `1`, and authenticated `/api/health` and `/api/containers` (or the tested operation) succeeded. | None. |
| `wincontainer-not-running` | Wincontainer not running | Companion Agent is reachable and authenticated, but Wincontainer is stopped/unreachable or unhealthy (`502 upstream-unavailable`, `5xx`/unhealthy health, or malformed health response). | Start Wincontainer in the same signed-in Windows user session, then test again. Pairing itself can succeed in this state. |
| `device-offline` | Offline | Companion Agent could not be reached: connection refused, network/TLS transport failure, timeout (about three seconds), or General connection failure. | Verify the Remote Device is on and reachable at the configured host/IP and port, the Agent task is running, the network profile is Private, and the firewall rule allows the Console IP or local subnet. |
| `identity-changed` | Identity changed | The leaf certificate's public key does not match the pinned SPKI. The Gateway sends neither the token nor the pairing code and never re-pins automatically. | Possible causes include `agent reset`, deleted/replaced agent state, a different device at that address, or interception. Confirm the fingerprint printed by `agent status` on the Remote Device; if the identity change is expected, re-pair with a fresh code and confirmed fingerprint. |
| `pairing-revoked` | Pairing revoked | Companion rejected the Device Token (`401`/`403`), the stored token was replaced by re-pairing, or the token could not be decrypted (for example, the Gateway runs under a different Windows account than the one that stored it). | On the Remote Device issue a fresh code with `agent pair`, confirm the fingerprint, and pair again. Ensure Gateway and Console run under the account that owns the Gateway state directory. |
| `incompatible-companion` | Incompatible companion | Companion health failed or reported a protocol version other than `1`, or an unexpected `4xx` was returned. | Update the Agent and the Console/Gateway host to matching current builds. If the mismatch persists, the versions are not compatible. |
| `console-gateway-unavailable` | Gateway unavailable | Returned by the Console backend (`503`) when it cannot reach the Console Gateway for device management or Remote Device calls. Local Device operations stay direct. | Start or restart the `Wincontainer Console Gateway` sign-in task on the Console PC and verify `http://127.0.0.1:5444/api/devices` responds. Check `WINCONTAINER_GATEWAY_URL`/port configuration and that the Console is running as the expected user. |
| `console-gateway-timeout` | Gateway request timed out | Returned by the Console backend (`504`) when a Remote Device Compose stack review, apply, or import request through the Gateway exceeds the Console request timeout (30 minutes). | Check Gateway and Remote Device/Wincontainer logs for the slow operation. The stack operation may still have completed on the device, so reload the stack list before retrying. |
| `wincontainer-timeout` | Wincontainer request timed out | Returned by the Console backend (`504`) when a Local Device Compose stack review, apply, or import request exceeds the Console request timeout (30 minutes). | Check Wincontainer logs for the slow operation. The stack operation may still have completed, so reload the stack list before retrying. |
| `device-not-found` | Not found (error, not a probe state) | Management/data-plane request named a device ID not present in the Device Registry (for example, a stale tab after the device was removed, or a bad ID in an API call). | Reload the Console UI. Re-add the device if it was removed. Ensure URLs/automation use current device IDs. |
| `unavailable` | Unavailable (diagnostics fallback) | `/api/diagnostics` received a non-JSON 4xx from a probe and had no structured error code; not a Probe state. | Inspect the detailed diagnostics status and Console/Gateway logs; verify the Gateway and Agent are current and reachable. |

The Console UI also uses transient states internally: `checking` displays **Checking…**, and `probe-timeout`/`request-timeout` display as **Offline**; these are request lifecycle markers rather than persisted device states. Related structured API errors include `device-local-only` (a Device-Local operation was attempted on a Remote Device; use the Local Device), `local-device-immutable` (attempted edit/remove of the Local Device), and `invalid-request` for input validation.

### Component versions and Diagnostics

The Console keeps three component versions distinct and labels them explicitly:

- **Gateway version** — the Console Gateway reports its own build through loopback `GET /api/gateway/version` (`{"product":"Wincontainer Console","version":"...","protocolVersion":"1"}`). The Diagnostics view queries this endpoint for both Local and Remote Devices. If the Gateway is unreachable, the Gateway version is shown as `Unknown`; Local Device diagnostics still load, while Remote Device diagnostics can return `console-gateway-unavailable`.
- **Wincontainer version** — taken from Wincontainer's `/api/health` `appVersion` value. The Console reports it as provided (trimmed) and never invents or rewrites it. Upstream Wincontainer builds may report a product label such as `WinContainers WSLC` instead of a semantic version.
- **WSLC version** — the WSLC runtime version from `/api/health` `wslcVersion`, falling back to the MCP `get_version` result or REST `/api/runtime/version`. Snapshot `version` is retained for compatibility and still represents this WSLC runtime version.

The top bar and overview show `Wincontainer version … · WSLC version …`; switcher probe details add `Gateway version …`. Diagnostics shows endpoint rows labeled `Gateway version`, `Wincontainer version`, and `WSLC version`. Any missing, blank, `unknown`, `unavailable`, or `not available` value displays as `Unknown`, and probe failure states do not report versions. The Gateway probe also records the remote Companion Agent's optional build version (`agentVersion`) from `GET /agent/health`; Gateway and Agent share one executable but may be updated independently, so each reports its own version. For Remote Devices, Diagnostics shows that Agent version (or `Unknown`) and provides **Update remote Agent**; see [Remote Companion Agent updates from Diagnostics](#remote-companion-agent-updates-from-diagnostics).

The Console API keeps old contracts compatible: `/api/snapshot` retains `version` and adds `wincontainerVersion` and `wslcVersion`; `/api/diagnostics` adds optional `gatewayVersion`, `wincontainerVersion`, and `wslcVersion` fields; probe results add optional `wslcVersion`, `gatewayVersion`, and `agentVersion` while retaining `wincontainerVersion` (now specifically the Wincontainer `appVersion`). A legacy probe or snapshot that only has the old WSLC runtime value in `wincontainerVersion` (or snapshot `version`) is treated as WSLC only, not relabeled as a Wincontainer version; missing versions stay `Unknown`.

### Gateway-down Local Device continuity

If the Console Gateway stops or is unreachable:

- The Console UI cannot load or change the Device Registry or probe Remote Devices; those requests return structured `503 console-gateway-unavailable`.
- The UI shows a **Gateway unavailable** indicator and disables Remote Device switching and Manage Devices actions. If the Console UI is loaded while the Gateway is down, it falls back to the **Local Device**. If the UI is already open with Remote Devices cached, select **Local Device** from the switcher; switching to Local Device is permitted offline, while switching to a Remote Device fails.
- Local Device operations continue to work because the Console calls loopback Wincontainer directly without the Gateway: runtime snapshot, containers, images, networks, volumes, stacks, logs, exec, and Local Device actions all remain available.
- Existing Remote Device views fail with the structured Gateway-unavailable error until the Gateway returns; no fixture data is substituted.
- Start the Gateway task again, confirm `curl.exe -s http://127.0.0.1:5444/api/devices`, then reload the Console page to reload the Device Registry and Remote Devices. The persistent registry is unchanged by the outage.

### Wincontainer output log

Open **Output log** in the Console sidebar to view the Active Device's recent Wincontainer output. The view refreshes every two seconds while open; **Pause** stops polling, **Pop out** opens a live window pinned to the Active Device selected when opened, and **Re-attach** closes that window and returns to the inline view. The popout continues polling independently of the main Console window. **Clear log** empties the in-memory output buffer on that Device. Wincontainer retains at most 1,000 entries. Fixture Mode remains read-only and does not allow clearing.

## Templates and deployment options

The **Templates** page lists the live catalog from the active device's Wincontainer MCP endpoint, with search and filters. Summary cards distinguish deployment paths without exposing the validator's raw diagnostic:

- **Guided setup** means Wincontainer reports `installable`; the template details provide the preview/approval flow below.
- **Compose-only** means Wincontainer reports `not_installable` and the Console verifies a matching, non-empty Compose definition in its pinned catalog.
- **No deployment method** means Wincontainer reports `not_installable` and the verified pinned catalog has no matching, non-empty Compose definition.
- **Catalog unverified** means the Console could not load or validate the pinned catalog. Compose availability is unknown, so the Console does not offer a Stacks route. This is different from a verified catalog with no match.

The template details retain the exact `installability.reason` diagnostic for troubleshooting. A `not_installable` result only describes the guided install validator; it does not, by itself, prove that a Compose route exists or that deployment is impossible.

The live Wincontainer snapshot verified on 2026-12-31 for this guide is `wslc 3.0.5.0`, catalog revision `527cd5233c6232a59da03e09f191b97f65e7b17ba0808cfc4a4c3bee14294951`. It contains 137 templates: `nginx`, `postgres`, `redis`, `home-assistant`, and `n8n` report `installable`; `nginx-proxy-manager` reports `not_installable`. The Console's pinned Compose catalog is commit `67107bded020aa03c71b0cd97c68dfd965b456cd` with SHA-256 `f321273be0817d752c1a5eb502440d2e6ab08eed7963ed4541f0c97cd3be9b81`; it contains 137 non-empty Compose definitions, including one for Nginx Proxy Manager. All 132 live `not_installable` IDs matched a non-empty definition in that pin, so no **No deployment method** case appeared in this snapshot. The UI still checks each verified catalog result so future revisions and configured overrides cannot inherit this availability claim.

To deploy a template:

1. Open **Templates**, choose an installable template, and fill in required parameters. Editing parameters invalidates any existing preview, so preview again before installing.
2. Select **Preview**. The backend asks Wincontainer to resolve the template and pins the exact image digest, ports, readiness check, parameters, and any required secret names into a single-use preview token with an expiry. Review the pinned summary before continuing.
3. If the template requires secrets, enter them only after the preview. Required secret values are validated locally before any install request is sent.
4. Choose **Allow** to install or **Deny** to cancel. Denying cancels the preview without installing or consuming it; you can still approve the same preview before it expires. Approving sends the preview ID and secrets only in the install request.
5. On success the page shows the container name, pinned image digest, provenance record, readiness outcome, runtime state, logs, and any warnings. On failure it shows structured details such as conflicts, the failed step, and guidance.

A preview is server-pinned and single-use: after a successful install, a changed template, or expiry, create a new preview. Secrets are never stored in the Console or included in logs. In Fixture Mode the Templates page stays read-only and install controls are disabled.

### Compose-only templates (Deploy via Stacks)

The detail view offers **Deploy via Stacks…** only after the Console has verified that the pinned catalog contains a matching, non-empty Compose definition for that template. The summary lookup uses `GET /api/templates/compose/catalog`; the action itself fetches and re-verifies that template's YAML through `GET /api/templates/compose?id=<templateId>`. The default catalog is pinned to `https://raw.githubusercontent.com/japperj/wincontainer-templates/67107bded020aa03c71b0cd97c68dfd965b456cd/templates.yaml`, and its SHA-256 digest is checked after normalizing CRLF line endings to LF.

1. Select **Deploy via Stacks…** to load the verified Compose YAML into the existing Stacks import flow.
2. The Console switches to **Stacks**, prefills the project name and YAML, imports the project, and opens **Compatibility Review**.
3. Review the compatibility report and explicitly select **Apply**. The bridge never applies a stack automatically or bypasses review. Images are pulled by Wincontainer as part of the Compose apply flow.
4. If a Compose project with the suggested name already exists, the existing project is kept and the import uses a suffixed name (`<name>-2`, `<name>-3`, …).

Templates whose Compose YAML references host files or env files (for example Caddy's `./Caddyfile:/etc/caddy/Caddyfile`) may require editing in the Stacks import box before importing or applying. If catalog loading or checksum validation fails, Compose availability is marked unverified and no Stacks action is shown; refresh the Templates catalog to retry.

#### API and operator overrides

`GET /api/templates/compose/catalog` is device-independent and returns `templateIds` only after the configured catalog has passed its checksum and YAML validation. Its `catalog` object includes `source`, `sha256`, and `verified`. A missing ID in this verified list means no matching, non-empty Compose definition was found.

`GET /api/templates/compose?id=<templateId>` is device-independent. Its success response includes `templateId`, `name`, `suggestedStackName`, `composeYaml`, and `catalog` (`source`, `sha256`, `verified`). The lookup route and the availability index return these structured errors when applicable:

| Code | HTTP | Meaning |
| --- | --- | --- |
| `invalid-request` | `400` | The `id` query parameter is missing from `/api/templates/compose`. |
| `template-compose-not-found` | `404` | The verified catalog has no matching, non-empty Compose definition for this template. |
| `template-catalog-unavailable` | `502` | The catalog could not be reached or read. |
| `template-catalog-checksum-mismatch` | `502` | The LF-normalized catalog did not match the expected SHA-256. |
| `template-catalog-invalid` | `502` | The catalog YAML could not be parsed. |

Environment overrides for the catalog source (for offline/air-gapped deployments or a pinned local catalog):

- `WINCONTAINER_TEMPLATES_FILE` — path to a local catalog YAML file; used instead of the network when non-empty.
- `WINCONTAINER_TEMPLATES_URL` — overrides the catalog URL when `WINCONTAINER_TEMPLATES_FILE` is unset.
- `WINCONTAINER_TEMPLATES_SHA256` — overrides the expected SHA-256 hex digest of the LF-normalized catalog (defaults to the pinned digest).

## Security model

### Trust boundaries

- The **Console PC** is a trusted administrator machine. The Console UI and Console Gateway are loopback-only, unauthenticated services protected by the Windows account and machine boundary, not by a login prompt or TLS. Do not let untrusted local users or processes share the Console Windows account or machine, and never expose ports `8080`/`8096` or `5444` beyond loopback.
- The **Remote Device's Wincontainer API** stays loopback-only (`127.0.0.1:5123`) and is reached only by the local Companion Agent. The Agent exposes only HTTPS on `5443`; every `/api/*` and `/mcp` request requires a valid Device Token, and other paths are rejected before reaching Wincontainer.
- The network path between Console Gateway and Companion Agent is HTTPS using a self-signed Agent certificate pinned by public-key hash, not by the Windows certificate trust store. The Gateway authenticates the Agent certificate on every connection; the Agent authenticates the Console by the Device Token. The Agent strips the inbound `Authorization` header and never forwards the Device Token to Wincontainer.

### Identity, pairing, and tokens

- Each Agent installation generates an RSA-2048 key pair (private key protected with current-user Windows DPAPI) and a self-signed TLS certificate. The stable device UUID and SPKI fingerprint survive updates, re-pairing, and same-key certificate renewal; `agent reset` or deleting/reinstalling into empty state creates a new key, certificate, UUID, and fingerprint and clears pairing. Missing or expiring certificates are reissued automatically with the existing key, preserving the pin.
- Pairing codes are eight characters, expire after five minutes, are single-use, and are stored only as SHA-256 hashes on the Agent; a new code replaces the old one. The Console Gateway compares the short 32-hex-character fingerprint (first 16 bytes of the SPKI SHA-256, shown in eight groups of four) with the device's displayed fingerprint before sending the code or saving anything, then pins the full SPKI SHA-256. A wrong fingerprint is rejected with `identity-changed` and leaves the registry untouched; a wrong code is rejected by the Agent. Always confirm the fingerprint out-of-band from the Remote Device's own display.
- Pairing exchanges a random 256-bit Device Token. The Agent stores only its SHA-256 hash; the Gateway stores the token encrypted with current-user DPAPI and restricts the Gateway state directory ACL to the current user. The plaintext token appears only in the pairing response between Gateway and Agent and is never written to disk, logs, status output, management responses, or the browser. Only one Device Token is active per Remote Device; re-pairing immediately replaces the old hash, `agent unpair` revokes it, and `agent reset` revokes it while rotating identity. The running listener reads persisted pairing state per request, so revocation takes effect on the next request.
- The Gateway holds all Device Tokens and pins. The Console server and browser store none of them; the browser sends only the device ID, and the Gateway injects the token on the pinned connection. A certificate pin mismatch stops the request before any token is sent.
- DPAPI and device identity are tied to the Windows user (and machine). Do not copy an Agent or Gateway state directory to another user or PC; tokens/keys will be unreadable (`pairing-revoked` or identity state errors). Run Gateway, Console server, and Console UI as the same Windows account.
- Physical access or malware running as the signed-in Windows user can read protected state, use the open Console/Gateway loopback ports, or control Wincontainer. Windows account security, screen lock, patching, and network isolation remain part of the deployment's security.

### Firewall and network exposure

- The Agent listens on all IPv4 interfaces at port `5443` by default. Keep the Windows network profile **Private** on the trusted LAN and use the explicit firewall rule scoped to `Private` and either `LocalSubnet` or a single Console IP. Prefer `-ConsoleIp` on shared or untrusted subnets. Never create a Public-profile allowance or a broad any-address rule.
- Do not expose Agent port `5443`, Gateway port `5444`, or Console ports `8080`/`8096` through router port forwarding or the public internet. There is no built-in authentication on the Console or Gateway. The Console's `WINCONTAINER_CONSOLE_BIND` override warns loudly and should not be used to make the Console LAN-accessible; use the Console PC's desktop or a trusted remote-desktop session instead.
- The Agent self-signed certificate is deliberately not installed into Windows trust stores; only the Gateway's pinned SPKI check is trusted. Renew/certificate changes preserve the key and pin; only a reset or empty-state reinstall requires re-pairing.

## Port-in-use troubleshooting

The Agent (`5443`) and Gateway (`5444`) never silently choose another port. If the listener port is already in use, the process exits with code `3` and prints an error such as `Port 5443 is already in use.` (or the Gateway equivalent). A failed sign-in task can show a non-zero Last Run Result while the task state returns to Ready. The Console similarly fails to serve if its HTTP port cannot be bound.

Identify the listener on the affected port:

```powershell
Get-NetTCPConnection -LocalPort 5443 -State Listen -ErrorAction SilentlyContinue |
  Select-Object LocalAddress, LocalPort, OwningProcess
Get-CimInstance Win32_Process -Filter "ProcessId = <PID>" |
  Select-Object ProcessId, Name, ExecutablePath, CommandLine
# or:
netstat -ano | findstr :5443
```

Check ports `5443` (Agent), `5444` (Gateway), and `8080`/`8096` (Console) as appropriate. Also distinguish a task that exited after port failure from a running one:

```powershell
Get-ScheduledTask -TaskName 'Wincontainer Companion Agent','Wincontainer Console Gateway' -ErrorAction SilentlyContinue |
  Select-Object TaskName, State
Get-ScheduledTask -TaskName 'Wincontainer Companion Agent' -ErrorAction SilentlyContinue |
  Get-ScheduledTaskInfo
```

Common causes and fixes:

- **Duplicate Agent task or stray installed copy**: another task or old runner/process on the same account is already bound to `5443`. Check `Get-ScheduledTask -TaskName 'Wincontainer*'`, `Get-CimInstance Win32_Process`, and the process executable path. Stop/unregister the duplicate task or stop the stale process, then start the intended task.
- **Another signed-in Windows user**: Windows fast user switching leaves the first user's Agent listening on `5443`; a second user's Agent exits `3`. This topology supports one active Wincontainer user per Remote Device. Sign out the other user or use the first user's session; do not run two Agents for different users on one device.
- **Unrelated application owns the port**: stop or reconfigure that application. Do not kill services you do not own without understanding them.
- **Gateway port conflict**: another Gateway copy or application is on `5444`. Stop the duplicate, or change the Gateway port (`--port`, `WINCONTAINER_GATEWAY_PORT`, or `listenPort` in `<Gateway state>\config.json`) and configure the same port for the Console (`WINCONTAINER_GATEWAY_URL` or `WINCONTAINER_GATEWAY_PORT`). The Gateway must remain a loopback address.
- **No listener shown but binding still fails**: check Windows excluded/reserved TCP port ranges (`netsh interface ipv4 show excludedportrange protocol=tcp`), HTTP.sys registrations (`netsh http show servicestate`), or local security policy port reservations. Choose a different port and configure both sides.

If you change the Agent port from `5443`, update the Agent (`--port`, `WINCONTAINER_AGENT_PORT`, or `listenPort` in its `config.json`), update the Console device's port in Manage Devices (which probes the new address using the existing pin/token), and create/update a matching narrow Private firewall rule for the new TCP port. `install-firewall.ps1` always creates port `5443`; for a custom port, create the matching rule manually or adapt a separate rule. If you change the Console HTTP port, update `PORT` (and the URL you open). After any port change, recheck `Get-NetTCPConnection` and `Test-NetConnection`/`curl.exe` against the new port.

## One active Wincontainer user per Remote Device

This version supports **one active Wincontainer user session per Remote Device**:

- The Companion Agent is a per-user task, starts at that user's sign-in, and listens on fixed TCP `5443` on all interfaces. A second signed-in Windows user on the same PC runs a second Agent task that cannot bind the same port and exits with code `3`.
- Wincontainer's loopback API and container state are tied to the interactive Windows user session. The Console pairs with one Agent identity/Device Token for that device, so it represents that one Windows user's Wincontainer.
- Fast User Switching and concurrent RDP sessions with multiple users running Wincontainer/Agent on one Remote Device are unsupported. Ensure only one Windows user is signed in with an active Agent, or log the previous user off before another signs in. If ownership must move to another Windows account, uninstall the old Agent task/state and install the Agent under the new account as a fresh identity, then re-pair the device in the Console.
- Installing the Agent under a different account than the one running Wincontainer is not supported: the task must run as the same user, and running the installer as `SYSTEM` is rejected. Re-run the installer only from the intended interactive account.

A single Console can manage multiple Remote Devices (one Agent per PC), and each Remote Device should have exactly one active Agent user. Only one Console can hold the active Device Token per Remote Device at a time; re-pairing from another Console replaces it.

## Manual updates, reinstall, and identity reset

There is **no background auto-updater**. The executable, installers, runners, sign-in tasks, firewall rule, and certificate/identity lifecycle do not update themselves silently. Certificate reissue at startup (when missing, corrupt, near expiry, or missing SAN entries) reuses the existing key and does not require re-pairing; it is not a software update.

Remote Companion Agents can be updated on demand from Console Diagnostics (see below). The Gateway, the Blood Console server, and Agents from older releases without self-update support are updated manually as follows.

### Remote Companion Agent updates from Diagnostics

This action updates **only** the Companion Agent executable (`wincontainer-console-host.exe`) on a Remote Device (remote Windows x64 host installed through the remote setup). It does not update Local Device, the Gateway, the Console server, Wincontainer, or containers, and it does not change protocol 1 compatibility.

- **One-time prerequisite for older Agents:** an Agent installed from a release that predates self-update does not implement `POST /agent/self-update` and returns `404`. The update job fails with `update-not-supported`; update that Agent once manually with the new release setup package (see the manual steps below and [docs/remote-setup.md](remote-setup.md#update-the-agent-later)). After that one-time upgrade, future updates can be started from Diagnostics.
- **Gateway prerequisite:** the private project repository requires GitHub access on the Gateway PC. The Gateway resolves a token from `GITHUB_TOKEN`, then `GH_TOKEN`, or `gh auth token` (run `gh auth login` for that Windows user) and caches the resolved token until the Gateway restarts. It downloads only the fixed project release asset `wincontainer-console-host.exe`, verifies the release's GitHub SHA-256 digest and size, and refuses oversized (over 300 MiB) or mismatched downloads.
- **Triggering:** Diagnostics shows each Remote Device's reported Agent version (or `Unknown`). **Update remote Agent** targets the latest stable release; an optional advanced field accepts an exact strict `vX.Y.Z` tag (pre-release/build suffixes allowed). The Console proxies the request to the local Gateway, which allows one update per device; `409 update-in-progress` means a job is already active, and `503 console-gateway-unavailable` means the local Gateway is unreachable (Local Device remains available).
- **What happens:** the Gateway sends the verified executable over pinned TLS to the Agent's `/agent/self-update` endpoint with the Device Token. The Agent checks the content type, version, SHA-256, and Windows executable header, stages the exe under its state directory, launches the staged exe as `update apply`, responds `202`, and shuts down. The helper waits for the old process to exit, backs up the installed exe, copies and verifies the new exe, and then restarts the **Wincontainer Companion Agent** scheduled task (falling back to starting a detached Agent process if the task cannot be started). Pairing identity, keys, certificate, registry state, and Agent configuration are preserved, so there is no re-pairing or manual setup rerun on the VM.
- **Result and recovery:** the Gateway polls Agent health for up to 90 seconds and reports `completed` once the reported Agent version matches the target, with progress `queued` → `downloading` → `sending` → `restarting`. A timeout (`update-restart-timeout`) means the new Agent has not reported the target version yet; check the device status before retrying. If copying or hash verification fails, the helper restores the previous executable and reports an error such as `rollback-failed` (with the backup path) if restoration also fails. If the helper or restart fails, rerun the manual installer as recovery. The latest job is kept in Gateway memory and is shown again in Diagnostics after reloading the page until the Gateway restarts.

To update the Agent manually or update the Gateway:

1. Publish a new `wincontainer-console-host.exe` with `scripts\publish-release.ps1 -Version <tag>` (for example `-Version v1.0.0`) so the new build reports its version.
2. On the target PC, run the appropriate installer again from a non-elevated PowerShell session, passing the new executable explicitly when it is not at the default source path, for example:
   `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-agent.ps1 -SourcePath C:\path\to\wincontainer-console-host.exe`
   or `scripts\install-gateway.ps1 -SourcePath ...`.
3. The installer stops the existing task and installed executable, replaces the executable and runner, re-registers the same task, and starts it. The default state directory is preserved, so the Agent keeps its `DeviceId`, key/certificate, fingerprint, Pairing Code/token state, configuration, and the Gateway keeps its Device Registry, pins, and DPAPI-protected tokens. No re-pairing is needed after a normal update. If you used custom install/state paths, pass the same parameters so the same files are updated and the runner points to the same state.
4. Verify the Agent with `agent status` / `Get-NetTCPConnection -LocalPort 5443` and the Gateway with `curl.exe -s http://127.0.0.1:5444/api/devices`, then test the device connection in the Console. A briefly unavailable device during restart reports `device-offline` or `console-gateway-unavailable`; retry once the task is running. The Diagnostics **Install/Repair Gateway startup task** action only registers or repairs the sign-in task for the running host executable; it does not replace the installed executable, stop the running Gateway, or start a duplicate. The remote setup already installs the Agent startup task on Remote Devices; updating a Gateway task also does not change an Agent task.
5. For the separate Blood Console server (`console.exe`), rebuild/replace it manually with the existing Blood build workflow (`blood build wincontainer_console.main -o console.exe`) and restart it yourself; no installer or auto-updater manages that process. Updating a Remote Agent from Diagnostics replaces only that Agent executable; Gateway and Console still follow these manual update steps.

Do not copy Agent or Gateway state directories between accounts or PCs: DPAPI protection and the registry ACL are tied to the Windows user/machine. Backups of an Agent identity only work for the same Windows account on the same PC.

### Identity reset and clean reinstall

Reinstalling over the existing state directory does **not** rotate identity. To deliberately rotate identity, either use `agent reset` or start from empty state:

```powershell
Stop-ScheduledTask -TaskName 'Wincontainer Companion Agent' -ErrorAction SilentlyContinue
& "$env:LOCALAPPDATA\Programs\Wincontainer\CompanionAgent\wincontainer-console-host.exe" agent reset --state-dir "$env:LOCALAPPDATA\Wincontainer\CompanionAgent"
Start-ScheduledTask -TaskName 'Wincontainer Companion Agent'
```

`agent reset` generates a new RSA key pair, certificate, `DeviceId`, and fingerprint, clears pairing state, and preserves `config.json`. A clean reinstall that deletes the state directory and registers the Agent into empty state has the same identity effect. After either operation the old Console record reports `identity-changed` (or `device-offline`/`device-not-found` after address/record changes); do not expect the old pin to work. Issue a fresh code with `agent pair`, read and confirm the new fingerprint on the device, and pair again in the Console. If the `DeviceId` changed, add the device as a new record and remove the stale old record.

`agent renew-cert` reissues the certificate with the **existing** key pair, preserving fingerprint, `DeviceId`, and pairing; no Console re-pairing is required. It is normally unnecessary because startup renews eligible certificates automatically, but after a manual renew, restart the Agent task if it is running.

### Uninstall

Run these from the same non-elevated user account. If you used custom task, install, or state paths, substitute them.

Remove the Agent on a Remote Device:

```powershell
Stop-ScheduledTask -TaskName 'Wincontainer Companion Agent' -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'Wincontainer Companion Agent' -Confirm:$false
Remove-Item -LiteralPath "$env:LOCALAPPDATA\Programs\Wincontainer\CompanionAgent" -Recurse -Force
# Optional: delete identity and pairing state:
Remove-Item -LiteralPath "$env:LOCALAPPDATA\Wincontainer\CompanionAgent" -Recurse -Force
```

Also remove the device record in the Console UI. Delete the firewall rule from an elevated PowerShell session:

```powershell
Remove-NetFirewallRule -DisplayName 'Wincontainer Companion Agent (TCP 5443)'
```

Remove the Gateway on the Console PC:

```powershell
Stop-ScheduledTask -TaskName 'Wincontainer Console Gateway' -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'Wincontainer Console Gateway' -Confirm:$false
Remove-Item -LiteralPath "$env:LOCALAPPDATA\Programs\Wincontainer\ConsoleGateway" -Recurse -Force
# Optional: delete the Device Registry and encrypted Device Tokens:
Remove-Item -LiteralPath "$env:LOCALAPPDATA\Wincontainer\ConsoleGateway" -Recurse -Force
```

Deleting Gateway state removes the Console's registry and token copies but does not modify any Remote Device; run `agent unpair` or remove the Agent state on each Remote Device you are decommissioning. If you keep the Remote Device Agent but delete Gateway state, pair the devices again with fresh codes.

## GitHub Release and one-click Remote VM setup

The `Release` GitHub Actions workflow (`.github/workflows/release.yml`) publishes a GitHub Release when a `v*` tag is pushed, or when the workflow is dispatched manually for an existing tag. The manual dispatch inputs are `tag` (required, for example `v1.0.0`) and `draft` (optional). The workflow:

1. Validates the tag shape (`v1.2.3`, optionally with `-rc.1`-style suffix).
2. Runs `dotnet build WincontainerConsole.slnx -c Release` and `dotnet test WincontainerConsole.slnx -c Release --no-build`.
3. Runs `tests\packaging-checks.ps1`.
4. Runs `scripts\publish-release.ps1 -Version $env:RELEASE_TAG` to produce `publish\win-x64\wincontainer-console-host.exe` with the release tag (leading `v` stripped) embedded as its build version.
5. Runs `scripts\package-release.ps1` to produce the release assets in `publish\release`.
6. Creates or updates the GitHub Release with release notes and all packaged assets.

To publish a release:

```powershell
git tag v1.0.0
git push origin v1.0.0
# Or, for an existing tag, from GitHub CLI:
gh workflow run release.yml -f tag=v1.0.0
```

`scripts\package-release.ps1` accepts `-Version` (mandatory), `-SourceExecutable`, `-OutputDirectory`, `-BootstrapScript`, and `-DryRun`. It refuses to write directly to a drive root, the repository root, or an ancestor of the repository. It stages the zip, standalone executable, bootstrap script, `.sha256` sidecars, and `SHA256SUMS.txt`.

Each release publishes seven assets:

- `wincontainer-console-remote-setup.zip`
- `wincontainer-console-remote-setup.zip.sha256`
- `wincontainer-console-host.exe` (standalone self-contained Host; it does not configure the agent, task, or firewall by itself)
- `wincontainer-console-host.exe.sha256`
- `Install-WincontainerRemoteFromGitHub.ps1` (GitHub download bootstrap)
- `Install-WincontainerRemoteFromGitHub.ps1.sha256`
- `SHA256SUMS.txt`

The remote setup zip contains `wincontainer-console-host.exe`, `Install-WincontainerRemote.cmd`, `README-REMOTE-SETUP.md`, `RELEASE.txt`, and `scripts\install-remote.ps1`, `scripts\install-common.ps1`, and `scripts\install-firewall.ps1`.

`scripts\install-remote.ps1` is the one-click orchestrator used by the `.cmd` launcher and the bootstrap. For the current interactive user it plans and installs the Companion Agent (same defaults and identity-preserving update behavior as `install-agent.ps1`), optionally starts it and waits for TCP 5443, invokes the explicit firewall helper (the only elevation), and then runs `agent pair` to print the host, port, pairing code, fingerprint, and Console instructions. Parameters: `-ConsoleIp`, `-SkipFirewall`, `-NoPair`, `-NoStart`, `-DryRun`, plus optional `-SourcePath`, `-InstallDirectory`, `-StateDirectory`, and `-TaskName`. `-DryRun` prints a single JSON plan and changes nothing.

`scripts\install-from-github.ps1` is also published as `Install-WincontainerRemoteFromGitHub.ps1`. It downloads `wincontainer-console-remote-setup.zip` and its `.sha256` sidecar from the latest or a specified GitHub Release, requires the checksum to match, extracts to a temporary folder, runs `scripts\install-remote.ps1` with Windows PowerShell 5.1, and removes the temporary folder. It supports `-ReleaseTag`, `-BundlePath`, `-BundleUrl`, `-ConsoleIp`, `-SkipFirewall`, `-NoPair`, and `-DryRun`. It reads a GitHub token from `GITHUB_TOKEN`, then `GH_TOKEN`, then `gh auth token`.

**Repository visibility:** `japperJ/wincontainer-console-blood` is currently **private**. Anonymous GitHub Release download URLs and the `irm ... | iex` one-liner return 404 until the repository is public. For a private repository, the supported flows are downloading the zip and running `Install-WincontainerRemote.cmd` from a signed-in browser, or running the bootstrap with a token or signed-in GitHub CLI (`gh auth login`). Do not make the repository public just to enable the one-liner without the owner's explicit decision.

The user-facing step-by-step guide is [remote-setup.md](remote-setup.md), copied into the zip as `README-REMOTE-SETUP.md`. It covers the private-safe double-click flow, checksum verification, pairing on the Console PC, the public one-liner, authenticated bootstrap, `-DryRun`, what the installer changes, and troubleshooting (404/private access, UAC cancelled, Public network profile, port 5443 not listening, pairing failures, expected Remote Device restrictions, checksum mismatch, update, and uninstall).

## Legacy deployment paths

The following repository paths remain for historical reference and local experiments but are **legacy and unsupported for multi-device v1**:

- `Dockerfile` and running the Blood Console in a Wincontainer container
- `tools/relay.py` and its LAN-facing relay to loopback Wincontainer

They predate the Companion Agent, Console Gateway, Device Registry, DPAPI-backed tokens, per-user tasks, and firewall installation. They do not provide multi-device management, pairing, pinned TLS, or the Windows install/update flow, and no multi-device support or fixes are provided for them. The README's container/relay section is retained only to document that legacy path. Native Windows Console (`run-native.ps1` or `console.exe` on Windows) plus the installed .NET Companion Agent and Console Gateway is the supported deployment for multi-device v1.

## Automated packaging and installation checks

From the repository root in Windows PowerShell 5.1 (or PowerShell 7 invoking Windows PowerShell as noted):

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File tests\packaging-checks.ps1
```

The checks publish a temporary single-file `win-x64` executable, exercise its `agent status` CLI and read-only Gateway `/api/devices` and `/api/gateway/version` endpoints, and verify `scripts\publish-release.ps1`, the installer task/runner plans and dry-run behavior, and firewall rule planning. They also verify the release workflow statically, package the release artifacts into a temporary output directory and validate their layout and checksums, exercise `install-remote.ps1` in dry-run and failure paths, and run the bootstrap script offline against the local package zip (including checksum failure). They use dry-run, temporary directories, and static assertions and do **not** register real tasks, alter real firewall rules, contact GitHub, or trigger UAC. The command exits `0` only when all checks pass and prints a summary such as `Packaging checks: 296 passed, 0 failed`. Temporary files are cleaned up automatically.

Use the manual UAC smoke procedure above to verify actual elevation and real firewall rule creation. For repository development validation, also run the existing test suites documented in the README:

```powershell
dotnet build WincontainerConsole.slnx -v minimal
dotnet test WincontainerConsole.slnx -v minimal
blood check
blood test
blood lint
npm run test:http
```
