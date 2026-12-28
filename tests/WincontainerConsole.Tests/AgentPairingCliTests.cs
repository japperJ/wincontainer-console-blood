using System.Text.Json;
using System.Text.RegularExpressions;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class AgentPairingCliTests
{
    [Fact]
    public async Task Pair_prints_single_use_code_lan_url_and_fingerprint_without_device_token()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Pair_prints_single_use_code_lan_url_and_fingerprint_without_device_token));
        try
        {
            var port = TestPaths.GetFreeTcpPort();
            var statusResult = await AgentProcess.RunCliAsync(
                ["agent", "status", "--state-dir", stateDirectory, "--port", port.ToString(System.Globalization.CultureInfo.InvariantCulture)]);
            Assert.Equal(0, statusResult.ExitCode);
            string fingerprint;
            using (var status = JsonDocument.Parse(statusResult.StandardOutput))
            {
                fingerprint = status.RootElement.GetProperty("fingerprint").GetString()!;
            }

            var pairResult = await AgentProcess.RunCliAsync(
                ["agent", "pair", "--state-dir", stateDirectory, "--port", port.ToString(System.Globalization.CultureInfo.InvariantCulture)]);

            Assert.Equal(0, pairResult.ExitCode);
            Assert.Equal(string.Empty, pairResult.StandardError);

            using var pair = JsonDocument.Parse(pairResult.StandardOutput);
            var root = pair.RootElement;
            Assert.Equal(3, root.EnumerateObject().Count());
            var pairingCode = root.GetProperty("pairingCode").GetString();
            Assert.Matches(new Regex("^[A-Z0-9]{8}$", RegexOptions.CultureInvariant), pairingCode);
            Assert.Equal(fingerprint, root.GetProperty("fingerprint").GetString());

            var lanUrl = root.GetProperty("lanUrl").GetString();
            var uri = new Uri(Assert.IsType<string>(lanUrl));
            Assert.Equal(Uri.UriSchemeHttps, uri.Scheme);
            Assert.Equal(port, uri.Port);
            Assert.NotEqual("0.0.0.0", uri.Host);
            Assert.NotEqual("::", uri.Host);

            Assert.DoesNotContain("deviceToken", pairResult.StandardOutput, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("token", pairResult.StandardOutput, StringComparison.OrdinalIgnoreCase);

            var stateText = await File.ReadAllTextAsync(Path.Combine(stateDirectory, "state.json"));
            Assert.DoesNotContain(pairingCode!, stateText);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }
}
