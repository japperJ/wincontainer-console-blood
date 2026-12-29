using System.Text.Json;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class AgentListenerTests
{
    [Fact]
    public async Task Agent_exits_with_clear_port_in_use_error_without_remapping()
    {
        var firstStateDirectory = TestPaths.NewTempDirectory(nameof(Agent_exits_with_clear_port_in_use_error_without_remapping) + "-first");
        var secondStateDirectory = TestPaths.NewTempDirectory(nameof(Agent_exits_with_clear_port_in_use_error_without_remapping) + "-second");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            await using var firstAgent = await AgentProcess.StartAsync(port, firstStateDirectory);

            var conflicted = await AgentProcess.RunCliAsync(
                ["agent", "--state-dir", secondStateDirectory, "--port", port.ToString(System.Globalization.CultureInfo.InvariantCulture)],
                timeoutMilliseconds: 15_000);

            Assert.NotEqual(0, conflicted.ExitCode);
            Assert.Equal(string.Empty, conflicted.StandardOutput);
            Assert.Contains(
                $"Port {port.ToString(System.Globalization.CultureInfo.InvariantCulture)} is already in use",
                conflicted.StandardError,
                StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("https://0.0.0.0:", conflicted.StandardError, StringComparison.OrdinalIgnoreCase);

            using var client = TestPaths.CreateAgentHttpClient();
            using var health = await client.GetAsync($"https://127.0.0.1:{port}/agent/health");
            Assert.True(health.IsSuccessStatusCode);
            using var healthPayload = JsonDocument.Parse(await health.Content.ReadAsStringAsync());
            Assert.Equal(ConsoleBuildInfo.Version, healthPayload.RootElement.GetProperty("version").GetString());
        }
        finally
        {
            TestPaths.TryDeleteDirectory(firstStateDirectory);
            TestPaths.TryDeleteDirectory(secondStateDirectory);
        }
    }
}
