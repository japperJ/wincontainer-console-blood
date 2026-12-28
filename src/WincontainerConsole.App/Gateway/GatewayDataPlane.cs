using System.Net;
using System.Net.Http;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Net.Http.Headers;
using WincontainerConsole.Agent;
using WincontainerConsole.Core;

namespace WincontainerConsole.Gateway;

internal sealed class GatewayDataPlane
{
    private static readonly TimeSpan ConnectTimeout = TimeSpan.FromSeconds(5);

    private readonly DeviceRegistryStore _registry;

    public GatewayDataPlane(DeviceRegistryStore registry)
    {
        _registry = registry;
    }

    public static bool IsDataPlaneTarget(HttpContext context)
    {
        var rawTarget = context.Features.Get<IHttpRequestFeature>()?.RawTarget;
        if (string.IsNullOrEmpty(rawTarget) || rawTarget[0] != '/')
        {
            return false;
        }

        var queryIndex = rawTarget.IndexOf('?');
        var rawPath = queryIndex >= 0 ? rawTarget[..queryIndex] : rawTarget;
        return rawPath.Equals("/d", StringComparison.OrdinalIgnoreCase) ||
            rawPath.StartsWith("/d/", StringComparison.OrdinalIgnoreCase);
    }

    public async Task HandleAsync(HttpContext context)
    {
        var rawTarget = context.Features.Get<IHttpRequestFeature>()?.RawTarget ?? string.Empty;
        if (!ReverseProxyUtility.IsValidRawTarget(rawTarget))
        {
            await WriteErrorAsync(context, StatusCodes.Status400BadRequest, "invalid-request", "The request target is invalid.");
            return;
        }

        var queryIndex = rawTarget.IndexOf('?');
        var rawPath = queryIndex >= 0 ? rawTarget[..queryIndex] : rawTarget;
        var rawQuery = queryIndex >= 0 ? rawTarget[queryIndex..] : string.Empty;
        if (!TrySplitRoute(rawPath, out var rawDeviceId, out var rawRemainder))
        {
            await WriteErrorAsync(context, StatusCodes.Status404NotFound, "not-found", "Not found.");
            return;
        }

        string decodedDeviceId;
        try
        {
            decodedDeviceId = Uri.UnescapeDataString(rawDeviceId);
        }
        catch (UriFormatException)
        {
            await WriteErrorAsync(context, StatusCodes.Status400BadRequest, "invalid-request", "The request target is invalid.");
            return;
        }

        var record = Guid.TryParse(decodedDeviceId, out var deviceGuid) && deviceGuid != Guid.Empty
            ? _registry.GetRemoteDevice(deviceGuid.ToString("D"))
            : null;
        if (record is null)
        {
            await WriteErrorAsync(context, StatusCodes.Status404NotFound, "device-not-found", "The requested device is not in the registry.");
            return;
        }

        if (!TryGetForwardPath(rawRemainder, out var forwardPath))
        {
            await WriteErrorAsync(context, StatusCodes.Status404NotFound, "not-found", "Not found.");
            return;
        }

        if (!string.Equals(record.ProtocolVersion, AgentProtocol.ProtocolVersion, StringComparison.Ordinal))
        {
            await WriteErrorAsync(
                context,
                StatusCodes.Status409Conflict,
                GatewayProtocol.StateIncompatibleCompanion,
                "The remote Companion Agent protocol version is not supported.");
            return;
        }

        var token = GatewayDeviceService.TryUnprotectToken(record);
        if (string.IsNullOrEmpty(token))
        {
            await WriteErrorAsync(
                context,
                StatusCodes.Status401Unauthorized,
                GatewayProtocol.StatePairingRevoked,
                "The remote Companion Agent no longer accepts this pairing.");
            return;
        }

        await ForwardAsync(context, record, token, forwardPath + rawQuery);
    }

