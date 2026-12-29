using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using WincontainerConsole.Core;

namespace WincontainerConsole.Updates;

internal sealed record UpdateApplyRequest(
    string TargetPath,
    string SourcePath,
    string Sha256Hex,
    int OldProcessId,
    string Version,
    string TaskName,
    string? StateDirectory);

internal sealed record UpdateApplyResult(
    bool Success,
    string Status,
    bool Applied,
    bool Restarted,
    string? Code,
    string Message,
    string Version,
    string TargetPath,
    string? RestartMethod);

internal static class UpdateApplyCodes
{
    public const string HelperHashMismatch = "helper-hash-mismatch";
    public const string SourceMissing = "source-missing";
    public const string SourceHashMismatch = "source-hash-mismatch";
    public const string TargetMissing = "target-missing";
    public const string OldProcessTimeout = "old-process-timeout";
    public const string BackupFailed = "backup-failed";
    public const string CopyFailed = "copy-failed";
    public const string TargetHashMismatch = "target-hash-mismatch";
    public const string RollbackFailed = "rollback-failed";
    public const string RestartFailed = "restart-failed";
    public const string UpdateFailed = "update-failed";
}

internal interface IUpdateApplySystem
{
    string? GetCurrentProcessPath();

    bool FileExists(string path);

    Task<string> ComputeFileSha256Async(string path, CancellationToken cancellationToken);

    Task<bool> WaitForProcessExitAsync(int processId, TimeSpan timeout, CancellationToken cancellationToken);

    void MoveFile(string sourcePath, string destinationPath, bool overwrite);

    void CopyFile(string sourcePath, string destinationPath, bool overwrite);

    void DeleteFile(string path);

    void DeleteDirectoryIfEmpty(string path);

    Task<bool> RunScheduledTaskAsync(string taskName, CancellationToken cancellationToken);

    Task<bool> StartDetachedAgentAsync(string executablePath, string? stateDirectory, CancellationToken cancellationToken);
}

internal sealed class SystemUpdateApplySystem : IUpdateApplySystem
{
    private const int ScheduledTaskTimeoutMilliseconds = 15_000;

    public string? GetCurrentProcessPath() => Environment.ProcessPath;

    public bool FileExists(string path) => File.Exists(path);

    public async Task<string> ComputeFileSha256Async(string path, CancellationToken cancellationToken)
    {
        await using var stream = new FileStream(
            path,
            FileMode.Open,
            FileAccess.Read,
            FileShare.ReadWrite | FileShare.Delete,
            bufferSize: 81920,
            FileOptions.Asynchronous | FileOptions.SequentialScan);
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = new byte[81920];
        while (true)
        {
            var read = await stream.ReadAsync(buffer, cancellationToken);
            if (read == 0)
            {
                break;
            }

            hash.AppendData(buffer, 0, read);
        }

        return Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
    }

