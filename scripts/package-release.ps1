[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Version,
    [string]$SourceExecutable,
    [string]$OutputDirectory,
    [string]$BootstrapScript,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

function Resolve-WincontainerReleasePath {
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

function Get-WincontainerNormalizedPath {
    param([Parameter(Mandatory = $true)][string]$Path)

    return [System.IO.Path]::GetFullPath($Path).TrimEnd('\', '/')
}

function Test-WincontainerPathWithin {
    param(
        [Parameter(Mandatory = $true)][string]$ChildPath,
        [Parameter(Mandatory = $true)][string]$ParentPath
    )

    $child = Get-WincontainerNormalizedPath $ChildPath
    $parent = Get-WincontainerNormalizedPath $ParentPath
    if ($child -ieq $parent) {
        return $true
    }
    return $child.StartsWith($parent + '\', [System.StringComparison]::OrdinalIgnoreCase)
}

function Write-WincontainerChecksumSidecar {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string]$SidecarPath
    )

    $hash = (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
    $fileName = [System.IO.Path]::GetFileName($FilePath)
    $line = "$hash  $fileName"
    [System.IO.File]::WriteAllText($SidecarPath, $line + "`r`n", [System.Text.Encoding]::ASCII)
    return $line
}

$trimmedVersion = if ($null -eq $Version) { '' } else { $Version.Trim() }
if ($trimmedVersion -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$') {
    throw "Version must be 1-64 characters of letters, digits, '.', '_' or '-' and start with a letter or digit. Got '$Version'."
}

$repoRoot = [System.IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$workingDirectory = (Get-Location).Path

if ([string]::IsNullOrWhiteSpace($SourceExecutable)) {
    $sourceExePath = Join-Path $repoRoot 'publish\win-x64\wincontainer-console-host.exe'
}
else {
    $sourceExePath = Resolve-WincontainerReleasePath -Path $SourceExecutable -BasePath $workingDirectory
}

if ([string]::IsNullOrWhiteSpace($BootstrapScript)) {
    $bootstrapSourcePath = Join-Path $PSScriptRoot 'install-from-github.ps1'
}
else {
    $bootstrapSourcePath = Resolve-WincontainerReleasePath -Path $BootstrapScript -BasePath $workingDirectory
}

if ([string]::IsNullOrWhiteSpace($OutputDirectory)) {
    $outputFull = [System.IO.Path]::GetFullPath((Join-Path $repoRoot 'publish\release'))
}
else {
    $outputFull = Resolve-WincontainerReleasePath -Path $OutputDirectory -BasePath $workingDirectory
}

$outputNormalized = Get-WincontainerNormalizedPath $outputFull
$rootNormalized = Get-WincontainerNormalizedPath ([System.IO.Path]::GetPathRoot($outputFull))
if ($outputNormalized -ieq $rootNormalized) {
    throw "Refusing to write release artifacts directly to a drive root: $outputFull"
}
if (Test-WincontainerPathWithin -ChildPath $repoRoot -ParentPath $outputFull) {
    throw "Refusing output directory that is the repository root or one of its parents: $outputFull"
}

$launcherSourcePath = Join-Path $PSScriptRoot 'Install-WincontainerRemote.cmd'
$remoteScriptPath = Join-Path $PSScriptRoot 'install-remote.ps1'
$commonScriptPath = Join-Path $PSScriptRoot 'install-common.ps1'
$firewallScriptPath = Join-Path $PSScriptRoot 'install-firewall.ps1'
$readmeSourcePath = Join-Path $repoRoot 'docs\remote-setup.md'

$requiredFiles = @(
    [pscustomobject]@{ Label = 'Source executable'; Path = $sourceExePath },
    [pscustomobject]@{ Label = 'Bootstrap script'; Path = $bootstrapSourcePath },
    [pscustomobject]@{ Label = 'Launcher script'; Path = $launcherSourcePath },
    [pscustomobject]@{ Label = 'Remote installer script'; Path = $remoteScriptPath },
    [pscustomobject]@{ Label = 'Shared installer script'; Path = $commonScriptPath },
    [pscustomobject]@{ Label = 'Firewall installer script'; Path = $firewallScriptPath },
    [pscustomobject]@{ Label = 'Remote setup guide'; Path = $readmeSourcePath }
)
$missingInputs = @()
foreach ($requiredFile in $requiredFiles) {
    if (-not (Test-Path -LiteralPath $requiredFile.Path -PathType Leaf)) {
        $missingInputs += "$($requiredFile.Label): $($requiredFile.Path)"
    }
}
if ($missingInputs.Count -gt 0) {
    throw ("Required packaging inputs are missing:`n  " + ($missingInputs -join "`n  "))
}

$zipName = 'wincontainer-console-remote-setup.zip'
$exeName = 'wincontainer-console-host.exe'
$bootstrapName = 'Install-WincontainerRemoteFromGitHub.ps1'
$launcherName = 'Install-WincontainerRemote.cmd'
$readmeName = 'README-REMOTE-SETUP.md'
$releaseInfoName = 'RELEASE.txt'
$sumsName = 'SHA256SUMS.txt'
$packageContents = @(
    $exeName,
    $launcherName,
    $readmeName,
    $releaseInfoName,
    'scripts\install-common.ps1',
    'scripts\install-remote.ps1',
    'scripts\install-firewall.ps1'
)
$artifactNames = @(
    $zipName,
    $exeName,
    $bootstrapName,
    "$zipName.sha256",
    "$exeName.sha256",
    "$bootstrapName.sha256",
    $sumsName
)

if ($DryRun) {
    [pscustomobject][ordered]@{
        dryRun = $true
        version = $trimmedVersion
        sourceExecutable = $sourceExePath
        bootstrapScript = $bootstrapSourcePath
        outputDirectory = $outputFull
        packageContents = $packageContents
        artifacts = @($artifactNames | ForEach-Object { Join-Path $outputFull $_ })
    } | ConvertTo-Json -Depth 5
    exit 0
}

$stagingRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('wincontainer-release-' + [Guid]::NewGuid().ToString('N'))
$stagingScripts = Join-Path $stagingRoot 'scripts'
$zipPath = Join-Path $outputFull $zipName
$destinationExe = Join-Path $outputFull $exeName
$destinationBootstrap = Join-Path $outputFull $bootstrapName

try {
    New-Item -ItemType Directory -Force -Path $stagingScripts | Out-Null
    Copy-Item -LiteralPath $sourceExePath -Destination (Join-Path $stagingRoot $exeName) -Force
    Copy-Item -LiteralPath $launcherSourcePath -Destination (Join-Path $stagingRoot $launcherName) -Force
    Copy-Item -LiteralPath $readmeSourcePath -Destination (Join-Path $stagingRoot $readmeName) -Force
    Copy-Item -LiteralPath $commonScriptPath -Destination (Join-Path $stagingScripts 'install-common.ps1') -Force
    Copy-Item -LiteralPath $remoteScriptPath -Destination (Join-Path $stagingScripts 'install-remote.ps1') -Force
    Copy-Item -LiteralPath $firewallScriptPath -Destination (Join-Path $stagingScripts 'install-firewall.ps1') -Force

    $commit = if ([string]::IsNullOrWhiteSpace($env:GITHUB_SHA)) { 'unknown' } else { $env:GITHUB_SHA.Trim() }
    $releaseLines = @(
        'Wincontainer Console Remote Setup',
        "Version: $trimmedVersion",
        "Commit: $commit",
        "Built (UTC): $([DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ'))",
        '',
        'Extract the whole package, then double-click Install-WincontainerRemote.cmd.',
        'See README-REMOTE-SETUP.md for step-by-step instructions.'
    )
    [System.IO.File]::WriteAllText(
        (Join-Path $stagingRoot $releaseInfoName),
        (($releaseLines -join "`r`n") + "`r`n"),
        [System.Text.Encoding]::ASCII)

    New-Item -ItemType Directory -Force -Path $outputFull | Out-Null
    if (Test-Path -LiteralPath $zipPath) {
        Remove-Item -LiteralPath $zipPath -Force
    }
    Compress-Archive -Path (Join-Path $stagingRoot '*') -DestinationPath $zipPath -CompressionLevel Optimal

    if (-not ((Get-WincontainerNormalizedPath $sourceExePath) -ieq (Get-WincontainerNormalizedPath $destinationExe))) {
        Copy-Item -LiteralPath $sourceExePath -Destination $destinationExe -Force
    }
    if (-not ((Get-WincontainerNormalizedPath $bootstrapSourcePath) -ieq (Get-WincontainerNormalizedPath $destinationBootstrap))) {
        Copy-Item -LiteralPath $bootstrapSourcePath -Destination $destinationBootstrap -Force
    }

    $checksumLines = @(
        (Write-WincontainerChecksumSidecar -FilePath $zipPath -SidecarPath (Join-Path $outputFull "$zipName.sha256")),
        (Write-WincontainerChecksumSidecar -FilePath $destinationExe -SidecarPath (Join-Path $outputFull "$exeName.sha256")),
        (Write-WincontainerChecksumSidecar -FilePath $destinationBootstrap -SidecarPath (Join-Path $outputFull "$bootstrapName.sha256"))
    )
    [System.IO.File]::WriteAllText(
        (Join-Path $outputFull $sumsName),
        (($checksumLines -join "`r`n") + "`r`n"),
        [System.Text.Encoding]::ASCII)
}
finally {
    if (Test-Path -LiteralPath $stagingRoot) {
        Remove-Item -LiteralPath $stagingRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
}

Write-Host "Packaged Wincontainer Console remote setup $trimmedVersion"
Write-Host "  Zip: $zipPath"
Write-Host "  Standalone executable: $destinationExe"
Write-Host "  GitHub bootstrap: $destinationBootstrap"
Write-Host "  Checksums: $(Join-Path $outputFull $sumsName)"
