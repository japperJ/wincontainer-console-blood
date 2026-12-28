using System.Text.Json;
using System.Text.Json.Serialization;

namespace WincontainerConsole.Core;

public static class GatewayProtocol
{
    public const int DefaultPort = 5444;
    public const string DefaultBindAddress = "127.0.0.1";
    public const int DefaultDevicePort = 5443;
    public const string LocalDeviceId = "local";
    public const string LocalDeviceDisplayName = "This PC";

    public const string DevicesPath = "/api/devices";
    public const string ActiveDevicePath = "/api/devices/active";

    public const string LocalDeviceKind = "local";
    public const string RemoteDeviceKind = "remote";

    public const string StateReady = "ready";
    public const string StateWincontainerNotRunning = "wincontainer-not-running";
    public const string StateDeviceOffline = "device-offline";
    public const string StatePairingRevoked = "pairing-revoked";
    public const string StateIdentityChanged = "identity-changed";
    public const string StateIncompatibleCompanion = "incompatible-companion";
    public const string StateConsoleGatewayUnavailable = "console-gateway-unavailable";

    public static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };
}

public sealed record DeviceDto(
    string Id,
    string Kind,
    string DisplayName,
    string? Host = null,
    int? Port = null,
    string? ProtocolVersion = null,
    DateTimeOffset? AddedAt = null,
    DateTimeOffset? UpdatedAt = null,
    DateTimeOffset? PairedAt = null);

public sealed record DeviceListResponse(
    string ActiveDeviceId,
    IReadOnlyList<DeviceDto> Devices);

public sealed record SetActiveDeviceRequest(string? DeviceId);

public sealed record SetActiveDeviceResponse(string ActiveDeviceId);

public sealed record DeleteDeviceResponse(string RemovedDeviceId, string ActiveDeviceId);

public sealed record UpdateDeviceRequest(
    string? DisplayName,
    string? Host,
    int? Port);

public sealed record UpdateDeviceResponse(DeviceDto Device, DeviceTestResult? Test);

public sealed record PairDeviceRequest(
    string? DisplayName,
    string? Host,
    int? Port,
    string? PairingCode,
    string? Fingerprint);

public sealed record PairDeviceResponse(DeviceDto Device, DeviceTestResult Test);

public sealed record DeviceTestResult(
    string DeviceId,
    string State,
    string? WincontainerVersion = null,
    int? ContainerCount = null);

public sealed record GatewayError(string Error, string Code);
