using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class AgentPairingTests
{
    [Fact]
    public async Task Pair_endpoint_succeeds_once_with_code_while_upstream_is_unavailable_and_returns_token_and_device_id()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Pair_endpoint_succeeds_once_with_code_while_upstream_is_unavailable_and_returns_token_and_device_id));
        var agentPort = TestPaths.GetFreeTcpPort();
        var unavailableUpstreamPort = TestPaths.GetFreeTcpPort();
        var upstream = $"http://127.0.0.1:{unavailableUpstreamPort}";
        await using var agent = await AgentProcess.StartAsync(agentPort, stateDirectory, upstream);
        try
        {
            var pairCli = await AgentProcess.RunCliAsync(
                ["agent", "pair", "--state-dir", stateDirectory, "--port", agentPort.ToString(System.Globalization.CultureInfo.InvariantCulture), "--upstream", upstream]);
            Assert.Equal(0, pairCli.ExitCode);
            using var pairOutput = JsonDocument.Parse(pairCli.StandardOutput);
            var pairingCode = pairOutput.RootElement.GetProperty("pairingCode").GetString()!;

            using var client = TestPaths.CreateAgentHttpClient();
            using var response = await client.PostAsync(
                $"https://127.0.0.1:{agentPort}/agent/pair",
                new StringContent(
                    JsonSerializer.Serialize(new { pairingCode }),
                    Encoding.UTF8,
                    "application/json"));

            var body = await response.Content.ReadAsStringAsync();
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            using var payload = JsonDocument.Parse(body);
            var root = payload.RootElement;
            var deviceId = Guid.Parse(root.GetProperty("deviceId").GetString()!);
            Assert.NotEqual(Guid.Empty, deviceId);
            Assert.Equal("1", root.GetProperty("protocolVersion").GetString());

            var token = root.GetProperty("deviceToken").GetString();
            Assert.False(string.IsNullOrWhiteSpace(token));
            var tokenBytes = Convert.FromBase64String(token!);
            Assert.Equal(32, tokenBytes.Length);

            using var state = JsonDocument.Parse(await File.ReadAllTextAsync(Path.Combine(stateDirectory, "state.json")));
            Assert.Equal(deviceId, state.RootElement.GetProperty("deviceId").GetGuid());
            var expectedTokenHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token!)));
            Assert.Equal(expectedTokenHash, state.RootElement.GetProperty("deviceTokenHash").GetString());

            foreach (var file in Directory.EnumerateFiles(stateDirectory, "*", SearchOption.AllDirectories))
            {
                var bytes = await File.ReadAllBytesAsync(file);
                Assert.Equal(-1, bytes.AsSpan().IndexOf(Encoding.UTF8.GetBytes(token!)));
                Assert.Equal(-1, bytes.AsSpan().IndexOf(Encoding.UTF8.GetBytes(pairingCode)));
            }
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    [Fact]
    public async Task Pair_endpoint_rejects_invalid_and_expired_codes_as_structured_errors_without_token()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Pair_endpoint_rejects_invalid_and_expired_codes_as_structured_errors_without_token));
        var agentPort = TestPaths.GetFreeTcpPort();
        await using var agent = await AgentProcess.StartAsync(agentPort, stateDirectory);
        try
        {
            var code = await IssuePairingCodeAsync(stateDirectory, agentPort);
            using var client = TestPaths.CreateAgentHttpClient();

            var invalidCode = code == "AAAAAAAA" ? "BBBBBBBB" : "AAAAAAAA";
            using (var invalid = await PostPairAsync(client, agentPort, invalidCode))
            {
                var body = await invalid.Content.ReadAsStringAsync();
                Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
                AssertStructuredError(body, "invalid-pairing-code");
                Assert.DoesNotContain(invalidCode, body);
            }

            var statePath = Path.Combine(stateDirectory, "state.json");
            var stateNode = System.Text.Json.Nodes.JsonNode.Parse(await File.ReadAllTextAsync(statePath))!.AsObject();
            stateNode["pairingCodeExpiresAt"] = DateTimeOffset.UtcNow.AddMinutes(-1).ToString("O");
            await File.WriteAllTextAsync(statePath, stateNode.ToJsonString());

            using (var expired = await PostPairAsync(client, agentPort, code))
            {
                var body = await expired.Content.ReadAsStringAsync();
                Assert.Equal(HttpStatusCode.Gone, expired.StatusCode);
                AssertStructuredError(body, "pairing-code-expired");
                Assert.DoesNotContain(code, body);
            }

            using var state = JsonDocument.Parse(await File.ReadAllTextAsync(statePath));
            Assert.False(state.RootElement.TryGetProperty("deviceTokenHash", out _));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    [Fact]
    public async Task Pair_endpoint_accepts_a_code_only_once_and_reuse_returns_structured_error()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Pair_endpoint_accepts_a_code_only_once_and_reuse_returns_structured_error));
        var agentPort = TestPaths.GetFreeTcpPort();
        await using var agent = await AgentProcess.StartAsync(agentPort, stateDirectory);
        try
        {
            var code = await IssuePairingCodeAsync(stateDirectory, agentPort);
            using var client = TestPaths.CreateAgentHttpClient();

            string token;
            using (var first = await PostPairAsync(client, agentPort, code))
            {
                Assert.Equal(HttpStatusCode.OK, first.StatusCode);
                using var payload = JsonDocument.Parse(await first.Content.ReadAsStringAsync());
                token = payload.RootElement.GetProperty("deviceToken").GetString()!;
            }

            using (var reused = await PostPairAsync(client, agentPort, code))
            {
                var body = await reused.Content.ReadAsStringAsync();
                Assert.Equal(HttpStatusCode.Conflict, reused.StatusCode);
                AssertStructuredError(body, "pairing-code-used");
            }

            var stateText = await File.ReadAllTextAsync(Path.Combine(stateDirectory, "state.json"));
            using var state = JsonDocument.Parse(stateText);
            var expectedHash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)));
            Assert.Equal(expectedHash, state.RootElement.GetProperty("deviceTokenHash").GetString());
            Assert.DoesNotContain(token, stateText);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    [Fact]
    public async Task Protected_routes_require_token_and_repair_revokes_old_token_immediately()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Protected_routes_require_token_and_repair_revokes_old_token_immediately));
        var agentPort = TestPaths.GetFreeTcpPort();
        var upstream = $"http://127.0.0.1:{TestPaths.GetFreeTcpPort()}";
        await using var agent = await AgentProcess.StartAsync(agentPort, stateDirectory, upstream);
        try
        {
            using var client = TestPaths.CreateAgentHttpClient();
            var firstCode = await IssuePairingCodeAsync(stateDirectory, agentPort);
            string firstToken;
            Guid firstDeviceId;
            using (var firstPair = await PostPairAsync(client, agentPort, firstCode))
            {
                Assert.Equal(HttpStatusCode.OK, firstPair.StatusCode);
                using var payload = JsonDocument.Parse(await firstPair.Content.ReadAsStringAsync());
                firstToken = payload.RootElement.GetProperty("deviceToken").GetString()!;
                firstDeviceId = payload.RootElement.GetProperty("deviceId").GetGuid();
            }

            using (var health = await client.GetAsync($"https://127.0.0.1:{agentPort}/agent/health"))
            {
                Assert.Equal(HttpStatusCode.OK, health.StatusCode);
                using var payload = JsonDocument.Parse(await health.Content.ReadAsStringAsync());
                Assert.Equal(3, payload.RootElement.EnumerateObject().Count());
                Assert.Equal(ConsoleBuildInfo.Version, payload.RootElement.GetProperty("version").GetString());
            }

            foreach (var path in new[] { "/api/containers", "/mcp", "/agent/unknown" })
            {
                using var missing = await SendAsync(client, HttpMethod.Get, agentPort, path, null);
                Assert.Equal(HttpStatusCode.Unauthorized, missing.StatusCode);
                AssertStructuredError(await missing.Content.ReadAsStringAsync(), "unauthorized");

                using var invalid = await SendAsync(client, HttpMethod.Get, agentPort, path, "not-a-real-token");
                Assert.Equal(HttpStatusCode.Unauthorized, invalid.StatusCode);
                AssertStructuredError(await invalid.Content.ReadAsStringAsync(), "unauthorized");

                using var valid = await SendAsync(client, HttpMethod.Get, agentPort, path, firstToken);
                var validBody = await valid.Content.ReadAsStringAsync();
                if (path == "/agent/unknown")
                {
                    Assert.Equal(HttpStatusCode.NotFound, valid.StatusCode);
                    AssertStructuredError(validBody, "not-found");
                }
                else
                {
                    Assert.Equal(HttpStatusCode.BadGateway, valid.StatusCode);
                    AssertStructuredError(validBody, "upstream-unavailable");
                }
            }

            var secondCode = await IssuePairingCodeAsync(stateDirectory, agentPort);
            string secondToken;
            using (var secondPair = await PostPairAsync(client, agentPort, secondCode))
            {
                Assert.Equal(HttpStatusCode.OK, secondPair.StatusCode);
                using var payload = JsonDocument.Parse(await secondPair.Content.ReadAsStringAsync());
                secondToken = payload.RootElement.GetProperty("deviceToken").GetString()!;
                Assert.Equal(firstDeviceId, payload.RootElement.GetProperty("deviceId").GetGuid());
            }

            Assert.NotEqual(firstToken, secondToken);

            using (var oldToken = await SendAsync(client, HttpMethod.Get, agentPort, "/api/containers", firstToken))
            {
                Assert.Equal(HttpStatusCode.Unauthorized, oldToken.StatusCode);
                AssertStructuredError(await oldToken.Content.ReadAsStringAsync(), "unauthorized");
            }

            using (var newToken = await SendAsync(client, HttpMethod.Get, agentPort, "/api/containers", secondToken))
            {
                Assert.Equal(HttpStatusCode.BadGateway, newToken.StatusCode);
                AssertStructuredError(await newToken.Content.ReadAsStringAsync(), "upstream-unavailable");
            }

            var stateText = await File.ReadAllTextAsync(Path.Combine(stateDirectory, "state.json"));
            using var state = JsonDocument.Parse(stateText);
            Assert.Equal(
                Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(secondToken))),
                state.RootElement.GetProperty("deviceTokenHash").GetString());
            Assert.DoesNotContain(firstToken, stateText);
            Assert.DoesNotContain(secondToken, stateText);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    [Fact]
    public async Task Unpair_revokes_token_immediately_and_status_reports_paired_state_without_secrets()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Unpair_revokes_token_immediately_and_status_reports_paired_state_without_secrets));
        var agentPort = TestPaths.GetFreeTcpPort();
        await using var agent = await AgentProcess.StartAsync(agentPort, stateDirectory);
        try
        {
            using var client = TestPaths.CreateAgentHttpClient();
            var code = await IssuePairingCodeAsync(stateDirectory, agentPort);
            string token;
            using (var pair = await PostPairAsync(client, agentPort, code))
            {
                Assert.Equal(HttpStatusCode.OK, pair.StatusCode);
                using var payload = JsonDocument.Parse(await pair.Content.ReadAsStringAsync());
                token = payload.RootElement.GetProperty("deviceToken").GetString()!;
            }

            var pairedStatus = await RunLifecycleCliAsync("status", stateDirectory, agentPort);
            Assert.Equal(0, pairedStatus.ExitCode);
            using (var status = JsonDocument.Parse(pairedStatus.StandardOutput))
            {
                Assert.Equal(6, status.RootElement.EnumerateObject().Count());
                Assert.True(status.RootElement.GetProperty("paired").GetBoolean());
                Assert.Equal($"https://0.0.0.0:{agentPort}", status.RootElement.GetProperty("listener").GetString());
                Assert.Equal("1", status.RootElement.GetProperty("protocolVersion").GetString());
                Assert.False(string.IsNullOrWhiteSpace(status.RootElement.GetProperty("fingerprint").GetString()));
                Assert.False(status.RootElement.TryGetProperty("pairingCode", out _));
                Assert.False(status.RootElement.TryGetProperty("deviceToken", out _));
            }

            Assert.DoesNotContain(token, pairedStatus.StandardOutput);
            Assert.DoesNotContain(code, pairedStatus.StandardOutput);

            var unpair = await RunLifecycleCliAsync("unpair", stateDirectory, agentPort);
            Assert.Equal(0, unpair.ExitCode);
            Assert.Equal(string.Empty, unpair.StandardError);
            using (var status = JsonDocument.Parse(unpair.StandardOutput))
            {
                Assert.False(status.RootElement.GetProperty("paired").GetBoolean());
                Assert.Equal($"https://0.0.0.0:{agentPort}", status.RootElement.GetProperty("listener").GetString());
            }

            Assert.DoesNotContain(token, unpair.StandardOutput);
            Assert.DoesNotContain(code, unpair.StandardOutput);

            using (var revoked = await SendAsync(client, HttpMethod.Get, agentPort, "/api/containers", token))
            {
                Assert.Equal(HttpStatusCode.Unauthorized, revoked.StatusCode);
                AssertStructuredError(await revoked.Content.ReadAsStringAsync(), "unauthorized");
            }

            var stateText = await File.ReadAllTextAsync(Path.Combine(stateDirectory, "state.json"));
            using (var state = JsonDocument.Parse(stateText))
            {
                Assert.False(state.RootElement.TryGetProperty("deviceTokenHash", out _));
                Assert.False(state.RootElement.TryGetProperty("pairingCodeHash", out _));
            }

            Assert.DoesNotContain(token, stateText);
            Assert.DoesNotContain(code, stateText);

            var secondUnpair = await RunLifecycleCliAsync("unpair", stateDirectory, agentPort);
            Assert.Equal(0, secondUnpair.ExitCode);
            using var secondStatus = JsonDocument.Parse(secondUnpair.StandardOutput);
            Assert.False(secondStatus.RootElement.GetProperty("paired").GetBoolean());
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    [Fact]
    public async Task Reset_revokes_token_clears_pairing_and_rotates_device_identity_and_spki()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Reset_revokes_token_clears_pairing_and_rotates_device_identity_and_spki));
        var agentPort = TestPaths.GetFreeTcpPort();
        await using var agent = await AgentProcess.StartAsync(agentPort, stateDirectory);
        try
        {
            using var client = TestPaths.CreateAgentHttpClient();
            var code = await IssuePairingCodeAsync(stateDirectory, agentPort);
            string token;
            Guid originalDeviceId;
            using (var pair = await PostPairAsync(client, agentPort, code))
            {
                Assert.Equal(HttpStatusCode.OK, pair.StatusCode);
                using var payload = JsonDocument.Parse(await pair.Content.ReadAsStringAsync());
                token = payload.RootElement.GetProperty("deviceToken").GetString()!;
                originalDeviceId = payload.RootElement.GetProperty("deviceId").GetGuid();
            }

            var originalFingerprint = await GetStatusFingerprintAsync(stateDirectory, agentPort);
            var reset = await RunLifecycleCliAsync("reset", stateDirectory, agentPort);
            Assert.Equal(0, reset.ExitCode);
            Assert.Equal(string.Empty, reset.StandardError);

            using (var status = JsonDocument.Parse(reset.StandardOutput))
            {
                Assert.False(status.RootElement.GetProperty("paired").GetBoolean());
                var resetFingerprint = status.RootElement.GetProperty("fingerprint").GetString();
                Assert.NotEqual(originalFingerprint, resetFingerprint);
            }

            Assert.DoesNotContain(token, reset.StandardOutput);
            Assert.DoesNotContain(code, reset.StandardOutput);

            using (var revoked = await SendAsync(client, HttpMethod.Get, agentPort, "/api/containers", token))
            {
                Assert.Equal(HttpStatusCode.Unauthorized, revoked.StatusCode);
                AssertStructuredError(await revoked.Content.ReadAsStringAsync(), "unauthorized");
            }

            var stateText = await File.ReadAllTextAsync(Path.Combine(stateDirectory, "state.json"));
            using (var state = JsonDocument.Parse(stateText))
            {
                Assert.NotEqual(originalDeviceId, state.RootElement.GetProperty("deviceId").GetGuid());
                Assert.False(state.RootElement.TryGetProperty("deviceTokenHash", out _));
                Assert.False(state.RootElement.TryGetProperty("pairingCodeHash", out _));
            }

            Assert.DoesNotContain(token, stateText);
            Assert.DoesNotContain(code, stateText);

            var restartedPort = TestPaths.GetFreeTcpPort();
            await using var restarted = await AgentProcess.StartAsync(restartedPort, stateDirectory);
            using var servedCertificate = TestPaths.GetServedCertificate(restartedPort);
            var servedFingerprint = TestPaths.FormatShortSpkiFingerprint(
                TestPaths.ComputeFullSpkiSha256Hex(servedCertificate));
            Assert.NotEqual(originalFingerprint, servedFingerprint);
            Assert.Equal(servedFingerprint, await GetStatusFingerprintAsync(stateDirectory, restartedPort));

            using var revokedAfterRestart = await SendAsync(client, HttpMethod.Get, restartedPort, "/api/containers", token);
            Assert.Equal(HttpStatusCode.Unauthorized, revokedAfterRestart.StatusCode);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    [Fact]
    public async Task Certificate_renewal_preserves_device_id_pairing_and_active_token()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Certificate_renewal_preserves_device_id_pairing_and_active_token));
        var agentPort = TestPaths.GetFreeTcpPort();
        var upstream = $"http://127.0.0.1:{TestPaths.GetFreeTcpPort()}";
        await using var agent = await AgentProcess.StartAsync(agentPort, stateDirectory, upstream);
        try
        {
            using var client = TestPaths.CreateAgentHttpClient();
            var code = await IssuePairingCodeAsync(stateDirectory, agentPort);
            string token;
            Guid deviceId;
            using (var pair = await PostPairAsync(client, agentPort, code))
            {
                Assert.Equal(HttpStatusCode.OK, pair.StatusCode);
                using var payload = JsonDocument.Parse(await pair.Content.ReadAsStringAsync());
                token = payload.RootElement.GetProperty("deviceToken").GetString()!;
                deviceId = payload.RootElement.GetProperty("deviceId").GetGuid();
            }

            var stateBefore = await File.ReadAllTextAsync(Path.Combine(stateDirectory, "state.json"));
            var fingerprintBefore = await GetStatusFingerprintAsync(stateDirectory, agentPort);

            var renewal = await RunLifecycleCliAsync("renew-cert", stateDirectory, agentPort);
            Assert.Equal(0, renewal.ExitCode);
            Assert.Equal(string.Empty, renewal.StandardError);
            using (var status = JsonDocument.Parse(renewal.StandardOutput))
            {
                Assert.True(status.RootElement.GetProperty("paired").GetBoolean());
                Assert.Equal(fingerprintBefore, status.RootElement.GetProperty("fingerprint").GetString());
            }

            Assert.DoesNotContain(token, renewal.StandardOutput);
            Assert.Equal(stateBefore, await File.ReadAllTextAsync(Path.Combine(stateDirectory, "state.json")));

            using (var accepted = await SendAsync(client, HttpMethod.Get, agentPort, "/api/containers", token))
            {
                Assert.Equal(HttpStatusCode.BadGateway, accepted.StatusCode);
                AssertStructuredError(await accepted.Content.ReadAsStringAsync(), "upstream-unavailable");
            }

            using var state = JsonDocument.Parse(stateBefore);
            Assert.Equal(deviceId, state.RootElement.GetProperty("deviceId").GetGuid());
            Assert.Equal(
                Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token))),
                state.RootElement.GetProperty("deviceTokenHash").GetString());

            using var statusAfterRenewal = JsonDocument.Parse((await RunLifecycleCliAsync("status", stateDirectory, agentPort)).StandardOutput);
            Assert.True(statusAfterRenewal.RootElement.GetProperty("paired").GetBoolean());
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    [Fact]
    public async Task Agent_process_logs_and_cli_outputs_never_expose_pairing_code_or_device_token()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Agent_process_logs_and_cli_outputs_never_expose_pairing_code_or_device_token));
        var agentPort = TestPaths.GetFreeTcpPort();
        var upstream = $"http://127.0.0.1:{TestPaths.GetFreeTcpPort()}";
        var agent = await AgentProcess.StartAsync(agentPort, stateDirectory, upstream);
        var stopped = false;
        try
        {
            using var client = TestPaths.CreateAgentHttpClient();
            var code = await IssuePairingCodeAsync(stateDirectory, agentPort);
            string token;
            using (var pair = await PostPairAsync(client, agentPort, code))
            {
                Assert.Equal(HttpStatusCode.OK, pair.StatusCode);
                using var payload = JsonDocument.Parse(await pair.Content.ReadAsStringAsync());
                token = payload.RootElement.GetProperty("deviceToken").GetString()!;
            }

            using (var authorized = await SendAsync(client, HttpMethod.Get, agentPort, "/api/containers", token))
            {
                Assert.Equal(HttpStatusCode.BadGateway, authorized.StatusCode);
                AssertStructuredError(await authorized.Content.ReadAsStringAsync(), "upstream-unavailable");
            }

            var status = await RunLifecycleCliAsync("status", stateDirectory, agentPort);
            Assert.Equal(0, status.ExitCode);
            Assert.Equal(string.Empty, status.StandardError);
            Assert.DoesNotContain(token, status.StandardOutput);
            Assert.DoesNotContain(code, status.StandardOutput);

            var unpair = await RunLifecycleCliAsync("unpair", stateDirectory, agentPort);
            Assert.Equal(0, unpair.ExitCode);
            Assert.DoesNotContain(token, unpair.StandardOutput);
            Assert.DoesNotContain(code, unpair.StandardOutput);

            await agent.DisposeAsync();
            stopped = true;
            var agentOutput = await agent.StandardOutput;
            var agentErrors = await agent.StandardError;
            Assert.DoesNotContain(token, agentOutput);
            Assert.DoesNotContain(token, agentErrors);
            Assert.DoesNotContain(code, agentOutput);
            Assert.DoesNotContain(code, agentErrors);
        }
        finally
        {
            if (!stopped)
            {
                await agent.DisposeAsync();
            }

            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    private static async Task<string> GetStatusFingerprintAsync(string stateDirectory, int agentPort)
    {
        var result = await RunLifecycleCliAsync("status", stateDirectory, agentPort);
        Assert.Equal(0, result.ExitCode);
        using var status = JsonDocument.Parse(result.StandardOutput);
        return status.RootElement.GetProperty("fingerprint").GetString()!;
    }

    private static Task<CliResult> RunLifecycleCliAsync(string command, string stateDirectory, int agentPort)
    {
        return AgentProcess.RunCliAsync(
            ["agent", command, "--state-dir", stateDirectory, "--port", agentPort.ToString(System.Globalization.CultureInfo.InvariantCulture)]);
    }

    internal static async Task<HttpResponseMessage> SendAsync(
        HttpClient client,
        HttpMethod method,
        int agentPort,
        string path,
        string? bearerToken)
    {
        using var request = new HttpRequestMessage(method, $"https://127.0.0.1:{agentPort}{path}");
        if (bearerToken is not null)
        {
            request.Headers.TryAddWithoutValidation("Authorization", "Bearer " + bearerToken);
        }

        return await client.SendAsync(request);
    }

    internal static async Task<string> IssuePairingCodeAsync(string stateDirectory, int agentPort, string? upstream = null)
    {
        var arguments = new List<string>
        {
            "agent", "pair", "--state-dir", stateDirectory,
            "--port", agentPort.ToString(System.Globalization.CultureInfo.InvariantCulture)
        };
        if (upstream is not null)
        {
            arguments.Add("--upstream");
            arguments.Add(upstream);
        }

        var pairCli = await AgentProcess.RunCliAsync(arguments);
        Assert.Equal(0, pairCli.ExitCode);
        using var pairOutput = JsonDocument.Parse(pairCli.StandardOutput);
        return pairOutput.RootElement.GetProperty("pairingCode").GetString()!;
    }

    internal static Task<HttpResponseMessage> PostPairAsync(HttpClient client, int agentPort, string pairingCode)
    {
        return client.PostAsync(
            $"https://127.0.0.1:{agentPort}/agent/pair",
            new StringContent(
                JsonSerializer.Serialize(new { pairingCode }),
                Encoding.UTF8,
                "application/json"));
    }

    internal static void AssertStructuredError(string body, string expectedCode)
    {
        using var error = JsonDocument.Parse(body);
        Assert.False(string.IsNullOrWhiteSpace(error.RootElement.GetProperty("error").GetString()));
        Assert.Equal(expectedCode, error.RootElement.GetProperty("code").GetString());
        Assert.False(error.RootElement.TryGetProperty("deviceToken", out _));
        Assert.DoesNotContain("deviceToken", body, StringComparison.OrdinalIgnoreCase);
    }
}
