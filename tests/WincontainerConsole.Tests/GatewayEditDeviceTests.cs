using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class GatewayEditDeviceTests
{
    [Fact]
    public async Task Gateway_edits_display_name_offline_without_contacting_device()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_edits_display_name_offline_without_contacting_device));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        var companion = StubCompanionServer.Start();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var storedBefore = ReadRemoteDevice(await File.ReadAllTextAsync(registryPath));

            companion.StopListening();
            var requestCount = companion.Requests.Count;
            var response = await client.PutAsync(
                $"/api/devices/{deviceId}",
                new { displayName = "  Rumpus Room PC  " });

            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.DoesNotContain(companion.DeviceToken, response.RawBody, StringComparison.Ordinal);
            Assert.DoesNotContain(companion.FullSpki, response.RawBody, StringComparison.OrdinalIgnoreCase);
            var body = response.Json();
            Assert.False(body.TryGetProperty("test", out _));
            var device = body.GetProperty("device");
            Assert.Equal("Rumpus Room PC", device.GetProperty("displayName").GetString());
            Assert.Equal("127.0.0.1", device.GetProperty("host").GetString());
            Assert.Equal(companion.Port, device.GetProperty("port").GetInt32());
            Assert.Equal(requestCount, companion.Requests.Count);

            var sameAddress = await client.PutAsync(
                $"/api/devices/{deviceId}",
                new { displayName = "Rumpus Room PC", host = "127.0.0.1", port = companion.Port });
            Assert.Equal(HttpStatusCode.OK, sameAddress.StatusCode);
            Assert.False(sameAddress.Json().TryGetProperty("test", out _));
            Assert.Equal(requestCount, companion.Requests.Count);

            var storedAfter = ReadRemoteDevice(await File.ReadAllTextAsync(registryPath));
            Assert.Equal("Rumpus Room PC", storedAfter.GetProperty("displayName").GetString());
            Assert.Equal("127.0.0.1", storedAfter.GetProperty("host").GetString());
            Assert.Equal(companion.Port, storedAfter.GetProperty("port").GetInt32());
            Assert.Equal(storedBefore.GetProperty("pinnedSpkiSha256").GetString(), storedAfter.GetProperty("pinnedSpkiSha256").GetString());
            Assert.Equal(storedBefore.GetProperty("protectedDeviceToken").GetString(), storedAfter.GetProperty("protectedDeviceToken").GetString());
            Assert.Equal(storedBefore.GetProperty("addedAt").GetString(), storedAfter.GetProperty("addedAt").GetString());
            Assert.Equal(storedBefore.GetProperty("pairedAt").GetString(), storedAfter.GetProperty("pairedAt").GetString());
            Assert.True(DateTimeOffset.Parse(storedAfter.GetProperty("updatedAt").GetString()!) >=
                DateTimeOffset.Parse(storedBefore.GetProperty("updatedAt").GetString()!));
        }
        finally
        {
            await companion.DisposeAsync();
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_address_edit_preserves_credentials_and_probes_new_address()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_address_edit_preserves_credentials_and_probes_new_address));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        var companion = StubCompanionServer.Start();
        companion.ContainerCount = 2;
        StubCompanionServer? relocated = null;
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var storedBefore = ReadRemoteDevice(await File.ReadAllTextAsync(registryPath));
            var oldRequests = companion.Requests.Count;

            relocated = StubCompanionServer.Start(companion.CurrentCertificate);
            relocated.DeviceId = companion.DeviceId;
            relocated.DeviceToken = companion.DeviceToken;
            relocated.ContainerCount = 4;

            var response = await client.PutAsync(
                $"/api/devices/{deviceId}",
                new { displayName = "Relocated PC", host = "127.0.0.1", port = relocated.Port });

            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.DoesNotContain(companion.DeviceToken, response.RawBody, StringComparison.Ordinal);
            Assert.DoesNotContain(companion.FullSpki, response.RawBody, StringComparison.OrdinalIgnoreCase);
            var body = response.Json();
            var device = body.GetProperty("device");
            Assert.Equal("Relocated PC", device.GetProperty("displayName").GetString());
            Assert.Equal(relocated.Port, device.GetProperty("port").GetInt32());
            var test = body.GetProperty("test");
            Assert.Equal(deviceId, test.GetProperty("deviceId").GetString());
            Assert.Equal("ready", test.GetProperty("state").GetString());
            Assert.Equal(4, test.GetProperty("containerCount").GetInt32());
            Assert.Equal(oldRequests, companion.Requests.Count);

            Assert.Contains(relocated.Requests, request =>
                request.Path == "/api/containers" &&
                request.Authorization == $"Bearer {companion.DeviceToken}");
            Assert.All(
                relocated.Requests.Where(request => request.Path.StartsWith("/api/", StringComparison.Ordinal)),
                request => Assert.Equal($"Bearer {companion.DeviceToken}", request.Authorization));

            var storedAfter = ReadRemoteDevice(await File.ReadAllTextAsync(registryPath));
            Assert.Equal("Relocated PC", storedAfter.GetProperty("displayName").GetString());
            Assert.Equal("127.0.0.1", storedAfter.GetProperty("host").GetString());
            Assert.Equal(relocated.Port, storedAfter.GetProperty("port").GetInt32());
            Assert.Equal(storedBefore.GetProperty("pinnedSpkiSha256").GetString(), storedAfter.GetProperty("pinnedSpkiSha256").GetString());
            Assert.Equal(storedBefore.GetProperty("protectedDeviceToken").GetString(), storedAfter.GetProperty("protectedDeviceToken").GetString());
            Assert.Equal(storedBefore.GetProperty("addedAt").GetString(), storedAfter.GetProperty("addedAt").GetString());
            Assert.Equal(storedBefore.GetProperty("pairedAt").GetString(), storedAfter.GetProperty("pairedAt").GetString());
            Assert.Equal(companion.FullSpki, storedAfter.GetProperty("pinnedSpkiSha256").GetString());

            var unprotected = ProtectedData.Unprotect(
                Convert.FromBase64String(storedAfter.GetProperty("protectedDeviceToken").GetString()!),
                optionalEntropy: null,
                DataProtectionScope.CurrentUser);
            Assert.Equal(companion.DeviceToken, System.Text.Encoding.UTF8.GetString(unprotected));

            var tested = await client.PostAsync($"/api/devices/{deviceId}/test", null);
            Assert.Equal(HttpStatusCode.OK, tested.StatusCode);
            Assert.Equal("ready", tested.Json().GetProperty("state").GetString());
            Assert.Equal(4, tested.Json().GetProperty("containerCount").GetInt32());
        }
        finally
        {
            if (relocated is not null)
            {
                await relocated.DisposeAsync();
            }

            await companion.DisposeAsync();
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_address_edit_rejects_different_certificate_key_without_saving()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_address_edit_rejects_different_certificate_key_without_saving));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        var companion = StubCompanionServer.Start();
        await using var impostor = StubCompanionServer.Start();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var registryBefore = await File.ReadAllBytesAsync(registryPath);
            var oldRequests = companion.Requests.Count;

            var response = await client.PutAsync(
                $"/api/devices/{deviceId}",
                new { displayName = "Should Not Save", host = "127.0.0.1", port = impostor.Port });

            Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
            var error = response.Json();
            Assert.Equal("identity-changed", error.GetProperty("code").GetString());
            Assert.DoesNotContain(companion.DeviceToken, response.RawBody, StringComparison.Ordinal);
            Assert.DoesNotContain(impostor.DeviceToken, response.RawBody, StringComparison.Ordinal);
            Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));
            Assert.Empty(impostor.Requests);
            Assert.Equal(oldRequests, companion.Requests.Count);

            var storedAfter = ReadRemoteDevice(await File.ReadAllTextAsync(registryPath));
            Assert.Equal("Managed PC", storedAfter.GetProperty("displayName").GetString());
            Assert.Equal(companion.Port, storedAfter.GetProperty("port").GetInt32());
            Assert.Equal(companion.FullSpki, storedAfter.GetProperty("pinnedSpkiSha256").GetString());

            var tested = await client.PostAsync($"/api/devices/{deviceId}/test", null);
            Assert.Equal(HttpStatusCode.OK, tested.StatusCode);
            Assert.Equal("ready", tested.Json().GetProperty("state").GetString());
        }
        finally
        {
            await companion.DisposeAsync();
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_address_edit_to_unreachable_address_is_saved_and_reported_offline()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_address_edit_to_unreachable_address_is_saved_and_reported_offline));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var storedBefore = ReadRemoteDevice(await File.ReadAllTextAsync(registryPath));
            var closedPort = TestPaths.GetFreeTcpPort();

            var response = await client.PutAsync(
                $"/api/devices/{deviceId}",
                new { displayName = "Offline PC", port = closedPort });

            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            var body = response.Json();
            Assert.Equal("Offline PC", body.GetProperty("device").GetProperty("displayName").GetString());
            Assert.Equal(closedPort, body.GetProperty("device").GetProperty("port").GetInt32());
            var test = body.GetProperty("test");
            Assert.Equal(deviceId, test.GetProperty("deviceId").GetString());
            Assert.Equal("device-offline", test.GetProperty("state").GetString());

            var storedAfter = ReadRemoteDevice(await File.ReadAllTextAsync(registryPath));
            Assert.Equal("Offline PC", storedAfter.GetProperty("displayName").GetString());
            Assert.Equal("127.0.0.1", storedAfter.GetProperty("host").GetString());
            Assert.Equal(closedPort, storedAfter.GetProperty("port").GetInt32());
            Assert.Equal(storedBefore.GetProperty("pinnedSpkiSha256").GetString(), storedAfter.GetProperty("pinnedSpkiSha256").GetString());
            Assert.Equal(storedBefore.GetProperty("protectedDeviceToken").GetString(), storedAfter.GetProperty("protectedDeviceToken").GetString());
            Assert.Equal(storedBefore.GetProperty("addedAt").GetString(), storedAfter.GetProperty("addedAt").GetString());
            Assert.Equal(storedBefore.GetProperty("pairedAt").GetString(), storedAfter.GetProperty("pairedAt").GetString());

            var listing = await client.GetAsync("/api/devices");
            var listed = listing.Json().GetProperty("devices").EnumerateArray()
                .Single(device => device.GetProperty("id").GetString() == deviceId);
            Assert.Equal(closedPort, listed.GetProperty("port").GetInt32());
            Assert.Equal("Offline PC", listed.GetProperty("displayName").GetString());
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_rejects_edit_for_local_unknown_and_invalid_requests()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_rejects_edit_for_local_unknown_and_invalid_requests));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var registryBefore = await File.ReadAllBytesAsync(registryPath);

            var local = await client.PutAsync("/api/devices/local", new { displayName = "Nope" });
            Assert.Equal(HttpStatusCode.Forbidden, local.StatusCode);
            Assert.Equal("local-device-immutable", local.Json().GetProperty("code").GetString());

            foreach (var id in new[] { "not-a-guid", Guid.Empty.ToString("D"), Guid.NewGuid().ToString("D") })
            {
                var response = await client.PutAsync($"/api/devices/{id}", new { displayName = "Nope" });
                Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
                Assert.Equal("device-not-found", response.Json().GetProperty("code").GetString());
            }

            var invalidBodies = new object?[]
            {
                new { },
                new { displayName = "   " },
                new { displayName = new string('x', 257) },
                new { host = "  " },
                new { host = "bad host" },
                new { port = 0 },
                new { port = 65536 },
                new { displayName = 42 }
            };
            foreach (var body in invalidBodies)
            {
                var response = await client.PutAsync($"/api/devices/{deviceId}", body);
                Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
                Assert.Equal("invalid-request", response.Json().GetProperty("code").GetString());
            }

            var malformed = await client.PutAsync($"/api/devices/{deviceId}", "{not json");
            Assert.Equal(HttpStatusCode.BadRequest, malformed.StatusCode);
            Assert.Equal("invalid-request", malformed.Json().GetProperty("code").GetString());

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
        string pairingCode = "EDIT0001")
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

    private static JsonElement ReadRemoteDevice(string registryJson)
    {
        using var registry = JsonDocument.Parse(registryJson);
        return registry.RootElement.GetProperty("devices").EnumerateArray()
            .Single(device => device.GetProperty("kind").GetString() == "remote")
            .Clone();
    }
}
