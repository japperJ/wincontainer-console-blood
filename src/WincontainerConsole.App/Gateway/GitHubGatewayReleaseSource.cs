using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text.Json;
using WincontainerConsole.Core;

namespace WincontainerConsole.Gateway;

internal sealed record GatewayReleaseMetadata(
    string Tag,
    string Version,
    Uri AssetUri,
    string Sha256Hex,
    long SizeBytes);

internal sealed record GatewayReleaseResult(
    GatewayReleaseMetadata? Release,
    string? ErrorCode,
    string? ErrorMessage)
{
    public static GatewayReleaseResult Ok(GatewayReleaseMetadata release) => new(release, null, null);

    public static GatewayReleaseResult Fail(string errorCode, string errorMessage) => new(null, errorCode, errorMessage);
}

internal sealed record GatewayReleaseDownloadResult(
    bool Success,
    string? ErrorCode,
    string? ErrorMessage)
{
    public static GatewayReleaseDownloadResult Ok() => new(true, null, null);

    public static GatewayReleaseDownloadResult Fail(string errorCode, string errorMessage) => new(false, errorCode, errorMessage);
}

internal interface IGatewayReleaseSource
{
    Task<GatewayReleaseResult> ResolveAsync(string requestedTag, CancellationToken cancellationToken);

    Task<GatewayReleaseDownloadResult> DownloadAsync(GatewayReleaseMetadata release, string destinationPath, CancellationToken cancellationToken);
}

internal sealed class GitHubGatewayReleaseSource : IGatewayReleaseSource, IDisposable
{
    public const string ApiBaseUrl = "https://api.github.com";
    public const string UserAgent = "wincontainer-console-host";

    private const int MaxRedirects = 5;
    private const int MaxMetadataBytes = 2 * 1024 * 1024;
    private const int CopyBufferSize = 81920;

    private readonly IGitHubTokenProvider _tokenProvider;
    private readonly HttpClient _httpClient;
    private readonly long _maxUpdateBytes;
    private readonly TimeSpan _metadataTimeout;
    private readonly TimeSpan _downloadTimeout;

