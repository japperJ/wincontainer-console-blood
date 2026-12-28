[CmdletBinding()]
param(
    [string]$RuleName = 'Wincontainer Companion Agent (TCP 5443)',
    [string]$ConsoleIp,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Test-WincontainerElevated {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
}

function ConvertTo-WincontainerProcessArgument {
    param([string]$Value)

    if ($Value -notmatch '[\s"]') {
        return $Value
    }
    $escaped = $Value.Replace('"', '\"')
    $escaped = $escaped -replace '(\\+)$', '$1$1'
    return '"' + $escaped + '"'
}

function New-WincontainerFirewallPlan {
    param(
        [string]$RuleName,
        [string]$ConsoleIp,
        [bool]$ConsoleIpSpecified
    )

    if ([string]::IsNullOrWhiteSpace($RuleName)) {
        throw 'RuleName must not be empty.'
    }
    $trimmedRuleName = $RuleName.Trim()
    if ($trimmedRuleName -match '[*?\[\]"]' -or $trimmedRuleName -match '[\x00-\x1f]') {
        throw 'RuleName must not contain wildcard characters, quotes, or control characters.'
    }

    $remoteAddress = 'LocalSubnet'
    if ($ConsoleIpSpecified) {
        if ([string]::IsNullOrWhiteSpace($ConsoleIp)) {
            throw 'ConsoleIp must be a specific IPv4 address.'
        }
        $candidate = $ConsoleIp.Trim()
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
        $remoteAddress = $address.ToString()
    }

    return [pscustomobject][ordered]@{
        ruleName = $trimmedRuleName
        direction = 'Inbound'
        action = 'Allow'
        protocol = 'TCP'
        localPort = 5443
        profile = 'Private'
        remoteAddress = $remoteAddress
        enabled = $true
        requiresElevation = $true
        dryRun = $true
    }
}

function Set-WincontainerFirewallRule {
    param($Plan)

    $existingRules = Get-NetFirewallRule -DisplayName $Plan.ruleName -ErrorAction SilentlyContinue
    foreach ($existingRule in @($existingRules)) {
        if ($null -ne $existingRule) {
            Remove-NetFirewallRule -Name $existingRule.Name -ErrorAction Stop
        }
    }

    New-NetFirewallRule `
        -DisplayName $Plan.ruleName `
        -Direction Inbound `
        -Action Allow `
        -Protocol TCP `
        -LocalPort $Plan.localPort `
        -Profile Private `
        -RemoteAddress $Plan.remoteAddress `
        -Enabled True | Out-Null
}

$consoleIpSpecified = $PSBoundParameters.ContainsKey('ConsoleIp')

try {
    $plan = New-WincontainerFirewallPlan -RuleName $RuleName -ConsoleIp $ConsoleIp -ConsoleIpSpecified $consoleIpSpecified
}
catch {
    [Console]::Error.WriteLine("Error: $($_.Exception.Message)")
    exit 1
}

if ($DryRun) {
    Write-Output ($plan | ConvertTo-Json -Depth 4)
    exit 0
}

if (-not (Test-WincontainerElevated)) {
    $scriptPath = $PSCommandPath
    if ([string]::IsNullOrWhiteSpace($scriptPath)) {
        $scriptPath = $MyInvocation.MyCommand.Path
    }

    $childArguments = @(
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy', 'Bypass',
        '-File', (ConvertTo-WincontainerProcessArgument $scriptPath),
        '-RuleName', (ConvertTo-WincontainerProcessArgument $plan.ruleName)
    )
    if ($consoleIpSpecified) {
        $childArguments += @('-ConsoleIp', (ConvertTo-WincontainerProcessArgument $plan.remoteAddress))
    }

    $powerShellPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    try {
        $elevatedProcess = Start-Process -FilePath $powerShellPath -Verb RunAs -ArgumentList ($childArguments -join ' ') -Wait -PassThru
    }
    catch {
        [Console]::Error.WriteLine("Error: elevation for the firewall step failed or was cancelled: $($_.Exception.Message)")
        exit 1
    }

    if ($null -eq $elevatedProcess) {
        [Console]::Error.WriteLine('Error: the elevated firewall helper did not start.')
        exit 1
    }
    if ($elevatedProcess.ExitCode -ne 0) {
        exit $elevatedProcess.ExitCode
    }
}
else {
    try {
        Set-WincontainerFirewallRule -Plan $plan
    }
    catch {
        [Console]::Error.WriteLine("Error: failed to install the firewall rule: $($_.Exception.Message)")
        exit 1
    }
}

$plan.dryRun = $false
$plan | Add-Member -NotePropertyName applied -NotePropertyValue $true
Write-Output ($plan | ConvertTo-Json -Depth 4)
exit 0
