using System.Net;
using System.Text.Json;
using WincontainerConsole.Core;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class GatewayVersionTests
{
    [Fact]
    public async Task Gateway_version_endpoint_reports_build_and_protocol_versions()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_version_endpoint_reports_build_and_protocol_versions));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);

            var response = await client.GetAsync(GatewayProtocol.GatewayVersionPath);

            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            using var payload = JsonDocument.Parse(response.RawBody);
            var properties = payload.RootElement.EnumerateObject().ToList();
            Assert.Equal(3, properties.Count);
            Assert.Equal(ConsoleBuildInfo.Product, payload.RootElement.GetProperty("product").GetString());
            Assert.Equal(ConsoleBuildInfo.Version, payload.RootElement.GetProperty("version").GetString());
            Assert.Equal(GatewayProtocol.ProtocolVersion, payload.RootElement.GetProperty("protocolVersion").GetString());
            Assert.DoesNotContain("pinnedSpkiSha256", response.RawBody, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("token", response.RawBody, StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }
}
