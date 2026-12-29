using System.Text.Json.Serialization;

namespace WincontainerConsole.Core;

public static class AgentProtocol
{
    public const string ProductName = "Wincontainer Companion Agent";
    public const string ProtocolVersion = "1";
    public const string HealthPath = "/agent/health";
    public const string PairPath = "/agent/pair";
    public const string SelfUpdatePath = "/agent/self-update";
    public const string McpPath = "/mcp";
    public const string ApiPathPrefix = "/api/";
    public const string UnauthorizedCode = "unauthorized";
    public const string InvalidRequestCode = "invalid-request";
    public const string NotFoundCode = "not-found";
    public const string UpstreamUnavailableCode = "upstream-unavailable";
    public const string UpdateInProgressCode = "update-in-progress";
    public const string UpdateUnsupportedCode = "update-unsupported";
    public const string UpdateTooLargeCode = "update-too-large";
    public const string UpdateHashMismatchCode = "update-hash-mismatch";
    public const string UpdateInvalidCode = "update-invalid";
    public const string UpdateLaunchFailedCode = "update-launch-failed";
    public const string UpdateFailedCode = "update-failed";
    public const string UnsupportedMediaTypeCode = "unsupported-media-type";
}

public sealed record AgentHealth(
    [property: JsonPropertyName("product")] string Product,
    [property: JsonPropertyName("protocolVersion")] string ProtocolVersion,
    [property: JsonPropertyName("version")] string? Version = null);

public sealed record AgentStatus(
    [property: JsonPropertyName("paired")] bool Paired,
    [property: JsonPropertyName("listener")] string Listener,
    [property: JsonPropertyName("upstream")] string Upstream,
    [property: JsonPropertyName("upstreamReachable")] bool UpstreamReachable,
    [property: JsonPropertyName("protocolVersion")] string ProtocolVersion,
    [property: JsonPropertyName("fingerprint")] string Fingerprint);

public sealed record AgentPairRequest(
    [property: JsonPropertyName("pairingCode")] string? PairingCode);

public sealed record AgentPairResponse(
    [property: JsonPropertyName("deviceId")] Guid DeviceId,
    [property: JsonPropertyName("deviceToken")] string DeviceToken,
    [property: JsonPropertyName("protocolVersion")] string ProtocolVersion);

public sealed record AgentError(
    [property: JsonPropertyName("error")] string Error,
    [property: JsonPropertyName("code")] string Code);

public sealed record AgentSelfUpdateResponse(
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("version")] string Version,
    [property: JsonPropertyName("sha256")] string Sha256);
