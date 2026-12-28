using System.Diagnostics;
using System.Net;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class GatewayTestDeviceTests
{
    [Fact]
    public async Task Gateway_test_reports_ready_state_and_does_not_modify_registry()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_test_reports_ready_state_and_does_not_modify_registry));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        companion.ContainerCount = 3;
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var registryBefore = await File.ReadAllBytesAsync(registryPath);

            var response = await client.PostAsync($"/api/devices/{deviceId}/test", null);

            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.DoesNotContain(companion.DeviceToken, response.RawBody, StringComparison.Ordinal);
            Assert.DoesNotContain(companion.FullSpki, response.RawBody, StringComparison.OrdinalIgnoreCase);
            var body = response.Json();
            Assert.Equal(deviceId, body.GetProperty("deviceId").GetString());
            Assert.Equal("ready", body.GetProperty("state").GetString());
            Assert.Equal("1.2.3-test", body.GetProperty("wincontainerVersion").GetString());
            Assert.Equal(3, body.GetProperty("containerCount").GetInt32());
            Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));

            var apiRequests = companion.Requests
                .Where(request => request.Path.StartsWith("/api/", StringComparison.Ordinal))
                .ToArray();
            Assert.NotEmpty(apiRequests);
            Assert.All(apiRequests, request =>
                Assert.Equal($"Bearer {companion.DeviceToken}", request.Authorization));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_test_reports_remote_failure_states_without_modifying_registry()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_test_reports_remote_failure_states_without_modifying_registry));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        var companion = StubCompanionServer.Start();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var registryBefore = await File.ReadAllBytesAsync(registryPath);
            var originalToken = companion.DeviceToken;

            companion.ApiHealthStatusCode = 503;
            await AssertTestStateAsync(client, companion, deviceId, "wincontainer-not-running");
            companion.ApiHealthStatusCode = 200;

            companion.DeviceToken = "a-different-device-token";
            await AssertTestStateAsync(client, companion, deviceId, "pairing-revoked");
            companion.DeviceToken = originalToken;

            companion.ProtocolVersion = "2";
            await AssertTestStateAsync(client, companion, deviceId, "incompatible-companion");
            companion.ProtocolVersion = "1";

            companion.RotateCertificate();
            await AssertTestStateAsync(client, companion, deviceId, "identity-changed");

            Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));

            companion.StopListening();
            await AssertTestStateAsync(client, companion, deviceId, "device-offline");
            Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_test_times_out_in_about_three_seconds_when_device_does_not_respond()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_test_times_out_in_about_three_seconds_when_device_does_not_respond));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            companion.Hang = true;

            var stopwatch = Stopwatch.StartNew();
            var response = await client.PostAsync($"/api/devices/{deviceId}/test", null);
            stopwatch.Stop();

            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal("device-offline", response.Json().GetProperty("state").GetString());
            Assert.InRange(stopwatch.Elapsed, TimeSpan.FromSeconds(2.4), TimeSpan.FromSeconds(8));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_rejects_test_for_local_and_unknown_devices()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_rejects_test_for_local_and_unknown_devices));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var registryBefore = await File.ReadAllBytesAsync(registryPath);

            var local = await client.PostAsync("/api/devices/local/test", null);
            Assert.Equal(HttpStatusCode.BadRequest, local.StatusCode);
            Assert.Equal("invalid-request", local.Json().GetProperty("code").GetString());

            foreach (var id in new[] { "not-a-guid", Guid.Empty.ToString("D"), Guid.NewGuid().ToString("D") })
            {
                var response = await client.PostAsync($"/api/devices/{id}/test", null);
                Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
                Assert.Equal("device-not-found", response.Json().GetProperty("code").GetString());
            }

            Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    private static async Task<string> PairAsync(
        GatewayClient client,
        StubCompanionServer companion,
        string displayName = "Managed PC",
        string pairingCode = "MANAGE01")
    {
        var response = await client.PostAsync("/api/devices", new
        {
            displayName,
            host = "127.0.0.1",
            port = companion.Port,
            pairingCode,
            fingerprint = companion.Fingerprint
        });
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        return companion.DeviceId.ToString("D");
    }

    private static async Task AssertTestStateAsync(
        GatewayClient client,
        StubCompanionServer companion,
        string deviceId,
        string expectedState)
    {
        var response = await client.PostAsync($"/api/devices/{deviceId}/test", null);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.DoesNotContain(companion.DeviceToken, response.RawBody, StringComparison.Ordinal);
        Assert.DoesNotContain(companion.FullSpki, response.RawBody, StringComparison.OrdinalIgnoreCase);
        var body = response.Json();
        Assert.Equal(deviceId, body.GetProperty("deviceId").GetString());
        Assert.Equal(expectedState, body.GetProperty("state").GetString());
    }
}
