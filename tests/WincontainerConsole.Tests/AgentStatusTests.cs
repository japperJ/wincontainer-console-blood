using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using System.Text.RegularExpressions;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class AgentStatusTests
{
    private static readonly string[] ExpectedStatusProperties =
    [
        "paired",
        "listener",
        "upstream",
        "upstreamReachable",
        "protocolVersion",
        "fingerprint"
    ];

    [Fact]
    public async Task Status_reports_unpaired_defaults_fingerprint_and_no_secrets()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Status_reports_unpaired_defaults_fingerprint_and_no_secrets));
        try
        {
            var result = await AgentProcess.RunCliAsync(["agent", "status", "--state-dir", stateDirectory]);

            Assert.Equal(0, result.ExitCode);
            Assert.Equal(string.Empty, result.StandardError);

            using var status = JsonDocument.Parse(result.StandardOutput);
            AssertStatusShape(status.RootElement);
            Assert.False(status.RootElement.GetProperty("paired").GetBoolean());
            Assert.Equal("https://0.0.0.0:5443", status.RootElement.GetProperty("listener").GetString());
            Assert.Equal("http://127.0.0.1:5123", status.RootElement.GetProperty("upstream").GetString());
            Assert.Equal("1", status.RootElement.GetProperty("protocolVersion").GetString());

            var fingerprint = status.RootElement.GetProperty("fingerprint").GetString();
            Assert.Matches(new Regex("^[0-9A-F]{4}( [0-9A-F]{4}){7}$", RegexOptions.CultureInvariant), fingerprint);

            var keyPath = Path.Combine(stateDirectory, "identity.key.dpapi");
            var certificatePath = Path.Combine(stateDirectory, "identity.cert.der");
            Assert.True(File.Exists(keyPath));
            Assert.True(File.Exists(certificatePath));
            Assert.True(File.Exists(Path.Combine(stateDirectory, "state.json")));

            using var certificate = X509CertificateLoader.LoadCertificateFromFile(certificatePath);
            var expectedFingerprint = TestPaths.FormatShortSpkiFingerprint(TestPaths.ComputeFullSpkiSha256Hex(certificate));
            Assert.Equal(expectedFingerprint, fingerprint);

            var combinedOutput = result.StandardOutput + result.StandardError;
            Assert.DoesNotContain("private", combinedOutput, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("token", combinedOutput, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("pairingCode", combinedOutput, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("BEGIN PRIVATE KEY", combinedOutput);
            Assert.DoesNotContain(Convert.ToBase64String(await File.ReadAllBytesAsync(keyPath)), combinedOutput);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    [Fact]
    public async Task Status_reports_configured_listener_and_upstream_reachability()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Status_reports_configured_listener_and_upstream_reachability));
        try
        {
            var port = TestPaths.GetFreeTcpPort();
            var stubUpstream = StubHttpServer.Start(statusCode: 404);
            var arguments = new[]
            {
                "agent", "status",
                "--state-dir", stateDirectory,
                "--port", port.ToString(System.Globalization.CultureInfo.InvariantCulture),
                "--upstream", stubUpstream.BaseUri
            };

            try
            {
                var reachableResult = await AgentProcess.RunCliAsync(arguments);
                Assert.Equal(0, reachableResult.ExitCode);
                using (var status = JsonDocument.Parse(reachableResult.StandardOutput))
                {
                    AssertStatusShape(status.RootElement);
                    Assert.Equal($"https://0.0.0.0:{port}", status.RootElement.GetProperty("listener").GetString());
                    Assert.Equal(stubUpstream.BaseUri, status.RootElement.GetProperty("upstream").GetString());
                    Assert.True(status.RootElement.GetProperty("upstreamReachable").GetBoolean());
                }

                Assert.True(stubUpstream.RequestCount > 0);
            }
            finally
            {
                await stubUpstream.DisposeAsync();
            }

            var unreachableResult = await AgentProcess.RunCliAsync(arguments);
            Assert.Equal(0, unreachableResult.ExitCode);
            using var unreachableStatus = JsonDocument.Parse(unreachableResult.StandardOutput);
            AssertStatusShape(unreachableStatus.RootElement);
            Assert.Equal($"https://0.0.0.0:{port}", unreachableStatus.RootElement.GetProperty("listener").GetString());
            Assert.Equal(stubUpstream.BaseUri, unreachableStatus.RootElement.GetProperty("upstream").GetString());
            Assert.False(unreachableStatus.RootElement.GetProperty("upstreamReachable").GetBoolean());
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    [Fact]
    public async Task Status_resolves_state_directory_port_and_upstream_from_cli_environment_and_config()
    {
        var firstStateDirectory = TestPaths.NewTempDirectory(nameof(Status_resolves_state_directory_port_and_upstream_from_cli_environment_and_config) + "-first");
        var secondStateDirectory = TestPaths.NewTempDirectory(nameof(Status_resolves_state_directory_port_and_upstream_from_cli_environment_and_config) + "-second");
        try
        {
            await File.WriteAllTextAsync(
                Path.Combine(firstStateDirectory, "config.json"),
                """{"listenPort":6101,"upstream":"http://127.0.0.1:6102"}""");
            await File.WriteAllTextAsync(
                Path.Combine(secondStateDirectory, "config.json"),
                """{"listenPort":6107,"upstream":"http://127.0.0.1:6108"}""");

            var fromConfig = await AgentProcess.RunCliAsync(["agent", "status", "--state-dir", firstStateDirectory]);
            Assert.Equal(0, fromConfig.ExitCode);
            using (var status = JsonDocument.Parse(fromConfig.StandardOutput))
            {
                Assert.Equal("https://0.0.0.0:6101", status.RootElement.GetProperty("listener").GetString());
                Assert.Equal("http://127.0.0.1:6102", status.RootElement.GetProperty("upstream").GetString());
            }

            var fromEnvironment = await AgentProcess.RunCliAsync(
                ["agent", "status", "--state-dir", firstStateDirectory],
                new Dictionary<string, string?>
                {
                    ["WINCONTAINER_AGENT_PORT"] = "6103",
                    ["WINCONTAINER_AGENT_UPSTREAM"] = "http://localhost:6104/"
                });
            Assert.Equal(0, fromEnvironment.ExitCode);
            using (var status = JsonDocument.Parse(fromEnvironment.StandardOutput))
            {
                Assert.Equal("https://0.0.0.0:6103", status.RootElement.GetProperty("listener").GetString());
                Assert.Equal("http://localhost:6104", status.RootElement.GetProperty("upstream").GetString());
            }

            var fromCli = await AgentProcess.RunCliAsync(
                ["agent", "status", "--state-dir", firstStateDirectory, "--port", "6105", "--upstream", "http://127.0.0.1:6106/"],
                new Dictionary<string, string?>
                {
                    ["WINCONTAINER_AGENT_PORT"] = "6103",
                    ["WINCONTAINER_AGENT_UPSTREAM"] = "http://localhost:6104"
                });
            Assert.Equal(0, fromCli.ExitCode);
            using (var status = JsonDocument.Parse(fromCli.StandardOutput))
            {
                Assert.Equal("https://0.0.0.0:6105", status.RootElement.GetProperty("listener").GetString());
                Assert.Equal("http://127.0.0.1:6106", status.RootElement.GetProperty("upstream").GetString());
            }

            var fromStateDirectoryEnvironment = await AgentProcess.RunCliAsync(
                ["agent", "status"],
                new Dictionary<string, string?>
                {
                    ["WINCONTAINER_AGENT_STATE_DIR"] = secondStateDirectory
                });
            Assert.Equal(0, fromStateDirectoryEnvironment.ExitCode);
            using (var status = JsonDocument.Parse(fromStateDirectoryEnvironment.StandardOutput))
            {
                Assert.Equal("https://0.0.0.0:6107", status.RootElement.GetProperty("listener").GetString());
                Assert.Equal("http://127.0.0.1:6108", status.RootElement.GetProperty("upstream").GetString());
            }

            Assert.True(File.Exists(Path.Combine(secondStateDirectory, "identity.cert.der")));

            var stateDirectoryCliOverridesEnvironment = await AgentProcess.RunCliAsync(
                ["agent", "status", "--state-dir", firstStateDirectory],
                new Dictionary<string, string?>
                {
                    ["WINCONTAINER_AGENT_STATE_DIR"] = secondStateDirectory
                });
            Assert.Equal(0, stateDirectoryCliOverridesEnvironment.ExitCode);
            using (var status = JsonDocument.Parse(stateDirectoryCliOverridesEnvironment.StandardOutput))
            {
                Assert.Equal("https://0.0.0.0:6101", status.RootElement.GetProperty("listener").GetString());
                Assert.Equal("http://127.0.0.1:6102", status.RootElement.GetProperty("upstream").GetString());
            }
        }
        finally
        {
            TestPaths.TryDeleteDirectory(firstStateDirectory);
            TestPaths.TryDeleteDirectory(secondStateDirectory);
        }
    }

    [Theory]
    [InlineData("--port", "0")]
    [InlineData("--port", "65536")]
    [InlineData("--port", "not-a-port")]
    [InlineData("--upstream", "http://192.0.2.10:5123")]
    [InlineData("--upstream", "http://example.com:5123")]
    [InlineData("--upstream", "not-a-url")]
    [InlineData("--upstream", "http://127.0.0.1:5123/api")]
    [InlineData("--upstream", "http://user:pass@127.0.0.1:5123")]
    public async Task Status_rejects_invalid_port_or_upstream_configuration(string option, string value)
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Status_rejects_invalid_port_or_upstream_configuration));
        try
        {
            var result = await AgentProcess.RunCliAsync(["agent", "status", "--state-dir", stateDirectory, option, value]);

            Assert.Equal(2, result.ExitCode);
            Assert.Equal(string.Empty, result.StandardOutput);
            Assert.False(string.IsNullOrWhiteSpace(result.StandardError));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    [Fact]
    public async Task Status_rejects_invalid_config_file_with_clear_error()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Status_rejects_invalid_config_file_with_clear_error));
        try
        {
            var configPath = Path.Combine(stateDirectory, "config.json");
            await File.WriteAllTextAsync(configPath, "{ not json");

            var malformed = await AgentProcess.RunCliAsync(["agent", "status", "--state-dir", stateDirectory]);
            Assert.Equal(2, malformed.ExitCode);
            Assert.Equal(string.Empty, malformed.StandardOutput);
            Assert.Contains("config.json", malformed.StandardError, StringComparison.OrdinalIgnoreCase);

            await File.WriteAllTextAsync(
                configPath,
                """{"listenPort":5443,"upstream":"http://192.0.2.10:5123"}""");
            var nonLoopback = await AgentProcess.RunCliAsync(["agent", "status", "--state-dir", stateDirectory]);
            Assert.Equal(2, nonLoopback.ExitCode);
            Assert.Equal(string.Empty, nonLoopback.StandardOutput);
            Assert.Contains("upstream", nonLoopback.StandardError, StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    private static void AssertStatusShape(JsonElement status)
    {
        var properties = status.EnumerateObject().Select(property => property.Name).ToList();
        Assert.Equal(ExpectedStatusProperties.Length, properties.Count);
        foreach (var expectedProperty in ExpectedStatusProperties)
        {
            Assert.Contains(expectedProperty, properties);
        }

        Assert.True(status.GetProperty("paired").ValueKind is JsonValueKind.True or JsonValueKind.False);
        Assert.True(status.GetProperty("upstreamReachable").ValueKind is JsonValueKind.True or JsonValueKind.False);
        Assert.Equal(JsonValueKind.String, status.GetProperty("listener").ValueKind);
        Assert.Equal(JsonValueKind.String, status.GetProperty("upstream").ValueKind);
        Assert.Equal(JsonValueKind.String, status.GetProperty("protocolVersion").ValueKind);
        Assert.Equal(JsonValueKind.String, status.GetProperty("fingerprint").ValueKind);
    }
}
