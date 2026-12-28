using System.Net;
using System.Net.Http;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Net.Http.Headers;

namespace WincontainerConsole.Agent;

internal sealed class AgentProxy : IDisposable
{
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
        if (string.IsNullOrEmpty(rawTarget) || !ReverseProxyUtility.IsValidRawTarget(rawTarget))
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
        if (ReverseProxyUtility.HasRequestBody(context))
        {
            var content = new StreamContent(context.Request.Body);
            if (context.Request.ContentLength is { } contentLength)
            {
                content.Headers.ContentLength = contentLength;
            }

            upstreamRequest.Content = content;
        }

        ReverseProxyUtility.CopyRequestHeaders(context.Request, upstreamRequest);
        upstreamRequest.Headers.Host = _upstreamBaseUri.Authority;

        HttpResponseMessage upstreamResponse;
        try
        {
            upstreamResponse = await _httpClient.SendAsync(
                upstreamRequest,
                HttpCompletionOption.ResponseHeadersRead,
                context.RequestAborted);
        }
        catch (Exception exception) when (ReverseProxyUtility.IsTransportFailure(exception))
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

            ReverseProxyUtility.CopyResponseHeaders(upstreamResponse, context.Response);

            try
            {
                await context.Response.StartAsync(context.RequestAborted);
                await using var upstreamStream =
                    await upstreamResponse.Content.ReadAsStreamAsync(context.RequestAborted);
                await ReverseProxyUtility.CopyResponseBodyAsync(
                    upstreamStream,
                    context.Response.Body,
                    context.RequestAborted);
            }
            catch (Exception exception) when (ReverseProxyUtility.IsTransportFailure(exception))
            {
                context.Abort();
            }

            return true;
        }
    }

    public void Dispose()
    {
        _httpClient.Dispose();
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

}
