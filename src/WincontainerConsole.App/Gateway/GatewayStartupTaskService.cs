using System.Diagnostics;
using System.Globalization;
using System.Security;
using System.Security.Principal;
using System.Text;
using WincontainerConsole.Core;

namespace WincontainerConsole.Gateway;

internal sealed class GatewayStartupTaskException : Exception
{
    public GatewayStartupTaskException(string message)
        : base(message)
    {
    }

    public GatewayStartupTaskException(string message, Exception innerException)
        : base(message, innerException)
    {
    }
}

internal sealed record GatewayStartupTaskProcessResult(int ExitCode, string StandardOutput, string StandardError);

internal interface IGatewayStartupTaskProcessRunner
{
    GatewayStartupTaskProcessResult Run(string fileName, IReadOnlyList<string> arguments);
}

internal sealed class SystemGatewayStartupTaskProcessRunner : IGatewayStartupTaskProcessRunner
{
    private const int TimeoutMilliseconds = 30_000;

    public GatewayStartupTaskProcessResult Run(string fileName, IReadOnlyList<string> arguments)
    {
        var startInfo = new ProcessStartInfo
        {
            FileName = fileName,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        foreach (var argument in arguments)
        {
            startInfo.ArgumentList.Add(argument);
        }

        using var process = Process.Start(startInfo)
            ?? throw new GatewayStartupTaskException($"Could not start '{fileName}'.");
        var standardOutput = process.StandardOutput.ReadToEndAsync();
        var standardError = process.StandardError.ReadToEndAsync();
        if (!process.WaitForExit(TimeoutMilliseconds))
        {
            try
            {
                process.Kill(entireProcessTree: true);
            }
            catch (Exception)
            {
                // Best effort cleanup; the timeout error is reported below.
            }

            throw new GatewayStartupTaskException(
                $"'{Path.GetFileName(fileName)}' did not finish within {TimeoutMilliseconds / 1000} seconds.");
        }

        process.WaitForExit();
        return new GatewayStartupTaskProcessResult(
            process.ExitCode,
            standardOutput.GetAwaiter().GetResult(),
            standardError.GetAwaiter().GetResult());
    }
}

internal sealed record GatewayStartupTaskOptions(
    string? ExecutablePath = null,
    string? Account = null,
    string? PowerShellPath = null,
    string? SchtasksPath = null);

internal sealed class GatewayStartupTaskService
{
    public const string TaskName = "Wincontainer Console Gateway";
    public const string RunnerFileName = "run-console-gateway.ps1";
    public const string HostExecutableName = "wincontainer-console-host.exe";
    public const string TaskDescription = "Runs the Wincontainer Console Gateway in the signed-in user session.";

    private readonly string _stateDirectory;
    private readonly GatewayStartupTaskOptions _options;
    private readonly IGatewayStartupTaskProcessRunner _processRunner;

    public GatewayStartupTaskService(
        string stateDirectory,
        GatewayStartupTaskOptions? options = null,
        IGatewayStartupTaskProcessRunner? processRunner = null)
    {
        if (string.IsNullOrWhiteSpace(stateDirectory))
        {
            throw new GatewayStartupTaskException("The Gateway state directory is required to manage the startup task.");
        }

        if (ContainsControlCharacters(stateDirectory))
        {
            throw new GatewayStartupTaskException("The Gateway state directory contains invalid characters.");
        }

        try
        {
            _stateDirectory = Path.GetFullPath(stateDirectory);
        }
        catch (Exception exception) when (exception is ArgumentException or NotSupportedException or PathTooLongException)
        {
            throw new GatewayStartupTaskException("The Gateway state directory is not a valid path.", exception);
        }

        _options = options ?? new GatewayStartupTaskOptions();
        _processRunner = processRunner ?? new SystemGatewayStartupTaskProcessRunner();
        RunnerPath = Path.Combine(_stateDirectory, RunnerFileName);
    }

    public string RunnerPath { get; }

    public GatewayStartupTaskStatus GetStatus()
    {
        string? executablePath = null;
        var executableExists = false;
        try
        {
            executablePath = ResolveExecutablePath();
            executableExists = executablePath is not null && File.Exists(executablePath);
        }
        catch (GatewayStartupTaskException)
        {
            executablePath = null;
        }

        var runnerExists = File.Exists(RunnerPath);
        try
        {
            var result = _processRunner.Run(
                ResolveSchtasksPath(),
                ["/Query", "/TN", TaskName]);
            if (result.ExitCode == 0)
            {
                return new GatewayStartupTaskStatus(
                    true,
                    GatewayProtocol.StartupTaskStateInstalled,
                    TaskName,
                    $"The Gateway startup task '{TaskName}' is installed and starts the Gateway automatically at sign-in. The currently running Gateway keeps running until then.",
                    executablePath,
                    executableExists,
                    RunnerPath,
                    runnerExists);
            }

            return new GatewayStartupTaskStatus(
                false,
                GatewayProtocol.StartupTaskStateNotInstalled,
                TaskName,
                $"The Gateway startup task '{TaskName}' is not installed. Installing it registers the Gateway to start at sign-in for this user; it does not start a second Gateway or interrupt the currently running Gateway.",
                executablePath,
                executableExists,
                RunnerPath,
                runnerExists);
        }
        catch (Exception exception)
        {
            return new GatewayStartupTaskStatus(
                null,
                GatewayProtocol.StartupTaskStateUnknown,
                TaskName,
                $"The Gateway startup task status could not be determined: {SanitizeDetail(exception.Message)}",
                executablePath,
                executableExists,
                RunnerPath,
                runnerExists);
        }
    }

