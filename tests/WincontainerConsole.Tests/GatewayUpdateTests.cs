using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using WincontainerConsole.Core;
using WincontainerConsole.Gateway;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class GatewayUpdateTransportTests
{
    [Fact]
    public void ClassifyResponse_maps_agent_statuses_to_stable_gateway_codes()
    {
        AssertAccepted(PinnedGatewayUpdateTransport.ClassifyResponse(202, "{\"status\":\"accepted\"}"));
        AssertFailure(PinnedGatewayUpdateTransport.ClassifyResponse(400, "{\"error\":\"The uploaded update did not match the declared SHA-256.\",\"code\":\"update-hash-mismatch\"}"), GatewayProtocol.UpdateChecksumMismatchCode);
        AssertFailure(PinnedGatewayUpdateTransport.ClassifyResponse(400, "{\"error\":\"The update version header is missing or invalid.\",\"code\":\"update-invalid\"}"), GatewayProtocol.UpdateRejectedCode);
        AssertFailure(PinnedGatewayUpdateTransport.ClassifyResponse(401, "{\"error\":\"Authentication is required.\",\"code\":\"unauthorized\"}"), GatewayProtocol.StatePairingRevoked);
        AssertFailure(PinnedGatewayUpdateTransport.ClassifyResponse(403, null), GatewayProtocol.StatePairingRevoked);
        AssertFailure(PinnedGatewayUpdateTransport.ClassifyResponse(404, "{\"error\":\"Not found.\",\"code\":\"not-found\"}"), GatewayProtocol.UpdateNotSupportedCode);
        AssertFailure(PinnedGatewayUpdateTransport.ClassifyResponse(409, "{\"error\":\"An update is already being applied.\",\"code\":\"update-in-progress\"}"), GatewayProtocol.UpdateInProgressCode);
        AssertFailure(PinnedGatewayUpdateTransport.ClassifyResponse(409, "{\"error\":\"Self-update is only supported for the installed wincontainer-console-host.exe host.\",\"code\":\"update-unsupported\"}"), GatewayProtocol.UpdateRejectedCode);
        AssertFailure(PinnedGatewayUpdateTransport.ClassifyResponse(413, "{\"error\":\"Too large.\",\"code\":\"update-too-large\"}"), GatewayProtocol.UpdateTooLargeCode);
        AssertFailure(PinnedGatewayUpdateTransport.ClassifyResponse(415, "{\"error\":\"Bad type.\",\"code\":\"unsupported-media-type\"}"), GatewayProtocol.UpdateRejectedCode);
        AssertFailure(PinnedGatewayUpdateTransport.ClassifyResponse(500, "{\"error\":\"The update helper could not be launched.\",\"code\":\"update-launch-failed\"}"), GatewayProtocol.UpdateSendFailedCode);
        AssertFailure(PinnedGatewayUpdateTransport.ClassifyResponse(302, null), GatewayProtocol.UpdateSendFailedCode);
    }

    [Fact]
    public void ParseHealthResponse_only_accepts_valid_health_payloads()
    {
        var ok = PinnedGatewayUpdateTransport.ParseHealthResponse(
            StatusCodes.Status200OK,
            "{\"product\":\"Wincontainer Companion Agent\",\"protocolVersion\":\"1\",\"version\":\"1.2.3\"}");
        Assert.Equal(GatewayHealthPollStatus.Ok, ok.Status);
        Assert.Equal("1.2.3", ok.Version);

        AssertUnreachable(PinnedGatewayUpdateTransport.ParseHealthResponse(StatusCodes.Status200OK, "not-json"));
        AssertUnreachable(PinnedGatewayUpdateTransport.ParseHealthResponse(StatusCodes.Status200OK, "{\"product\":\"x\"}"));
        AssertUnreachable(PinnedGatewayUpdateTransport.ParseHealthResponse(StatusCodes.Status401Unauthorized, null));
        AssertUnreachable(PinnedGatewayUpdateTransport.ParseHealthResponse(StatusCodes.Status503ServiceUnavailable, "{}"));
    }

    [Fact]
    public void TransportFailure_distinguishes_offline_from_certificate_mismatch()
    {
        var offlineState = new PinnedCertificateState(new string('a', 64));
        var offline = PinnedGatewayUpdateTransport.TransportFailure(offlineState);
        Assert.False(offline.Accepted);
        Assert.Equal(GatewayProtocol.StateDeviceOffline, offline.FailureCode);
        Assert.Equal("The remote device could not be reached.", offline.FailureMessage);

        var mismatchState = new PinnedCertificateState(new string('a', 64));
        Assert.False(mismatchState.Validate(null));
        Assert.True(mismatchState.Mismatch);
        var mismatch = PinnedGatewayUpdateTransport.TransportFailure(mismatchState);
        Assert.False(mismatch.Accepted);
        Assert.Equal(GatewayProtocol.StateIdentityChanged, mismatch.FailureCode);
        Assert.Equal("The remote device certificate does not match the confirmed fingerprint.", mismatch.FailureMessage);
    }

    private static void AssertAccepted(GatewayUpdateSendResult result)
    {
        Assert.True(result.Accepted);
        Assert.Null(result.FailureCode);
        Assert.Null(result.FailureMessage);
    }

    private static void AssertFailure(GatewayUpdateSendResult result, string expectedCode)
    {
        Assert.False(result.Accepted);
        Assert.Equal(expectedCode, result.FailureCode);
        Assert.False(string.IsNullOrWhiteSpace(result.FailureMessage));
    }

    private static void AssertUnreachable(GatewayHealthPollResult result)
    {
        Assert.Equal(GatewayHealthPollStatus.Unreachable, result.Status);
        Assert.Null(result.Version);
    }
}

