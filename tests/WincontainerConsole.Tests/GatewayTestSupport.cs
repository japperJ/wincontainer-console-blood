using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using Xunit;

namespace WincontainerConsole.Tests;

internal sealed class GatewayProcess : IAsyncDisposable
{
    private readonly Process _process;
    private readonly Task<string> _standardOutput;
    private readonly Task<string> _standardError;

    private GatewayProcess(Process process, int port, string stateDirectory)
    {
        _process = process;
        Port = port;
        StateDirectory = stateDirectory;
        _standardOutput = process.StandardOutput.ReadToEndAsync();
        _standardError = process.StandardError.ReadToEndAsync();
    }

    public int Port { get; }

    public string StateDirectory { get; }

    public Task<string> StandardOutput => _standardOutput;

    public Task<string> StandardError => _standardError;

    public static async Task<GatewayProcess> StartAsync(
        int? port,
        string stateDirectory,
        string? bind = null,
        IReadOnlyDictionary<string, string?>? environment = null)
    {
        var effectivePort = port ?? 5444;
        var arguments = new List<string> { "gateway", "--state-dir", stateDirectory };
        if (port.HasValue)
        {
            arguments.Add("--port");
            arguments.Add(port.Value.ToString(System.Globalization.CultureInfo.InvariantCulture));
        }

        if (bind is not null)
        {
            arguments.Add("--bind");
            arguments.Add(bind);
        }

        var process = HostProcess.Start(arguments, environment);
        var gateway = new GatewayProcess(process, effectivePort, stateDirectory);
        try
        {
            await gateway.WaitForReadyAsync();
            return gateway;
        }
        catch
        {
            await gateway.DisposeAsync();
            throw;
        }
    }

    public async Task<CliResult> WaitForExitAsync(int timeoutMilliseconds = 10_000)
    {
        using var timeout = new CancellationTokenSource(timeoutMilliseconds);
        await _process.WaitForExitAsync(timeout.Token);
        return new CliResult(_process.ExitCode, await _standardOutput, await _standardError);
    }

    public async Task<CliResult> StopAsync(int timeoutMilliseconds = 10_000)
    {
        try
        {
            if (!_process.HasExited)
            {
                _process.Kill(entireProcessTree: true);
            }
        }
        catch (InvalidOperationException)
        {
        }

        using var timeout = new CancellationTokenSource(timeoutMilliseconds);
        await _process.WaitForExitAsync(timeout.Token);
        var standardOutput = await _standardOutput.WaitAsync(timeout.Token);
        var standardError = await _standardError.WaitAsync(timeout.Token);
        return new CliResult(_process.ExitCode, standardOutput, standardError);
    }

    public async ValueTask DisposeAsync()
    {
        try
        {
            if (!_process.HasExited)
            {
                _process.Kill(entireProcessTree: true);
            }

            using var timeout = new CancellationTokenSource(5_000);
            await _process.WaitForExitAsync(timeout.Token);
        }
        catch (InvalidOperationException)
        {
        }
        catch (OperationCanceledException)
        {
        }
        finally
        {
            _process.Dispose();
        }
    }

    private async Task WaitForReadyAsync()
    {
        using var client = new HttpClient { Timeout = TimeSpan.FromSeconds(2) };
        var uri = new Uri($"http://127.0.0.1:{Port}/api/devices");
        var deadline = DateTime.UtcNow.AddSeconds(15);
        while (DateTime.UtcNow < deadline)
        {
            if (_process.HasExited)
            {
                var result = await WaitForExitAsync();
                throw new InvalidOperationException(
                    $"Gateway exited before becoming ready (exit {result.ExitCode}).\nstdout:\n{result.StandardOutput}\nstderr:\n{result.StandardError}");
            }

            try
            {
                using var response = await client.GetAsync(uri);
                if (response.IsSuccessStatusCode)
                {
                    return;
                }
            }
            catch (HttpRequestException)
            {
            }
            catch (TaskCanceledException)
            {
            }

            await Task.Delay(100);
        }

        throw new TimeoutException($"Gateway did not become ready on port {Port} within 15 seconds.");
    }
}

internal sealed record GatewayResponse(HttpStatusCode StatusCode, string RawBody)
{
    public JsonElement Json()
    {
        using var document = JsonDocument.Parse(RawBody);
        return document.RootElement.Clone();
    }
}