    public GatewayStartupTaskStatus Install()
    {
        var executablePath = ResolveExecutablePath()
            ?? throw new GatewayStartupTaskException(
                $"The running Gateway executable '{HostExecutableName}' could not be located.");
        if (!string.Equals(Path.GetFileName(executablePath), HostExecutableName, StringComparison.OrdinalIgnoreCase))
        {
            throw new GatewayStartupTaskException(
                $"The Gateway startup task requires the host executable '{HostExecutableName}'.");
        }

        if (!File.Exists(executablePath))
        {
            throw new GatewayStartupTaskException(
                $"The Gateway executable '{executablePath}' does not exist.");
        }

        var account = ResolveAccount();
        var runnerContent = BuildRunnerContent(executablePath, _stateDirectory);
        var taskXml = BuildTaskXml(
            TaskDescription,
            account,
            ResolvePowerShellPath(),
            $"-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{RunnerPath}\"",
            Path.GetDirectoryName(executablePath)!);

        try
        {
            Directory.CreateDirectory(_stateDirectory);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException)
        {
            throw new GatewayStartupTaskException(
                $"Could not create the Gateway state directory '{_stateDirectory}'.",
                exception);
        }

        WriteRunnerFile(runnerContent);
        var xmlPath = Path.Combine(_stateDirectory, $"gateway-startup-task-{Guid.NewGuid():N}.xml");
        try
        {
            try
            {
                File.WriteAllText(xmlPath, taskXml, new UnicodeEncoding(bigEndian: false, byteOrderMark: true));
            }
            catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException)
            {
                throw new GatewayStartupTaskException("Could not write the Gateway startup task definition.", exception);
            }

            GatewayStartupTaskProcessResult result;
            try
            {
                result = _processRunner.Run(
                    ResolveSchtasksPath(),
                    ["/Create", "/XML", xmlPath, "/TN", TaskName, "/F"]);
            }
            catch (Exception exception) when (exception is not GatewayStartupTaskException)
            {
                throw new GatewayStartupTaskException(
                    $"Could not run schtasks.exe to install the Gateway startup task: {SanitizeDetail(exception.Message)}",
                    exception);
            }
            catch (GatewayStartupTaskException exception)
            {
                throw new GatewayStartupTaskException(
                    $"Could not install the Gateway startup task: {SanitizeDetail(exception.Message)}",
                    exception);
            }

            if (result.ExitCode != 0)
            {
                var detail = FirstNonEmpty(result.StandardError, result.StandardOutput);
                throw new GatewayStartupTaskException(
                    detail.Length > 0
                        ? $"Could not install the Gateway startup task: {SanitizeDetail(detail)}"
                        : $"Could not install the Gateway startup task (schtasks exited with code {result.ExitCode}).");
            }
        }
        finally
        {
            TryDeleteFile(xmlPath);
        }

        return new GatewayStartupTaskStatus(
            true,
            GatewayProtocol.StartupTaskStateInstalled,
            TaskName,
            $"Installed the Gateway startup task '{TaskName}'. It will start the Gateway automatically at sign-in. The currently running Gateway keeps running until then, and no second Gateway was started.",
            executablePath,
            true,
            RunnerPath,
            File.Exists(RunnerPath));
    }

    internal static string BuildRunnerContent(string executablePath, string stateDirectory)
    {
        ValidatePathValue(executablePath, "Gateway executable path");
        ValidatePathValue(stateDirectory, "Gateway state directory");
        var lines = new[]
        {
            "$ErrorActionPreference = 'Stop'",
            $"$exe = '{EscapePowerShellSingleQuoted(executablePath)}'",
            $"$arguments = @('gateway', 'run', '--state-dir', '{EscapePowerShellSingleQuoted(stateDirectory)}')",
            "& $exe @arguments",
            "exit $LASTEXITCODE"
        };
        return string.Join("\r\n", lines) + "\r\n";
    }