public sealed class GatewayUpdateServiceTests
{
    private const string DeviceId = "11111111-1111-4111-8111-111111111111";
    private const string StoredToken = "device-token-for-update-tests";
    private static readonly string StoredPin = new('A', 64);
    private static readonly byte[] Payload = Encoding.ASCII.GetBytes("MZgateway-update-payload");

    [Fact]
    public void StartUpdate_validates_local_unknown_device_and_release_tag_without_calling_release_source()
    {
        using var fixture = new UpdateFixture();
        using var service = new GatewayUpdateService(fixture.Registry, fixture.StateDirectory, fixture.Source, fixture.Transport);

        var local = service.StartUpdate(GatewayProtocol.LocalDeviceId, new DeviceUpdateRequest("latest"));
        Assert.Equal(400, local.StatusCode);
        Assert.Equal("local-device-unsupported", GatewayErrorCode(local));

        var unknown = service.StartUpdate(Guid.NewGuid().ToString(), new DeviceUpdateRequest("latest"));
        Assert.Equal(404, unknown.StatusCode);
        Assert.Equal(GatewayProtocol.DeviceNotFoundCode, GatewayErrorCode(unknown));

        foreach (var invalidTag in new[] { "main", "1.2.3", "v1.2", "../latest", "v1.2.3;rm" })
        {
            var invalid = service.StartUpdate(DeviceId, new DeviceUpdateRequest(invalidTag));
            Assert.Equal(400, invalid.StatusCode);
            Assert.Equal(GatewayProtocol.UpdateInvalidReleaseTagCode, GatewayErrorCode(invalid));
        }

        Assert.Empty(fixture.Source.RequestedTags);
        Assert.Empty(fixture.Transport.Sends);

        var localGet = service.GetLatestUpdate(GatewayProtocol.LocalDeviceId);
        Assert.Equal(400, localGet.StatusCode);
        var unknownGet = service.GetLatestUpdate(Guid.NewGuid().ToString());
        Assert.Equal(404, unknownGet.StatusCode);
        var idle = service.GetLatestUpdate(DeviceId);
        Assert.Equal(200, idle.StatusCode);
        var idleJob = Assert.IsType<DeviceUpdateJobDto>(idle.Payload);
        Assert.Null(idleJob.JobId);
        Assert.Equal(DeviceId, idleJob.DeviceId);
        Assert.Equal(GatewayProtocol.UpdateStatusIdle, idleJob.Status);
    }

