using System.Reflection;

namespace WincontainerConsole;

public static class ConsoleBuildInfo
{
    public const string Product = "Wincontainer Console";
    public const string DefaultDevelopmentVersion = "0.0.0-dev";

    public static string Version { get; } = ResolveVersion(
        typeof(ConsoleBuildInfo).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion);

    internal static string ResolveVersion(string? informationalVersion)
    {
        return NormalizeVersion(informationalVersion) ?? DefaultDevelopmentVersion;
    }

    internal static string? NormalizeVersion(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return null;
        }

        var text = value.Trim();
        var metadataIndex = text.IndexOf('+');
        if (metadataIndex >= 0)
        {
            text = text.Substring(0, metadataIndex);
        }

        text = text.Trim();
        if (text.Length > 0 && (text[0] == 'v' || text[0] == 'V'))
        {
            text = text.Substring(1);
        }

        text = text.Trim();
        return text.Length == 0 ? null : text;
    }
}