    internal static string BuildTaskXml(
        string description,
        string account,
        string command,
        string arguments,
        string workingDirectory)
    {
        var template = """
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
""";
        var escapedAccount = EscapeXml(account);
        return string.Format(
            CultureInfo.InvariantCulture,
            template,
            EscapeXml(description),
            escapedAccount,
            EscapeXml(command),
            EscapeXml(arguments),
            EscapeXml(workingDirectory));
    }

    private void WriteRunnerFile(string runnerContent)
    {
        var tempRunner = $"{RunnerPath}.tmp-{Guid.NewGuid():N}";
        try
        {
            File.WriteAllText(tempRunner, runnerContent, new UTF8Encoding(encoderShouldEmitUTF8Identifier: true));
            File.Move(tempRunner, RunnerPath, overwrite: true);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException)
        {
            throw new GatewayStartupTaskException(
                $"Could not write the Gateway startup runner '{RunnerPath}'.",
                exception);
        }
        finally
        {
            TryDeleteFile(tempRunner);
        }
    }

    private string? ResolveExecutablePath()
    {
        if (!string.IsNullOrWhiteSpace(_options.ExecutablePath))
        {
            ValidatePathValue(_options.ExecutablePath!, "Gateway executable path");
            try
            {
                return Path.GetFullPath(_options.ExecutablePath!);
            }
            catch (Exception exception) when (exception is ArgumentException or NotSupportedException or PathTooLongException)
            {
                throw new GatewayStartupTaskException("The Gateway executable path is not a valid path.", exception);
            }
        }

        var processPath = Environment.ProcessPath;
        if (!string.IsNullOrWhiteSpace(processPath) &&
            string.Equals(Path.GetFileName(processPath), HostExecutableName, StringComparison.OrdinalIgnoreCase))
        {
            return Path.GetFullPath(processPath!);
        }

        var candidate = Path.Combine(AppContext.BaseDirectory, HostExecutableName);
        return File.Exists(candidate) ? Path.GetFullPath(candidate) : null;
    }

    private string ResolveAccount()
    {
        if (!string.IsNullOrWhiteSpace(_options.Account))
        {
            return ValidateAccount(_options.Account!);
        }

        var name = WindowsIdentity.GetCurrent().Name;
        return ValidateAccount(name);
    }

    private static string ValidateAccount(string account)
    {
        var trimmed = account.Trim();
        if (trimmed.Length == 0 || ContainsControlCharacters(trimmed))
        {
            throw new GatewayStartupTaskException("The current Windows account could not be resolved for the startup task.");
        }

        if (trimmed == "S-1-5-18" ||
            trimmed.EndsWith("\\SYSTEM", StringComparison.OrdinalIgnoreCase) ||
            trimmed.EndsWith("\\LocalSystem", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(trimmed, "SYSTEM", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(trimmed, "LocalSystem", StringComparison.OrdinalIgnoreCase))
        {
            throw new GatewayStartupTaskException(
                "The Gateway startup task must run as the signed-in interactive Windows user, not as LocalSystem or SYSTEM.");
        }

        return trimmed;
    }

    private string ResolvePowerShellPath()
    {
        if (!string.IsNullOrWhiteSpace(_options.PowerShellPath))
        {
            ValidatePathValue(_options.PowerShellPath!, "PowerShell path");
            return _options.PowerShellPath!;
        }

        return Path.Combine(ResolveWindowsDirectory(), "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    }

    private string ResolveSchtasksPath()
    {
        if (!string.IsNullOrWhiteSpace(_options.SchtasksPath))
        {
            ValidatePathValue(_options.SchtasksPath!, "schtasks path");
            return _options.SchtasksPath!;
        }

        return Path.Combine(ResolveWindowsDirectory(), "System32", "schtasks.exe");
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

    private static void ValidatePathValue(string value, string label)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            throw new GatewayStartupTaskException($"{label} is required.");
        }

        if (ContainsControlCharacters(value))
        {
            throw new GatewayStartupTaskException($"{label} contains invalid characters.");
        }
    }

    private static bool ContainsControlCharacters(string value)
    {
        foreach (var character in value)
        {
            if (char.IsControl(character))
            {
                return true;
            }
        }

        return false;
    }

    private static string EscapePowerShellSingleQuoted(string value) => value.Replace("'", "''", StringComparison.Ordinal);

    private static string EscapeXml(string value) => SecurityElement.Escape(value) ?? string.Empty;

    private static string FirstNonEmpty(string first, string second)
    {
        var primary = first.Trim();
        return primary.Length > 0 ? primary : second.Trim();
    }

    private static string SanitizeDetail(string? value)
    {
        var normalized = (value ?? string.Empty).Replace("\r", " ", StringComparison.Ordinal).Replace("\n", " ", StringComparison.Ordinal).Trim();
        return normalized.Length <= 500 ? normalized : normalized[..500];
    }

    private static void TryDeleteFile(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
        catch (Exception)
        {
            // Best effort cleanup of temporary startup task artifacts.
        }
    }
}
