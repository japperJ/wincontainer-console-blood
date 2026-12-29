using System.Diagnostics.CodeAnalysis;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace WincontainerConsole.Core;

public static class ReleaseProtocol
{
    public const string RepositoryOwner = "japperJ";
    public const string RepositoryName = "wincontainer-console-blood";
    public const string RepositoryFullName = RepositoryOwner + "/" + RepositoryName;
    public const string HostExecutableName = "wincontainer-console-host.exe";
    public const string LatestTag = "latest";
    public const string TagPattern = "^v[0-9]+\\.[0-9]+\\.[0-9]+([-.][0-9A-Za-z.-]+)?$";
    public const string VersionPattern = "^[0-9]+\\.[0-9]+\\.[0-9]+([-.][0-9A-Za-z.-]+)?$";
    public const long MaxUpdateBytes = 300L * 1024 * 1024;
    public const string DefaultAgentTaskName = "Wincontainer Companion Agent";
    public const string AgentTaskMarkerFileName = "agent-task-name";
    public const string UpdateVersionHeader = "X-Wincontainer-Update-Version";
    public const string UpdateSha256Header = "X-Wincontainer-Update-Sha256";

    private static readonly Regex TagRegex = new(TagPattern, RegexOptions.CultureInvariant | RegexOptions.Compiled);
    private static readonly Regex VersionRegex = new(VersionPattern, RegexOptions.CultureInvariant | RegexOptions.Compiled);
    private static readonly Regex BuildMetadataRegex = new(
        "^[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*$",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    public static bool TryNormalizeReleaseTag(string? value, [NotNullWhen(true)] out string? tag)
    {
        tag = null;
        if (string.IsNullOrWhiteSpace(value))
        {
            tag = LatestTag;
            return true;
        }

        var candidate = value.Trim();
        if (string.Equals(candidate, LatestTag, StringComparison.OrdinalIgnoreCase))
        {
            tag = LatestTag;
            return true;
        }

        if (!string.Equals(candidate, value, StringComparison.Ordinal) || !TagRegex.IsMatch(candidate))
        {
            return false;
        }

        tag = candidate;
        return true;
    }

    public static bool TryGetVersionFromTag(string? tag, [NotNullWhen(true)] out string? version)
    {
        version = null;
        if (string.IsNullOrEmpty(tag) || tag.Length < 2 || tag[0] != 'v' || !TagRegex.IsMatch(tag))
        {
            return false;
        }

        version = tag[1..];
        return true;
    }

    public static bool TryParseNormalizedVersion(string? value, [NotNullWhen(true)] out string? version)
    {
        version = null;
        if (string.IsNullOrEmpty(value) || !VersionRegex.IsMatch(value))
        {
            return false;
        }

        version = value;
        return true;
    }

    public static bool TryNormalizeReportedVersion(string? value, [NotNullWhen(true)] out string? version)
    {
        version = null;
        if (string.IsNullOrWhiteSpace(value))
        {
            return false;
        }

        var text = value.Trim();
        var metadataIndex = text.IndexOf('+');
        if (metadataIndex >= 0)
        {
            var metadata = text[(metadataIndex + 1)..];
            if (metadata.Length == 0 || !BuildMetadataRegex.IsMatch(metadata))
            {
                return false;
            }

            text = text[..metadataIndex];
        }

        text = text.Trim();
        if (text.Length > 0 && (text[0] == 'v' || text[0] == 'V'))
        {
            text = text[1..];
        }

        text = text.Trim();
        if (text.Length == 0 || !VersionRegex.IsMatch(text))
        {
            return false;
        }

        version = text;
        return true;
    }

    public static bool AreVersionsEquivalent(string? left, string? right)
    {
        return TryNormalizeReportedVersion(left, out var leftVersion) &&
            TryNormalizeReportedVersion(right, out var rightVersion) &&
            string.Equals(leftVersion, rightVersion, StringComparison.Ordinal);
    }

    public static bool IsLowerSha256Hex(string? value)
    {
        if (value is null || value.Length != 64)
        {
            return false;
        }

        foreach (var character in value)
        {
            var isLowerHex = (character >= '0' && character <= '9') || (character >= 'a' && character <= 'f');
            if (!isLowerHex)
            {
                return false;
            }
        }

        return true;
    }

    public static bool TryNormalizeSha256Hex(string? value, [NotNullWhen(true)] out string? normalized)
    {
        normalized = null;
        if (value is null || value.Length != 64)
        {
            return false;
        }

        foreach (var character in value)
        {
            if (!Uri.IsHexDigit(character))
            {
                return false;
            }
        }

        normalized = value.ToLowerInvariant();
        return true;
    }

    public static bool Sha256HexEquals(string leftLowerHex, string rightLowerHex)
    {
        var left = Encoding.ASCII.GetBytes(leftLowerHex);
        var right = Encoding.ASCII.GetBytes(rightLowerHex);
        return left.Length == right.Length && CryptographicOperations.FixedTimeEquals(left, right);
    }
}
