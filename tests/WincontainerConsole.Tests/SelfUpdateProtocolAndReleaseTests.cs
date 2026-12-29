using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using WincontainerConsole.Core;
using WincontainerConsole.Gateway;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class ReleaseProtocolTests
{
    [Theory]
    [InlineData(null, "latest")]
    [InlineData("", "latest")]
    [InlineData("   ", "latest")]
    [InlineData("latest", "latest")]
    [InlineData("LATEST", "latest")]
    [InlineData(" latest ", "latest")]
    [InlineData("v1.2.3", "v1.2.3")]
    [InlineData("v1.2.3-rc.1", "v1.2.3-rc.1")]
    [InlineData("v10.20.30.beta", "v10.20.30.beta")]
    public void Release_tags_normalize_to_the_fixed_repository_format(string? input, string expected)
    {
        Assert.True(ReleaseProtocol.TryNormalizeReleaseTag(input, out var tag));
        Assert.Equal(expected, tag);
    }

    [Theory]
    [InlineData("1.2.3")]
    [InlineData("v1.2")]
    [InlineData("v1")]
    [InlineData("v1.2.3 ")]
    [InlineData(" v1.2.3")]
    [InlineData("latest/../v1.2.3")]
    [InlineData("v1.2.3;calc")]
    [InlineData("v1.2.3/extra")]
    [InlineData("https://github.com/japperJ/wincontainer-console-blood/releases/tag/v1.2.3")]
    [InlineData("vv1.2.3")]
    public void Release_tags_reject_anything_other_than_latest_or_semver(string input)
    {
        Assert.False(ReleaseProtocol.TryNormalizeReleaseTag(input, out _));
    }

    [Fact]
    public void Release_tag_version_requires_the_leading_v()
    {
        Assert.True(ReleaseProtocol.TryGetVersionFromTag("v1.2.3-rc.1", out var version));
        Assert.Equal("1.2.3-rc.1", version);
        Assert.False(ReleaseProtocol.TryGetVersionFromTag("1.2.3", out _));
        Assert.False(ReleaseProtocol.TryGetVersionFromTag("latest", out _));
    }

    [Theory]
    [InlineData("v1.2.3", "1.2.3")]
    [InlineData(" 1.2.3 ", "1.2.3")]
    [InlineData("1.2.3+build.9", "1.2.3")]
    [InlineData("V2.0.0-rc.2+sha.abc", "2.0.0-rc.2")]
    public void Reported_versions_are_normalized_for_comparison(string reported, string expected)
    {
        Assert.True(ReleaseProtocol.TryNormalizeReportedVersion(reported, out var normalized));
        Assert.Equal(expected, normalized);
        Assert.True(ReleaseProtocol.AreVersionsEquivalent(reported, expected));
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("latest")]
    [InlineData("1.2")]
    [InlineData("v")]
    [InlineData("1.2.3+")]
    [InlineData("not-a-version")]
    public void Reported_versions_reject_invalid_values(string? reported)
    {
        Assert.False(ReleaseProtocol.TryNormalizeReportedVersion(reported, out _));
        Assert.False(ReleaseProtocol.AreVersionsEquivalent(reported, "1.2.3"));
    }

    [Fact]
    public void Sha256_helpers_require_lowercase_for_headers_and_normalize_metadata()
    {
        var lower = new string('a', 64);
        var upper = new string('A', 64);

        Assert.True(ReleaseProtocol.IsLowerSha256Hex(lower));
        Assert.False(ReleaseProtocol.IsLowerSha256Hex(upper));
        Assert.False(ReleaseProtocol.IsLowerSha256Hex(new string('a', 63)));
        Assert.False(ReleaseProtocol.IsLowerSha256Hex(new string('g', 64)));

        Assert.True(ReleaseProtocol.TryNormalizeSha256Hex(upper, out var normalized));
        Assert.Equal(lower, normalized);
        Assert.True(ReleaseProtocol.Sha256HexEquals(lower, lower));
        Assert.False(ReleaseProtocol.Sha256HexEquals(lower, new string('b', 64)));
    }
}

public sealed class GitHubTokenProviderTests
{
    private sealed class FakeCliRunner : IGitHubCliTokenRunner
    {
        public Func<CancellationToken, Task<GitHubCliTokenResult?>> Handler { get; set; } =
            _ => Task.FromResult<GitHubCliTokenResult?>(null);

        public int Calls { get; private set; }

