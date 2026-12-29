using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using WincontainerConsole.Agent;
using WincontainerConsole.Core;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class AgentSelfUpdateServiceTests
{
    private static readonly byte[] Payload = Encoding.ASCII.GetBytes("MZself-update-test-binary-payload");

    [Fact]
    public async Task Valid_update_stages_file_launches_helper_returns_202_and_shuts_down_after_response_then_rejects_busy()
    {
        using var fixture = new SelfUpdateFixture();
        var context = SelfUpdateFixture.CreateContext(Payload);

        await fixture.Service.HandleAsync(context);

        Assert.Equal(StatusCodes.Status202Accepted, context.Response.StatusCode);
        using (var response = SelfUpdateFixture.ParseBody(context))
        {
            Assert.Equal("accepted", response.RootElement.GetProperty("status").GetString());
            Assert.Equal("1.2.3", response.RootElement.GetProperty("version").GetString());
            Assert.Equal(SelfUpdateFixture.Sha256(Payload), response.RootElement.GetProperty("sha256").GetString());
        }

        var request = Assert.Single(fixture.Launcher.Requests);
        Assert.Equal(fixture.CurrentExecutable, request.CurrentExecutablePath);
        Assert.Equal(SelfUpdateFixture.Sha256(Payload), request.Sha256Hex);
        Assert.Equal("1.2.3", request.Version);
        Assert.Equal(4242, request.ProcessId);
        Assert.Equal(ReleaseProtocol.DefaultAgentTaskName, request.TaskName);
        Assert.Equal(fixture.StateDirectory, request.StateDirectory);
        Assert.StartsWith(Path.Combine(fixture.StateDirectory, "updates"), request.StagedExecutablePath, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(ReleaseProtocol.HostExecutableName, Path.GetFileName(request.StagedExecutablePath));
        Assert.True(File.Exists(request.StagedExecutablePath));
        Assert.Equal(Payload, await File.ReadAllBytesAsync(request.StagedExecutablePath));

        var markerPath = Path.Combine(fixture.StateDirectory, "updates", "pending-update.json");
        Assert.True(File.Exists(markerPath));
        using (var marker = JsonDocument.Parse(await File.ReadAllTextAsync(markerPath)))
        {
            Assert.Equal("1.2.3", marker.RootElement.GetProperty("version").GetString());
            Assert.Equal(SelfUpdateFixture.Sha256(Payload), marker.RootElement.GetProperty("sha256").GetString());
            Assert.Equal(request.StagedExecutablePath, marker.RootElement.GetProperty("stagedExecutable").GetString());
        }

        await fixture.Shutdown.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(StatusCodes.Status202Accepted, context.Response.StatusCode);
        Assert.True(((MemoryStream)context.Response.Body).Length > 0);

        var busyContext = SelfUpdateFixture.CreateContext(Payload);
        await fixture.Service.HandleAsync(busyContext);
        SelfUpdateFixture.AssertError(busyContext, StatusCodes.Status409Conflict, AgentProtocol.UpdateInProgressCode);
        Assert.Single(fixture.Launcher.Requests);
    }

    [Fact]
    public async Task Accepted_update_uses_custom_task_name_marker_when_present()
    {
        using var fixture = new SelfUpdateFixture();
        await File.WriteAllTextAsync(Path.Combine(fixture.StateDirectory, ReleaseProtocol.AgentTaskMarkerFileName), "  Custom Companion Task  \r\n");
        var context = SelfUpdateFixture.CreateContext(Payload);

        await fixture.Service.HandleAsync(context);

        Assert.Equal(StatusCodes.Status202Accepted, context.Response.StatusCode);
        var request = Assert.Single(fixture.Launcher.Requests);
        Assert.Equal("Custom Companion Task", request.TaskName);
        await fixture.Shutdown.Task.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public void ResolveTaskName_reads_valid_marker_and_falls_back_to_default()
    {
        var root = TestPaths.NewTempDirectory(nameof(ResolveTaskName_reads_valid_marker_and_falls_back_to_default));
        try
        {
            Assert.Equal(ReleaseProtocol.DefaultAgentTaskName, AgentSelfUpdateService.ResolveTaskName(root));

            var markerPath = Path.Combine(root, ReleaseProtocol.AgentTaskMarkerFileName);
            File.WriteAllText(markerPath, "  My Agent Task  ");
            Assert.Equal("My Agent Task", AgentSelfUpdateService.ResolveTaskName(root));

            File.WriteAllText(markerPath, "   \r\n\t");
            Assert.Equal(ReleaseProtocol.DefaultAgentTaskName, AgentSelfUpdateService.ResolveTaskName(root));

            File.WriteAllText(markerPath, "Bad\nTask");
            Assert.Equal(ReleaseProtocol.DefaultAgentTaskName, AgentSelfUpdateService.ResolveTaskName(root));

            File.WriteAllText(markerPath, new string('A', 257));
            Assert.Equal(ReleaseProtocol.DefaultAgentTaskName, AgentSelfUpdateService.ResolveTaskName(root));

            var maxLength = new string('B', 256);
            File.WriteAllText(markerPath, maxLength);
            Assert.Equal(maxLength, AgentSelfUpdateService.ResolveTaskName(root));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(root);
        }
    }

    [Fact]
    public async Task Non_octet_stream_request_is_rejected_before_reading_body()
    {
        using var fixture = new SelfUpdateFixture();
        var context = SelfUpdateFixture.CreateContext(Payload, contentType: "application/json");

        await fixture.Service.HandleAsync(context);

        SelfUpdateFixture.AssertError(context, StatusCodes.Status415UnsupportedMediaType, AgentProtocol.UnsupportedMediaTypeCode);
        Assert.Empty(fixture.Launcher.Requests);
        Assert.False(fixture.Shutdown.Task.IsCompleted);
        Assert.False(Directory.Exists(Path.Combine(fixture.StateDirectory, "updates")));
    }

    [Fact]
    public async Task Invalid_version_header_values_are_rejected()
    {
        using var fixture = new SelfUpdateFixture();
        foreach (var version in new string?[] { null, string.Empty, "v1.2.3", "1.2", "1.2.3+build", "1.2.3\n", " 1.2.3", "not-a-version" })
        {
            var context = SelfUpdateFixture.CreateContext(Payload, version: version);
            await fixture.Service.HandleAsync(context);
            SelfUpdateFixture.AssertError(context, StatusCodes.Status400BadRequest, AgentProtocol.UpdateInvalidCode);
        }

        Assert.Empty(fixture.Launcher.Requests);
        Assert.False(fixture.Shutdown.Task.IsCompleted);
    }

    [Fact]
    public async Task Invalid_sha256_header_values_are_rejected()
    {
        using var fixture = new SelfUpdateFixture();
        var validSha = SelfUpdateFixture.Sha256(Payload);
        var invalidValues = new string?[]
        {
            null,
            string.Empty,
            validSha[..63],
            validSha + "0",
            validSha.ToUpperInvariant(),
            new string('g', 64),
            validSha + "\n"
        };
        foreach (var sha in invalidValues)
        {
            var context = SelfUpdateFixture.CreateContext(Payload, sha: sha);
            await fixture.Service.HandleAsync(context);
            SelfUpdateFixture.AssertError(context, StatusCodes.Status400BadRequest, AgentProtocol.UpdateInvalidCode);
        }

        Assert.Empty(fixture.Launcher.Requests);
    }

    [Fact]
    public async Task Declared_length_zero_or_over_limit_is_rejected()
    {
        using var fixture = new SelfUpdateFixture(maxUpdateBytes: 10);

        var emptyContext = SelfUpdateFixture.CreateContext([], declaredLength: 0);
        await fixture.Service.HandleAsync(emptyContext);
        SelfUpdateFixture.AssertError(emptyContext, StatusCodes.Status400BadRequest, AgentProtocol.UpdateInvalidCode);

        var overContext = SelfUpdateFixture.CreateContext(Payload[..5], declaredLength: 11);
        await fixture.Service.HandleAsync(overContext);
        SelfUpdateFixture.AssertError(overContext, StatusCodes.Status413PayloadTooLarge, AgentProtocol.UpdateTooLargeCode);

        Assert.Empty(fixture.Launcher.Requests);
        Assert.False(Directory.Exists(Path.Combine(fixture.StateDirectory, "updates")));
    }

    [Fact]
    public async Task Stream_over_limit_without_content_length_is_rejected_and_staging_is_cleaned()
    {
        using var fixture = new SelfUpdateFixture(maxUpdateBytes: 10);
        var body = Encoding.ASCII.GetBytes("MZtoo-large-bytes");
        var context = SelfUpdateFixture.CreateContext(body, includeContentLength: false);

        await fixture.Service.HandleAsync(context);

        SelfUpdateFixture.AssertError(context, StatusCodes.Status413PayloadTooLarge, AgentProtocol.UpdateTooLargeCode);
        Assert.Empty(fixture.Launcher.Requests);
        Assert.False(fixture.Shutdown.Task.IsCompleted);
        Assert.Empty(SelfUpdateFixture.StagedDirectories(fixture.StateDirectory));
    }

    [Fact]
    public async Task Non_pe_body_is_rejected_and_staging_is_cleaned()
    {
        using var fixture = new SelfUpdateFixture();
        var body = Encoding.ASCII.GetBytes("not-an-executable");
        var context = SelfUpdateFixture.CreateContext(body);

        await fixture.Service.HandleAsync(context);

        SelfUpdateFixture.AssertError(context, StatusCodes.Status400BadRequest, AgentProtocol.UpdateInvalidCode);
        Assert.Empty(fixture.Launcher.Requests);
        Assert.Empty(SelfUpdateFixture.StagedDirectories(fixture.StateDirectory));
    }

    [Fact]
    public async Task Hash_mismatch_is_rejected_and_staging_is_cleaned()
    {
        using var fixture = new SelfUpdateFixture();
        var body = Encoding.ASCII.GetBytes("MZcorrect-body-bytes");
        var other = Encoding.ASCII.GetBytes("MZdifferent-body-XXX");
        Assert.Equal(body.Length, other.Length);
        var context = SelfUpdateFixture.CreateContext(body, sha: SelfUpdateFixture.Sha256(other));

        await fixture.Service.HandleAsync(context);

        SelfUpdateFixture.AssertError(context, StatusCodes.Status400BadRequest, AgentProtocol.UpdateHashMismatchCode);
        Assert.Empty(fixture.Launcher.Requests);
        Assert.Empty(SelfUpdateFixture.StagedDirectories(fixture.StateDirectory));
    }

    [Fact]
    public async Task Incomplete_or_empty_body_is_rejected_and_staging_is_cleaned()
    {
        using var fixture = new SelfUpdateFixture();

        var incompleteContext = SelfUpdateFixture.CreateContext(Payload, declaredLength: Payload.Length + 2);
        await fixture.Service.HandleAsync(incompleteContext);
        SelfUpdateFixture.AssertError(incompleteContext, StatusCodes.Status400BadRequest, AgentProtocol.UpdateInvalidCode);

        var emptyContext = SelfUpdateFixture.CreateContext([], includeContentLength: false);
        await fixture.Service.HandleAsync(emptyContext);
        SelfUpdateFixture.AssertError(emptyContext, StatusCodes.Status400BadRequest, AgentProtocol.UpdateInvalidCode);

        Assert.Empty(fixture.Launcher.Requests);
        Assert.Empty(SelfUpdateFixture.StagedDirectories(fixture.StateDirectory));
    }

    [Fact]
    public async Task Launch_failure_cleans_staging_and_marker_resets_busy_and_does_not_shutdown()
    {
        using var fixture = new SelfUpdateFixture();
        fixture.Launcher.Succeed = false;

        var failedContext = SelfUpdateFixture.CreateContext(Payload);
        await fixture.Service.HandleAsync(failedContext);

        SelfUpdateFixture.AssertError(failedContext, StatusCodes.Status500InternalServerError, AgentProtocol.UpdateLaunchFailedCode);
        Assert.Single(fixture.Launcher.Requests);
        Assert.False(fixture.Shutdown.Task.IsCompleted);
        Assert.Empty(SelfUpdateFixture.StagedDirectories(fixture.StateDirectory));
        Assert.False(File.Exists(Path.Combine(fixture.StateDirectory, "updates", "pending-update.json")));

        fixture.Launcher.Succeed = true;
        var retryContext = SelfUpdateFixture.CreateContext(Payload);
        await fixture.Service.HandleAsync(retryContext);

        Assert.Equal(StatusCodes.Status202Accepted, retryContext.Response.StatusCode);
        Assert.Equal(2, fixture.Launcher.Requests.Count);
        await fixture.Shutdown.Task.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task Launcher_exception_is_treated_as_launch_failure_and_cleans_up()
    {
        using var fixture = new SelfUpdateFixture();
        fixture.Launcher.Throw = true;
        var context = SelfUpdateFixture.CreateContext(Payload);

        await fixture.Service.HandleAsync(context);

        SelfUpdateFixture.AssertError(context, StatusCodes.Status500InternalServerError, AgentProtocol.UpdateLaunchFailedCode);
        Assert.False(fixture.Shutdown.Task.IsCompleted);
        Assert.Empty(SelfUpdateFixture.StagedDirectories(fixture.StateDirectory));
        Assert.False(File.Exists(Path.Combine(fixture.StateDirectory, "updates", "pending-update.json")));
    }

    [Fact]
    public async Task Self_update_is_unsupported_when_running_process_is_not_installed_host_executable()
    {
        var root = TestPaths.NewTempDirectory(nameof(Self_update_is_unsupported_when_running_process_is_not_installed_host_executable));
        try
        {
            var stateDirectory = Path.Combine(root, "state");
            Directory.CreateDirectory(stateDirectory);
            var otherExe = Path.Combine(root, "dotnet.exe");
            await File.WriteAllBytesAsync(otherExe, Payload);
            var missingHost = Path.Combine(root, "missing", ReleaseProtocol.HostExecutableName);

            foreach (var currentPath in new[] { otherExe, missingHost, "relative\\" + ReleaseProtocol.HostExecutableName, null })
            {
                var launcher = new FakeUpdateLauncher();
                var service = new AgentSelfUpdateService(
                    stateDirectory,
                    launcher,
                    () => currentPath,
                    () => 4242,
                    () => { },
                    TimeSpan.Zero);
                var context = SelfUpdateFixture.CreateContext(Payload);

                await service.HandleAsync(context);

                SelfUpdateFixture.AssertError(context, StatusCodes.Status409Conflict, AgentProtocol.UpdateUnsupportedCode);
                Assert.Empty(launcher.Requests);
            }

            Assert.False(Directory.Exists(Path.Combine(stateDirectory, "updates")));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(root);
        }
    }

    private sealed class SelfUpdateFixture : IDisposable
    {
        private readonly string _root;

        public SelfUpdateFixture(long? maxUpdateBytes = null)
        {
            _root = TestPaths.NewTempDirectory(nameof(SelfUpdateFixture));
            StateDirectory = Path.Combine(_root, "agent-state");
            Directory.CreateDirectory(StateDirectory);
            CurrentExecutable = Path.Combine(_root, "install", ReleaseProtocol.HostExecutableName);
            Directory.CreateDirectory(Path.GetDirectoryName(CurrentExecutable)!);
            File.WriteAllBytes(CurrentExecutable, Payload);
            Launcher = new FakeUpdateLauncher();
            Shutdown = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            Service = new AgentSelfUpdateService(
                StateDirectory,
                Launcher,
                () => CurrentExecutable,
                () => 4242,
                () => Shutdown.TrySetResult(),
                TimeSpan.Zero,
                maxUpdateBytes,
                () => new DateTimeOffset(2026, 3, 4, 5, 6, 7, TimeSpan.Zero));
        }

        public string StateDirectory { get; }

        public string CurrentExecutable { get; }

        public FakeUpdateLauncher Launcher { get; }

        public TaskCompletionSource Shutdown { get; }

        public AgentSelfUpdateService Service { get; }

        public static DefaultHttpContext CreateContext(
            byte[] body,
            string? version = "1.2.3",
            string? sha = "AUTO",
            string contentType = "application/octet-stream",
            long? declaredLength = null,
            bool includeContentLength = true)
        {
            var context = new DefaultHttpContext();
            context.Request.Method = HttpMethods.Post;
            context.Request.Path = AgentProtocol.SelfUpdatePath;
            context.Request.ContentType = contentType;
            context.Request.Body = new MemoryStream(body, writable: false);
            context.Response.Body = new MemoryStream();
            if (version is not null)
            {
                context.Request.Headers[ReleaseProtocol.UpdateVersionHeader] = version;
            }

            var effectiveSha = string.Equals(sha, "AUTO", StringComparison.Ordinal) ? Sha256(body) : sha;
            if (effectiveSha is not null)
            {
                context.Request.Headers[ReleaseProtocol.UpdateSha256Header] = effectiveSha;
            }

            if (includeContentLength)
            {
                context.Request.ContentLength = declaredLength ?? body.Length;
            }

            return context;
        }

        public static string Sha256(byte[] bytes)
        {
            return Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
        }

        public static void AssertError(DefaultHttpContext context, int statusCode, string errorCode)
        {
            Assert.Equal(statusCode, context.Response.StatusCode);
            using var payload = ParseBody(context);
            var root = payload.RootElement;
            Assert.Equal(errorCode, root.GetProperty("code").GetString());
            Assert.False(string.IsNullOrWhiteSpace(root.GetProperty("error").GetString()));
        }

        public static JsonDocument ParseBody(DefaultHttpContext context)
        {
            context.Response.Body.Position = 0;
            return JsonDocument.Parse(context.Response.Body);
        }

        public static string[] StagedDirectories(string stateDirectory)
        {
            var updates = Path.Combine(stateDirectory, "updates");
            return Directory.Exists(updates) ? Directory.GetDirectories(updates) : [];
        }

        public void Dispose()
        {
            TestPaths.TryDeleteDirectory(_root);
        }
    }
}

public sealed class AgentSelfUpdateHostTests
{
    private static readonly byte[] Payload = Encoding.ASCII.GetBytes("MZhost-self-update-binary");

    [Fact]
    public async Task Self_update_endpoint_requires_device_token_and_authorized_upload_returns_202_and_signals_shutdown()
    {
        var root = TestPaths.NewTempDirectory(nameof(Self_update_endpoint_requires_device_token_and_authorized_upload_returns_202_and_signals_shutdown));
        try
        {
            var stateDirectory = Path.Combine(root, "agent-state");
            Directory.CreateDirectory(stateDirectory);
            const string deviceToken = "self-update-device-token";
            using (new AgentIdentityStore(stateDirectory).LoadOrCreate())
            {
            }

            new AgentStateStore(stateDirectory).Update(state => state with
            {
                DeviceTokenHash = AgentPairingService.HashSecret(deviceToken)
            });

            var installedExe = Path.Combine(root, "install", ReleaseProtocol.HostExecutableName);
            Directory.CreateDirectory(Path.GetDirectoryName(installedExe)!);
            await File.WriteAllBytesAsync(installedExe, Encoding.ASCII.GetBytes("MZinstalled-old-host"));

            var launcher = new FakeUpdateLauncher();
            var shutdown = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var port = TestPaths.GetFreeTcpPort();
            var host = new AgentHost(
                new AgentSettings(stateDirectory, port, "http://127.0.0.1:5123"),
                launcher,
                () => shutdown.TrySetResult(),
                TimeSpan.Zero,
                () => installedExe,
                () => 5151);

            await using var app = await host.StartApplicationAsync(CancellationToken.None);
            using var client = TestPaths.CreateAgentHttpClient();

            using (var unauthenticated = await client.SendAsync(CreateRequest(port, token: null)))
            {
                var body = await unauthenticated.Content.ReadAsStringAsync();
                Assert.Equal(HttpStatusCode.Unauthorized, unauthenticated.StatusCode);
                Assert.Equal("Bearer", unauthenticated.Headers.WwwAuthenticate.ToString());
                using var error = JsonDocument.Parse(body);
                Assert.Equal(AgentProtocol.UnauthorizedCode, error.RootElement.GetProperty("code").GetString());
            }

            using (var wrongToken = await client.SendAsync(CreateRequest(port, token: "wrong-token")))
            {
                Assert.Equal(HttpStatusCode.Unauthorized, wrongToken.StatusCode);
            }

            Assert.Empty(launcher.Requests);
            Assert.False(Directory.Exists(Path.Combine(stateDirectory, "updates")));

            using (var authorized = await client.SendAsync(CreateRequest(port, deviceToken)))
            {
                var body = await authorized.Content.ReadAsStringAsync();
                Assert.Equal(HttpStatusCode.Accepted, authorized.StatusCode);
                using var response = JsonDocument.Parse(body);
                Assert.Equal("accepted", response.RootElement.GetProperty("status").GetString());
                Assert.Equal("1.2.3", response.RootElement.GetProperty("version").GetString());
                Assert.Equal(Convert.ToHexString(SHA256.HashData(Payload)).ToLowerInvariant(), response.RootElement.GetProperty("sha256").GetString());
            }

            var launch = Assert.Single(launcher.Requests);
            Assert.Equal(installedExe, launch.CurrentExecutablePath);
            Assert.Equal(5151, launch.ProcessId);
            Assert.Equal(ReleaseProtocol.DefaultAgentTaskName, launch.TaskName);
            Assert.Equal(stateDirectory, launch.StateDirectory);
            Assert.Equal(Payload, await File.ReadAllBytesAsync(launch.StagedExecutablePath));
            await shutdown.Task.WaitAsync(TimeSpan.FromSeconds(5));

            using var health = await client.GetAsync($"https://127.0.0.1:{port}{AgentProtocol.HealthPath}");
            Assert.Equal(HttpStatusCode.OK, health.StatusCode);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(root);
        }
    }

    private static HttpRequestMessage CreateRequest(int port, string? token)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, $"https://127.0.0.1:{port}{AgentProtocol.SelfUpdatePath}")
        {
            Content = new ByteArrayContent(Payload)
        };
        request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        request.Headers.Add(ReleaseProtocol.UpdateVersionHeader, "1.2.3");
        request.Headers.Add(ReleaseProtocol.UpdateSha256Header, Convert.ToHexString(SHA256.HashData(Payload)).ToLowerInvariant());
        if (token is not null)
        {
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        }

        return request;
    }
}

internal sealed class FakeUpdateLauncher : IAgentUpdateLauncher
{
    public bool Succeed { get; set; } = true;

    public bool Throw { get; set; }

    public List<AgentUpdateLaunchRequest> Requests { get; } = [];

    public bool TryLaunch(AgentUpdateLaunchRequest request, out string? error)
    {
        Requests.Add(request);
        if (Throw)
        {
            throw new InvalidOperationException("Simulated helper launch failure.");
        }

        error = Succeed ? null : "The update helper process could not be started.";
        return Succeed;
    }
}
