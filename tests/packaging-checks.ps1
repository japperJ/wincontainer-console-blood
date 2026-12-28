[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$script:Failures = New-Object 'System.Collections.Generic.List[string]'
$script:Passes = 0

function Assert-Check {
    param(
        [bool]$Condition,
        [string]$Message
    )

    if ($Condition) {
        $script:Passes++
        Write-Host "PASS: $Message"
    }
    else {
        $script:Failures.Add($Message)
        Write-Host "FAIL: $Message"
    }
}

function ConvertTo-QuotedArgument {
    param([string]$Value)

    $escaped = $Value -replace '(\\+)$', '$1$1'
    $escaped = $escaped.Replace('"', '\"')
    return '"' + $escaped + '"'
}

function Invoke-ExternalProcess {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string[]]$Arguments = @(),
        [string]$WorkingDirectory = $repoRoot,
        [switch]$Utf8Output
    )

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $psi.WorkingDirectory = $WorkingDirectory
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    if ($Utf8Output) {
        $psi.StandardOutputEncoding = New-Object System.Text.UTF8Encoding($false)
        $psi.StandardErrorEncoding = New-Object System.Text.UTF8Encoding($false)
    }
    $psi.Arguments = (@($Arguments | ForEach-Object { ConvertTo-QuotedArgument $_ }) -join ' ')

    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $psi
    [void]$process.Start()
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $process.WaitForExit()
    return [pscustomobject]@{
        ExitCode = $process.ExitCode
        StdOut = $stdoutTask.GetAwaiter().GetResult()
        StdErr = $stderrTask.GetAwaiter().GetResult()
    }
}

function Invoke-PowerShellScript {
    param(
        [Parameter(Mandatory = $true)][string]$ScriptPath,
        [string[]]$Arguments = @()
    )

    $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $allArguments = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $ScriptPath) + $Arguments
    return Invoke-ExternalProcess -FilePath $windowsPowerShell -Arguments $allArguments -Utf8Output
}

function ConvertFrom-JsonOutput {
    param(
        [Parameter(Mandatory = $true)][string]$Text,
        [string]$Context = 'JSON output'
    )

    try {
        return ($Text.Trim() | ConvertFrom-Json)
    }
    catch {
        throw "Failed to parse $Context`: $($_.Exception.Message)"
    }
}

function Test-PathEqual {
    param(
        [string]$Actual,
        [string]$Expected
    )

    if ([string]::IsNullOrWhiteSpace($Actual)) {
        return $false
    }
    try {
        return ([System.IO.Path]::GetFullPath($Actual) -ieq [System.IO.Path]::GetFullPath($Expected))
    }
    catch {
        return $false
    }
}

function Get-XmlNodeText {
    param(
        [xml]$Document,
        [string]$XPath
    )

    $node = $Document.SelectSingleNode($XPath)
    if ($null -eq $node) {
        return $null
    }
    return $node.InnerText
}

function Get-FreeTcpPort {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    try {
        return ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
    }
    finally {
        $listener.Stop()
    }
}

$tempRoot = Join-Path $repoRoot '.test-tmp'
$checkTemp = Join-Path $tempRoot ('packaging-checks-' + [Guid]::NewGuid().ToString('N'))

