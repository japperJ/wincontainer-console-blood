using System.Net;
using System.Security.Cryptography;
using Microsoft.AspNetCore.Http;
using WincontainerConsole.Core;

namespace WincontainerConsole.Gateway;

internal sealed class GatewayUpdateOptions
{
    public TimeSpan RestartTimeout { get; init; } = TimeSpan.FromSeconds(90);

    public TimeSpan PollInterval { get; init; } = TimeSpan.FromSeconds(2);

    public Func<DateTimeOffset> UtcNow { get; init; } = static () => DateTimeOffset.UtcNow;

    public Func<TimeSpan, CancellationToken, Task> DelayAsync { get; init; } = static (delay, cancellationToken) => Task.Delay(delay, cancellationToken);
}

internal sealed class GatewayUpdateService : IDisposable
{
    private readonly DeviceRegistryStore _registry;
    private readonly string _stateDirectory;
    private readonly IGatewayReleaseSource _releaseSource;
    private readonly IGatewayUpdateTransport _transport;
    private readonly GatewayUpdateOptions _options;
    private readonly object _sync = new();
    private readonly Dictionary<string, DeviceUpdateJobDto> _latestByDevice = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _activeJobByDevice = new(StringComparer.Ordinal);
    private readonly HashSet<Task> _tasks = new();
    private readonly CancellationTokenSource _shutdown = new();
    private bool _disposed;

    public GatewayUpdateService(
        DeviceRegistryStore registry,
        string stateDirectory,
        IGatewayReleaseSource releaseSource,
        IGatewayUpdateTransport transport,
        GatewayUpdateOptions? options = null)
    {
        _registry = registry;
        _stateDirectory = stateDirectory;
        _releaseSource = releaseSource;
        _transport = transport;
        _options = options ?? new GatewayUpdateOptions();
    }

