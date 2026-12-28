using System.Net;
using System.Text.Json;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class GatewayActiveDeviceTests
{
    [Fact]
    public async Task Gateway_persists_active_device_across_restart_and_returns_resolved_id()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_persists_active_device_across_restart_and_returns_resolved_id));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        try
        {
            string deviceId;
            await using (var gateway = await GatewayProcess.StartAsync(port, stateDirectory))
            {
                using var client = new GatewayClient(port);
                var paired = await client.PostAsync("/api/devices", new
                {
                    displayName = "Active PC",
                    host = "127.0.0.1",
                    port = companion.Port,
                    pairingCode = "ACTIVE01",
                    fingerprint = companion.Fingerprint
                });
                Assert.Equal(HttpStatusCode.Created, paired.StatusCode);
                deviceId = companion.DeviceId.ToString("D");

                var selectRemote = await client.PutAsync("/api/devices/active", new { deviceId = deviceId.ToUpperInvariant() });
                Assert.Equal(HttpStatusCode.OK, selectRemote.StatusCode);
                Assert.Equal(deviceId, selectRemote.Json().GetProperty("activeDeviceId").GetString());

                var listing = await client.GetAsync("/api/devices");
                Assert.Equal(deviceId, listing.Json().GetProperty("activeDeviceId").GetString());
            }

            await using (var gateway = await GatewayProcess.StartAsync(port, stateDirectory))
            {
                using var client = new GatewayClient(port);
                var listing = await client.GetAsync("/api/devices");
                Assert.Equal(HttpStatusCode.OK, listing.StatusCode);
                Assert.Equal(deviceId, listing.Json().GetProperty("activeDeviceId").GetString());

                var selectLocal = await client.PutAsync("/api/devices/active", new { deviceId = "local" });
                Assert.Equal(HttpStatusCode.OK, selectLocal.StatusCode);
                Assert.Equal("local", selectLocal.Json().GetProperty("activeDeviceId").GetString());

                var afterLocal = await client.GetAsync("/api/devices");
                Assert.Equal("local", afterLocal.Json().GetProperty("activeDeviceId").GetString());
            }

            using var registry = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(stateDirectory, "registry.json")));
            Assert.Equal("local", registry.RootElement.GetProperty("activeDeviceId").GetString());
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_rejects_invalid_active_device_requests_without_mutating_registry()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_rejects_invalid_active_device_requests_without_mutating_registry));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);

            var invalidPayloads = new object[]
            {
                new { deviceId = "" },
                new { deviceId = "   " },
                new { deviceId = "not-a-guid" },
                new { deviceId = Guid.Empty.ToString("D") },
                new { deviceId = "local-device" },
                new { },
                new { }
            };
            foreach (var payload in invalidPayloads)
            {
                var response = await client.PutAsync("/api/devices/active", payload);
                Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
                Assert.Equal("invalid-request", response.Json().GetProperty("code").GetString());
            }

            var malformedJson = await client.PutAsync("/api/devices/active", "{");
            Assert.Equal(HttpStatusCode.BadRequest, malformedJson.StatusCode);
            Assert.Equal("invalid-request", malformedJson.Json().GetProperty("code").GetString());

            var nullBody = await client.PutAsync("/api/devices/active", "null");
            Assert.Equal(HttpStatusCode.BadRequest, nullBody.StatusCode);
            Assert.Equal("invalid-request", nullBody.Json().GetProperty("code").GetString());

            var listing = await client.GetAsync("/api/devices");
            Assert.Equal("local", listing.Json().GetProperty("activeDeviceId").GetString());
            using var registry = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(stateDirectory, "registry.json")));
            Assert.Equal("local", registry.RootElement.GetProperty("activeDeviceId").GetString());
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_rejects_unknown_active_device_and_keeps_existing_selection()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_rejects_unknown_active_device_and_keeps_existing_selection));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var paired = await client.PostAsync("/api/devices", new
            {
                displayName = "Known PC",
                host = "127.0.0.1",
                port = companion.Port,
                pairingCode = "KNOWN001",
                fingerprint = companion.Fingerprint
            });
            Assert.Equal(HttpStatusCode.Created, paired.StatusCode);
            var knownId = companion.DeviceId.ToString("D");
            var selected = await client.PutAsync("/api/devices/active", new { deviceId = knownId });
            Assert.Equal(HttpStatusCode.OK, selected.StatusCode);

            var unknown = await client.PutAsync("/api/devices/active", new { deviceId = Guid.NewGuid().ToString("D") });
            Assert.Equal(HttpStatusCode.NotFound, unknown.StatusCode);
            Assert.Equal("device-not-found", unknown.Json().GetProperty("code").GetString());

            var listing = await client.GetAsync("/api/devices");
            Assert.Equal(knownId, listing.Json().GetProperty("activeDeviceId").GetString());
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }
}
