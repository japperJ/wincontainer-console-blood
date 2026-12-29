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
        $publishDryDir = Join-Path $checkTemp 'publish-dry\win-x64'
        $publishDryRun = Invoke-PowerShellScript -ScriptPath $publishScript -Arguments @('-OutputDirectory', $publishDryDir, '-Version', 'v1.2.3-rc.1', '-DryRun')
        Assert-Check ($publishDryRun.ExitCode -eq 0) "publish-release.ps1 -Version -DryRun exits 0 (exit $($publishDryRun.ExitCode); stderr: $($publishDryRun.StdErr.Trim()))"
        if ($publishDryRun.ExitCode -eq 0) {
            $publishDryPlan = $null
            try { $publishDryPlan = ConvertFrom-JsonOutput -Text $publishDryRun.StdOut -Context 'publish-release dry-run output' } catch { Assert-Check $false $_.Exception.Message }
            if ($null -ne $publishDryPlan) {
                Assert-Check ($publishDryPlan.dryRun -eq $true) 'publish-release dry-run reports dryRun=true'
                Assert-Check ([string]$publishDryPlan.version -eq '1.2.3-rc.1') 'publish-release dry-run strips the leading v from -Version'
                Assert-Check (@($publishDryPlan.publishArguments) -contains '-p:ConsoleBuildVersion=1.2.3-rc.1') 'publish-release embeds ConsoleBuildVersion from -Version'
            }
        }

        $invalidVersion = Invoke-PowerShellScript -ScriptPath $publishScript -Arguments @('-OutputDirectory', $publishDryDir, '-Version', 'not-a-version', '-DryRun')
        Assert-Check ($invalidVersion.ExitCode -ne 0) 'publish-release rejects an invalid -Version value'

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
                    if ($gatewayReady) {
                        $gatewayVersionResponse = $null
                        try {
                            $gatewayVersionResponse = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:{0}/api/gateway/version" -f $gatewayPort) -TimeoutSec 2
                        }
                        catch {
                            $gatewayVersionResponse = $null
                        }
                        Assert-Check ($null -ne $gatewayVersionResponse -and $gatewayVersionResponse.StatusCode -eq 200) 'published Gateway serves GET /api/gateway/version'
                        if ($null -ne $gatewayVersionResponse -and $gatewayVersionResponse.StatusCode -eq 200) {
                            $gatewayVersionJson = $null
                            try { $gatewayVersionJson = ConvertFrom-JsonOutput -Text $gatewayVersionResponse.Content -Context 'published gateway /api/gateway/version output' } catch { Assert-Check $false $_.Exception.Message }
                            if ($null -ne $gatewayVersionJson) {
                                Assert-Check ([string]$gatewayVersionJson.product -eq 'Wincontainer Console') 'published Gateway version product is Wincontainer Console'
                                Assert-Check ([string]$gatewayVersionJson.protocolVersion -eq '1') 'published Gateway version protocolVersion is 1'
                                Assert-Check ([string]$gatewayVersionJson.version -eq '0.0.0-dev') 'published Gateway without -Version reports the development fallback version'
                                Assert-Check (@($gatewayVersionJson.PSObject.Properties).Count -eq 3) 'published Gateway version response contains only product, version, and protocolVersion'
                            }
                        }
                        $gatewayStartupTaskResponse = $null
                        try {
                            $gatewayStartupTaskResponse = Invoke-WebRequest -UseBasicParsing -Uri ("http://127.0.0.1:{0}/api/gateway/startup-task" -f $gatewayPort) -TimeoutSec 5
                        }
                        catch {
                            $gatewayStartupTaskResponse = $null
                        }
                        Assert-Check ($null -ne $gatewayStartupTaskResponse -and $gatewayStartupTaskResponse.StatusCode -eq 200) 'published Gateway serves read-only GET /api/gateway/startup-task'
                        if ($null -ne $gatewayStartupTaskResponse -and $gatewayStartupTaskResponse.StatusCode -eq 200) {
                            $gatewayStartupTaskJson = $null
                            try { $gatewayStartupTaskJson = ConvertFrom-JsonOutput -Text $gatewayStartupTaskResponse.Content -Context 'published gateway /api/gateway/startup-task output' } catch { Assert-Check $false $_.Exception.Message }
                            if ($null -ne $gatewayStartupTaskJson) {
                                $startupTaskProperties = @($gatewayStartupTaskJson.PSObject.Properties.Name)
                                $expectedStartupTaskProperties = @('installed', 'state', 'taskName', 'message', 'executablePath', 'executableExists', 'runnerPath', 'runnerExists')
                                Assert-Check (@($expectedStartupTaskProperties | Where-Object { $startupTaskProperties -notcontains $_ }).Count -eq 0) 'published Gateway startup task status includes the full documented field set'
                                Assert-Check ($startupTaskProperties.Count -eq $expectedStartupTaskProperties.Count) 'published Gateway startup task status contains only documented fields'
                                Assert-Check ([string]$gatewayStartupTaskJson.taskName -eq 'Wincontainer Console Gateway') 'published Gateway startup task status reports the fixed task name'
                                $startupTaskState = [string]$gatewayStartupTaskJson.state
                                Assert-Check (@('installed', 'not-installed', 'unknown') -contains $startupTaskState) 'published Gateway startup task status reports a documented state'
                                Assert-Check (-not [string]::IsNullOrWhiteSpace([string]$gatewayStartupTaskJson.message)) 'published Gateway startup task status includes a human-readable message'
                                if ($startupTaskState -eq 'installed') {
                                    Assert-Check ($gatewayStartupTaskJson.installed -eq $true) 'published Gateway startup task installed state reports installed=true'
                                }
                                elseif ($startupTaskState -eq 'not-installed') {
                                    Assert-Check ($gatewayStartupTaskJson.installed -eq $false) 'published Gateway startup task not-installed state reports installed=false'
                                }
                                elseif ($startupTaskState -eq 'unknown') {
                                    Assert-Check ($null -eq $gatewayStartupTaskJson.installed) 'published Gateway startup task unknown state reports installed=null'
                                }
                                Assert-Check ([System.IO.Path]::GetFileName([string]$gatewayStartupTaskJson.executablePath) -ieq 'wincontainer-console-host.exe') 'published Gateway startup task status resolves the running host executable path'
                                Assert-Check (Test-PathEqual ([string]$gatewayStartupTaskJson.runnerPath) (Join-Path $gatewayState 'run-console-gateway.ps1')) 'published Gateway startup task status reports the state-directory runner path'
                                Assert-Check ($gatewayStartupTaskJson.runnerExists -eq $false) 'published Gateway startup task status does not claim an unwritten runner exists'
                            }
                        }
                    }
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

    Write-Host '== Release packaging and GitHub bootstrap checks =='
    $packageScript = Join-Path $repoRoot 'scripts\package-release.ps1'
    $remoteInstallerScript = Join-Path $repoRoot 'scripts\install-remote.ps1'
    $githubBootstrapScript = Join-Path $repoRoot 'scripts\install-from-github.ps1'
    $releaseWorkflowPath = Join-Path $repoRoot '.github\workflows\release.yml'
    $launcherPath = Join-Path $repoRoot 'scripts\Install-WincontainerRemote.cmd'
    $remoteGuidePath = Join-Path $repoRoot 'docs\remote-setup.md'
    $checkPublishedExe = Join-Path $checkTemp 'publish\win-x64\wincontainer-console-host.exe'

    Assert-Check (Test-Path -LiteralPath $packageScript -PathType Leaf) 'scripts/package-release.ps1 exists'
    Assert-Check (Test-Path -LiteralPath $remoteInstallerScript -PathType Leaf) 'scripts/install-remote.ps1 exists'
    Assert-Check (Test-Path -LiteralPath $githubBootstrapScript -PathType Leaf) 'scripts/install-from-github.ps1 exists'
    Assert-Check (Test-Path -LiteralPath $remoteGuidePath -PathType Leaf) 'docs/remote-setup.md exists'
    Assert-Check (Test-Path -LiteralPath $releaseWorkflowPath -PathType Leaf) '.github/workflows/release.yml exists'
    Assert-Check (Test-Path -LiteralPath $launcherPath -PathType Leaf) 'scripts/Install-WincontainerRemote.cmd exists'

    if (Test-Path -LiteralPath $releaseWorkflowPath -PathType Leaf) {
        $workflowText = Get-Content -Raw -LiteralPath $releaseWorkflowPath
        Assert-Check ($workflowText -match '(?m)^\s{2}push:\s*$') 'release workflow triggers on push'
        Assert-Check ($workflowText -match "(?ms)^\s{2}push:.*?^\s+tags:\s*\r?\n\s+-\s*['""]?v\*['""]?\s*$") 'release workflow push trigger filters tags matching v*'
        Assert-Check ($workflowText -match '(?m)^\s{2}workflow_dispatch:\s*$') 'release workflow supports manual workflow_dispatch'
        Assert-Check ($workflowText -match '(?ms)^\s{2}workflow_dispatch:.*?^\s+tag:') 'workflow_dispatch declares a tag input'
        Assert-Check ($workflowText -match '(?ms)^\s{2}workflow_dispatch:.*?^\s+draft:') 'workflow_dispatch declares a draft input'
        Assert-Check ($workflowText -match '(?m)^permissions:\s*$' -and $workflowText -match '(?m)^\s+contents:\s*write\s*$') 'release workflow requests contents: write for publishing the release'
        Assert-Check ($workflowText -match 'actions/setup-dotnet@v4') 'release workflow uses actions/setup-dotnet@v4'
        Assert-Check ($workflowText -match "(?m)^\s+dotnet-version:\s*['""]?10\.0\.x['""]?\s*$") 'release workflow installs .NET 10.0.x'
        Assert-Check ($workflowText -match 'dotnet build WincontainerConsole\.slnx -c Release') 'release workflow builds the solution in Release'
        Assert-Check ($workflowText -match 'dotnet test WincontainerConsole\.slnx -c Release --no-build') 'release workflow runs .NET tests in Release'
        Assert-Check ($workflowText -match 'tests\\packaging-checks\.ps1') 'release workflow runs packaging checks'
        Assert-Check ($workflowText -match 'scripts\\publish-release\.ps1') 'release workflow publishes the self-contained host'
        Assert-Check ($workflowText -match 'scripts\\publish-release\.ps1\s+-Version\s+\$env:RELEASE_TAG') 'release workflow passes the release tag to publish-release.ps1 as -Version'
        Assert-Check ($workflowText -match 'scripts\\package-release\.ps1') 'release workflow packages the release assets'
        Assert-Check ($workflowText -match 'softprops/action-gh-release@v2') 'release workflow publishes with softprops/action-gh-release@v2'
        Assert-Check ($workflowText -match 'tag_name:\s*\$\{\{\s*env\.RELEASE_TAG\s*\}\}') 'release workflow sets tag_name from the validated release tag'
        Assert-Check ($workflowText -match 'name:\s*Wincontainer Console \$\{\{\s*env\.RELEASE_TAG\s*\}\}') 'release workflow sets a versioned release name'
        Assert-Check ($workflowText -match 'generate_release_notes:\s*true') 'release workflow generates release notes'
        Assert-Check ($workflowText -match 'files:\s*publish/release/\*') 'release workflow uploads packaged assets from publish/release'
        Assert-Check ($workflowText -match 'fail_on_unmatched_files:\s*true') 'release workflow fails on unmatched release asset files'
        Assert-Check ($workflowText -match 'GITHUB_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}') 'release workflow passes GITHUB_TOKEN to the release action'
    }

    if (Test-Path -LiteralPath $launcherPath -PathType Leaf) {
        $launcherText = Get-Content -Raw -LiteralPath $launcherPath
        Assert-Check ($launcherText -match '(?i)powershell\.exe') 'launcher uses Windows PowerShell'
        Assert-Check ($launcherText -match '(?i)-ExecutionPolicy\s+Bypass') 'launcher bypasses script execution policy for the installer process'
        Assert-Check ($launcherText -match '(?i)-File\s+"%~dp0scripts\\install-remote\.ps1"') 'launcher runs scripts/install-remote.ps1 relative to itself'
        Assert-Check ($launcherText -match '(?im)^\s*pause\s*$') 'launcher pauses so double-click users can read the result'
        Assert-Check ($launcherText -match '(?i)ERRORLEVEL') 'launcher captures the installer exit code'
        Assert-Check ($launcherText -match '(?i)exit\s+/b\s+%EXIT_CODE%') 'launcher returns the installer exit code'
        Assert-Check (-not ($launcherText -match '(?i)install-firewall|New-NetFirewallRule|RequestExecutionLevel\s+admin')) 'launcher does not embed firewall or administrator logic'
    }

    if (Test-Path -LiteralPath $remoteGuidePath -PathType Leaf) {
        $remoteGuideText = Get-Content -Raw -LiteralPath $remoteGuidePath
        Assert-Check ($remoteGuideText -match 'Install-WincontainerRemote\.cmd') 'remote setup guide documents the one-click launcher'
        Assert-Check ($remoteGuideText -match 'wincontainer-console-remote-setup\.zip') 'remote setup guide documents the release zip asset'
        Assert-Check ($remoteGuideText -match 'Install-WincontainerRemoteFromGitHub\.ps1') 'remote setup guide documents the bootstrap script'
        Assert-Check ($remoteGuideText -match '(?i)private') 'remote setup guide explains the private repository limitation'
    }

    if ((Test-Path -LiteralPath $packageScript -PathType Leaf) -and (Test-Path -LiteralPath $checkPublishedExe -PathType Leaf)) {
        $releaseOut = Join-Path $checkTemp 'release-out'
        $packageRun = Invoke-PowerShellScript -ScriptPath $packageScript -Arguments @('-Version', 'v9.9.9-test', '-SourceExecutable', $checkPublishedExe, '-OutputDirectory', $releaseOut)
        Assert-Check ($packageRun.ExitCode -eq 0) "package-release.ps1 exits 0 (exit $($packageRun.ExitCode); stderr: $($packageRun.StdErr.Trim()))"

        if ($packageRun.ExitCode -eq 0) {
            $releaseZipName = 'wincontainer-console-remote-setup.zip'
            $releaseExeName = 'wincontainer-console-host.exe'
            $releaseBootstrapName = 'Install-WincontainerRemoteFromGitHub.ps1'
            $expectedArtifactNames = @($releaseZipName, "$releaseZipName.sha256", $releaseExeName, "$releaseExeName.sha256", $releaseBootstrapName, "$releaseBootstrapName.sha256", 'SHA256SUMS.txt') | Sort-Object
            $actualArtifacts = @(Get-ChildItem -LiteralPath $releaseOut -File -ErrorAction SilentlyContinue)
            $actualArtifactNames = @($actualArtifacts | ForEach-Object { $_.Name } | Sort-Object)
            Assert-Check (($actualArtifactNames -join '|') -ieq ($expectedArtifactNames -join '|')) 'package-release.ps1 writes exactly the seven expected flat release artifacts'

            $releaseZipPath = Join-Path $releaseOut $releaseZipName
            $releaseExePath = Join-Path $releaseOut $releaseExeName
            $releaseBootstrapPath = Join-Path $releaseOut $releaseBootstrapName
            $releaseSumsPath = Join-Path $releaseOut 'SHA256SUMS.txt'
            Assert-Check (Test-Path -LiteralPath $releaseZipPath -PathType Leaf) 'release output contains the remote setup zip'
            Assert-Check (Test-Path -LiteralPath $releaseExePath -PathType Leaf) 'release output contains the standalone host executable'
            Assert-Check (Test-Path -LiteralPath $releaseBootstrapPath -PathType Leaf) 'release output contains the GitHub bootstrap script'
            Assert-Check (Test-Path -LiteralPath $releaseSumsPath -PathType Leaf) 'release output contains SHA256SUMS.txt'

            if ((Test-Path -LiteralPath $releaseZipPath -PathType Leaf) -and (Test-Path -LiteralPath $releaseExePath -PathType Leaf) -and (Test-Path -LiteralPath $releaseBootstrapPath -PathType Leaf) -and (Test-Path -LiteralPath $releaseSumsPath -PathType Leaf)) {
                $releaseZipHash = (Get-FileHash -LiteralPath $releaseZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
                $releaseExeHash = (Get-FileHash -LiteralPath $releaseExePath -Algorithm SHA256).Hash.ToLowerInvariant()
                $releaseBootstrapHash = (Get-FileHash -LiteralPath $releaseBootstrapPath -Algorithm SHA256).Hash.ToLowerInvariant()
                $sourceExeHash = (Get-FileHash -LiteralPath $checkPublishedExe -Algorithm SHA256).Hash.ToLowerInvariant()

                $zipSidecar = (Get-Content -Raw -LiteralPath "$releaseZipPath.sha256").Trim()
                $exeSidecar = (Get-Content -Raw -LiteralPath "$releaseExePath.sha256").Trim()
                $bootstrapSidecar = (Get-Content -Raw -LiteralPath "$releaseBootstrapPath.sha256").Trim()
                Assert-Check ($zipSidecar -ceq "$releaseZipHash  $releaseZipName") 'zip .sha256 sidecar records the exact lowercase SHA-256 and file name'
                Assert-Check ($exeSidecar -ceq "$releaseExeHash  $releaseExeName") 'host .sha256 sidecar records the exact lowercase SHA-256 and file name'
                Assert-Check ($bootstrapSidecar -ceq "$releaseBootstrapHash  $releaseBootstrapName") 'bootstrap .sha256 sidecar records the exact lowercase SHA-256 and file name'
                Assert-Check ($releaseExeHash -eq $sourceExeHash) 'packaged host executable is byte-identical to the published executable'

                $expectedSums = @(
                    "$releaseZipHash  $releaseZipName",
                    "$releaseExeHash  $releaseExeName",
                    "$releaseBootstrapHash  $releaseBootstrapName"
                )
                $actualSums = @(Get-Content -LiteralPath $releaseSumsPath)
                Assert-Check ($actualSums.Count -eq 3) 'SHA256SUMS.txt contains three checksum lines'
                Assert-Check (($actualSums -join "`n") -ceq ($expectedSums -join "`n")) 'SHA256SUMS.txt lists the zip, executable, and bootstrap checksums in order'

                $releaseExtract = Join-Path $checkTemp 'release-extract'
                Expand-Archive -LiteralPath $releaseZipPath -DestinationPath $releaseExtract -Force
                $extractedRootFull = [System.IO.Path]::GetFullPath($releaseExtract).TrimEnd('\')
                $extractedFiles = @(Get-ChildItem -LiteralPath $releaseExtract -Recurse -File)
                $extractedRelative = @($extractedFiles | ForEach-Object { $_.FullName.Substring($extractedRootFull.Length + 1) } | Sort-Object)
                $expectedRelative = @(
                    'Install-WincontainerRemote.cmd',
                    'README-REMOTE-SETUP.md',
                    'RELEASE.txt',
                    'scripts\install-common.ps1',
                    'scripts\install-firewall.ps1',
                    'scripts\install-remote.ps1',
                    'wincontainer-console-host.exe'
                ) | Sort-Object
                Assert-Check (($extractedRelative -join '|') -ieq ($expectedRelative -join '|')) 'release zip has the exact flat package layout with scripts subfolder and no wrapper folder'
                if (Test-Path -LiteralPath (Join-Path $releaseExtract $releaseExeName) -PathType Leaf) {
                    Assert-Check ((Get-FileHash -LiteralPath (Join-Path $releaseExtract $releaseExeName) -Algorithm SHA256).Hash.ToLowerInvariant() -eq $sourceExeHash) 'extracted zip host executable is byte-identical to the published executable'
                }
                if (Test-Path -LiteralPath (Join-Path $releaseExtract 'README-REMOTE-SETUP.md') -PathType Leaf) {
                    $packagedGuide = Get-Content -Raw -LiteralPath (Join-Path $releaseExtract 'README-REMOTE-SETUP.md')
                    $sourceGuide = Get-Content -Raw -LiteralPath $remoteGuidePath
                    Assert-Check ($packagedGuide -ceq $sourceGuide) 'packaged README-REMOTE-SETUP.md matches docs/remote-setup.md'
                }
                if (Test-Path -LiteralPath (Join-Path $releaseExtract 'RELEASE.txt') -PathType Leaf) {
                    $releaseInfoText = Get-Content -Raw -LiteralPath (Join-Path $releaseExtract 'RELEASE.txt')
                    Assert-Check ($releaseInfoText -match '(?m)^Version: v9\.9\.9-test\s*$') 'RELEASE.txt records the package version'
                    $expectedReleaseCommit = if (-not [string]::IsNullOrWhiteSpace($env:GITHUB_SHA)) { $env:GITHUB_SHA.Trim() } else { 'unknown' }
                    $expectedReleaseCommitPattern = '(?m)^Commit: ' + [regex]::Escape($expectedReleaseCommit) + '\s*$'
                    Assert-Check ($releaseInfoText -match $expectedReleaseCommitPattern) 'RELEASE.txt records GITHUB_SHA when set, otherwise unknown'
                    Assert-Check ($releaseInfoText -match '(?m)^Built \(UTC\): \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\s*$') 'RELEASE.txt records the UTC build time'
                    Assert-Check ($releaseInfoText -match 'Install-WincontainerRemote\.cmd') 'RELEASE.txt points to the one-click launcher'
                }

                $packageDryOut = Join-Path $checkTemp 'release-dry-out'
                $packageDryRun = Invoke-PowerShellScript -ScriptPath $packageScript -Arguments @('-Version', 'v9.9.9-test', '-SourceExecutable', $checkPublishedExe, '-OutputDirectory', $packageDryOut, '-DryRun')
                Assert-Check ($packageDryRun.ExitCode -eq 0) "package-release.ps1 -DryRun exits 0 (exit $($packageDryRun.ExitCode); stderr: $($packageDryRun.StdErr.Trim()))"
                if ($packageDryRun.ExitCode -eq 0) {
                    $packageDryPlan = $null
                    try { $packageDryPlan = ConvertFrom-JsonOutput -Text $packageDryRun.StdOut -Context 'package-release dry-run output' } catch { Assert-Check $false $_.Exception.Message }
                    if ($null -ne $packageDryPlan) {
                        Assert-Check ($packageDryPlan.dryRun -eq $true) 'package-release dry-run reports dryRun=true'
                        Assert-Check ([string]$packageDryPlan.version -eq 'v9.9.9-test') 'package-release dry-run reports the trimmed version'
                        Assert-Check (Test-PathEqual ([string]$packageDryPlan.sourceExecutable) $checkPublishedExe) 'package-release dry-run reports the source executable'
                        Assert-Check (Test-PathEqual ([string]$packageDryPlan.outputDirectory) $packageDryOut) 'package-release dry-run reports the output directory'
                        Assert-Check (@($packageDryPlan.packageContents).Count -eq 7) 'package-release dry-run lists seven package contents'
                        Assert-Check (@($packageDryPlan.artifacts).Count -eq 7) 'package-release dry-run lists seven release artifacts'
                    }
                }
                Assert-Check (-not (Test-Path -LiteralPath $packageDryOut)) 'package-release dry-run does not create the output directory'

                $invalidVersionOut = Join-Path $checkTemp 'release-invalid-version'
                $invalidVersion = Invoke-PowerShellScript -ScriptPath $packageScript -Arguments @('-Version', 'bad/version', '-SourceExecutable', $checkPublishedExe, '-OutputDirectory', $invalidVersionOut)
                Assert-Check ($invalidVersion.ExitCode -ne 0) 'package-release.ps1 rejects an invalid version string'
                Assert-Check (-not (Test-Path -LiteralPath $invalidVersionOut)) 'package-release.ps1 writes nothing for an invalid version'

                $missingPackSourceOut = Join-Path $checkTemp 'release-missing-source'
                $missingPackSource = Invoke-PowerShellScript -ScriptPath $packageScript -Arguments @('-Version', 'v9.9.9-test', '-SourceExecutable', (Join-Path $checkTemp 'missing\wincontainer-console-host.exe'), '-OutputDirectory', $missingPackSourceOut)
                Assert-Check ($missingPackSource.ExitCode -ne 0) 'package-release.ps1 fails when the source executable is missing'
                Assert-Check (-not (Test-Path -LiteralPath $missingPackSourceOut)) 'package-release.ps1 writes nothing when the source executable is missing'

                $unsafePackOut = Invoke-PowerShellScript -ScriptPath $packageScript -Arguments @('-Version', 'v9.9.9-test', '-SourceExecutable', $checkPublishedExe, '-OutputDirectory', $repoRoot)
                Assert-Check ($unsafePackOut.ExitCode -ne 0) 'package-release.ps1 refuses to write directly into the repository root'
                Assert-Check (($unsafePackOut.StdOut + "`n" + $unsafePackOut.StdErr) -match '(?i)Refusing') 'package-release.ps1 explains why the repository root output is refused'

                Write-Host '-- one-click remote installer dry-run checks --'
                $remoteDefault = Invoke-PowerShellScript -ScriptPath $remoteInstallerScript -Arguments @('-DryRun', '-NoStart')
                Assert-Check ($remoteDefault.ExitCode -eq 0) "install-remote.ps1 -DryRun -NoStart exits 0 (exit $($remoteDefault.ExitCode); stderr: $($remoteDefault.StdErr.Trim()))"
                if ($remoteDefault.ExitCode -eq 0) {
                    $remoteDefaultPlan = $null
                    try { $remoteDefaultPlan = ConvertFrom-JsonOutput -Text $remoteDefault.StdOut -Context 'install-remote default dry-run output' } catch { Assert-Check $false $_.Exception.Message }
                    if ($null -ne $remoteDefaultPlan) {
                        Assert-Check ($remoteDefaultPlan.dryRun -eq $true) 'install-remote dry-run reports dryRun=true'
                        Assert-Check (-not [string]::IsNullOrWhiteSpace([string]$remoteDefaultPlan.account)) 'install-remote dry-run reports the current interactive account'
                        Assert-Check ($remoteDefaultPlan.skipFirewall -eq $false) 'install-remote dry-run configures the firewall by default'
                        Assert-Check ($remoteDefaultPlan.noStart -eq $true) 'install-remote dry-run honors -NoStart'
                        Assert-Check ($remoteDefaultPlan.noPair -eq $false) 'install-remote dry-run pairs after install by default'
                        Assert-Check ($remoteDefaultPlan.pairAfterInstall -eq $true) 'install-remote dry-run reports pairAfterInstall=true by default'
                        Assert-Check ($null -eq $remoteDefaultPlan.consoleIp) 'install-remote dry-run has no ConsoleIp unless supplied'
                        Assert-Check ($null -ne $remoteDefaultPlan.agent) 'install-remote dry-run includes the agent plan'
                        if ($null -ne $remoteDefaultPlan.agent) {
                            Assert-Check ($remoteDefaultPlan.agent.mode -eq 'agent') 'install-remote agent plan uses agent mode'
                            Assert-Check ($remoteDefaultPlan.agent.taskName -eq 'Wincontainer Companion Agent') 'install-remote agent plan uses the default task name'
                            Assert-Check ($remoteDefaultPlan.agent.dryRun -eq $true) 'install-remote agent plan is marked dryRun=true'
                            Assert-Check ($remoteDefaultPlan.agent.requiresElevation -eq $false) 'install-remote agent plan requires no elevation'
                            Assert-Check ($remoteDefaultPlan.agent.startAfterInstall -eq $false) 'install-remote agent plan honors -NoStart'
                            Assert-Check ([System.IO.Path]::GetFileName([string]$remoteDefaultPlan.agent.sourceExecutable) -ieq 'wincontainer-console-host.exe') 'install-remote default agent plan resolves wincontainer-console-host.exe'
                        }
                        Assert-Check ($null -ne $remoteDefaultPlan.firewall) 'install-remote dry-run includes the firewall plan'
                        if ($null -ne $remoteDefaultPlan.firewall) {
                            Assert-Check ($remoteDefaultPlan.firewall.dryRun -eq $true) 'install-remote firewall plan is marked dryRun=true'
                            Assert-Check ($remoteDefaultPlan.firewall.profile -eq 'Private') 'install-remote firewall plan uses the Private profile'
                            Assert-Check ([int]$remoteDefaultPlan.firewall.localPort -eq 5443) 'install-remote firewall plan opens TCP 5443'
                            Assert-Check ($remoteDefaultPlan.firewall.remoteAddress -eq 'LocalSubnet') 'install-remote firewall plan defaults to LocalSubnet'
                        }
                    }
                }

                $remoteTaskName = 'Wincontainer Packaging Check Remote ' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
                $remoteInstallDir = Join-Path $checkTemp 'remote install'
                $remoteStateDir = Join-Path $checkTemp 'remote state'
                $remoteCustom = Invoke-PowerShellScript -ScriptPath $remoteInstallerScript -Arguments @('-DryRun', '-NoStart', '-ConsoleIp', '192.168.50.25', '-NoPair', '-TaskName', $remoteTaskName, '-InstallDirectory', $remoteInstallDir, '-StateDirectory', $remoteStateDir, '-SourcePath', $checkPublishedExe)
                Assert-Check ($remoteCustom.ExitCode -eq 0) "install-remote.ps1 custom -DryRun exits 0 (exit $($remoteCustom.ExitCode); stderr: $($remoteCustom.StdErr.Trim()))"
                if ($remoteCustom.ExitCode -eq 0) {
                    $remoteCustomPlan = $null
                    try { $remoteCustomPlan = ConvertFrom-JsonOutput -Text $remoteCustom.StdOut -Context 'install-remote custom dry-run output' } catch { Assert-Check $false $_.Exception.Message }
                    if ($null -ne $remoteCustomPlan) {
                        Assert-Check ($remoteCustomPlan.dryRun -eq $true) 'install-remote custom dry-run reports dryRun=true'
                        Assert-Check ($remoteCustomPlan.noPair -eq $true) 'install-remote custom dry-run honors -NoPair'
                        Assert-Check ($remoteCustomPlan.pairAfterInstall -eq $false) 'install-remote custom dry-run reports pairAfterInstall=false with -NoPair'
                        Assert-Check ($remoteCustomPlan.consoleIp -eq '192.168.50.25') 'install-remote custom dry-run reports the normalized ConsoleIp'
                        Assert-Check ($null -ne $remoteCustomPlan.agent -and $remoteCustomPlan.agent.taskName -eq $remoteTaskName) 'install-remote custom dry-run honors -TaskName'
                        Assert-Check ($null -ne $remoteCustomPlan.agent -and (Test-PathEqual ([string]$remoteCustomPlan.agent.installDirectory) $remoteInstallDir)) 'install-remote custom dry-run honors -InstallDirectory'
                        Assert-Check ($null -ne $remoteCustomPlan.agent -and (Test-PathEqual ([string]$remoteCustomPlan.agent.stateDirectory) $remoteStateDir)) 'install-remote custom dry-run honors -StateDirectory'
                        Assert-Check ($null -ne $remoteCustomPlan.agent -and (Test-PathEqual ([string]$remoteCustomPlan.agent.sourceExecutable) $checkPublishedExe)) 'install-remote custom dry-run honors -SourcePath'
                        Assert-Check ($null -ne $remoteCustomPlan.firewall -and $remoteCustomPlan.firewall.remoteAddress -eq '192.168.50.25') 'install-remote custom dry-run narrows the firewall rule to -ConsoleIp'
                    }
                }
                Assert-Check (-not (Test-Path -LiteralPath $remoteInstallDir)) 'install-remote dry-run does not create the install directory'
                Assert-Check (-not (Test-Path -LiteralPath $remoteStateDir)) 'install-remote dry-run does not create the state directory'
                try {
                    $remoteDryRunTask = Get-ScheduledTask -TaskName $remoteTaskName -ErrorAction SilentlyContinue
                }
                catch {
                    $remoteDryRunTask = $null
                }
                Assert-Check ($null -eq $remoteDryRunTask) 'install-remote dry-run does not register a scheduled task'

                $remoteSkip = Invoke-PowerShellScript -ScriptPath $remoteInstallerScript -Arguments @('-DryRun', '-SkipFirewall', '-NoPair', '-NoStart')
                Assert-Check ($remoteSkip.ExitCode -eq 0) "install-remote.ps1 -DryRun -SkipFirewall -NoPair -NoStart exits 0 (exit $($remoteSkip.ExitCode); stderr: $($remoteSkip.StdErr.Trim()))"
                if ($remoteSkip.ExitCode -eq 0) {
                    $remoteSkipPlan = $null
                    try { $remoteSkipPlan = ConvertFrom-JsonOutput -Text $remoteSkip.StdOut -Context 'install-remote skip-firewall dry-run output' } catch { Assert-Check $false $_.Exception.Message }
                    if ($null -ne $remoteSkipPlan) {
                        Assert-Check ($remoteSkipPlan.skipFirewall -eq $true) 'install-remote dry-run honors -SkipFirewall'
                        Assert-Check ($null -eq $remoteSkipPlan.firewall) 'install-remote dry-run omits the firewall plan with -SkipFirewall'
                        Assert-Check ($remoteSkipPlan.pairAfterInstall -eq $false) 'install-remote dry-run reports pairAfterInstall=false with -NoPair'
                        Assert-Check ($null -ne $remoteSkipPlan.agent -and $remoteSkipPlan.agent.dryRun -eq $true) 'install-remote -SkipFirewall still produces the dry-run agent plan'
                    }
                }

                $remoteInvalidIp = Invoke-PowerShellScript -ScriptPath $remoteInstallerScript -Arguments @('-DryRun', '-NoStart', '-ConsoleIp', 'not-an-ip')
                Assert-Check ($remoteInvalidIp.ExitCode -ne 0) 'install-remote.ps1 rejects an invalid -ConsoleIp value'
                $remoteInvalidSubnet = Invoke-PowerShellScript -ScriptPath $remoteInstallerScript -Arguments @('-DryRun', '-SkipFirewall', '-NoPair', '-NoStart', '-ConsoleIp', 'LocalSubnet')
                Assert-Check ($remoteInvalidSubnet.ExitCode -ne 0) 'install-remote.ps1 rejects LocalSubnet as -ConsoleIp even with -SkipFirewall'

                $missingRemoteSource = Join-Path $checkTemp 'missing-remote\wincontainer-console-host.exe'
                $missingRemoteInstallDir = Join-Path $checkTemp 'missing-remote-install'
                $missingRemoteStateDir = Join-Path $checkTemp 'missing-remote-state'
                $missingRemoteTask = 'Wincontainer Packaging Check Remote Missing ' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
                $remoteMissing = Invoke-PowerShellScript -ScriptPath $remoteInstallerScript -Arguments @('-SourcePath', $missingRemoteSource, '-InstallDirectory', $missingRemoteInstallDir, '-StateDirectory', $missingRemoteStateDir, '-TaskName', $missingRemoteTask, '-SkipFirewall', '-NoPair', '-NoStart')
                Assert-Check ($remoteMissing.ExitCode -ne 0) 'install-remote.ps1 fails when the source executable is missing'
                Assert-Check (-not (Test-Path -LiteralPath $missingRemoteInstallDir)) 'install-remote failure does not create the install directory'
                Assert-Check (-not (Test-Path -LiteralPath $missingRemoteStateDir)) 'install-remote failure does not create the state directory'
                try {
                    $remoteMissingTask = Get-ScheduledTask -TaskName $missingRemoteTask -ErrorAction SilentlyContinue
                }
                catch {
                    $remoteMissingTask = $null
                }
                Assert-Check ($null -eq $remoteMissingTask) 'install-remote failure does not register a scheduled task'

                if (Test-Path -LiteralPath $githubBootstrapScript -PathType Leaf) {
                    Write-Host '-- GitHub bootstrap offline package checks --'
                    $tempFolderPattern = 'wincontainer-console-remote-*'
                    $beforeBootstrapTemp = @(Get-ChildItem -LiteralPath ([System.IO.Path]::GetTempPath()) -Directory -Filter $tempFolderPattern -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })

                    $bootstrapDry = Invoke-PowerShellScript -ScriptPath $githubBootstrapScript -Arguments @('-BundlePath', $releaseZipPath, '-DryRun')
                    Assert-Check ($bootstrapDry.ExitCode -eq 0) "install-from-github.ps1 -BundlePath -DryRun exits 0 (exit $($bootstrapDry.ExitCode); stderr: $($bootstrapDry.StdErr.Trim()))"
                    if ($bootstrapDry.ExitCode -eq 0) {
                        $bootstrapPlan = $null
                        try { $bootstrapPlan = ConvertFrom-JsonOutput -Text $bootstrapDry.StdOut -Context 'bootstrap offline dry-run output' } catch { Assert-Check $false $_.Exception.Message }
                        if ($null -ne $bootstrapPlan) {
                            Assert-Check ($bootstrapPlan.dryRun -eq $true) 'bootstrap -DryRun returns the orchestrator dry-run plan'
                            Assert-Check ([string]$bootstrapPlan.agent.mode -eq 'agent') 'bootstrap dry-run agent plan uses agent mode'
                            $bootstrapExePath = [string]$bootstrapPlan.agent.sourceExecutable
                            Assert-Check ([System.IO.Path]::GetFileName($bootstrapExePath) -ieq 'wincontainer-console-host.exe') 'bootstrap dry-run resolves the extracted host executable'
                            Assert-Check ([System.IO.Path]::GetFileName([System.IO.Path]::GetDirectoryName($bootstrapExePath)) -ieq 'extract') 'bootstrap dry-run runs the installer from the extracted temporary package'
                            Assert-Check ($bootstrapExePath -match '(?i)wincontainer-console-remote-') 'bootstrap uses an isolated temporary package directory'
                            Assert-Check ($null -eq $bootstrapPlan.firewall -or $bootstrapPlan.firewall.dryRun -eq $true) 'bootstrap dry-run keeps the firewall plan in dry-run mode'
                        }
                    }
                    $afterBootstrapTemp = @(Get-ChildItem -LiteralPath ([System.IO.Path]::GetTempPath()) -Directory -Filter $tempFolderPattern -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
                    Assert-Check (@($afterBootstrapTemp | Where-Object { $beforeBootstrapTemp -notcontains $_ }).Count -eq 0) 'bootstrap removes its temporary extraction directory after a dry run'

                    $badPackageDir = Join-Path $checkTemp 'bad-package'
                    New-Item -ItemType Directory -Force -Path $badPackageDir | Out-Null
                    $badPackageZip = Join-Path $badPackageDir 'wincontainer-console-remote-setup.zip'
                    Copy-Item -LiteralPath $releaseZipPath -Destination $badPackageZip -Force
                    $zeroHashLine = ('0' * 64) + "  wincontainer-console-remote-setup.zip`r`n"
                    [System.IO.File]::WriteAllText("$badPackageZip.sha256", $zeroHashLine, [System.Text.Encoding]::ASCII)
                    $bootstrapBadHash = Invoke-PowerShellScript -ScriptPath $githubBootstrapScript -Arguments @('-BundlePath', $badPackageZip, '-DryRun')
                    Assert-Check ($bootstrapBadHash.ExitCode -ne 0) 'bootstrap fails when the package sidecar checksum does not match'
                    Assert-Check (($bootstrapBadHash.StdOut + "`n" + $bootstrapBadHash.StdErr) -match 'SHA-256') 'bootstrap reports a SHA-256 checksum failure'

                    $badPackageZipNoSidecar = Join-Path $badPackageDir 'no-sidecar.zip'
                    Copy-Item -LiteralPath $releaseZipPath -Destination $badPackageZipNoSidecar -Force
                    $bootstrapNoSidecar = Invoke-PowerShellScript -ScriptPath $githubBootstrapScript -Arguments @('-BundlePath', $badPackageZipNoSidecar, '-DryRun')
                    Assert-Check ($bootstrapNoSidecar.ExitCode -eq 0) 'bootstrap -BundlePath allows a local zip without a sidecar (dry-run)'

                    $bootstrapMissing = Invoke-PowerShellScript -ScriptPath $githubBootstrapScript -Arguments @('-BundlePath', (Join-Path $checkTemp 'does-not-exist.zip'), '-DryRun')
                    Assert-Check ($bootstrapMissing.ExitCode -ne 0) 'bootstrap fails when the local package zip does not exist'

                    $afterAllBootstrapTemp = @(Get-ChildItem -LiteralPath ([System.IO.Path]::GetTempPath()) -Directory -Filter $tempFolderPattern -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
                    Assert-Check (@($afterAllBootstrapTemp | Where-Object { $beforeBootstrapTemp -notcontains $_ }).Count -eq 0) 'bootstrap leaves no temporary package directories after success or failure'
                }
            }
        }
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
