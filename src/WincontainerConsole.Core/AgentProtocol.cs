using System.Text.Json.Serialization;

namespace WincontainerConsole.Core;

public static class AgentProtocol
{
    public const string ProductName = "Wincontainer Companion Agent";
    public const string ProtocolVersion = "1";
    public const string HealthPath = "/agent/health";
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
