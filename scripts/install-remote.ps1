[CmdletBinding()]
param(
    [string]$ConsoleIp,
    [switch]$SkipFirewall,
    [switch]$DryRun,
    [switch]$NoPair,
    [switch]$NoStart,
    [string]$SourcePath,
    [string]$InstallDirectory,
    [string]$StateDirectory,
    [string]$TaskName
)

$ErrorActionPreference = 'Stop'

function ConvertTo-WincontainerProcessArgument {
    param([string]$Value)

    if ($Value -notmatch '[\s"]') {
        return $Value
    }
    $escaped = $Value.Replace('"', '\"')
    $escaped = $escaped -replace '(\\+)$', '$1$1'
    return '"' + $escaped + '"'
}

function Assert-WincontainerConsoleIp {
    param([string]$Value)

    if ([string]::IsNullOrWhiteSpace($Value)) {
        throw 'ConsoleIp must be a specific unicast IPv4 address.'
    }
    $candidate = $Value.Trim()
    $address = $null
    if ($candidate -notmatch '^([0-9]{1,3}\.){3}[0-9]{1,3}$' -or -not [System.Net.IPAddress]::TryParse($candidate, [ref]$address)) {
        throw "ConsoleIp '$candidate' is not a valid IPv4 address."
    }
    if ($address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) {
        throw "ConsoleIp '$candidate' is not a valid IPv4 address."
    }
    $bytes = $address.GetAddressBytes()
    $isUnspecified = ($bytes[0] -eq 0 -and $bytes[1] -eq 0 -and $bytes[2] -eq 0 -and $bytes[3] -eq 0)
    if ($isUnspecified -or $bytes[0] -eq 0 -or $bytes[0] -ge 224) {
        throw "ConsoleIp '$candidate' must be a specific unicast IPv4 address."
    }
    return $address.ToString()
}

function Invoke-WincontainerProcess {
    param(
        [Parameter(Mandatory = $true)][string]$FileName,
        [string[]]$Arguments = @(),
        [switch]$CaptureOutput
    )

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FileName
    $psi.UseShellExecute = $false
    $psi.Arguments = (@($Arguments | ForEach-Object { ConvertTo-WincontainerProcessArgument $_ }) -join ' ')
    if ($CaptureOutput) {
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.StandardOutputEncoding = New-Object System.Text.UTF8Encoding($false)
        $psi.StandardErrorEncoding = New-Object System.Text.UTF8Encoding($false)
    }

    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $psi
    [void]$process.Start()
    if ($CaptureOutput) {
        $stdoutTask = $process.StandardOutput.ReadToEndAsync()
        $stderrTask = $process.StandardError.ReadToEndAsync()
        $process.WaitForExit()
        return [pscustomobject]@{
            ExitCode = $process.ExitCode
            StdOut = $stdoutTask.GetAwaiter().GetResult()
            StdErr = $stderrTask.GetAwaiter().GetResult()
        }
    }
    $process.WaitForExit()
    return [pscustomobject]@{
        ExitCode = $process.ExitCode
        StdOut = ''
        StdErr = ''
    }
}

function Test-WincontainerTcpListener {
    param(
        [Parameter(Mandatory = $true)][string]$Address,
        [Parameter(Mandatory = $true)][int]$Port,
        [int]$TimeoutMilliseconds = 300
    )

    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $result = $client.BeginConnect($Address, $Port, $null, $null)
        if (-not $result.AsyncWaitHandle.WaitOne($TimeoutMilliseconds)) {
            return $false
        }
        $client.EndConnect($result)
        return $true
    }
    catch {
        return $false
    }
    finally {
        $client.Close()
    }
}

function ConvertTo-WincontainerPowerShellLiteral {
    param([string]$Value)

    return "'" + $Value.Replace("'", "''") + "'"
}

$scriptDirectory = $PSScriptRoot
$packageRoot = Split-Path -Parent $scriptDirectory
. (Join-Path $scriptDirectory 'install-common.ps1')

$consoleIpSpecified = $PSBoundParameters.ContainsKey('ConsoleIp')
$normalizedConsoleIp = $null
if ($consoleIpSpecified) {
    $normalizedConsoleIp = Assert-WincontainerConsoleIp -Value $ConsoleIp
}

$resolvedSourcePath = $SourcePath
if ([string]::IsNullOrWhiteSpace($resolvedSourcePath)) {
    $packageExecutable = Join-Path $packageRoot 'wincontainer-console-host.exe'
    if (Test-Path -LiteralPath $packageExecutable -PathType Leaf) {
        $resolvedSourcePath = $packageExecutable
    }
}

$account = Get-WincontainerInteractiveAccount
$agentPlan = New-WincontainerModePlan -Mode 'agent' -Account $account -ScriptDirectory $scriptDirectory -SourcePath $resolvedSourcePath -InstallDirectory $InstallDirectory -StateDirectory $StateDirectory -TaskName $TaskName -NoStart ([bool]$NoStart)
$agentPlan.dryRun = [bool]$DryRun

