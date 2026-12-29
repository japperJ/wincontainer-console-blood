[CmdletBinding()]
param(
    [string]$ReleaseTag,
    [string]$BundlePath,
    [string]$BundleUrl,
    [string]$ConsoleIp,
    [switch]$SkipFirewall,
    [switch]$NoPair,
    [switch]$DryRun
)

& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'

    try {
        [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12
    }
    catch {
    }

    $repoSlug = 'japperJ/wincontainer-console-blood'
    $assetZipName = 'wincontainer-console-remote-setup.zip'
    $assetSidecarName = "$assetZipName.sha256"
    $latestReleasesUrl = "https://github.com/$repoSlug/releases/latest"

    function ConvertTo-WincontainerProcessArgument {
        param([string]$Value)

        if ($Value -notmatch '[\s"]') {
            return $Value
        }
        $escaped = $Value.Replace('"', '\"')
        $escaped = $escaped -replace '(\\+)$', '$1$1'
        return '"' + $escaped + '"'
    }

    function Write-DownloadFailure {
        param([string]$Target, [string]$Reason)

        throw "Could not download $Target from GitHub ($Reason). The repository may be private, the release may not exist yet, or access may be blocked. Sign in to GitHub and download $assetZipName from $latestReleasesUrl, extract it, and double-click Install-WincontainerRemote.cmd. Alternatively authenticate GitHub CLI with 'gh auth login' or set GITHUB_TOKEN and rerun this script."
    }

    function Invoke-WincontainerDownload {
        param(
            [Parameter(Mandatory = $true)][string]$Uri,
            [Parameter(Mandatory = $true)][string]$OutFile,
            [hashtable]$Headers = @{},
            [switch]$FriendlyFailure
        )

        $parameters = @{
            Uri = $Uri
            OutFile = $OutFile
            ErrorAction = 'Stop'
        }
        if ($PSVersionTable.PSVersion.Major -lt 6) {
            $parameters.UseBasicParsing = $true
        }
        if ($Headers.Count -gt 0) {
            $parameters.Headers = $Headers
        }
        try {
            Invoke-WebRequest @parameters
        }
        catch {
            if ($FriendlyFailure) {
                Write-DownloadFailure -Target $assetZipName -Reason $_.Exception.Message
            }
            throw "Download failed for '$Uri': $($_.Exception.Message)"
        }
    }

    function Get-WincontainerGitHubToken {
        foreach ($variableName in @('GITHUB_TOKEN', 'GH_TOKEN')) {
            $environmentValue = [Environment]::GetEnvironmentVariable($variableName)
            if (-not [string]::IsNullOrWhiteSpace($environmentValue)) {
                return $environmentValue.Trim()
            }
        }

        $ghCommand = Get-Command gh -ErrorAction SilentlyContinue
        if ($null -ne $ghCommand -and -not [string]::IsNullOrWhiteSpace($ghCommand.Source)) {
            try {
                $ghPath = $ghCommand.Source
                $tokenOutput = @(& $ghPath auth token 2>$null)
                if ($LASTEXITCODE -eq 0) {
                    $candidate = ($tokenOutput -join '').Trim()
                    if (-not [string]::IsNullOrWhiteSpace($candidate)) {
                        return $candidate
                    }
                }
            }
            catch {
            }
        }
        return $null
    }

    function Assert-WincontainerSha256 {
        param(
            [Parameter(Mandatory = $true)][string]$FilePath,
            [Parameter(Mandatory = $true)][string]$SidecarPath
        )

        if (-not (Test-Path -LiteralPath $SidecarPath -PathType Leaf)) {
            throw "Checksum sidecar not found: $SidecarPath"
        }
        $sidecarText = (Get-Content -LiteralPath $SidecarPath -Raw).TrimStart([char]0xFEFF).Trim()
        if ($sidecarText -notmatch '^([0-9a-fA-F]{64})(\s|$)') {
            throw "Checksum sidecar is malformed: $SidecarPath"
        }
        $expectedHash = $Matches[1].ToLowerInvariant()
        $actualHash = (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualHash -ne $expectedHash) {
            throw "SHA-256 verification failed for $FilePath. Expected $expectedHash, got $actualHash. The download is corrupt or was modified; delete it and download again."
        }
    }

    function Get-GitHubReleaseAsset {
        param(
            [Parameter(Mandatory = $true)][string]$Token,
            [string]$Tag
        )

        $apiHeaders = @{
            Authorization = "Bearer $Token"
            Accept = 'application/vnd.github+json'
            'X-GitHub-Api-Version' = '2022-11-28'
            'User-Agent' = 'wincontainer-console-remote-setup'
        }
        if ([string]::IsNullOrWhiteSpace($Tag)) {
            $releaseUri = "https://api.github.com/repos/$repoSlug/releases/latest"
        }
        else {
            $releaseUri = "https://api.github.com/repos/$repoSlug/releases/tags/$([System.Uri]::EscapeDataString($Tag.Trim()))"
        }
        try {
            $release = Invoke-RestMethod -Uri $releaseUri -Headers $apiHeaders -Method Get -ErrorAction Stop
        }
        catch {
            throw "Could not look up the GitHub release ($($_.Exception.Message)). Check that the release exists and that your GitHub token can read $repoSlug."
        }

        $zipAsset = @($release.assets | Where-Object { $_.name -eq $assetZipName } | Select-Object -First 1)
        $sidecarAsset = @($release.assets | Where-Object { $_.name -eq $assetSidecarName } | Select-Object -First 1)
        if ($zipAsset.Count -eq 0 -or $sidecarAsset.Count -eq 0) {
            $releaseName = if ([string]::IsNullOrWhiteSpace($Tag)) { 'latest' } else { $Tag.Trim() }
            throw "GitHub release '$releaseName' does not contain both $assetZipName and $assetSidecarName."
        }
        return [pscustomobject]@{
            Release = $release
            ZipUrl = [string]$zipAsset[0].url
            SidecarUrl = [string]$sidecarAsset[0].url
            Token = $Token
        }
    }

    $hasBundlePath = -not [string]::IsNullOrWhiteSpace($BundlePath)
    $hasBundleUrl = -not [string]::IsNullOrWhiteSpace($BundleUrl)
    if ($hasBundlePath -and $hasBundleUrl) {
        throw 'Specify either -BundlePath or -BundleUrl, not both.'
    }

    $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('wincontainer-console-remote-' + [Guid]::NewGuid().ToString('N'))
    try {
        New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null
        $downloadFolder = Join-Path $tempRoot 'download'
        $downloadZipPath = Join-Path $downloadFolder $assetZipName
        $downloadSidecarPath = Join-Path $downloadFolder $assetSidecarName
        $localSidecarPath = $null

        if ($hasBundlePath) {
            $resolvedBundlePath = $BundlePath.Trim()
            if (-not [System.IO.Path]::IsPathRooted($resolvedBundlePath)) {
                $resolvedBundlePath = Join-Path (Get-Location).Path $resolvedBundlePath
            }
            $resolvedBundlePath = [System.IO.Path]::GetFullPath($resolvedBundlePath)
            if (-not (Test-Path -LiteralPath $resolvedBundlePath -PathType Leaf)) {
                throw "Setup package not found: $resolvedBundlePath"
            }
            $packageZipPath = $resolvedBundlePath
            $candidateSidecar = "$resolvedBundlePath.sha256"
            if (Test-Path -LiteralPath $candidateSidecar -PathType Leaf) {
                $localSidecarPath = $candidateSidecar
            }
        }
        else {
            New-Item -ItemType Directory -Force -Path $downloadFolder | Out-Null
            if ($hasBundleUrl) {
                $parsedUri = $null
                if (-not [System.Uri]::TryCreate($BundleUrl.Trim(), [System.UriKind]::Absolute, [ref]$parsedUri) -or ($parsedUri.Scheme -ne 'http' -and $parsedUri.Scheme -ne 'https')) {
                    throw "BundleUrl must be an absolute http or https URL: $BundleUrl"
                }
                $zipUri = $BundleUrl.Trim()
                $sidecarUri = "$zipUri.sha256"
                Invoke-WincontainerDownload -Uri $zipUri -OutFile $downloadZipPath
                Invoke-WincontainerDownload -Uri $sidecarUri -OutFile $downloadSidecarPath
            }
            else {
                $token = Get-WincontainerGitHubToken
                if (-not [string]::IsNullOrWhiteSpace($token)) {
                    $releaseAsset = Get-GitHubReleaseAsset -Token $token -Tag $ReleaseTag
                    $downloadHeaders = @{
                        Authorization = "Bearer $token"
                        Accept = 'application/octet-stream'
                        'X-GitHub-Api-Version' = '2022-11-28'
                        'User-Agent' = 'wincontainer-console-remote-setup'
                    }
                    Invoke-WincontainerDownload -Uri $releaseAsset.ZipUrl -OutFile $downloadZipPath -Headers $downloadHeaders
                    Invoke-WincontainerDownload -Uri $releaseAsset.SidecarUrl -OutFile $downloadSidecarPath -Headers $downloadHeaders
                }
                else {
                    if ([string]::IsNullOrWhiteSpace($ReleaseTag)) {
                        $baseDownloadUrl = "https://github.com/$repoSlug/releases/latest/download"
                    }
                    else {
                        $baseDownloadUrl = "https://github.com/$repoSlug/releases/download/$([System.Uri]::EscapeDataString($ReleaseTag.Trim()))"
                    }
                    $zipUri = "$baseDownloadUrl/$assetZipName"
                    $sidecarUri = "$baseDownloadUrl/$assetSidecarName"
                    Invoke-WincontainerDownload -Uri $zipUri -OutFile $downloadZipPath -FriendlyFailure
                    Invoke-WincontainerDownload -Uri $sidecarUri -OutFile $downloadSidecarPath -FriendlyFailure
                }
            }
            $packageZipPath = $downloadZipPath
        }

        if ($hasBundlePath) {
            if ($null -ne $localSidecarPath) {
                Assert-WincontainerSha256 -FilePath $packageZipPath -SidecarPath $localSidecarPath
            }
        }
        else {
            Assert-WincontainerSha256 -FilePath $packageZipPath -SidecarPath $downloadSidecarPath
        }

        if (-not $DryRun) {
            if ($hasBundlePath) {
                Write-Host "Using setup package: $packageZipPath"
            }
            else {
                $releaseDescription = if ([string]::IsNullOrWhiteSpace($ReleaseTag)) { 'latest release' } else { $ReleaseTag.Trim() }
                Write-Host "Downloaded Wincontainer Console remote setup ($releaseDescription)."
            }
            Write-Host 'Verified SHA-256 checksum.'
            Write-Host 'Extracting and starting the one-click installer ...'
        }

        $extractRoot = Join-Path $tempRoot 'extract'
        New-Item -ItemType Directory -Force -Path $extractRoot | Out-Null
        Expand-Archive -LiteralPath $packageZipPath -DestinationPath $extractRoot -Force

        $remoteScript = Join-Path $extractRoot 'scripts\install-remote.ps1'
        if (-not (Test-Path -LiteralPath $remoteScript -PathType Leaf)) {
            $foundRemoteScripts = @(Get-ChildItem -LiteralPath $extractRoot -Recurse -File -Filter 'install-remote.ps1' | Where-Object { $_.Directory.Name -eq 'scripts' } | Select-Object -First 1)
            if ($foundRemoteScripts.Count -eq 0) {
                throw 'The setup package is missing scripts\install-remote.ps1. Download the package again.'
            }
            $remoteScript = $foundRemoteScripts[0].FullName
        }

        Get-ChildItem -LiteralPath $extractRoot -Recurse -File | Unblock-File -ErrorAction SilentlyContinue

        $powerShellPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $childArguments = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $remoteScript)
        if (-not [string]::IsNullOrWhiteSpace($ConsoleIp)) {
            $childArguments += @('-ConsoleIp', $ConsoleIp)
        }
        if ($SkipFirewall) {
            $childArguments += '-SkipFirewall'
        }
        if ($NoPair) {
            $childArguments += '-NoPair'
        }
        if ($DryRun) {
            $childArguments += '-DryRun'
        }

        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $powerShellPath
        $psi.UseShellExecute = $false
        $psi.Arguments = (@($childArguments | ForEach-Object { ConvertTo-WincontainerProcessArgument $_ }) -join ' ')

        $process = New-Object System.Diagnostics.Process
        $process.StartInfo = $psi
        [void]$process.Start()
        $process.WaitForExit()
        $exitCode = $process.ExitCode
        if ($exitCode -ne 0) {
            throw "The remote setup installer failed with exit code $exitCode."
        }
    }
    finally {
        if (Test-Path -LiteralPath $tempRoot) {
            Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
