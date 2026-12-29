using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using WincontainerConsole.Core;

namespace WincontainerConsole.Agent;

internal sealed record AgentUpdateLaunchRequest(
    string CurrentExecutablePath,
    string StagedExecutablePath,
    string Sha256Hex,
    string Version,
    int ProcessId,
    string TaskName,
    string StateDirectory);

internal interface IAgentUpdateLauncher
{
    bool TryLaunch(AgentUpdateLaunchRequest request, out string? error);
}

internal sealed class AgentUpdateProcessLauncher : IAgentUpdateLauncher
{
    public bool TryLaunch(AgentUpdateLaunchRequest request, out string? error)
    {
        error = null;
        try
        {
            var startInfo = new ProcessStartInfo
            {
                FileName = request.StagedExecutablePath,
                WorkingDirectory = Path.GetDirectoryName(request.StagedExecutablePath) ?? string.Empty,
                UseShellExecute = false,
                CreateNoWindow = true,
                ArgumentList =
                {
                    "update",
                    "apply",
                    "--target",
                    request.CurrentExecutablePath,
                    "--source",
                    request.StagedExecutablePath,
                    "--sha256",
                    request.Sha256Hex,
                    "--pid",
                    request.ProcessId.ToString(CultureInfo.InvariantCulture),
                    "--version",
                    request.Version,
                    "--task-name",
                    request.TaskName,
                    "--state-dir",
                    request.StateDirectory
                }
            };

            using var process = Process.Start(startInfo);
            if (process is null)
            {
                error = "The update helper process could not be started.";
                return false;
            }

            return true;
        }
        catch (Exception exception) when (exception is System.ComponentModel.Win32Exception or InvalidOperationException or IOException or UnauthorizedAccessException or PlatformNotSupportedException)
        {
            error = exception.Message;
            return false;
        }
    }
}

internal sealed class AgentSelfUpdateService
{
    private static readonly JsonSerializerOptions PendingMarkerJsonOptions = new(JsonSerializerDefaults.Web);

    private readonly string _stateDirectory;
    private readonly IAgentUpdateLauncher _launcher;
    private readonly Func<string?> _getCurrentExecutablePath;
    private readonly Func<int> _getCurrentProcessId;
    private readonly Action _requestShutdown;
    private readonly TimeSpan _shutdownDelay;
    private readonly long _maxUpdateBytes;
    private readonly Func<DateTimeOffset> _utcNow;
    private int _busy;

    public AgentSelfUpdateService(
        string stateDirectory,
        IAgentUpdateLauncher? launcher = null,
        Func<string?>? getCurrentExecutablePath = null,
        Func<int>? getCurrentProcessId = null,
        Action? requestShutdown = null,
        TimeSpan? shutdownDelay = null,
        long? maxUpdateBytes = null,
        Func<DateTimeOffset>? utcNow = null)
    {
        _stateDirectory = Path.GetFullPath(stateDirectory);
        _launcher = launcher ?? new AgentUpdateProcessLauncher();
        _getCurrentExecutablePath = getCurrentExecutablePath ?? (() => Environment.ProcessPath);
        _getCurrentProcessId = getCurrentProcessId ?? (() => Environment.ProcessId);
        _requestShutdown = requestShutdown ?? (() => { });
        _shutdownDelay = shutdownDelay ?? TimeSpan.FromMilliseconds(150);
        _maxUpdateBytes = maxUpdateBytes ?? ReleaseProtocol.MaxUpdateBytes;
        _utcNow = utcNow ?? (() => DateTimeOffset.UtcNow);
    }