internal sealed class GatewayClient : IDisposable
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private readonly HttpClient _http;

    public GatewayClient(int port)
    {
        _http = new HttpClient
        {
            BaseAddress = new Uri($"http://127.0.0.1:{port}"),
            Timeout = TimeSpan.FromSeconds(20)
        };
    }

    public Task<GatewayResponse> GetAsync(string path) => SendAsync(HttpMethod.Get, path, null);

    public Task<GatewayResponse> PostAsync(string path, object? body) => SendAsync(HttpMethod.Post, path, body);

    public Task<GatewayResponse> PutAsync(string path, object? body) => SendAsync(HttpMethod.Put, path, body);

    public Task<GatewayResponse> DeleteAsync(string path) => SendAsync(HttpMethod.Delete, path, null);

    public async Task<GatewayResponse> SendAsync(HttpRequestMessage request)
    {
        using var response = await _http.SendAsync(request);
        var text = await response.Content.ReadAsStringAsync();
        return new GatewayResponse(response.StatusCode, text);
    }

    public Task<HttpResponseMessage> SendStreamingAsync(
        HttpRequestMessage request,
        CancellationToken cancellationToken = default)
    {
        return _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancellationToken);
    }

    public void Dispose() => _http.Dispose();

    private async Task<GatewayResponse> SendAsync(HttpMethod method, string path, object? body)
    {
        using var request = new HttpRequestMessage(method, path);
        if (body is not null)
        {
            var json = body as string ?? JsonSerializer.Serialize(body, JsonOptions);
            request.Content = new StringContent(json, Encoding.UTF8, "application/json");
        }

        using var response = await _http.SendAsync(request);
        var text = await response.Content.ReadAsStringAsync();
        return new GatewayResponse(response.StatusCode, text);
    }
}

internal static class TestCertificates
{
    public static X509Certificate2 CreateServerCertificate(string commonName = "Wincontainer Companion Agent")
    {
        using var rsa = RSA.Create(2048);
        var request = new CertificateRequest(
            "CN=" + commonName,
            rsa,
            HashAlgorithmName.SHA256,
            RSASignaturePadding.Pkcs1);
        request.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, true));
        request.CertificateExtensions.Add(new X509KeyUsageExtension(
            X509KeyUsageFlags.DigitalSignature | X509KeyUsageFlags.KeyEncipherment,
            critical: true));
        request.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
            new OidCollection { new Oid("1.3.6.1.5.5.7.3.1") },
            critical: false));
        var alternativeNames = new SubjectAlternativeNameBuilder();
        alternativeNames.AddDnsName("localhost");
        alternativeNames.AddIpAddress(IPAddress.Loopback);
        request.CertificateExtensions.Add(alternativeNames.Build());

        var now = DateTimeOffset.UtcNow;
        using var issued = request.CreateSelfSigned(now.AddMinutes(-5), now.AddDays(30));
        var password = "test-certificate";
        var pfx = issued.Export(X509ContentType.Pkcs12, password);
        return X509CertificateLoader.LoadPkcs12(
            pfx,
            password,
            X509KeyStorageFlags.UserKeySet | X509KeyStorageFlags.Exportable);
    }
}

internal sealed record StubRequest(string Method, string Path, IReadOnlyDictionary<string, string> Headers, string Body)
{
    public string? Authorization => Headers.TryGetValue("Authorization", out var value) ? value : null;
}

internal sealed class StubCompanionServer : IAsyncDisposable
{
    private readonly TcpListener _listener;
    private readonly CancellationTokenSource _shutdown = new();
    private readonly Task _acceptLoop;
    private readonly ConcurrentQueue<StubRequest> _requests = new();
    private readonly List<Task> _connections = [];
    private readonly object _certificateLock = new();
    private readonly List<X509Certificate2> _certificates = [];
    private X509Certificate2 _certificate;

    public StubCompanionServer(X509Certificate2? certificate = null)
    {
        if (certificate is null)
        {
            _certificate = TestCertificates.CreateServerCertificate();
            _certificates.Add(_certificate);
        }
        else
        {
            _certificate = certificate;
        }

        _listener = new TcpListener(IPAddress.Loopback, 0);
        _listener.Start();
        Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
        BaseUri = $"https://127.0.0.1:{Port}";
        _acceptLoop = Task.Run(AcceptLoopAsync);
    }

