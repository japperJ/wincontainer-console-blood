using System.Net;
using System.Text.Json;
using WincontainerConsole.Core;

namespace WincontainerConsole.Gateway;

internal sealed record GatewayProbeTarget(string DeviceId, string Host, int Port, string FullPinHex, string Token);

internal sealed class GatewayProbeService
{
    public static readonly TimeSpan ProbeTimeout = TimeSpan.FromSeconds(3);

    public async Task<DeviceTestResult> ProbeAsync(GatewayProbeTarget target, CancellationToken cancellationToken)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(ProbeTimeout);
        var token = timeout.Token;

        var pinState = new PinnedCertificateState(target.FullPinHex);
        using var client = GatewayPinnedHttpClientFactory.CreateForFullPin(target.FullPinHex, pinState, ProbeTimeout);

        var healthUri = GatewayAddress.BuildUri(target.Host, target.Port, AgentProtocol.HealthPath);
        var healthCall = await SendProbeRequestAsync(
            client,
            target,
            healthUri,
            authenticated: false,
            pinState,
            cancellationToken,
            token);
        if (healthCall.Failure is not null)
        {
            return healthCall.Failure;
        }

        var (compatible, agentVersion) = ParseAgentHealth(healthCall.Body!);
        if (!compatible)
        {
            return Result(target.DeviceId, GatewayProtocol.StateIncompatibleCompanion);
        }

        var apiHealthUri = GatewayAddress.BuildUri(target.Host, target.Port, "/api/health");
        var apiHealthCall = await SendProbeRequestAsync(
            client,
            target,
            apiHealthUri,
            authenticated: true,
            pinState,
            cancellationToken,
            token);
        if (apiHealthCall.Failure is not null)
        {
            return apiHealthCall.Failure;
        }

        var health = ParseApiHealth(apiHealthCall.Body!, out var healthState);
        if (healthState != GatewayProtocol.StateReady)
        {
            return Result(target.DeviceId, healthState);
        }

        var containersUri = GatewayAddress.BuildUri(target.Host, target.Port, "/api/containers");
        var containersCall = await SendProbeRequestAsync(
            client,
            target,
            containersUri,
            authenticated: true,
            pinState,
            cancellationToken,
            token);
        if (containersCall.Failure is not null)
        {
            return containersCall.Failure;
        }

