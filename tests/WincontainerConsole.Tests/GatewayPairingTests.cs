using System.Net;
using System.Security.Cryptography;
using System.Text.Json;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class GatewayPairingTests
{
    [Fact]
    public async Task Gateway_pairs_remote_device_after_fingerprint_match_and_stores_encrypted_token()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_pairs_remote_device_after_fingerprint_match_and_stores_encrypted_token));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        companion.ContainerCount = 2;
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);

            var response = await client.PostAsync("/api/devices", new
            {
                displayName = "Lab PC",
                host = "127.0.0.1",
                port = companion.Port,
                pairingCode = "ABC12345",
                fingerprint = companion.Fingerprint
            });

            Assert.Equal(HttpStatusCode.Created, response.StatusCode);
            Assert.DoesNotContain(companion.DeviceToken, response.RawBody, StringComparison.Ordinal);
            Assert.DoesNotContain(companion.FullSpki, response.RawBody, StringComparison.OrdinalIgnoreCase);

            var body = response.Json();
            var device = body.GetProperty("device");
            Assert.Equal(companion.DeviceId.ToString("D"), device.GetProperty("id").GetString());
            Assert.Equal("remote", device.GetProperty("kind").GetString());
            Assert.Equal("Lab PC", device.GetProperty("displayName").GetString());
            Assert.Equal("127.0.0.1", device.GetProperty("host").GetString());
            Assert.Equal(companion.Port, device.GetProperty("port").GetInt32());
            Assert.Equal("1", device.GetProperty("protocolVersion").GetString());
            Assert.True(device.TryGetProperty("addedAt", out _));
            Assert.True(device.TryGetProperty("updatedAt", out _));
            Assert.True(device.TryGetProperty("pairedAt", out _));
            foreach (var forbidden in new[] { "pinnedSpkiSha256", "protectedDeviceToken", "deviceToken", "token", "tokenHash" })
            {
                Assert.False(device.TryGetProperty(forbidden, out _));
            }

            var test = body.GetProperty("test");
            Assert.Equal(companion.DeviceId.ToString("D"), test.GetProperty("deviceId").GetString());
            Assert.Equal("ready", test.GetProperty("state").GetString());
            Assert.Equal("WinContainers WSLC", test.GetProperty("wincontainerVersion").GetString());
            Assert.Equal("1.2.3-test", test.GetProperty("wslcVersion").GetString());
            Assert.Equal(ConsoleBuildInfo.Version, test.GetProperty("gatewayVersion").GetString());
            Assert.Equal(ConsoleBuildInfo.Version, test.GetProperty("agentVersion").GetString());
            Assert.Equal(2, test.GetProperty("containerCount").GetInt32());

            var listing = await client.GetAsync("/api/devices");
            Assert.Equal(HttpStatusCode.OK, listing.StatusCode);
            Assert.Equal("local", listing.Json().GetProperty("activeDeviceId").GetString());
            Assert.Equal(2, listing.Json().GetProperty("devices").GetArrayLength());

            var registryText = await File.ReadAllTextAsync(Path.Combine(stateDirectory, "registry.json"));
            Assert.DoesNotContain(companion.DeviceToken, registryText, StringComparison.Ordinal);
            Assert.DoesNotContain("ABC12345", registryText, StringComparison.Ordinal);
            using var registry = JsonDocument.Parse(registryText);
            var stored = registry.RootElement.GetProperty("devices").EnumerateArray()
                .Single(element => element.GetProperty("kind").GetString() == "remote");
            Assert.Equal(companion.DeviceId.ToString("D"), stored.GetProperty("id").GetString());
            Assert.Equal(companion.FullSpki, stored.GetProperty("pinnedSpkiSha256").GetString());
            var protectedToken = stored.GetProperty("protectedDeviceToken").GetString();
            Assert.False(string.IsNullOrWhiteSpace(protectedToken));
            var unprotected = ProtectedData.Unprotect(
                Convert.FromBase64String(protectedToken!),
                optionalEntropy: null,
                DataProtectionScope.CurrentUser);
            Assert.Equal(companion.DeviceToken, System.Text.Encoding.UTF8.GetString(unprotected));

            var requests = companion.Requests;
            Assert.Equal("/agent/health", requests[0].Path);
            Assert.Equal("/agent/pair", requests[1].Path);
            Assert.Equal("POST", requests[1].Method);
            using var pairBody = JsonDocument.Parse(requests[1].Body);
            Assert.Equal("ABC12345", pairBody.RootElement.GetProperty("pairingCode").GetString());
            Assert.Null(requests[0].Authorization);
            Assert.Null(requests[1].Authorization);
            var apiRequests = requests.Where(request => request.Path.StartsWith("/api/")).ToArray();
            Assert.NotEmpty(apiRequests);
            Assert.All(apiRequests, request => Assert.Equal($"Bearer {companion.DeviceToken}", request.Authorization));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_rejects_fingerprint_mismatch_without_sending_pairing_code_or_storing_anything()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_rejects_fingerprint_mismatch_without_sending_pairing_code_or_storing_anything));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        using var otherCertificate = TestCertificates.CreateServerCertificate();
        var wrongFingerprint = TestPaths.FormatShortSpkiFingerprint(
            TestPaths.ComputeFullSpkiSha256Hex(otherCertificate));
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);

            var response = await client.PostAsync("/api/devices", new
            {
                displayName = "Wrong Pin PC",
                host = "127.0.0.1",
                port = companion.Port,
                pairingCode = "ABC12345",
                fingerprint = wrongFingerprint
            });

            Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
            var body = response.Json();
            Assert.Equal("identity-changed", body.GetProperty("code").GetString());
            Assert.DoesNotContain(companion.DeviceToken, response.RawBody, StringComparison.Ordinal);
            Assert.Empty(companion.Requests);

            var listing = await client.GetAsync("/api/devices");
            Assert.Equal(HttpStatusCode.OK, listing.StatusCode);
            Assert.Equal(1, listing.Json().GetProperty("devices").GetArrayLength());

            using var registry = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(stateDirectory, "registry.json")));
            var devices = registry.RootElement.GetProperty("devices").EnumerateArray().ToArray();
            Assert.Single(devices);
            Assert.Equal("local", devices[0].GetProperty("id").GetString());
            Assert.DoesNotContain(wrongFingerprint, await File.ReadAllTextAsync(Path.Combine(stateDirectory, "registry.json")), StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("ABC12345", await File.ReadAllTextAsync(Path.Combine(stateDirectory, "registry.json")), StringComparison.Ordinal);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Theory]
    [InlineData(400, "invalid-pairing-code")]
    [InlineData(409, "pairing-code-used")]
    [InlineData(410, "pairing-code-expired")]
    public async Task Gateway_propagates_pairing_failure_without_storing_pin_or_token(int statusCode, string errorCode)
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_propagates_pairing_failure_without_storing_pin_or_token));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        companion.PairStatusCode = statusCode;
        companion.PairErrorCode = errorCode;
        companion.PairErrorMessage = "The pairing code was rejected.";
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);

            var response = await client.PostAsync("/api/devices", new
            {
                displayName = "Rejected PC",
                host = "127.0.0.1",
                port = companion.Port,
                pairingCode = "BADCODE1",
                fingerprint = companion.Fingerprint
            });

            Assert.Equal(statusCode, (int)response.StatusCode);
            var body = response.Json();
            Assert.Equal(errorCode, body.GetProperty("code").GetString());
            Assert.DoesNotContain(companion.DeviceToken, response.RawBody, StringComparison.Ordinal);
            Assert.DoesNotContain("BADCODE1", response.RawBody, StringComparison.Ordinal);
            Assert.Contains(companion.Requests, request => request.Path == "/agent/pair");

            var listing = await client.GetAsync("/api/devices");
            Assert.Equal(1, listing.Json().GetProperty("devices").GetArrayLength());
            var registryText = await File.ReadAllTextAsync(Path.Combine(stateDirectory, "registry.json"));
            Assert.DoesNotContain(companion.DeviceId.ToString("D"), registryText, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(companion.FullSpki, registryText, StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_pairs_device_while_wincontainer_upstream_is_stopped()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_pairs_device_while_wincontainer_upstream_is_stopped));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        companion.ApiHealthStatusCode = 502;
        companion.ApiHealthErrorCode = "upstream-unavailable";
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);

            var response = await client.PostAsync("/api/devices", new
            {
                displayName = "Stopped Upstream PC",
                host = "127.0.0.1",
                port = companion.Port,
                pairingCode = "OFFLINE1",
                fingerprint = companion.Fingerprint
            });

            Assert.Equal(HttpStatusCode.Created, response.StatusCode);
            var body = response.Json();
            Assert.Equal(companion.DeviceId.ToString("D"), body.GetProperty("device").GetProperty("id").GetString());
            var test = body.GetProperty("test");
            Assert.Equal("wincontainer-not-running", test.GetProperty("state").GetString());
            Assert.False(test.TryGetProperty("wincontainerVersion", out _));
            Assert.False(test.TryGetProperty("wslcVersion", out _));
            Assert.False(test.TryGetProperty("gatewayVersion", out _));
            Assert.False(test.TryGetProperty("agentVersion", out _));
            Assert.False(test.TryGetProperty("containerCount", out _));

            var listing = await client.GetAsync("/api/devices");
            var devices = listing.Json().GetProperty("devices").EnumerateArray().ToArray();
            Assert.Contains(devices, device =>
                device.GetProperty("id").GetString() == companion.DeviceId.ToString("D") &&
                device.GetProperty("displayName").GetString() == "Stopped Upstream PC");
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_updates_existing_device_when_pairing_same_uuid_again()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_updates_existing_device_when_pairing_same_uuid_again));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        var firstToken = companion.DeviceToken;
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);

            var first = await client.PostAsync("/api/devices", new
            {
                displayName = "Original PC",
                host = "127.0.0.1",
                port = companion.Port,
                pairingCode = "FIRST123",
                fingerprint = companion.Fingerprint
            });
            Assert.Equal(HttpStatusCode.Created, first.StatusCode);
            var firstDevice = first.Json().GetProperty("device");
            var addedAt = firstDevice.GetProperty("addedAt").GetString();
            var firstUpdatedAt = DateTimeOffset.Parse(firstDevice.GetProperty("updatedAt").GetString()!);

            var secondToken = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
            companion.DeviceToken = secondToken;
            var second = await client.PostAsync("/api/devices", new
            {
                displayName = "Renamed PC",
                host = "127.0.0.1",
                port = companion.Port,
                pairingCode = "SECOND12",
                fingerprint = companion.Fingerprint
            });

            Assert.Equal(HttpStatusCode.OK, second.StatusCode);
            Assert.DoesNotContain(secondToken, second.RawBody, StringComparison.Ordinal);
            Assert.DoesNotContain(firstToken, second.RawBody, StringComparison.Ordinal);
            var secondDevice = second.Json().GetProperty("device");
            Assert.Equal(companion.DeviceId.ToString("D"), secondDevice.GetProperty("id").GetString());
            Assert.Equal("Renamed PC", secondDevice.GetProperty("displayName").GetString());
            Assert.Equal(addedAt, secondDevice.GetProperty("addedAt").GetString());
            var secondUpdatedAt = DateTimeOffset.Parse(secondDevice.GetProperty("updatedAt").GetString()!);
            Assert.True(secondUpdatedAt >= firstUpdatedAt);
            Assert.Equal("ready", second.Json().GetProperty("test").GetProperty("state").GetString());

            var listing = await client.GetAsync("/api/devices");
            var devices = listing.Json().GetProperty("devices").EnumerateArray().ToArray();
            Assert.Equal(2, devices.Length);
            Assert.Single(devices, device => device.GetProperty("id").GetString() == companion.DeviceId.ToString("D"));

            using var registry = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(stateDirectory, "registry.json")));
            var stored = registry.RootElement.GetProperty("devices").EnumerateArray()
                .Single(device => device.GetProperty("kind").GetString() == "remote");
            var unprotected = ProtectedData.Unprotect(
                Convert.FromBase64String(stored.GetProperty("protectedDeviceToken").GetString()!),
                optionalEntropy: null,
                DataProtectionScope.CurrentUser);
            Assert.Equal(secondToken, System.Text.Encoding.UTF8.GetString(unprotected));
            Assert.DoesNotContain(firstToken, await File.ReadAllTextAsync(Path.Combine(stateDirectory, "registry.json")), StringComparison.Ordinal);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Theory]
    [InlineData("", "127.0.0.1", 5443, "ABC12345", "AAAA BBBB CCCC DDDD EEEE FFFF 0000 1111")]
    [InlineData("Device", "", 5443, "ABC12345", "AAAA BBBB CCCC DDDD EEEE FFFF 0000 1111")]
    [InlineData("Device", "127.0.0.1", 0, "ABC12345", "AAAA BBBB CCCC DDDD EEEE FFFF 0000 1111")]
    [InlineData("Device", "127.0.0.1", 5443, "", "AAAA BBBB CCCC DDDD EEEE FFFF 0000 1111")]
    [InlineData("Device", "127.0.0.1", 5443, "ABC12345", "not-a-fingerprint")]
    [InlineData("Device", "127.0.0.1", 5443, "ABC12345", "AAAA BBBB")]
    public async Task Gateway_rejects_invalid_pairing_requests_without_contacting_device(
        string displayName,
        string host,
        int portValue,
        string pairingCode,
        string fingerprint)
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_rejects_invalid_pairing_requests_without_contacting_device));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);

            var response = await client.PostAsync("/api/devices", new
            {
                displayName,
                host,
                port = portValue,
                pairingCode,
                fingerprint
            });

            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            Assert.Equal("invalid-request", response.Json().GetProperty("code").GetString());
            Assert.Empty(companion.Requests);
            var listing = await client.GetAsync("/api/devices");
            Assert.Equal(1, listing.Json().GetProperty("devices").GetArrayLength());
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }
}