    public GatewayApiResult StartUpdate(string deviceId, DeviceUpdateRequest? request)
    {
        if (string.Equals(deviceId, GatewayProtocol.LocalDeviceId, StringComparison.Ordinal))
        {
            return LocalDeviceUnsupported();
        }

        if (!TryNormalizeRemoteId(deviceId, out var normalizedId) || _registry.GetRemoteDevice(normalizedId) is null)
        {
            return DeviceNotFound();
        }

        if (!ReleaseProtocol.TryNormalizeReleaseTag(request?.ReleaseTag, out var requestedTag))
        {
            return GatewayApiResult.Error(
                StatusCodes.Status400BadRequest,
                GatewayProtocol.UpdateInvalidReleaseTagCode,
                "The release tag must be 'latest' or a semantic version tag such as v1.2.3.");
        }

        var now = _options.UtcNow();
        var jobId = Guid.NewGuid().ToString("N");
        var job = new DeviceUpdateJobDto(
            JobId: jobId,
            DeviceId: normalizedId,
            Status: GatewayProtocol.UpdateStatusQueued,
            RequestedTag: requestedTag,
            CreatedAt: now,
            UpdatedAt: now);

        Task task;
        lock (_sync)
        {
            if (_disposed)
            {
                return GatewayApiResult.Error(
                    StatusCodes.Status503ServiceUnavailable,
                    GatewayProtocol.UpdateCancelledCode,
                    "The Gateway is shutting down.");
            }

            if (_activeJobByDevice.ContainsKey(normalizedId))
            {
                return Busy();
            }

            _latestByDevice[normalizedId] = job;
            _activeJobByDevice[normalizedId] = jobId;
            task = Task.Run(() => RunJobAsync(normalizedId, jobId, requestedTag));
            _tasks.Add(task);
        }

        _ = task.ContinueWith(
            completedTask =>
            {
                lock (_sync)
                {
                    _tasks.Remove(completedTask);
                }
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);

        return GatewayApiResult.Success(job, StatusCodes.Status202Accepted);
    }

    public GatewayApiResult GetLatestUpdate(string deviceId)
    {
        if (string.Equals(deviceId, GatewayProtocol.LocalDeviceId, StringComparison.Ordinal))
        {
            return LocalDeviceUnsupported();
        }

        if (!TryNormalizeRemoteId(deviceId, out var normalizedId) || _registry.GetRemoteDevice(normalizedId) is null)
        {
            return DeviceNotFound();
        }

        lock (_sync)
        {
            if (_latestByDevice.TryGetValue(normalizedId, out var job))
            {
                return GatewayApiResult.Success(job);
            }
        }

        return GatewayApiResult.Success(new DeviceUpdateJobDto(null, normalizedId, GatewayProtocol.UpdateStatusIdle));
    }

    public void Dispose()
    {
        Task[] tasks;
        lock (_sync)
        {
            if (_disposed)
            {
                return;
            }

            _disposed = true;
            tasks = _tasks.ToArray();
        }

        try
        {
            _shutdown.Cancel();
        }
        catch (ObjectDisposedException)
        {
        }

        var allCompleted = false;
        try
        {
            allCompleted = Task.WaitAll(tasks, TimeSpan.FromSeconds(5));
        }
        catch (AggregateException)
        {
            allCompleted = tasks.All(task => task.IsCompleted);
        }

        if (allCompleted)
        {
            _shutdown.Dispose();
        }
    }

    private async Task RunJobAsync(string deviceId, string jobId, string requestedTag)
    {
        string? tempPath = null;
        try
        {
            UpdateActiveJob(deviceId, jobId, current => current with { Status = GatewayProtocol.UpdateStatusDownloading });
            var resolution = await _releaseSource.ResolveAsync(requestedTag, _shutdown.Token);
            if (resolution.Release is null)
            {
                FailJob(
                    deviceId,
                    jobId,
                    resolution.ErrorCode ?? GatewayProtocol.UpdateReleaseLookupFailedCode,
                    resolution.ErrorMessage ?? "The release information could not be retrieved.");
                return;
            }

            var release = resolution.Release;
            if (!ReleaseProtocol.TryGetVersionFromTag(release.Tag, out var version) ||
                !string.Equals(release.Version, version, StringComparison.Ordinal) ||
                !ReleaseProtocol.IsLowerSha256Hex(release.Sha256Hex) ||
                release.SizeBytes <= 0 ||
                release.SizeBytes > ReleaseProtocol.MaxUpdateBytes)
            {
                FailJob(
                    deviceId,
                    jobId,
                    GatewayProtocol.UpdateReleaseLookupFailedCode,
                    "GitHub returned invalid release metadata.");
                return;
            }

            if (requestedTag != ReleaseProtocol.LatestTag &&
                !string.Equals(release.Tag, requestedTag, StringComparison.Ordinal))
            {
                FailJob(
                    deviceId,
                    jobId,
                    GatewayProtocol.UpdateReleaseLookupFailedCode,
                    "GitHub returned a different release than the requested tag.");
                return;
            }

            UpdateActiveJob(deviceId, jobId, current => current with
            {
                ReleaseTag = release.Tag,
                Version = version,
                Sha256 = release.Sha256Hex,
                SizeBytes = release.SizeBytes
            });

            var updatesDirectory = Path.Combine(_stateDirectory, "updates");
            Directory.CreateDirectory(updatesDirectory);
            tempPath = Path.Combine(updatesDirectory, $"{jobId}.download.exe");

            var download = await _releaseSource.DownloadAsync(release, tempPath, _shutdown.Token);
            if (!download.Success)
            {
                FailJob(
                    deviceId,
                    jobId,
                    download.ErrorCode ?? GatewayProtocol.UpdateReleaseDownloadFailedCode,
                    download.ErrorMessage ?? "The update could not be downloaded.");
                return;
            }

            var verification = await VerifyStagedFileAsync(tempPath, release.SizeBytes, release.Sha256Hex, _shutdown.Token);
            if (verification is not null)
            {
                FailJob(deviceId, jobId, verification.Value.Code, verification.Value.Message);
                return;
            }

            var targetResult = BuildTarget(deviceId);
            if (!targetResult.Success)
            {
                FailJob(
                    deviceId,
                    jobId,
                    targetResult.ErrorCode!,
                    targetResult.ErrorMessage!);
                return;
            }

            var target = targetResult.Target!;
            UpdateActiveJob(deviceId, jobId, current => current with { Status = GatewayProtocol.UpdateStatusSending });
            var sendResult = await _transport.SendUpdateAsync(
                target,
                new GatewayUpdateSendRequest(version, release.Sha256Hex, release.SizeBytes, tempPath),
                _shutdown.Token);
            DeleteQuietly(tempPath);
            tempPath = null;

            if (!sendResult.Accepted)
            {
                FailJob(
                    deviceId,
                    jobId,
                    sendResult.FailureCode ?? GatewayProtocol.UpdateSendFailedCode,
                    sendResult.FailureMessage ?? "The update could not be sent to the remote Agent.");
                return;
            }

            UpdateActiveJob(deviceId, jobId, current => current with { Status = GatewayProtocol.UpdateStatusRestarting });
            await PollForRestartAsync(deviceId, jobId, target, version);
        }
        catch (OperationCanceledException) when (_shutdown.IsCancellationRequested)
        {
            FailJob(
                deviceId,
                jobId,
                GatewayProtocol.UpdateCancelledCode,
                "The update was cancelled because the Gateway is shutting down.");
        }
        catch (Exception)
        {
            FailJob(
                deviceId,
                jobId,
                GatewayProtocol.UpdateFailedCode,
                "The update failed unexpectedly.");
        }
        finally
        {
            if (tempPath is not null)
            {
                DeleteQuietly(tempPath);
            }
        }
    }

    private async Task PollForRestartAsync(
        string deviceId,
        string jobId,
        GatewayUpdateTarget target,
        string expectedVersion)
    {
        var deadline = _options.UtcNow() + _options.RestartTimeout;
        string? lastReportedVersion = null;

        while (true)
        {
            _shutdown.Token.ThrowIfCancellationRequested();
            var poll = await _transport.PollHealthAsync(target, _shutdown.Token);
            if (string.Equals(poll.Status, GatewayHealthPollStatus.IdentityChanged, StringComparison.Ordinal))
            {
                FailJob(
                    deviceId,
                    jobId,
                    GatewayProtocol.StateIdentityChanged,
                    "The remote device certificate does not match the confirmed fingerprint after the update.");
                return;
            }

            if (string.Equals(poll.Status, GatewayHealthPollStatus.Ok, StringComparison.Ordinal) &&
                ReleaseProtocol.TryNormalizeReportedVersion(poll.Version, out var reported))
            {
                lastReportedVersion = reported;
                UpdateActiveJob(deviceId, jobId, current => current with { CurrentVersion = reported });
                if (string.Equals(reported, expectedVersion, StringComparison.Ordinal))
                {
                    CompleteJob(deviceId, jobId, expectedVersion);
                    return;
                }
            }

            var now = _options.UtcNow();
            if (now >= deadline)
            {
                var reportedText = lastReportedVersion is null ? "unknown" : lastReportedVersion;
                FailJob(
                    deviceId,
                    jobId,
                    GatewayProtocol.UpdateRestartTimeoutCode,
                    $"The remote Agent did not report version {expectedVersion} before the restart timeout (last reported version: {reportedText}). The update may still finish; check the device status.");
                return;
            }

            var remaining = deadline - now;
            var delay = _options.PollInterval < remaining ? _options.PollInterval : remaining;
            if (delay > TimeSpan.Zero)
            {
                await _options.DelayAsync(delay, _shutdown.Token);
            }
        }
    }

    private static async Task<(string Code, string Message)?> VerifyStagedFileAsync(
        string path,
        long expectedSize,
        string expectedSha256,
        CancellationToken cancellationToken)
    {
        try
        {
            var info = new FileInfo(path);
            if (!info.Exists)
            {
                return (
                    GatewayProtocol.UpdateReleaseDownloadFailedCode,
                    "The downloaded update file is missing.");
            }

            if (info.Length != expectedSize)
            {
                return (
                    GatewayProtocol.UpdateReleaseDownloadFailedCode,
                    "The downloaded update size did not match the release metadata.");
            }

            await using var stream = new FileStream(
                path,
                FileMode.Open,
                FileAccess.Read,
                FileShare.Read,
                81920,
                FileOptions.Asynchronous | FileOptions.SequentialScan);
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            var buffer = new byte[81920];
            while (true)
            {
                var read = await stream.ReadAsync(buffer.AsMemory(0, buffer.Length), cancellationToken);
                if (read == 0)
                {
                    break;
                }

                hash.AppendData(buffer, 0, read);
            }

            var actual = Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
            if (!ReleaseProtocol.Sha256HexEquals(actual, expectedSha256))
            {
                return (
                    GatewayProtocol.UpdateChecksumMismatchCode,
                    "The downloaded update did not match the expected SHA-256 digest.");
            }

            return null;
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            return (
                GatewayProtocol.UpdateReleaseDownloadFailedCode,
                "The downloaded update could not be read for verification.");
        }
    }

    private (bool Success, GatewayUpdateTarget? Target, string? ErrorCode, string? ErrorMessage) BuildTarget(string deviceId)
    {
        var record = _registry.GetRemoteDevice(deviceId);
        if (record is null)
        {
            return (false, null, GatewayProtocol.DeviceNotFoundCode, "The requested device is not in the registry.");
        }

        if (!string.Equals(record.ProtocolVersion, AgentProtocol.ProtocolVersion, StringComparison.Ordinal))
        {
            return (
                false,
                null,
                GatewayProtocol.StateIncompatibleCompanion,
                "The remote Companion Agent protocol version is not supported.");
        }

        if (GatewayDataPlane.ClassifyStoredConnection(record) is { } connectionFailure)
        {
            return (false, null, connectionFailure.Error.Code, connectionFailure.Error.Error);
        }

        var token = GatewayDeviceService.TryUnprotectToken(record);
        if (string.IsNullOrEmpty(token))
        {
            return (
                false,
                null,
                GatewayProtocol.StatePairingRevoked,
                "The remote Companion Agent no longer accepts this pairing.");
        }

        if (!GatewayAddress.TryNormalizeHost(record.Host, out var host))
        {
            return (false, null, GatewayProtocol.StateDeviceOffline, "The remote device could not be reached.");
        }

        if (!ReleaseProtocol.TryNormalizeSha256Hex(record.PinnedSpkiSha256, out var pin))
        {
            return (
                false,
                null,
                GatewayProtocol.StateIdentityChanged,
                "The remote device certificate does not match the confirmed fingerprint.");
        }

        return (
            true,
            new GatewayUpdateTarget(deviceId, host, record.Port!.Value, pin, token),
            null,
            null);
    }

    private void UpdateActiveJob(string deviceId, string jobId, Func<DeviceUpdateJobDto, DeviceUpdateJobDto> update)
    {
        lock (_sync)
        {
            if (!_latestByDevice.TryGetValue(deviceId, out var current) ||
                !string.Equals(current.JobId, jobId, StringComparison.Ordinal) ||
                current.Status is GatewayProtocol.UpdateStatusCompleted or GatewayProtocol.UpdateStatusFailed)
            {
                return;
            }

            _latestByDevice[deviceId] = update(current) with { UpdatedAt = _options.UtcNow() };
        }
    }

    private void CompleteJob(string deviceId, string jobId, string version)
    {
        lock (_sync)
        {
            if (!_latestByDevice.TryGetValue(deviceId, out var current) ||
                !string.Equals(current.JobId, jobId, StringComparison.Ordinal) ||
                current.Status is GatewayProtocol.UpdateStatusCompleted or GatewayProtocol.UpdateStatusFailed)
            {
                return;
            }

            var now = _options.UtcNow();
            _latestByDevice[deviceId] = current with
            {
                Status = GatewayProtocol.UpdateStatusCompleted,
                CurrentVersion = version,
                Error = null,
                Code = null,
                CompletedAt = now,
                UpdatedAt = now
            };
            ClearActive(deviceId, jobId);
        }
    }

    private void FailJob(string deviceId, string jobId, string code, string message)
    {
        lock (_sync)
        {
            if (!_latestByDevice.TryGetValue(deviceId, out var current) ||
                !string.Equals(current.JobId, jobId, StringComparison.Ordinal) ||
                current.Status is GatewayProtocol.UpdateStatusCompleted or GatewayProtocol.UpdateStatusFailed)
            {
                ClearActive(deviceId, jobId);
                return;
            }

            var now = _options.UtcNow();
            _latestByDevice[deviceId] = current with
            {
                Status = GatewayProtocol.UpdateStatusFailed,
                Code = code,
                Error = message,
                CompletedAt = now,
                UpdatedAt = now
            };
            ClearActive(deviceId, jobId);
        }
    }

    private void ClearActive(string deviceId, string jobId)
    {
        if (_activeJobByDevice.TryGetValue(deviceId, out var activeJobId) &&
            string.Equals(activeJobId, jobId, StringComparison.Ordinal))
        {
            _activeJobByDevice.Remove(deviceId);
        }
    }

    private static bool TryNormalizeRemoteId(string? deviceId, out string normalizedId)
    {
        normalizedId = string.Empty;
        if (!Guid.TryParse(deviceId?.Trim(), out var deviceGuid) || deviceGuid == Guid.Empty)
        {
            return false;
        }

        normalizedId = deviceGuid.ToString("D");
        return true;
    }

    private static void DeleteQuietly(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
        catch (Exception)
        {
            // Best effort cleanup of temporary download files.
        }
    }

    private static GatewayApiResult LocalDeviceUnsupported() =>
        GatewayApiResult.Error(
            (int)HttpStatusCode.BadRequest,
            GatewayProtocol.UpdateLocalDeviceUnsupportedCode,
            "The local device cannot be updated through the remote update endpoint.");

    private static GatewayApiResult DeviceNotFound() =>
        GatewayApiResult.Error(
            (int)HttpStatusCode.NotFound,
            GatewayProtocol.DeviceNotFoundCode,
            "The requested device is not in the registry.");

    private static GatewayApiResult Busy() =>
        GatewayApiResult.Error(
            (int)HttpStatusCode.Conflict,
            GatewayProtocol.UpdateInProgressCode,
            "An update is already in progress for this device.");
}
