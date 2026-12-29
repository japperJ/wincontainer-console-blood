using System.Net;
using System.Net.Http.Headers;
using Microsoft.AspNetCore.Http;
using System.Text.Json;
using WincontainerConsole.Core;

namespace WincontainerConsole.Gateway;

internal sealed record GatewayUpdateTarget(string DeviceId, string Host, int Port, string FullPinHex, string Token);

internal sealed record GatewayUpdateSendRequest(string Version, string Sha256Hex, long SizeBytes, string FilePath);

internal sealed record GatewayUpdateSendResult(bool Accepted, string? FailureCode, string? FailureMessage)
{
    public static GatewayUpdateSendResult Ok() => new(true, null, null);

    public static GatewayUpdateSendResult Fail(string failureCode, string failureMessage) => new(false, failureCode, failureMessage);
}

internal static class GatewayHealthPollStatus
{
    public const string Ok = "ok";
    public const string Unreachable = "unreachable";
    public const string IdentityChanged = "identity-changed";
}

internal sealed record GatewayHealthPollResult(string Status, string? Version)
{
    public static GatewayHealthPollResult Reachable(string? version) => new(GatewayHealthPollStatus.Ok, version);

    public static GatewayHealthPollResult Unreachable() => new(GatewayHealthPollStatus.Unreachable, null);

    public static GatewayHealthPollResult IdentityChanged() => new(GatewayHealthPollStatus.IdentityChanged, null);
}

internal interface IGatewayUpdateTransport
{
    Task<GatewayUpdateSendResult> SendUpdateAsync(
        GatewayUpdateTarget target,
        GatewayUpdateSendRequest request,
        CancellationToken cancellationToken);

    Task<GatewayHealthPollResult> PollHealthAsync(GatewayUpdateTarget target, CancellationToken cancellationToken);
}

internal sealed class PinnedGatewayUpdateTransport : IGatewayUpdateTransport
{
    private static readonly TimeSpan DefaultConnectTimeout = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan DefaultSendTimeout = TimeSpan.FromMinutes(3);
    private static readonly TimeSpan DefaultHealthTimeout = TimeSpan.FromSeconds(3);

    private readonly TimeSpan _connectTimeout;
    private readonly TimeSpan _sendTimeout;
    private readonly TimeSpan _healthTimeout;

    public PinnedGatewayUpdateTransport(
        TimeSpan? connectTimeout = null,
        TimeSpan? sendTimeout = null,
        TimeSpan? healthTimeout = null)
    {
        _connectTimeout = connectTimeout ?? DefaultConnectTimeout;
        _sendTimeout = sendTimeout ?? DefaultSendTimeout;
        _healthTimeout = healthTimeout ?? DefaultHealthTimeout;
    }

