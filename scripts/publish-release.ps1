[CmdletBinding()]
param(
    [string]$OutputDirectory,
    [string]$Version,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$projectPath = Join-Path $repoRoot 'src\WincontainerConsole.App\WincontainerConsole.App.csproj'

if ([string]::IsNullOrWhiteSpace($OutputDirectory)) {
    $OutputDirectory = Join-Path $repoRoot 'publish\win-x64'
}
elseif (-not [System.IO.Path]::IsPathRooted($OutputDirectory)) {
    $OutputDirectory = Join-Path (Get-Location).Path $OutputDirectory
}
$outputDirectory = [System.IO.Path]::GetFullPath($OutputDirectory)
$expectedExecutable = Join-Path $outputDirectory 'wincontainer-console-host.exe'

$buildVersion = $null
if (-not [string]::IsNullOrWhiteSpace($Version)) {
    $buildVersion = $Version.Trim()
    if ($buildVersion.Length -gt 1 -and ($buildVersion[0] -eq 'v' -or $buildVersion[0] -eq 'V')) {
        $buildVersion = $buildVersion.Substring(1)
    }
    if ($buildVersion -notmatch '^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.-]+)?$') {
        [Console]::Error.WriteLine("ERROR: Version '$Version' must look like a semantic version such as 1.2.3 or v1.2.3-rc.1.")
        exit 2
    }
}

$publishArguments = @(
    'publish', $projectPath,
    '-c', 'Release',
    '-r', 'win-x64',
    '--self-contained', 'true',
    '-p:PublishSingleFile=true',
    '-p:IncludeNativeLibrariesForSelfExtract=true',
    '-p:PublishReadyToRun=false',
    '-p:DebugType=None',
    '-p:DebugSymbols=false',
    '-o', $outputDirectory,
    '--nologo'
)
if ($null -ne $buildVersion) {
    $publishArguments += "-p:ConsoleBuildVersion=$buildVersion"
}

if ($DryRun) {
    $dryRunPlan = [ordered]@{
        dryRun = $true
        project = $projectPath
        outputDirectory = $outputDirectory
        runtimeIdentifier = 'win-x64'
        selfContained = $true
        singleFile = $true
        expectedExecutable = $expectedExecutable
        publishArguments = $publishArguments
    }
    if ($null -ne $buildVersion) {
        $dryRunPlan['version'] = $buildVersion
    }
    [pscustomobject]$dryRunPlan | ConvertTo-Json -Depth 5
    exit 0
}

$trimmedOutput = $outputDirectory.TrimEnd('\')
$driveRoot = [System.IO.Path]::GetPathRoot($outputDirectory).TrimEnd('\')
if ($trimmedOutput -eq '' -or $trimmedOutput -ieq $driveRoot -or $trimmedOutput -ieq $repoRoot.TrimEnd('\')) {
    [Console]::Error.WriteLine("ERROR: Refusing to clear unsafe output directory '$outputDirectory'.")
    exit 2
}

if (-not (Test-Path -LiteralPath $projectPath -PathType Leaf)) {
    [Console]::Error.WriteLine("ERROR: Project file not found: $projectPath")
    exit 1
}

if (Test-Path -LiteralPath $outputDirectory) {
    Remove-Item -LiteralPath $outputDirectory -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $outputDirectory | Out-Null

& dotnet @publishArguments
if ($LASTEXITCODE -ne 0) {
    [Console]::Error.WriteLine("ERROR: dotnet publish failed with exit code $LASTEXITCODE.")
    exit $LASTEXITCODE
}

$publishedFiles = @(Get-ChildItem -LiteralPath $outputDirectory -File -Recurse -Force)
$publishedEntries = @(Get-ChildItem -LiteralPath $outputDirectory -Force)
if ($publishedFiles.Count -ne 1 -or $publishedFiles[0].FullName -ne $expectedExecutable -or $publishedEntries.Count -ne 1) {
    [Console]::Error.WriteLine("ERROR: Expected exactly one published executable at '$expectedExecutable'.")
    if ($publishedFiles.Count -gt 0) {
        foreach ($file in $publishedFiles) {
            [Console]::Error.WriteLine("  published: $($file.FullName)")
        }
    }
    exit 1
}

Write-Host "Published self-contained single-file win-x64 executable: $expectedExecutable"
exit 0
