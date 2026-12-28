using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;

namespace WincontainerConsole.Tests;

internal sealed record StubUpstreamRequest(
    string Method,
    string RawTarget,
    string Path,
    string Query,
    IReadOnlyDictionary<string, string[]> Headers,
    byte[] Body)
{
    public string? GetHeader(string name)
    {
        return Headers.TryGetValue(name, out var values) ? string.Join(", ", values) : null;
    }

    public bool HasHeader(string name) => Headers.ContainsKey(name);
}

internal sealed class StubResponse
{
    public int StatusCode { get; set; } = 200;

    public string? ReasonPhrase { get; set; }

    public Dictionary<string, List<string>> Headers { get; } = new(StringComparer.OrdinalIgnoreCase);

    public byte[] Body { get; set; } = [];

    public StubResponse AddHeader(string name, string value)
    {
        if (!Headers.TryGetValue(name, out var values))
        {
            values = [];
            Headers[name] = values;
        }

        values.Add(value);
        return this;
    }
}

internal sealed class StubConnection
{
    private readonly NetworkStream _stream;
    private bool _headersSent;
    private bool _streaming;

    public StubConnection(NetworkStream stream)
    {
        _stream = stream;
    }

    public Task SendResponseAsync(
        int statusCode,
        string body,
        string contentType = "text/plain",
        IReadOnlyDictionary<string, string>? headers = null,
        CancellationToken cancellationToken = default)
    {
        return SendResponseAsync(
            new StubResponse
            {
                StatusCode = statusCode,
                Body = Encoding.UTF8.GetBytes(body)
            }.AddHeader("Content-Type", contentType),
            headers,
            cancellationToken);
    }

    public Task SendResponseAsync(
        StubResponse response,
        IReadOnlyDictionary<string, string>? extraHeaders = null,
        CancellationToken cancellationToken = default)
    {
        if (_headersSent)
        {
            throw new InvalidOperationException("Response headers were already sent.");
        }

        _headersSent = true;
        var builder = new StringBuilder();
        builder.Append("HTTP/1.1 ")
            .Append(response.StatusCode)
            .Append(' ')
            .Append(response.ReasonPhrase ?? ReasonPhrase(response.StatusCode))
            .Append("\r\n");

        foreach (var header in response.Headers)
        {
            foreach (var value in header.Value)
            {
                builder.Append(header.Key).Append(": ").Append(value).Append("\r\n");
            }
        }

        if (extraHeaders is not null)
        {
            foreach (var header in extraHeaders)
            {
                builder.Append(header.Key).Append(": ").Append(header.Value).Append("\r\n");
            }
        }

        if (!response.Headers.ContainsKey("Connection"))
        {
            builder.Append("Connection: close\r\n");
        }

        if (!response.Headers.ContainsKey("Content-Length") &&
            response.StatusCode is not (204 or 304))
        {
            builder.Append("Content-Length: ").Append(response.Body.Length).Append("\r\n");
        }

        builder.Append("\r\n");
        var headerBytes = Encoding.ASCII.GetBytes(builder.ToString());
        return WriteAllAsync(headerBytes, response.Body, cancellationToken);
    }

    public async Task StartChunkedResponseAsync(
        int statusCode,
        IReadOnlyDictionary<string, string>? headers = null,
        CancellationToken cancellationToken = default)
    {
        if (_headersSent)
        {
            throw new InvalidOperationException("Response headers were already sent.");
        }

        _headersSent = true;
        _streaming = true;
        var builder = new StringBuilder();
        builder.Append("HTTP/1.1 ")
            .Append(statusCode)
            .Append(' ')
            .Append(ReasonPhrase(statusCode))
            .Append("\r\n");
        if (headers is not null)
        {
            foreach (var header in headers)
            {
                builder.Append(header.Key).Append(": ").Append(header.Value).Append("\r\n");
            }
        }

        builder.Append("Transfer-Encoding: chunked\r\n");
        builder.Append("Connection: close\r\n");
        builder.Append("\r\n");
        await _stream.WriteAsync(Encoding.ASCII.GetBytes(builder.ToString()), cancellationToken);
        await _stream.FlushAsync(cancellationToken);
    }

    public async Task WriteChunkAsync(string text, CancellationToken cancellationToken = default)
    {
        await WriteChunkAsync(Encoding.UTF8.GetBytes(text), cancellationToken);
    }

    public async Task WriteChunkAsync(byte[] bytes, CancellationToken cancellationToken = default)
    {
        if (!_streaming)
        {
            throw new InvalidOperationException("Chunked response has not been started.");
        }

        if (bytes.Length == 0)
        {
            return;
        }

        var prefix = Encoding.ASCII.GetBytes($"{bytes.Length:X}\r\n");
        var suffix = "\r\n"u8.ToArray();
        await _stream.WriteAsync(prefix, cancellationToken);
        await _stream.WriteAsync(bytes, cancellationToken);
        await _stream.WriteAsync(suffix, cancellationToken);
        await _stream.FlushAsync(cancellationToken);
    }

