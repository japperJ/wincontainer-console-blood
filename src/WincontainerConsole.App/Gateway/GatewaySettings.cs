using System.Net;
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
        var stateDirectory = SettingsResolution.ResolveStateDirectory(
            overrides.StateDirectory,
            Environment.GetEnvironmentVariable(StateDirectoryEnvironmentVariable),
            DefaultStateDirectory,
            (message, exception) => new GatewaySettingsException(message, exception));

        var config = SettingsResolution.ReadConfigFile<GatewayConfigFile>(
            stateDirectory,
            ConfigFileName,
            "gateway",
            (message, exception) => new GatewaySettingsException(message, exception));

        var listenPort = SettingsResolution.ResolvePort(
            overrides.Port,
            Environment.GetEnvironmentVariable(PortEnvironmentVariable),
            config.ListenPort,
            DefaultPort,
            ConfigFileName,
            message => new GatewaySettingsException(message));

        var bindText = SettingsResolution.FirstNonEmpty(
            overrides.Bind,
            Environment.GetEnvironmentVariable(BindEnvironmentVariable),
            config.Bind,
            DefaultBindAddress);
        var bindAddress = ParseBindAddress(bindText!);

        return new GatewaySettings(stateDirectory, bindAddress, listenPort);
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

    private sealed class GatewayConfigFile
    {
        public int? ListenPort { get; set; }

        public string? Bind { get; set; }
    }
}

internal sealed record GatewayCliOverrides(string? StateDirectory, string? Port, string? Bind);
