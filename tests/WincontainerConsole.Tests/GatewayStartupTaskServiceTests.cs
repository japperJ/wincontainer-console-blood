using System.Text;
using System.Xml.Linq;
using WincontainerConsole.Core;
using WincontainerConsole.Gateway;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class GatewayStartupTaskServiceTests
{
    private const string FakeAccount = "TESTPC\\operator";

    [Fact]
    public void Runner_content_escapes_single_quotes_and_uses_gateway_run_arguments()
    {
        var content = GatewayStartupTaskService.BuildRunnerContent(
            @"C:\Users\O'Brien\bin\wincontainer-console-host.exe",
            @"C:\Users\O'Brien\state&dir's");

        Assert.Equal(
            string.Join(
                "\r\n",
                "$ErrorActionPreference = 'Stop'",
                "$exe = 'C:\\Users\\O''Brien\\bin\\wincontainer-console-host.exe'",
                "$arguments = @('gateway', 'run', '--state-dir', 'C:\\Users\\O''Brien\\state&dir''s')",
                "& $exe @arguments",
                "exit $LASTEXITCODE") + "\r\n",
            content);
        Assert.DoesNotContain("\n", content.Replace("\r\n", string.Empty, StringComparison.Ordinal), StringComparison.Ordinal);
    }

    [Fact]
    public void Task_xml_matches_per_user_sign_in_task_properties_and_escapes_values()
    {
        var xml = GatewayStartupTaskService.BuildTaskXml(
            "Description with <xml> & \"quotes\"",
            @"TESTPC\O'Brien & <user>",
            @"C:\Program Files\Win & <PowerShell>\powershell.exe",
            "-File \"C:\\State & 'Runner'\\run-console-gateway.ps1\"",
            @"C:\Program Files\Win & <Install>");

        var document = XDocument.Parse(xml);
        XNamespace ns = "http://schemas.microsoft.com/windows/2004/02/mit/task";
        Assert.Equal("1.2", document.Root!.Attribute("version")!.Value);
        Assert.Equal("Description with <xml> & \"quotes\"", document.Descendants(ns + "Description").Single().Value);

        var trigger = document.Descendants(ns + "LogonTrigger").Single();
        Assert.Equal("true", trigger.Element(ns + "Enabled")!.Value);
        Assert.Equal(@"TESTPC\O'Brien & <user>", trigger.Element(ns + "UserId")!.Value);

        var principal = document.Descendants(ns + "Principal").Single();
        Assert.Equal("Author", principal.Attribute("id")!.Value);
        Assert.Equal(@"TESTPC\O'Brien & <user>", principal.Element(ns + "UserId")!.Value);
        Assert.Equal("InteractiveToken", principal.Element(ns + "LogonType")!.Value);
        Assert.Equal("LeastPrivilege", principal.Element(ns + "RunLevel")!.Value);

        var settings = document.Descendants(ns + "Settings").Single();
        Assert.Equal("IgnoreNew", settings.Element(ns + "MultipleInstancesPolicy")!.Value);
        Assert.Equal("false", settings.Element(ns + "DisallowStartIfOnBatteries")!.Value);
        Assert.Equal("false", settings.Element(ns + "StopIfGoingOnBatteries")!.Value);
        Assert.Equal("true", settings.Element(ns + "StartWhenAvailable")!.Value);
        Assert.Equal("PT0S", settings.Element(ns + "ExecutionTimeLimit")!.Value);

        var exec = document.Descendants(ns + "Exec").Single();
        Assert.Equal(@"C:\Program Files\Win & <PowerShell>\powershell.exe", exec.Element(ns + "Command")!.Value);
        Assert.Equal("-File \"C:\\State & 'Runner'\\run-console-gateway.ps1\"", exec.Element(ns + "Arguments")!.Value);
        Assert.Equal(@"C:\Program Files\Win & <Install>", exec.Element(ns + "WorkingDirectory")!.Value);
    }

    [Fact]
    public void Status_queries_task_without_elevation_or_mutation_when_missing()
    {
        var temp = TestPaths.NewTempDirectory(nameof(Status_queries_task_without_elevation_or_mutation_when_missing));
        try
        {
            var exe = CreateHostExecutable(temp);
            var state = Path.Combine(temp, "state");
            var runner = new FakeStartupTaskProcessRunner
            {
                Handler = (_, _) => new GatewayStartupTaskProcessResult(1, string.Empty, "ERROR: The system cannot find the file specified.")
            };
            var service = CreateService(state, exe, runner);

            var status = service.GetStatus();

            Assert.False(status.Installed);
            Assert.Equal(GatewayProtocol.StartupTaskStateNotInstalled, status.State);
            Assert.Equal(GatewayStartupTaskService.TaskName, status.TaskName);
            Assert.Equal(exe, status.ExecutablePath);
            Assert.True(status.ExecutableExists);
            Assert.Equal(service.RunnerPath, status.RunnerPath);
            Assert.False(status.RunnerExists);
            Assert.Contains(status.TaskName, status.Message, StringComparison.Ordinal);
            Assert.Contains("not installed", status.Message, StringComparison.OrdinalIgnoreCase);
            Assert.Single(runner.Calls);
            Assert.Equal("/Query", runner.Calls[0].Arguments[0]);
            Assert.Equal(new[] { "/Query", "/TN", GatewayStartupTaskService.TaskName }, runner.Calls[0].Arguments);
            Assert.False(File.Exists(service.RunnerPath));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(temp);
        }
    }

    [Fact]
    public void Status_reports_installed_without_claiming_current_process_is_task_managed()
    {
        var temp = TestPaths.NewTempDirectory(nameof(Status_reports_installed_without_claiming_current_process_is_task_managed));
        try
        {
            var exe = CreateHostExecutable(temp);
            var state = Path.Combine(temp, "state");
            Directory.CreateDirectory(state);
            var runnerPath = Path.Combine(state, GatewayStartupTaskService.RunnerFileName);
            File.WriteAllText(runnerPath, "runner");
            var runner = new FakeStartupTaskProcessRunner
            {
                Handler = (_, _) => new GatewayStartupTaskProcessResult(0, "TaskName: Wincontainer Console Gateway", string.Empty)
            };
            var service = CreateService(state, exe, runner);

            var status = service.GetStatus();

            Assert.True(status.Installed);
            Assert.Equal(GatewayProtocol.StartupTaskStateInstalled, status.State);
            Assert.True(status.RunnerExists);
            Assert.True(status.ExecutableExists);
            Assert.Contains("currently running Gateway keeps running", status.Message, StringComparison.OrdinalIgnoreCase);
            Assert.Single(runner.Calls);
            Assert.Equal("/Query", runner.Calls[0].Arguments[0]);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(temp);
        }
    }

    [Fact]
    public void Status_maps_query_failure_to_unknown()
    {
        var temp = TestPaths.NewTempDirectory(nameof(Status_maps_query_failure_to_unknown));
        try
        {
            var exe = CreateHostExecutable(temp);
            var runner = new FakeStartupTaskProcessRunner
            {
                Handler = (_, _) => throw new InvalidOperationException("schtasks.exe missing")
            };
            var service = CreateService(Path.Combine(temp, "state"), exe, runner);

            var status = service.GetStatus();

            Assert.Null(status.Installed);
            Assert.Equal(GatewayProtocol.StartupTaskStateUnknown, status.State);
            Assert.Contains("could not be determined", status.Message, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("schtasks.exe missing", status.Message, StringComparison.Ordinal);
            Assert.Equal(GatewayStartupTaskService.TaskName, status.TaskName);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(temp);
        }
    }

    [Fact]
    public void Install_writes_runner_and_task_xml_and_creates_task_without_starting_it()
    {
        var temp = TestPaths.NewTempDirectory(nameof(Install_writes_runner_and_task_xml_and_creates_task_without_starting_it));
        try
        {
            var exe = CreateHostExecutable(temp);
            var state = Path.Combine(temp, "User's State & Data");
            var runner = new FakeStartupTaskProcessRunner();
            runner.Handler = (fileName, arguments) =>
            {
                if (arguments[0] == "/Query")
                {
                    return new GatewayStartupTaskProcessResult(1, string.Empty, string.Empty);
                }

                var xmlPath = arguments[2];
                var bytes = File.ReadAllBytes(xmlPath);
                runner.CapturedXmlBytes.Add(bytes);
                runner.CapturedXml.Add(Encoding.Unicode.GetString(bytes, 2, bytes.Length - 2));
                return new GatewayStartupTaskProcessResult(0, "SUCCESS", string.Empty);
            };
            var service = CreateService(state, exe, runner);

            var status = service.Install();

            Assert.True(status.Installed);
            Assert.Equal(GatewayProtocol.StartupTaskStateInstalled, status.State);
            Assert.Equal(GatewayStartupTaskService.TaskName, status.TaskName);
            Assert.Equal(exe, status.ExecutablePath);
            Assert.True(status.ExecutableExists);
            Assert.Equal(Path.Combine(state, GatewayStartupTaskService.RunnerFileName), status.RunnerPath);
            Assert.True(status.RunnerExists);
            Assert.Contains("no second Gateway was started", status.Message, StringComparison.OrdinalIgnoreCase);

            Assert.Single(runner.Calls);
            var call = runner.Calls[0];
            Assert.Equal("/Create", call.Arguments[0]);
            Assert.Equal("/XML", call.Arguments[1]);
            Assert.EndsWith(".xml", call.Arguments[2], StringComparison.OrdinalIgnoreCase);
            Assert.Equal("/TN", call.Arguments[3]);
            Assert.Equal(GatewayStartupTaskService.TaskName, call.Arguments[4]);
            Assert.Equal("/F", call.Arguments[5]);
            Assert.Equal(6, call.Arguments.Count);
            Assert.DoesNotContain(call.Arguments, argument => string.Equals(argument, "/Run", StringComparison.OrdinalIgnoreCase));
            Assert.DoesNotContain(call.Arguments, argument => string.Equals(argument, "/End", StringComparison.OrdinalIgnoreCase));
            Assert.False(File.Exists(call.Arguments[2]));

            var xmlBytes = Assert.Single(runner.CapturedXmlBytes);
            Assert.Equal(0xFF, xmlBytes[0]);
            Assert.Equal(0xFE, xmlBytes[1]);
            var xml = XDocument.Parse(runner.CapturedXml.Single());
            XNamespace ns = "http://schemas.microsoft.com/windows/2004/02/mit/task";
            Assert.Equal(FakeAccount, xml.Descendants(ns + "LogonTrigger").Single().Element(ns + "UserId")!.Value);
            var exec = xml.Descendants(ns + "Exec").Single();
            Assert.Equal(FakePowerShellPath, exec.Element(ns + "Command")!.Value);
            var expectedArguments = $"-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File \"{service.RunnerPath}\"";
            Assert.Equal(expectedArguments, exec.Element(ns + "Arguments")!.Value);
            Assert.Equal(Path.GetDirectoryName(exe), exec.Element(ns + "WorkingDirectory")!.Value);
            Assert.Contains("&amp;", runner.CapturedXml.Single(), StringComparison.Ordinal);

            var runnerBytes = File.ReadAllBytes(service.RunnerPath);
            Assert.Equal(new byte[] { 0xEF, 0xBB, 0xBF }, runnerBytes[..3]);
            var runnerContent = File.ReadAllText(service.RunnerPath);
            Assert.Contains($"$exe = '{exe.Replace("'", "''", StringComparison.Ordinal)}'", runnerContent, StringComparison.Ordinal);
            Assert.Contains(
                $"'--state-dir', '{state.Replace("'", "''", StringComparison.Ordinal)}'",
                runnerContent,
                StringComparison.Ordinal);
            Assert.Contains("'gateway', 'run'", runnerContent, StringComparison.Ordinal);
            Assert.Empty(Directory.GetFiles(state, "gateway-startup-task-*.xml"));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(temp);
        }
    }

    [Fact]
    public void Install_is_idempotent_and_replaces_existing_task_files()
    {
        var temp = TestPaths.NewTempDirectory(nameof(Install_is_idempotent_and_replaces_existing_task_files));
        try
        {
            var exe = CreateHostExecutable(temp);
            var state = Path.Combine(temp, "state");
            var runner = new FakeStartupTaskProcessRunner
            {
                Handler = (_, arguments) => new GatewayStartupTaskProcessResult(
                    arguments[0] == "/Query" ? 1 : 0,
                    string.Empty,
                    string.Empty)
            };
            var service = CreateService(state, exe, runner);

            var first = service.Install();
            var firstRunner = File.ReadAllText(service.RunnerPath);
            var second = service.Install();
            var secondRunner = File.ReadAllText(service.RunnerPath);

            Assert.True(first.Installed);
            Assert.True(second.Installed);
            Assert.Equal(firstRunner, secondRunner);
            Assert.Equal(2, runner.Calls.Count);
            Assert.All(runner.Calls, call => Assert.Equal("/Create", call.Arguments[0]));
            Assert.All(runner.Calls, call => Assert.Equal("/F", call.Arguments[^1]));
            Assert.NotEqual(runner.Calls[0].Arguments[2], runner.Calls[1].Arguments[2]);
            Assert.Single(Directory.GetFiles(state, GatewayStartupTaskService.RunnerFileName));
            Assert.Empty(Directory.GetFiles(state, "gateway-startup-task-*.xml"));
            Assert.Empty(Directory.GetFiles(state, "*.tmp-*"));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(temp);
        }
    }

    [Fact]
    public void Install_surfaces_schtasks_failure_and_cleans_up_temp_files()
    {
        var temp = TestPaths.NewTempDirectory(nameof(Install_surfaces_schtasks_failure_and_cleans_up_temp_files));
        try
        {
            var exe = CreateHostExecutable(temp);
            var state = Path.Combine(temp, "state");
            string? xmlPath = null;
            var runner = new FakeStartupTaskProcessRunner
            {
                Handler = (_, arguments) =>
                {
                    if (arguments[0] == "/Query")
                    {
                        return new GatewayStartupTaskProcessResult(1, string.Empty, string.Empty);
                    }

                    xmlPath = arguments[2];
                    return new GatewayStartupTaskProcessResult(1, string.Empty, "ERROR: Access is denied.\r\n");
                }
            };
            var service = CreateService(state, exe, runner);

            var exception = Assert.Throws<GatewayStartupTaskException>(() => service.Install());

            Assert.Contains("Access is denied.", exception.Message, StringComparison.Ordinal);
            Assert.NotNull(xmlPath);
            Assert.False(File.Exists(xmlPath));
            Assert.Empty(Directory.GetFiles(state, "gateway-startup-task-*.xml"));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(temp);
        }
    }

    [Fact]
    public void Install_rejects_wrong_executable_naming_before_touching_task()
    {
        var temp = TestPaths.NewTempDirectory(nameof(Install_rejects_wrong_executable_naming_before_touching_task));
        try
        {
            var wrongExe = Path.Combine(temp, "not-the-host.exe");
            File.WriteAllText(wrongExe, string.Empty);
            var state = Path.Combine(temp, "state");
            var runner = new FakeStartupTaskProcessRunner();
            var service = new GatewayStartupTaskService(
                state,
                new GatewayStartupTaskOptions(wrongExe, FakeAccount, FakePowerShellPath, FakeSchtasksPath),
                runner);

            var exception = Assert.Throws<GatewayStartupTaskException>(() => service.Install());

            Assert.Contains(GatewayStartupTaskService.HostExecutableName, exception.Message, StringComparison.Ordinal);
            Assert.Empty(runner.Calls);
            Assert.False(Directory.Exists(state));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(temp);
        }
    }

    [Fact]
    public void Install_rejects_missing_executable_before_touching_task()
    {
        var temp = TestPaths.NewTempDirectory(nameof(Install_rejects_missing_executable_before_touching_task));
        try
        {
            var exe = Path.Combine(temp, "missing", GatewayStartupTaskService.HostExecutableName);
            var state = Path.Combine(temp, "state");
            var runner = new FakeStartupTaskProcessRunner();
            var service = new GatewayStartupTaskService(
                state,
                new GatewayStartupTaskOptions(exe, FakeAccount, FakePowerShellPath, FakeSchtasksPath),
                runner);

            var exception = Assert.Throws<GatewayStartupTaskException>(() => service.Install());

            Assert.Contains("does not exist", exception.Message, StringComparison.OrdinalIgnoreCase);
            Assert.Empty(runner.Calls);
            Assert.False(Directory.Exists(state));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(temp);
        }
    }

    [Theory]
    [InlineData("SYSTEM")]
    [InlineData("NT AUTHORITY\\SYSTEM")]
    [InlineData("LocalSystem")]
    [InlineData("S-1-5-18")]
    public void Install_rejects_non_interactive_system_accounts(string account)
    {
        var temp = TestPaths.NewTempDirectory(nameof(Install_rejects_non_interactive_system_accounts));
        try
        {
            var exe = CreateHostExecutable(temp);
            var state = Path.Combine(temp, "state");
            var runner = new FakeStartupTaskProcessRunner();
            var service = new GatewayStartupTaskService(
                state,
                new GatewayStartupTaskOptions(exe, account, FakePowerShellPath, FakeSchtasksPath),
                runner);

            var exception = Assert.Throws<GatewayStartupTaskException>(() => service.Install());

            Assert.Contains("signed-in interactive Windows user", exception.Message, StringComparison.OrdinalIgnoreCase);
            Assert.Empty(runner.Calls);
            Assert.False(Directory.Exists(state));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(temp);
        }
    }

    [Fact]
    public void Options_allow_injected_executable_path_when_process_is_not_host()
    {
        var temp = TestPaths.NewTempDirectory(nameof(Options_allow_injected_executable_path_when_process_is_not_host));
        try
        {
            var exe = CreateHostExecutable(temp);
            var runner = new FakeStartupTaskProcessRunner
            {
                Handler = (_, _) => new GatewayStartupTaskProcessResult(1, string.Empty, string.Empty)
            };
            var service = CreateService(Path.Combine(temp, "state"), exe, runner);

            var status = service.GetStatus();

            Assert.Equal(exe, status.ExecutablePath);
            Assert.True(status.ExecutableExists);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(temp);
        }
    }

    private const string FakePowerShellPath = @"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe";
    private const string FakeSchtasksPath = @"C:\Windows\System32\schtasks.exe";

    private static GatewayStartupTaskService CreateService(
        string stateDirectory,
        string executablePath,
        FakeStartupTaskProcessRunner runner)
    {
        return new GatewayStartupTaskService(
            stateDirectory,
            new GatewayStartupTaskOptions(executablePath, FakeAccount, FakePowerShellPath, FakeSchtasksPath),
            runner);
    }

    private static string CreateHostExecutable(string directory)
    {
        var exe = Path.Combine(directory, GatewayStartupTaskService.HostExecutableName);
        File.WriteAllText(exe, string.Empty);
        return exe;
    }

    internal sealed class FakeStartupTaskProcessRunner : IGatewayStartupTaskProcessRunner
    {
        public List<(string FileName, IReadOnlyList<string> Arguments)> Calls { get; } = [];

        public List<byte[]> CapturedXmlBytes { get; } = [];

        public List<string> CapturedXml { get; } = [];

        public Func<string, IReadOnlyList<string>, GatewayStartupTaskProcessResult>? Handler { get; set; }

        public GatewayStartupTaskProcessResult Run(string fileName, IReadOnlyList<string> arguments)
        {
            Calls.Add((fileName, arguments.ToArray()));
            return Handler is null
                ? new GatewayStartupTaskProcessResult(0, string.Empty, string.Empty)
                : Handler(fileName, arguments);
        }
    }
}
