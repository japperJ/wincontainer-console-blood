# Wincontainer Console Remote VM Setup

This guide installs the Wincontainer Companion Agent on a remote Windows VM and pairs it with Wincontainer Console on your Console PC. The release package is self-contained: the remote VM does not need the .NET SDK, a separate .NET runtime, or this repository.

## Before you start

- **Console PC:** Wincontainer Console and Console Gateway are installed and running on the same LAN or VPN as the remote VM.
- **Remote VM:** Windows 10 or 11 x64, or Windows Server x64 with Desktop Experience. Wincontainer is already installed and running under the same interactive Windows user account that will run this installer. Do not run Wincontainer as a service under SYSTEM.
- **Account:** Run the installer by double-clicking it as your normal interactive user. Do not choose "Run as administrator" for the whole installer. Only the firewall step elevates, in its own UAC prompt.
- **Network:** The VM network profile is Private, and TCP port 5443 is allowed inbound from the Console PC or the local subnet. The installer configures this firewall rule for the Private profile only.
- **Access:** The VM can reach GitHub. The repository `japperJ/wincontainer-console-blood` is currently **private**, so a browser download requires signing in to GitHub with an account that can read it.

The installer is idempotent. Running it again updates the installed executable and reuses the existing agent state and pairing identity.

## Recommended setup: download and double-click (works while the repository is private)

Do these steps on the **remote VM**, in the interactive user session where Wincontainer is running.

### 1. Download the release package

Sign in to GitHub in the VM browser, then open:

https://github.com/japperJ/wincontainer-console-blood/releases/latest

Download these release assets from the latest release:

- `wincontainer-console-remote-setup.zip` (required)
- `SHA256SUMS.txt` (optional, for checksum verification)

If you use GitHub CLI on the VM instead (it downloads into the same `Downloads` folder used by the commands below):

```powershell
gh release download --repo japperJ/wincontainer-console-blood --pattern "wincontainer-console-remote-setup.zip" --pattern "SHA256SUMS.txt" --dir "$env:USERPROFILE\Downloads" --clobber
```

### 2. Unblock, verify, and extract

In File Explorer, right-click the downloaded zip, choose **Properties**, check **Unblock** if shown, click **OK**, then **Extract All** to a folder such as `%USERPROFILE%\Downloads\wincontainer-console-remote-setup`.

Or do the same in PowerShell:

```powershell
$zip = "$env:USERPROFILE\Downloads\wincontainer-console-remote-setup.zip"
$dest = "$env:USERPROFILE\Downloads\wincontainer-console-remote-setup"
Expand-Archive -LiteralPath $zip -DestinationPath $dest -Force
Get-ChildItem -LiteralPath $dest -Recurse -File | Unblock-File
```

Optional checksum check for a release downloaded into `Downloads`:

```powershell
Get-FileHash -Algorithm SHA256 "$env:USERPROFILE\Downloads\wincontainer-console-remote-setup.zip"
Get-Content "$env:USERPROFILE\Downloads\SHA256SUMS.txt"
```

The first 64-character hex value in the sidecar or matching line in `SHA256SUMS.txt` must equal the computed hash. If it does not match, delete the download and get it again; do not run the package.

The extracted folder must keep its layout, with `Install-WincontainerRemote.cmd` and `wincontainer-console-host.exe` at the root and the `scripts` folder next to them. Do not move only the `.cmd` file.

### 3. Run the one-click installer

Double-click:

```text
Install-WincontainerRemote.cmd
```

If the file came from the internet, Windows may say it was blocked. Only after verifying the checksum, choose **More info > Run anyway** if SmartScreen appears.

What happens, in order:

1. The installer verifies this is the full release package and checks that `wincontainer-console-host.exe` is next to the `scripts` folder.
2. It installs or updates the companion executable under `%LOCALAPPDATA%\Programs\Wincontainer\CompanionAgent` and the agent state under `%LOCALAPPDATA%\Wincontainer\CompanionAgent`.
3. It registers the per-user logon scheduled task `Wincontainer Companion Agent` and starts it.
4. A UAC prompt appears for the **firewall** step only. Approve it. The helper adds or replaces the inbound rule `Wincontainer Companion Agent (TCP 5443)` on the Private profile.
5. If you did not pass `-ConsoleIp`, the installer asks for the **Console PC IPv4 address**. Enter the Console PC's LAN IPv4 address, for example `192.168.1.20`, to restrict the firewall rule to that one address. Or press Enter to allow the whole local subnet (`LocalSubnet`).
6. The installer runs `agent pair` and prints the pairing details.

