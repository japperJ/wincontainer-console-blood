using System.Net;
using System.Text.Json;
using WincontainerConsole.Core;
using WincontainerConsole.Gateway;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class GatewayStartupTaskEndpointTests
{
    private const string FakeAccount = "TESTPC\\operator";
    private const string FakePowerShellPath = @"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe";
    private const string FakeSchtasksPath = @"C:\Windows\System32\schtasks.exe";

    [Fact]
    public async Task Startup_task_endpoints_report_status_and_install_without_real_task_mutation()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Startup_task_endpoints_report_status_and_install_without_real_task_mutation));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            var exe = CreateHostExecutable(tempDirectory);
            var runner = new FakeScheduledTaskRunner();
            var settings = new GatewaySettings(stateDirectory, IPAddress.Loopback, port);
            var service = new GatewayStartupTaskService(
                stateDirectory,
                new GatewayStartupTaskOptions(exe, FakeAccount, FakePowerShellPath, FakeSchtasksPath),
                runner);
            var host = new GatewayHost(settings, service);
            await using var app = await host.StartApplicationAsync(CancellationToken.None);
            using var client = new GatewayClient(port);

            var initial = await client.GetAsync(GatewayProtocol.StartupTaskPath);

            Assert.Equal(HttpStatusCode.OK, initial.StatusCode);
            using (var payload = JsonDocument.Parse(initial.RawBody))
            {
                var root = payload.RootElement;
                Assert.False(root.GetProperty("installed").GetBoolean());
                Assert.Equal(GatewayProtocol.StartupTaskStateNotInstalled, root.GetProperty("state").GetString());
                Assert.Equal(GatewayStartupTaskService.TaskName, root.GetProperty("taskName").GetString());
                Assert.Contains(GatewayStartupTaskService.TaskName, root.GetProperty("message").GetString(), StringComparison.Ordinal);
                Assert.Equal(exe, root.GetProperty("executablePath").GetString());
                Assert.True(root.GetProperty("executableExists").GetBoolean());
                Assert.Equal(service.RunnerPath, root.GetProperty("runnerPath").GetString());
                Assert.False(root.GetProperty("runnerExists").GetBoolean());
            }

            Assert.Empty(runner.CreateCalls);
            Assert.False(File.Exists(service.RunnerPath));

            var installResponse = await client.PostAsync(GatewayProtocol.StartupTaskPath, null);

            Assert.Equal(HttpStatusCode.OK, installResponse.StatusCode);
            using (var payload = JsonDocument.Parse(installResponse.RawBody))
            {
                var root = payload.RootElement;
                Assert.True(root.GetProperty("installed").GetBoolean());
                Assert.Equal(GatewayProtocol.StartupTaskStateInstalled, root.GetProperty("state").GetString());
                Assert.Equal(GatewayStartupTaskService.TaskName, root.GetProperty("taskName").GetString());
                Assert.True(root.GetProperty("runnerExists").GetBoolean());
                Assert.True(File.Exists(service.RunnerPath));
            }

            Assert.Single(runner.CreateCalls);
            Assert.DoesNotContain(runner.CreateCalls[0], argument => string.Equals(argument, "/Run", StringComparison.OrdinalIgnoreCase));

            var afterInstall = await client.GetAsync(GatewayProtocol.StartupTaskPath);
            Assert.Equal(HttpStatusCode.OK, afterInstall.StatusCode);
            using (var payload = JsonDocument.Parse(afterInstall.RawBody))
            {
                Assert.True(payload.RootElement.GetProperty("installed").GetBoolean());
                Assert.Equal(GatewayProtocol.StartupTaskStateInstalled, payload.RootElement.GetProperty("state").GetString());
                Assert.True(payload.RootElement.GetProperty("runnerExists").GetBoolean());
            }
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Startup_task_install_failure_returns_structured_error_and_host_keeps_serving()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Startup_task_install_failure_returns_structured_error_and_host_keeps_serving));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            var exe = CreateHostExecutable(tempDirectory);
            var runner = new FakeScheduledTaskRunner { FailCreate = true };
            var settings = new GatewaySettings(stateDirectory, IPAddress.Loopback, port);
            var service = new GatewayStartupTaskService(
                stateDirectory,
                new GatewayStartupTaskOptions(exe, FakeAccount, FakePowerShellPath, FakeSchtasksPath),
                runner);
            var host = new GatewayHost(settings, service);
            await using var app = await host.StartApplicationAsync(CancellationToken.None);
            using var client = new GatewayClient(port);

            var response = await client.PostAsync(GatewayProtocol.StartupTaskPath, null);

            Assert.Equal(HttpStatusCode.InternalServerError, response.StatusCode);
            using (var payload = JsonDocument.Parse(response.RawBody))
            {
                var root = payload.RootElement;
                Assert.Equal(GatewayProtocol.StartupTaskInstallFailedCode, root.GetProperty("code").GetString());
                Assert.Contains("Access is denied.", root.GetProperty("error").GetString(), StringComparison.Ordinal);
            }

            runner.FailCreate = false;
            var afterFailure = await client.GetAsync(GatewayProtocol.StartupTaskPath);
            Assert.Equal(HttpStatusCode.OK, afterFailure.StatusCode);
            using (var payload = JsonDocument.Parse(afterFailure.RawBody))
            {
                Assert.False(payload.RootElement.GetProperty("installed").GetBoolean());
                Assert.Equal(GatewayProtocol.StartupTaskStateNotInstalled, payload.RootElement.GetProperty("state").GetString());
            }

            var retry = await client.PostAsync(GatewayProtocol.StartupTaskPath, null);
            Assert.Equal(HttpStatusCode.OK, retry.StatusCode);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Startup_task_status_failure_still_returns_json_with_unknown_state()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Startup_task_status_failure_still_returns_json_with_unknown_state));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            var exe = CreateHostExecutable(tempDirectory);
            var runner = new FakeScheduledTaskRunner { ThrowOnQuery = true };
            var settings = new GatewaySettings(stateDirectory, IPAddress.Loopback, port);
            var service = new GatewayStartupTaskService(
                stateDirectory,
                new GatewayStartupTaskOptions(exe, FakeAccount, FakePowerShellPath, FakeSchtasksPath),
                runner);
            var host = new GatewayHost(settings, service);
            await using var app = await host.StartApplicationAsync(CancellationToken.None);
            using var client = new GatewayClient(port);

            var response = await client.GetAsync(GatewayProtocol.StartupTaskPath);

            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            using var payload = JsonDocument.Parse(response.RawBody);
            var root = payload.RootElement;
            Assert.Equal(JsonValueKind.Null, root.GetProperty("installed").ValueKind);
            Assert.Equal(GatewayProtocol.StartupTaskStateUnknown, root.GetProperty("state").GetString());
            Assert.Equal(GatewayStartupTaskService.TaskName, root.GetProperty("taskName").GetString());
            Assert.Contains("could not be determined", root.GetProperty("message").GetString(), StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    private static string CreateHostExecutable(string directory)
    {
        var exe = Path.Combine(directory, GatewayStartupTaskService.HostExecutableName);
        File.WriteAllText(exe, string.Empty);
        return exe;
    }

    private sealed class FakeScheduledTaskRunner : IGatewayStartupTaskProcessRunner
    {
        private bool _installed;

        public bool FailCreate { get; set; }

        public bool ThrowOnQuery { get; set; }

        public List<IReadOnlyList<string>> CreateCalls { get; } = [];

        public GatewayStartupTaskProcessResult Run(string fileName, IReadOnlyList<string> arguments)
        {
            if (arguments.Count > 0 && arguments[0] == "/Query")
            {
                if (ThrowOnQuery)
                {
                    throw new InvalidOperationException("schtasks.exe could not be started.");
                }

                return new GatewayStartupTaskProcessResult(_installed ? 0 : 1, string.Empty, string.Empty);
            }

            if (arguments.Count > 0 && arguments[0] == "/Create")
            {
                CreateCalls.Add(arguments.ToArray());
                if (FailCreate)
                {
                    return new GatewayStartupTaskProcessResult(1, string.Empty, "ERROR: Access is denied.");
                }

                _installed = true;
                return new GatewayStartupTaskProcessResult(0, "SUCCESS", string.Empty);
            }

            return new GatewayStartupTaskProcessResult(1, string.Empty, "Unexpected schtasks arguments.");
        }
    }
}