    [Fact]
    public async Task Update_transitions_through_all_states_completes_only_on_target_health_and_cleans_staged_file()
    {
        using var fixture = new UpdateFixture();
        var source = fixture.Source;
        var transport = fixture.Transport;
        var resolveStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resolveGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var sendStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var sendGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var pollStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var pollGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var metadata = fixture.CreateMetadata(Payload);

        source.OnResolve = async (_, cancellationToken) =>
        {
            resolveStarted.TrySetResult();
            await resolveGate.Task.WaitAsync(cancellationToken);
            return GatewayReleaseResult.Ok(metadata);
        };
        source.OnDownload = (_, path, _) => fixture.DefaultDownload(Payload, path);
        transport.OnSend = async (_, _, cancellationToken) =>
        {
            sendStarted.TrySetResult();
            await sendGate.Task.WaitAsync(cancellationToken);
            return GatewayUpdateSendResult.Ok();
        };
        transport.OnPoll = async (_, cancellationToken) =>
        {
            pollStarted.TrySetResult();
            await pollGate.Task.WaitAsync(cancellationToken);
            return GatewayHealthPollResult.Reachable("v1.2.3");
        };

        var startTime = new DateTimeOffset(2026, 1, 2, 3, 4, 5, TimeSpan.Zero);
        using var service = new GatewayUpdateService(
            fixture.Registry,
            fixture.StateDirectory,
            source,
            transport,
            new GatewayUpdateOptions
            {
                RestartTimeout = TimeSpan.FromSeconds(90),
                PollInterval = TimeSpan.FromSeconds(2),
                UtcNow = () => startTime,
                DelayAsync = (_, _) => Task.CompletedTask
            });

        var started = service.StartUpdate(DeviceId, new DeviceUpdateRequest("latest"));
        Assert.Equal(202, started.StatusCode);
        var queuedJob = Assert.IsType<DeviceUpdateJobDto>(started.Payload);
        Assert.NotNull(queuedJob.JobId);
        Assert.Equal(GatewayProtocol.UpdateStatusQueued, queuedJob.Status);
        Assert.Equal(DeviceId, queuedJob.DeviceId);
        Assert.Equal("latest", queuedJob.RequestedTag);
        Assert.Equal(startTime, queuedJob.CreatedAt);

        await resolveStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var downloading = GetJob(service, DeviceId);
        Assert.Equal(GatewayProtocol.UpdateStatusDownloading, downloading.Status);
        Assert.Equal("latest", downloading.RequestedTag);
        Assert.Null(downloading.Version);

        resolveGate.SetResult();
        await sendStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var sending = GetJob(service, DeviceId);
        Assert.Equal(GatewayProtocol.UpdateStatusSending, sending.Status);
        Assert.Equal("v1.2.3", sending.ReleaseTag);
        Assert.Equal("1.2.3", sending.Version);
        Assert.Equal(fixture.PayloadSha256, sending.Sha256);
        Assert.Equal(Payload.Length, sending.SizeBytes);
        var sendRequest = Assert.Single(transport.Sends);
        Assert.Equal("1.2.3", sendRequest.Version);
        Assert.Equal(fixture.PayloadSha256, sendRequest.Sha256Hex);
        Assert.Equal(Payload.Length, sendRequest.SizeBytes);
        Assert.True(File.Exists(sendRequest.FilePath));
        Assert.Equal(Payload, Assert.Single(transport.SentFileBytes));
        var target = Assert.Single(transport.Targets);
        Assert.Equal(DeviceId, target.DeviceId);
        Assert.Equal("127.0.0.1", target.Host);
        Assert.Equal(5555, target.Port);
        Assert.Equal(StoredPin.ToLowerInvariant(), target.FullPinHex);
        Assert.Equal(StoredToken, target.Token);

        sendGate.SetResult();
        await pollStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var restarting = GetJob(service, DeviceId);
        Assert.Equal(GatewayProtocol.UpdateStatusRestarting, restarting.Status);
        Assert.Equal("1.2.3", restarting.Version);
        Assert.False(File.Exists(sendRequest.FilePath));
        Assert.Equal(startTime, restarting.CreatedAt);

        pollGate.SetResult();
        var completed = await WaitForTerminalAsync(service, DeviceId);
        Assert.Equal(GatewayProtocol.UpdateStatusCompleted, completed.Status);
        Assert.Equal("1.2.3", completed.Version);
        Assert.Equal("1.2.3", completed.CurrentVersion);
        Assert.Equal(fixture.PayloadSha256, completed.Sha256);
        Assert.Null(completed.Error);
        Assert.Null(completed.Code);
        Assert.NotNull(completed.CompletedAt);
        Assert.Single(transport.PolledTargets);
        Assert.Equal(1, transport.PollCount);

        var returned = service.GetLatestUpdate(DeviceId);
        Assert.Equal(200, returned.StatusCode);
        Assert.Equal(completed.JobId, Assert.IsType<DeviceUpdateJobDto>(returned.Payload).JobId);

        var updatesDirectory = Path.Combine(fixture.StateDirectory, "updates");
        Assert.Empty(Directory.GetFiles(updatesDirectory));
    }

    [Fact]
    public async Task Retrieval_errors_and_staged_download_failures_mark_job_failed_without_sending()
    {
        using (var fixture = new UpdateFixture())
        {
            fixture.Source.OnResolve = (_, _) => Task.FromResult(
                GatewayReleaseResult.Fail(GatewayProtocol.UpdateReleaseNotFoundCode, "No published release was found."));
            using var service = new GatewayUpdateService(fixture.Registry, fixture.StateDirectory, fixture.Source, fixture.Transport);

            Assert.Equal(202, service.StartUpdate(DeviceId, new DeviceUpdateRequest("v9.9.9")).StatusCode);
            var failed = await WaitForTerminalAsync(service, DeviceId);
            Assert.Equal(GatewayProtocol.UpdateStatusFailed, failed.Status);
            Assert.Equal(GatewayProtocol.UpdateReleaseNotFoundCode, failed.Code);
            Assert.Equal("No published release was found.", failed.Error);
            Assert.Empty(fixture.Transport.Sends);
        }

        using (var fixture = new UpdateFixture())
        {
            var metadata = fixture.CreateMetadata(Payload);
            fixture.Source.OnResolve = (_, _) => Task.FromResult(GatewayReleaseResult.Ok(metadata));
            fixture.Source.OnDownload = (_, _, _) => Task.FromResult(
                GatewayReleaseDownloadResult.Fail(GatewayProtocol.UpdateReleaseDownloadFailedCode, "The release asset could not be downloaded."));
            using var service = new GatewayUpdateService(fixture.Registry, fixture.StateDirectory, fixture.Source, fixture.Transport);

            Assert.Equal(202, service.StartUpdate(DeviceId, new DeviceUpdateRequest(metadata.Tag)).StatusCode);
            var failed = await WaitForTerminalAsync(service, DeviceId);
            Assert.Equal(GatewayProtocol.UpdateStatusFailed, failed.Status);
            Assert.Equal(GatewayProtocol.UpdateReleaseDownloadFailedCode, failed.Code);
            Assert.Empty(fixture.Transport.Sends);
            Assert.Empty(Directory.GetFiles(Path.Combine(fixture.StateDirectory, "updates")));
        }
    }

