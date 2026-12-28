using System.Buffers;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Primitives;
using Microsoft.Net.Http.Headers;

namespace WincontainerConsole.Agent;

internal sealed class AgentProxy : IDisposable
{
    private static readonly HashSet<string> HopByHopHeaders = new(StringComparer.OrdinalIgnoreCase)
    {
        HeaderNames.Connection,
        HeaderNames.KeepAlive,
        HeaderNames.ProxyAuthenticate,
        HeaderNames.ProxyAuthorization,
        HeaderNames.TE,
        HeaderNames.Trailer,
        HeaderNames.TransferEncoding,
        HeaderNames.Upgrade,
        "Proxy-Connection"
    };

    private readonly Uri _upstreamBaseUri;
    private readonly HttpClient _httpClient;

    public AgentProxy(string upstream)
    {
        _upstreamBaseUri = new Uri(upstream, UriKind.Absolute);
        var handler = new SocketsHttpHandler
        {
            UseProxy = false,
            AllowAutoRedirect = false,
            AutomaticDecompression = DecompressionMethods.None,
            UseCookies = false,
            ConnectTimeout = TimeSpan.FromSeconds(5)
        };
        _httpClient = new HttpClient(handler)
        {
            Timeout = Timeout.InfiniteTimeSpan
        };
    }