    public async Task<bool> WaitForProcessExitAsync(int processId, TimeSpan timeout, CancellationToken cancellationToken)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (true)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!IsHostProcessRunning(processId))
            {
                return true;
            }

            var remaining = deadline - DateTime.UtcNow;
            if (remaining <= TimeSpan.Zero)
            {
                return false;
            }

            await Task.Delay(
                remaining < TimeSpan.FromMilliseconds(100) ? remaining : TimeSpan.FromMilliseconds(100),
                cancellationToken);
        }
    }

    public void MoveFile(string sourcePath, string destinationPath, bool overwrite)
    {
        File.Move(sourcePath, destinationPath, overwrite);
    }

    public void CopyFile(string sourcePath, string destinationPath, bool overwrite)
    {
        File.Copy(sourcePath, destinationPath, overwrite);
    }

    public void DeleteFile(string path)
    {
        if (File.Exists(path))
        {
            File.Delete(path);
        }
    }

    public void DeleteDirectoryIfEmpty(string path)
    {
        if (Directory.Exists(path))
        {
            Directory.Delete(path, recursive: false);
        }
    }

    public async Task<bool> RunScheduledTaskAsync(string taskName, CancellationToken cancellationToken)
    {
        var schtasksPath = Path.Combine(ResolveWindowsDirectory(), "System32", "schtasks.exe");
        try
        {
            var startInfo = new ProcessStartInfo
            {
                FileName = schtasksPath,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            startInfo.ArgumentList.Add("/Run");
            startInfo.ArgumentList.Add("/TN");
            startInfo.ArgumentList.Add(taskName);

            using var process = Process.Start(startInfo);
            if (process is null)
            {
                return false;
            }

            var standardOutput = process.StandardOutput.ReadToEndAsync(cancellationToken);
            var standardError = process.StandardError.ReadToEndAsync(cancellationToken);
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeout.CancelAfter(ScheduledTaskTimeoutMilliseconds);
            try
            {
                await process.WaitForExitAsync(timeout.Token);
            }
            catch (OperationCanceledException)
            {
                try
                {
                    if (!process.HasExited)
                    {
                        process.Kill(entireProcessTree: true);
                    }
                }
                catch (Exception)
                {
                }

                return false;
            }

            try
            {
                await Task.WhenAll(standardOutput, standardError);
            }
            catch (Exception)
            {
            }

            return process.ExitCode == 0;
        }
        catch (Exception exception) when (exception is Win32Exception or InvalidOperationException or IOException or UnauthorizedAccessException or PlatformNotSupportedException)
        {
            return false;
        }
    }

    public Task<bool> StartDetachedAgentAsync(
        string executablePath,
        string? stateDirectory,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        try
        {
            var startInfo = new ProcessStartInfo
            {
                FileName = executablePath,
                WorkingDirectory = Path.GetDirectoryName(executablePath) ?? string.Empty,
                UseShellExecute = false,
                CreateNoWindow = true,
                ArgumentList = { "agent", "run" }
            };
            if (!string.IsNullOrWhiteSpace(stateDirectory))
            {
                startInfo.ArgumentList.Add("--state-dir");
                startInfo.ArgumentList.Add(stateDirectory);
            }

            using var process = Process.Start(startInfo);
            return Task.FromResult(process is not null);
        }
        catch (Exception exception) when (exception is Win32Exception or InvalidOperationException or IOException or UnauthorizedAccessException or PlatformNotSupportedException)
        {
            return Task.FromResult(false);
        }
    }

    private static bool IsHostProcessRunning(int processId)
    {
        try
        {
            using var process = Process.GetProcessById(processId);
            if (process.HasExited)
            {
                return false;
            }

            var name = process.ProcessName;
            var expectedName = Path.GetFileNameWithoutExtension(ReleaseProtocol.HostExecutableName);
            return string.Equals(name, expectedName, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(name, ReleaseProtocol.HostExecutableName, StringComparison.OrdinalIgnoreCase);
        }
        catch (ArgumentException)
        {
            return false;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
        catch (Win32Exception)
        {
            return true;
        }
        catch (NotSupportedException)
        {
            return true;
        }
    }

    private static string ResolveWindowsDirectory()
    {
        var systemRoot = Environment.GetEnvironmentVariable("SystemRoot");
        if (!string.IsNullOrWhiteSpace(systemRoot))
        {
            return systemRoot!;
        }

        var windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        return string.IsNullOrWhiteSpace(windows) ? @"C:\Windows" : windows;
    }
}

internal static class UpdateApplyCli
{
    private static readonly string[] AllowedOptions =
    [
        "--target",
        "--source",
        "--sha256",
        "--pid",
        "--version",
        "--task-name",
        "--state-dir"
    ];

    public static bool TryParse(
        IReadOnlyList<string> args,
        out UpdateApplyRequest? request,
        out string? error)
    {
        request = null;
        error = null;
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        var index = 0;
        while (index < args.Count)
        {
            var option = args[index++];
            if (!AllowedOptions.Contains(option, StringComparer.Ordinal))
            {
                error = $"Unknown option '{option}' for 'update apply'.";
                return false;
            }

            if (index >= args.Count)
            {
                error = $"Missing value for option '{option}'.";
                return false;
            }

            if (values.ContainsKey(option))
            {
                error = $"Duplicate option '{option}'.";
                return false;
            }

            values[option] = args[index++];
        }

        foreach (var required in new[] { "--target", "--source", "--sha256", "--pid", "--version" })
        {
            if (!values.ContainsKey(required))
            {
                error = $"Missing required option '{required}' for 'update apply'.";
                return false;
            }
        }

        if (!TryNormalizeAbsolutePath(values["--target"], "--target", out var targetPath, out error))
        {
            return false;
        }

        if (!string.Equals(
                Path.GetFileName(targetPath),
                ReleaseProtocol.HostExecutableName,
                StringComparison.OrdinalIgnoreCase))
        {
            error = $"The --target path must name '{ReleaseProtocol.HostExecutableName}'.";
            return false;
        }

        if (!TryNormalizeAbsolutePath(values["--source"], "--source", out var sourcePath, out error))
        {
            return false;
        }

        if (string.Equals(targetPath, sourcePath, StringComparison.OrdinalIgnoreCase))
        {
            error = "The --source and --target paths must be different.";
            return false;
        }

        if (!ReleaseProtocol.TryNormalizeSha256Hex(values["--sha256"], out var sha256Hex))
        {
            error = "The --sha256 value must be a 64-character hexadecimal SHA-256 digest.";
            return false;
        }

        if (!int.TryParse(values["--pid"], NumberStyles.None, CultureInfo.InvariantCulture, out var processId) ||
            processId <= 0)
        {
            error = "The --pid value must be a positive integer.";
            return false;
        }

        if (!ReleaseProtocol.TryParseNormalizedVersion(values["--version"], out var version))
        {
            error = "The --version value must be a semantic version such as 1.2.3.";
            return false;
        }

        var taskName = ReleaseProtocol.DefaultAgentTaskName;
        if (values.TryGetValue("--task-name", out var taskNameValue))
        {
            taskName = taskNameValue.Trim();
            if (taskName.Length is 0 or > 256 || taskName.Any(char.IsControl) || taskNameValue.Any(char.IsControl))
            {
                error = "The --task-name value is invalid.";
                return false;
            }
        }

        string? stateDirectory = null;
        if (values.TryGetValue("--state-dir", out var stateDirectoryValue))
        {
            if (!TryNormalizeAbsolutePath(stateDirectoryValue, "--state-dir", out stateDirectory, out error))
            {
                return false;
            }
        }

        request = new UpdateApplyRequest(
            targetPath,
            sourcePath,
            sha256Hex,
            processId,
            version,
            taskName,
            stateDirectory);
        return true;
    }

    private static bool TryNormalizeAbsolutePath(
        string value,
        string option,
        out string fullPath,
        out string? error)
    {
        fullPath = string.Empty;
        error = null;
        if (string.IsNullOrWhiteSpace(value) || value.Any(char.IsControl))
        {
            error = $"The {option} value is invalid.";
            return false;
        }

        try
        {
            if (!Path.IsPathFullyQualified(value))
            {
                error = $"The {option} value must be a fully qualified path.";
                return false;
            }

            fullPath = Path.GetFullPath(value);
            return true;
        }
        catch (Exception exception) when (exception is ArgumentException or NotSupportedException or PathTooLongException)
        {
            error = $"The {option} value is not a valid path.";
            return false;
        }
    }
}

internal sealed class UpdateApplyService
{
    private readonly IUpdateApplySystem _system;
    private readonly TimeSpan _processExitTimeout;

    public UpdateApplyService(IUpdateApplySystem system, TimeSpan? processExitTimeout = null)
    {
        _system = system;
        _processExitTimeout = processExitTimeout ?? TimeSpan.FromSeconds(30);
    }

    public async Task<UpdateApplyResult> ApplyAsync(UpdateApplyRequest request, CancellationToken cancellationToken)
    {
        if (!ReleaseProtocol.IsLowerSha256Hex(request.Sha256Hex) ||
            !ReleaseProtocol.TryParseNormalizedVersion(request.Version, out var version) ||
            string.Equals(request.TargetPath, request.SourcePath, StringComparison.OrdinalIgnoreCase))
        {
            return Failure(
                UpdateApplyCodes.UpdateFailed,
                "The update request is invalid.",
                request.Version,
                request.TargetPath);
        }

        var helperPath = _system.GetCurrentProcessPath();
        if (string.IsNullOrWhiteSpace(helperPath) ||
            !Path.IsPathFullyQualified(helperPath))
        {
            return Failure(
                UpdateApplyCodes.HelperHashMismatch,
                "The update helper executable could not be verified.",
                version,
                request.TargetPath);
        }

        string helperHash;
        try
        {
            helperHash = (await _system.ComputeFileSha256Async(helperPath, cancellationToken)).ToLowerInvariant();
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException)
        {
            return Failure(
                UpdateApplyCodes.HelperHashMismatch,
                "The update helper executable could not be verified.",
                version,
                request.TargetPath);
        }

        if (!ReleaseProtocol.IsLowerSha256Hex(helperHash) ||
            !ReleaseProtocol.Sha256HexEquals(helperHash, request.Sha256Hex))
        {
            return Failure(
                UpdateApplyCodes.HelperHashMismatch,
                "The update helper executable did not match the expected SHA-256 digest.",
                version,
                request.TargetPath);
        }

        if (!_system.FileExists(request.SourcePath))
        {
            return Failure(
                UpdateApplyCodes.SourceMissing,
                "The staged update executable was not found.",
                version,
                request.TargetPath);
        }

        if (!string.Equals(helperPath, request.SourcePath, StringComparison.OrdinalIgnoreCase))
        {
            string sourceHash;
            try
            {
                sourceHash = (await _system.ComputeFileSha256Async(request.SourcePath, cancellationToken)).ToLowerInvariant();
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException)
            {
                return Failure(
                    UpdateApplyCodes.SourceMissing,
                    "The staged update executable could not be read.",
                    version,
                    request.TargetPath);
            }

            if (!ReleaseProtocol.IsLowerSha256Hex(sourceHash) ||
                !ReleaseProtocol.Sha256HexEquals(sourceHash, request.Sha256Hex))
            {
                return Failure(
                    UpdateApplyCodes.SourceHashMismatch,
                    "The staged update executable did not match the expected SHA-256 digest.",
                    version,
                    request.TargetPath);
            }
        }

        var backupPath = request.TargetPath + ".update-backup";
        if (!_system.FileExists(request.TargetPath) && _system.FileExists(backupPath))
        {
            try
            {
                _system.MoveFile(backupPath, request.TargetPath, overwrite: false);
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException)
            {
                return Failure(
                    UpdateApplyCodes.RollbackFailed,
                    "A previous update left the installed executable missing and its backup could not be restored.",
                    version,
                    request.TargetPath);
            }
        }

        if (!_system.FileExists(request.TargetPath))
        {
            return Failure(
                UpdateApplyCodes.TargetMissing,
                "The installed Agent executable was not found.",
                version,
                request.TargetPath);
        }

        bool exited;
        try
        {
            exited = await _system.WaitForProcessExitAsync(request.OldProcessId, _processExitTimeout, cancellationToken);
        }
        catch (OperationCanceledException)
        {
            return Failure(
                UpdateApplyCodes.OldProcessTimeout,
                "The update was cancelled while waiting for the running Agent to exit; the installed executable was not changed.",
                version,
                request.TargetPath);
        }
        catch (Exception exception) when (exception is IOException or InvalidOperationException or UnauthorizedAccessException or NotSupportedException)
        {
            return Failure(
                UpdateApplyCodes.UpdateFailed,
                "The running Agent process could not be checked; the installed executable was not changed.",
                version,
                request.TargetPath);
        }

        if (!exited)
        {
            return Failure(
                UpdateApplyCodes.OldProcessTimeout,
                "The running Agent did not exit in time; the installed executable was not changed.",
                version,
                request.TargetPath);
        }

        try
        {
            if (_system.FileExists(backupPath))
            {
                _system.DeleteFile(backupPath);
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            return Failure(
                UpdateApplyCodes.BackupFailed,
                "A stale update backup could not be removed; the installed executable was not changed.",
                version,
                request.TargetPath);
        }

        if (!_system.FileExists(request.TargetPath))
        {
            return Failure(
                UpdateApplyCodes.TargetMissing,
                "The installed Agent executable was not found.",
                version,
                request.TargetPath);
        }

        try
        {
            _system.MoveFile(request.TargetPath, backupPath, overwrite: false);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException)
        {
            return Failure(
                UpdateApplyCodes.BackupFailed,
                "The installed Agent executable could not be backed up; it was left unchanged.",
                version,
                request.TargetPath);
        }

        try
        {
            _system.CopyFile(request.SourcePath, request.TargetPath, overwrite: false);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException)
        {
            return RollBack(
                backupPath,
                request,
                version,
                UpdateApplyCodes.CopyFailed,
                "The new Agent executable could not be copied into place.");
        }

        string targetHash;
        try
        {
            targetHash = (await _system.ComputeFileSha256Async(request.TargetPath, cancellationToken)).ToLowerInvariant();
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException or OperationCanceledException)
        {
            return RollBack(
                backupPath,
                request,
                version,
                UpdateApplyCodes.TargetHashMismatch,
                "The new Agent executable could not be verified after copying.");
        }

        if (!ReleaseProtocol.IsLowerSha256Hex(targetHash) ||
            !ReleaseProtocol.Sha256HexEquals(targetHash, request.Sha256Hex))
        {
            return RollBack(
                backupPath,
                request,
                version,
                UpdateApplyCodes.TargetHashMismatch,
                "The new Agent executable did not match the expected SHA-256 digest after copying.");
        }

        TryDeleteFile(backupPath);

        var restartedByTask = false;
        try
        {
            restartedByTask = await _system.RunScheduledTaskAsync(request.TaskName, cancellationToken);
        }
        catch (Exception exception) when (exception is IOException or InvalidOperationException or UnauthorizedAccessException or Win32Exception)
        {
            restartedByTask = false;
        }

        string? restartMethod = null;
        var restarted = false;
        if (restartedByTask)
        {
            restarted = true;
            restartMethod = "scheduled-task";
        }
        else
        {
            try
            {
                restarted = await _system.StartDetachedAgentAsync(request.TargetPath, request.StateDirectory, cancellationToken);
            }
            catch (Exception exception) when (exception is IOException or InvalidOperationException or UnauthorizedAccessException or Win32Exception)
            {
                restarted = false;
            }

            if (restarted)
            {
                restartMethod = "process-fallback";
            }
        }

        CleanupStagedSource(request);

        if (!restarted)
        {
            return new UpdateApplyResult(
                false,
                "failed",
                true,
                false,
                UpdateApplyCodes.RestartFailed,
                "The update was applied, but the Agent could not be restarted by the scheduled task or directly.",
                version,
                request.TargetPath,
                null);
        }

        var message = string.Equals(restartMethod, "scheduled-task", StringComparison.Ordinal)
            ? $"Updated to version {version} and restarted the Agent through the scheduled task."
            : $"Updated to version {version}. The scheduled task could not be started, so the Agent was launched directly.";
        return new UpdateApplyResult(
            true,
            "applied",
            true,
            true,
            null,
            message,
            version,
            request.TargetPath,
            restartMethod);
    }

    private UpdateApplyResult RollBack(
        string backupPath,
        UpdateApplyRequest request,
        string version,
        string failureCode,
        string failureMessage)
    {
        string? rollbackError = null;
        try
        {
            if (_system.FileExists(request.TargetPath))
            {
                _system.DeleteFile(request.TargetPath);
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException)
        {
            rollbackError = "The partially written executable could not be removed.";
        }

        try
        {
            if (_system.FileExists(backupPath))
            {
                _system.MoveFile(backupPath, request.TargetPath, overwrite: true);
            }
            else if (rollbackError is null)
            {
                rollbackError = "The previous executable backup was not found.";
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException)
        {
            rollbackError = "The previous executable backup could not be restored.";
        }

        if (rollbackError is not null)
        {
            return Failure(
                UpdateApplyCodes.RollbackFailed,
                $"{failureMessage} {rollbackError} The backup remains at '{backupPath}'.",
                version,
                request.TargetPath);
        }

        return Failure(
            failureCode,
            $"{failureMessage} The previous executable was restored.",
            version,
            request.TargetPath);
    }

    private void CleanupStagedSource(UpdateApplyRequest request)
    {
        if (string.IsNullOrWhiteSpace(request.StateDirectory))
        {
            return;
        }

        try
        {
            var updatesDirectory = Path.Combine(request.StateDirectory, "updates");
            var sourceDirectory = Path.GetDirectoryName(request.SourcePath);
            if (string.IsNullOrEmpty(sourceDirectory) ||
                !sourceDirectory.StartsWith(updatesDirectory + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) ||
                !Path.GetFileName(sourceDirectory).StartsWith("staged-", StringComparison.OrdinalIgnoreCase))
            {
                return;
            }

            TryDeleteFile(request.SourcePath);
            try
            {
                _system.DeleteDirectoryIfEmpty(sourceDirectory);
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
            {
            }
        }
        catch (Exception exception) when (exception is ArgumentException or IOException or UnauthorizedAccessException or NotSupportedException)
        {
        }
    }

    private void TryDeleteFile(string path)
    {
        try
        {
            if (_system.FileExists(path))
            {
                _system.DeleteFile(path);
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException)
        {
        }
    }

    private static UpdateApplyResult Failure(string code, string message, string version, string targetPath)
    {
        return new UpdateApplyResult(false, "failed", false, false, code, message, version, targetPath, null);
    }
}