$firewallScriptPath = Join-Path $scriptDirectory 'install-firewall.ps1'
$firewallPlan = $null
$firewallArguments = @()
if (-not $SkipFirewall) {
    $firewallArguments = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $firewallScriptPath)
    if ($DryRun) {
        $firewallArguments += '-DryRun'
    }
    if ($consoleIpSpecified) {
        $firewallArguments += @('-ConsoleIp', $normalizedConsoleIp)
    }
    $firewallResult = Invoke-WincontainerProcess -FileName (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -Arguments $firewallArguments -CaptureOutput
    if ($firewallResult.ExitCode -ne 0) {
        $firewallError = $firewallResult.StdErr.Trim()
        if ([string]::IsNullOrWhiteSpace($firewallError)) {
            $firewallError = $firewallResult.StdOut.Trim()
        }
        if ([string]::IsNullOrWhiteSpace($firewallError)) {
            $firewallError = 'The firewall helper returned no details.'
        }
        throw "Firewall planning failed: $firewallError"
    }
    if ($DryRun) {
        try {
            $firewallPlan = $firewallResult.StdOut.Trim() | ConvertFrom-Json
        }
        catch {
            throw "Firewall dry-run returned invalid JSON: $($firewallResult.StdOut.Trim())"
        }
    }
}

if ($DryRun) {
    [pscustomobject][ordered]@{
        dryRun = $true
        account = $account
        skipFirewall = [bool]$SkipFirewall
        noStart = [bool]$NoStart
        noPair = [bool]$NoPair
        pairAfterInstall = (-not $NoPair)
        consoleIp = $normalizedConsoleIp
        agent = $agentPlan
        firewall = $firewallPlan
    } | ConvertTo-Json -Depth 8
    exit 0
}