        public Task<GitHubCliTokenResult?> RunAsync(CancellationToken cancellationToken)
        {
            Calls++;
            return Handler(cancellationToken);
        }
    }

    [Fact]
    public async Task GitHub_token_env_takes_precedence_over_gh_token_and_cli()
    {
        var runner = new FakeCliRunner();
        var provider = new GitHubTokenProvider(
            name => name switch
            {
                "GITHUB_TOKEN" => "  github-env-token  ",
                "GH_TOKEN" => "gh-env-token",
                _ => null
            },
            runner);

        var token = await provider.GetTokenAsync(CancellationToken.None);

        Assert.Equal("github-env-token", token);
        Assert.Equal(0, runner.Calls);
    }

    [Fact]
    public async Task Gh_token_env_is_used_when_github_token_is_absent_or_blank()
    {
        var runner = new FakeCliRunner();
        var provider = new GitHubTokenProvider(
            name => name switch
            {
                "GITHUB_TOKEN" => "  ",
                "GH_TOKEN" => "gh-env-token",
                _ => null
            },
            runner);

        var token = await provider.GetTokenAsync(CancellationToken.None);

        Assert.Equal("gh-env-token", token);
        Assert.Equal(0, runner.Calls);
    }

    [Fact]
    public async Task Gh_cli_token_is_used_when_environment_variables_are_missing()
    {
        var runner = new FakeCliRunner
        {
            Handler = _ => Task.FromResult<GitHubCliTokenResult?>(new GitHubCliTokenResult(0, "gh-cli-token\r\n"))
        };
        var provider = new GitHubTokenProvider(_ => null, runner);

        var token = await provider.GetTokenAsync(CancellationToken.None);
        var cached = await provider.GetTokenAsync(CancellationToken.None);

        Assert.Equal("gh-cli-token", token);
        Assert.Equal("gh-cli-token", cached);
        Assert.Equal(1, runner.Calls);
    }

    [Fact]
    public async Task Gh_cli_failure_or_absent_binary_yields_no_token()
    {
        var runner = new FakeCliRunner
        {
            Handler = _ => Task.FromResult<GitHubCliTokenResult?>(new GitHubCliTokenResult(1, "error"))
        };
        var provider = new GitHubTokenProvider(_ => null, runner);

        Assert.Null(await provider.GetTokenAsync(CancellationToken.None));

        runner.Handler = _ => Task.FromResult<GitHubCliTokenResult?>(null);
        Assert.Null(await provider.GetTokenAsync(CancellationToken.None));
    }

    [Fact]
    public async Task Gh_cli_blank_or_control_character_tokens_are_rejected()
    {
        var runner = new FakeCliRunner
        {
            Handler = _ => Task.FromResult<GitHubCliTokenResult?>(new GitHubCliTokenResult(0, "   \n"))
        };
        var provider = new GitHubTokenProvider(_ => null, runner);
        Assert.Null(await provider.GetTokenAsync(CancellationToken.None));

        runner.Handler = _ => Task.FromResult<GitHubCliTokenResult?>(new GitHubCliTokenResult(0, "bad\ntoken"));
        Assert.Null(await provider.GetTokenAsync(CancellationToken.None));
    }

    [Fact]
    public async Task Token_resolution_propagates_cancellation()
    {
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        var runner = new FakeCliRunner
        {
            Handler = token => Task.FromCanceled<GitHubCliTokenResult?>(token)
        };
        var provider = new GitHubTokenProvider(_ => null, runner);

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => provider.GetTokenAsync(cts.Token));
    }
}

