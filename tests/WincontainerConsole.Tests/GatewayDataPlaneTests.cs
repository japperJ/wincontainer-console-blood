using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class GatewayDataPlaneTests
{
    [Fact]
    public async Task Gateway_data_plane_forwards_rest_requests_with_device_token_on_pin_match()
    {
        const string testName = nameof(Gateway_data_plane_forwards_rest_requests_with_device_token_on_pin_match);
        var tempDirectory = TestPaths.NewTempDirectory(testName);
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        const string requestBody = "{\"name\":\"demo\"}";
        await using var companion = StubCompanionServer.Start();
        companion.RequireToken = true;
        GatewayProcess? gateway = null;
        try
        {
            gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var registryBefore = await File.ReadAllBytesAsync(registryPath);
            var requestsBefore = companion.Requests.Count;
            companion.Responder = request =>
            {
                if (request.Method == "PATCH" &&
                    request.Path == "/api/containers/c1?force=true&tag=a%2Fb&empty=" &&
                    request.Body == requestBody &&
                    request.Authorization == "Bearer " + companion.DeviceToken &&
                    request.Headers.TryGetValue("X-Client", out var clientHeader) && clientHeader == "yes" &&
                    request.Headers.TryGetValue("Content-Type", out var contentType) && contentType == "text/plain; charset=utf-8")
                {
                    return new StubReply(
                        201,
                        "{\"accepted\":true}",
                        "application/json",
                        new Dictionary<string, string>
                        {
                            ["X-Upstream"] = "echo",
                            ["Set-Cookie"] = "sid=abc; Path=/"
                        });
                }

                return new StubReply(418, "{\"error\":\"unexpected forwarded request\"}");
            };

            var response = await SendRawAsync(
                port,
                "PATCH",
                $"/d/{deviceId}/api/containers/c1?force=true&tag=a%2Fb&empty=",
                requestBody,
                new[]
                {
                    ("Authorization", "Bearer client-supplied-token"),
                    ("X-Client", "yes"),
                    ("Content-Type", "text/plain; charset=utf-8"),
                    ("Accept", "application/json")
                });

            Assert.Equal(201, response.StatusCode);
            Assert.Contains("X-Upstream: echo", response.HeaderBlock, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("Set-Cookie: sid=abc; Path=/", response.HeaderBlock, StringComparison.OrdinalIgnoreCase);
            Assert.Equal("{\"accepted\":true}", response.Body);

            var forwarded = Assert.Single(companion.Requests.Skip(requestsBefore));
            Assert.Equal("PATCH", forwarded.Method);
            Assert.Equal("/api/containers/c1?force=true&tag=a%2Fb&empty=", forwarded.Path);
            Assert.Equal(requestBody, forwarded.Body);
            Assert.Equal("Bearer " + companion.DeviceToken, forwarded.Authorization);
            Assert.Equal($"127.0.0.1:{companion.Port}", forwarded.Headers["Host"]);
            Assert.Equal("yes", forwarded.Headers["X-Client"]);
            Assert.Equal("text/plain; charset=utf-8", forwarded.Headers["Content-Type"]);
            Assert.Equal("application/json", forwarded.Headers["Accept"]);
            Assert.DoesNotContain("client-supplied-token", string.Join(';', forwarded.Headers.Values), StringComparison.Ordinal);

            Assert.DoesNotContain(companion.DeviceToken, response.Body, StringComparison.Ordinal);
            Assert.DoesNotContain(companion.FullSpki, response.Body, StringComparison.OrdinalIgnoreCase);
            Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));

            var log = await gateway.StopAsync();
            Assert.DoesNotContain(companion.DeviceToken, log.StandardOutput + log.StandardError, StringComparison.Ordinal);
            Assert.DoesNotContain(companion.FullSpki, log.StandardOutput + log.StandardError, StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            if (gateway is not null)
            {
                await gateway.DisposeAsync();
            }

            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }
    [Fact]
    public async Task Gateway_data_plane_forwards_mcp_requests_with_protocol_headers_and_token()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_data_plane_forwards_mcp_requests_with_protocol_headers_and_token));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        const string initializeBody = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{}}";
        await using var companion = StubCompanionServer.Start();
        companion.RequireToken = true;
        GatewayProcess? gateway = null;
        try
        {
            gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            var requestsBefore = companion.Requests.Count;
            companion.Responder = request =>
            {
                if (request.Authorization != "Bearer " + companion.DeviceToken ||
                    request.Path != "/mcp" ||
                    !request.Headers.TryGetValue("MCP-Protocol-Version", out var protocolVersion) ||
                    protocolVersion != "2025-06-18")
                {
                    return new StubReply(418, "{\"error\":\"unexpected mcp request\"}");
                }

                return request.Method switch
                {
                    "POST" when request.Body == initializeBody &&
                        request.Headers.TryGetValue("Mcp-Session-Id", out var sessionId) &&
                        sessionId == "session-42" =>
                        new StubReply(
                            200,
                            "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-06-18\"}}",
                            "application/json",
                            new Dictionary<string, string>
                            {
                                ["Mcp-Session-Id"] = "session-abc",
                                ["X-Mcp-Upstream"] = "yes"
                            }),
                    "GET" => new StubReply(405, "{\"error\":\"stream not enabled in this stub\"}", "application/json"),
                    "DELETE" => new StubReply(204, string.Empty, null),
                    _ => new StubReply(418, "{\"error\":\"unexpected mcp method\"}")
                };
            };

            var postResponse = await SendRawAsync(
                port,
                "POST",
                $"/d/{deviceId}/mcp",
                initializeBody,
                new[]
                {
                    ("Authorization", "Bearer client-supplied-token"),
                    ("Content-Type", "application/json"),
                    ("Accept", "application/json, text/event-stream"),
                    ("MCP-Protocol-Version", "2025-06-18"),
                    ("Mcp-Session-Id", "session-42")
                });
            Assert.Equal(200, postResponse.StatusCode);
            Assert.Contains("Content-Type: application/json", postResponse.HeaderBlock, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("Mcp-Session-Id: session-abc", postResponse.HeaderBlock, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("X-Mcp-Upstream: yes", postResponse.HeaderBlock, StringComparison.OrdinalIgnoreCase);
            Assert.Equal("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-06-18\"}}", postResponse.Body);

            var getResponse = await SendRawAsync(
                port,
                "GET",
                $"/d/{deviceId}/mcp",
                headers: new[]
                {
                    ("Accept", "text/event-stream"),
                    ("MCP-Protocol-Version", "2025-06-18")
                });
            Assert.Equal(405, getResponse.StatusCode);
            Assert.Equal("{\"error\":\"stream not enabled in this stub\"}", getResponse.Body);

            var deleteResponse = await SendRawAsync(
                port,
                "DELETE",
                $"/d/{deviceId}/mcp",
                headers: new[]
                {
                    ("MCP-Protocol-Version", "2025-06-18")
                });
            Assert.Equal(204, deleteResponse.StatusCode);
            Assert.Equal(string.Empty, deleteResponse.Body);

            var forwarded = companion.Requests.Skip(requestsBefore).ToArray();
            Assert.Equal(3, forwarded.Length);
            Assert.Equal(["POST", "GET", "DELETE"], forwarded.Select(request => request.Method));
            Assert.All(forwarded, request =>
            {
                Assert.Equal("/mcp", request.Path);
                Assert.Equal("Bearer " + companion.DeviceToken, request.Authorization);
                Assert.Equal("2025-06-18", request.Headers["MCP-Protocol-Version"]);
            });
            Assert.Equal(initializeBody, forwarded[0].Body);
            Assert.Equal("session-42", forwarded[0].Headers["Mcp-Session-Id"]);
            Assert.Equal("application/json, text/event-stream", forwarded[0].Headers["Accept"]);
            Assert.Equal("text/event-stream", forwarded[1].Headers["Accept"]);
            Assert.DoesNotContain(
                "client-supplied-token",
                string.Join(';', forwarded.SelectMany(request => request.Headers.Values)),
                StringComparison.Ordinal);

            var log = await gateway.StopAsync();
            Assert.DoesNotContain(companion.DeviceToken, log.StandardOutput + log.StandardError, StringComparison.Ordinal);
        }
        finally
        {
            if (gateway is not null)
            {
                await gateway.DisposeAsync();
            }

            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_data_plane_streams_rest_response_chunks_without_whole_body_buffering()
    {
        const string firstChunk = "data: first\n\n";
        const string secondChunk = "data: second\n\n";
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_data_plane_streams_rest_response_chunks_without_whole_body_buffering));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        companion.RequireToken = true;
        var allowSecondChunk = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        GatewayProcess? gateway = null;
        try
        {
            gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            companion.Streamer = async (request, stream, cancellationToken) =>
            {
                if (request.Method != "GET" ||
                    request.Path != "/api/events?follow=true" ||
                    request.Authorization != "Bearer " + companion.DeviceToken)
                {
                    await StubCompanionServer.WriteReplyAsync(stream, new StubReply(418, "unexpected stream request"), cancellationToken);
                    return;
                }

                await StubCompanionServer.StartChunkedResponseAsync(
                    stream,
                    200,
                    new Dictionary<string, string>
                    {
                        ["Content-Type"] = "text/event-stream",
                        ["Cache-Control"] = "no-cache",
                        ["X-Stream"] = "yes"
                    },
                    cancellationToken);
                await StubCompanionServer.WriteChunkAsync(stream, firstChunk, cancellationToken);
                await allowSecondChunk.Task.WaitAsync(cancellationToken);
                await StubCompanionServer.WriteChunkAsync(stream, secondChunk, cancellationToken);
                await StubCompanionServer.EndChunkedResponseAsync(stream, cancellationToken);
            };

            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            using var request = new HttpRequestMessage(HttpMethod.Get, $"/d/{deviceId}/api/events?follow=true");
            request.Headers.TryAddWithoutValidation("Accept", "text/event-stream");
            using var response = await client.SendStreamingAsync(request, timeout.Token);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal("text/event-stream", response.Content.Headers.ContentType?.MediaType);
            Assert.True(response.Headers.CacheControl?.NoCache);
            Assert.True(response.Headers.TryGetValues("X-Stream", out var streamHeader));
            Assert.Equal("yes", Assert.Single(streamHeader));

            await using var responseStream = await response.Content.ReadAsStreamAsync(timeout.Token);
            var received = new StringBuilder();
            var buffer = new byte[256];
            while (!received.ToString().Contains(firstChunk, StringComparison.Ordinal))
            {
                var read = await responseStream.ReadAsync(buffer, timeout.Token);
                Assert.True(read > 0, "The first streamed chunk was not received before the stream ended.");
                received.Append(Encoding.UTF8.GetString(buffer, 0, read));
            }

            allowSecondChunk.TrySetResult();
            while (true)
            {
                var read = await responseStream.ReadAsync(buffer, timeout.Token);
                if (read == 0)
                {
                    break;
                }

                received.Append(Encoding.UTF8.GetString(buffer, 0, read));
            }

            Assert.Equal(firstChunk + secondChunk, received.ToString());
            Assert.DoesNotContain(companion.DeviceToken, received.ToString(), StringComparison.Ordinal);
        }
        finally
        {
            allowSecondChunk.TrySetResult();
            if (gateway is not null)
            {
                await gateway.DisposeAsync();
            }

            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_data_plane_streams_mcp_response_events_without_truncation()
    {
        const string requestBody = "{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"tools/call\",\"params\":{\"name\":\"list\"}}";
        const string firstEvent = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"progress\":1}}\n\n";
        const string secondEvent = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"done\":true}}\n\n";
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_data_plane_streams_mcp_response_events_without_truncation));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        companion.RequireToken = true;
        var allowSecondEvent = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        GatewayProcess? gateway = null;
        try
        {
            gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            var requestsBefore = companion.Requests.Count;
            companion.Streamer = async (request, stream, cancellationToken) =>
            {
                if (request.Method != "POST" ||
                    request.Path != "/mcp" ||
                    request.Body != requestBody ||
                    request.Authorization != "Bearer " + companion.DeviceToken ||
                    !request.Headers.TryGetValue("MCP-Protocol-Version", out var protocolVersion) ||
                    protocolVersion != "2025-06-18")
                {
                    await StubCompanionServer.WriteReplyAsync(stream, new StubReply(418, "unexpected mcp stream request"), cancellationToken);
                    return;
                }

                await StubCompanionServer.StartChunkedResponseAsync(
                    stream,
                    200,
                    new Dictionary<string, string>
                    {
                        ["Content-Type"] = "text/event-stream",
                        ["Cache-Control"] = "no-cache",
                        ["Mcp-Session-Id"] = "stream-session"
                    },
                    cancellationToken);
                await StubCompanionServer.WriteChunkAsync(stream, firstEvent, cancellationToken);
                await allowSecondEvent.Task.WaitAsync(cancellationToken);
                await StubCompanionServer.WriteChunkAsync(stream, secondEvent, cancellationToken);
                await StubCompanionServer.EndChunkedResponseAsync(stream, cancellationToken);
            };

            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            using var request = new HttpRequestMessage(HttpMethod.Post, $"/d/{deviceId}/mcp")
            {
                Content = new StringContent(requestBody, Encoding.UTF8, "application/json")
            };
            request.Headers.TryAddWithoutValidation("Accept", "application/json, text/event-stream");
            request.Headers.TryAddWithoutValidation("MCP-Protocol-Version", "2025-06-18");
            using var response = await client.SendStreamingAsync(request, timeout.Token);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal("text/event-stream", response.Content.Headers.ContentType?.MediaType);
            Assert.True(response.Headers.TryGetValues("Mcp-Session-Id", out var sessionHeader));
            Assert.Equal("stream-session", Assert.Single(sessionHeader));

            await using var responseStream = await response.Content.ReadAsStreamAsync(timeout.Token);
            var received = new StringBuilder();
            var buffer = new byte[256];
            while (!received.ToString().Contains(firstEvent, StringComparison.Ordinal))
            {
                var read = await responseStream.ReadAsync(buffer, timeout.Token);
                Assert.True(read > 0, "The first streamed MCP event was not received before the stream ended.");
                received.Append(Encoding.UTF8.GetString(buffer, 0, read));
            }

            allowSecondEvent.TrySetResult();
            while (true)
            {
                var read = await responseStream.ReadAsync(buffer, timeout.Token);
                if (read == 0)
                {
                    break;
                }

                received.Append(Encoding.UTF8.GetString(buffer, 0, read));
            }

            Assert.Equal(firstEvent + secondEvent, received.ToString());
            var forwarded = Assert.Single(companion.Requests.Skip(requestsBefore));
            Assert.Equal(requestBody, forwarded.Body);
            Assert.Equal("Bearer " + companion.DeviceToken, forwarded.Authorization);
            Assert.Equal("application/json, text/event-stream", forwarded.Headers["Accept"]);
        }
        finally
        {
            allowSecondEvent.TrySetResult();
            if (gateway is not null)
            {
                await gateway.DisposeAsync();
            }

            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_data_plane_rejects_unknown_and_local_device_ids_without_forwarding()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_data_plane_rejects_unknown_and_local_device_ids_without_forwarding));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        companion.RequireToken = true;
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var registryBefore = await File.ReadAllBytesAsync(registryPath);
            var requestsBefore = companion.Requests.Count;
            var missingId = Guid.NewGuid().ToString("D");

            foreach (var (method, path) in new[]
            {
                (HttpMethod.Get, $"/d/{missingId}/api/containers"),
                (HttpMethod.Post, $"/d/{missingId}/mcp"),
                (HttpMethod.Get, "/d/local/api/containers"),
                (HttpMethod.Post, "/d/local/mcp"),
                (HttpMethod.Get, "/d/not-a-device/api/containers")
            })
            {
                using var request = new HttpRequestMessage(method, path);
                var response = await client.SendAsync(request);
                var body = response.RawBody;
                Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
                Assert.Equal("device-not-found", JsonDocument.Parse(body).RootElement.GetProperty("code").GetString());
                Assert.False(string.IsNullOrWhiteSpace(JsonDocument.Parse(body).RootElement.GetProperty("error").GetString()));
                Assert.DoesNotContain(companion.DeviceToken, body, StringComparison.Ordinal);
                Assert.DoesNotContain(companion.FullSpki, body, StringComparison.OrdinalIgnoreCase);
            }

            Assert.Equal(requestsBefore, companion.Requests.Count);
            Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));
            Assert.NotEmpty(deviceId);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_data_plane_reports_identity_changed_without_sending_token_or_repinning()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_data_plane_reports_identity_changed_without_sending_token_or_repinning));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        companion.RequireToken = true;
        GatewayProcess? gateway = null;
        try
        {
            gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var registryBefore = await File.ReadAllBytesAsync(registryPath);
            var oldPin = companion.FullSpki;
            var oldFingerprint = companion.Fingerprint;
            var requestsBefore = companion.Requests.Count;

            companion.RotateCertificate();
            var newPin = companion.FullSpki;
            var newFingerprint = companion.Fingerprint;

            foreach (var path in new[] { $"/d/{deviceId}/api/containers", $"/d/{deviceId}/mcp" })
            {
                using var request = new HttpRequestMessage(HttpMethod.Get, path);
                var response = await client.SendAsync(request);
                Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
                var body = response.RawBody;
                using var document = JsonDocument.Parse(body);
                Assert.Equal("identity-changed", document.RootElement.GetProperty("code").GetString());
                Assert.False(string.IsNullOrWhiteSpace(document.RootElement.GetProperty("error").GetString()));
                Assert.DoesNotContain(companion.DeviceToken, body, StringComparison.Ordinal);
                Assert.DoesNotContain(oldPin, body, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain(newPin, body, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain(oldFingerprint, body, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain(newFingerprint, body, StringComparison.OrdinalIgnoreCase);
            }

            Assert.Equal(requestsBefore, companion.Requests.Count);
            Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));

            var log = await gateway.StopAsync();
            var combinedLog = log.StandardOutput + log.StandardError;
            Assert.DoesNotContain(companion.DeviceToken, combinedLog, StringComparison.Ordinal);
            Assert.DoesNotContain(oldPin, combinedLog, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(newPin, combinedLog, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(oldFingerprint, combinedLog, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(newFingerprint, combinedLog, StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            if (gateway is not null)
            {
                await gateway.DisposeAsync();
            }

            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_data_plane_uses_updated_device_host_and_port_immediately()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_data_plane_uses_updated_device_host_and_port_immediately));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        await using var relocated = StubCompanionServer.Start(companion.CurrentCertificate);
        relocated.DeviceId = companion.DeviceId;
        relocated.DeviceToken = companion.DeviceToken;
        companion.RequireToken = true;
        relocated.RequireToken = true;
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            var oldRequestsBefore = companion.Requests.Count;

            using (var updateRequest = new HttpRequestMessage(HttpMethod.Put, $"/api/devices/{deviceId}"))
            {
                updateRequest.Content = new StringContent(
                    JsonSerializer.Serialize(new { host = "127.0.0.1", port = relocated.Port }),
                    Encoding.UTF8,
                    "application/json");
                var updateResponse = await client.SendAsync(updateRequest);
                Assert.Equal(HttpStatusCode.OK, updateResponse.StatusCode);
            }

            var relocatedRequestsBefore = relocated.Requests.Count;
            relocated.Responder = request =>
            {
                if (request.Method == "GET" &&
                    request.Path == "/api/containers?limit=1" &&
                    request.Authorization == "Bearer " + companion.DeviceToken)
                {
                    return new StubReply(200, "{\"output\":\"[]\"}");
                }

                return new StubReply(500, "{\"error\":\"unexpected request\"}");
            };

            using var request = new HttpRequestMessage(HttpMethod.Get, $"/d/{deviceId}/api/containers?limit=1");
            var response = await client.SendAsync(request);

            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal("{\"output\":\"[]\"}", response.RawBody);
            var forwarded = Assert.Single(relocated.Requests.Skip(relocatedRequestsBefore));
            Assert.Equal("GET", forwarded.Method);
            Assert.Equal("/api/containers?limit=1", forwarded.Path);
            Assert.Equal("Bearer " + companion.DeviceToken, forwarded.Authorization);
            Assert.Equal(oldRequestsBefore, companion.Requests.Count);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_data_plane_maps_companion_failures_without_modifying_registry()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_data_plane_maps_companion_failures_without_modifying_registry));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        companion.RequireToken = true;
        GatewayProcess? gateway = null;
        try
        {
            gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceId = await PairAsync(client, companion);
            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var registryBefore = await File.ReadAllBytesAsync(registryPath);

            companion.Responder = _ => new StubReply(
                401,
                "{\"error\":\"Authentication is required.\",\"code\":\"unauthorized\"}",
                "application/json");
            var unauthorized = await SendRawAsync(port, "GET", $"/d/{deviceId}/api/containers");
            Assert.Equal(401, unauthorized.StatusCode);
            Assert.Equal("pairing-revoked", JsonDocument.Parse(unauthorized.Body).RootElement.GetProperty("code").GetString());
            Assert.DoesNotContain(companion.DeviceToken, unauthorized.Body, StringComparison.Ordinal);

            companion.Responder = _ => new StubReply(
                403,
                "{\"error\":\"Forbidden.\",\"code\":\"unauthorized\"}",
                "application/json");
            var forbidden = await SendRawAsync(port, "GET", $"/d/{deviceId}/api/containers");
            Assert.Equal(403, forbidden.StatusCode);
            Assert.Equal("pairing-revoked", JsonDocument.Parse(forbidden.Body).RootElement.GetProperty("code").GetString());
            Assert.DoesNotContain(companion.DeviceToken, forbidden.Body, StringComparison.Ordinal);

            companion.Responder = _ => new StubReply(
                502,
                "{\"error\":\"The Wincontainer upstream is unreachable.\",\"code\":\"upstream-unavailable\"}",
                "application/json");
            var upstreamUnavailable = await SendRawAsync(port, "GET", $"/d/{deviceId}/api/containers");
            Assert.Equal(502, upstreamUnavailable.StatusCode);
            Assert.Equal("wincontainer-not-running", JsonDocument.Parse(upstreamUnavailable.Body).RootElement.GetProperty("code").GetString());
            Assert.DoesNotContain(companion.DeviceToken, upstreamUnavailable.Body, StringComparison.Ordinal);

            companion.Responder = _ => new StubReply(
                502,
                "{\"error\":\"A different proxy failure.\",\"code\":\"proxy-failure\"}",
                "application/json");
            var otherBadGateway = await SendRawAsync(port, "GET", $"/d/{deviceId}/api/containers");
            Assert.Equal(502, otherBadGateway.StatusCode);
            Assert.Equal("{\"error\":\"A different proxy failure.\",\"code\":\"proxy-failure\"}", otherBadGateway.Body);

            companion.Responder = _ => new StubReply(
                404,
                "{\"error\":\"No such container.\",\"code\":\"container-not-found\"}",
                "application/json");
            var notFound = await SendRawAsync(port, "GET", $"/d/{deviceId}/api/containers/missing");
            Assert.Equal(404, notFound.StatusCode);
            Assert.Equal("{\"error\":\"No such container.\",\"code\":\"container-not-found\"}", notFound.Body);

            companion.Responder = _ => new StubReply(
                500,
                "{\"error\":\"Container operation failed.\",\"code\":\"operation-failed\"}",
                "application/json");
            var serverError = await SendRawAsync(port, "POST", $"/d/{deviceId}/api/containers/c1/stop");
            Assert.Equal(500, serverError.StatusCode);
            Assert.Equal("{\"error\":\"Container operation failed.\",\"code\":\"operation-failed\"}", serverError.Body);

            Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));

            companion.StopListening();
            var offline = await SendRawAsync(port, "GET", $"/d/{deviceId}/api/containers");
            Assert.Equal(502, offline.StatusCode);
            Assert.Equal("device-offline", JsonDocument.Parse(offline.Body).RootElement.GetProperty("code").GetString());
            Assert.DoesNotContain(companion.DeviceToken, offline.Body, StringComparison.Ordinal);
            Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));

            var log = await gateway.StopAsync();
            Assert.DoesNotContain(companion.DeviceToken, log.StandardOutput + log.StandardError, StringComparison.Ordinal);
            Assert.DoesNotContain(companion.FullSpki, log.StandardOutput + log.StandardError, StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            if (gateway is not null)
            {
                await gateway.DisposeAsync();
            }

            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_data_plane_isolates_tokens_between_devices()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_data_plane_isolates_tokens_between_devices));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companionA = StubCompanionServer.Start();
        await using var companionB = StubCompanionServer.Start();
        companionA.RequireToken = true;
        companionB.RequireToken = true;
        Assert.NotEqual(companionA.DeviceToken, companionB.DeviceToken);
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            var deviceA = await PairAsync(client, companionA, "Device A", "REMOTE001");
            var deviceB = await PairAsync(client, companionB, "Device B", "REMOTE002");
            var requestsABefore = companionA.Requests.Count;
            var requestsBBefore = companionB.Requests.Count;

            companionA.Responder = request =>
            {
                if (request.Path != "/api/containers" ||
                    request.Authorization != "Bearer " + companionA.DeviceToken)
                {
                    return new StubReply(401, "{\"error\":\"unexpected request\"}", "application/json");
                }

                return new StubReply(200, "{\"output\":\"from-a\"}");
            };
            companionB.Responder = request =>
            {
                if (request.Path != "/api/containers" ||
                    request.Authorization != "Bearer " + companionB.DeviceToken)
                {
                    return new StubReply(401, "{\"error\":\"unexpected request\"}", "application/json");
                }

                return new StubReply(200, "{\"output\":\"from-b\"}");
            };

            var responses = await Task.WhenAll(
                SendRawAsync(port, "GET", $"/d/{deviceA}/api/containers"),
                SendRawAsync(port, "GET", $"/d/{deviceB}/api/containers"));

            Assert.Equal(200, responses[0].StatusCode);
            Assert.Equal("{\"output\":\"from-a\"}", responses[0].Body);
            Assert.Equal(200, responses[1].StatusCode);
            Assert.Equal("{\"output\":\"from-b\"}", responses[1].Body);

            var forwardedA = Assert.Single(companionA.Requests.Skip(requestsABefore));
            var forwardedB = Assert.Single(companionB.Requests.Skip(requestsBBefore));
            Assert.Equal("Bearer " + companionA.DeviceToken, forwardedA.Authorization);
            Assert.Equal("Bearer " + companionB.DeviceToken, forwardedB.Authorization);
            Assert.DoesNotContain(companionB.DeviceToken, responses[0].Body, StringComparison.Ordinal);
            Assert.DoesNotContain(companionA.DeviceToken, responses[1].Body, StringComparison.Ordinal);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_data_plane_reports_unreadable_token_and_incompatible_protocol_without_contacting_device()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_data_plane_reports_unreadable_token_and_incompatible_protocol_without_contacting_device));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        await using var companion = StubCompanionServer.Start();
        companion.RequireToken = true;
        try
        {
            string deviceId;
            var firstGateway = await GatewayProcess.StartAsync(port, stateDirectory);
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
            var originalRegistry = await File.ReadAllTextAsync(registryPath);
            var protocolRegistry = JsonNode.Parse(originalRegistry)!;
            var protocolRemote = protocolRegistry["devices"]!.AsArray()
                .Single(device => device!["kind"]!.GetValue<string>() == "remote")!;
            protocolRemote["protocolVersion"] = "2";
            await File.WriteAllTextAsync(registryPath, protocolRegistry.ToJsonString());

            var secondPort = TestPaths.GetFreeTcpPort();
            var secondGateway = await GatewayProcess.StartAsync(secondPort, stateDirectory);
            try
            {
                var registryBefore = await File.ReadAllBytesAsync(registryPath);
                var requestsBefore = companion.Requests.Count;
                var incompatible = await SendRawAsync(secondPort, "GET", $"/d/{deviceId}/api/containers");
                Assert.Equal(409, incompatible.StatusCode);
                Assert.Equal("incompatible-companion", JsonDocument.Parse(incompatible.Body).RootElement.GetProperty("code").GetString());
                Assert.Equal(requestsBefore, companion.Requests.Count);
                Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));
            }
            finally
            {
                await secondGateway.DisposeAsync();
            }

            var tokenRegistry = JsonNode.Parse(originalRegistry)!;
            var tokenRemote = tokenRegistry["devices"]!.AsArray()
                .Single(device => device!["kind"]!.GetValue<string>() == "remote")!;
            tokenRemote["protectedDeviceToken"] = Convert.ToBase64String(
                System.Security.Cryptography.RandomNumberGenerator.GetBytes(64));
            await File.WriteAllTextAsync(registryPath, tokenRegistry.ToJsonString());

            var thirdPort = TestPaths.GetFreeTcpPort();
            await using var thirdGateway = await GatewayProcess.StartAsync(thirdPort, stateDirectory);
            var thirdRegistryBefore = await File.ReadAllBytesAsync(registryPath);
            var thirdRequestsBefore = companion.Requests.Count;
            var revoked = await SendRawAsync(thirdPort, "GET", $"/d/{deviceId}/api/containers");
            Assert.Equal(401, revoked.StatusCode);
            Assert.Equal("pairing-revoked", JsonDocument.Parse(revoked.Body).RootElement.GetProperty("code").GetString());
            Assert.DoesNotContain(companion.DeviceToken, revoked.Body, StringComparison.Ordinal);
            Assert.Equal(thirdRequestsBefore, companion.Requests.Count);
            Assert.Equal(thirdRegistryBefore, await File.ReadAllBytesAsync(registryPath));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_data_plane_forwards_rest_mcp_and_streaming_through_real_agent_to_stub_wincontainer()
    {
        const string testName = nameof(Gateway_data_plane_forwards_rest_mcp_and_streaming_through_real_agent_to_stub_wincontainer);
        var tempDirectory = TestPaths.NewTempDirectory(testName);
        var gatewayStateDirectory = Path.Combine(tempDirectory, "gateway");
        var agentStateDirectory = Path.Combine(tempDirectory, "agent");
        var gatewayPort = TestPaths.GetFreeTcpPort();
        var agentPort = TestPaths.GetFreeTcpPort();
        await using var upstream = StubUpstreamServer.Start(async (request, connection) =>
        {
            switch (request.Path)
            {
                case "/api/health" when request.Method == "GET":
                    await connection.SendResponseAsync(
                        200,
                        """{"ok":true,"wslcAvailable":true,"wslcVersion":"1.2.3-stub","appVersion":"WinContainers WSLC"}""",
                        "application/json");
                    break;
                case "/api/containers" when request.Method == "GET":
                    await connection.SendResponseAsync(
                        200,
                        "{\"containers\":[{\"id\":\"c1\"}]}",
                        "application/json",
                        new Dictionary<string, string> { ["X-Wincontainer"] = "stub" });
                    break;
                case "/api/containers/c1/logs" when request.Method == "GET":
                    await connection.StartChunkedResponseAsync(
                        200,
                        new Dictionary<string, string> { ["Content-Type"] = "text/event-stream" });
                    await connection.WriteChunkAsync("data: first\n\n");
                    await connection.WriteChunkAsync("data: second\n\n");
                    await connection.EndChunkedResponseAsync();
                    break;
                case "/mcp" when request.Method == "POST":
                    await connection.SendResponseAsync(
                        200,
                        "{\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"tools\":[]}}",
                        "application/json",
                        new Dictionary<string, string> { ["Mcp-Session-Id"] = "agent-session-4" });
                    break;
                default:
                    await connection.SendResponseAsync(404, "unexpected upstream request", "text/plain");
                    break;
            }
        });

        try
        {
            await using var agent = await AgentProcess.StartAsync(agentPort, agentStateDirectory, upstream.BaseUri);
            using var certificate = TestPaths.GetServedCertificate(agentPort);
            var fingerprint = TestPaths.FormatShortSpkiFingerprint(TestPaths.ComputeFullSpkiSha256Hex(certificate));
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
            Assert.Equal("ready", createBody.GetProperty("test").GetProperty("state").GetString());
            var registryPath = Path.Combine(gatewayStateDirectory, "registry.json");
            var registryBefore = await File.ReadAllBytesAsync(registryPath);
            var upstreamAuthority = new Uri(upstream.BaseUri).Authority;
            var requestsBefore = upstream.Requests.Count;

            var rest = await SendRawAsync(
                gatewayPort,
                "GET",
                $"/d/{deviceId}/api/containers?limit=2",
                headers: new[] { ("X-Client", "real-agent") });
            Assert.Equal(200, rest.StatusCode);
            Assert.Equal("{\"containers\":[{\"id\":\"c1\"}]}", rest.Body);
            Assert.Contains("X-Wincontainer: stub", rest.HeaderBlock, StringComparison.OrdinalIgnoreCase);

            var stream = await SendRawAsync(
                gatewayPort,
                "GET",
                $"/d/{deviceId}/api/containers/c1/logs?follow=true",
                headers: new[] { ("Accept", "text/event-stream") });
            Assert.Equal(200, stream.StatusCode);
            Assert.Contains("Content-Type: text/event-stream", stream.HeaderBlock, StringComparison.OrdinalIgnoreCase);
            Assert.Equal("data: first\n\ndata: second\n\n", stream.Body);

            const string mcpBody = "{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"tools/list\"}";
            var mcp = await SendRawAsync(
                gatewayPort,
                "POST",
                $"/d/{deviceId}/mcp",
                mcpBody,
                new[]
                {
                    ("Content-Type", "application/json"),
                    ("Accept", "application/json, text/event-stream"),
                    ("MCP-Protocol-Version", "2025-06-18"),
                    ("Mcp-Session-Id", "client-session-1")
                });
            Assert.Equal(200, mcp.StatusCode);
            Assert.Equal("{\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"tools\":[]}}", mcp.Body);
            Assert.Contains("Mcp-Session-Id: agent-session-4", mcp.HeaderBlock, StringComparison.OrdinalIgnoreCase);

            var forwarded = upstream.Requests.Skip(requestsBefore).ToArray();
            Assert.Equal(3, forwarded.Length);
            Assert.Equal("GET", forwarded[0].Method);
            Assert.Equal("/api/containers?limit=2", forwarded[0].RawTarget);
            Assert.Equal(upstreamAuthority, forwarded[0].GetHeader("Host"));
            Assert.Equal("real-agent", forwarded[0].GetHeader("X-Client"));
            Assert.False(forwarded[0].HasHeader("Authorization"));

            Assert.Equal("GET", forwarded[1].Method);
            Assert.Equal("/api/containers/c1/logs?follow=true", forwarded[1].RawTarget);
            Assert.Equal("text/event-stream", forwarded[1].GetHeader("Accept"));
            Assert.False(forwarded[1].HasHeader("Authorization"));

            Assert.Equal("POST", forwarded[2].Method);
            Assert.Equal("/mcp", forwarded[2].RawTarget);
            Assert.Equal(mcpBody, Encoding.UTF8.GetString(forwarded[2].Body));
            Assert.Equal("2025-06-18", forwarded[2].GetHeader("MCP-Protocol-Version"));
            Assert.Equal("client-session-1", forwarded[2].GetHeader("Mcp-Session-Id"));
            Assert.Equal(upstreamAuthority, forwarded[2].GetHeader("Host"));
            Assert.False(forwarded[2].HasHeader("Authorization"));

            Assert.Equal(registryBefore, await File.ReadAllBytesAsync(registryPath));

            var log = await gateway.StopAsync();
            var combinedLog = log.StandardOutput + log.StandardError;
            var fullPin = TestPaths.ComputeFullSpkiSha256Hex(certificate);
            Assert.DoesNotContain("Bearer ", rest.Body, StringComparison.Ordinal);
            Assert.DoesNotContain("Bearer ", stream.Body, StringComparison.Ordinal);
            Assert.DoesNotContain("Bearer ", mcp.Body, StringComparison.Ordinal);
            Assert.DoesNotContain(fullPin, combinedLog, StringComparison.OrdinalIgnoreCase);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    private static async Task<RawHttpResponse> SendRawAsync(
        int port,
        string method,
        string rawTarget,
        string? body = null,
        IReadOnlyList<(string Name, string Value)>? headers = null)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        using var tcp = new TcpClient();
        await tcp.ConnectAsync(IPAddress.Loopback, port, timeout.Token);
        await using var stream = tcp.GetStream();

        var builder = new StringBuilder()
            .Append($"{method} {rawTarget} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n");
        var hasContentLength = false;
        if (headers is not null)
        {
            foreach (var (name, value) in headers)
            {
                if (name.Equals("Content-Length", StringComparison.OrdinalIgnoreCase))
                {
                    hasContentLength = true;
                }

                builder.Append($"{name}: {value}\r\n");
            }
        }

        var bodyBytes = body is null ? null : Encoding.UTF8.GetBytes(body);
        if (bodyBytes is not null && !hasContentLength)
        {
            builder.Append($"Content-Length: {bodyBytes.Length}\r\n");
        }

        builder.Append("\r\n");
        await stream.WriteAsync(Encoding.UTF8.GetBytes(builder.ToString()), timeout.Token);
        if (bodyBytes is not null)
        {
            await stream.WriteAsync(bodyBytes, timeout.Token);
        }

        await stream.FlushAsync(timeout.Token);
        using var responseBuffer = new MemoryStream();
        var buffer = new byte[8192];
        while (true)
        {
            var read = await stream.ReadAsync(buffer, timeout.Token);
            if (read == 0)
            {
                break;
            }

            responseBuffer.Write(buffer, 0, read);
        }

        var responseBytes = responseBuffer.ToArray();
        var headerEnd = FindHeaderEnd(responseBytes);
        Assert.True(headerEnd > 0, "Malformed HTTP response from Gateway.");
        var headerBlock = Encoding.ASCII.GetString(responseBytes, 0, headerEnd);
        var statusLine = headerBlock.Split("\r\n")[0];
        var statusCode = int.Parse(statusLine.Split(' ')[1], System.Globalization.CultureInfo.InvariantCulture);
        var responseBody = Encoding.UTF8.GetString(responseBytes, headerEnd + 4, responseBytes.Length - headerEnd - 4);
        if (headerBlock.Contains("transfer-encoding: chunked", StringComparison.OrdinalIgnoreCase))
        {
            responseBody = DecodeChunkedBody(responseBody);
        }

        return new RawHttpResponse(statusCode, headerBlock, responseBody);
    }

    private static int FindHeaderEnd(byte[] bytes)
    {
        for (var index = 0; index <= bytes.Length - 4; index++)
        {
            if (bytes[index] == 13 && bytes[index + 1] == 10 && bytes[index + 2] == 13 && bytes[index + 3] == 10)
            {
                return index;
            }
        }

        return -1;
    }

    private static string DecodeChunkedBody(string chunked)
    {
        var decoded = new StringBuilder();
        var offset = 0;
        while (offset < chunked.Length)
        {
            var lineEnd = chunked.IndexOf("\r\n", offset, StringComparison.Ordinal);
            if (lineEnd < 0)
            {
                break;
            }

            var sizeText = chunked[offset..lineEnd].Split(';')[0].Trim();
            var size = int.Parse(sizeText, System.Globalization.NumberStyles.HexNumber);
            offset = lineEnd + 2;
            if (size == 0)
            {
                break;
            }

            decoded.Append(chunked, offset, Math.Min(size, chunked.Length - offset));
            offset += size + 2;
        }

        return decoded.ToString();
    }

    private sealed record RawHttpResponse(int StatusCode, string HeaderBlock, string Body);

    private static async Task<string> PairAsync(
        GatewayClient client,
        StubCompanionServer companion,
        string displayName = "Managed PC",
        string pairingCode = "REMOTE001")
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
}