    [Fact]
    public async Task Downloaded_hash_or_size_mismatch_fails_and_deletes_temp_file()
    {
        using (var fixture = new UpdateFixture())
        {
            var tamperedPayload = Encoding.ASCII.GetBytes("MZgateway-update-payloaX");
            Assert.Equal(Payload.Length, tamperedPayload.Length);
            var metadata = fixture.CreateMetadata(Payload);
            fixture.Source.OnResolve = (_, _) => Task.FromResult(GatewayReleaseResult.Ok(metadata));
            fixture.Source.OnDownload = (_, path, _) => fixture.WriteDownload(tamperedPayload, path);
            using var service = new GatewayUpdateService(fixture.Registry, fixture.StateDirectory, fixture.Source, fixture.Transport);

            Assert.Equal(202, service.StartUpdate(DeviceId, new DeviceUpdateRequest("latest")).StatusCode);
            var failed = await WaitForTerminalAsync(service, DeviceId);
            Assert.Equal(GatewayProtocol.UpdateStatusFailed, failed.Status);
            Assert.Equal(GatewayProtocol.UpdateChecksumMismatchCode, failed.Code);
            Assert.Empty(fixture.Transport.Sends);
            Assert.Empty(Directory.GetFiles(Path.Combine(fixture.StateDirectory, "updates")));
        }

        using (var fixture = new UpdateFixture())
        {
            var metadata = fixture.CreateMetadata(Payload);
            var truncated = Payload[..8];
            fixture.Source.OnResolve = (_, _) => Task.FromResult(GatewayReleaseResult.Ok(metadata));
            fixture.Source.OnDownload = (_, path, _) => fixture.WriteDownload(truncated, path);
            using var service = new GatewayUpdateService(fixture.Registry, fixture.StateDirectory, fixture.Source, fixture.Transport);

            Assert.Equal(202, service.StartUpdate(DeviceId, new DeviceUpdateRequest("latest")).StatusCode);
            var failed = await WaitForTerminalAsync(service, DeviceId);
            Assert.Equal(GatewayProtocol.UpdateStatusFailed, failed.Status);
            Assert.Equal(GatewayProtocol.UpdateReleaseDownloadFailedCode, failed.Code);
            Assert.Empty(fixture.Transport.Sends);
            Assert.Empty(Directory.GetFiles(Path.Combine(fixture.StateDirectory, "updates")));
        }
    }

    [Fact]
    public async Task Send_failure_maps_agent_or_network_error_and_never_polls_health()
    {
        foreach (var failureCode in new[]
                 {
                     GatewayProtocol.UpdateRejectedCode,
                     GatewayProtocol.StatePairingRevoked,
                     GatewayProtocol.UpdateNotSupportedCode,
                     GatewayProtocol.UpdateSendFailedCode
                 })
        {
            using var fixture = new UpdateFixture();
            var metadata = fixture.CreateMetadata(Payload);
            fixture.Source.OnResolve = (_, _) => Task.FromResult(GatewayReleaseResult.Ok(metadata));
            fixture.Source.OnDownload = (_, path, _) => fixture.WriteDownload(Payload, path);
            fixture.Transport.OnSend = (_, _, _) => Task.FromResult(
                GatewayUpdateSendResult.Fail(failureCode, "The remote Agent rejected the update."));
            using var service = new GatewayUpdateService(fixture.Registry, fixture.StateDirectory, fixture.Source, fixture.Transport);

            Assert.Equal(202, service.StartUpdate(DeviceId, new DeviceUpdateRequest("latest")).StatusCode);
            var failed = await WaitForTerminalAsync(service, DeviceId);
            Assert.Equal(GatewayProtocol.UpdateStatusFailed, failed.Status);
            Assert.Equal(failureCode, failed.Code);
            Assert.Equal("The remote Agent rejected the update.", failed.Error);
            Assert.Equal(0, fixture.Transport.PollCount);
            Assert.Empty(Directory.GetFiles(Path.Combine(fixture.StateDirectory, "updates")));
        }
    }

    [Fact]
    public async Task Restart_timeout_fails_after_polling_old_version_until_deadline()
    {
        using var fixture = new UpdateFixture();
        var metadata = fixture.CreateMetadata(Payload);
        fixture.Source.OnResolve = (_, _) => Task.FromResult(GatewayReleaseResult.Ok(metadata));
        fixture.Source.OnDownload = (_, path, _) => fixture.WriteDownload(Payload, path);
        fixture.Transport.OnPoll = (_, _) => Task.FromResult(GatewayHealthPollResult.Reachable("1.2.2"));

        var clock = new FakeClock(new DateTimeOffset(2026, 2, 3, 4, 5, 6, TimeSpan.Zero));
        var delays = new List<TimeSpan>();
        using var service = new GatewayUpdateService(
            fixture.Registry,
            fixture.StateDirectory,
            fixture.Source,
            fixture.Transport,
            new GatewayUpdateOptions
            {
                RestartTimeout = TimeSpan.FromSeconds(6),
                PollInterval = TimeSpan.FromSeconds(2),
                UtcNow = () => clock.Now,
                DelayAsync = (delay, cancellationToken) =>
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    delays.Add(delay);
                    clock.Advance(delay);
                    return Task.CompletedTask;
                }
            });

