function ConvertTo-WincontainerXmlText {
    param([string]$Value)

    return [System.Security.SecurityElement]::Escape($Value)
}

function Resolve-WincontainerPath {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$BasePath
    )

    if ([string]::IsNullOrWhiteSpace($Path)) {
        throw 'Path cannot be empty.'
    }
    if (-not [System.IO.Path]::IsPathRooted($Path)) {
        $Path = Join-Path $BasePath $Path
    }
    return [System.IO.Path]::GetFullPath($Path)
}

function Get-WincontainerInteractiveAccount {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $sid = $identity.User.Value
    if ($sid -eq 'S-1-5-18' -or $identity.Name -match '(?i)(^|\\)(SYSTEM|LocalSystem)$') {
        throw 'Run this installer as the interactive Windows user that runs Wincontainer, not as LocalSystem or SYSTEM.'
    }
    return $identity.Name
}

function New-WincontainerRunnerContent {
    param(
        [Parameter(Mandatory = $true)][string]$Mode,
        [Parameter(Mandatory = $true)][string]$StateDirectory
    )

    $quotedState = $StateDirectory.Replace("'", "''")
    $lines = @(
        "`$ErrorActionPreference = 'Stop'",
        "`$exe = Join-Path `$PSScriptRoot 'wincontainer-console-host.exe'",
        "`$arguments = @('$Mode', 'run', '--state-dir', '$quotedState')",
        '& $exe @arguments',
        'exit $LASTEXITCODE'
    )
    return ($lines -join "`r`n") + "`r`n"
}

function New-WincontainerTaskXml {
    param(
        [Parameter(Mandatory = $true)][string]$Description,
        [Parameter(Mandatory = $true)][string]$Account,
        [Parameter(Mandatory = $true)][string]$Command,
        [Parameter(Mandatory = $true)][string]$Arguments,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory
    )

    $template = @'
<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>{0}</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>{1}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>{1}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>{2}</Command>
      <Arguments>{3}</Arguments>
      <WorkingDirectory>{4}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
'@

    return $template -f (ConvertTo-WincontainerXmlText $Description), (ConvertTo-WincontainerXmlText $Account), (ConvertTo-WincontainerXmlText $Command), (ConvertTo-WincontainerXmlText $Arguments), (ConvertTo-WincontainerXmlText $WorkingDirectory)
}

function New-WincontainerModePlan {
    param(
        [Parameter(Mandatory = $true)][ValidateSet('agent', 'gateway')][string]$Mode,
        [Parameter(Mandatory = $true)][string]$Account,
        [Parameter(Mandatory = $true)][string]$ScriptDirectory,
        [string]$SourcePath,
        [string]$InstallDirectory,
        [string]$StateDirectory,
        [string]$TaskName,
        [bool]$NoStart
    )

    $modeName = $Mode.ToLowerInvariant()
    if ($modeName -eq 'agent') {
        $leafName = 'CompanionAgent'
        $defaultTaskName = 'Wincontainer Companion Agent'
        $runnerName = 'run-companion-agent.ps1'
        $description = 'Runs the Wincontainer Companion Agent in the signed-in user session.'
    }
    else {
        $leafName = 'ConsoleGateway'
        $defaultTaskName = 'Wincontainer Console Gateway'
        $runnerName = 'run-console-gateway.ps1'
        $description = 'Runs the Wincontainer Console Gateway in the signed-in user session.'
    }

    $localAppData = [Environment]::GetFolderPath('LocalApplicationData')
    if ([string]::IsNullOrWhiteSpace($localAppData)) {
        throw 'Could not resolve the current user LocalAppData directory.'
    }
    $workingDirectory = (Get-Location).Path
    $repoRoot = Split-Path -Parent $ScriptDirectory

    if ([string]::IsNullOrWhiteSpace($SourcePath)) {
        $resolvedSource = Join-Path $repoRoot 'publish\win-x64\wincontainer-console-host.exe'
    }
    else {
        $resolvedSource = Resolve-WincontainerPath -Path $SourcePath -BasePath $workingDirectory
    }

    if ([string]::IsNullOrWhiteSpace($InstallDirectory)) {
        $resolvedInstall = Join-Path $localAppData (Join-Path 'Programs\Wincontainer' $leafName)
    }
    else {
        $resolvedInstall = Resolve-WincontainerPath -Path $InstallDirectory -BasePath $workingDirectory
    }

    if ([string]::IsNullOrWhiteSpace($StateDirectory)) {
        $resolvedState = Join-Path $localAppData (Join-Path 'Wincontainer' $leafName)
    }
    else {
        $resolvedState = Resolve-WincontainerPath -Path $StateDirectory -BasePath $workingDirectory
    }

    if ([string]::IsNullOrWhiteSpace($TaskName)) {
        $resolvedTaskName = $defaultTaskName
    }
    else {
        $resolvedTaskName = $TaskName.Trim()
    }

    $installedExecutable = Join-Path $resolvedInstall 'wincontainer-console-host.exe'
    $runnerPath = Join-Path $resolvedInstall $runnerName
    $runnerContent = New-WincontainerRunnerContent -Mode $modeName -StateDirectory $resolvedState
    $powerShellCommand = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $taskArguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $runnerPath + '"'
    $taskXml = New-WincontainerTaskXml -Description $description -Account $Account -Command $powerShellCommand -Arguments $taskArguments -WorkingDirectory $resolvedInstall

    return [pscustomobject]@{
        dryRun = $false
        mode = $modeName
        taskName = $resolvedTaskName
        account = $Account
        sourceExecutable = $resolvedSource
        installDirectory = $resolvedInstall
        installedExecutable = $installedExecutable
        stateDirectory = $resolvedState
        runnerPath = $runnerPath
        runnerContent = $runnerContent
        taskCommand = $powerShellCommand
        taskArguments = $taskArguments
        taskXml = $taskXml
        startAfterInstall = (-not $NoStart)
        requiresElevation = $false
    }
}

