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

    public const string ProtocolVersion = "1";
    public const string DevicesPath = "/api/devices";
    public const string ActiveDevicePath = "/api/devices/active";
    public const string GatewayVersionPath = "/api/gateway/version";
    public const string StartupTaskPath = "/api/gateway/startup-task";

    public const string StartupTaskStateInstalled = "installed";
    public const string StartupTaskStateNotInstalled = "not-installed";
    public const string StartupTaskStateUnknown = "unknown";
    public const string StartupTaskInstallFailedCode = "startup-task-install-failed";

    public const string LocalDeviceKind = "local";
    public const string RemoteDeviceKind = "remote";

    public const string StateReady = "ready";
    public const string StateWincontainerNotRunning = "wincontainer-not-running";
    public const string StateDeviceOffline = "device-offline";
    public const string StatePairingRevoked = "pairing-revoked";
    public const string StateIdentityChanged = "identity-changed";
    public const string StateIncompatibleCompanion = "incompatible-companion";
    public const string StateConsoleGatewayUnavailable = "console-gateway-unavailable";

    public const string UpdateStatusIdle = "idle";
    public const string UpdateStatusQueued = "queued";
    public const string UpdateStatusDownloading = "downloading";
    public const string UpdateStatusSending = "sending";
    public const string UpdateStatusRestarting = "restarting";
    public const string UpdateStatusCompleted = "completed";
    public const string UpdateStatusFailed = "failed";

    public const string DeviceNotFoundCode = "device-not-found";
    public const string UpdateInvalidReleaseTagCode = "invalid-release-tag";
    public const string UpdateInProgressCode = "update-in-progress";
    public const string UpdateLocalDeviceUnsupportedCode = "local-device-unsupported";
    public const string UpdateReleaseNotFoundCode = "release-not-found";
    public const string UpdateReleaseAssetMissingCode = "release-asset-missing";
    public const string UpdateReleaseDigestMissingCode = "release-digest-missing";
    public const string UpdateReleaseLookupFailedCode = "release-lookup-failed";
    public const string UpdateReleaseDownloadFailedCode = "release-download-failed";
    public const string UpdateTooLargeCode = "update-too-large";
    public const string UpdateChecksumMismatchCode = "update-checksum-mismatch";
    public const string UpdateSendFailedCode = "update-send-failed";
    public const string UpdateRejectedCode = "update-rejected";
    public const string UpdateNotSupportedCode = "update-not-supported";
    public const string UpdateRestartTimeoutCode = "update-restart-timeout";
    public const string UpdateAuthFailedCode = "github-auth-failed";
    public const string UpdateCancelledCode = "update-cancelled";
    public const string UpdateFailedCode = "update-failed";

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
    int? ContainerCount = null,
    string? WslcVersion = null,
    string? GatewayVersion = null,
    string? AgentVersion = null);

public sealed record GatewayVersionResponse(
    [property: JsonPropertyName("product")] string Product,
    [property: JsonPropertyName("version")] string Version,
    [property: JsonPropertyName("protocolVersion")] string ProtocolVersion);

public sealed record GatewayStartupTaskStatus(
    [property: JsonIgnore(Condition = JsonIgnoreCondition.Never)] bool? Installed,
    string State,
    string TaskName,
    string Message,
    string? ExecutablePath,
    bool ExecutableExists,
    string? RunnerPath,
    bool RunnerExists);

public sealed record GatewayError(string Error, string Code);

public sealed record DeviceUpdateRequest(string? ReleaseTag = null);

public sealed record DeviceUpdateJobDto(
    string? JobId,
    string DeviceId,
    string Status,
    string? RequestedTag = null,
    string? ReleaseTag = null,
    string? Version = null,
    string? Sha256 = null,
    long? SizeBytes = null,
    string? CurrentVersion = null,
    string? Error = null,
    string? Code = null,
    DateTimeOffset? CreatedAt = null,
    DateTimeOffset? UpdatedAt = null,
    DateTimeOffset? CompletedAt = null);
