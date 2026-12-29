using System.Globalization;
using System.Text.Json;

namespace WincontainerConsole;

internal static class SettingsResolution
{
    private static readonly JsonSerializerOptions ConfigJsonOptions = new(JsonSerializerDefaults.Web);

    public static string ResolveStateDirectory(
        string? overrideValue,
        string? environmentValue,
        string defaultDirectory,
        Func<string, Exception, Exception> createError)
    {
        var stateDirectory = FirstNonEmpty(overrideValue, environmentValue);
        if (stateDirectory is null)
        {
            return defaultDirectory;
        }

        try
        {
            return Path.GetFullPath(stateDirectory);
        }
        catch (Exception exception) when (exception is ArgumentException or NotSupportedException or PathTooLongException)
        {
            throw createError($"Invalid state directory '{stateDirectory}': {exception.Message}", exception);
        }
    }

    public static int ResolvePort(
        string? overridePort,
        string? environmentPort,
        int? configPort,
        int defaultPort,
        string configFileName,
        Func<string, Exception> createError)
    {
        var portText = FirstNonEmpty(overridePort, environmentPort);
        if (portText is not null)
        {
            return ParsePort(portText, "command line or environment", createError);
        }

        if (configPort is not null)
        {
            return ValidatePort(configPort.Value, configFileName, createError);
        }

        return defaultPort;
    }

    public static T ReadConfigFile<T>(
        string stateDirectory,
        string fileName,
        string displayName,
        Func<string, Exception, Exception> createError)
        where T : class, new()
    {
        var configPath = Path.Combine(stateDirectory, fileName);
        if (!File.Exists(configPath))
        {
            return new T();
        }

        try
        {
            var config = JsonSerializer.Deserialize<T>(File.ReadAllBytes(configPath), ConfigJsonOptions);
            return config ?? new T();
        }
        catch (JsonException exception)
        {
            throw createError(
                $"Invalid {displayName} configuration file '{configPath}': {exception.Message}",
                exception);
        }
        catch (IOException exception)
        {
            throw createError(
                $"Could not read {displayName} configuration file '{configPath}': {exception.Message}",
                exception);
        }
        catch (UnauthorizedAccessException exception)
        {
            throw createError(
                $"Could not read {displayName} configuration file '{configPath}': {exception.Message}",
                exception);
        }
    }

    public static string? FirstNonEmpty(params string?[] values)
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

    private static int ParsePort(string value, string source, Func<string, Exception> createError)
    {
        if (!int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out var port))
        {
            throw createError(
                $"Invalid port '{value}' from {source}. Expected an integer between 1 and 65535.");
        }

        return ValidatePort(port, source, createError);
    }

    private static int ValidatePort(int port, string source, Func<string, Exception> createError)
    {
        if (port is < 1 or > 65535)
        {
            throw createError(
                $"Invalid port '{port.ToString(CultureInfo.InvariantCulture)}' from {source}. Expected an integer between 1 and 65535.");
        }

        return port;
    }
}
