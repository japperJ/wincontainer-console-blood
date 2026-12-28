using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using WincontainerConsole.Core;

namespace WincontainerConsole.Gateway;

internal sealed class GatewayDeviceService
{
    private static readonly TimeSpan PairingTimeout = TimeSpan.FromSeconds(10);
    private static readonly TimeSpan ConnectTimeout = TimeSpan.FromSeconds(5);
    private const int MaxDisplayNameLength = 256;

    private readonly DeviceRegistryStore _registry;
    private readonly GatewayProbeService _probeService;

    public GatewayDeviceService(DeviceRegistryStore registry, GatewayProbeService probeService)
    {
        _registry = registry;
        _probeService = probeService;
    }

    public GatewayApiResult SetActiveDevice(SetActiveDeviceRequest? request)
    {
        var requested = request?.DeviceId?.Trim();
        if (string.IsNullOrEmpty(requested))
        {
            return InvalidRequest("Device id is required.");
        }

        string target;
        if (string.Equals(requested, GatewayProtocol.LocalDeviceId, StringComparison.Ordinal))
        {
            target = GatewayProtocol.LocalDeviceId;
        }
        else if (Guid.TryParse(requested, out var deviceGuid) && deviceGuid != Guid.Empty)
        {
            target = deviceGuid.ToString("D");
        }
        else
        {
            return InvalidRequest("Device id must be 'local' or a valid device UUID.");
        }

        if (!_registry.TrySetActiveDevice(target))
        {
            return GatewayApiResult.Error(
                (int)HttpStatusCode.NotFound,
                "device-not-found",
                "The requested device is not in the registry.");
        }

        return GatewayApiResult.Success(new SetActiveDeviceResponse(target));
    }

    public GatewayApiResult DeleteDevice(string deviceId)
    {
        if (string.Equals(deviceId, GatewayProtocol.LocalDeviceId, StringComparison.Ordinal))
        {
            return LocalDeviceImmutable();
        }

        if (!TryNormalizeRemoteId(deviceId, out var normalizedId))
        {
            return DeviceNotFound();
        }

        if (!_registry.TryDeleteRemoteDevice(normalizedId, out var activeDeviceId))
        {
            return DeviceNotFound();
        }

        return GatewayApiResult.Success(new DeleteDeviceResponse(normalizedId, activeDeviceId));
    }

    public async Task<GatewayApiResult> TestDeviceAsync(string deviceId, CancellationToken cancellationToken)
    {
        if (string.Equals(deviceId, GatewayProtocol.LocalDeviceId, StringComparison.Ordinal))
        {
            return InvalidRequest("The local device does not use a remote connection test.");
        }

        if (!TryNormalizeRemoteId(deviceId, out var normalizedId))
        {
            return DeviceNotFound();
        }

        var record = _registry.GetRemoteDevice(normalizedId);
        if (record is null)
        {
            return DeviceNotFound();
        }

        var token = TryUnprotectToken(record);
        if (token is null)
        {
            return GatewayApiResult.Success(
                new DeviceTestResult(normalizedId, GatewayProtocol.StatePairingRevoked));
        }

        var test = await _probeService.ProbeAsync(
            new GatewayProbeTarget(
                normalizedId,
                record.Host!,
                record.Port!.Value,
                record.PinnedSpkiSha256!,
                token),
            cancellationToken);
        return GatewayApiResult.Success(test);
    }

