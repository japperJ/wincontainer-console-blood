using System.Net.Http;
using WincontainerConsole.Core;

namespace WincontainerConsole.Agent;

internal static class AgentStatusService
{
    private static readonly TimeSpan UpstreamProbeTimeout = TimeSpan.FromSeconds(1);

    public static async Task<AgentStatus> GetStatusAsync(AgentSettings settings, CancellationToken cancellationToken)
    {
        using var identity = new AgentIdentityStore(settings.StateDirectory).LoadOrCreate();
        var upstreamReachable = await IsUpstreamReachableAsync(settings.Upstream, cancellationToken);
        return new AgentStatus(
            Paired: identity.State.IsPaired,
            Listener: $"https://0.0.0.0:{settings.ListenPort}",
            Upstream: settings.Upstream,
            UpstreamReachable: upstreamReachable,
            ProtocolVersion: AgentProtocol.ProtocolVersion,
            Fingerprint: SpkiFingerprint.ComputeShortGrouped(identity.Certificate));
    }

    private static async Task<bool> IsUpstreamReachableAsync(string upstream, CancellationToken cancellationToken)
    {
        using var handler = new SocketsHttpHandler
        {
            UseProxy = false,
            AllowAutoRedirect = false,
            ConnectTimeout = UpstreamProbeTimeout
        };
        using var client = new HttpClient(handler)
        {
            Timeout = UpstreamProbeTimeout
        };

        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, upstream + "/");
            using var response = await client.SendAsync(
                request,
                HttpCompletionOption.ResponseHeadersRead,
                cancellationToken);
            return true;
        }
        catch (HttpRequestException)
        {
            return false;
        }
        catch (TaskCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return false;
        }
    }
}