    public async Task EndChunkedResponseAsync(CancellationToken cancellationToken = default)
    {
        if (!_streaming)
        {
            throw new InvalidOperationException("Chunked response has not been started.");
        }

        await _stream.WriteAsync("0\r\n\r\n"u8.ToArray(), cancellationToken);
        await _stream.FlushAsync(cancellationToken);
    }

    private async Task WriteAllAsync(byte[] headerBytes, byte[] body, CancellationToken cancellationToken)
    {
        await _stream.WriteAsync(headerBytes, cancellationToken);
        if (body.Length > 0)
        {
            await _stream.WriteAsync(body, cancellationToken);
        }

        await _stream.FlushAsync(cancellationToken);
    }

    private static string ReasonPhrase(int statusCode)
    {
        return statusCode switch
        {
            200 => "OK",
            201 => "Created",
            202 => "Accepted",
            204 => "No Content",
            400 => "Bad Request",
            401 => "Unauthorized",
            404 => "Not Found",
            409 => "Conflict",
            500 => "Internal Server Error",
            502 => "Bad Gateway",
            503 => "Service Unavailable",
            _ => "Status"
        };
    }
}

internal sealed class StubUpstreamServer : IAsyncDisposable
{
    private readonly TcpListener _listener;
    private readonly Func<StubUpstreamRequest, StubConnection, Task> _handler;
    private readonly CancellationTokenSource _shutdown = new();
    private readonly Task _acceptLoop;
    private readonly ConcurrentQueue<StubUpstreamRequest> _requests = new();
    private readonly ConcurrentDictionary<TcpClient, byte> _clients = new();
    private readonly ConcurrentQueue<Exception> _errors = new();

    private StubUpstreamServer(TcpListener listener, Func<StubUpstreamRequest, StubConnection, Task> handler)
    {
        _listener = listener;
        _handler = handler;
        Port = ((IPEndPoint)listener.LocalEndpoint).Port;
        BaseUri = $"http://127.0.0.1:{Port}";
        _acceptLoop = Task.Run(AcceptLoopAsync);
    }

    public int Port { get; }

    public string BaseUri { get; }

    public IReadOnlyList<StubUpstreamRequest> Requests => _requests.ToArray();

    public IReadOnlyList<Exception> Errors => _errors.ToArray();

