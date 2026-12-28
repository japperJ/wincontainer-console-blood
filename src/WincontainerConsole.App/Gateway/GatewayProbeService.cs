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
        using (var request = new HttpRequestMessage(HttpMethod.Get, healthUri))
        {
            var (response, failed) = await SendAsync(client, request, cancellationToken, token);
            if (failed)
            {
                if (pinState.Mismatch)
                {
                    return Result(target.DeviceId, GatewayProtocol.StateIdentityChanged);
                }

                return Result(target.DeviceId, GatewayProtocol.StateDeviceOffline);
            }

            using (response)
            {
                if (response!.StatusCode != HttpStatusCode.OK)
                {
                    return Result(target.DeviceId, GatewayProtocol.StateIncompatibleCompanion);
                }

                var body = await ReadBodyAsync(response, cancellationToken, token);
                if (body is null || !IsCompatibleHealth(body))
                {
                    return Result(target.DeviceId, GatewayProtocol.StateIncompatibleCompanion);
                }
            }
        }

        var wincontainerVersion = (string?)null;
        var apiHealthUri = GatewayAddress.BuildUri(target.Host, target.Port, "/api/health");
        using (var request = new HttpRequestMessage(HttpMethod.Get, apiHealthUri))
        {
            request.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", target.Token);
            var (response, failed) = await SendAsync(client, request, cancellationToken, token);
            if (failed)
            {
                return pinState.Mismatch
                    ? Result(target.DeviceId, GatewayProtocol.StateIdentityChanged)
                    : Result(target.DeviceId, GatewayProtocol.StateDeviceOffline);
            }

            using (response)
            {
                if (response!.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
                {
                    return Result(target.DeviceId, GatewayProtocol.StatePairingRevoked);
                }

                if (!response.IsSuccessStatusCode)
                {
                    return Result(target.DeviceId, MapApiFailure(response.StatusCode));
                }

                var body = await ReadBodyAsync(response, cancellationToken, token);
                if (body is null)
                {
                    return pinState.Mismatch
                        ? Result(target.DeviceId, GatewayProtocol.StateIdentityChanged)
                        : Result(target.DeviceId, GatewayProtocol.StateDeviceOffline);
                }

                var health = ParseApiHealth(body, out var healthState);
                if (healthState != GatewayProtocol.StateReady)
                {
                    return Result(target.DeviceId, healthState);
                }

                wincontainerVersion = health;
            }
        }

        int? containerCount = null;
        var containersUri = GatewayAddress.BuildUri(target.Host, target.Port, "/api/containers");
        using (var request = new HttpRequestMessage(HttpMethod.Get, containersUri))
        {
            request.Headers.Authorization = new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", target.Token);
            var (response, failed) = await SendAsync(client, request, cancellationToken, token);
            if (failed)
            {
                return pinState.Mismatch
                    ? Result(target.DeviceId, GatewayProtocol.StateIdentityChanged)
                    : Result(target.DeviceId, GatewayProtocol.StateDeviceOffline);
            }

            using (response)
            {
                if (response!.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
                {
                    return Result(target.DeviceId, GatewayProtocol.StatePairingRevoked);
                }

                if (!response.IsSuccessStatusCode)
                {
                    return Result(target.DeviceId, MapApiFailure(response.StatusCode));
                }

                var body = await ReadBodyAsync(response, cancellationToken, token);
                if (body is null)
                {
                    return pinState.Mismatch
                        ? Result(target.DeviceId, GatewayProtocol.StateIdentityChanged)
                        : Result(target.DeviceId, GatewayProtocol.StateDeviceOffline);
                }

                containerCount = TryParseContainerCount(body);
            }
        }

        return new DeviceTestResult(target.DeviceId, GatewayProtocol.StateReady, wincontainerVersion, containerCount);
    }

    private static async Task<(HttpResponseMessage? Response, bool Failed)> SendAsync(
        HttpClient client,
        HttpRequestMessage request,
        CancellationToken cancellationToken,
        CancellationToken timeoutToken)
    {
        try
        {
            var response = await client.SendAsync(request, HttpCompletionOption.ResponseContentRead, timeoutToken);
            return (response, false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            return (null, true);
        }
        catch (HttpRequestException)
        {
            return (null, true);
        }
        catch (IOException)
        {
            return (null, true);
        }
        catch (System.Net.Sockets.SocketException)
        {
            return (null, true);
        }
    }

    private static async Task<string?> ReadBodyAsync(
        HttpResponseMessage response,
        CancellationToken cancellationToken,
        CancellationToken timeoutToken)
    {
        try
        {
            return await response.Content.ReadAsStringAsync(timeoutToken);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            return null;
        }
        catch (IOException)
        {
            return null;
        }
    }

    private static bool IsCompatibleHealth(string body)
    {
        try
        {
            var health = JsonSerializer.Deserialize<AgentHealth>(body, GatewayProtocol.JsonOptions);
            return health is not null &&
                string.Equals(health.ProtocolVersion, AgentProtocol.ProtocolVersion, StringComparison.Ordinal);
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private static string? ParseApiHealth(string body, out string state)
    {
        state = GatewayProtocol.StateReady;
        try
        {
            using var document = JsonDocument.Parse(body);
            if (document.RootElement.ValueKind != JsonValueKind.Object)
            {
                state = GatewayProtocol.StateWincontainerNotRunning;
                return null;
            }

            var root = document.RootElement;
            if (root.TryGetProperty("ok", out var ok) && ok.ValueKind == JsonValueKind.False)
            {
                state = GatewayProtocol.StateWincontainerNotRunning;
                return null;
            }

            var version = GetUsefulVersion(root, "wslcVersion") ?? GetUsefulVersion(root, "version");
            return version;
        }
        catch (JsonException)
        {
            state = GatewayProtocol.StateWincontainerNotRunning;
            return null;
        }
    }

    private static string? GetUsefulVersion(JsonElement root, string propertyName)
    {
        if (!root.TryGetProperty(propertyName, out var value) || value.ValueKind != JsonValueKind.String)
        {
            return null;
        }

        var text = value.GetString()?.Trim();
        if (string.IsNullOrEmpty(text) ||
            string.Equals(text, "unavailable", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(text, "not available", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(text, "unknown", StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        return text;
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
