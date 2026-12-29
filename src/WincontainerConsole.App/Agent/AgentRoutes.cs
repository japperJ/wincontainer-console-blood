using Microsoft.AspNetCore.Http;
using WincontainerConsole.Core;

namespace WincontainerConsole.Agent;

internal static class AgentRoutes
{
    public static bool IsHealth(HttpRequest request)
    {
        return HttpMethods.IsGet(request.Method) &&
            string.Equals(request.Path.Value, AgentProtocol.HealthPath, StringComparison.OrdinalIgnoreCase);
    }

    public static bool IsPair(HttpRequest request)
    {
        return HttpMethods.IsPost(request.Method) &&
            string.Equals(request.Path.Value, AgentProtocol.PairPath, StringComparison.OrdinalIgnoreCase);
    }

    public static bool IsSelfUpdate(HttpRequest request)
    {
        return HttpMethods.IsPost(request.Method) &&
            string.Equals(request.Path.Value, AgentProtocol.SelfUpdatePath, StringComparison.OrdinalIgnoreCase);
    }

    public static bool IsApiPath(string path)
    {
        return path.StartsWith(AgentProtocol.ApiPathPrefix, StringComparison.OrdinalIgnoreCase);
    }

    public static bool IsMcpPath(string path)
    {
        return string.Equals(path, AgentProtocol.McpPath, StringComparison.OrdinalIgnoreCase);
    }

    public static bool IsProxyPath(string path)
    {
        return IsApiPath(path) || IsMcpPath(path);
    }

    public static bool IsAgentPath(string path)
    {
        return string.Equals(path, "/agent", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("/agent/", StringComparison.OrdinalIgnoreCase);
    }
}