public sealed class GitHubGatewayReleaseSourceTests
{
    private static readonly string[] Sha256 = [Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes("payload"))).ToLowerInvariant()];

    private sealed class RecordingHandler : HttpMessageHandler
    {
        private readonly Queue<Func<HttpRequestMessage, HttpResponseMessage>> _responses = new();

        public List<RecordedRequest> Requests { get; } = [];

        public RecordingHandler Enqueue(Func<HttpRequestMessage, HttpResponseMessage> response)
        {
            _responses.Enqueue(response);
            return this;
        }

        public RecordingHandler EnqueueJson(HttpStatusCode status, string json) =>
            Enqueue(_ => new HttpResponseMessage(status)
            {
                Content = new StringContent(json, Encoding.UTF8, "application/json")
            });

        public RecordingHandler EnqueueBytes(HttpStatusCode status, byte[] bytes, long? contentLength = null)
        {
            return Enqueue(_ =>
            {
                var content = new StreamContent(new MemoryStream(bytes));
                if (contentLength.HasValue)
                {
                    content.Headers.ContentLength = contentLength.Value;
                }

                return new HttpResponseMessage(status) { Content = content };
            });
        }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Requests.Add(new RecordedRequest(
                request.Method,
                request.RequestUri!,
                request.Headers.Authorization?.ToString(),
                request.Headers.UserAgent.ToString(),
                request.Headers.Accept.ToString()));
            if (_responses.Count == 0)
            {
                throw new InvalidOperationException("Unexpected HTTP request.");
            }

            return Task.FromResult(_responses.Dequeue()(request));
        }
    }

    private sealed record RecordedRequest(
        HttpMethod Method,
        Uri Uri,
        string? Authorization,
        string UserAgent,
        string Accept);

    private sealed class StaticTokenProvider(string? token) : IGitHubTokenProvider
    {
        public Task<string?> GetTokenAsync(CancellationToken cancellationToken) => Task.FromResult(token);
    }

    private static string MetadataJson(
        string tag = "v1.2.3",
        string assetName = "wincontainer-console-host.exe",
        string assetUrl = "https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/42",
        long size = 7,
        string? digest = null,
        bool draft = false)
    {
        var digestJson = digest is null ? string.Empty : $",\"digest\":\"{digest}\"";
        return $$"""
            {
              "tag_name": "{{tag}}",
              "draft": {{(draft ? "true" : "false")}},
              "assets": [
                {
                  "name": "{{assetName}}",
                  "url": "{{assetUrl}}",
                  "size": {{size}}{{digestJson}}
                }
              ]
            }
            """;
    }

    private static GitHubGatewayReleaseSource CreateSource(
        RecordingHandler handler,
        string? token = "secret-token",
        long maxUpdateBytes = ReleaseProtocol.MaxUpdateBytes) =>
        new(new StaticTokenProvider(token), handler, maxUpdateBytes, TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(5));

    [Fact]
    public async Task Latest_release_lookup_uses_fixed_repo_api_and_parses_verified_metadata()
    {
        var handler = new RecordingHandler().EnqueueJson(
            HttpStatusCode.OK,
            MetadataJson(digest: "sha256:" + Sha256[0].ToUpperInvariant()));
        using var source = CreateSource(handler);

        var result = await source.ResolveAsync("latest", CancellationToken.None);

        Assert.NotNull(result.Release);
        Assert.Null(result.ErrorCode);
        Assert.Equal("v1.2.3", result.Release!.Tag);
        Assert.Equal("1.2.3", result.Release.Version);
        Assert.Equal(Sha256[0], result.Release.Sha256Hex);
        Assert.Equal(7, result.Release.SizeBytes);
        Assert.Equal("https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/42", result.Release.AssetUri.ToString());

        var request = Assert.Single(handler.Requests);
        Assert.Equal("https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/latest", request.Uri.ToString());
        Assert.Equal("application/vnd.github+json", request.Accept);
        Assert.Equal("Bearer secret-token", request.Authorization);
        Assert.Equal("wincontainer-console-host", request.UserAgent);
        Assert.DoesNotContain("secret-token", result.ErrorMessage ?? string.Empty, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Explicit_tag_lookup_uses_fixed_tags_endpoint_without_token_for_public_access()
    {
        var handler = new RecordingHandler().EnqueueJson(
            HttpStatusCode.OK,
            MetadataJson(tag: "v2.0.0-rc.1", digest: "sha256:" + Sha256[0]));
        using var source = CreateSource(handler, token: null);

        var result = await source.ResolveAsync("v2.0.0-rc.1", CancellationToken.None);

        Assert.Equal("2.0.0-rc.1", result.Release!.Version);
        var request = Assert.Single(handler.Requests);
        Assert.Equal("https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/tags/v2.0.0-rc.1", request.Uri.ToString());
        Assert.Null(request.Authorization);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("not-a-digest")]
    [InlineData("sha256:1234")]
    [InlineData("sha256:" + "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz")]
    [InlineData("md5:dddddddddddddddddddddddddddddddd")]
    public async Task Release_metadata_without_a_valid_sha256_digest_is_rejected(string? digest)
    {
        var handler = new RecordingHandler().EnqueueJson(HttpStatusCode.OK, MetadataJson(digest: digest));
        using var source = CreateSource(handler);

        var result = await source.ResolveAsync("latest", CancellationToken.None);

        Assert.Null(result.Release);
        Assert.Equal(GatewayProtocol.UpdateReleaseDigestMissingCode, result.ErrorCode);
    }

    [Fact]
    public async Task Release_metadata_requires_the_fixed_host_asset_name()
    {
        var handler = new RecordingHandler().EnqueueJson(
            HttpStatusCode.OK,
            MetadataJson(assetName: "other.exe", digest: "sha256:" + Sha256[0]));
        using var source = CreateSource(handler);

        var result = await source.ResolveAsync("latest", CancellationToken.None);

        Assert.Equal(GatewayProtocol.UpdateReleaseAssetMissingCode, result.ErrorCode);
    }

    [Theory]
    [InlineData("https://evil.example/repos/japperJ/wincontainer-console-blood/releases/assets/42")]
    [InlineData("http://api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/42")]
    [InlineData("https://api.github.com/repos/other/repo/releases/assets/42")]
    [InlineData("https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/42?x=1")]
    [InlineData("https://user:pass@api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/42")]
    [InlineData("https://api.github.com/other/42")]
    public async Task Release_metadata_rejects_any_asset_url_not_on_the_fixed_api_path(string assetUrl)
    {
        var handler = new RecordingHandler().EnqueueJson(
            HttpStatusCode.OK,
            MetadataJson(assetUrl: assetUrl, digest: "sha256:" + Sha256[0]));
        using var source = CreateSource(handler);

        var result = await source.ResolveAsync("latest", CancellationToken.None);

        Assert.Equal(GatewayProtocol.UpdateReleaseLookupFailedCode, result.ErrorCode);
    }

    [Fact]
    public async Task Release_metadata_rejects_draft_wrong_tag_and_oversized_asset()
    {
        var draft = new RecordingHandler().EnqueueJson(
            HttpStatusCode.OK,
            MetadataJson(digest: "sha256:" + Sha256[0], draft: true));
        using (var source = CreateSource(draft))
        {
            var result = await source.ResolveAsync("latest", CancellationToken.None);
            Assert.Equal(GatewayProtocol.UpdateReleaseNotFoundCode, result.ErrorCode);
        }

        var wrong = new RecordingHandler().EnqueueJson(
            HttpStatusCode.OK,
            MetadataJson(tag: "v9.9.9", digest: "sha256:" + Sha256[0]));
        using (var source = CreateSource(wrong))
        {
            var result = await source.ResolveAsync("v1.2.3", CancellationToken.None);
            Assert.Equal(GatewayProtocol.UpdateReleaseLookupFailedCode, result.ErrorCode);
        }

        var oversized = new RecordingHandler().EnqueueJson(
            HttpStatusCode.OK,
            MetadataJson(size: 101, digest: "sha256:" + Sha256[0]));
        using (var source = CreateSource(oversized, maxUpdateBytes: 100))
        {
            var result = await source.ResolveAsync("latest", CancellationToken.None);
            Assert.Equal(GatewayProtocol.UpdateTooLargeCode, result.ErrorCode);
        }
    }

    [Theory]
    [InlineData(HttpStatusCode.Unauthorized)]
    [InlineData(HttpStatusCode.Forbidden)]
    public async Task Release_lookup_auth_errors_map_to_github_auth_failed_without_leaking_token(HttpStatusCode status)
    {
        const string Token = "secret-token-value";
        var handler = new RecordingHandler().EnqueueJson(status, "{\"message\":\"bad credentials\"}");
        using var source = CreateSource(handler, token: Token);

        var result = await source.ResolveAsync("latest", CancellationToken.None);

        Assert.Equal(GatewayProtocol.UpdateAuthFailedCode, result.ErrorCode);
        Assert.DoesNotContain(Token, result.ErrorMessage ?? string.Empty, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Release_lookup_maps_not_found_and_server_errors()
    {
        var notFound = new RecordingHandler().EnqueueJson(HttpStatusCode.NotFound, "{}");
        using (var source = CreateSource(notFound))
        {
            Assert.Equal(GatewayProtocol.UpdateReleaseNotFoundCode, (await source.ResolveAsync("v1.2.3", CancellationToken.None)).ErrorCode);
        }

        var serverError = new RecordingHandler().EnqueueJson(HttpStatusCode.InternalServerError, "{}");
        using (var source = CreateSource(serverError))
        {
            Assert.Equal(GatewayProtocol.UpdateReleaseLookupFailedCode, (await source.ResolveAsync("v1.2.3", CancellationToken.None)).ErrorCode);
        }
    }

    [Fact]
    public async Task Download_verifies_digest_and_sends_auth_only_to_the_api_host()
    {
        var bytes = Encoding.UTF8.GetBytes("payload");
        var handler = new RecordingHandler().EnqueueBytes(HttpStatusCode.OK, bytes);
        using var source = CreateSource(handler);
        using var asset = new TempAsset("self-update-download");
        var destination = asset.Path;

        var release = new GatewayReleaseMetadata(
            "v1.2.3",
            "1.2.3",
            new Uri("https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/42"),
            Sha256[0],
            bytes.Length);

        var result = await source.DownloadAsync(release, destination, CancellationToken.None);

        Assert.True(result.Success);
        Assert.Equal(bytes, await File.ReadAllBytesAsync(destination));
        var request = Assert.Single(handler.Requests);
        Assert.Equal("application/octet-stream", request.Accept);
        Assert.Equal("Bearer secret-token", request.Authorization);
        Assert.Equal(release.AssetUri, request.Uri);
    }

    [Fact]
    public async Task Download_follows_allowed_redirects_and_strips_authorization_from_non_api_hosts()
    {
        var bytes = Encoding.UTF8.GetBytes("payload");
        var redirectTarget = "https://objects.githubusercontent.com/github-production-release-asset/123";
        var handler = new RecordingHandler()
            .Enqueue(_ =>
            {
                var response = new HttpResponseMessage(HttpStatusCode.Found);
                response.Headers.Location = new Uri(redirectTarget);
                return response;
            })
            .EnqueueBytes(HttpStatusCode.OK, bytes);
        using var source = CreateSource(handler);
        using var asset = new TempAsset("self-update-redirect");
        var destination = asset.Path;
        var release = new GatewayReleaseMetadata(
            "v1.2.3",
            "1.2.3",
            new Uri("https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/42"),
            Sha256[0],
            bytes.Length);

        var result = await source.DownloadAsync(release, destination, CancellationToken.None);

        Assert.True(result.Success);
        Assert.Equal(2, handler.Requests.Count);
        Assert.Equal("Bearer secret-token", handler.Requests[0].Authorization);
        Assert.Equal(redirectTarget, handler.Requests[1].Uri.ToString());
        Assert.Null(handler.Requests[1].Authorization);
    }

    [Theory]
    [InlineData("https://evil.example/asset")]
    [InlineData("http://objects.githubusercontent.com/asset")]
    [InlineData("https://user:pass@github.com/asset")]
    public async Task Download_rejects_redirects_to_untrusted_hosts_without_following_them(string location)
    {
        var handler = new RecordingHandler().Enqueue(_ =>
        {
            var response = new HttpResponseMessage(HttpStatusCode.Found);
            response.Headers.Location = new Uri(location);
            return response;
        });
        using var source = CreateSource(handler);
        using var asset = new TempAsset("self-update-redirect-deny");
        var destination = asset.Path;
        var release = new GatewayReleaseMetadata(
            "v1.2.3",
            "1.2.3",
            new Uri("https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/42"),
            Sha256[0],
            7);

        var result = await source.DownloadAsync(release, destination, CancellationToken.None);

        Assert.False(result.Success);
        Assert.Equal(GatewayProtocol.UpdateReleaseDownloadFailedCode, result.ErrorCode);
        Assert.Single(handler.Requests);
        Assert.False(File.Exists(destination));
    }

    [Fact]
    public async Task Download_rejects_hash_mismatch_and_deletes_partial_file()
    {
        var handler = new RecordingHandler().EnqueueBytes(HttpStatusCode.OK, Encoding.UTF8.GetBytes("tamperX"));
        using var source = CreateSource(handler);
        using var asset = new TempAsset("self-update-hash-mismatch");
        var destination = asset.Path;
        var release = new GatewayReleaseMetadata(
            "v1.2.3",
            "1.2.3",
            new Uri("https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/42"),
            Sha256[0],
            7);

        var result = await source.DownloadAsync(release, destination, CancellationToken.None);

        Assert.False(result.Success);
        Assert.Equal(GatewayProtocol.UpdateChecksumMismatchCode, result.ErrorCode);
        Assert.False(File.Exists(destination));
    }

    [Fact]
    public async Task Download_rejects_short_or_long_body_and_deletes_partial_file()
    {
        var shortHandler = new RecordingHandler().EnqueueBytes(HttpStatusCode.OK, Encoding.UTF8.GetBytes("pay"));
        using (var source = CreateSource(shortHandler))
        {
            using var asset = new TempAsset("self-update-short");
            var destination = asset.Path;
            var release = new GatewayReleaseMetadata(
                "v1.2.3", "1.2.3",
                new Uri("https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/42"),
                Sha256[0], 7);
            var result = await source.DownloadAsync(release, destination, CancellationToken.None);
            Assert.False(result.Success);
            Assert.Equal(GatewayProtocol.UpdateReleaseDownloadFailedCode, result.ErrorCode);
            Assert.False(File.Exists(destination));
        }

        var longHandler = new RecordingHandler().EnqueueBytes(HttpStatusCode.OK, Encoding.UTF8.GetBytes("payload-and-more"));
        using (var source = CreateSource(longHandler))
        {
            using var asset = new TempAsset("self-update-long");
            var destination = asset.Path;
            var release = new GatewayReleaseMetadata(
                "v1.2.3", "1.2.3",
                new Uri("https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/42"),
                Sha256[0], 7);
            var result = await source.DownloadAsync(release, destination, CancellationToken.None);
            Assert.False(result.Success);
            Assert.Equal(GatewayProtocol.UpdateReleaseDownloadFailedCode, result.ErrorCode);
            Assert.False(File.Exists(destination));
        }
    }

    [Fact]
    public async Task Download_rejects_content_length_and_stream_over_maximum_and_cleans_up()
    {
        byte[] bytes = Encoding.UTF8.GetBytes("payload");
        var headerHandler = new RecordingHandler().EnqueueBytes(HttpStatusCode.OK, bytes, contentLength: 101);
        using (var source = CreateSource(headerHandler, maxUpdateBytes: 100))
        {
            using var asset = new TempAsset("self-update-header-large");
            var destination = asset.Path;
            var release = new GatewayReleaseMetadata(
                "v1.2.3", "1.2.3",
                new Uri("https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/42"),
                Sha256[0], 7);
            var result = await source.DownloadAsync(release, destination, CancellationToken.None);
            Assert.False(result.Success);
            Assert.Equal(GatewayProtocol.UpdateTooLargeCode, result.ErrorCode);
            Assert.False(File.Exists(destination));
        }

        var streamHandler = new RecordingHandler().EnqueueBytes(HttpStatusCode.OK, bytes);
        using (var source = CreateSource(streamHandler, maxUpdateBytes: 5))
        {
            using var asset = new TempAsset("self-update-stream-large");
            var destination = asset.Path;
            var release = new GatewayReleaseMetadata(
                "v1.2.3", "1.2.3",
                new Uri("https://api.github.com/repos/japperJ/wincontainer-console-blood/releases/assets/42"),
                Sha256[0], 5);
            var result = await source.DownloadAsync(release, destination, CancellationToken.None);
            Assert.False(result.Success);
            Assert.Equal(GatewayProtocol.UpdateTooLargeCode, result.ErrorCode);
            Assert.False(File.Exists(destination));
        }
    }

    [Fact]
    public async Task Download_rejects_untrusted_asset_url_before_any_network_call()
    {
        var handler = new RecordingHandler();
        using var source = CreateSource(handler);
        using var asset = new TempAsset("self-update-bad-url");
        var destination = asset.Path;
        var release = new GatewayReleaseMetadata(
            "v1.2.3", "1.2.3",
            new Uri("https://evil.example/releases/assets/42"),
            Sha256[0], 7);

        var result = await source.DownloadAsync(release, destination, CancellationToken.None);

        Assert.False(result.Success);
        Assert.Equal(GatewayProtocol.UpdateReleaseDownloadFailedCode, result.ErrorCode);
        Assert.Empty(handler.Requests);
        Assert.False(File.Exists(destination));
    }

    private sealed class TempAsset : IDisposable
    {
        public TempAsset(string name)
        {
            Directory = TestPaths.NewTempDirectory(name);
        }

        public string Directory { get; }

        public string Path => System.IO.Path.Combine(Directory, "asset.exe");

        public void Dispose() => TestPaths.TryDeleteDirectory(Directory);
    }
}