    public async Task<GatewayUpdateSendResult> SendUpdateAsync(
        GatewayUpdateTarget target,
        GatewayUpdateSendRequest request,
        CancellationToken cancellationToken)
    {
        if (!ReleaseProtocol.TryParseNormalizedVersion(request.Version, out _) ||
            !ReleaseProtocol.IsLowerSha256Hex(request.Sha256Hex) ||
            request.SizeBytes <= 0 ||
            !Path.IsPathFullyQualified(request.FilePath))
        {
            return GatewayUpdateSendResult.Fail(
                GatewayProtocol.UpdateSendFailedCode,
                "The staged update is not valid for sending.");
        }

        PinnedCertificateState pinState;
        try
        {
            pinState = new PinnedCertificateState(target.FullPinHex);
        }
        catch (FormatException)
        {
            return GatewayUpdateSendResult.Fail(
                GatewayProtocol.StateIdentityChanged,
                "The remote device certificate does not match the confirmed fingerprint.");
        }

        var probe = new GatewayUpdateTarget(target.DeviceId, target.Host, target.Port, target.FullPinHex, target.Token);
        var uri = GatewayAddress.BuildUri(probe.Host, probe.Port, AgentProtocol.SelfUpdatePath);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(_sendTimeout);

        using var client = GatewayPinnedHttpClientFactory.CreateForFullPin(target.FullPinHex, pinState, _connectTimeout);
        FileStream stream;
        try
        {
            stream = new FileStream(
                request.FilePath,
                FileMode.Open,
                FileAccess.Read,
                FileShare.Read,
                81920,
                FileOptions.Asynchronous | FileOptions.SequentialScan);
        }
        catch (Exception exception) when (exception is IOException or UnauthorizedAccessException)
        {
            return GatewayUpdateSendResult.Fail(
                GatewayProtocol.UpdateSendFailedCode,
                "The staged update file could not be read.");
        }

        await using (stream)
        {
            if (stream.Length != request.SizeBytes)
            {
                return GatewayUpdateSendResult.Fail(
                    GatewayProtocol.UpdateSendFailedCode,
                    "The staged update file size does not match the verified download.");
            }

            using var httpRequest = new HttpRequestMessage(HttpMethod.Post, uri)
            {
                Content = new StreamContent(stream, 81920)
            };
            httpRequest.Headers.Authorization = new AuthenticationHeaderValue("Bearer", target.Token);
            httpRequest.Headers.TryAddWithoutValidation(ReleaseProtocol.UpdateVersionHeader, request.Version);
            httpRequest.Headers.TryAddWithoutValidation(ReleaseProtocol.UpdateSha256Header, request.Sha256Hex);
            httpRequest.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            httpRequest.Content.Headers.ContentLength = request.SizeBytes;

            var (response, failed) = await GatewayHttp.SendAsync(client, httpRequest, cancellationToken, timeout.Token);
            if (failed || response is null)
            {
                return TransportFailure(pinState);
            }

            using (response)
            {
                var body = await GatewayHttp.ReadBodyAsync(response, cancellationToken, timeout.Token);
                if (body is null && response.StatusCode != HttpStatusCode.Accepted)
                {
                    if (pinState.Mismatch)
                    {
                        return TransportFailure(pinState);
                    }
                }

                return ClassifyResponse((int)response.StatusCode, body);
            }
        }
    }

    public async Task<GatewayHealthPollResult> PollHealthAsync(GatewayUpdateTarget target, CancellationToken cancellationToken)
    {
        PinnedCertificateState pinState;
        try
        {
            pinState = new PinnedCertificateState(target.FullPinHex);
        }
        catch (FormatException)
        {
            return GatewayHealthPollResult.IdentityChanged();
        }

        var uri = GatewayAddress.BuildUri(target.Host, target.Port, AgentProtocol.HealthPath);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(_healthTimeout);
        using var client = GatewayPinnedHttpClientFactory.CreateForFullPin(target.FullPinHex, pinState, _connectTimeout);
        using var request = new HttpRequestMessage(HttpMethod.Get, uri);

        var (response, failed) = await GatewayHttp.SendAsync(client, request, cancellationToken, timeout.Token);
        if (failed || response is null)
        {
            return pinState.Mismatch ? GatewayHealthPollResult.IdentityChanged() : GatewayHealthPollResult.Unreachable();
        }

        using (response)
        {
            var body = await GatewayHttp.ReadBodyAsync(response, cancellationToken, timeout.Token);
            if (pinState.Mismatch)
            {
                return GatewayHealthPollResult.IdentityChanged();
            }

            if (body is null)
            {
                return GatewayHealthPollResult.Unreachable();
            }

            return ParseHealthResponse((int)response.StatusCode, body);
        }
    }

    internal static GatewayUpdateSendResult TransportFailure(PinnedCertificateState pinState) =>
        pinState.Mismatch
            ? GatewayUpdateSendResult.Fail(
                GatewayProtocol.StateIdentityChanged,
                "The remote device certificate does not match the confirmed fingerprint.")
            : GatewayUpdateSendResult.Fail(
                GatewayProtocol.StateDeviceOffline,
                "The remote device could not be reached.");

