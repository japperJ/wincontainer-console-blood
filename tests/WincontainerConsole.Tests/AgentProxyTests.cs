using System.Net;
using System.Net.Http;
using System.Net.Security;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class AgentProxyTests
{
    [Fact]
    public async Task Authenticated_requests_are_forwarded_with_device_token_stripped_and_upstream_host()
    {
        const string testName = nameof(Authenticated_requests_are_forwarded_with_device_token_stripped_and_upstream_host);
        const string upstreamBody = "{\"status\":\"ok\"}";

        await using var stub = StubUpstreamServer.Start(_ =>
        {
            var response = new StubResponse
            {
                StatusCode = 200,
                Body = Encoding.UTF8.GetBytes(upstreamBody)
            };
            response.AddHeader("Content-Type", "application/json");
            response.AddHeader("X-Upstream", "yes");
            return response;
        });

        await using var agent = await AgentFixture.StartAsync(testName, stub.BaseUri);
        var token = await agent.PairAsync();
        using var client = TestPaths.CreateAgentHttpClient();

        foreach (var path in new[] { "/api/containers", "/mcp" })
        {
            using var missing = await AgentPairingTests.SendAsync(client, HttpMethod.Get, agent.Port, path, null);
            Assert.Equal(HttpStatusCode.Unauthorized, missing.StatusCode);
            Assert.Equal("Bearer", Assert.Single(missing.Headers.WwwAuthenticate.Select(value => value.Scheme)));
            var missingBody = await missing.Content.ReadAsStringAsync();
            AgentPairingTests.AssertStructuredError(missingBody, "unauthorized");
            Assert.Empty(stub.Requests);

            using var invalid = await AgentPairingTests.SendAsync(client, HttpMethod.Get, agent.Port, path, "not-a-real-token");
            Assert.Equal(HttpStatusCode.Unauthorized, invalid.StatusCode);
            Assert.Equal("Bearer", Assert.Single(invalid.Headers.WwwAuthenticate.Select(value => value.Scheme)));
            var invalidBody = await invalid.Content.ReadAsStringAsync();
            AgentPairingTests.AssertStructuredError(invalidBody, "unauthorized");
            Assert.DoesNotContain("not-a-real-token", invalidBody);
            Assert.Empty(stub.Requests);
        }

        using (var apiRequest = new HttpRequestMessage(HttpMethod.Get, $"https://127.0.0.1:{agent.Port}/api/containers"))
        {
            apiRequest.Headers.TryAddWithoutValidation("Authorization", "Bearer " + token);
            apiRequest.Headers.TryAddWithoutValidation("X-Request-Id", "request-123");
            using var response = await client.SendAsync(apiRequest);
            var body = await response.Content.ReadAsStringAsync();
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal(upstreamBody, body);
            Assert.Equal("yes", Assert.Single(response.Headers.GetValues("X-Upstream")));
            Assert.Equal("application/json", response.Content.Headers.ContentType?.MediaType);
        }

        using (var mcpRequest = new HttpRequestMessage(HttpMethod.Get, $"https://127.0.0.1:{agent.Port}/mcp"))
        {
            mcpRequest.Headers.TryAddWithoutValidation("Authorization", "Bearer " + token);
            using var response = await client.SendAsync(mcpRequest);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal(upstreamBody, await response.Content.ReadAsStringAsync());
        }

        Assert.Equal(2, stub.Requests.Count);
        var apiForwarded = stub.Requests[0];
        Assert.Equal("GET", apiForwarded.Method);
        Assert.Equal("/api/containers", apiForwarded.RawTarget);
        Assert.Equal(new Uri(stub.BaseUri).Authority, apiForwarded.GetHeader("Host"));
        Assert.False(apiForwarded.HasHeader("Authorization"));
        Assert.Equal("request-123", apiForwarded.GetHeader("X-Request-Id"));

        var mcpForwarded = stub.Requests[1];
        Assert.Equal("GET", mcpForwarded.Method);
        Assert.Equal("/mcp", mcpForwarded.RawTarget);
        Assert.Equal(new Uri(stub.BaseUri).Authority, mcpForwarded.GetHeader("Host"));
        Assert.False(mcpForwarded.HasHeader("Authorization"));
    }

    [Fact]
    public async Task Forwarding_preserves_methods_query_strings_bodies_status_and_headers()
    {
        const string testName = nameof(Forwarding_preserves_methods_query_strings_bodies_status_and_headers);
        const string jsonPayload = "{\"image\":\"alpine:latest\",\"command\":[\"echo\",\"hello\"]}";

        await using var stub = StubUpstreamServer.Start(request =>
        {
            if (request.Method == "POST" && request.Path == "/api/containers/run")
            {
                var response = new StubResponse
                {
                    StatusCode = 201,
                    Body = request.Body
                };
                response.AddHeader("Content-Type", "application/json; charset=utf-8");
                response.AddHeader("X-Echo", "one");
                response.AddHeader("X-Multi", "a");
                response.AddHeader("X-Multi", "b");
                response.AddHeader("Set-Cookie", "session=a; Path=/");
                response.AddHeader("Set-Cookie", "theme=b; Path=/");
                response.AddHeader("Location", "/api/containers/42");
                return response;
            }

            if (request.Method == "DELETE" && request.Path == "/api/containers/abc")
            {
                return new StubResponse { StatusCode = 204 };
            }

            return new StubResponse { StatusCode = 404 };
        });
        await using var agent = await AgentFixture.StartAsync(testName, stub.BaseUri);
        var token = await agent.PairAsync();
        using var client = TestPaths.CreateAgentHttpClient();

        const string query = "?filter=status%3Drunning&limit=2&tag=a+b&tag=c";
        using (var post = new HttpRequestMessage(HttpMethod.Post, $"https://127.0.0.1:{agent.Port}/api/containers/run{query}"))
        {
            post.Headers.TryAddWithoutValidation("Authorization", "Bearer " + token);
            post.Headers.TryAddWithoutValidation("X-Custom", "one");
            post.Headers.TryAddWithoutValidation("X-Custom", "two");
            post.Content = new StringContent(jsonPayload, Encoding.UTF8, "application/json");
            using var response = await client.SendAsync(post);
            Assert.Equal(HttpStatusCode.Created, response.StatusCode);
            Assert.Equal(jsonPayload, await response.Content.ReadAsStringAsync());
            Assert.Equal("application/json", response.Content.Headers.ContentType?.MediaType);
            Assert.Equal("utf-8", response.Content.Headers.ContentType?.CharSet);
            Assert.Equal("one", Assert.Single(response.Headers.GetValues("X-Echo")));
            Assert.Equal(new[] { "a", "b" }, response.Headers.GetValues("X-Multi").ToArray());
            var cookies = response.Headers.GetValues("Set-Cookie").ToArray();
            Assert.Contains("session=a; Path=/", cookies);
            Assert.Contains("theme=b; Path=/", cookies);
            Assert.Equal("/api/containers/42", Assert.Single(response.Headers.GetValues("Location")));
        }

        using (var delete = new HttpRequestMessage(HttpMethod.Delete, $"https://127.0.0.1:{agent.Port}/api/containers/abc"))
        {
            delete.Headers.TryAddWithoutValidation("Authorization", "Bearer " + token);
            using var response = await client.SendAsync(delete);
            Assert.Equal(HttpStatusCode.NoContent, response.StatusCode);
            Assert.Equal(Array.Empty<byte>(), await response.Content.ReadAsByteArrayAsync());
        }

        Assert.Equal(2, stub.Requests.Count);

        var forwardedPost = stub.Requests[0];
        Assert.Equal("POST", forwardedPost.Method);
        Assert.Equal("/api/containers/run" + query, forwardedPost.RawTarget);
        Assert.Equal(Encoding.UTF8.GetBytes(jsonPayload), forwardedPost.Body);
        Assert.Equal(new Uri(stub.BaseUri).Authority, forwardedPost.GetHeader("Host"));
        Assert.False(forwardedPost.HasHeader("Authorization"));
        Assert.Equal("application/json; charset=utf-8", forwardedPost.GetHeader("Content-Type"));
        Assert.Equal("one, two", forwardedPost.GetHeader("X-Custom"));

        var forwardedDelete = stub.Requests[1];
        Assert.Equal("DELETE", forwardedDelete.Method);
        Assert.Equal("/api/containers/abc", forwardedDelete.RawTarget);
        Assert.Empty(forwardedDelete.Body);
        Assert.Equal(new Uri(stub.BaseUri).Authority, forwardedDelete.GetHeader("Host"));
        Assert.False(forwardedDelete.HasHeader("Authorization"));
    }

    [Fact]
    public async Task Hop_by_hop_request_and_connection_nominated_response_headers_are_not_forwarded()
    {
        const string testName = nameof(Hop_by_hop_request_and_connection_nominated_response_headers_are_not_forwarded);

        await using var stub = StubUpstreamServer.Start(request =>
        {
            var response = new StubResponse
            {
                StatusCode = 200,
                Body = Encoding.UTF8.GetBytes("ok")
            };
            response.AddHeader("Content-Type", "text/plain");
            response.AddHeader("Connection", "close, X-Response-Hop");
            response.AddHeader("X-Response-Hop", "should-be-dropped");
            response.AddHeader("Keep-Alive", "timeout=5");
            response.AddHeader("X-Response-Keep", "kept");
            return response;
        });
        await using var agent = await AgentFixture.StartAsync(testName, stub.BaseUri);
        var token = await agent.PairAsync();

        var raw = await SendRawAsync(
            agent.Port,
            "/api/containers",
            token,
            "close",
            [
                ("Keep-Alive", "timeout=5"),
                ("TE", "trailers"),
                ("Proxy-Authorization", "Basic should-be-dropped"),
                ("X-Request-Keep", "kept")
            ]);

        Assert.Equal(200, raw.StatusCode);
        Assert.Equal("ok", raw.Body);
        Assert.DoesNotContain("X-Response-Hop", raw.HeaderBlock, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Keep-Alive:", raw.HeaderBlock, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("X-Response-Keep: kept", raw.HeaderBlock, StringComparison.OrdinalIgnoreCase);

        var forwarded = Assert.Single(stub.Requests);
        Assert.False(forwarded.HasHeader("Connection"));
        Assert.False(forwarded.HasHeader("Keep-Alive"));
        Assert.False(forwarded.HasHeader("TE"));
        Assert.False(forwarded.HasHeader("Proxy-Authorization"));
        Assert.False(forwarded.HasHeader("Authorization"));
        Assert.Equal("kept", forwarded.GetHeader("X-Request-Keep"));
        Assert.Equal(new Uri(stub.BaseUri).Authority, forwarded.GetHeader("Host"));
    }

    [Fact]
    public async Task Rest_streaming_responses_are_forwarded_incrementally_without_truncation()
    {
        const string testName = nameof(Rest_streaming_responses_are_forwarded_incrementally_without_truncation);
        var releaseGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        await using var stub = StubUpstreamServer.Start(async (request, connection) =>
        {
            await connection.StartChunkedResponseAsync(
                200,
                new Dictionary<string, string>
                {
                    ["Content-Type"] = "text/event-stream",
                    ["Cache-Control"] = "no-cache",
                    ["X-Stream"] = "yes"
                });
            await connection.WriteChunkAsync("data: first\n\n");
            await releaseGate.Task.WaitAsync(TimeSpan.FromSeconds(15));
            await connection.WriteChunkAsync("data: second\n\n");
            await connection.EndChunkedResponseAsync();
        });
        await using var agent = await AgentFixture.StartAsync(testName, stub.BaseUri);
        var token = await agent.PairAsync();
        using var client = TestPaths.CreateAgentHttpClient(TimeSpan.FromSeconds(15));

        using var requestCts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var firstEventSeen = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var readTask = Task.Run(async () =>
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, $"https://127.0.0.1:{agent.Port}/api/events");
            request.Headers.TryAddWithoutValidation("Authorization", "Bearer " + token);
            using var response = await client.SendAsync(
                request,
                HttpCompletionOption.ResponseHeadersRead,
                requestCts.Token);
            if (response.StatusCode != HttpStatusCode.OK)
            {
                throw new InvalidOperationException($"Unexpected status {(int)response.StatusCode}.");
            }

            var contentType = response.Content.Headers.ContentType?.MediaType;
            var stream = await response.Content.ReadAsStreamAsync(requestCts.Token);
            using var reader = new StreamReader(stream, Encoding.UTF8);
            var lines = new List<string>();
            while (true)
            {
                var line = await reader.ReadLineAsync(requestCts.Token);
                if (line is null)
                {
                    break;
                }

                lines.Add(line);
                if (line == "data: first")
                {
                    firstEventSeen.TrySetResult(line);
                }
            }

            return (contentType, Body: string.Join("\n", lines));
        });

        try
        {
            var winner = await Task.WhenAny(firstEventSeen.Task, Task.Delay(TimeSpan.FromSeconds(3)));
            Assert.True(
                ReferenceEquals(winner, firstEventSeen.Task),
                "The first streamed chunk was not delivered before the upstream completed.");

            releaseGate.TrySetResult();
            var result = await readTask.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal("text/event-stream", result.contentType);
            Assert.Contains("data: first", result.Body);
            Assert.Contains("data: second", result.Body);
            var forwarded = Assert.Single(stub.Requests);
            Assert.Equal("/api/events", forwarded.RawTarget);
        }
        finally
        {
            releaseGate.TrySetResult();
            try
            {
                await readTask.WaitAsync(TimeSpan.FromSeconds(10));
            }
            catch
            {
            }
        }
    }

    [Fact]
    public async Task Mcp_requests_forward_headers_body_and_streaming_responses_incrementally()
    {
        const string testName = nameof(Mcp_requests_forward_headers_body_and_streaming_responses_incrementally);
        const string requestBody = "{\"jsonrpc\":\"2.0\",\"id\":7,\"method\":\"tools/list\",\"params\":{}}";
        const string firstLine = "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\",\"params\":{\"progress\":1}}";
        const string secondLine = "{\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"tools\":[]}}";
        var releaseGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        await using var stub = StubUpstreamServer.Start(async (request, connection) =>
        {
            if (request.Method != "POST" || request.Path != "/mcp")
            {
                await connection.SendResponseAsync(404, "not-found");
                return;
            }

            await connection.StartChunkedResponseAsync(
                200,
                new Dictionary<string, string>
                {
                    ["Content-Type"] = "application/x-ndjson",
                    ["Mcp-Session-Id"] = "session-abc-123",
                    ["X-Mcp-Upstream"] = "yes",
                    ["Cache-Control"] = "no-cache"
                });
            await connection.WriteChunkAsync(firstLine + "\n");
            await releaseGate.Task.WaitAsync(TimeSpan.FromSeconds(15));
            await connection.WriteChunkAsync(secondLine + "\n");
            await connection.EndChunkedResponseAsync();
        });
        await using var agent = await AgentFixture.StartAsync(testName, stub.BaseUri);
        var token = await agent.PairAsync();
        using var client = TestPaths.CreateAgentHttpClient(TimeSpan.FromSeconds(15));

        using var requestCts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var firstChunkSeen = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var readTask = Task.Run(async () =>
        {
            using var request = new HttpRequestMessage(
                HttpMethod.Post,
                $"https://127.0.0.1:{agent.Port}/mcp?trace=1");
            request.Headers.TryAddWithoutValidation("Authorization", "Bearer " + token);
            request.Headers.TryAddWithoutValidation("Accept", "application/json, application/x-ndjson");
            request.Headers.TryAddWithoutValidation("Mcp-Session-Id", "client-session-1");
            request.Headers.TryAddWithoutValidation("MCP-Protocol-Version", "2025-06-18");
            request.Content = new StringContent(requestBody, Encoding.UTF8, "application/json");
            using var response = await client.SendAsync(
                request,
                HttpCompletionOption.ResponseHeadersRead,
                requestCts.Token);
            if (response.StatusCode != HttpStatusCode.OK)
            {
                throw new InvalidOperationException($"Unexpected status {(int)response.StatusCode}.");
            }

            var contentType = response.Content.Headers.ContentType?.MediaType;
            var sessionId = response.Headers.TryGetValues("Mcp-Session-Id", out var sessionValues)
                ? Assert.Single(sessionValues)
                : null;
            var upstreamHeader = response.Headers.TryGetValues("X-Mcp-Upstream", out var upstreamValues)
                ? Assert.Single(upstreamValues)
                : null;
            var stream = await response.Content.ReadAsStreamAsync(requestCts.Token);
            using var reader = new StreamReader(stream, Encoding.UTF8);
            var lines = new List<string>();
            while (true)
            {
                var line = await reader.ReadLineAsync(requestCts.Token);
                if (line is null)
                {
                    break;
                }

                lines.Add(line);
                if (line == firstLine)
                {
                    firstChunkSeen.TrySetResult(line);
                }
            }

            return (contentType, sessionId, upstreamHeader, Lines: lines);
        });

        try
        {
            var winner = await Task.WhenAny(firstChunkSeen.Task, Task.Delay(TimeSpan.FromSeconds(3)));
            Assert.True(
                ReferenceEquals(winner, firstChunkSeen.Task),
                "The first MCP streamed chunk was not delivered before the upstream completed.");

            releaseGate.TrySetResult();
            var result = await readTask.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal("application/x-ndjson", result.contentType);
            Assert.Equal("session-abc-123", result.sessionId);
            Assert.Equal("yes", result.upstreamHeader);
            Assert.Equal(new[] { firstLine, secondLine }, result.Lines.ToArray());
        }
        finally
        {
            releaseGate.TrySetResult();
            try
            {
                await readTask.WaitAsync(TimeSpan.FromSeconds(10));
            }
            catch
            {
            }
        }

        var forwarded = Assert.Single(stub.Requests);
        Assert.Equal("POST", forwarded.Method);
        Assert.Equal("/mcp?trace=1", forwarded.RawTarget);
        Assert.Equal(Encoding.UTF8.GetBytes(requestBody), forwarded.Body);
        Assert.Equal(new Uri(stub.BaseUri).Authority, forwarded.GetHeader("Host"));
        Assert.False(forwarded.HasHeader("Authorization"));
        Assert.Equal("application/json; charset=utf-8", forwarded.GetHeader("Content-Type"));
        Assert.Equal("application/json, application/x-ndjson", forwarded.GetHeader("Accept"));
        Assert.Equal("client-session-1", forwarded.GetHeader("Mcp-Session-Id"));
        Assert.Equal("2025-06-18", forwarded.GetHeader("MCP-Protocol-Version"));
    }

    [Fact]
    public async Task Unreachable_upstream_returns_structured_error_and_agent_stays_healthy()
    {
        const string testName = nameof(Unreachable_upstream_returns_structured_error_and_agent_stays_healthy);
        var unavailablePort = TestPaths.GetFreeTcpPort();

        await using var agent = await AgentFixture.StartAsync(testName, $"http://127.0.0.1:{unavailablePort}");
        var token = await agent.PairAsync();
        using var client = TestPaths.CreateAgentHttpClient();

        foreach (var path in new[] { "/api/containers", "/mcp" })
        {
            using var response = await AgentPairingTests.SendAsync(client, HttpMethod.Get, agent.Port, path, token);
            Assert.Equal(HttpStatusCode.BadGateway, response.StatusCode);
            var body = await response.Content.ReadAsStringAsync();
            AgentPairingTests.AssertStructuredError(body, "upstream-unavailable");
            Assert.DoesNotContain(token, body);
        }

        using (var health = await client.GetAsync($"https://127.0.0.1:{agent.Port}/agent/health"))
        {
            Assert.Equal(HttpStatusCode.OK, health.StatusCode);
            using var payload = JsonDocument.Parse(await health.Content.ReadAsStringAsync());
            Assert.Equal("Wincontainer Companion Agent", payload.RootElement.GetProperty("product").GetString());
            Assert.Equal("1", payload.RootElement.GetProperty("protocolVersion").GetString());
            Assert.Equal(ConsoleBuildInfo.Version, payload.RootElement.GetProperty("version").GetString());
        }

        Assert.False(agent.Process.HasExited);
    }

    [Fact]
    public async Task Device_token_is_never_forwarded_upstream_or_written_to_agent_output()
    {
        const string testName = nameof(Device_token_is_never_forwarded_upstream_or_written_to_agent_output);
        const string invalidToken = "not-a-real-token";

        await using var stub = StubUpstreamServer.Start(_ => new StubResponse
        {
            StatusCode = 200,
            Body = Encoding.UTF8.GetBytes("{\"ok\":true}")
        }.AddHeader("Content-Type", "application/json"));
        var stateDirectory = TestPaths.NewTempDirectory(testName);
        var agentPort = TestPaths.GetFreeTcpPort();
        var agent = await AgentProcess.StartAsync(agentPort, stateDirectory, stub.BaseUri);
        var stopped = false;
        try
        {
            using var client = TestPaths.CreateAgentHttpClient();
            var code = await AgentPairingTests.IssuePairingCodeAsync(stateDirectory, agentPort);
            string token;
            using (var pair = await AgentPairingTests.PostPairAsync(client, agentPort, code))
            {
                Assert.Equal(HttpStatusCode.OK, pair.StatusCode);
                using var payload = JsonDocument.Parse(await pair.Content.ReadAsStringAsync());
                token = payload.RootElement.GetProperty("deviceToken").GetString()!;
            }

            using (var authorized = await AgentPairingTests.SendAsync(client, HttpMethod.Get, agentPort, "/api/containers", token))
            {
                Assert.Equal(HttpStatusCode.OK, authorized.StatusCode);
            }

            using (var missing = await AgentPairingTests.SendAsync(client, HttpMethod.Get, agentPort, "/api/containers", null))
            {
                Assert.Equal(HttpStatusCode.Unauthorized, missing.StatusCode);
                var missingBody = await missing.Content.ReadAsStringAsync();
                AgentPairingTests.AssertStructuredError(missingBody, "unauthorized");
                Assert.DoesNotContain(token, missingBody);
            }

            using (var invalid = await AgentPairingTests.SendAsync(client, HttpMethod.Get, agentPort, "/mcp", invalidToken))
            {
                Assert.Equal(HttpStatusCode.Unauthorized, invalid.StatusCode);
                var invalidBody = await invalid.Content.ReadAsStringAsync();
                AgentPairingTests.AssertStructuredError(invalidBody, "unauthorized");
                Assert.DoesNotContain(invalidToken, invalidBody);
            }

            var forwarded = Assert.Single(stub.Requests);
            Assert.Equal("/api/containers", forwarded.RawTarget);
            Assert.False(forwarded.HasHeader("Authorization"));
            Assert.DoesNotContain(token, forwarded.RawTarget);
            foreach (var header in forwarded.Headers)
            {
                foreach (var value in header.Value)
                {
                    Assert.DoesNotContain(token, value);
                }
            }

            Assert.DoesNotContain(token, Encoding.UTF8.GetString(forwarded.Body));

            await agent.DisposeAsync();
            stopped = true;
            var agentOutput = await agent.StandardOutput;
            var agentErrors = await agent.StandardError;
            Assert.DoesNotContain(token, agentOutput);
            Assert.DoesNotContain(token, agentErrors);
            Assert.DoesNotContain(invalidToken, agentOutput);
            Assert.DoesNotContain(invalidToken, agentErrors);
            Assert.DoesNotContain(code, agentOutput);
            Assert.DoesNotContain(code, agentErrors);

            foreach (var file in Directory.EnumerateFiles(stateDirectory, "*", SearchOption.AllDirectories))
            {
                var bytes = await File.ReadAllBytesAsync(file);
                Assert.Equal(-1, bytes.AsSpan().IndexOf(Encoding.UTF8.GetBytes(token)));
                Assert.Equal(-1, bytes.AsSpan().IndexOf(Encoding.UTF8.GetBytes(code)));
            }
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

    [Fact]
    public async Task Disallowed_paths_and_traversal_targets_return_not_found_without_reaching_upstream()
    {
        const string testName = nameof(Disallowed_paths_and_traversal_targets_return_not_found_without_reaching_upstream);

        await using var stub = StubUpstreamServer.Start(_ => new StubResponse
        {
            StatusCode = 200,
            Body = Encoding.UTF8.GetBytes("should-not-be-reached")
        });
        await using var agent = await AgentFixture.StartAsync(testName, stub.BaseUri);
        var token = await agent.PairAsync();
        using var client = TestPaths.CreateAgentHttpClient();

        var disallowedPaths = new[]
        {
            "/",
            "/healthz",
            "/api",
            "/apiary/containers",
            "/mcp/",
            "/mcp/extra",
            "/other",
            "/agentish"
        };
        foreach (var path in disallowedPaths)
        {
            using var response = await AgentPairingTests.SendAsync(client, HttpMethod.Get, agent.Port, path, token);
            Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
            AgentPairingTests.AssertStructuredError(
                await response.Content.ReadAsStringAsync(),
                "not-found");
        }

        using (var postHealth = await AgentPairingTests.SendAsync(client, HttpMethod.Post, agent.Port, "/agent/health", token))
        {
            Assert.Equal(HttpStatusCode.NotFound, postHealth.StatusCode);
            AgentPairingTests.AssertStructuredError(await postHealth.Content.ReadAsStringAsync(), "not-found");
        }

        using (var getPair = await AgentPairingTests.SendAsync(client, HttpMethod.Get, agent.Port, "/agent/pair", token))
        {
            Assert.Equal(HttpStatusCode.NotFound, getPair.StatusCode);
            AgentPairingTests.AssertStructuredError(await getPair.Content.ReadAsStringAsync(), "not-found");
        }

        var rawTargets = new[]
        {
            "/api/../secret",
            "/api/%2e%2e/secret",
            "/api/..%2Fsecret",
            "/api/%2e%2e%2fsecret",
            "/api/sub/../../secret",
            "/api/..%5Csecret",
            "/api/%2e%2e%5csecret",
            "/mcp/../secret",
            "/mcp/%2e%2e/secret"
        };
        foreach (var rawTarget in rawTargets)
        {
            var raw = await SendRawAsync(agent.Port, rawTarget, token);
            Assert.True(
                raw.StatusCode == 404,
                $"Expected 404 for raw target '{rawTarget}', got {raw.StatusCode}: {raw.Body}");
            AgentPairingTests.AssertStructuredError(raw.Body, "not-found");
        }

        var absoluteForm = await SendRawAsync(
            agent.Port,
            $"http://127.0.0.1:{stub.Port}/api/containers",
            token);
        Assert.InRange(absoluteForm.StatusCode, 400, 499);

        Assert.Empty(stub.Requests);
    }

    private static async Task<(int StatusCode, string HeaderBlock, string Body)> SendRawAsync(
        int port,
        string rawTarget,
        string token,
        string connectionHeader = "close",
        IReadOnlyList<(string Name, string Value)>? extraHeaders = null)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var tcp = new TcpClient();
        await tcp.ConnectAsync(IPAddress.Loopback, port, timeout.Token);
        await using var ssl = new SslStream(
            tcp.GetStream(),
            leaveInnerStreamOpen: false,
            (_, _, _, _) => true);
        await ssl.AuthenticateAsClientAsync(
            new SslClientAuthenticationOptions { TargetHost = "127.0.0.1" },
            timeout.Token);

        var request = new StringBuilder()
            .Append($"GET {rawTarget} HTTP/1.1\r\n")
            .Append($"Host: 127.0.0.1:{port}\r\n")
            .Append($"Authorization: Bearer {token}\r\n")
            .Append($"Connection: {connectionHeader}\r\n");
        if (extraHeaders is not null)
        {
            foreach (var (name, value) in extraHeaders)
            {
                request.Append($"{name}: {value}\r\n");
            }
        }

        request.Append("\r\n");
        var requestBytes = Encoding.ASCII.GetBytes(request.ToString());
        await ssl.WriteAsync(requestBytes, timeout.Token);
        await ssl.FlushAsync(timeout.Token);

        using var reader = new StreamReader(ssl, Encoding.UTF8);
        var rawResponse = await reader.ReadToEndAsync(timeout.Token);
        var statusLineEnd = rawResponse.IndexOf("\r\n", StringComparison.Ordinal);
        Assert.True(statusLineEnd > 0, $"Malformed HTTP response: {rawResponse}");
        var statusLine = rawResponse[..statusLineEnd];
        var statusCode = int.Parse(statusLine.Split(' ')[1]);
        var headerEnd = rawResponse.IndexOf("\r\n\r\n", StringComparison.Ordinal);
        var headerBlock = headerEnd >= 0 ? rawResponse[..headerEnd] : string.Empty;
        var body = headerEnd >= 0 ? rawResponse[(headerEnd + 4)..] : string.Empty;
        if (headerBlock.Contains("transfer-encoding: chunked", StringComparison.OrdinalIgnoreCase))
        {
            body = DecodeChunkedBody(body);
        }

        return (statusCode, headerBlock, body);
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

            decoded.Append(chunked, offset, size);
            offset += size + 2;
        }

        return decoded.ToString();
    }

    private sealed class AgentFixture : IAsyncDisposable
    {
        private AgentFixture(AgentProcess process, string stateDirectory)
        {
            Process = process;
            StateDirectory = stateDirectory;
        }

        public AgentProcess Process { get; }

        public string StateDirectory { get; }

        public int Port => Process.Port;

        public static async Task<AgentFixture> StartAsync(string testName, string upstream)
        {
            var stateDirectory = TestPaths.NewTempDirectory(testName);
            var port = TestPaths.GetFreeTcpPort();
            AgentProcess? process = null;
            try
            {
                process = await AgentProcess.StartAsync(port, stateDirectory, upstream);
                return new AgentFixture(process, stateDirectory);
            }
            catch
            {
                if (process is not null)
                {
                    await process.DisposeAsync();
                }

                TestPaths.TryDeleteDirectory(stateDirectory);
                throw;
            }
        }

        public async Task<string> PairAsync()
        {
            using var client = TestPaths.CreateAgentHttpClient();
            var code = await AgentPairingTests.IssuePairingCodeAsync(StateDirectory, Port);
            using var response = await AgentPairingTests.PostPairAsync(client, Port, code);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            using var payload = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            return payload.RootElement.GetProperty("deviceToken").GetString()!;
        }

        public async ValueTask DisposeAsync()
        {
            await Process.DisposeAsync();
            TestPaths.TryDeleteDirectory(StateDirectory);
        }
    }
}
