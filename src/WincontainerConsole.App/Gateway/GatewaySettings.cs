using System.Globalization;
using System.Net;
using System.Text.Json;
using WincontainerConsole.Core;

namespace WincontainerConsole.Gateway;

internal sealed class GatewaySettingsException : Exception
{
    public GatewaySettingsException(string message)
        : base(message)
    {
    }

    public GatewaySettingsException(string message, Exception innerException)
        : base(message, innerException)
    {
    }
}

internal sealed record GatewaySettings(string StateDirectory, IPAddress BindAddress, int ListenPort)
{
    public const int DefaultPort = GatewayProtocol.DefaultPort;
    public const string DefaultBindAddress = GatewayProtocol.DefaultBindAddress;
    public const string StateDirectoryEnvironmentVariable = "WINCONTAINER_GATEWAY_STATE_DIR";
    public const string PortEnvironmentVariable = "WINCONTAINER_GATEWAY_PORT";
    public const string BindEnvironmentVariable = "WINCONTAINER_GATEWAY_BIND";
    public const string ConfigFileName = "config.json";

    public static string DefaultStateDirectory => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "Wincontainer",
        "ConsoleGateway");

    public static GatewaySettings Resolve(GatewayCliOverrides overrides)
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
                throw new GatewaySettingsException($"Invalid state directory '{stateDirectory}': {exception.Message}", exception);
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

        var bindText = FirstNonEmpty(
            overrides.Bind,
            Environment.GetEnvironmentVariable(BindEnvironmentVariable),
            config.Bind,
            DefaultBindAddress);
        var bindAddress = ParseBindAddress(bindText!);

        return new GatewaySettings(stateDirectory, bindAddress, listenPort);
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
            throw new GatewaySettingsException(
                $"Invalid port '{value}' from {source}. Expected an integer between 1 and 65535.");
        }

        return ValidatePort(port, source);
    }

    private static int ValidatePort(int port, string source)
    {
        if (port is < 1 or > 65535)
        {
            throw new GatewaySettingsException(
                $"Invalid port '{port.ToString(CultureInfo.InvariantCulture)}' from {source}. Expected an integer between 1 and 65535.");
        }

        return port;
    }

    private static IPAddress ParseBindAddress(string value)
    {
        var trimmed = value.Trim();
        if (string.Equals(trimmed, "localhost", StringComparison.OrdinalIgnoreCase))
        {
            return IPAddress.Loopback;
        }

        var addressText = trimmed.StartsWith('[') && trimmed.EndsWith(']')
            ? trimmed[1..^1]
            : trimmed;
        if (IPAddress.TryParse(addressText, out var address) && IPAddress.IsLoopback(address))
        {
            return address;
        }

        throw new GatewaySettingsException(
            $"Invalid bind address '{value}'. The Console Gateway only listens on loopback addresses such as {DefaultBindAddress} or ::1.");
    }

    private static GatewayConfigFile ReadConfigFile(string stateDirectory)
    {
        var configPath = Path.Combine(stateDirectory, ConfigFileName);
        if (!File.Exists(configPath))
        {
            return new GatewayConfigFile();
        }

        try
        {
            var config = JsonSerializer.Deserialize<GatewayConfigFile>(File.ReadAllBytes(configPath), ConfigJsonOptions);
            return config ?? new GatewayConfigFile();
        }
        catch (JsonException exception)
        {
            throw new GatewaySettingsException(
                $"Invalid gateway configuration file '{configPath}': {exception.Message}",
                exception);
        }
        catch (IOException exception)
        {
            throw new GatewaySettingsException(
                $"Could not read gateway configuration file '{configPath}': {exception.Message}",
                exception);
        }
        catch (UnauthorizedAccessException exception)
        {
            throw new GatewaySettingsException(
                $"Could not read gateway configuration file '{configPath}': {exception.Message}",
                exception);
        }
    }

    private static readonly JsonSerializerOptions ConfigJsonOptions = new(JsonSerializerDefaults.Web);

    private sealed class GatewayConfigFile
    {
        public int? ListenPort { get; set; }

        public string? Bind { get; set; }
    }
}

internal sealed record GatewayCliOverrides(string? StateDirectory, string? Port, string? Bind);