    internal static GatewayUpdateSendResult ClassifyResponse(int statusCode, string? body)
    {
        if (statusCode == StatusCodes.Status202Accepted)
        {
            return GatewayUpdateSendResult.Ok();
        }

        var agentCode = TryReadAgentErrorCode(body);
        switch (statusCode)
        {
            case StatusCodes.Status400BadRequest:
                if (string.Equals(agentCode, AgentProtocol.UpdateHashMismatchCode, StringComparison.Ordinal))
                {
                    return GatewayUpdateSendResult.Fail(
                        GatewayProtocol.UpdateChecksumMismatchCode,
                        "The remote Agent rejected the update because its SHA-256 hash did not match.");
                }

                return GatewayUpdateSendResult.Fail(
                    GatewayProtocol.UpdateRejectedCode,
                    "The remote Agent rejected the update request.");
            case StatusCodes.Status401Unauthorized:
            case StatusCodes.Status403Forbidden:
                return GatewayUpdateSendResult.Fail(
                    GatewayProtocol.StatePairingRevoked,
                    "The remote Companion Agent no longer accepts this pairing.");
            case StatusCodes.Status404NotFound:
                return GatewayUpdateSendResult.Fail(
                    GatewayProtocol.UpdateNotSupportedCode,
                    "The remote Companion Agent does not support self-update.");
            case StatusCodes.Status409Conflict:
                if (string.Equals(agentCode, AgentProtocol.UpdateInProgressCode, StringComparison.Ordinal))
                {
                    return GatewayUpdateSendResult.Fail(
                        GatewayProtocol.UpdateInProgressCode,
                        "The remote Companion Agent is already applying an update.");
                }

                return GatewayUpdateSendResult.Fail(
                    GatewayProtocol.UpdateRejectedCode,
                    "The remote Agent rejected the update request.");
            case StatusCodes.Status413PayloadTooLarge:
                return GatewayUpdateSendResult.Fail(
                    GatewayProtocol.UpdateTooLargeCode,
                    "The remote Agent rejected the update because it exceeds the maximum allowed size.");
            case StatusCodes.Status415UnsupportedMediaType:
                return GatewayUpdateSendResult.Fail(
                    GatewayProtocol.UpdateRejectedCode,
                    "The remote Agent rejected the update content type.");
            default:
                if (statusCode is >= 400 and < 500)
                {
                    return GatewayUpdateSendResult.Fail(
                        GatewayProtocol.UpdateRejectedCode,
                        $"The remote Agent rejected the update request (HTTP {statusCode}).");
                }

                if (statusCode >= 500)
                {
                    return GatewayUpdateSendResult.Fail(
                        GatewayProtocol.UpdateSendFailedCode,
                        $"The remote Agent failed to accept the update (HTTP {statusCode}).");
                }

                return GatewayUpdateSendResult.Fail(
                    GatewayProtocol.UpdateSendFailedCode,
                    $"The remote Agent returned an unexpected response (HTTP {statusCode}).");
        }
    }

    internal static GatewayHealthPollResult ParseHealthResponse(int statusCode, string? body)
    {
        if (statusCode != StatusCodes.Status200OK || body is null)
        {
            return GatewayHealthPollResult.Unreachable();
        }

        try
        {
            var health = JsonSerializer.Deserialize<AgentHealth>(body, GatewayProtocol.JsonOptions);
            if (health is null ||
                !string.Equals(health.Product, AgentProtocol.ProductName, StringComparison.Ordinal) ||
                !string.Equals(health.ProtocolVersion, AgentProtocol.ProtocolVersion, StringComparison.Ordinal) ||
                !ReleaseProtocol.TryNormalizeReportedVersion(health.Version, out var version))
            {
                return GatewayHealthPollResult.Unreachable();
            }

            return GatewayHealthPollResult.Reachable(version);
        }
        catch (JsonException)
        {
            return GatewayHealthPollResult.Unreachable();
        }
    }

    private static string? TryReadAgentErrorCode(string? body)
    {
        if (string.IsNullOrWhiteSpace(body))
        {
            return null;
        }

        try
        {
            var error = JsonSerializer.Deserialize<AgentError>(body, GatewayProtocol.JsonOptions);
            return error?.Code;
        }
        catch (JsonException)
        {
            return null;
        }
    }
}
