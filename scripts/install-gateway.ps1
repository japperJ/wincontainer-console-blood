[CmdletBinding()]
param(
    [string]$SourcePath,
    [string]$InstallDirectory,
    [string]$StateDirectory,
    [string]$TaskName,
    [switch]$NoStart,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

. (Join-Path $PSScriptRoot 'install-common.ps1')

try {
    Install-WincontainerMode -Mode 'gateway' -ScriptDirectory $PSScriptRoot -SourcePath $SourcePath -InstallDirectory $InstallDirectory -StateDirectory $StateDirectory -TaskName $TaskName -NoStart:$NoStart -DryRun:$DryRun
}
catch {
    [Console]::Error.WriteLine("ERROR: $($_.Exception.Message)")
    exit 1
}
exit 0
