using System.Globalization;
using System.Net;
using System.Text.Json;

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
        var stateDirectory = FirstNonEmpty(
            overrides.StateDirectory,
            Environment.GetEnvironmentVariable(StateDirectoryEnvironmentVariable));
        if (stateDirectory is null)
        {
            stateDirectory = DefaultStateDirectory;
        }
        else
        {
            try
            {
                stateDirectory = Path.GetFullPath(stateDirectory);
            }
            catch (Exception exception) when (exception is ArgumentException or NotSupportedException or PathTooLongException)
            {
                throw new AgentSettingsException($"Invalid state directory '{stateDirectory}': {exception.Message}", exception);
            }
        }

        var config = ReadConfigFile(stateDirectory);

        var portText = FirstNonEmpty(
            overrides.Port,
            Environment.GetEnvironmentVariable(PortEnvironmentVariable));
        int listenPort;
        if (portText is not null)
        {
            listenPort = ParsePort(portText, "command line or environment");
        }
        else if (config.ListenPort is not null)
        {
            listenPort = ValidatePort(config.ListenPort.Value, ConfigFileName);
        }
        else
        {
            listenPort = DefaultPort;
        }

        var upstreamText = FirstNonEmpty(
            overrides.Upstream,
            Environment.GetEnvironmentVariable(UpstreamEnvironmentVariable)) ?? config.Upstream ?? DefaultUpstream;
        var upstream = NormalizeUpstream(upstreamText);

        return new AgentSettings(stateDirectory, listenPort, upstream);
    }

    private static string? FirstNonEmpty(params string?[] values)
    {
        foreach (var value in values)
        {
            if (!string.IsNullOrWhiteSpace(value))
            {
                return value.Trim();
            }
        }

        return null;
    }

    private static int ParsePort(string value, string source)
    {
        if (!int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var port))
        {
            throw new AgentSettingsException(
                $"Invalid port '{value}' from {source}. Expected an integer between 1 and 65535.");
        }

        return ValidatePort(port, source);
    }

    private static int ValidatePort(int port, string source)
    {
        if (port is < 1 or > 65535)
        {
            throw new AgentSettingsException(
                $"Invalid port '{port.ToString(CultureInfo.InvariantCulture)}' from {source}. Expected an integer between 1 and 65535.");
        }

        return port;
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

    private static AgentConfigFile ReadConfigFile(string stateDirectory)
    {
        var configPath = Path.Combine(stateDirectory, ConfigFileName);
        if (!File.Exists(configPath))
        {
            return new AgentConfigFile();
        }

        try
        {
            var config = JsonSerializer.Deserialize<AgentConfigFile>(File.ReadAllBytes(configPath), ConfigJsonOptions);
            return config ?? new AgentConfigFile();
        }
        catch (JsonException exception)
        {
            throw new AgentSettingsException(
                $"Invalid agent configuration file '{configPath}': {exception.Message}",
                exception);
        }
        catch (IOException exception)
        {
            throw new AgentSettingsException(
                $"Could not read agent configuration file '{configPath}': {exception.Message}",
                exception);
        }
        catch (UnauthorizedAccessException exception)
        {
            throw new AgentSettingsException(
                $"Could not read agent configuration file '{configPath}': {exception.Message}",
                exception);
        }
    }

    private static readonly JsonSerializerOptions ConfigJsonOptions = new(JsonSerializerDefaults.Web);

    private sealed class AgentConfigFile
    {
        public int? ListenPort { get; set; }

        public string? Upstream { get; set; }
    }
}

internal sealed record AgentCliOverrides(string? StateDirectory, string? Port, string? Upstream);
