using System.Buffers;
using System.Net.Http;
using System.Net.Sockets;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.Extensions.Primitives;
using Microsoft.Net.Http.Headers;

namespace WincontainerConsole;

internal static class ReverseProxyUtility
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

    public static bool HasRequestBody(HttpContext context)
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

    public static bool IsTransportFailure(Exception exception)
    {
        return exception is HttpRequestException or
            IOException or
            SocketException or
            OperationCanceledException;
    }

    public static bool IsValidRawTarget(string rawTarget)
    {
        if (rawTarget.Length == 0 || rawTarget[0] != '/' || (rawTarget.Length > 1 && rawTarget[1] == '/'))
        {
            return false;
        }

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

    public static void CopyRequestHeaders(HttpRequest request, HttpRequestMessage upstreamRequest)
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

    public static void CopyResponseHeaders(HttpResponseMessage upstreamResponse, HttpResponse response)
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

    public static async Task CopyResponseBodyAsync(
        Stream source,
        Stream destination,
        CancellationToken cancellationToken)
    {
        var buffer = ArrayPool<byte>.Shared.Rent(16 * 1024);
        try
        {
            while (true)
            {
                var read = await source.ReadAsync(
                    buffer.AsMemory(0, buffer.Length),
                    cancellationToken);
                if (read == 0)
                {
                    break;
                }

                await destination.WriteAsync(
                    buffer.AsMemory(0, read),
                    cancellationToken);
                await destination.FlushAsync(cancellationToken);
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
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
