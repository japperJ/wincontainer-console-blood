using System.Diagnostics;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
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
        companion.AppVersion = "WinContainers WSLC";
        companion.WslcVersion = "wslc 3.0.5.0-test";
        companion.AgentVersion = "2.3.4-agent";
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
            Assert.Equal("WinContainers WSLC", body.GetProperty("wincontainerVersion").GetString());
            Assert.Equal("wslc 3.0.5.0-test", body.GetProperty("wslcVersion").GetString());
            Assert.Equal(ConsoleBuildInfo.Version, body.GetProperty("gatewayVersion").GetString());
            Assert.Equal("2.3.4-agent", body.GetProperty("agentVersion").GetString());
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
    public async Task Gateway_test_classifies_api_health_and_container_listing_failures_without_modifying_registry()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_test_classifies_api_health_and_container_listing_failures_without_modifying_registry));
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

            companion.ApiHealthStatusCode = 403;
            await AssertTestStateAsync(client, companion, deviceId, "pairing-revoked");
            companion.ApiHealthStatusCode = 404;
            await AssertTestStateAsync(client, companion, deviceId, "incompatible-companion");
            companion.ApiHealthStatusCode = 200;

            companion.ApiHealthOk = false;
            await AssertTestStateAsync(client, companion, deviceId, "wincontainer-not-running");
            companion.ApiHealthOk = true;

            companion.ContainersStatusCode = 502;
            await AssertTestStateAsync(client, companion, deviceId, "wincontainer-not-running");
            companion.ContainersStatusCode = 404;
            await AssertTestStateAsync(client, companion, deviceId, "incompatible-companion");

            Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_test_reports_pairing_revoked_without_contacting_device_when_stored_token_cannot_be_decrypted()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_test_reports_pairing_revoked_without_contacting_device_when_stored_token_cannot_be_decrypted));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        try
        {
            var firstGateway = await GatewayProcess.StartAsync(port, stateDirectory);
            string deviceId;
            try
            {
                using var firstClient = new GatewayClient(port);
                deviceId = await PairAsync(firstClient, companion);
            }
            finally
            {
                await firstGateway.DisposeAsync();
            }

            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var registry = JsonNode.Parse(await File.ReadAllTextAsync(registryPath))!;
            var remote = registry["devices"]!.AsArray()
                .Single(device => device!["kind"]!.GetValue<string>() == "remote")!;
            remote["protectedDeviceToken"] = Convert.ToBase64String(RandomNumberGenerator.GetBytes(64));
            await File.WriteAllTextAsync(registryPath, registry.ToJsonString());

            var restartedPort = TestPaths.GetFreeTcpPort();
            await using var restartedGateway = await GatewayProcess.StartAsync(restartedPort, stateDirectory);
            using var client = new GatewayClient(restartedPort);
            var registryBefore = await File.ReadAllBytesAsync(registryPath);
            var requestCountBefore = companion.Requests.Count;

            var response = await client.PostAsync($"/api/devices/{deviceId}/test", null);

            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal("pairing-revoked", response.Json().GetProperty("state").GetString());
            Assert.Equal(requestCountBefore, companion.Requests.Count);
            Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_keeps_device_secrets_out_of_responses_registry_and_diagnostics_logs()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_keeps_device_secrets_out_of_responses_registry_and_diagnostics_logs));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        const string pairingCode = "LOGSECRT";
        await using var companion = StubCompanionServer.Start();
        var originalPin = companion.FullSpki;
        var originalFingerprint = companion.Fingerprint;
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);

            var pairResponse = await client.PostAsync("/api/devices", new
            {
                displayName = "Secret Test PC",
                host = "127.0.0.1",
                port = companion.Port,
                pairingCode,
                fingerprint = companion.Fingerprint
            });
            Assert.Equal(HttpStatusCode.Created, pairResponse.StatusCode);
            var deviceId = pairResponse.Json().GetProperty("device").GetProperty("id").GetString()!;

            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var registryAfterPair = await File.ReadAllTextAsync(registryPath);
            Assert.DoesNotContain(companion.DeviceToken, registryAfterPair, StringComparison.Ordinal);
            Assert.DoesNotContain(pairingCode, registryAfterPair, StringComparison.Ordinal);
            var protectedToken = JsonNode.Parse(registryAfterPair)!["devices"]!.AsArray()
                .Single(device => device!["kind"]!.GetValue<string>() == "remote")!["protectedDeviceToken"]!
                .GetValue<string>();

            var listResponse = await client.GetAsync("/api/devices");
            Assert.Equal(HttpStatusCode.OK, listResponse.StatusCode);

            var renameResponse = await client.PutAsync($"/api/devices/{deviceId}", new { displayName = "Renamed PC" });
            Assert.Equal(HttpStatusCode.OK, renameResponse.StatusCode);
            Assert.False(renameResponse.Json().TryGetProperty("test", out _));

            var testResponse = await client.PostAsync($"/api/devices/{deviceId}/test", null);
            Assert.Equal(HttpStatusCode.OK, testResponse.StatusCode);
            Assert.Equal("ready", testResponse.Json().GetProperty("state").GetString());

            companion.RotateCertificate();
            var rotatedPin = companion.FullSpki;
            var rotatedFingerprint = companion.Fingerprint;
            var registryBeforeConflict = await File.ReadAllBytesAsync(registryPath);
            var conflictResponse = await client.PutAsync($"/api/devices/{deviceId}", new { host = "localhost" });
            Assert.Equal(HttpStatusCode.Conflict, conflictResponse.StatusCode);
            Assert.Equal("identity-changed", conflictResponse.Json().GetProperty("code").GetString());
            Assert.Equal(registryBeforeConflict, await File.ReadAllBytesAsync(registryPath));

            var identityResponse = await client.PostAsync($"/api/devices/{deviceId}/test", null);
            Assert.Equal(HttpStatusCode.OK, identityResponse.StatusCode);
            Assert.Equal("identity-changed", identityResponse.Json().GetProperty("state").GetString());

            var listAfterIdentityChange = await client.GetAsync("/api/devices");
            Assert.Equal(HttpStatusCode.OK, listAfterIdentityChange.StatusCode);

            var deleteResponse = await client.DeleteAsync($"/api/devices/{deviceId}");
            Assert.Equal(HttpStatusCode.OK, deleteResponse.StatusCode);
            Assert.Equal("local", deleteResponse.Json().GetProperty("activeDeviceId").GetString());

            var logs = await gateway.StopAsync();
            var registryAfterDelete = await File.ReadAllTextAsync(registryPath);

            var secrets = new[]
            {
                companion.DeviceToken,
                protectedToken,
                pairingCode,
                originalPin,
                rotatedPin,
                originalFingerprint,
                rotatedFingerprint
            };
            foreach (var payload in new[]
            {
                pairResponse.RawBody,
                listResponse.RawBody,
                renameResponse.RawBody,
                testResponse.RawBody,
                conflictResponse.RawBody,
                identityResponse.RawBody,
                listAfterIdentityChange.RawBody,
                deleteResponse.RawBody,
                logs.StandardOutput,
                logs.StandardError,
                registryAfterDelete
            })
            {
                foreach (var secret in secrets)
                {
                    Assert.DoesNotContain(secret, payload, StringComparison.OrdinalIgnoreCase);
                }
            }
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

    [Fact]
    public async Task Gateway_test_reports_only_available_or_useful_versions_for_each_component()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_test_reports_only_available_or_useful_versions_for_each_component));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);

            companion.AppVersion = "unknown";
            companion.WslcVersion = "not available";
            companion.AgentVersion = " ";
            var unavailable = await client.PostAsync($"/api/devices/{deviceId}/test", null);
            Assert.Equal(HttpStatusCode.OK, unavailable.StatusCode);
            var unavailableBody = unavailable.Json();
            Assert.Equal("ready", unavailableBody.GetProperty("state").GetString());
            Assert.False(unavailableBody.TryGetProperty("wincontainerVersion", out _));
            Assert.False(unavailableBody.TryGetProperty("wslcVersion", out _));
            Assert.False(unavailableBody.TryGetProperty("agentVersion", out _));
            Assert.Equal(ConsoleBuildInfo.Version, unavailableBody.GetProperty("gatewayVersion").GetString());

            companion.AppVersion = null;
            companion.WslcVersion = "wslc 4.0.0.0";
            companion.AgentVersion = null;
            var missing = await client.PostAsync($"/api/devices/{deviceId}/test", null);
            Assert.Equal(HttpStatusCode.OK, missing.StatusCode);
            var missingBody = missing.Json();
            Assert.Equal("ready", missingBody.GetProperty("state").GetString());
            Assert.False(missingBody.TryGetProperty("wincontainerVersion", out _));
            Assert.Equal("wslc 4.0.0.0", missingBody.GetProperty("wslcVersion").GetString());
            Assert.False(missingBody.TryGetProperty("agentVersion", out _));
            Assert.Equal(ConsoleBuildInfo.Version, missingBody.GetProperty("gatewayVersion").GetString());

            companion.AppVersion = "WinContainers WSLC";
            companion.WslcVersion = "";
            companion.AgentVersion = "1.0.0-agent";
            var partial = await client.PostAsync($"/api/devices/{deviceId}/test", null);
            Assert.Equal(HttpStatusCode.OK, partial.StatusCode);
            var partialBody = partial.Json();
            Assert.Equal("ready", partialBody.GetProperty("state").GetString());
            Assert.Equal("WinContainers WSLC", partialBody.GetProperty("wincontainerVersion").GetString());
            Assert.False(partialBody.TryGetProperty("wslcVersion", out _));
            Assert.Equal("1.0.0-agent", partialBody.GetProperty("agentVersion").GetString());
            Assert.Equal(ConsoleBuildInfo.Version, partialBody.GetProperty("gatewayVersion").GetString());
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_probes_real_companion_agent_end_to_end_and_reflects_upstream_and_unpair_changes()
    {
        const string testName = nameof(Gateway_probes_real_companion_agent_end_to_end_and_reflects_upstream_and_unpair_changes);
        var tempDirectory = TestPaths.NewTempDirectory(testName);
        var gatewayStateDirectory = Path.Combine(tempDirectory, "gateway");
        var agentStateDirectory = Path.Combine(tempDirectory, "agent");
        var gatewayPort = TestPaths.GetFreeTcpPort();
        var agentPort = TestPaths.GetFreeTcpPort();
        var healthy = 1;
        try
        {
            await using var upstream = StubUpstreamServer.Start(request => request.Path switch
            {
                "/api/health" when Volatile.Read(ref healthy) == 1 => JsonResponse(
                    200,
                    """{"ok":true,"wslcAvailable":true,"wslcVersion":"1.2.3-real","appVersion":"WinContainers WSLC"}"""),
                "/api/containers" when Volatile.Read(ref healthy) == 1 => JsonResponse(
                    200,
                    """{"output":"[{\"ID\":\"a\"},{\"ID\":\"b\"}]"}"""),
                _ => new StubResponse { StatusCode = 502, Body = Encoding.UTF8.GetBytes("upstream unavailable") }
            });
            await using var agent = await AgentProcess.StartAsync(agentPort, agentStateDirectory, upstream.BaseUri);
            using var certificate = TestPaths.GetServedCertificate(agentPort);
            var fingerprint = TestPaths.FormatShortSpkiFingerprint(
                TestPaths.ComputeFullSpkiSha256Hex(certificate));
            var pairingCode = await AgentPairingTests.IssuePairingCodeAsync(agentStateDirectory, agentPort);

            await using var gateway = await GatewayProcess.StartAsync(gatewayPort, gatewayStateDirectory);
            using var client = new GatewayClient(gatewayPort);
            var createResponse = await client.PostAsync("/api/devices", new
            {
                displayName = "Real Agent PC",
                host = "127.0.0.1",
                port = agentPort,
                pairingCode,
                fingerprint
            });

            Assert.Equal(HttpStatusCode.Created, createResponse.StatusCode);
            var createBody = createResponse.Json();
            var deviceId = createBody.GetProperty("device").GetProperty("id").GetString()!;
            var initialTest = createBody.GetProperty("test");
            Assert.Equal("ready", initialTest.GetProperty("state").GetString());
            Assert.Equal("WinContainers WSLC", initialTest.GetProperty("wincontainerVersion").GetString());
            Assert.Equal("1.2.3-real", initialTest.GetProperty("wslcVersion").GetString());
            Assert.Equal(ConsoleBuildInfo.Version, initialTest.GetProperty("gatewayVersion").GetString());
            Assert.Equal(ConsoleBuildInfo.Version, initialTest.GetProperty("agentVersion").GetString());
            Assert.Equal(2, initialTest.GetProperty("containerCount").GetInt32());

            var registryPath = Path.Combine(gatewayStateDirectory, "registry.json");
            var registryBefore = await File.ReadAllBytesAsync(registryPath);

            Volatile.Write(ref healthy, 0);
            var stoppedTest = await client.PostAsync($"/api/devices/{deviceId}/test", null);
            Assert.Equal(HttpStatusCode.OK, stoppedTest.StatusCode);
            var stoppedBody = stoppedTest.Json();
            Assert.Equal("wincontainer-not-running", stoppedBody.GetProperty("state").GetString());
            Assert.False(stoppedBody.TryGetProperty("wincontainerVersion", out _));
            Assert.False(stoppedBody.TryGetProperty("wslcVersion", out _));
            Assert.False(stoppedBody.TryGetProperty("gatewayVersion", out _));
            Assert.False(stoppedBody.TryGetProperty("agentVersion", out _));
            Assert.False(stoppedBody.TryGetProperty("containerCount", out _));

            var unpair = await AgentProcess.RunCliAsync(
            [
                "agent", "unpair",
                "--state-dir", agentStateDirectory,
                "--port", agentPort.ToString(System.Globalization.CultureInfo.InvariantCulture)
            ]);
            Assert.Equal(0, unpair.ExitCode);

            var revokedTest = await client.PostAsync($"/api/devices/{deviceId}/test", null);
            Assert.Equal(HttpStatusCode.OK, revokedTest.StatusCode);
            var revokedBody = revokedTest.Json();
            Assert.Equal("pairing-revoked", revokedBody.GetProperty("state").GetString());
            Assert.False(revokedBody.TryGetProperty("wincontainerVersion", out _));
            Assert.False(revokedBody.TryGetProperty("wslcVersion", out _));
            Assert.False(revokedBody.TryGetProperty("gatewayVersion", out _));
            Assert.False(revokedBody.TryGetProperty("agentVersion", out _));
            Assert.False(revokedBody.TryGetProperty("containerCount", out _));

            Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    private static StubResponse JsonResponse(int statusCode, string body)
    {
        var response = new StubResponse { StatusCode = statusCode, Body = Encoding.UTF8.GetBytes(body) };
        response.AddHeader("Content-Type", "application/json");
        return response;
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
        Assert.False(body.TryGetProperty("wincontainerVersion", out _));
        Assert.False(body.TryGetProperty("wslcVersion", out _));
        Assert.False(body.TryGetProperty("gatewayVersion", out _));
        Assert.False(body.TryGetProperty("agentVersion", out _));
        Assert.False(body.TryGetProperty("containerCount", out _));
    }
}