try {
    New-Item -ItemType Directory -Force -Path $checkTemp | Out-Null

    Write-Host '== Packaging checks =='
    $csprojPath = Join-Path $repoRoot 'src\WincontainerConsole.App\WincontainerConsole.App.csproj'
    $csproj = [xml](Get-Content -Raw -LiteralPath $csprojPath)
    $winX64Group = $csproj.Project.PropertyGroup | Where-Object { $_.Condition -eq "'`$(RuntimeIdentifier)' == 'win-x64'" }
    Assert-Check ($null -ne $winX64Group) 'csproj contains a win-x64 RuntimeIdentifier property group'
    if ($null -ne $winX64Group) {
        Assert-Check ($winX64Group.SelfContained -eq 'true') 'csproj win-x64 group sets SelfContained=true'
        Assert-Check ($winX64Group.PublishSingleFile -eq 'true') 'csproj win-x64 group sets PublishSingleFile=true'
        Assert-Check ($winX64Group.IncludeNativeLibrariesForSelfExtract -eq 'true') 'csproj win-x64 group sets IncludeNativeLibrariesForSelfExtract=true'
    }

    $publishScript = Join-Path $repoRoot 'scripts\publish-release.ps1'
    Assert-Check (Test-Path -LiteralPath $publishScript -PathType Leaf) 'scripts/publish-release.ps1 exists'
    if (Test-Path -LiteralPath $publishScript -PathType Leaf) {
        $publishDir = Join-Path $checkTemp 'publish\win-x64'
        $publish = Invoke-PowerShellScript -ScriptPath $publishScript -Arguments @('-OutputDirectory', $publishDir)
        Assert-Check ($publish.ExitCode -eq 0) "publish-release.ps1 exits 0 (exit $($publish.ExitCode); stderr: $($publish.StdErr.Trim()))"

        if ($publish.ExitCode -eq 0) {
            $publishedFiles = @(Get-ChildItem -LiteralPath $publishDir -File -Recurse)
            Assert-Check ($publishedFiles.Count -eq 1) "publish output contains exactly one file (found $($publishedFiles.Count))"
            $publishedExe = Join-Path $publishDir 'wincontainer-console-host.exe'
            Assert-Check (Test-Path -LiteralPath $publishedExe -PathType Leaf) 'publish output contains wincontainer-console-host.exe'
            Assert-Check (@($publishedFiles | Where-Object { $_.Extension -in @('.dll', '.pdb', '.json', '.xml') }).Count -eq 0) 'publish output has no loose assemblies, symbols, or config files'

            if (Test-Path -LiteralPath $publishedExe -PathType Leaf) {
                $agentState = Join-Path $checkTemp 'published-agent-state'
                $agentStatus = Invoke-ExternalProcess -FilePath $publishedExe -Arguments @('agent', 'status', '--state-dir', $agentState) -WorkingDirectory $checkTemp
                Assert-Check ($agentStatus.ExitCode -eq 0) "published executable runs agent status (exit $($agentStatus.ExitCode); stderr: $($agentStatus.StdErr.Trim()))"
                if ($agentStatus.ExitCode -eq 0) {
                    $agentJson = ConvertFrom-JsonOutput -Text $agentStatus.StdOut -Context 'published agent status output'
                    Assert-Check ($agentJson.paired -eq $false) 'published agent status reports paired=false for fresh state'
                    Assert-Check ([string]$agentJson.protocolVersion -eq '1') 'published agent status reports protocolVersion=1'
                    Assert-Check ([string]$agentJson.fingerprint -match '^[0-9A-F]{4}( [0-9A-F]{4}){7}$') 'published agent status reports a grouped SPKI fingerprint'
                }

                $gatewayPort = Get-FreeTcpPort
                $gatewayState = Join-Path $checkTemp 'published-gateway-state'
                $gatewayPsi = New-Object System.Diagnostics.ProcessStartInfo
                $gatewayPsi.FileName = $publishedExe
                $gatewayPsi.WorkingDirectory = $checkTemp
                $gatewayPsi.UseShellExecute = $false
                $gatewayPsi.CreateNoWindow = $true
                $gatewayPsi.RedirectStandardOutput = $true
                $gatewayPsi.RedirectStandardError = $true
                $gatewayPsi.Arguments = (@('gateway', '--state-dir', $gatewayState, '--port', [string]$gatewayPort, '--bind', '127.0.0.1') | ForEach-Object { ConvertTo-QuotedArgument $_ }) -join ' '
                $gatewayProcess = New-Object System.Diagnostics.Process
                $gatewayProcess.StartInfo = $gatewayPsi
                $gatewayStarted = $false
                $gatewayReady = $false
                try {
                    [void]$gatewayProcess.Start()
                    $gatewayStarted = $true
                    $gatewayOutTask = $gatewayProcess.StandardOutput.ReadToEndAsync()
                    $gatewayErrTask = $gatewayProcess.StandardError.ReadToEndAsync()
                    $deadline = [DateTime]::UtcNow.AddSeconds(20)
                    while ([DateTime]::UtcNow -lt $deadline -and -not $gatewayProcess.HasExited) {
                        try {
                            $response = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:{0}/api/devices" -f $gatewayPort) -TimeoutSec 2
                            if ($response.StatusCode -eq 200) {
                                $devicesJson = ConvertFrom-JsonOutput -Text $response.Content -Context 'published gateway /api/devices output'
                                if ([string]$devicesJson.activeDeviceId -eq 'local' -and @($devicesJson.devices | Where-Object { $_.id -eq 'local' }).Count -eq 1) {
                                    $gatewayReady = $true
                                }
                                break
                            }
                        }
                        catch {
                            Start-Sleep -Milliseconds 250
                        }
                    }
                    Assert-Check $gatewayReady 'published executable runs Gateway mode and serves the Local Device registry'
                }
                finally {
                    if ($gatewayStarted -and -not $gatewayProcess.HasExited) {
                        try { $gatewayProcess.Kill() } catch {}
                        try { [void]$gatewayProcess.WaitForExit(5000) } catch {}
                    }
                    if ($gatewayStarted) {
                        $gatewayProcess.Dispose()
                    }
                }
            }
        }
    }

    Write-Host '== Install script checks =='
    $currentAccount = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $localAppData = [Environment]::GetFolderPath('LocalApplicationData')
    $modeChecks = @(
        @{
            Mode = 'agent'
            Script = 'install-agent.ps1'
            TaskName = 'Wincontainer Companion Agent'
            InstallLeaf = 'CompanionAgent'
            StateLeaf = 'CompanionAgent'
            RunnerName = 'run-companion-agent.ps1'
        },
        @{
            Mode = 'gateway'
            Script = 'install-gateway.ps1'
            TaskName = 'Wincontainer Console Gateway'
            InstallLeaf = 'ConsoleGateway'
            StateLeaf = 'ConsoleGateway'
            RunnerName = 'run-console-gateway.ps1'
        }
    )

    $elevationPattern = '(?i)-Verb\s+RunAs|RunAsAdministrator'
    $firewallMutationPattern = '(?i)New-NetFirewallRule|Remove-NetFirewallRule|Set-NetFirewallRule|netsh(\.exe)?\s+advfirewall'
    foreach ($scriptName in @('install-agent.ps1', 'install-gateway.ps1', 'install-common.ps1')) {
        $scriptFile = Join-Path $repoRoot (Join-Path 'scripts' $scriptName)
        if (Test-Path -LiteralPath $scriptFile -PathType Leaf) {
            $scriptText = Get-Content -Raw -LiteralPath $scriptFile
            Assert-Check (-not ($scriptText -match $elevationPattern)) "$scriptName does not request elevation"
            Assert-Check (-not ($scriptText -match $firewallMutationPattern)) "$scriptName does not modify firewall rules"
        }
    }

    foreach ($entry in $modeChecks) {
        Write-Host ("-- {$($entry.Mode)} installer --")
        $installerPath = Join-Path $repoRoot (Join-Path 'scripts' $entry.Script)
        Assert-Check (Test-Path -LiteralPath $installerPath -PathType Leaf) "scripts/$($entry.Script) exists"
        if (-not (Test-Path -LiteralPath $installerPath -PathType Leaf)) {
            continue
        }

        $expectedSource = Join-Path $repoRoot 'publish\win-x64\wincontainer-console-host.exe'
        $expectedInstallDir = Join-Path $localAppData (Join-Path 'Programs\Wincontainer' $entry.InstallLeaf)
        $expectedInstalledExe = Join-Path $expectedInstallDir 'wincontainer-console-host.exe'
        $expectedStateDir = Join-Path $localAppData (Join-Path 'Wincontainer' $entry.StateLeaf)
        $expectedRunnerPath = Join-Path $expectedInstallDir $entry.RunnerName
        $expectedPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

        $defaultDryRun = Invoke-PowerShellScript -ScriptPath $installerPath -Arguments @('-DryRun')
        Assert-Check ($defaultDryRun.ExitCode -eq 0) "$($entry.Script) -DryRun exits 0 (exit $($defaultDryRun.ExitCode); stderr: $($defaultDryRun.StdErr.Trim()))"

        $defaultPlan = $null
        if ($defaultDryRun.ExitCode -eq 0) {
            try {
                $defaultPlan = ConvertFrom-JsonOutput -Text $defaultDryRun.StdOut -Context "$($entry.Script) dry-run output"
            }
            catch {
                Assert-Check $false $_.Exception.Message
            }
        }

        if ($null -ne $defaultPlan) {
            Assert-Check ($defaultPlan.dryRun -eq $true) "$($entry.Mode) dry-run reports dryRun=true"
            Assert-Check ([string]$defaultPlan.mode -eq $entry.Mode) "$($entry.Mode) dry-run reports mode=$($entry.Mode)"
            Assert-Check ([string]$defaultPlan.taskName -eq $entry.TaskName) "$($entry.Mode) dry-run uses scheduled task name '$($entry.TaskName)'"
            Assert-Check ([string]$defaultPlan.account -ieq $currentAccount) "$($entry.Mode) dry-run task account is the current interactive user"
            Assert-Check (-not ([string]$defaultPlan.account -match '(?i)(^|\\)(SYSTEM|LocalSystem)$|S-1-5-18')) "$($entry.Mode) dry-run task account is not LocalSystem"
            Assert-Check ($defaultPlan.requiresElevation -eq $false) "$($entry.Mode) dry-run requires no elevation"
            Assert-Check ($defaultPlan.startAfterInstall -eq $true) "$($entry.Mode) dry-run starts the task after installation by default"
            Assert-Check (Test-PathEqual ([string]$defaultPlan.sourceExecutable) $expectedSource) "$($entry.Mode) dry-run resolves source executable to publish/win-x64/wincontainer-console-host.exe"
            Assert-Check (Test-PathEqual ([string]$defaultPlan.installDirectory) $expectedInstallDir) "$($entry.Mode) dry-run uses per-user install directory under LocalAppData"
            Assert-Check (Test-PathEqual ([string]$defaultPlan.installedExecutable) $expectedInstalledExe) "$($entry.Mode) dry-run installs wincontainer-console-host.exe"
            Assert-Check (Test-PathEqual ([string]$defaultPlan.stateDirectory) $expectedStateDir) "$($entry.Mode) dry-run uses per-user state directory under LocalAppData"
            Assert-Check (Test-PathEqual ([string]$defaultPlan.runnerPath) $expectedRunnerPath) "$($entry.Mode) dry-run creates $($entry.RunnerName) in the install directory"

            $runnerContent = [string]$defaultPlan.runnerContent
            $expectedRunnerPattern = "(?m)^\`$arguments = @\('" + [regex]::Escape($entry.Mode) + "', 'run', '--state-dir', "
            Assert-Check ($runnerContent -match $expectedRunnerPattern) "$($entry.Mode) runner invokes '$($entry.Mode) run --state-dir'"
            Assert-Check ($runnerContent.Contains($expectedStateDir)) "$($entry.Mode) runner passes the per-user state directory"
            Assert-Check ($runnerContent -match 'Join-Path \$PSScriptRoot ''wincontainer-console-host\.exe''') "$($entry.Mode) runner resolves the installed executable next to itself"
            Assert-Check ($runnerContent -match '& \$exe @arguments' -and $runnerContent -match 'exit \$LASTEXITCODE') "$($entry.Mode) runner forwards the process exit code"

            $taskXmlParseOk = $true
            $taskXml = $null
            try {
                $taskXml = [xml][string]$defaultPlan.taskXml
            }
            catch {
                $taskXmlParseOk = $false
                Assert-Check $false "$($entry.Mode) dry-run taskXml is well-formed XML"
            }
            if ($taskXmlParseOk) {
                $principalUserId = Get-XmlNodeText $taskXml "//*[local-name()='Principals']/*[local-name()='Principal']/*[local-name()='UserId']"
                $logonType = Get-XmlNodeText $taskXml "//*[local-name()='Principals']/*[local-name()='Principal']/*[local-name()='LogonType']"
                $runLevel = Get-XmlNodeText $taskXml "//*[local-name()='Principals']/*[local-name()='Principal']/*[local-name()='RunLevel']"
                Assert-Check ([string]$principalUserId -ieq $currentAccount) "$($entry.Mode) task XML principal UserId is the current user"
                Assert-Check (-not ([string]$principalUserId -match '(?i)(^|\\)(SYSTEM|LocalSystem)$|S-1-5-18')) "$($entry.Mode) task XML principal is not LocalSystem"
                Assert-Check ([string]$logonType -eq 'InteractiveToken') "$($entry.Mode) task XML principal LogonType is InteractiveToken"
                Assert-Check ([string]$runLevel -eq 'LeastPrivilege') "$($entry.Mode) task XML principal RunLevel is LeastPrivilege"

                $logonTriggers = $taskXml.SelectNodes("//*[local-name()='Triggers']/*[local-name()='LogonTrigger']")
                Assert-Check ($logonTriggers.Count -eq 1) "$($entry.Mode) task XML has exactly one logon trigger"
                $triggerNode = $logonTriggers.Item(0)
                $triggerEnabled = $null
                $triggerUserId = $null
                if ($null -ne $triggerNode) {
                    $enabledNode = $triggerNode.SelectSingleNode("./*[local-name()='Enabled']")
                    $userIdNode = $triggerNode.SelectSingleNode("./*[local-name()='UserId']")
                    if ($null -ne $enabledNode) { $triggerEnabled = $enabledNode.InnerText }
                    if ($null -ne $userIdNode) { $triggerUserId = $userIdNode.InnerText }
                }
                Assert-Check ([string]$triggerEnabled -eq 'true') "$($entry.Mode) task XML logon trigger is enabled"
                Assert-Check ([string]$triggerUserId -ieq $currentAccount) "$($entry.Mode) task XML logon trigger UserId is the current user"

                $settingsEnabled = Get-XmlNodeText $taskXml "//*[local-name()='Settings']/*[local-name()='Enabled']"
                $executionTimeLimit = Get-XmlNodeText $taskXml "//*[local-name()='Settings']/*[local-name()='ExecutionTimeLimit']"
                $disallowBatteries = Get-XmlNodeText $taskXml "//*[local-name()='Settings']/*[local-name()='DisallowStartIfOnBatteries']"
                $stopBatteries = Get-XmlNodeText $taskXml "//*[local-name()='Settings']/*[local-name()='StopIfGoingOnBatteries']"
                $multiInstance = Get-XmlNodeText $taskXml "//*[local-name()='Settings']/*[local-name()='MultipleInstancesPolicy']"
                $startWhenAvailable = Get-XmlNodeText $taskXml "//*[local-name()='Settings']/*[local-name()='StartWhenAvailable']"
                Assert-Check ([string]$settingsEnabled -eq 'true') "$($entry.Mode) task XML is enabled"
                Assert-Check ([string]$executionTimeLimit -eq 'PT0S') "$($entry.Mode) task XML has no execution time limit"
                Assert-Check ([string]$disallowBatteries -eq 'false') "$($entry.Mode) task XML is allowed to start on battery"
                Assert-Check ([string]$stopBatteries -eq 'false') "$($entry.Mode) task XML keeps running on battery"
                Assert-Check ([string]$multiInstance -eq 'IgnoreNew') "$($entry.Mode) task XML prevents duplicate instances"
                Assert-Check ([string]$startWhenAvailable -eq 'true') "$($entry.Mode) task XML starts when a missed logon trigger becomes available"

                $actionCommand = Get-XmlNodeText $taskXml "//*[local-name()='Actions']/*[local-name()='Exec']/*[local-name()='Command']"
                $actionArguments = Get-XmlNodeText $taskXml "//*[local-name()='Actions']/*[local-name()='Exec']/*[local-name()='Arguments']"
                $actionWorkingDirectory = Get-XmlNodeText $taskXml "//*[local-name()='Actions']/*[local-name()='Exec']/*[local-name()='WorkingDirectory']"
                Assert-Check (Test-PathEqual ([string]$actionCommand) $expectedPowerShell) "$($entry.Mode) task XML action runs Windows PowerShell"
                Assert-Check ([string]$actionArguments -match '(?i)(^|\s)-WindowStyle\s+Hidden(\s|$)') "$($entry.Mode) task XML action launches hidden"
                Assert-Check ([string]$actionArguments -match '(?i)(^|\s)-NonInteractive(\s|$)') "$($entry.Mode) task XML action is non-interactive"
                Assert-Check ([string]$actionArguments -match '(?i)(^|\s)-NoProfile(\s|$)') "$($entry.Mode) task XML action skips profile loading"
                Assert-Check ([string]$actionArguments -match '(?i)(^|\s)-File\s+"?.*run-(companion-agent|console-gateway)\.ps1"?') "$($entry.Mode) task XML action runs the generated runner script"
                Assert-Check (([string]$actionArguments).Contains($expectedRunnerPath)) "$($entry.Mode) task XML action references the installed runner path"
                Assert-Check (Test-PathEqual ([string]$actionWorkingDirectory) $expectedInstallDir) "$($entry.Mode) task XML action working directory is the install directory"
            }
        }

        $uniqueId = [Guid]::NewGuid().ToString('N').Substring(0, 8)
        $customTaskName = "Wincontainer Packaging Check $($entry.Mode) $uniqueId"
        $customInstallDir = Join-Path $checkTemp "custom install $($entry.Mode)"
        $customStateDir = Join-Path $checkTemp "custom state $($entry.Mode)"
        $customSourcePath = Join-Path $checkTemp "custom source $($entry.Mode)\wincontainer-console-host.exe"
        $customRunnerPath = Join-Path $customInstallDir $entry.RunnerName
        $customDryRun = Invoke-PowerShellScript -ScriptPath $installerPath -Arguments @('-DryRun', '-SourcePath', $customSourcePath, '-InstallDirectory', $customInstallDir, '-StateDirectory', $customStateDir, '-TaskName', $customTaskName, '-NoStart')
        Assert-Check ($customDryRun.ExitCode -eq 0) "$($entry.Script) custom -DryRun exits 0 (exit $($customDryRun.ExitCode); stderr: $($customDryRun.StdErr.Trim()))"
        $customPlan = $null
        if ($customDryRun.ExitCode -eq 0) {
            try {
                $customPlan = ConvertFrom-JsonOutput -Text $customDryRun.StdOut -Context "$($entry.Script) custom dry-run output"
            }
            catch {
                Assert-Check $false $_.Exception.Message
            }
        }
        if ($null -ne $customPlan) {
            Assert-Check ([string]$customPlan.taskName -eq $customTaskName) "$($entry.Mode) custom dry-run honors -TaskName"
            Assert-Check (Test-PathEqual ([string]$customPlan.sourceExecutable) $customSourcePath) "$($entry.Mode) custom dry-run honors -SourcePath"
            Assert-Check (Test-PathEqual ([string]$customPlan.installDirectory) $customInstallDir) "$($entry.Mode) custom dry-run honors -InstallDirectory"
            Assert-Check (Test-PathEqual ([string]$customPlan.stateDirectory) $customStateDir) "$($entry.Mode) custom dry-run honors -StateDirectory"
            Assert-Check (Test-PathEqual ([string]$customPlan.runnerPath) $customRunnerPath) "$($entry.Mode) custom dry-run places the runner in the custom install directory"
            Assert-Check ($customPlan.startAfterInstall -eq $false) "$($entry.Mode) custom dry-run honors -NoStart"
            Assert-Check (([string]$customPlan.runnerContent).Contains($customStateDir)) "$($entry.Mode) custom dry-run passes the custom state directory to the runner"

            $customXml = $null
            try {
                $customXml = [xml][string]$customPlan.taskXml
            }
            catch {
                Assert-Check $false "$($entry.Mode) custom taskXml is well-formed XML"
            }
            if ($null -ne $customXml) {
                $customActionArguments = Get-XmlNodeText $customXml "//*[local-name()='Actions']/*[local-name()='Exec']/*[local-name()='Arguments']"
                $customWorkingDirectory = Get-XmlNodeText $customXml "//*[local-name()='Actions']/*[local-name()='Exec']/*[local-name()='WorkingDirectory']"
                Assert-Check (([string]$customActionArguments).Contains($customRunnerPath)) "$($entry.Mode) custom task XML action references the quoted custom runner path"
                Assert-Check (Test-PathEqual ([string]$customWorkingDirectory) $customInstallDir) "$($entry.Mode) custom task XML working directory uses the custom install directory"
            }
        }
        Assert-Check (-not (Test-Path -LiteralPath $customInstallDir)) "$($entry.Mode) dry-run does not create the install directory"
        Assert-Check (-not (Test-Path -LiteralPath $customStateDir)) "$($entry.Mode) dry-run does not create the state directory"
        try {
            $dryRunTask = Get-ScheduledTask -TaskName $customTaskName -ErrorAction SilentlyContinue
        }
        catch {
            $dryRunTask = $null
        }
        Assert-Check ($null -eq $dryRunTask) "$($entry.Mode) dry-run does not register a scheduled task"

        $missingSource = Join-Path $checkTemp "missing $($entry.Mode)\wincontainer-console-host.exe"
        $missingInstallDir = Join-Path $checkTemp "missing install $($entry.Mode)"
        $missingResult = Invoke-PowerShellScript -ScriptPath $installerPath -Arguments @('-SourcePath', $missingSource, '-InstallDirectory', $missingInstallDir, '-StateDirectory', $customStateDir, '-TaskName', $customTaskName, '-NoStart')
        Assert-Check ($missingResult.ExitCode -ne 0) "$($entry.Script) fails when the source executable is missing"
        Assert-Check (-not (Test-Path -LiteralPath $missingInstallDir)) "$($entry.Script) does not create the install directory when the source executable is missing"
        try {
            $missingTask = Get-ScheduledTask -TaskName $customTaskName -ErrorAction SilentlyContinue
        }
        catch {
            $missingTask = $null
        }
        Assert-Check ($null -eq $missingTask) "$($entry.Script) does not register a task when the source executable is missing"
    }

    Write-Host '== Firewall install script checks =='
    $firewallScript = Join-Path $repoRoot 'scripts\install-firewall.ps1'
    Assert-Check (Test-Path -LiteralPath $firewallScript -PathType Leaf) 'scripts/install-firewall.ps1 exists'
    if (Test-Path -LiteralPath $firewallScript -PathType Leaf) {
        $firewallText = Get-Content -Raw -LiteralPath $firewallScript
        Assert-Check ($firewallText -match '(?i)Start-Process') 'firewall script launches an elevated helper process'
        Assert-Check ($firewallText -match '(?i)-Verb\s+RunAs') 'firewall script requests UAC elevation with -Verb RunAs'
        Assert-Check ($firewallText -match '(?i)-Wait') 'firewall script waits for the elevated helper to finish'
        Assert-Check ($firewallText -match '(?i)New-NetFirewallRule') 'firewall script creates the rule with New-NetFirewallRule'
        Assert-Check ($firewallText -match '(?i)Remove-NetFirewallRule') 'firewall script removes stale rules before recreating them'
        Assert-Check ($firewallText -match '(?i)-Direction\s+Inbound') 'firewall script configures an inbound rule'
        Assert-Check ($firewallText -match '(?i)-Action\s+Allow') 'firewall script configures an allow rule'
        Assert-Check ($firewallText -match '(?i)-Protocol\s+TCP') 'firewall script configures TCP'
        Assert-Check ($firewallText -match '(?i)-Profile\s+Private') 'firewall script scopes the rule to the Private profile'
        Assert-Check ($firewallText -match '(?i)-RemoteAddress') 'firewall script scopes the remote address'
        Assert-Check ($firewallText -match '(?i)-Enabled\s+(True|\$true)') 'firewall script enables the rule'
        Assert-Check ($firewallText -match '5443') 'firewall script uses TCP port 5443'
        Assert-Check (-not ($firewallText -match '(?i)-Profile\s+(Domain|Public|Any)')) 'firewall script does not add Domain, Public, or Any profiles'
        Assert-Check (-not ($firewallText -match '(?i)Set-NetFirewallProfile|netsh(\.exe)?\s+advfirewall')) 'firewall script does not disable or modify firewall profiles'

        $defaultRuleName = 'Wincontainer Companion Agent (TCP 5443)'
        $defaultFirewall = Invoke-PowerShellScript -ScriptPath $firewallScript -Arguments @('-DryRun')
        Assert-Check ($defaultFirewall.ExitCode -eq 0) "install-firewall.ps1 -DryRun exits 0 (exit $($defaultFirewall.ExitCode); stderr: $($defaultFirewall.StdErr.Trim()))"
        if ($defaultFirewall.ExitCode -eq 0) {
            $defaultFirewallPlan = $null
            try {
                $defaultFirewallPlan = ConvertFrom-JsonOutput -Text $defaultFirewall.StdOut -Context 'default firewall dry-run output'
            }
            catch {
                Assert-Check $false $_.Exception.Message
            }
            if ($null -ne $defaultFirewallPlan) {
                Assert-Check ($defaultFirewallPlan.dryRun -eq $true) 'firewall dry-run reports dryRun=true'
                Assert-Check ([string]$defaultFirewallPlan.ruleName -eq $defaultRuleName) "firewall dry-run uses default rule name '$defaultRuleName'"
                Assert-Check ([string]$defaultFirewallPlan.direction -eq 'Inbound') 'firewall dry-run configures Inbound direction'
                Assert-Check ([string]$defaultFirewallPlan.action -eq 'Allow') 'firewall dry-run configures Allow action'
                Assert-Check ([string]$defaultFirewallPlan.protocol -eq 'TCP') 'firewall dry-run configures TCP protocol'
                Assert-Check ([int]$defaultFirewallPlan.localPort -eq 5443) 'firewall dry-run configures local port 5443'
                Assert-Check ([string]$defaultFirewallPlan.profile -eq 'Private') 'firewall dry-run configures Private profile'
                Assert-Check ([string]$defaultFirewallPlan.remoteAddress -eq 'LocalSubnet') 'firewall dry-run scopes to LocalSubnet by default'
                Assert-Check ($defaultFirewallPlan.enabled -eq $true) 'firewall dry-run enables the rule'
                Assert-Check ($defaultFirewallPlan.requiresElevation -eq $true) 'firewall dry-run reports that applying requires elevation'
            }
        }

        $customFirewallRule = 'Wincontainer Firewall Check ' + [Guid]::NewGuid().ToString('N')
        $narrowFirewall = Invoke-PowerShellScript -ScriptPath $firewallScript -Arguments @('-DryRun', '-RuleName', $customFirewallRule, '-ConsoleIp', '192.168.50.25')
        Assert-Check ($narrowFirewall.ExitCode -eq 0) "install-firewall.ps1 -DryRun -ConsoleIp exits 0 (exit $($narrowFirewall.ExitCode); stderr: $($narrowFirewall.StdErr.Trim()))"
        if ($narrowFirewall.ExitCode -eq 0) {
            $narrowPlan = $null
            try {
                $narrowPlan = ConvertFrom-JsonOutput -Text $narrowFirewall.StdOut -Context 'narrowed firewall dry-run output'
            }
            catch {
                Assert-Check $false $_.Exception.Message
            }
            if ($null -ne $narrowPlan) {
                Assert-Check ($narrowPlan.dryRun -eq $true) 'narrowed firewall dry-run reports dryRun=true'
                Assert-Check ([string]$narrowPlan.ruleName -eq $customFirewallRule) 'narrowed firewall dry-run honors -RuleName'
                Assert-Check ([string]$narrowPlan.direction -eq 'Inbound') 'narrowed firewall dry-run configures Inbound direction'
                Assert-Check ([string]$narrowPlan.action -eq 'Allow') 'narrowed firewall dry-run configures Allow action'
                Assert-Check ([string]$narrowPlan.protocol -eq 'TCP') 'narrowed firewall dry-run configures TCP protocol'
                Assert-Check ([int]$narrowPlan.localPort -eq 5443) 'narrowed firewall dry-run configures local port 5443'
                Assert-Check ([string]$narrowPlan.profile -eq 'Private') 'narrowed firewall dry-run configures Private profile'
                Assert-Check ([string]$narrowPlan.remoteAddress -eq '192.168.50.25') 'narrowed firewall dry-run -ConsoleIp narrows remote address to the Console IP'
                Assert-Check ($narrowPlan.enabled -eq $true) 'narrowed firewall dry-run enables the rule'
                Assert-Check ($narrowPlan.requiresElevation -eq $true) 'narrowed firewall dry-run reports that applying requires elevation'
            }
        }
        $firewallRuleExists = $false
        try {
            $existingFirewallRule = Get-NetFirewallRule -DisplayName $customFirewallRule -ErrorAction Stop
            $firewallRuleExists = ($null -ne $existingFirewallRule)
        }
        catch {
            $firewallRuleExists = $false
        }
        Assert-Check (-not $firewallRuleExists) 'firewall dry-run does not create a firewall rule'

        $invalidFirewall = Invoke-PowerShellScript -ScriptPath $firewallScript -Arguments @('-DryRun', '-RuleName', $customFirewallRule, '-ConsoleIp', 'not-an-ip')
        Assert-Check ($invalidFirewall.ExitCode -ne 0) 'firewall script rejects an invalid -ConsoleIp value'
        $invalidSubnetFirewall = Invoke-PowerShellScript -ScriptPath $firewallScript -Arguments @('-DryRun', '-RuleName', $customFirewallRule, '-ConsoleIp', 'LocalSubnet')
        Assert-Check ($invalidSubnetFirewall.ExitCode -ne 0) 'firewall script rejects LocalSubnet as -ConsoleIp instead of a specific IP'
        $firewallRuleExists = $false
        try {
            $existingFirewallRule = Get-NetFirewallRule -DisplayName $customFirewallRule -ErrorAction Stop
            $firewallRuleExists = ($null -ne $existingFirewallRule)
        }
        catch {
            $firewallRuleExists = $false
        }
        Assert-Check (-not $firewallRuleExists) 'invalid firewall invocations do not create a firewall rule'
    }
}
finally {
    if (Test-Path -LiteralPath $checkTemp) {
        Remove-Item -LiteralPath $checkTemp -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $tempRoot) {
        $remaining = @(Get-ChildItem -LiteralPath $tempRoot -Force)
        if ($remaining.Count -eq 0) {
            Remove-Item -LiteralPath $tempRoot -Force -ErrorAction SilentlyContinue
        }
    }
}

Write-Host ''
Write-Host ("Packaging checks: {0} passed, {1} failed" -f $script:Passes, $script:Failures.Count)
if ($script:Failures.Count -gt 0) {
    foreach ($failure in $script:Failures) {
        Write-Host ("  FAILED: {0}" -f $failure)
    }
    exit 1
}
exit 0
