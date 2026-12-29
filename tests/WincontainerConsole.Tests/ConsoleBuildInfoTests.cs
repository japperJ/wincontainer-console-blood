using Xunit;

namespace WincontainerConsole.Tests;

public sealed class ConsoleBuildInfoTests
{
    [Theory]
    [InlineData("1.2.3", "1.2.3")]
    [InlineData("v1.2.3", "1.2.3")]
    [InlineData("V1.2.3", "1.2.3")]
    [InlineData(" v1.2.3+abcdef ", "1.2.3")]
    [InlineData("1.2.3-beta.1+abcdef", "1.2.3-beta.1")]
    [InlineData("v", null)]
    [InlineData("+abcdef", null)]
    [InlineData("", null)]
    [InlineData(null, null)]
    public void NormalizeVersion_strips_leading_v_and_build_metadata(string? input, string? expected)
    {
        Assert.Equal(expected, ConsoleBuildInfo.NormalizeVersion(input));
    }

    [Theory]
    [InlineData("v1.2.3+abcdef", "1.2.3")]
    [InlineData(null, ConsoleBuildInfo.DefaultDevelopmentVersion)]
    [InlineData(" ", ConsoleBuildInfo.DefaultDevelopmentVersion)]
    [InlineData("+abcdef", ConsoleBuildInfo.DefaultDevelopmentVersion)]
    public void ResolveVersion_falls_back_to_development_version(string? input, string expected)
    {
        Assert.Equal(expected, ConsoleBuildInfo.ResolveVersion(input));
    }

    [Fact]
    public void Current_version_is_clean_and_non_empty()
    {
        Assert.False(string.IsNullOrWhiteSpace(ConsoleBuildInfo.Version));
        Assert.DoesNotContain("+", ConsoleBuildInfo.Version, StringComparison.Ordinal);
        Assert.False(ConsoleBuildInfo.Version.StartsWith("v", StringComparison.OrdinalIgnoreCase));
    }
}