    public async Task<GatewayApiResult> UpdateDeviceAsync(
        string deviceId,
        UpdateDeviceRequest? request,
        CancellationToken cancellationToken)
    {
        if (string.Equals(deviceId, GatewayProtocol.LocalDeviceId, StringComparison.Ordinal))
        {
            return LocalDeviceImmutable();
        }

        if (!TryNormalizeRemoteId(deviceId, out var normalizedId))
        {
            return DeviceNotFound();
        }

        var record = _registry.GetRemoteDevice(normalizedId);
        if (record is null)
        {
            return DeviceNotFound();
        }

        if (request is null ||
            (request.DisplayName is null && request.Host is null && !request.Port.HasValue))
        {
            return InvalidRequest("At least one of displayName, host, or port is required.");
        }

        string? newDisplayName = null;
        if (request.DisplayName is not null)
        {
            newDisplayName = request.DisplayName.Trim();
            if (newDisplayName.Length == 0 || newDisplayName.Length > MaxDisplayNameLength)
            {
                return InvalidRequest("Display name must be between 1 and 256 characters.");
            }
        }

        string? newHost = null;
        if (request.Host is not null)
        {
            if (!GatewayAddress.TryNormalizeHost(request.Host, out var normalizedHost))
            {
                return InvalidRequest("A valid host name or IP address is required.");
            }

            newHost = normalizedHost;
        }

        int? newPort = request.Port;
        if (newPort is < 1 or > 65535)
        {
            return InvalidRequest("Port must be between 1 and 65535.");
        }

        var effectiveDisplayName = newDisplayName ?? record.DisplayName;
        var effectiveHost = newHost ?? record.Host!;
        var effectivePort = newPort ?? record.Port!.Value;
        var addressChanged =
            !string.Equals(effectiveHost, record.Host, StringComparison.OrdinalIgnoreCase) ||
            effectivePort != record.Port;

        if (!addressChanged)
        {
            var renamed = _registry.UpdateRemoteDevice(
                normalizedId,
                effectiveDisplayName,
                record.Host!,
                record.Port!.Value,
                DateTimeOffset.UtcNow);
            if (renamed is null)
            {
                return DeviceNotFound();
            }

            return GatewayApiResult.Success(new UpdateDeviceResponse(DeviceRegistryStore.ToDto(renamed), null));
        }

        DeviceTestResult test;
        var token = TryUnprotectToken(record);
        if (token is null)
        {
            test = new DeviceTestResult(normalizedId, GatewayProtocol.StatePairingRevoked);
        }
        else
        {
            test = await _probeService.ProbeAsync(
                new GatewayProbeTarget(
                    normalizedId,
                    effectiveHost,
                    effectivePort,
                    record.PinnedSpkiSha256!,
                    token),
                cancellationToken);
        }

        if (test.State == GatewayProtocol.StateIdentityChanged)
        {
            return GatewayApiResult.Error(
                (int)HttpStatusCode.Conflict,
                GatewayProtocol.StateIdentityChanged,
                "The new address presented a different certificate key; the address was not changed.");
        }

        var updated = _registry.UpdateRemoteDevice(
            normalizedId,
            effectiveDisplayName,
            effectiveHost,
            effectivePort,
            DateTimeOffset.UtcNow);
        if (updated is null)
        {
            return DeviceNotFound();
        }

        return GatewayApiResult.Success(new UpdateDeviceResponse(DeviceRegistryStore.ToDto(updated), test));
    }