try {
    Write-Host 'Wincontainer Console Companion Agent remote setup'
    Write-Host '================================================='
    Write-Host ''

    if (-not (Test-WincontainerTcpListener -Address '127.0.0.1' -Port 5123)) {
        Write-Warning 'Wincontainer is not listening on 127.0.0.1:5123. Start Wincontainer under this same Windows user before pairing; the agent can still be installed.'
    }

    try {
        $publicProfiles = @(Get-NetConnectionProfile -ErrorAction Stop | Where-Object { $_.NetworkCategory -eq 'Public' })
        if ($publicProfiles.Count -gt 0) {
            $profileNames = ($publicProfiles | ForEach-Object { $_.Name }) -join ', '
            Write-Warning "Network profile is Public for: $profileNames. The firewall rule allows TCP 5443 only on Private networks. Set the network profile to Private in Windows Settings, then rerun this installer if the Console cannot connect."
        }
    }
    catch {
        Write-Warning "Could not inspect network profiles: $($_.Exception.Message)"
    }

    $firewallConsoleIp = $normalizedConsoleIp
    if (-not $SkipFirewall -and -not $consoleIpSpecified -and -not [Console]::IsInputRedirected) {
        $answer = Read-Host 'Console PC IPv4 address (blank = allow only the local subnet)'
        if (-not [string]::IsNullOrWhiteSpace($answer)) {
            $firewallConsoleIp = Assert-WincontainerConsoleIp -Value $answer
        }
    }

    Write-Host ''
    Write-Host "Installing Companion Agent for $account ..."
    Install-WincontainerMode -Mode 'agent' -ScriptDirectory $scriptDirectory -SourcePath $resolvedSourcePath -InstallDirectory $InstallDirectory -StateDirectory $StateDirectory -TaskName $TaskName -NoStart:([bool]$NoStart) -SuppressFirewallNotice:(-not $SkipFirewall)

    if (-not $NoStart) {
        $deadline = (Get-Date).AddSeconds(15)
        $listening = $false
        while ((Get-Date) -lt $deadline) {
            if (Test-WincontainerTcpListener -Address '127.0.0.1' -Port 5443) {
                $listening = $true
                break
            }
            Start-Sleep -Milliseconds 500
        }
        if (-not $listening) {
            Write-Warning 'The Companion Agent did not start listening on TCP 5443 within 15 seconds. Check Task Scheduler for "Wincontainer Companion Agent"; rerunning this installer also starts it.'
        }
    }

    if (-not $SkipFirewall) {
        Write-Host ''
        Write-Host 'Configuring the Windows Firewall rule. Approve the UAC prompt if one appears ...'
        $firewallRunArguments = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $firewallScriptPath)
        if (-not [string]::IsNullOrWhiteSpace($firewallConsoleIp)) {
            $firewallRunArguments += @('-ConsoleIp', $firewallConsoleIp)
        }
        $firewallRun = Invoke-WincontainerProcess -FileName (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -Arguments $firewallRunArguments -CaptureOutput
        if ($firewallRun.ExitCode -ne 0) {
            $firewallError = $firewallRun.StdErr.Trim()
            if ([string]::IsNullOrWhiteSpace($firewallError)) {
                $firewallError = $firewallRun.StdOut.Trim()
            }
            if ([string]::IsNullOrWhiteSpace($firewallError)) {
                $firewallError = 'The elevated firewall helper did not report a reason. The UAC prompt may have been cancelled or the helper failed. Approve the UAC prompt and rerun the installer.'
            }
            throw "Firewall setup failed: $firewallError"
        }
        $appliedFirewall = $null
        try {
            $appliedFirewall = $firewallRun.StdOut.Trim() | ConvertFrom-Json
        }
        catch {
            throw "Firewall setup returned invalid JSON: $($firewallRun.StdOut.Trim())"
        }
        Write-Host "Firewall rule applied: TCP $($appliedFirewall.localPort), $($appliedFirewall.profile) profile, remote address $($appliedFirewall.remoteAddress)."
    }
    else {
        Write-Host ''
        Write-Host 'Firewall setup skipped (-SkipFirewall).'
    }

    if ($NoPair) {
        Write-Host ''
        Write-Host 'Pairing code generation skipped (-NoPair). To pair later run:'
        Write-Host ("  & {0} agent pair --state-dir {1}" -f (ConvertTo-WincontainerPowerShellLiteral $agentPlan.installedExecutable), (ConvertTo-WincontainerPowerShellLiteral $agentPlan.stateDirectory))
        exit 0
    }

    if (-not (Test-Path -LiteralPath $agentPlan.installedExecutable -PathType Leaf)) {
        throw "Installed executable not found: $($agentPlan.installedExecutable)"
    }

    $pairResult = Invoke-WincontainerProcess -FileName $agentPlan.installedExecutable -Arguments @('agent', 'pair', '--state-dir', $agentPlan.stateDirectory) -CaptureOutput
    if ($pairResult.ExitCode -ne 0) {
        $pairError = $pairResult.StdErr.Trim()
        if ([string]::IsNullOrWhiteSpace($pairError)) {
            $pairError = $pairResult.StdOut.Trim()
        }
        if ([string]::IsNullOrWhiteSpace($pairError)) {
            $pairError = 'The executable returned no error details.'
        }
        throw "Pairing code generation failed (exit $($pairResult.ExitCode)): $pairError"
    }
    $pairing = $null
    try {
        $pairing = $pairResult.StdOut.Trim() | ConvertFrom-Json
    }
    catch {
        throw "Pairing code generation returned invalid JSON: $($pairResult.StdOut.Trim())"
    }
    if ([string]::IsNullOrWhiteSpace([string]$pairing.pairingCode) -or [string]::IsNullOrWhiteSpace([string]$pairing.lanUrl) -or [string]::IsNullOrWhiteSpace([string]$pairing.fingerprint)) {
        throw "Pairing output is incomplete: $($pairResult.StdOut.Trim())"
    }

    $lanUri = $null
    if (-not [System.Uri]::TryCreate([string]$pairing.lanUrl, [System.UriKind]::Absolute, [ref]$lanUri)) {
        throw "Pairing output contains an invalid LAN URL: $($pairing.lanUrl)"
    }
    $pairingHost = $lanUri.Host
    if ($lanUri.HostNameType -eq [System.UriHostNameType]::IPv6) {
        $pairingHost = $pairingHost.Trim('[', ']')
    }

    Write-Host ''
    Write-Host '=== Pair this Remote Device with the Console PC ==='
    Write-Host ("Suggested display name : {0}" -f $env:COMPUTERNAME)
    Write-Host ("Host / IP              : {0}" -f $pairingHost)
    Write-Host ("Port                   : {0}" -f $lanUri.Port)
    Write-Host ("Pairing code           : {0}" -f $pairing.pairingCode)
    Write-Host ("Fingerprint            : {0}" -f $pairing.fingerprint)
    Write-Host ("Agent URL              : {0}" -f $pairing.lanUrl)
    Write-Host ''
    Write-Host 'On the Console PC, open Wincontainer Console -> Add Windows Device, enter the host/IP and port above (not the URL), enter the pairing code, compare the fingerprint, and confirm.'
    Write-Host 'The pairing code is single-use and expires after 5 minutes. If it expires, run:'
    Write-Host ("  & {0} agent pair --state-dir {1}" -f (ConvertTo-WincontainerPowerShellLiteral $agentPlan.installedExecutable), (ConvertTo-WincontainerPowerShellLiteral $agentPlan.stateDirectory))
    exit 0
}
catch {
    [Console]::Error.WriteLine("ERROR: $($_.Exception.Message)")
    exit 1
}