If the network profile is Public, the installer prints a warning and does not widen the firewall rule to Public. Switch the VM network to Private, then run the installer again. See Troubleshooting below.

Keep the window open at the end and copy the printed pairing block.

### 4. Pair from the Console PC

On the **Console PC**, open Wincontainer Console and choose **Add Windows Device**. Enter:

- **Display name:** any name you recognize, for example the VM hostname shown by the installer.
- **Host / IP:** the host or IPv4 address from the printed **Agent URL**. Enter only the host name or IPv4 address; do not include `https://` or the port.
- **Port:** the printed port (default `5443`).
- **Pairing code:** the code printed by the installer.
- **Fingerprint:** compare the printed fingerprint in Console with the one from the installer before confirming.

The pairing code is single-use and expires after about 5 minutes.

If the code expired, run `Install-WincontainerRemote.cmd` again on the VM (it is safe to rerun), or generate a new code manually on the VM:

```powershell
& "$env:LOCALAPPDATA\Programs\Wincontainer\CompanionAgent\wincontainer-console-host.exe" agent pair --state-dir "$env:LOCALAPPDATA%\Wincontainer\CompanionAgent"
```

After pairing, the VM appears as a Remote Device in Console. Wincontainer itself must keep running on the VM under that user. Some operations are intentionally unavailable on a Remote Device in this version; the Console shows `Not available on a Remote Device in this version` for those. Run those operations directly on the VM.

## Options and automation

### One-line install (network access to GitHub required)

When the repository is public, this Windows PowerShell one-liner downloads the bootstrap script and runs it:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "irm https://github.com/japperJ/wincontainer-console-blood/releases/latest/download/Install-WincontainerRemoteFromGitHub.ps1 | iex"
```

While the repository is **private**, the anonymous URL above returns 404. Use one of these authenticated alternatives on the VM instead.

GitHub CLI signed in (`gh auth login`):

```powershell
New-Item -ItemType Directory -Force "$env:TEMP\wc-setup" | Out-Null
gh release download --repo japperJ/wincontainer-console-blood --pattern "Install-WincontainerRemoteFromGitHub.ps1" --dir "$env:TEMP\wc-setup" --clobber
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\wc-setup\Install-WincontainerRemoteFromGitHub.ps1"
```

Or download `Install-WincontainerRemoteFromGitHub.ps1` from the release page in a signed-in browser and run it from PowerShell:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\Downloads\Install-WincontainerRemoteFromGitHub.ps1"
```

The bootstrap script needs a GitHub token to read a private release. It looks for, in order:

1. `GITHUB_TOKEN`
2. `GH_TOKEN`
3. `gh auth token` (when GitHub CLI is installed and signed in)

It downloads `wincontainer-console-remote-setup.zip` and its `.sha256` sidecar, verifies the SHA-256 hash, extracts to a temporary folder, runs the same `scripts\install-remote.ps1` installer, and removes the temporary files. It never prints the token.