function Install-WincontainerMode {
    param(
        [Parameter(Mandatory = $true)][ValidateSet('agent', 'gateway')][string]$Mode,
        [Parameter(Mandatory = $true)][string]$ScriptDirectory,
        [string]$SourcePath,
        [string]$InstallDirectory,
        [string]$StateDirectory,
        [string]$TaskName,
        [switch]$NoStart,
        [switch]$DryRun,
        [switch]$SuppressFirewallNotice
    )

    $account = Get-WincontainerInteractiveAccount
    $plan = New-WincontainerModePlan -Mode $Mode -Account $account -ScriptDirectory $ScriptDirectory -SourcePath $SourcePath -InstallDirectory $InstallDirectory -StateDirectory $StateDirectory -TaskName $TaskName -NoStart ([bool]$NoStart)

    if ($DryRun) {
        $plan.dryRun = $true
        $plan | ConvertTo-Json -Depth 6
        return
    }

    if (-not (Test-Path -LiteralPath $plan.sourceExecutable -PathType Leaf)) {
        throw "Source executable not found: $($plan.sourceExecutable). Run scripts\publish-release.ps1 first or pass -SourcePath."
    }

    try {
        $existingTask = Get-ScheduledTask -TaskName $plan.taskName -ErrorAction SilentlyContinue
    }
    catch {
        $existingTask = $null
    }
    if ($null -ne $existingTask -and $existingTask.State -eq 'Running') {
        Stop-ScheduledTask -TaskName $plan.taskName -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 500
    }

    try {
        $installedProcesses = @(Get-CimInstance Win32_Process -Filter "Name = 'wincontainer-console-host.exe'" -ErrorAction SilentlyContinue | Where-Object {
            $_.ExecutablePath -and ([System.IO.Path]::GetFullPath([string]$_.ExecutablePath) -ieq $plan.installedExecutable)
        })
        foreach ($installedProcess in $installedProcesses) {
            Stop-Process -Id $installedProcess.ProcessId -Force -ErrorAction SilentlyContinue
        }
    }
    catch {
        Write-Warning "Could not inspect running installed processes: $($_.Exception.Message)"
    }

    New-Item -ItemType Directory -Force -Path $plan.installDirectory | Out-Null
    if (-not ($plan.sourceExecutable -ieq $plan.installedExecutable)) {
        $copied = $false
        for ($attempt = 0; $attempt -lt 20 -and -not $copied; $attempt++) {
            try {
                Copy-Item -LiteralPath $plan.sourceExecutable -Destination $plan.installedExecutable -Force -ErrorAction Stop
                $copied = $true
            }
            catch {
                if ($attempt -eq 19) {
                    throw
                }
                Start-Sleep -Milliseconds 250
            }
        }
    }

    $utf8WithBom = New-Object System.Text.UTF8Encoding($true)
    [System.IO.File]::WriteAllText($plan.runnerPath, $plan.runnerContent, $utf8WithBom)

    Register-ScheduledTask -Xml $plan.taskXml -TaskName $plan.taskName -Force | Out-Null
    if ($plan.mode -eq 'agent') {
        New-Item -ItemType Directory -Force -Path $plan.stateDirectory | Out-Null
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText((Join-Path $plan.stateDirectory 'agent-task-name'), $plan.taskName, $utf8NoBom)
    }
    if (-not $NoStart) {
        Start-ScheduledTask -TaskName $plan.taskName
    }

    Write-Host "Installed Wincontainer $($plan.mode) for $($plan.account)."
    Write-Host "  Executable: $($plan.installedExecutable)"
    Write-Host "  State directory: $($plan.stateDirectory)"
    Write-Host "  Sign-in task: $($plan.taskName) (per-user, no elevation required)"
    if ($plan.mode -eq 'agent' -and -not $SuppressFirewallNotice) {
        Write-Host '  Firewall: no rule was changed. Run scripts\install-firewall.ps1 separately if LAN pairing is needed.'
    }
    else {
        Write-Host '  Listener: Console Gateway remains loopback-only by default.'
    }
}
