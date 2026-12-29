using System.Text.Json.Serialization;

namespace WincontainerConsole.Core;

public static class AgentProtocol
{
    public const string ProductName = "Wincontainer Companion Agent";
    public const string ProtocolVersion = "1";
    public const string HealthPath = "/agent/health";
    public const string PairPath = "/agent/pair";
    public const string McpPath = "/mcp";
    public const string ApiPathPrefix = "/api/";
    public const string UnauthorizedCode = "unauthorized";
    public const string InvalidRequestCode = "invalid-request";
    public const string NotFoundCode = "not-found";
    public const string UpstreamUnavailableCode = "upstream-unavailable";
}

public sealed record AgentHealth(
    [property: JsonPropertyName("product")] string Product,
    [property: JsonPropertyName("protocolVersion")] string ProtocolVersion);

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