        Assert.Equal(202, service.StartUpdate(DeviceId, new DeviceUpdateRequest("latest")).StatusCode);
        var failed = await WaitForTerminalAsync(service, DeviceId);
        Assert.Equal(GatewayProtocol.UpdateStatusFailed, failed.Status);
        Assert.Equal(GatewayProtocol.UpdateRestartTimeoutCode, failed.Code);
        Assert.Equal("1.2.2", failed.CurrentVersion);
        Assert.Contains("1.2.2", failed.Error, StringComparison.Ordinal);
        Assert.Contains("The update may still finish", failed.Error, StringComparison.Ordinal);
        Assert.Equal(4, fixture.Transport.PollCount);
        Assert.Equal(3, delays.Count);
        Assert.All(delays, delay => Assert.Equal(TimeSpan.FromSeconds(2), delay));
        Assert.Empty(Directory.GetFiles(Path.Combine(fixture.StateDirectory, "updates")));
    }

    [Fact]
    public async Task Identity_change_while_polling_health_fails_immediately()
    {
        using var fixture = new UpdateFixture();
        var metadata = fixture.CreateMetadata(Payload);
        fixture.Source.OnResolve = (_, _) => Task.FromResult(GatewayReleaseResult.Ok(metadata));
        fixture.Source.OnDownload = (_, path, _) => fixture.WriteDownload(Payload, path);
        fixture.Transport.OnPoll = (_, _) => Task.FromResult(GatewayHealthPollResult.IdentityChanged());

        using var service = new GatewayUpdateService(fixture.Registry, fixture.StateDirectory, fixture.Source, fixture.Transport);
        Assert.Equal(202, service.StartUpdate(DeviceId, new DeviceUpdateRequest("latest")).StatusCode);
        var failed = await WaitForTerminalAsync(service, DeviceId);
        Assert.Equal(GatewayProtocol.UpdateStatusFailed, failed.Status);
        Assert.Equal(GatewayProtocol.StateIdentityChanged, failed.Code);
        Assert.Contains("certificate", failed.Error, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(1, fixture.Transport.PollCount);
    }

    [Fact]
    public async Task Concurrent_request_is_rejected_busy_and_dispose_cancels_active_job()
    {
        using var fixture = new UpdateFixture();
        var resolveStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        fixture.Source.OnResolve = async (_, cancellationToken) =>
        {
            resolveStarted.TrySetResult();
            await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken);
            return GatewayReleaseResult.Fail(GatewayProtocol.UpdateReleaseLookupFailedCode, "unreachable");
        };

        var service = new GatewayUpdateService(fixture.Registry, fixture.StateDirectory, fixture.Source, fixture.Transport);
        try
        {
            var first = service.StartUpdate(DeviceId, new DeviceUpdateRequest("latest"));
            Assert.Equal(202, first.StatusCode);
            var firstJob = Assert.IsType<DeviceUpdateJobDto>(first.Payload);
            await resolveStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));

            var second = service.StartUpdate(DeviceId, new DeviceUpdateRequest("latest"));
            Assert.Equal(409, second.StatusCode);
            var busyError = Assert.IsType<GatewayError>(second.Payload);
            Assert.Equal(GatewayProtocol.UpdateInProgressCode, busyError.Code);
            Assert.Single(fixture.Source.RequestedTags);

            var during = GetJob(service, DeviceId);
            Assert.Equal(firstJob.JobId, during.JobId);
            Assert.Equal(GatewayProtocol.UpdateStatusDownloading, during.Status);
        }
        finally
        {
            service.Dispose();
        }

        var cancelled = GetJob(service, DeviceId);
        Assert.Equal(GatewayProtocol.UpdateStatusFailed, cancelled.Status);
        Assert.Equal(GatewayProtocol.UpdateCancelledCode, cancelled.Code);

        var afterDispose = service.StartUpdate(DeviceId, new DeviceUpdateRequest("latest"));
        Assert.Equal(503, afterDispose.StatusCode);
        Assert.Equal(GatewayProtocol.UpdateCancelledCode, GatewayErrorCode(afterDispose));
        service.Dispose();
    }

    private static string GatewayErrorCode(GatewayApiResult result)
    {
        return Assert.IsType<GatewayError>(result.Payload).Code;
    }

    private static DeviceUpdateJobDto GetJob(GatewayUpdateService service, string deviceId)
    {
        var result = service.GetLatestUpdate(deviceId);
        Assert.Equal(200, result.StatusCode);
        return Assert.IsType<DeviceUpdateJobDto>(result.Payload);
    }

    private static async Task<DeviceUpdateJobDto> WaitForTerminalAsync(GatewayUpdateService service, string deviceId)
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
        while (DateTime.UtcNow < deadline)
        {
            var job = GetJob(service, deviceId);
            if (job.Status is GatewayProtocol.UpdateStatusCompleted or GatewayProtocol.UpdateStatusFailed)
            {
                return job;
            }

            await Task.Delay(10);
        }

        throw new TimeoutException($"Update job for {deviceId} did not reach a terminal state.");
    }

    private sealed class FakeClock
    {
        public FakeClock(DateTimeOffset now)
        {
            Now = now;
        }

        public DateTimeOffset Now { get; private set; }

        public void Advance(TimeSpan duration)
        {
            Now += duration;
        }
    }

    private sealed class UpdateFixture : IDisposable
    {
        private readonly string _tempRoot;

        public UpdateFixture()
        {
            _tempRoot = TestPaths.NewTempDirectory(nameof(UpdateFixture));
            StateDirectory = Path.Combine(_tempRoot, "state");
            Directory.CreateDirectory(StateDirectory);
            Registry = new DeviceRegistryStore(StateDirectory);
            Registry.Initialize();
            var protectedToken = Convert.ToBase64String(DpapiProtector.ProtectForCurrentUser(Encoding.UTF8.GetBytes(StoredToken)));
            Registry.UpsertPairedDevice(
                DeviceId,
                "Remote PC",
                "127.0.0.1",
                5555,
                StoredPin,
                protectedToken,
                AgentProtocol.ProtocolVersion,
                DateTimeOffset.UtcNow);
            PayloadSha256 = Convert.ToHexString(SHA256.HashData(Payload)).ToLowerInvariant();
            Source = new FakeReleaseSource();
            Transport = new FakeUpdateTransport();
        }

        public string StateDirectory { get; }

        public DeviceRegistryStore Registry { get; }

        public string PayloadSha256 { get; }

        public FakeReleaseSource Source { get; }

        public FakeUpdateTransport Transport { get; }

        public GatewayReleaseMetadata CreateMetadata(byte[] payload)
        {
            var tag = "v1.2.3";
            var sha = Convert.ToHexString(SHA256.HashData(payload)).ToLowerInvariant();
            return new GatewayReleaseMetadata(
                tag,
                "1.2.3",
                new Uri("https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/42"),
                sha,
                payload.Length);
        }

        public Task<GatewayReleaseDownloadResult> DefaultDownload(byte[] payload, string path)
        {
            return WriteDownload(payload, path);
        }

        public async Task<GatewayReleaseDownloadResult> WriteDownload(byte[] payload, string destinationPath)
        {
            await File.WriteAllBytesAsync(destinationPath, payload);
            return GatewayReleaseDownloadResult.Ok();
        }

        public void Dispose()
        {
            TestPaths.TryDeleteDirectory(_tempRoot);
        }
    }

    private sealed class FakeReleaseSource : IGatewayReleaseSource
    {
        public Func<string, CancellationToken, Task<GatewayReleaseResult>> OnResolve { get; set; } =
            (_, _) => Task.FromResult(GatewayReleaseResult.Fail(GatewayProtocol.UpdateReleaseLookupFailedCode, "No release configured."));

        public Func<GatewayReleaseMetadata, string, CancellationToken, Task<GatewayReleaseDownloadResult>> OnDownload { get; set; } =
            (_, _, _) => Task.FromResult(GatewayReleaseDownloadResult.Fail(GatewayProtocol.UpdateReleaseDownloadFailedCode, "No download configured."));

        public List<string> RequestedTags { get; } = [];

        public Task<GatewayReleaseResult> ResolveAsync(string requestedTag, CancellationToken cancellationToken)
        {
            RequestedTags.Add(requestedTag);
            return OnResolve(requestedTag, cancellationToken);
        }

        public Task<GatewayReleaseDownloadResult> DownloadAsync(
            GatewayReleaseMetadata release,
            string destinationPath,
            CancellationToken cancellationToken)
        {
            return OnDownload(release, destinationPath, cancellationToken);
        }
    }

    private sealed class FakeUpdateTransport : IGatewayUpdateTransport
    {
        public Func<GatewayUpdateTarget, GatewayUpdateSendRequest, CancellationToken, Task<GatewayUpdateSendResult>> OnSend { get; set; } =
            (_, _, _) => Task.FromResult(GatewayUpdateSendResult.Ok());

        public Func<GatewayUpdateTarget, CancellationToken, Task<GatewayHealthPollResult>> OnPoll { get; set; } =
            (_, _) => Task.FromResult(GatewayHealthPollResult.Unreachable());

        public List<GatewayUpdateTarget> Targets { get; } = [];

        public List<GatewayUpdateTarget> PolledTargets { get; } = [];

        public List<GatewayUpdateSendRequest> Sends { get; } = [];

        public List<byte[]> SentFileBytes { get; } = [];

        public int PollCount { get; private set; }

        public async Task<GatewayUpdateSendResult> SendUpdateAsync(
            GatewayUpdateTarget target,
            GatewayUpdateSendRequest request,
            CancellationToken cancellationToken)
        {
            Targets.Add(target);
            Sends.Add(request);
            SentFileBytes.Add(await File.ReadAllBytesAsync(request.FilePath, cancellationToken));
            return await OnSend(target, request, cancellationToken);
        }

        public Task<GatewayHealthPollResult> PollHealthAsync(GatewayUpdateTarget target, CancellationToken cancellationToken)
        {
            PolledTargets.Add(target);
            PollCount++;
            return OnPoll(target, cancellationToken);
        }
    }
}