    public static string ResolveTaskName(string stateDirectory)
    {
        try
        {
            var markerPath = Path.Combine(stateDirectory, ReleaseProtocol.AgentTaskMarkerFileName);
            if (File.Exists(markerPath))
            {
                var value = File.ReadAllText(markerPath).Trim();
                if (IsValidTaskName(value))
                {
                    return value;
                }
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
        }

        return ReleaseProtocol.DefaultAgentTaskName;
    }

    public async Task HandleAsync(HttpContext context)
    {
        var maxRequestBodySizeFeature = context.Features.Get<IHttpMaxRequestBodySizeFeature>();
        if (maxRequestBodySizeFeature is { IsReadOnly: false })
        {
            maxRequestBodySizeFeature.MaxRequestBodySize = _maxUpdateBytes;
        }

        if (!IsOctetStream(context.Request.ContentType))
        {
            await AgentHttp.WriteErrorAsync(
                context,
                StatusCodes.Status415UnsupportedMediaType,
                "The request content type must be application/octet-stream.",
                AgentProtocol.UnsupportedMediaTypeCode,
                cancellationToken: context.RequestAborted);
            return;
        }

        if (!TryReadSingleHeader(context.Request, ReleaseProtocol.UpdateVersionHeader, out var versionHeader) ||
            !ReleaseProtocol.TryParseNormalizedVersion(versionHeader, out var version))
        {
            await AgentHttp.WriteErrorAsync(
                context,
                StatusCodes.Status400BadRequest,
                "The update version header is missing or invalid.",
                AgentProtocol.UpdateInvalidCode,
                cancellationToken: context.RequestAborted);
            return;
        }

        if (!TryReadSingleHeader(context.Request, ReleaseProtocol.UpdateSha256Header, out var sha256Header) ||
            !ReleaseProtocol.IsLowerSha256Hex(sha256Header))
        {
            await AgentHttp.WriteErrorAsync(
                context,
                StatusCodes.Status400BadRequest,
                "The update SHA-256 header is missing or invalid.",
                AgentProtocol.UpdateInvalidCode,
                cancellationToken: context.RequestAborted);
            return;
        }

        if (context.Request.ContentLength is { } declaredLength)
        {
            if (declaredLength <= 0)
            {
                await AgentHttp.WriteErrorAsync(
                    context,
                    StatusCodes.Status400BadRequest,
                    "The update body is empty.",
                    AgentProtocol.UpdateInvalidCode,
                    cancellationToken: context.RequestAborted);
                return;
            }

            if (declaredLength > _maxUpdateBytes)
            {
                await AgentHttp.WriteErrorAsync(
                    context,
                    StatusCodes.Status413PayloadTooLarge,
                    "The update exceeds the maximum allowed size.",
                    AgentProtocol.UpdateTooLargeCode,
                    cancellationToken: context.RequestAborted);
                return;
            }
        }

        if (!TryResolveCurrentExecutable(out var currentExecutable))
        {
            await AgentHttp.WriteErrorAsync(
                context,
                StatusCodes.Status409Conflict,
                "Self-update is only supported for the installed wincontainer-console-host.exe host.",
                AgentProtocol.UpdateUnsupportedCode,
                cancellationToken: context.RequestAborted);
            return;
        }

        if (Interlocked.CompareExchange(ref _busy, 1, 0) != 0)
        {
            await AgentHttp.WriteErrorAsync(
                context,
                StatusCodes.Status409Conflict,
                "An update is already being applied.",
                AgentProtocol.UpdateInProgressCode,
                cancellationToken: context.RequestAborted);
            return;
        }

        var stagingDirectory = Path.Combine(
            _stateDirectory,
            "updates",
            "staged-" + Guid.NewGuid().ToString("N"));
        var stagedExecutable = Path.Combine(stagingDirectory, ReleaseProtocol.HostExecutableName);
        var keepStaged = false;
        try
        {
            var stageResult = await StageAsync(
                context,
                stagingDirectory,
                stagedExecutable,
                sha256Header,
                context.Request.ContentLength,
                context.RequestAborted);
            if (stageResult is not null)
            {
                await WriteErrorSafeAsync(context, stageResult);
                return;
            }

            var taskName = ResolveTaskName(_stateDirectory);
            var launchRequest = new AgentUpdateLaunchRequest(
                currentExecutable,
                stagedExecutable,
                sha256Header,
                version,
                _getCurrentProcessId(),
                taskName,
                _stateDirectory);

            WritePendingMarker(launchRequest);

            bool launched;
            try
            {
                launched = _launcher.TryLaunch(launchRequest, out _);
            }
            catch (Exception)
            {
                launched = false;
            }

            if (!launched)
            {
                DeletePendingMarker();
                await AgentHttp.WriteErrorAsync(
                    context,
                    StatusCodes.Status500InternalServerError,
                    "The update helper could not be launched.",
                    AgentProtocol.UpdateLaunchFailedCode,
                    cancellationToken: context.RequestAborted);
                return;
            }

            keepStaged = true;
            await AgentHttp.WriteJsonAsync(
                context,
                new AgentSelfUpdateResponse("accepted", version, sha256Header),
                StatusCodes.Status202Accepted,
                context.RequestAborted);
            await FlushResponseAsync(context);
            ScheduleShutdown();
        }
        finally
        {
            if (!keepStaged)
            {
                CleanupStaging(stagingDirectory, stagedExecutable);
                Interlocked.Exchange(ref _busy, 0);
            }
        }
    }

    private async Task<AgentHttpError?> StageAsync(
        HttpContext context,
        string stagingDirectory,
        string stagedExecutable,
        string expectedSha256Hex,
        long? declaredLength,
        CancellationToken cancellationToken)
    {
        FileStream? file = null;
        try
        {
            Directory.CreateDirectory(stagingDirectory);
            file = new FileStream(
                stagedExecutable,
                FileMode.CreateNew,
                FileAccess.Write,
                FileShare.None,
                bufferSize: 81920,
                FileOptions.Asynchronous | FileOptions.SequentialScan);

            var buffer = new byte[81920];
            var header = new byte[2];
            var headerLength = 0;
            long total = 0;
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            while (true)
            {
                int read;
                try
                {
                    read = await context.Request.Body.ReadAsync(buffer, cancellationToken);
                }
                catch (BadHttpRequestException exception)
                {
                    return exception.StatusCode == StatusCodes.Status413PayloadTooLarge
                        ? new AgentHttpError(
                            StatusCodes.Status413PayloadTooLarge,
                            "The update exceeds the maximum allowed size.",
                            AgentProtocol.UpdateTooLargeCode)
                        : new AgentHttpError(
                            StatusCodes.Status400BadRequest,
                            "The update request body is invalid.",
                            AgentProtocol.UpdateInvalidCode);
                }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                {
                    return new AgentHttpError(
                        StatusCodes.Status400BadRequest,
                        "The update request was cancelled.",
                        AgentProtocol.UpdateInvalidCode);
                }
                catch (IOException)
                {
                    return new AgentHttpError(
                        StatusCodes.Status400BadRequest,
                        "The update request body is invalid.",
                        AgentProtocol.UpdateInvalidCode);
                }

                if (read == 0)
                {
                    break;
                }

                total += read;
                if (total > _maxUpdateBytes || (declaredLength is { } declared && total > declared))
                {
                    return new AgentHttpError(
                        StatusCodes.Status413PayloadTooLarge,
                        "The update exceeds the maximum allowed size.",
                        AgentProtocol.UpdateTooLargeCode);
                }

                if (headerLength < 2)
                {
                    var copyLength = Math.Min(read, 2 - headerLength);
                    Array.Copy(buffer, 0, header, headerLength, copyLength);
                    headerLength += copyLength;
                }

                hash.AppendData(buffer, 0, read);
                try
                {
                    await file.WriteAsync(buffer.AsMemory(0, read), cancellationToken);
                }
                catch (IOException)
                {
                    return new AgentHttpError(
                        StatusCodes.Status500InternalServerError,
                        "The update could not be staged.",
                        AgentProtocol.UpdateFailedCode);
                }
            }

            await file.FlushAsync(cancellationToken);
            await file.DisposeAsync();
            file = null;

            if (total == 0)
            {
                return new AgentHttpError(
                    StatusCodes.Status400BadRequest,
                    "The update body is empty.",
                    AgentProtocol.UpdateInvalidCode);
            }

            if (declaredLength is { } declaredLengthValue && total != declaredLengthValue)
            {
                return new AgentHttpError(
                    StatusCodes.Status400BadRequest,
                    "The update request body is incomplete.",
                    AgentProtocol.UpdateInvalidCode);
            }

            if (headerLength < 2 || header[0] != (byte)'M' || header[1] != (byte)'Z')
            {
                return new AgentHttpError(
                    StatusCodes.Status400BadRequest,
                    "The uploaded file is not a valid Windows executable.",
                    AgentProtocol.UpdateInvalidCode);
            }

            var actualSha256Hex = Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
            if (!ReleaseProtocol.Sha256HexEquals(expectedSha256Hex, actualSha256Hex))
            {
                return new AgentHttpError(
                    StatusCodes.Status400BadRequest,
                    "The uploaded update did not match the declared SHA-256.",
                    AgentProtocol.UpdateHashMismatchCode);
            }

            return null;
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException)
        {
            return new AgentHttpError(
                StatusCodes.Status500InternalServerError,
                "The update could not be staged.",
                AgentProtocol.UpdateFailedCode);
        }
        finally
        {
            if (file is not null)
            {
                await file.DisposeAsync();
            }
        }
    }

    private bool TryResolveCurrentExecutable(out string fullPath)
    {
        fullPath = string.Empty;
        string? executablePath;
        try
        {
            executablePath = _getCurrentExecutablePath();
        }
        catch (Exception)
        {
            return false;
        }

        if (string.IsNullOrWhiteSpace(executablePath) || executablePath.Any(char.IsControl))
        {
            return false;
        }

        try
        {
            if (!Path.IsPathFullyQualified(executablePath))
            {
                return false;
            }

            var candidate = Path.GetFullPath(executablePath);
            if (!string.Equals(
                    Path.GetFileName(candidate),
                    ReleaseProtocol.HostExecutableName,
                    StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            if (!File.Exists(candidate))
            {
                return false;
            }

            fullPath = candidate;
            return true;
        }
        catch (Exception exception) when (exception is ArgumentException or PathTooLongException or NotSupportedException)
        {
            return false;
        }
    }

    private void WritePendingMarker(AgentUpdateLaunchRequest request)
    {
        try
        {
            var updatesDirectory = Path.Combine(_stateDirectory, "updates");
            Directory.CreateDirectory(updatesDirectory);
            var markerPath = Path.Combine(updatesDirectory, "pending-update.json");
            var payload = new
            {
                version = request.Version,
                sha256 = request.Sha256Hex,
                stagedExecutable = request.StagedExecutablePath,
                createdAt = _utcNow()
            };
            File.WriteAllText(markerPath, JsonSerializer.Serialize(payload, PendingMarkerJsonOptions));
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException or NotSupportedException)
        {
        }
    }

    private void DeletePendingMarker()
    {
        try
        {
            var markerPath = Path.Combine(_stateDirectory, "updates", "pending-update.json");
            if (File.Exists(markerPath))
            {
                File.Delete(markerPath);
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
        }
    }

    private void ScheduleShutdown()
    {
        _ = Task.Run(async () =>
        {
            try
            {
                if (_shutdownDelay > TimeSpan.Zero)
                {
                    await Task.Delay(_shutdownDelay).ConfigureAwait(false);
                }

                _requestShutdown();
            }
            catch (Exception)
            {
            }
        });
    }

    private static async Task FlushResponseAsync(HttpContext context)
    {
        try
        {
            await context.Response.CompleteAsync();
        }
        catch (Exception exception) when (exception is IOException or OperationCanceledException or ObjectDisposedException)
        {
        }
    }

    private static bool TryReadSingleHeader(HttpRequest request, string name, out string value)
    {
        value = string.Empty;
        if (!request.Headers.TryGetValue(name, out var values) || values.Count != 1)
        {
            return false;
        }

        var candidate = values[0];
        if (string.IsNullOrEmpty(candidate) || candidate.Any(char.IsControl))
        {
            return false;
        }

        value = candidate;
        return true;
    }

    private static bool IsOctetStream(string? contentType)
    {
        if (string.IsNullOrWhiteSpace(contentType))
        {
            return false;
        }

        var separatorIndex = contentType.IndexOf(';');
        var mediaType = (separatorIndex >= 0 ? contentType[..separatorIndex] : contentType).Trim();
        return string.Equals(mediaType, "application/octet-stream", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsValidTaskName(string value)
    {
        return value.Length is > 0 and <= 256 && !value.Any(char.IsControl);
    }

    private static void CleanupStaging(string stagingDirectory, string stagedExecutable)
    {
        try
        {
            if (File.Exists(stagedExecutable))
            {
                File.Delete(stagedExecutable);
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
        }

        try
        {
            if (Directory.Exists(stagingDirectory))
            {
                Directory.Delete(stagingDirectory, recursive: true);
            }
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
        }
    }

    private static async Task WriteErrorSafeAsync(HttpContext context, AgentHttpError error)
    {
        if (context.RequestAborted.IsCancellationRequested)
        {
            return;
        }

        try
        {
            await AgentHttp.WriteErrorAsync(
                context,
                error.StatusCode,
                error.Error,
                error.Code,
                cancellationToken: context.RequestAborted);
        }
        catch (Exception exception) when (exception is IOException or OperationCanceledException or ObjectDisposedException)
        {
        }
    }

    private sealed record AgentHttpError(int StatusCode, string Error, string Code);
}