    public bool TryGetTargetUri(HttpContext context, out Uri? targetUri)
    {
        targetUri = null;
        var rawTarget = context.Features.Get<IHttpRequestFeature>()?.RawTarget;
        if (string.IsNullOrEmpty(rawTarget) ||
            rawTarget[0] != '/' ||
            (rawTarget.Length > 1 && rawTarget[1] == '/') ||
            !IsValidRawTarget(rawTarget))
        {
            return false;
        }

        var queryIndex = rawTarget.IndexOf('?');
        var rawPath = queryIndex >= 0 ? rawTarget[..queryIndex] : rawTarget;
        var rawQuery = queryIndex >= 0 ? rawTarget[queryIndex..] : string.Empty;
        if (rawPath.Length <= 1 ||
            !HasValidPercentEncoding(rawPath) ||
            !TryDecodePath(rawPath, out var decodedPath) ||
            HasDotSegment(decodedPath) ||
            !AgentRoutes.IsProxyPath(decodedPath))
        {
            return false;
        }

        var baseAuthority = _upstreamBaseUri.GetLeftPart(UriPartial.Authority);
        if (!Uri.TryCreate(baseAuthority + rawPath + rawQuery, UriKind.Absolute, out var uri) ||
            !string.Equals(uri.Scheme, _upstreamBaseUri.Scheme, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(uri.Authority, _upstreamBaseUri.Authority, StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        targetUri = uri;
        return true;
    }

    public async Task<bool> ForwardAsync(HttpContext context, Uri targetUri)
    {
        using var upstreamRequest = new HttpRequestMessage(
            new HttpMethod(context.Request.Method),
            targetUri);
        if (HasRequestBody(context))
        {
            var content = new StreamContent(context.Request.Body);
            if (context.Request.ContentLength is { } contentLength)
            {
                content.Headers.ContentLength = contentLength;
            }

            upstreamRequest.Content = content;
        }

        CopyRequestHeaders(context.Request, upstreamRequest);
        upstreamRequest.Headers.Host = _upstreamBaseUri.Authority;

        HttpResponseMessage upstreamResponse;
        try
        {
            upstreamResponse = await _httpClient.SendAsync(
                upstreamRequest,
                HttpCompletionOption.ResponseHeadersRead,
                context.RequestAborted);
        }
        catch (Exception exception) when (IsTransportFailure(exception))
        {
            return context.RequestAborted.IsCancellationRequested;
        }

        using (upstreamResponse)
        {
            context.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();
            context.Response.StatusCode = (int)upstreamResponse.StatusCode;
            var reasonPhrase = upstreamResponse.ReasonPhrase;
            if (!string.IsNullOrEmpty(reasonPhrase))
            {
                context.Features.Get<IHttpResponseFeature>()?.ReasonPhrase = reasonPhrase;
            }

            CopyResponseHeaders(upstreamResponse, context.Response);

            try
            {
                await context.Response.StartAsync(context.RequestAborted);
                await using var upstreamStream =
                    await upstreamResponse.Content.ReadAsStreamAsync(context.RequestAborted);
                var buffer = ArrayPool<byte>.Shared.Rent(16 * 1024);
                try
                {
                    while (true)
                    {
                        var read = await upstreamStream.ReadAsync(
                            buffer.AsMemory(0, buffer.Length),
                            context.RequestAborted);
                        if (read == 0)
                        {
                            break;
                        }

                        await context.Response.Body.WriteAsync(
                            buffer.AsMemory(0, read),
                            context.RequestAborted);
                        await context.Response.Body.FlushAsync(context.RequestAborted);
                    }
                }
                finally
                {
                    ArrayPool<byte>.Shared.Return(buffer);
                }
            }
            catch (Exception exception) when (IsTransportFailure(exception))
            {
                context.Abort();
            }

            return true;
        }
    }

    private static bool IsTransportFailure(Exception exception)
    {
        return exception is HttpRequestException or
            IOException or
            SocketException or
            OperationCanceledException;
    }

    public void Dispose()
    {
        _httpClient.Dispose();
    }

    private static bool HasRequestBody(HttpContext context)
    {
        if (context.Request.ContentLength is not null)
        {
            return true;
        }

        if (context.Request.Headers.ContainsKey(HeaderNames.TransferEncoding))
        {
            return true;
        }

        return context.Features.Get<IHttpRequestBodyDetectionFeature>()?.CanHaveBody ?? false;
    }

    private static bool IsValidRawTarget(string rawTarget)
    {
        for (var index = 0; index < rawTarget.Length; index++)
        {
            var character = rawTarget[index];
            if (character <= 0x20 || character == 0x7F || character == '#' || character == '\\')
            {
                return false;
            }

            if (character == '%' &&
                (index + 2 >= rawTarget.Length ||
                 !Uri.IsHexDigit(rawTarget[index + 1]) ||
                 !Uri.IsHexDigit(rawTarget[index + 2])))
            {
                return false;
            }
        }

        return true;
    }

    private static bool HasValidPercentEncoding(string value)
    {
        for (var index = 0; index < value.Length; index++)
        {
            if (value[index] == '%' &&
                (index + 2 >= value.Length ||
                 !Uri.IsHexDigit(value[index + 1]) ||
                 !Uri.IsHexDigit(value[index + 2])))
            {
                return false;
            }
        }

        return true;
    }

    private static bool TryDecodePath(string rawPath, out string decodedPath)
    {
        try
        {
            decodedPath = Uri.UnescapeDataString(rawPath);
        }
        catch (UriFormatException)
        {
            decodedPath = string.Empty;
            return false;
        }

        foreach (var character in decodedPath)
        {
            if (character < 0x20 || character == 0x7F || character == '\\')
            {
                return false;
            }
        }

        return true;
    }

    private static bool HasDotSegment(string decodedPath)
    {
        foreach (var segment in decodedPath.Split('/'))
        {
            if (segment is "." or "..")
            {
                return true;
            }
        }

        return false;
    }

    private static void CopyRequestHeaders(HttpRequest request, HttpRequestMessage upstreamRequest)
    {
        var connectionNominated = GetConnectionNominatedHeaders(request.Headers);
        foreach (var header in request.Headers)
        {
            if (IsSkippedRequestHeader(header.Key) ||
                connectionNominated.Contains(header.Key) ||
                header.Value.Count == 0)
            {
                continue;
            }

            var values = header.Value.ToArray();
            if (!upstreamRequest.Headers.TryAddWithoutValidation(header.Key, values))
            {
                upstreamRequest.Content?.Headers.TryAddWithoutValidation(header.Key, values);
            }
        }
    }

    private static void CopyResponseHeaders(HttpResponseMessage upstreamResponse, HttpResponse response)
    {
        var connectionNominated = GetConnectionNominatedHeaders(upstreamResponse.Headers);
        CopyHeaders(upstreamResponse.Headers);
        CopyHeaders(upstreamResponse.Content.Headers);

        void CopyHeaders(System.Net.Http.Headers.HttpHeaders headers)
        {
            foreach (var header in headers)
            {
                if (IsSkippedResponseHeader(header.Key) ||
                    connectionNominated.Contains(header.Key) ||
                    !header.Value.Any())
                {
                    continue;
                }

                var values = header.Value.ToArray();
                if (response.Headers.TryGetValue(header.Key, out var existing))
                {
                    response.Headers[header.Key] = new StringValues(existing.Concat(values).ToArray());
                }
                else
                {
                    response.Headers[header.Key] = new StringValues(values);
                }
            }
        }
    }

    private static bool IsSkippedRequestHeader(string name)
    {
        return name.Equals(HeaderNames.Host, StringComparison.OrdinalIgnoreCase) ||
            name.Equals(HeaderNames.Authorization, StringComparison.OrdinalIgnoreCase) ||
            name.Equals(HeaderNames.ContentLength, StringComparison.OrdinalIgnoreCase) ||
            name.Equals(HeaderNames.Expect, StringComparison.OrdinalIgnoreCase) ||
            HopByHopHeaders.Contains(name);
    }

    private static bool IsSkippedResponseHeader(string name)
    {
        return HopByHopHeaders.Contains(name);
    }

    private static HashSet<string> GetConnectionNominatedHeaders(IHeaderDictionary headers)
    {
        var nominated = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (headers.TryGetValue(HeaderNames.Connection, out var values))
        {
            AddConnectionTokens(values, nominated);
        }

        return nominated;
    }

    private static HashSet<string> GetConnectionNominatedHeaders(System.Net.Http.Headers.HttpHeaders headers)
    {
        var nominated = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (headers.TryGetValues(HeaderNames.Connection, out var values))
        {
            AddConnectionTokens(values, nominated);
        }

        return nominated;
    }

    private static void AddConnectionTokens(IEnumerable<string> values, HashSet<string> nominated)
    {
        foreach (var value in values)
        {
            foreach (var token in value.Split(','))
            {
                var trimmed = token.Trim();
                if (trimmed.Length > 0)
                {
                    nominated.Add(trimmed);
                }
            }
        }
    }
}
