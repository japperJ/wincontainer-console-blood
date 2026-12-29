using System.Net;
using System.Net.Sockets;

namespace WincontainerConsole.Gateway;

internal static class GatewayAddress
{
    public static bool TryNormalizeHost(string? value, out string host)
    {
        host = string.Empty;
        if (string.IsNullOrWhiteSpace(value))
        {
            return false;
        }

        var candidate = value.Trim();
        if (candidate.StartsWith('[') && candidate.EndsWith(']'))
        {
            candidate = candidate[1..^1];
        }

        if (candidate.Length == 0 || candidate.Length > 253 || candidate.Any(char.IsWhiteSpace))
        {
            return false;
        }

        if (IPAddress.TryParse(candidate, out var address))
        {
            host = address.ToString();
            return true;
        }

        if (Uri.CheckHostName(candidate) != UriHostNameType.Dns)
        {
            return false;
        }

        host = candidate;
        return true;
    }

    public static Uri BuildUri(string host, int port, string path)
    {
        var hostText = IPAddress.TryParse(host, out var address) && address.AddressFamily == AddressFamily.InterNetworkV6
            ? $"[{address}]"
            : host;
        return new Uri($"https://{hostText}:{port}{path}");
    }
}