Bootstrap parameters:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\wc-setup\Install-WincontainerRemoteFromGitHub.ps1" -ReleaseTag v1.0.0 -ConsoleIp 192.168.1.20
```

- `-ReleaseTag <tag>`: install a specific release instead of the latest.
- `-ConsoleIp <ipv4>`: skip the Console PC prompt and restrict the firewall rule to that address.
- `-SkipFirewall`: skip the firewall step (for example when an administrator already created the rule).
- `-NoPair`: install and start the agent without generating a pairing code.
- `-DryRun`: print the installer plan as JSON and make no system changes. The bootstrap still downloads the package to a temporary folder and verifies its checksum, then deletes the temporary folder.
- `-BundlePath <zip>`: use an already-downloaded package zip instead of GitHub. If a matching `<zip>.sha256` sidecar exists next to it, it is verified.
- `-BundleUrl <zip-url>`: download the package zip and `<zip-url>.sha256` from explicit URLs.

Direct installer equivalents (from the extracted package folder):

```powershell
.\Install-WincontainerRemote.cmd -ConsoleIp 192.168.1.20
.\Install-WincontainerRemote.cmd -SkipFirewall -NoPair
.\Install-WincontainerRemote.cmd -DryRun
```

`-DryRun` prints one JSON object describing the resolved account, install paths, task, executable source, and firewall plan, without copying files, registering a task, or changing firewall rules.

## What the installer changes

| Item | Location / value |
| --- | --- |
| Installed executable | `%LOCALAPPDATA%\Programs\Wincontainer\CompanionAgent\wincontainer-console-host.exe` |
| Runner script | `%LOCALAPPDATA%\Programs\Wincontainer\CompanionAgent\run-companion-agent.ps1` |
| Agent state and identity | `%LOCALAPPDATA%\Wincontainer\CompanionAgent` |
| Logon task | `Wincontainer Companion Agent` (per-user, current interactive user) |
| Agent listener | TCP port 5443 (default) |
| Firewall rule | `Wincontainer Companion Agent (TCP 5443)`, inbound allow, Private profile, TCP 5443, remote address `LocalSubnet` or the Console PC IPv4 |
| Elevation | Only the firewall helper elevates via UAC |

The installer does not install Wincontainer, Console Gateway, or a Windows service. Wincontainer and Console Gateway stay on the Console PC; the VM runs Wincontainer plus the Companion Agent.

## Release assets and package contents

Each release publishes:

- `wincontainer-console-remote-setup.zip` - complete remote setup package.
- `wincontainer-console-remote-setup.zip.sha256` - SHA-256 sidecar for the zip.
- `wincontainer-console-host.exe` - the same self-contained Host executable as a standalone download for manual use or update. It does not configure the agent, task, or firewall by itself.
- `wincontainer-console-host.exe.sha256` - SHA-256 sidecar for the executable.
- `Install-WincontainerRemoteFromGitHub.ps1` - GitHub download bootstrap.
- `Install-WincontainerRemoteFromGitHub.ps1.sha256` - SHA-256 sidecar for the bootstrap.
- `SHA256SUMS.txt` - all three hashes in one file.

Inside `wincontainer-console-remote-setup.zip`:

| Path | Purpose |
| --- | --- |
| `wincontainer-console-host.exe` | Self-contained Host executable for `win-x64` |
| `Install-WincontainerRemote.cmd` | Double-click launcher; runs `scripts\install-remote.ps1` |
| `README-REMOTE-SETUP.md` | This guide |
| `RELEASE.txt` | Release version, source commit, build time, and quick instructions |
| `scripts\install-remote.ps1` | One-click installer orchestrator |
| `scripts\install-common.ps1` | Shared install planning, file copy, runner, and scheduled task logic |
| `scripts\install-firewall.ps1` | Firewall rule helper (self-elevates with UAC) |

## Troubleshooting

### Download says 404 or access denied

The repository is private. Sign in to GitHub in a browser on the VM and download the release asset from the release page, or authenticate GitHub CLI with `gh auth login` and use the bootstrap or `gh release download` commands above. Setting `GITHUB_TOKEN` in the VM environment to a token that can read the repository also works for the bootstrap script.

### Smoke test before installing: -DryRun

Run this from the extracted package folder:

```powershell
.\Install-WincontainerRemote.cmd -DryRun
```

It prints JSON with `dryRun: true` and exits without copying files, registering a task, or modifying the firewall. In the JSON, check that `account` is your normal interactive user, `agent.installedExecutable` and `agent.stateDirectory` point where you expect, and `firewall.localPort` is `5443` with `profile` set to `Private`.

### "The setup package is missing..." or source executable not found

Extract the entire zip and run `Install-WincontainerRemote.cmd` from the extracted root. The root must contain `wincontainer-console-host.exe` next to `Install-WincontainerRemote.cmd` and the `scripts` folder. If you only copied the `.cmd`, use the full zip instead.

### UAC prompt was cancelled or firewall setup failed

The firewall step needs administrator approval. Run `Install-WincontainerRemote.cmd` again and approve the UAC prompt. If policy blocks self-elevation, open an elevated PowerShell in the package folder, run only the firewall helper, then run the installer with `-SkipFirewall` as your normal user:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-firewall.ps1 -ConsoleIp 192.168.1.20
```

Then, in a normal (non-elevated) PowerShell in the package folder:

```powershell
.\Install-WincontainerRemote.cmd -SkipFirewall
```

Replace `192.168.1.20` with the Console PC IPv4 address, or omit `-ConsoleIp` to allow `LocalSubnet`.

### Network profile warning

The installer refuses to add a firewall rule for the Public profile. On the VM, set the active network to Private:

Settings > Network & internet > Ethernet (or Wi-Fi) > click the network name > Network profile type > Private.

Or in an elevated PowerShell:

```powershell
Get-NetConnectionProfile
Set-NetConnectionProfile -InterfaceAlias "Ethernet" -NetworkCategory Private
```