    public async Task<GatewayApiResult> PairAsync(PairDeviceRequest? request, CancellationToken cancellationToken)
    {
        if (request is null)
        {
            return InvalidRequest("A request body is required.");
        }

        var displayName = request.DisplayName?.Trim();
        if (string.IsNullOrEmpty(displayName) || displayName.Length > MaxDisplayNameLength)
        {
            return InvalidRequest("Display name is required.");
        }

        if (!GatewayAddress.TryNormalizeHost(request.Host, out var host))
        {
            return InvalidRequest("A valid host name or IP address is required.");
        }

        var port = request.Port ?? GatewayProtocol.DefaultDevicePort;
        if (port is < 1 or > 65535)
        {
            return InvalidRequest("Port must be between 1 and 65535.");
        }

        var pairingCode = request.PairingCode?.Trim();
        if (string.IsNullOrEmpty(pairingCode))
        {
            return InvalidRequest("Pairing code is required.");
        }

        if (!TryParseShortFingerprint(request.Fingerprint, out var expectedShortPin))
        {
            return InvalidRequest("Fingerprint confirmation must contain 32 hexadecimal characters.");
        }

        var pinState = new PairingPinState(expectedShortPin);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(PairingTimeout);
        using var http = GatewayPinnedHttpClientFactory.CreateForPairing(expectedShortPin, pinState, ConnectTimeout);

        var healthResult = await CheckPairingHealthAsync(http, host, port, pinState, cancellationToken, timeout.Token);
        if (healthResult is not null)
        {
            return healthResult;
        }

        if (pinState.Mismatch || pinState.MatchedFullPinHex is null)
        {
            return IdentityMismatch();
        }

        var (pairResponse, pairFailure) = await RequestPairingAsync(
            http, host, port, pairingCode, pinState, cancellationToken, timeout.Token);
        if (pairFailure is not null)
        {
            return pairFailure;
        }

        if (pairResponse is null ||
            pairResponse.DeviceId == Guid.Empty ||
            string.IsNullOrWhiteSpace(pairResponse.DeviceToken) ||
            !string.Equals(pairResponse.ProtocolVersion?.Trim(), AgentProtocol.ProtocolVersion, StringComparison.Ordinal))
        {
            if (pairResponse is not null &&
                !string.Equals(pairResponse.ProtocolVersion?.Trim(), AgentProtocol.ProtocolVersion, StringComparison.Ordinal))
            {
                return IncompatibleCompanion();
            }

            return GatewayApiResult.Error(
                (int)HttpStatusCode.BadGateway,
                "pairing-failed",
                "The remote device returned an invalid pairing response.");
        }

        if (pinState.Mismatch || pinState.MatchedFullPinHex is null)
        {
            return IdentityMismatch();
        }

        var protectedToken = Convert.ToBase64String(
            DpapiProtector.ProtectForCurrentUser(Encoding.UTF8.GetBytes(pairResponse.DeviceToken)));
        var deviceId = pairResponse.DeviceId.ToString("D");
        var fullPin = pinState.MatchedFullPinHex;
        var now = DateTimeOffset.UtcNow;
        var (record, created) = _registry.UpsertPairedDevice(
            deviceId,
            displayName,
            host,
            port,
            fullPin,
            protectedToken,
            AgentProtocol.ProtocolVersion,
            now);

        var test = await _probeService.ProbeAsync(
            new GatewayProbeTarget(deviceId, host, port, fullPin, pairResponse.DeviceToken),
            cancellationToken);
        return GatewayApiResult.Success(
            new PairDeviceResponse(DeviceRegistryStore.ToDto(record), test),
            created ? (int)HttpStatusCode.Created : (int)HttpStatusCode.OK);
    }

    private static async Task<GatewayApiResult?> CheckPairingHealthAsync(
        HttpClient http,
        string host,
        int port,
        PairingPinState pinState,
        CancellationToken cancellationToken,
        CancellationToken timeoutToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, GatewayAddress.BuildUri(host, port, AgentProtocol.HealthPath));
        var (response, failed) = await SendAsync(http, request, cancellationToken, timeoutToken);
        if (failed)
        {
            return PairTransportFailure(pinState);
        }

        using (response)
        {
            if (response!.StatusCode != HttpStatusCode.OK)
            {
                return IncompatibleCompanion();
            }

            var body = await ReadBodyAsync(response, cancellationToken, timeoutToken);
            if (body is null)
            {
                return PairTransportFailure(pinState);
            }

            try
            {
                var health = JsonSerializer.Deserialize<AgentHealth>(body, GatewayProtocol.JsonOptions);
                if (health is null ||
                    !string.Equals(health.ProtocolVersion?.Trim(), AgentProtocol.ProtocolVersion, StringComparison.Ordinal))
                {
                    return IncompatibleCompanion();
                }
            }
            catch (JsonException)
            {
                return IncompatibleCompanion();
            }
        }

