using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class GatewayDeleteDeviceTests
{
    [Fact]
    public async Task Gateway_deletes_active_remote_device_without_contacting_it_and_falls_back_to_local()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_deletes_active_remote_device_without_contacting_it_and_falls_back_to_local));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var paired = await client.PostAsync("/api/devices", new
            {
                displayName = "Delete Me",
                host = "127.0.0.1",
                port = companion.Port,
                pairingCode = "DELETE01",
                fingerprint = companion.Fingerprint
            });
            Assert.Equal(HttpStatusCode.Created, paired.StatusCode);
            var deviceId = companion.DeviceId.ToString("D");
            var selected = await client.PutAsync("/api/devices/active", new { deviceId });
            Assert.Equal(HttpStatusCode.OK, selected.StatusCode);
            var requestCountBeforeDelete = companion.Requests.Count;

            var deleted = await client.DeleteAsync($"/api/devices/{deviceId}");
            Assert.Equal(HttpStatusCode.OK, deleted.StatusCode);
            var body = deleted.Json();
            Assert.Equal(deviceId, body.GetProperty("removedDeviceId").GetString());
            Assert.Equal("local", body.GetProperty("activeDeviceId").GetString());
            Assert.Equal(requestCountBeforeDelete, companion.Requests.Count);

            var listing = await client.GetAsync("/api/devices");
            Assert.Equal("local", listing.Json().GetProperty("activeDeviceId").GetString());
            var devices = listing.Json().GetProperty("devices").EnumerateArray().ToArray();
            Assert.Single(devices);
            Assert.Equal("local", devices[0].GetProperty("id").GetString());

            var registryText = await File.ReadAllTextAsync(Path.Combine(stateDirectory, "registry.json"));
            Assert.DoesNotContain(companion.DeviceId.ToString("D"), registryText, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(companion.FullSpki, registryText, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(companion.DeviceToken, registryText, StringComparison.Ordinal);
            using var registry = JsonDocument.Parse(registryText);
            Assert.Equal("local", registry.RootElement.GetProperty("activeDeviceId").GetString());

            var selectDeleted = await client.PutAsync("/api/devices/active", new { deviceId });
            Assert.Equal(HttpStatusCode.NotFound, selectDeleted.StatusCode);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_delete_of_non_active_device_preserves_other_devices_and_active_selection()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_delete_of_non_active_device_preserves_other_devices_and_active_selection));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var first = StubCompanionServer.Start();
        await using var second = StubCompanionServer.Start();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            foreach (var (companion, name, code) in new[]
            {
                (first, "Keep PC", "KEEP0001"),
                (second, "Remove PC", "REMOVE01")
            })
            {
                var paired = await client.PostAsync("/api/devices", new
                {
                    displayName = name,
                    host = "127.0.0.1",
                    port = companion.Port,
                    pairingCode = code,
                    fingerprint = companion.Fingerprint
                });
                Assert.Equal(HttpStatusCode.Created, paired.StatusCode);
            }

            var activeId = first.DeviceId.ToString("D");
            Assert.Equal(HttpStatusCode.OK, (await client.PutAsync("/api/devices/active", new { deviceId = activeId })).StatusCode);
            var before = second.Requests.Count;

            var deleted = await client.DeleteAsync($"/api/devices/{second.DeviceId.ToString("D").ToUpperInvariant()}");
            Assert.Equal(HttpStatusCode.OK, deleted.StatusCode);
            Assert.Equal(second.DeviceId.ToString("D"), deleted.Json().GetProperty("removedDeviceId").GetString());
            Assert.Equal(activeId, deleted.Json().GetProperty("activeDeviceId").GetString());
            Assert.Equal(before, second.Requests.Count);

            var listing = await client.GetAsync("/api/devices");
            Assert.Equal(activeId, listing.Json().GetProperty("activeDeviceId").GetString());
            var ids = listing.Json().GetProperty("devices").EnumerateArray()
                .Select(device => device.GetProperty("id").GetString())
                .ToArray();
            Assert.Equal(new[] { "local", activeId }, ids);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_rejects_deleting_local_device()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_rejects_deleting_local_device));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);

            var response = await client.DeleteAsync("/api/devices/local");
            Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
            Assert.Equal("local-device-immutable", response.Json().GetProperty("code").GetString());

            var listing = await client.GetAsync("/api/devices");
            Assert.Equal(1, listing.Json().GetProperty("devices").GetArrayLength());
            Assert.Equal("local", listing.Json().GetProperty("devices")[0].GetProperty("id").GetString());
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Theory]
    [InlineData("not-a-guid")]
    [InlineData("00000000-0000-0000-0000-000000000000")]
    [InlineData("0f6d1e0c-2c1d-4a26-910d-2bf8f52e1c11")]
    public async Task Gateway_returns_not_found_for_malformed_or_unknown_delete(string id)
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_returns_not_found_for_malformed_or_unknown_delete));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);

            var response = await client.DeleteAsync($"/api/devices/{id}");
            Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
            Assert.Equal("device-not-found", response.Json().GetProperty("code").GetString());

            var listing = await client.GetAsync("/api/devices");
            Assert.Equal(1, listing.Json().GetProperty("devices").GetArrayLength());
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }
}
