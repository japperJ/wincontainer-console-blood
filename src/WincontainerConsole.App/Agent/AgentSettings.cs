using System.Net;

namespace WincontainerConsole.Agent;

internal sealed class AgentSettingsException : Exception
{
    public AgentSettingsException(string message)
        : base(message)
    {
    }

    public AgentSettingsException(string message, Exception innerException)
        : base(message, innerException)
    {
    }
}

internal sealed record AgentSettings(string StateDirectory, int ListenPort, string Upstream)
{
    public const int DefaultPort = 5443;
    public const string DefaultUpstream = "http://127.0.0.1:5123";
    public const string StateDirectoryEnvironmentVariable = "WINCONTAINER_AGENT_STATE_DIR";
    public const string PortEnvironmentVariable = "WINCONTAINER_AGENT_PORT";
    public const string UpstreamEnvironmentVariable = "WINCONTAINER_AGENT_UPSTREAM";
    public const string ConfigFileName = "config.json";

    public static string DefaultStateDirectory => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Wincontainer",
        "CompanionAgent");

    public static AgentSettings Resolve(AgentCliOverrides overrides)
    {
        var stateDirectory = SettingsResolution.ResolveStateDirectory(
            overrides.StateDirectory,
            Environment.GetEnvironmentVariable(StateDirectoryEnvironmentVariable),
            DefaultStateDirectory,
            (message, exception) => new AgentSettingsException(message, exception));

        var config = SettingsResolution.ReadConfigFile<AgentConfigFile>(
            stateDirectory,
            ConfigFileName,
            "agent",
            (message, exception) => new AgentSettingsException(message, exception));

        var listenPort = SettingsResolution.ResolvePort(
            overrides.Port,
            Environment.GetEnvironmentVariable(PortEnvironmentVariable),
            config.ListenPort,
            DefaultPort,
            ConfigFileName,
            message => new AgentSettingsException(message));

        var upstreamText = SettingsResolution.FirstNonEmpty(
            overrides.Upstream,
            Environment.GetEnvironmentVariable(UpstreamEnvironmentVariable)) ?? config.Upstream ?? DefaultUpstream;
        var upstream = NormalizeUpstream(upstreamText);

        return new AgentSettings(stateDirectory, listenPort, upstream);
    }

    private static string NormalizeUpstream(string value)
    {
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) ||
            (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
        {
            throw new AgentSettingsException(
                $"Invalid upstream '{value}'. Expected a loopback HTTP or HTTPS URL such as {DefaultUpstream}.");
        }

        var host = uri.Host.Trim('[', ']');
        var isLoopbackHost = string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase) ||
            (IPAddress.TryParse(host, out var address) && IPAddress.IsLoopback(address));
        if (!isLoopbackHost || !string.IsNullOrEmpty(uri.UserInfo) || uri.AbsolutePath != "/" ||
            !string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment))
        {
            throw new AgentSettingsException(
                $"Invalid upstream '{value}'. Expected a loopback HTTP or HTTPS URL with no credentials, path, query, or fragment, such as {DefaultUpstream}.");
        }

        return uri.GetLeftPart(UriPartial.Authority);
    }

    private sealed class AgentConfigFile
    {
        public int? ListenPort { get; set; }

        public string? Upstream { get; set; }
    }
}

internal sealed record AgentCliOverrides(string? StateDirectory, string? Port, string? Upstream);