        return null;
    }

    private static async Task<(AgentPairResponse? Response, GatewayApiResult? Failure)> RequestPairingAsync(
        HttpClient http,
        string host,
        int port,
        string pairingCode,
        PairingPinState pinState,
        CancellationToken cancellationToken,
        CancellationToken timeoutToken)
    {
        using var request = new HttpRequestMessage(HttpMethod.Post, GatewayAddress.BuildUri(host, port, AgentProtocol.PairPath))
        {
            Content = new StringContent(
                JsonSerializer.Serialize(new AgentPairRequest(pairingCode), GatewayProtocol.JsonOptions),
                Encoding.UTF8,
                "application/json")
        };
        var (response, failed) = await SendAsync(http, request, cancellationToken, timeoutToken);
        if (failed || response is null)
        {
            return (null, PairTransportFailure(pinState));
        }

        using (response)
        {
            var body = await ReadBodyAsync(response, cancellationToken, timeoutToken);
            if (body is null)
            {
                return (null, PairTransportFailure(pinState));
            }

            if (response.StatusCode != HttpStatusCode.OK)
            {
                return (null, MapPairingFailure((int)response.StatusCode, body));
            }

            try
            {
                var pairResponse = JsonSerializer.Deserialize<AgentPairResponse>(body, GatewayProtocol.JsonOptions);
                if (pairResponse is null)
                {
                    return (null, InvalidPairingResponse());
                }

                return (pairResponse, null);
            }
            catch (JsonException)
            {
                return (null, InvalidPairingResponse());
            }
        }
    }

    private static GatewayApiResult MapPairingFailure(int statusCode, string body)
    {
        AgentError? error = null;
        try
        {
            error = JsonSerializer.Deserialize<AgentError>(body, GatewayProtocol.JsonOptions);
        }
        catch (JsonException)
        {
        }

        if (statusCode is >= 400 and < 500 &&
            error is not null &&
            !string.IsNullOrWhiteSpace(error.Code) &&
            !string.IsNullOrWhiteSpace(error.Error))
        {
            return GatewayApiResult.Error(statusCode, error.Code, error.Error);
        }

        return InvalidPairingResponse();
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

    private static bool TryParseShortFingerprint(string? value, out byte[] bytes)
    {
        bytes = [];
        if (string.IsNullOrWhiteSpace(value))
        {
            return false;
        }

        var compact = new StringBuilder(value.Length);
        foreach (var character in value)
        {
            if (char.IsWhiteSpace(character) || character is '-' or ':')
            {
                continue;
            }

            compact.Append(char.ToUpperInvariant(character));
        }

        if (compact.Length != 32)
        {
            return false;
        }

        for (var index = 0; index < compact.Length; index++)
        {
            if (!Uri.IsHexDigit(compact[index]))
            {
                return false;
            }
        }

        bytes = Convert.FromHexString(compact.ToString());
        return true;
    }

    private static GatewayApiResult PairTransportFailure(PairingPinState pinState) =>
        pinState.Mismatch
            ? IdentityMismatch()
            : GatewayApiResult.Error(
                (int)HttpStatusCode.BadGateway,
                GatewayProtocol.StateDeviceOffline,
                "The remote device could not be reached.");

    private static GatewayApiResult IdentityMismatch() =>
        GatewayApiResult.Error(
            (int)HttpStatusCode.Conflict,
            GatewayProtocol.StateIdentityChanged,
            "The remote device certificate does not match the confirmed fingerprint.");

    private static GatewayApiResult IncompatibleCompanion() =>
        GatewayApiResult.Error(
            (int)HttpStatusCode.Conflict,
            GatewayProtocol.StateIncompatibleCompanion,
            "The remote Companion Agent protocol version is not supported.");

    private static GatewayApiResult InvalidPairingResponse() =>
        GatewayApiResult.Error(
            (int)HttpStatusCode.BadGateway,
            "pairing-failed",
            "The remote device rejected pairing.");

    internal static string? TryUnprotectToken(DeviceRegistryRecord record)
    {
        if (string.IsNullOrWhiteSpace(record.ProtectedDeviceToken))
        {
            return null;
        }

        try
        {
            var protectedBytes = Convert.FromBase64String(record.ProtectedDeviceToken);
            var plainBytes = DpapiProtector.UnprotectForCurrentUser(protectedBytes);
            try
            {
                return Encoding.UTF8.GetString(plainBytes);
            }
            finally
            {
                CryptographicOperations.ZeroMemory(plainBytes);
            }
        }
        catch (FormatException)
        {
            return null;
        }
        catch (CryptographicException)
        {
            return null;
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

    private static GatewayApiResult LocalDeviceImmutable() =>
        GatewayApiResult.Error(
            (int)HttpStatusCode.Forbidden,
            "local-device-immutable",
            "The local device cannot be edited or removed.");

    private static GatewayApiResult DeviceNotFound() =>
        GatewayApiResult.Error(
            (int)HttpStatusCode.NotFound,
            "device-not-found",
            "The requested device is not in the registry.");

    private static GatewayApiResult InvalidRequest(string message) =>
        GatewayApiResult.Error((int)HttpStatusCode.BadRequest, "invalid-request", message);
}