        var containerCount = TryParseContainerCount(containersCall.Body!);
        return new DeviceTestResult(
            target.DeviceId,
            GatewayProtocol.StateReady,
            health.WincontainerVersion,
            containerCount,
            health.WslcVersion,
            ConsoleBuildInfo.Version,
            agentVersion);
    }

    private static async Task<(string? Body, DeviceTestResult? Failure)> SendProbeRequestAsync(
        HttpClient client,
        GatewayProbeTarget target,
        Uri uri,
        bool authenticated,
        PinnedCertificateState pinState,
        CancellationToken cancellationToken,
        CancellationToken timeoutToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, uri);
        if (authenticated)
        {
            request.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", target.Token);
        }

        var (response, failed) = await GatewayHttp.SendAsync(client, request, cancellationToken, timeoutToken);
        if (failed)
        {
            return (null, TransportFailure(target.DeviceId, pinState));
        }

        using (response)
        {
            if (authenticated)
            {
                if (response!.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
                {
                    return (null, Result(target.DeviceId, GatewayProtocol.StatePairingRevoked));
                }

                if (!response.IsSuccessStatusCode)
                {
                    return (null, Result(target.DeviceId, MapApiFailure(response.StatusCode)));
                }
            }
            else if (response!.StatusCode != HttpStatusCode.OK)
            {
                return (null, Result(target.DeviceId, GatewayProtocol.StateIncompatibleCompanion));
            }

            var body = await GatewayHttp.ReadBodyAsync(response, cancellationToken, timeoutToken);
            if (body is null)
            {
                return (null, authenticated
                    ? TransportFailure(target.DeviceId, pinState)
                    : Result(target.DeviceId, GatewayProtocol.StateIncompatibleCompanion));
            }

            return (body, null);
        }
    }

    private static DeviceTestResult TransportFailure(string deviceId, PinnedCertificateState pinState)
    {
        return pinState.Mismatch
            ? Result(deviceId, GatewayProtocol.StateIdentityChanged)
            : Result(deviceId, GatewayProtocol.StateDeviceOffline);
    }

    private static (bool Compatible, string? AgentVersion) ParseAgentHealth(string body)
    {
        try
        {
            var health = JsonSerializer.Deserialize<AgentHealth>(body, GatewayProtocol.JsonOptions);
            var compatible = health is not null &&
                string.Equals(health.ProtocolVersion, AgentProtocol.ProtocolVersion, StringComparison.Ordinal);
            return (compatible, compatible ? NetUsefulVersion(health!.Version) : null);
        }
        catch (JsonException)
        {
            return (false, null);
        }
    }

    private static ApiHealthInfo ParseApiHealth(string body, out string state)
    {
        state = GatewayProtocol.StateReady;
        try
        {
            using var document = JsonDocument.Parse(body);
            if (document.RootElement.ValueKind != JsonValueKind.Object)
            {
                state = GatewayProtocol.StateWincontainerNotRunning;
                return ApiHealthInfo.Empty;
            }

            var root = document.RootElement;
            if (root.TryGetProperty("ok", out var ok) && ok.ValueKind == JsonValueKind.False)
            {
                state = GatewayProtocol.StateWincontainerNotRunning;
                return ApiHealthInfo.Empty;
            }

            return new ApiHealthInfo(
                GetUsefulVersion(root, "appVersion"),
                GetUsefulVersion(root, "wslcVersion") ?? GetUsefulVersion(root, "version"));
        }
        catch (JsonException)
        {
            state = GatewayProtocol.StateWincontainerNotRunning;
            return ApiHealthInfo.Empty;
        }
    }

    private static string? GetUsefulVersion(JsonElement root, string propertyName)
    {
        if (!root.TryGetProperty(propertyName, out var value) || value.ValueKind != JsonValueKind.String)
        {
            return null;
        }

        return NetUsefulVersion(value.GetString());
    }

    private static string? NetUsefulVersion(string? value)
    {
        var text = value?.Trim();
        if (string.IsNullOrEmpty(text) ||
            string.Equals(text, "unavailable", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(text, "not available", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(text, "unknown", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        return text;
    }

    private sealed record ApiHealthInfo(string? WincontainerVersion, string? WslcVersion)
    {
        public static ApiHealthInfo Empty { get; } = new(null, null);
    }

    internal static int? TryParseContainerCount(string body)
    {
        try
        {
            using var document = JsonDocument.Parse(body);
            var root = document.RootElement;
            if (root.ValueKind == JsonValueKind.Array)
            {
                return root.GetArrayLength();
            }

            if (root.ValueKind == JsonValueKind.Object &&
                root.TryGetProperty("output", out var output) &&
                output.ValueKind == JsonValueKind.String)
            {
                return ParseContainerOutput(output.GetString());
            }

            return null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static int? ParseContainerOutput(string? output)
    {
        if (string.IsNullOrWhiteSpace(output))
        {
            return 0;
        }

        var trimmed = output.Trim();
        try
        {
            using var document = JsonDocument.Parse(trimmed);
            var root = document.RootElement;
            if (root.ValueKind == JsonValueKind.Array)
            {
                return root.GetArrayLength();
            }

            if (root.ValueKind == JsonValueKind.Object)
            {
                if (root.TryGetProperty("containers", out var containers) && containers.ValueKind == JsonValueKind.Array)
                {
                    return containers.GetArrayLength();
                }

                return 1;
            }

            return null;
        }
        catch (JsonException)
        {
        }

        var count = 0;
        foreach (var line in trimmed.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            try
            {
                using var lineDocument = JsonDocument.Parse(line);
                if (lineDocument.RootElement.ValueKind != JsonValueKind.Object)
                {
                    return null;
                }

                count++;
            }
            catch (JsonException)
            {
                return null;
            }
        }

        return count;
    }

    private static string MapApiFailure(HttpStatusCode statusCode)
    {
        var numeric = (int)statusCode;
        if (numeric >= 500)
        {
            return GatewayProtocol.StateWincontainerNotRunning;
        }

        return GatewayProtocol.StateIncompatibleCompanion;
    }

    private static DeviceTestResult Result(string deviceId, string state) => new(deviceId, state);
}