    public static StubUpstreamServer Start(Func<StubUpstreamRequest, StubConnection, Task> handler)
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        return new StubUpstreamServer(listener, handler);
    }

    public static StubUpstreamServer Start(Func<StubUpstreamRequest, StubResponse> handler)
    {
        return Start((request, connection) => connection.SendResponseAsync(handler(request)));
    }

    public async ValueTask DisposeAsync()
    {
        _shutdown.Cancel();
        _listener.Stop();
        foreach (var client in _clients.Keys)
        {
            try
            {
                client.Dispose();
            }
            catch (Exception exception) when (exception is IOException or SocketException or ObjectDisposedException)
            {
            }
        }

        try
        {
            await _acceptLoop;
        }
        catch (OperationCanceledException)
        {
        }
        catch (ObjectDisposedException)
        {
        }
        catch (SocketException)
        {
        }

        _shutdown.Dispose();
    }

    private async Task AcceptLoopAsync()
    {
        while (!_shutdown.IsCancellationRequested)
        {
            TcpClient client;
            try
            {
                client = await _listener.AcceptTcpClientAsync(_shutdown.Token);
            }
            catch (OperationCanceledException)
            {
                return;
            }
            catch (ObjectDisposedException)
            {
                return;
            }
            catch (SocketException) when (_shutdown.IsCancellationRequested)
            {
                return;
            }

            _clients[client] = 0;
            _ = Task.Run(() => HandleClientAsync(client));
        }
    }

    private async Task HandleClientAsync(TcpClient client)
    {
        try
        {
            using (client)
            await using (var stream = client.GetStream())
            {
                var request = await ReadRequestAsync(stream, _shutdown.Token);
                if (request is null)
                {
                    return;
                }

                _requests.Enqueue(request);
                var connection = new StubConnection(stream);
                await _handler(request, connection);
            }
        }
        catch (Exception exception) when (
            exception is OperationCanceledException or IOException or SocketException or ObjectDisposedException)
        {
        }
        catch (Exception exception)
        {
            _errors.Enqueue(exception);
        }
        finally
        {
            _clients.TryRemove(client, out _);
        }
    }

    private static async Task<StubUpstreamRequest?> ReadRequestAsync(NetworkStream stream, CancellationToken cancellationToken)
    {
        var requestLine = await ReadLineAsync(stream, cancellationToken);
        if (string.IsNullOrEmpty(requestLine))
        {
            return null;
        }

        var firstSpace = requestLine.IndexOf(' ');
        var lastSpace = requestLine.LastIndexOf(' ');
        if (firstSpace <= 0 || lastSpace <= firstSpace)
        {
            throw new InvalidDataException($"Malformed request line '{requestLine}'.");
        }

        var method = requestLine[..firstSpace];
        var rawTarget = requestLine[(firstSpace + 1)..lastSpace];

        var headers = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
        while (true)
        {
            var line = await ReadLineAsync(stream, cancellationToken);
            if (string.IsNullOrEmpty(line))
            {
                break;
            }

            var colon = line.IndexOf(':');
            if (colon <= 0)
            {
                throw new InvalidDataException($"Malformed header line '{line}'.");
            }

            var name = line[..colon].Trim();
            var value = line[(colon + 1)..].Trim();
            if (!headers.TryGetValue(name, out var values))
            {
                values = [];
                headers[name] = values;
            }

            values.Add(value);
        }

        var body = await ReadBodyAsync(stream, headers, cancellationToken);
        var queryIndex = rawTarget.IndexOf('?');
        var path = queryIndex < 0 ? rawTarget : rawTarget[..queryIndex];
        var query = queryIndex < 0 ? string.Empty : rawTarget[(queryIndex + 1)..];
        var immutableHeaders = headers.ToDictionary(
            pair => pair.Key,
            pair => pair.Value.ToArray(),
            StringComparer.OrdinalIgnoreCase);
        return new StubUpstreamRequest(method, rawTarget, path, query, immutableHeaders, body);
    }

    private static async Task<byte[]> ReadBodyAsync(
        NetworkStream stream,
        Dictionary<string, List<string>> headers,
        CancellationToken cancellationToken)
    {
        if (headers.TryGetValue("Transfer-Encoding", out var transferEncodings) &&
            transferEncodings.Any(value => value.Contains("chunked", StringComparison.OrdinalIgnoreCase)))
        {
            using var body = new MemoryStream();
            while (true)
            {
                var sizeLine = await ReadLineAsync(stream, cancellationToken)
                    ?? throw new EndOfStreamException("Unexpected end of chunked request body.");
                var extensionIndex = sizeLine.IndexOf(';');
                var sizeText = extensionIndex < 0 ? sizeLine : sizeLine[..extensionIndex];
                var size = Convert.ToInt32(sizeText.Trim(), 16);
                if (size == 0)
                {
                    while (true)
                    {
                        var trailer = await ReadLineAsync(stream, cancellationToken);
                        if (string.IsNullOrEmpty(trailer))
                        {
                            break;
                        }
                    }

                    return body.ToArray();
                }

                var chunk = new byte[size];
                await stream.ReadExactlyAsync(chunk, cancellationToken);
                body.Write(chunk);
                var lineEnd = new byte[2];
                await stream.ReadExactlyAsync(lineEnd, cancellationToken);
                if (lineEnd[0] != '\r' || lineEnd[1] != '\n')
                {
                    throw new InvalidDataException("Chunked request body chunk was not terminated with CRLF.");
                }
            }
        }

        if (headers.TryGetValue("Content-Length", out var contentLengths) && contentLengths.Count > 0)
        {
            var length = int.Parse(contentLengths[0], System.Globalization.CultureInfo.InvariantCulture);
            if (length == 0)
            {
                return [];
            }

            var body = new byte[length];
            await stream.ReadExactlyAsync(body, cancellationToken);
            return body;
        }

        return [];
    }

    private static async Task<string?> ReadLineAsync(NetworkStream stream, CancellationToken cancellationToken)
    {
        var bytes = new List<byte>(64);
        var single = new byte[1];
        while (true)
        {
            var read = await stream.ReadAsync(single.AsMemory(0, 1), cancellationToken);
            if (read == 0)
            {
                return bytes.Count == 0 ? null : Encoding.ASCII.GetString(bytes.ToArray());
            }

            var value = single[0];
            if (value == (byte)'\n')
            {
                if (bytes.Count > 0 && bytes[^1] == (byte)'\r')
                {
                    bytes.RemoveAt(bytes.Count - 1);
                }

                return Encoding.ASCII.GetString(bytes.ToArray());
            }

            bytes.Add(value);
            if (bytes.Count > 64 * 1024)
            {
                throw new InvalidDataException("HTTP header line exceeded 64 KiB.");
            }
        }
    }
}