Use the actual interface alias from `Get-NetConnectionProfile`. Then run `Install-WincontainerRemote.cmd` again.

### Agent task is installed but port 5443 is not listening

Check the task, start it, and test the listener on the VM:

```powershell
Get-ScheduledTask -TaskName "Wincontainer Companion Agent" | Format-List TaskName,State
schtasks /Run /TN "Wincontainer Companion Agent"
Start-Sleep -Seconds 2
Test-NetConnection 127.0.0.1 -Port 5443
netstat -ano | findstr :5443
```

If another process owns port 5443, stop or reconfigure that process. If the task exists but does not start, run the installed executable directly to see its error output, or rerun the installer so it recreates the runner and task.

The agent must run in the same interactive user session as Wincontainer. Confirm Wincontainer is running under that user and not as a service or under SYSTEM.

### Console cannot connect or pairing fails

On the **Console PC**, test reachability to the VM:

```powershell
Test-NetConnection <vm-ip-address> -Port 5443
```

Then check on the VM:

- The printed Agent URL host is the VM's LAN/VPN IPv4 address, not `127.0.0.1` or a different adapter.
- `Get-NetFirewallRule -DisplayName "Wincontainer Companion Agent (TCP 5443)"` exists, is enabled, allows TCP 5443 inbound, and is enabled for the Private profile.
- If you entered a Console PC IPv4 during setup, it is the Console PC's current IP. If the IP changed, rerun `Install-WincontainerRemote.cmd` with the new address (or leave it blank for `LocalSubnet`); the rule is replaced.
- A VPN or Wi-Fi client-isolation setting is not blocking traffic between Console PC and VM.

In Console, enter only the host/IP and port separately; do not paste `https://host:5443` into the Host/IP box. Pairing codes are single-use and expire after about 5 minutes. Generate a new code by rerunning the installer on the VM or by running the manual `agent pair` command from earlier. If the fingerprint does not match, do not pair; verify you are connecting to the intended VM and regenerate the code.

### "Not available on a Remote Device in this version"

This is expected. Some operations are intentionally blocked on a Remote Device in this version. Run those operations directly on the VM with Wincontainer.

### Checksum mismatch

Delete the downloaded zip and sidecars and download them again. Never run a package whose SHA-256 does not match its sidecar or `SHA256SUMS.txt`.

### Update the agent later

Once a Companion Agent is running a release that includes self-update, update it from Wincontainer Console **Diagnostics**: select the Remote Device and use **Update remote Agent** for the latest stable release, or the optional exact `vX.Y.Z` tag field. The Console Gateway PC must have access to the private GitHub repository and GitHub authentication (`gh auth login`, or `GITHUB_TOKEN`/`GH_TOKEN` available to the Gateway). The Gateway downloads the fixed `wincontainer-console-host.exe` release asset, verifies GitHub's SHA-256 digest, sends it over pinned TLS with the Device Token, and the Agent verifies it again, replaces itself with rollback, and restarts its scheduled task. Pairing, identity, and state are preserved; no re-pairing or rerun on the VM is needed. This updates only the Companion Agent—not Local Device, Gateway, Console, Wincontainer, or containers.

An Agent installed from an older release that predates self-update returns `404` and fails with `update-not-supported`. Update it once manually: download the latest release zip, extract it, and double-click `Install-WincontainerRemote.cmd` again, or rerun the authenticated bootstrap one-liner. After that one-time upgrade, future updates work from Diagnostics. The manual installer remains available as recovery if a self-update helper or restart fails; it replaces the executable, refreshes the logon task, restarts the agent, and keeps the state directory and pairing identity. If pairing was removed or expired, generate a new code with `agent pair` or the installer.

### Uninstall the agent

In a normal PowerShell on the VM:

```powershell
Stop-ScheduledTask -TaskName "Wincontainer Companion Agent" -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName "Wincontainer Companion Agent" -Confirm:$false -ErrorAction SilentlyContinue
Remove-Item "$env:LOCALAPPDATA\Programs\Wincontainer\CompanionAgent" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item "$env:LOCALAPPDATA\Wincontainer\CompanionAgent" -Recurse -Force -ErrorAction SilentlyContinue
```

In an elevated PowerShell, remove the firewall rule:

```powershell
Remove-NetFirewallRule -DisplayName "Wincontainer Companion Agent (TCP 5443)" -ErrorAction SilentlyContinue
```

Then remove the Remote Device entry in Wincontainer Console.