public sealed class GatewayHostUpdateEndpointTests
{
    private const string DeviceId = "22222222-2222-4222-8222-222222222222";
    private const string StoredToken = "host-device-token";

    [Fact]
    public async Task Update_routes_validate_devices_and_tags_and_start_and_query_jobs()
    {
        var tempRoot = TestPaths.NewTempDirectory(nameof(Update_routes_validate_devices_and_tags_and_start_and_query_jobs));
        var stateDirectory = Path.Combine(tempRoot, "gateway-state");
        Directory.CreateDirectory(stateDirectory);
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            var registry = new DeviceRegistryStore(stateDirectory);
            registry.Initialize();
            var protectedToken = Convert.ToBase64String(DpapiProtector.ProtectForCurrentUser(Encoding.UTF8.GetBytes(StoredToken)));
            registry.UpsertPairedDevice(
                DeviceId,
                "Remote Host",
                "127.0.0.1",
                5555,
                new string('B', 64),
                protectedToken,
                AgentProtocol.ProtocolVersion,
                DateTimeOffset.UtcNow);

            var payload = Encoding.ASCII.GetBytes("MZhost-gateway-update-payload");
            var sha = Convert.ToHexString(SHA256.HashData(payload)).ToLowerInvariant();
            var metadata = new GatewayReleaseMetadata(
                "v2.3.4",
                "2.3.4",
                new Uri("https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/7"),
                sha,
                payload.Length);
            var source = new FakeHostReleaseSource(metadata, payload);
            var transport = new FakeHostTransport("2.3.4");

            var settings = new GatewaySettings(stateDirectory, IPAddress.Loopback, port);
            var startupService = new GatewayStartupTaskService(stateDirectory, processRunner: new NoopStartupProcessRunner());
            var host = new GatewayHost(
                settings,
                startupService,
                source,
                transport,
                new GatewayUpdateOptions
                {
                    RestartTimeout = TimeSpan.FromSeconds(10),
                    PollInterval = TimeSpan.FromMilliseconds(50)
                });

            await using var app = await host.StartApplicationAsync(CancellationToken.None);
            using var client = new GatewayClient(port);
            var updatePath = $"{GatewayProtocol.DevicesPath}/{DeviceId}/update";

            var idleResponse = await client.GetAsync(updatePath);
            Assert.Equal(HttpStatusCode.OK, idleResponse.StatusCode);
            using (var idleJson = JsonDocument.Parse(idleResponse.RawBody))
            {
                var root = idleJson.RootElement;
                Assert.True(
                    !root.TryGetProperty("jobId", out var idleJobId) || idleJobId.ValueKind == JsonValueKind.Null);
                Assert.Equal(DeviceId, root.GetProperty("deviceId").GetString());
                Assert.Equal(GatewayProtocol.UpdateStatusIdle, root.GetProperty("status").GetString());
            }

            var invalidBody = await client.PostAsync(updatePath, "{not-json");
            Assert.Equal(HttpStatusCode.BadRequest, invalidBody.StatusCode);
            using (var errorJson = JsonDocument.Parse(invalidBody.RawBody))
            {
                Assert.Equal("invalid-request", errorJson.RootElement.GetProperty("code").GetString());
            }

            var invalidTag = await client.PostAsync(updatePath, new { releaseTag = "main" });
            Assert.Equal(HttpStatusCode.BadRequest, invalidTag.StatusCode);
            using (var errorJson = JsonDocument.Parse(invalidTag.RawBody))
            {
                Assert.Equal(GatewayProtocol.UpdateInvalidReleaseTagCode, errorJson.RootElement.GetProperty("code").GetString());
            }

            var unknownDevice = await client.PostAsync(
                $"{GatewayProtocol.DevicesPath}/{Guid.NewGuid()}/update",
                new { releaseTag = "latest" });
            Assert.Equal(HttpStatusCode.NotFound, unknownDevice.StatusCode);
            using (var errorJson = JsonDocument.Parse(unknownDevice.RawBody))
            {
                Assert.Equal(GatewayProtocol.DeviceNotFoundCode, errorJson.RootElement.GetProperty("code").GetString());
            }

            var localDevice = await client.PostAsync(
                $"{GatewayProtocol.DevicesPath}/{GatewayProtocol.LocalDeviceId}/update",
                new { releaseTag = "latest" });
            Assert.Equal(HttpStatusCode.BadRequest, localDevice.StatusCode);
            using (var errorJson = JsonDocument.Parse(localDevice.RawBody))
            {
                Assert.Equal("local-device-unsupported", errorJson.RootElement.GetProperty("code").GetString());
            }

            var started = await client.PostAsync(updatePath, new { releaseTag = "v2.3.4" });
            Assert.Equal(HttpStatusCode.Accepted, started.StatusCode);
            string jobId;
            using (var startedJson = JsonDocument.Parse(started.RawBody))
            {
                var root = startedJson.RootElement;
                jobId = root.GetProperty("jobId").GetString() ?? string.Empty;
                Assert.NotEmpty(jobId);
                Assert.Equal(DeviceId, root.GetProperty("deviceId").GetString());
                Assert.Equal(GatewayProtocol.UpdateStatusQueued, root.GetProperty("status").GetString());
                Assert.Equal("v2.3.4", root.GetProperty("requestedTag").GetString());
            }

            var completed = await WaitForHostJobAsync(client, updatePath);
            Assert.Equal(jobId, completed.JobId);
            Assert.Equal(GatewayProtocol.UpdateStatusCompleted, completed.Status);
            Assert.Equal("v2.3.4", completed.ReleaseTag);
            Assert.Equal("2.3.4", completed.Version);
            Assert.Equal("2.3.4", completed.CurrentVersion);
            Assert.Equal(sha, completed.Sha256);
            Assert.Equal(payload.Length, completed.SizeBytes);
            Assert.Null(completed.Error);
            Assert.Equal(["v2.3.4"], source.RequestedTags);
            Assert.Equal("2.3.4", Assert.Single(transport.SentVersions));

            var noBody = await client.PostAsync(updatePath, null);
            Assert.Equal(HttpStatusCode.Accepted, noBody.StatusCode);
            using (var startedJson = JsonDocument.Parse(noBody.RawBody))
            {
                Assert.Equal("latest", startedJson.RootElement.GetProperty("requestedTag").GetString());
            }

            var latestCompleted = await WaitForHostJobAsync(client, updatePath);
            Assert.Equal(GatewayProtocol.UpdateStatusCompleted, latestCompleted.Status);
            Assert.Equal("latest", latestCompleted.RequestedTag);
            Assert.Equal("2.3.4", latestCompleted.Version);
            Assert.Equal(["v2.3.4", "latest"], source.RequestedTags);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempRoot);
        }
    }

    private static async Task<DeviceUpdateJobDto> WaitForHostJobAsync(GatewayClient client, string updatePath)
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(10);
        while (DateTime.UtcNow < deadline)
        {
            var response = await client.GetAsync(updatePath);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            var job = JsonSerializer.Deserialize<DeviceUpdateJobDto>(response.RawBody, GatewayProtocol.JsonOptions);
            Assert.NotNull(job);
            if (job.Status is GatewayProtocol.UpdateStatusCompleted or GatewayProtocol.UpdateStatusFailed)
            {
                return job;
            }

            await Task.Delay(20);
        }

        throw new TimeoutException("Gateway update job did not reach a terminal state.");
    }

    private sealed class FakeHostReleaseSource : IGatewayReleaseSource
    {
        private readonly GatewayReleaseMetadata _metadata;
        private readonly byte[] _payload;

        public FakeHostReleaseSource(GatewayReleaseMetadata metadata, byte[] payload)
        {
            _metadata = metadata;
            _payload = payload;
        }

        public List<string> RequestedTags { get; } = [];

        public Task<GatewayReleaseResult> ResolveAsync(string requestedTag, CancellationToken cancellationToken)
        {
            RequestedTags.Add(requestedTag);
            return Task.FromResult(GatewayReleaseResult.Ok(_metadata));
        }

        public async Task<GatewayReleaseDownloadResult> DownloadAsync(
            GatewayReleaseMetadata release,
            string destinationPath,
            CancellationToken cancellationToken)
        {
            await File.WriteAllBytesAsync(destinationPath, _payload, cancellationToken);
            return GatewayReleaseDownloadResult.Ok();
        }
    }

    private sealed class FakeHostTransport : IGatewayUpdateTransport
    {
        private readonly string _reportedVersion;

        public FakeHostTransport(string reportedVersion)
        {
            _reportedVersion = reportedVersion;
        }

        public List<string> SentVersions { get; } = [];

        public Task<GatewayUpdateSendResult> SendUpdateAsync(
            GatewayUpdateTarget target,
            GatewayUpdateSendRequest request,
            CancellationToken cancellationToken)
        {
            SentVersions.Add(request.Version);
            return Task.FromResult(GatewayUpdateSendResult.Ok());
        }

        public Task<GatewayHealthPollResult> PollHealthAsync(GatewayUpdateTarget target, CancellationToken cancellationToken)
        {
            return Task.FromResult(GatewayHealthPollResult.Reachable(_reportedVersion));
        }
    }

    private sealed class NoopStartupProcessRunner : IGatewayStartupTaskProcessRunner
    {
        public GatewayStartupTaskProcessResult Run(string fileName, IReadOnlyList<string> arguments)
        {
            return new GatewayStartupTaskProcessResult(1, string.Empty, "disabled in tests");
        }
    }
}