    private static bool TrySplitRoute(string rawPath, out string rawDeviceId, out string rawRemainder)
    {
        rawDeviceId = string.Empty;
        rawRemainder = string.Empty;
        if (!rawPath.StartsWith("/d/", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        var remainderIndex = rawPath.IndexOf('/', 3);
        rawDeviceId = remainderIndex >= 0 ? rawPath[3..remainderIndex] : rawPath[3..];
        rawRemainder = remainderIndex >= 0 ? rawPath[remainderIndex..] : string.Empty;
        return rawDeviceId.Length > 0;
    }

    private static bool TryGetForwardPath(string rawRemainder, out string forwardPath)
    {
        forwardPath = string.Empty;
        if (rawRemainder.Length == 0 || rawRemainder[0] != '/' || rawRemainder.StartsWith("//", StringComparison.Ordinal))
        {
            return false;
        }

        string decoded;
        try
        {
            decoded = Uri.UnescapeDataString(rawRemainder);
        }
        catch (UriFormatException)
        {
            return false;
        }

        foreach (var character in decoded)
        {
            if (character < 0x20 || character == 0x7F || character == '\\')
            {
                return false;
            }
        }

        foreach (var segment in decoded.Split('/'))
        {
            if (segment is "." or "..")
            {
                return false;
            }
        }

        if (!AgentRoutes.IsProxyPath(decoded))
        {
            return false;
        }

        forwardPath = rawRemainder;
        return true;
    }

    private async Task ForwardAsync(
        HttpContext context,
        DeviceRegistryRecord record,
        string token,
        string forwardPathAndQuery)
    {
        if (ClassifyStoredConnection(record) is { } connectionFailure)
        {
            await WriteErrorAsync(
                context,
                connectionFailure.StatusCode,
                connectionFailure.Error.Code,
                connectionFailure.Error.Error);
            return;
        }

        var host = record.Host!;
        var port = record.Port!.Value;
        var pinnedSpki = record.PinnedSpkiSha256!;

        Uri? targetUri = null;
        try
        {
            var baseUri = GatewayAddress.BuildUri(host, port, "/");
            var baseAuthority = baseUri.GetLeftPart(UriPartial.Authority);
            if (Uri.TryCreate(baseAuthority + forwardPathAndQuery, UriKind.Absolute, out var candidate) &&
                string.Equals(candidate.Scheme, "https", StringComparison.OrdinalIgnoreCase) &&
                string.Equals(candidate.Authority, baseUri.Authority, StringComparison.OrdinalIgnoreCase))
            {
                targetUri = candidate;
            }
        }
        catch (UriFormatException)
        {
        }

        if (targetUri is null)
        {
            await WriteErrorAsync(
                context,
                StatusCodes.Status502BadGateway,
                GatewayProtocol.StateDeviceOffline,
                "The remote device could not be reached.");
            return;
        }

        PinnedCertificateState pinState;
        try
        {
            pinState = new PinnedCertificateState(pinnedSpki);
        }
        catch (FormatException)
        {
            await WriteErrorAsync(
                context,
                StatusCodes.Status409Conflict,
                GatewayProtocol.StateIdentityChanged,
                "The remote device certificate does not match the confirmed fingerprint.");
            return;
        }

        using var httpClient = GatewayPinnedHttpClientFactory.CreateForFullPin(
            pinnedSpki,
            pinState,
            ConnectTimeout);
        using var upstreamRequest = new HttpRequestMessage(new HttpMethod(context.Request.Method), targetUri);
        if (ReverseProxyUtility.HasRequestBody(context))
        {
            var content = new StreamContent(context.Request.Body);
            if (context.Request.ContentLength is { } contentLength)
            {
                content.Headers.ContentLength = contentLength;
            }

            upstreamRequest.Content = content;
        }

        ReverseProxyUtility.CopyRequestHeaders(context.Request, upstreamRequest);
        upstreamRequest.Headers.Host = targetUri.Authority;
        upstreamRequest.Headers.TryAddWithoutValidation(HeaderNames.Authorization, "Bearer " + token);

        HttpResponseMessage upstreamResponse;
        try
        {
            upstreamResponse = await httpClient.SendAsync(
                upstreamRequest,
                HttpCompletionOption.ResponseHeadersRead,
                context.RequestAborted);
        }
        catch (Exception exception) when (ReverseProxyUtility.IsTransportFailure(exception))
        {
            await WriteTransportFailureAsync(context, pinState);
            return;
        }

        using (upstreamResponse)
        {
            if (upstreamResponse.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
            {
                await WriteErrorAsync(
                    context,
                    (int)upstreamResponse.StatusCode,
                    GatewayProtocol.StatePairingRevoked,
                    "The remote Companion Agent rejected the stored Device Token.");
                return;
            }

            byte[]? bufferedBody = null;
            if (upstreamResponse.StatusCode == HttpStatusCode.BadGateway)
            {
                try
                {
                    bufferedBody = await upstreamResponse.Content.ReadAsByteArrayAsync(context.RequestAborted);
                }
                catch (Exception exception) when (ReverseProxyUtility.IsTransportFailure(exception))
                {
                    if (!context.RequestAborted.IsCancellationRequested)
                    {
                        await WriteTransportFailureAsync(context, pinState);
                    }

                    return;
                }

                if (IsUpstreamUnavailable(bufferedBody))
                {
                    await WriteErrorAsync(
                        context,
                        StatusCodes.Status502BadGateway,
                        GatewayProtocol.StateWincontainerNotRunning,
                        "Wincontainer is not running or could not be reached on the remote device.");
                    return;
                }
            }

            context.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();
            context.Response.StatusCode = (int)upstreamResponse.StatusCode;
            var reasonPhrase = upstreamResponse.ReasonPhrase;
            if (!string.IsNullOrEmpty(reasonPhrase))
            {
                context.Features.Get<IHttpResponseFeature>()?.ReasonPhrase = reasonPhrase;
            }

            ReverseProxyUtility.CopyResponseHeaders(upstreamResponse, context.Response);

            try
            {
                await context.Response.StartAsync(context.RequestAborted);
                if (bufferedBody is not null)
                {
                    if (bufferedBody.Length > 0)
                    {
                        await context.Response.Body.WriteAsync(bufferedBody, context.RequestAborted);
                        await context.Response.Body.FlushAsync(context.RequestAborted);
                    }

                    return;
                }

                await using var upstreamStream =
                    await upstreamResponse.Content.ReadAsStreamAsync(context.RequestAborted);
                await ReverseProxyUtility.CopyResponseBodyAsync(
                    upstreamStream,
                    context.Response.Body,
                    context.RequestAborted);
            }
            catch (Exception exception) when (ReverseProxyUtility.IsTransportFailure(exception))
            {
                context.Abort();
            }
        }
    }

    internal static (int StatusCode, GatewayError Error)? ClassifyStoredConnection(DeviceRegistryRecord record)
    {
        if (record.Host is not { Length: > 0 } || record.Port is null)
        {
            return (
                StatusCodes.Status502BadGateway,
                new GatewayError(
                    "The remote device could not be reached.",
                    GatewayProtocol.StateDeviceOffline));
        }

        if (record.PinnedSpkiSha256 is not { Length: 64 } pin ||
            pin.Any(character => !Uri.IsHexDigit(character)))
        {
            return (
                StatusCodes.Status409Conflict,
                new GatewayError(
                    "The remote device certificate does not match the confirmed fingerprint.",
                    GatewayProtocol.StateIdentityChanged));
        }

        return null;
    }

    private static async Task WriteTransportFailureAsync(HttpContext context, PinnedCertificateState pinState)
    {
        if (context.RequestAborted.IsCancellationRequested)
        {
            return;
        }

        if (pinState.Mismatch)
        {
            await WriteErrorAsync(
                context,
                StatusCodes.Status409Conflict,
                GatewayProtocol.StateIdentityChanged,
                "The remote device certificate does not match the confirmed fingerprint.");
            return;
        }

        await WriteErrorAsync(
            context,
            StatusCodes.Status502BadGateway,
            GatewayProtocol.StateDeviceOffline,
            "The remote device could not be reached.");
    }

    private static bool IsUpstreamUnavailable(byte[] body)
    {
        try
        {
            using var document = JsonDocument.Parse(body);
            return document.RootElement.ValueKind == JsonValueKind.Object &&
                document.RootElement.TryGetProperty("code", out var code) &&
                code.ValueKind == JsonValueKind.String &&
                string.Equals(code.GetString(), AgentProtocol.UpstreamUnavailableCode, StringComparison.Ordinal);
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private static Task WriteErrorAsync(HttpContext context, int statusCode, string code, string message)
    {
        return Results.Json(
            new GatewayError(message, code),
            GatewayProtocol.JsonOptions,
            statusCode: statusCode).ExecuteAsync(context);
    }
}