    public GitHubGatewayReleaseSource(
        IGitHubTokenProvider? tokenProvider = null,
        HttpMessageHandler? handler = null,
        long maxUpdateBytes = ReleaseProtocol.MaxUpdateBytes,
        TimeSpan? metadataTimeout = null,
        TimeSpan? downloadTimeout = null)
    {
        if (maxUpdateBytes <= 0)
        {
            throw new ArgumentOutOfRangeException(nameof(maxUpdateBytes));
        }

        _tokenProvider = tokenProvider ?? new GitHubTokenProvider();
        _maxUpdateBytes = maxUpdateBytes;
        _metadataTimeout = metadataTimeout ?? TimeSpan.FromSeconds(30);
        _downloadTimeout = downloadTimeout ?? TimeSpan.FromMinutes(10);
        var effectiveHandler = handler ?? new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseCookies = false,
            AutomaticDecompression = DecompressionMethods.None
        };
        _httpClient = new HttpClient(effectiveHandler, disposeHandler: true)
        {
            Timeout = Timeout.InfiniteTimeSpan
        };
    }

    public void Dispose()
    {
        _httpClient.Dispose();
    }

    public async Task<GatewayReleaseResult> ResolveAsync(string requestedTag, CancellationToken cancellationToken)
    {
        if (!ReleaseProtocol.TryNormalizeReleaseTag(requestedTag, out var normalizedTag))
        {
            return GatewayReleaseResult.Fail(
                GatewayProtocol.UpdateInvalidReleaseTagCode,
                "The release tag must be 'latest' or a semantic version tag such as v1.2.3.");
        }

        var token = await ResolveTokenAsync(cancellationToken);
        var uri = normalizedTag == ReleaseProtocol.LatestTag
            ? new Uri($"{ApiBaseUrl}/repos/{ReleaseProtocol.RepositoryFullName}/releases/latest")
            : new Uri($"{ApiBaseUrl}/repos/{ReleaseProtocol.RepositoryFullName}/releases/tags/{Uri.EscapeDataString(normalizedTag)}");

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(_metadataTimeout);
        using var request = CreateRequest(HttpMethod.Get, uri, token);
        request.Headers.Accept.Clear();
        request.Headers.Accept.ParseAdd("application/vnd.github+json");

        HttpResponseMessage response;
        try
        {
            response = await _httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            return GatewayReleaseResult.Fail(
                GatewayProtocol.UpdateReleaseLookupFailedCode,
                "GitHub did not respond in time while looking up the release.");
        }
        catch (Exception exception) when (exception is HttpRequestException or IOException or InvalidOperationException)
        {
            return GatewayReleaseResult.Fail(
                GatewayProtocol.UpdateReleaseLookupFailedCode,
                "The release information could not be retrieved from GitHub.");
        }

        using (response)
        {
            if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateAuthFailedCode,
                    "GitHub rejected the release lookup. Run 'gh auth login' or set GITHUB_TOKEN for this repository.");
            }

            if (response.StatusCode == HttpStatusCode.NotFound)
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateReleaseNotFoundCode,
                    "The requested release was not found in the configured repository.");
            }

            if (!response.IsSuccessStatusCode)
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateReleaseLookupFailedCode,
                    $"GitHub returned an unexpected response ({(int)response.StatusCode}) while looking up the release.");
            }

            string body;
            try
            {
                var read = await ReadLimitedStringAsync(response.Content, MaxMetadataBytes, timeout.Token);
                if (read is null)
                {
                    return GatewayReleaseResult.Fail(
                        GatewayProtocol.UpdateReleaseLookupFailedCode,
                        "The release metadata returned by GitHub was too large.");
                }

                body = read;
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (OperationCanceledException)
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateReleaseLookupFailedCode,
                    "GitHub did not respond in time while looking up the release.");
            }
            catch (Exception exception) when (exception is HttpRequestException or IOException or InvalidOperationException)
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateReleaseLookupFailedCode,
                    "The release information could not be retrieved from GitHub.");
            }

            return ParseReleaseMetadata(body, normalizedTag);
        }
    }

    public async Task<GatewayReleaseDownloadResult> DownloadAsync(
        GatewayReleaseMetadata release,
        string destinationPath,
        CancellationToken cancellationToken)
    {
        if (!IsFixedAssetUri(release.AssetUri))
        {
            return GatewayReleaseDownloadResult.Fail(
                GatewayProtocol.UpdateReleaseDownloadFailedCode,
                "The release asset URL is not a trusted GitHub API asset URL.");
        }

        if (!ReleaseProtocol.IsLowerSha256Hex(release.Sha256Hex) || release.SizeBytes <= 0 || release.SizeBytes > _maxUpdateBytes)
        {
            return GatewayReleaseDownloadResult.Fail(
                GatewayProtocol.UpdateReleaseDownloadFailedCode,
                "The release metadata is not valid for download.");
        }

        if (!Path.IsPathFullyQualified(destinationPath))
        {
            return GatewayReleaseDownloadResult.Fail(
                GatewayProtocol.UpdateReleaseDownloadFailedCode,
                "The update download destination is not valid.");
        }

        var token = await ResolveTokenAsync(cancellationToken);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        timeout.CancelAfter(_downloadTimeout);

        FileStream? destination = null;
        var succeeded = false;
        var created = false;
        try
        {
            var directory = Path.GetDirectoryName(destinationPath);
            if (!string.IsNullOrEmpty(directory))
            {
                Directory.CreateDirectory(directory);
            }

            destination = new FileStream(destinationPath, FileMode.CreateNew, FileAccess.Write, FileShare.None, CopyBufferSize, useAsync: true);
            created = true;

            var currentUri = release.AssetUri;
            HttpResponseMessage? response = null;
            try
            {
                for (var redirect = 0; redirect <= MaxRedirects; redirect++)
                {
                    using var request = CreateRequest(HttpMethod.Get, currentUri, token);
                    request.Headers.Accept.Clear();
                    request.Headers.Accept.ParseAdd("application/octet-stream");

                    response?.Dispose();
                    response = await _httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);

                    if (!IsRedirect(response.StatusCode))
                    {
                        break;
                    }

                    var location = response.Headers.Location;
                    if (location is null || !location.IsAbsoluteUri || !IsAllowedDownloadUri(location))
                    {
                        return GatewayReleaseDownloadResult.Fail(
                            GatewayProtocol.UpdateReleaseDownloadFailedCode,
                            "GitHub returned an unexpected download redirect.");
                    }

                    currentUri = location;
                }

                if (response is null)
                {
                    return GatewayReleaseDownloadResult.Fail(
                        GatewayProtocol.UpdateReleaseDownloadFailedCode,
                        "The update could not be downloaded from GitHub.");
                }

                if (IsRedirect(response.StatusCode))
                {
                    return GatewayReleaseDownloadResult.Fail(
                        GatewayProtocol.UpdateReleaseDownloadFailedCode,
                        "GitHub returned too many download redirects.");
                }

                if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
                {
                    return GatewayReleaseDownloadResult.Fail(
                        GatewayProtocol.UpdateAuthFailedCode,
                        "GitHub rejected the update download. Run 'gh auth login' or set GITHUB_TOKEN for this repository.");
                }

                if (response.StatusCode == HttpStatusCode.NotFound)
                {
                    return GatewayReleaseDownloadResult.Fail(
                        GatewayProtocol.UpdateReleaseDownloadFailedCode,
                        "The release asset is no longer available on GitHub.");
                }

                if (!response.IsSuccessStatusCode)
                {
                    return GatewayReleaseDownloadResult.Fail(
                        GatewayProtocol.UpdateReleaseDownloadFailedCode,
                        $"GitHub returned an unexpected response ({(int)response.StatusCode}) while downloading the update.");
                }

                if (response.Content.Headers.ContentLength is long contentLength and > 0 && contentLength > _maxUpdateBytes)
                {
                    return GatewayReleaseDownloadResult.Fail(
                        GatewayProtocol.UpdateTooLargeCode,
                        "The update download is larger than the maximum supported update size.");
                }

                await using var source = await response.Content.ReadAsStreamAsync(timeout.Token);
                using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                var buffer = new byte[CopyBufferSize];
                long total = 0;
                while (true)
                {
                    var read = await source.ReadAsync(buffer.AsMemory(0, CopyBufferSize), timeout.Token);
                    if (read == 0)
                    {
                        break;
                    }

                    total += read;
                    if (total > _maxUpdateBytes)
                    {
                        return GatewayReleaseDownloadResult.Fail(
                            GatewayProtocol.UpdateTooLargeCode,
                            "The update download is larger than the maximum supported update size.");
                    }

                    if (total > release.SizeBytes)
                    {
                        return GatewayReleaseDownloadResult.Fail(
                            GatewayProtocol.UpdateReleaseDownloadFailedCode,
                            "The downloaded update size did not match the release metadata.");
                    }

                    hash.AppendData(buffer, 0, read);
                    await destination.WriteAsync(buffer.AsMemory(0, read), timeout.Token);
                }

                await destination.FlushAsync(timeout.Token);
                await destination.DisposeAsync();
                destination = null;

                if (total != release.SizeBytes)
                {
                    return GatewayReleaseDownloadResult.Fail(
                        GatewayProtocol.UpdateReleaseDownloadFailedCode,
                        "The downloaded update size did not match the release metadata.");
                }

                var actualHash = Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
                if (!ReleaseProtocol.Sha256HexEquals(actualHash, release.Sha256Hex))
                {
                    return GatewayReleaseDownloadResult.Fail(
                        GatewayProtocol.UpdateChecksumMismatchCode,
                        "The downloaded update did not match the release SHA-256 digest.");
                }

                succeeded = true;
                return GatewayReleaseDownloadResult.Ok();
            }
            finally
            {
                response?.Dispose();
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            return GatewayReleaseDownloadResult.Fail(
                GatewayProtocol.UpdateReleaseDownloadFailedCode,
                "The update download timed out.");
        }
        catch (Exception exception) when (exception is HttpRequestException or IOException or UnauthorizedAccessException or InvalidOperationException or NotSupportedException or ArgumentException)
        {
            return GatewayReleaseDownloadResult.Fail(
                GatewayProtocol.UpdateReleaseDownloadFailedCode,
                "The update could not be downloaded from GitHub.");
        }
        finally
        {
            if (!succeeded && created)
            {
                DeleteQuietly(destination, destinationPath);
            }
        }
    }

    private GatewayReleaseResult ParseReleaseMetadata(string body, string requestedTag)
    {
        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(body);
        }
        catch (JsonException)
        {
            return GatewayReleaseResult.Fail(
                GatewayProtocol.UpdateReleaseLookupFailedCode,
                "GitHub returned invalid release metadata.");
        }

        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateReleaseLookupFailedCode,
                    "GitHub returned invalid release metadata.");
            }

            if (TryGetBoolean(root, "draft", out var isDraft) && isDraft)
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateReleaseNotFoundCode,
                    "Draft releases cannot be used for updates.");
            }

            if (!TryGetString(root, "tag_name", out var tagName) ||
                !ReleaseProtocol.TryGetVersionFromTag(tagName, out var version))
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateReleaseLookupFailedCode,
                    "GitHub returned a release with an invalid tag name.");
            }

            if (requestedTag != ReleaseProtocol.LatestTag && !string.Equals(tagName, requestedTag, StringComparison.Ordinal))
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateReleaseLookupFailedCode,
                    "GitHub returned a different release than the requested tag.");
            }

            if (!root.TryGetProperty("assets", out var assets) || assets.ValueKind != JsonValueKind.Array)
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateReleaseAssetMissingCode,
                    "The release does not contain the required update asset.");
            }

            JsonElement? asset = null;
            foreach (var candidate in assets.EnumerateArray())
            {
                if (candidate.ValueKind == JsonValueKind.Object &&
                    TryGetString(candidate, "name", out var name) &&
                    string.Equals(name, ReleaseProtocol.HostExecutableName, StringComparison.Ordinal))
                {
                    asset = candidate;
                    break;
                }
            }

            if (asset is null)
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateReleaseAssetMissingCode,
                    "The release does not contain wincontainer-console-host.exe.");
            }

            var assetElement = asset.Value;
            if (!TryGetString(assetElement, "url", out var assetUrl) ||
                !Uri.TryCreate(assetUrl, UriKind.Absolute, out var assetUri) ||
                !IsFixedAssetUri(assetUri))
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateReleaseLookupFailedCode,
                    "GitHub returned an untrusted release asset URL.");
            }

            if (!assetElement.TryGetProperty("size", out var sizeElement) ||
                sizeElement.ValueKind != JsonValueKind.Number ||
                !sizeElement.TryGetInt64(out var sizeBytes) ||
                sizeBytes <= 0)
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateReleaseLookupFailedCode,
                    "GitHub returned an invalid update asset size.");
            }

            if (sizeBytes > _maxUpdateBytes)
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateTooLargeCode,
                    "The release asset is larger than the maximum supported update size.");
            }

            if (!TryGetString(assetElement, "digest", out var digest) ||
                !TryParseDigest(digest, out var sha256))
            {
                return GatewayReleaseResult.Fail(
                    GatewayProtocol.UpdateReleaseDigestMissingCode,
                    "The release asset does not include a valid SHA-256 digest. Refusing to download an unverified update.");
            }

            return GatewayReleaseResult.Ok(new GatewayReleaseMetadata(tagName, version, assetUri, sha256, sizeBytes));
        }
    }

    private async Task<string?> ResolveTokenAsync(CancellationToken cancellationToken)
    {
        try
        {
            return await _tokenProvider.GetTokenAsync(cancellationToken);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception)
        {
            return null;
        }
    }

    private static HttpRequestMessage CreateRequest(HttpMethod method, Uri uri, string? token)
    {
        var request = new HttpRequestMessage(method, uri);
        request.Headers.UserAgent.ParseAdd(UserAgent);
        // Authorization is only ever sent to the fixed GitHub API host, never to redirect targets.
        if (token is not null && IsApiHost(uri))
        {
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        }

        return request;
    }

    private static bool IsFixedAssetUri(Uri uri)
    {
        return uri.IsAbsoluteUri &&
            uri.Scheme == Uri.UriSchemeHttps &&
            IsApiHost(uri) &&
            string.IsNullOrEmpty(uri.UserInfo) &&
            string.IsNullOrEmpty(uri.Query) &&
            string.IsNullOrEmpty(uri.Fragment) &&
            uri.AbsolutePath.StartsWith($"/repos/{ReleaseProtocol.RepositoryFullName}/releases/assets/", StringComparison.OrdinalIgnoreCase) &&
            uri.AbsolutePath.Length > $"/repos/{ReleaseProtocol.RepositoryFullName}/releases/assets/".Length;
    }

    private static bool IsAllowedDownloadUri(Uri uri)
    {
        if (!uri.IsAbsoluteUri || uri.Scheme != Uri.UriSchemeHttps || !string.IsNullOrEmpty(uri.UserInfo))
        {
            return false;
        }

        var host = uri.Host;
        return host.Equals("api.github.com", StringComparison.OrdinalIgnoreCase) ||
            host.Equals("github.com", StringComparison.OrdinalIgnoreCase) ||
            host.EndsWith(".githubusercontent.com", StringComparison.OrdinalIgnoreCase);
    }

    private static bool IsApiHost(Uri uri) => uri.Host.Equals("api.github.com", StringComparison.OrdinalIgnoreCase);

    private static bool IsRedirect(HttpStatusCode statusCode)
    {
        return statusCode is HttpStatusCode.MovedPermanently or HttpStatusCode.Found or HttpStatusCode.SeeOther or
            HttpStatusCode.TemporaryRedirect or HttpStatusCode.PermanentRedirect;
    }

    private static bool TryParseDigest(string digest, out string sha256Hex)
    {
        sha256Hex = string.Empty;
        if (!digest.StartsWith("sha256:", StringComparison.Ordinal))
        {
            return false;
        }

        if (!ReleaseProtocol.TryNormalizeSha256Hex(digest["sha256:".Length..], out var normalized))
        {
            return false;
        }

        sha256Hex = normalized;
        return true;
    }

    private static bool TryGetString(JsonElement element, string propertyName, out string value)
    {
        value = string.Empty;
        if (!element.TryGetProperty(propertyName, out var property) || property.ValueKind != JsonValueKind.String)
        {
            return false;
        }

        var text = property.GetString();
        if (text is null)
        {
            return false;
        }

        value = text;
        return true;
    }

    private static bool TryGetBoolean(JsonElement element, string propertyName, out bool value)
    {
        value = false;
        if (!element.TryGetProperty(propertyName, out var property) || property.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            return false;
        }

        value = property.GetBoolean();
        return true;
    }

    private static async Task<string?> ReadLimitedStringAsync(HttpContent content, int maxBytes, CancellationToken cancellationToken)
    {
        await using var stream = await content.ReadAsStreamAsync(cancellationToken);
        using var memory = new MemoryStream();
        var buffer = new byte[16384];
        while (true)
        {
            var read = await stream.ReadAsync(buffer.AsMemory(0, buffer.Length), cancellationToken);
            if (read == 0)
            {
                break;
            }

            if (memory.Length + read > maxBytes)
            {
                return null;
            }

            memory.Write(buffer, 0, read);
        }

        return System.Text.Encoding.UTF8.GetString(memory.GetBuffer(), 0, (int)memory.Length);
    }

    private static void DeleteQuietly(FileStream? stream, string path)
    {
        try
        {
            stream?.Dispose();
        }
        catch (Exception)
        {
            // Best effort cleanup.
        }

        try
        {
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
        catch (Exception)
        {
            // Best effort cleanup.
        }
    }
}