    public int Port { get; }

    public void StopListening() => _listener.Stop();

    public string BaseUri { get; }

    public string ProtocolVersion { get; set; } = "1";

    public string PairProtocolVersion { get; set; } = "1";

    public Guid DeviceId { get; set; } = Guid.NewGuid();

    public string DeviceToken { get; set; } = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));

    public int PairStatusCode { get; set; } = 200;

    public string PairErrorCode { get; set; } = "pairing-failed";

    public string PairErrorMessage { get; set; } = "Pairing failed.";

    public int ApiHealthStatusCode { get; set; } = 200;

    public bool ApiHealthOk { get; set; } = true;

    public string ApiHealthErrorCode { get; set; } = "upstream-unavailable";

    public string ApiHealthErrorMessage { get; set; } = "The Wincontainer upstream is not reachable.";

    public string WslcVersion { get; set; } = "1.2.3-test";

    public string? AppVersion { get; set; } = "WinContainers WSLC";

    public string? AgentVersion { get; set; } = ConsoleBuildInfo.Version;

    public int ContainersStatusCode { get; set; } = 200;

    public int ContainerCount { get; set; }

    public bool RequireToken { get; set; } = true;

    public int DelayMilliseconds { get; set; }

    public bool Hang { get; set; }

    public Func<StubRequest, StubReply>? Responder { get; set; }

    public Func<StubRequest, Stream, CancellationToken, Task>? Streamer { get; set; }

    public X509Certificate2 CurrentCertificate
    {
        get
        {
            lock (_certificateLock)
            {
                return _certificate;
            }
        }
    }

    public string Fingerprint => TestPaths.FormatShortSpkiFingerprint(FullSpki);

    public string FullSpki => TestPaths.ComputeFullSpkiSha256Hex(CurrentCertificate);

    public IReadOnlyList<StubRequest> Requests => _requests.ToArray();

    public static StubCompanionServer Start(X509Certificate2? certificate = null) => new(certificate);

    public X509Certificate2 RotateCertificate()
    {
        var replacement = TestCertificates.CreateServerCertificate();
        lock (_certificateLock)
        {
            _certificate = replacement;
            _certificates.Add(replacement);
        }

        return replacement;
    }

    public async ValueTask DisposeAsync()
    {
        _shutdown.Cancel();
        _listener.Stop();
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

        Task[] connections;
        lock (_connections)
        {
            connections = _connections.ToArray();
        }

        try
        {
            await Task.WhenAll(connections).WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch
        {
        }

        foreach (var certificate in _certificates)
        {
            certificate.Dispose();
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

            var task = HandleClientAsync(client);
            lock (_connections)
            {
                _connections.Add(task);
            }
        }
    }

    private async Task HandleClientAsync(TcpClient client)
    {
        using (client)
        {
            try
            {
                X509Certificate2 certificate;
                lock (_certificateLock)
                {
                    certificate = _certificate;
                }

                using var stream = new SslStream(client.GetStream(), leaveInnerStreamOpen: false);
                await stream.AuthenticateAsServerAsync(
                    new SslServerAuthenticationOptions
                    {
                        ServerCertificate = certificate,
                        ClientCertificateRequired = false,
                        EnabledSslProtocols = SslProtocols.Tls12 | SslProtocols.Tls13
                    },
                    _shutdown.Token);

                var request = await ReadRequestAsync(stream, _shutdown.Token);
                if (request is null)
                {
                    return;
                }

                _requests.Enqueue(request);

                if (Hang)
                {
                    await Task.Delay(Timeout.Infinite, _shutdown.Token);
                    return;
                }

                if (DelayMilliseconds > 0)
                {
                    await Task.Delay(DelayMilliseconds, _shutdown.Token);
                }

                if (Streamer is not null)
                {
                    await Streamer(request, stream, _shutdown.Token);
                    return;
                }

                if (Responder is not null)
                {
                    await WriteReplyAsync(stream, Responder(request), _shutdown.Token);
                    return;
                }

                var (status, body) = Handle(request);
                await WriteResponseAsync(stream, status, body, _shutdown.Token);
            }
            catch (OperationCanceledException)
            {
            }
            catch (IOException)
            {
            }
            catch (AuthenticationException)
            {
            }
            catch (SocketException)
            {
            }
            catch (ObjectDisposedException)
            {
            }
        }
    }

    private (int Status, string Body) Handle(StubRequest request)
    {
        var path = request.Path.Split('?', 2)[0];
        if (request.Method == "GET" && path == "/agent/health")
        {
            var health = new Dictionary<string, object?>
            {
                ["product"] = "Wincontainer Companion Agent",
                ["protocolVersion"] = ProtocolVersion
            };
            if (AgentVersion is not null)
            {
                health["version"] = AgentVersion;
            }

            return (200, JsonSerializer.Serialize(health));
        }

        if (request.Method == "POST" && path == "/agent/pair")
        {
            if (PairStatusCode != 200)
            {
                return (PairStatusCode, JsonSerializer.Serialize(new
                {
                    error = PairErrorMessage,
                    code = PairErrorCode
                }));
            }

            return (200, JsonSerializer.Serialize(new
            {
                deviceId = DeviceId,
                deviceToken = DeviceToken,
                protocolVersion = PairProtocolVersion
            }));
        }

        if (path.StartsWith("/api/", StringComparison.Ordinal) || path == "/api")
        {
            if (RequireToken && !string.Equals(request.Authorization, $"Bearer {DeviceToken}", StringComparison.Ordinal))
            {
                return (401, JsonSerializer.Serialize(new
                {
                    error = "Authentication is required.",
                    code = "unauthorized"
                }));
            }

            if (path == "/api/health")
            {
                if (ApiHealthStatusCode != 200)
                {
                    return (ApiHealthStatusCode, JsonSerializer.Serialize(new
                    {
                        error = ApiHealthErrorMessage,
                        code = ApiHealthErrorCode
                    }));
                }

                var apiHealth = new Dictionary<string, object?>
                {
                    ["ok"] = ApiHealthOk,
                    ["wslcAvailable"] = true,
                    ["wslcVersion"] = WslcVersion
                };
                if (AppVersion is not null)
                {
                    apiHealth["appVersion"] = AppVersion;
                }

                return (200, JsonSerializer.Serialize(apiHealth));
            }

            if (path == "/api/containers")
            {
                if (ContainersStatusCode != 200)
                {
                    return (ContainersStatusCode, JsonSerializer.Serialize(new
                    {
                        error = "The Wincontainer upstream is not reachable.",
                        code = "upstream-unavailable"
                    }));
                }

                var items = Enumerable.Range(0, ContainerCount)
                    .Select(index => JsonSerializer.Serialize(new { ID = $"container-{index}", Image = "test-image" }));
                return (200, JsonSerializer.Serialize(new { output = "[" + string.Join(',', items) + "]" }));
            }
        }

        return (404, JsonSerializer.Serialize(new
        {
            error = "Not found.",
            code = "not-found"
        }));
    }

    private static async Task<StubRequest?> ReadRequestAsync(Stream stream, CancellationToken cancellationToken)
    {
        var buffer = new List<byte>();
        var chunk = new byte[4096];
        var headerEnd = -1;
        while (headerEnd < 0)
        {
            var read = await stream.ReadAsync(chunk, cancellationToken);
            if (read == 0)
            {
                return null;
            }

            for (var index = 0; index < read; index++)
            {
                buffer.Add(chunk[index]);
            }

            headerEnd = FindHeaderEnd(buffer);
            if (buffer.Count > 64 * 1024)
            {
                throw new IOException("Request headers too large.");
            }
        }

        var headerText = Encoding.Latin1.GetString(buffer.GetRange(0, headerEnd).ToArray());
        var lines = headerText.Split("\r\n");
        var requestLine = lines[0].Split(' ');
        if (requestLine.Length < 2)
        {
            return null;
        }

        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        for (var index = 1; index < lines.Length; index++)
        {
            var separator = lines[index].IndexOf(':');
            if (separator > 0)
            {
                headers[lines[index][..separator].Trim()] = lines[index][(separator + 1)..].Trim();
            }
        }

        var contentLength = headers.TryGetValue("Content-Length", out var lengthText) && int.TryParse(lengthText, out var length)
            ? length
            : 0;
        var bodyStart = headerEnd + 4;
        var bodyBytes = buffer.GetRange(bodyStart, buffer.Count - bodyStart);
        while (bodyBytes.Count < contentLength)
        {
            var read = await stream.ReadAsync(chunk, cancellationToken);
            if (read == 0)
            {
                break;
            }

            for (var index = 0; index < read; index++)
            {
                bodyBytes.Add(chunk[index]);
            }
        }

        var body = Encoding.UTF8.GetString(bodyBytes.GetRange(0, Math.Min(contentLength, bodyBytes.Count)).ToArray());
        return new StubRequest(requestLine[0], requestLine[1], headers, body);
    }

    private static int FindHeaderEnd(List<byte> buffer)
    {
        for (var index = 0; index <= buffer.Count - 4; index++)
        {
            if (buffer[index] == 13 && buffer[index + 1] == 10 && buffer[index + 2] == 13 && buffer[index + 3] == 10)
            {
                return index;
            }
        }

        return -1;
    }

    internal static async Task StartChunkedResponseAsync(
        Stream stream,
        int status,
        IReadOnlyDictionary<string, string> headers,
        CancellationToken cancellationToken)
    {
        var builder = new StringBuilder()
            .Append($"HTTP/1.1 {status} {ReasonPhrase(status)}\r\n");
        foreach (var (name, value) in headers)
        {
            if (name.Equals("Content-Length", StringComparison.OrdinalIgnoreCase) ||
                name.Equals("Connection", StringComparison.OrdinalIgnoreCase) ||
                name.Equals("Transfer-Encoding", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            builder.Append($"{name}: {value}\r\n");
        }

        builder.Append("Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n");
        await stream.WriteAsync(Encoding.ASCII.GetBytes(builder.ToString()), cancellationToken);
        await stream.FlushAsync(cancellationToken);
    }

    internal static async Task WriteChunkAsync(Stream stream, string text, CancellationToken cancellationToken)
    {
        var bytes = Encoding.UTF8.GetBytes(text);
        await stream.WriteAsync(Encoding.ASCII.GetBytes($"{bytes.Length:x}\r\n"), cancellationToken);
        await stream.WriteAsync(bytes, cancellationToken);
        await stream.WriteAsync("\r\n"u8.ToArray(), cancellationToken);
        await stream.FlushAsync(cancellationToken);
    }

    internal static async Task EndChunkedResponseAsync(Stream stream, CancellationToken cancellationToken)
    {
        await stream.WriteAsync("0\r\n\r\n"u8.ToArray(), cancellationToken);
        await stream.FlushAsync(cancellationToken);
    }

    internal static async Task WriteReplyAsync(Stream stream, StubReply reply, CancellationToken cancellationToken)
    {
        var bodyBytes = Encoding.UTF8.GetBytes(reply.Body);
        var builder = new StringBuilder()
            .Append($"HTTP/1.1 {reply.StatusCode} {ReasonPhrase(reply.StatusCode)}\r\n");
        var hasContentType = false;
        if (reply.Headers is not null)
        {
            foreach (var (name, value) in reply.Headers)
            {
                if (name.Equals("Content-Type", StringComparison.OrdinalIgnoreCase))
                {
                    hasContentType = true;
                }

                if (name.Equals("Content-Length", StringComparison.OrdinalIgnoreCase) ||
                    name.Equals("Connection", StringComparison.OrdinalIgnoreCase) ||
                    name.Equals("Transfer-Encoding", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                builder.Append($"{name}: {value}\r\n");
            }
        }

        if (!hasContentType && reply.ContentType is not null)
        {
            builder.Append($"Content-Type: {reply.ContentType}\r\n");
        }

        builder.Append($"Content-Length: {bodyBytes.Length}\r\nConnection: close\r\n\r\n");
        await stream.WriteAsync(Encoding.ASCII.GetBytes(builder.ToString()), cancellationToken);
        await stream.WriteAsync(bodyBytes, cancellationToken);
        await stream.FlushAsync(cancellationToken);
    }

    private static Task WriteResponseAsync(Stream stream, int status, string body, CancellationToken cancellationToken) =>
        WriteReplyAsync(stream, new StubReply(status, body), cancellationToken);

    private static string ReasonPhrase(int status) => status switch
    {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        207 => "Multi-Status",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        409 => "Conflict",
        410 => "Gone",
        422 => "Unprocessable Content",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Status"
    };
}

internal sealed record StubReply(
    int StatusCode,
    string Body,
    string? ContentType = "application/json",
    IReadOnlyDictionary<string, string>? Headers = null);
