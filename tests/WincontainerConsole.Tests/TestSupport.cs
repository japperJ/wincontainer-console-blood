using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;

namespace WincontainerConsole.Tests;

internal static class TestPaths
{
    public static string RepoRoot { get; } = FindRepoRoot();

    public static string TestTempRoot => Path.Combine(RepoRoot, ".test-tmp");

    public static string AppLauncher { get; } = ResolveAppLauncher();

    public static string NewTempDirectory(string name)
    {
        var directory = Path.Combine(TestTempRoot, $"{name}-{Guid.NewGuid():N}");
        Directory.CreateDirectory(directory);
        return directory;
    }

    public static int GetFreeTcpPort()
    {
        using var listener = new TcpListener(IPAddress.Any, 0);
        listener.Start();
        return ((IPEndPoint)listener.LocalEndpoint).Port;
    }

    public static HttpClient CreateAgentHttpClient(TimeSpan? timeout = null)
    {
        var handler = new HttpClientHandler
        {
            ServerCertificateCustomValidationCallback = HttpClientHandler.DangerousAcceptAnyServerCertificateValidator
        };
        return new HttpClient(handler) { Timeout = timeout ?? TimeSpan.FromSeconds(5) };
    }

    public static X509Certificate2 GetServedCertificate(int port)
    {
        using var tcp = new TcpClient();
        tcp.Connect(IPAddress.Loopback, port);
        using var ssl = new SslStream(
            tcp.GetStream(),
            leaveInnerStreamOpen: false,
            userCertificateValidationCallback: (_, _, _, _) => true);
        ssl.AuthenticateAsClient("localhost");
        var remoteCertificate = ssl.RemoteCertificate ?? throw new InvalidOperationException("No server certificate was presented.");
        return X509CertificateLoader.LoadCertificate(remoteCertificate.GetRawCertData());
    }

    public static string ComputeFullSpkiSha256Hex(X509Certificate2 certificate)
    {
        var hash = SHA256.HashData(certificate.PublicKey.ExportSubjectPublicKeyInfo());
        return Convert.ToHexString(hash);
    }

    public static string FormatShortSpkiFingerprint(string fullSpkiSha256Hex)
    {
        var hash = Convert.FromHexString(fullSpkiSha256Hex);
        var hex = Convert.ToHexString(hash.AsSpan(0, 16));
        var groups = new string[hex.Length / 4];
        for (var i = 0; i < groups.Length; i++)
        {
            groups[i] = hex.Substring(i * 4, 4);
        }

        return string.Join(' ', groups);
    }

    public static bool ContainsSubsequence(byte[] haystack, byte[] needle)
    {
        if (needle.Length == 0 || needle.Length > haystack.Length)
        {
            return false;
        }

        return haystack.AsSpan().IndexOf(needle) >= 0;
    }

    public static void TryDeleteDirectory(string path)
    {
        for (var attempt = 0; attempt < 10; attempt++)
        {
            try
            {
                if (Directory.Exists(path))
                {
                    Directory.Delete(path, recursive: true);
                }

                return;
            }
            catch (IOException)
            {
                Thread.Sleep(100);
            }
            catch (UnauthorizedAccessException)
            {
                Thread.Sleep(100);
            }
        }
    }

    private static string FindRepoRoot()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory is not null)
        {
            if (File.Exists(Path.Combine(directory.FullName, "WincontainerConsole.slnx")))
            {
                return directory.FullName;
            }

            directory = directory.Parent;
        }

        throw new InvalidOperationException($"Could not find WincontainerConsole.slnx above '{AppContext.BaseDirectory}'.");
    }

    private static string ResolveAppLauncher()
    {
        var baseDirectory = new DirectoryInfo(AppContext.BaseDirectory);
        var parts = baseDirectory.FullName
            .Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
            .ToList();
        var binIndex = parts.FindLastIndex(part => string.Equals(part, "bin", StringComparison.OrdinalIgnoreCase));
        if (binIndex < 0 || binIndex + 1 >= parts.Count)
        {
            throw new InvalidOperationException($"Could not determine build configuration from '{AppContext.BaseDirectory}'.");
        }

        var configuration = parts[binIndex + 1];
        var appOutput = Path.Combine(RepoRoot, "src", "WincontainerConsole.App", "bin", configuration, "net10.0-windows");
        var executable = Path.Combine(appOutput, "wincontainer-console-host.exe");
        if (File.Exists(executable))
        {
            return executable;
        }

        var dll = Path.Combine(appOutput, "wincontainer-console-host.dll");
        if (File.Exists(dll))
        {
            return dll;
        }

        throw new FileNotFoundException($"The agent executable was not built at '{executable}'.");
    }
}

internal sealed record CliResult(int ExitCode, string StandardOutput, string StandardError);

internal sealed class AgentProcess : IAsyncDisposable
{
    private readonly Process _process;
    private readonly Task<string> _standardOutput;
    private readonly Task<string> _standardError;

    private AgentProcess(Process process, int port, string stateDirectory)
    {
        _process = process;
        Port = port;
        StateDirectory = stateDirectory;
        _standardOutput = process.StandardOutput.ReadToEndAsync();
        _standardError = process.StandardError.ReadToEndAsync();
    }

    public int Port { get; }

    public string StateDirectory { get; }

    public bool HasExited => _process.HasExited;

    public Task<string> StandardOutput => _standardOutput;

    public Task<string> StandardError => _standardError;

    public static async Task<AgentProcess> StartAsync(
        int port,
        string stateDirectory,
        string? upstream = null,
        IReadOnlyDictionary<string, string?>? environment = null)
    {
        var arguments = new List<string>
        {
            "agent",
            "--state-dir", stateDirectory,
            "--port", port.ToString(System.Globalization.CultureInfo.InvariantCulture)
        };
        if (upstream is not null)
        {
            arguments.Add("--upstream");
            arguments.Add(upstream);
        }

        var process = HostProcess.Start(arguments, environment);
        var agent = new AgentProcess(process, port, stateDirectory);
        try
        {
            await agent.WaitForHealthAsync();
            return agent;
        }
        catch
        {
            await agent.DisposeAsync();
            throw;
        }
    }

    public static async Task<CliResult> RunCliAsync(
        IReadOnlyList<string> arguments,
        IReadOnlyDictionary<string, string?>? environment = null,
        int timeoutMilliseconds = 15_000)
    {
        var process = HostProcess.Start(arguments, environment);
        using (process)
        {
            var stdoutTask = process.StandardOutput.ReadToEndAsync();
            var stderrTask = process.StandardError.ReadToEndAsync();
            using var timeout = new CancellationTokenSource(timeoutMilliseconds);
            try
            {
                await process.WaitForExitAsync(timeout.Token);
            }
            catch (OperationCanceledException)
            {
                try
                {
                    process.Kill(entireProcessTree: true);
                }
                catch (InvalidOperationException)
                {
                }

                throw new TimeoutException($"CLI command timed out after {timeoutMilliseconds} ms: {string.Join(' ', arguments)}");
            }

            return new CliResult(process.ExitCode, await stdoutTask, await stderrTask);
        }
    }

    public async Task<CliResult> WaitForExitAsync(int timeoutMilliseconds = 10_000)
    {
        using var timeout = new CancellationTokenSource(timeoutMilliseconds);
        await _process.WaitForExitAsync(timeout.Token);
        return new CliResult(_process.ExitCode, await _standardOutput, await _standardError);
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

    private async Task WaitForHealthAsync()
    {
        using var client = TestPaths.CreateAgentHttpClient();
        var healthUri = new Uri($"https://127.0.0.1:{Port}/agent/health");
        var deadline = DateTime.UtcNow.AddSeconds(15);
        while (DateTime.UtcNow < deadline)
        {
            if (_process.HasExited)
            {
                var result = await WaitForExitAsync();
                throw new InvalidOperationException(
                    $"Agent exited before becoming healthy (exit {result.ExitCode}).\nstdout:\n{result.StandardOutput}\nstderr:\n{result.StandardError}");
            }

            try
            {
                using var response = await client.GetAsync(healthUri);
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

        throw new TimeoutException($"Agent did not become healthy on port {Port} within 15 seconds.");
    }

}

internal static class HostProcess
{
    public static Process Start(
        IReadOnlyList<string> arguments,
        IReadOnlyDictionary<string, string?>? environment = null)
    {
        var startInfo = new ProcessStartInfo
        {
            FileName = TestPaths.AppLauncher,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
            WorkingDirectory = TestPaths.RepoRoot
        };

        foreach (var argument in arguments)
        {
            startInfo.ArgumentList.Add(argument);
        }

        startInfo.Environment.Remove("WINCONTAINER_AGENT_STATE_DIR");
        startInfo.Environment.Remove("WINCONTAINER_AGENT_PORT");
        startInfo.Environment.Remove("WINCONTAINER_AGENT_UPSTREAM");
        startInfo.Environment.Remove("WINCONTAINER_GATEWAY_STATE_DIR");
        startInfo.Environment.Remove("WINCONTAINER_GATEWAY_PORT");
        startInfo.Environment.Remove("WINCONTAINER_GATEWAY_BIND");

        if (environment is not null)
        {
            foreach (var (name, value) in environment)
            {
                if (value is null)
                {
                    startInfo.Environment.Remove(name);
                }
                else
                {
                    startInfo.Environment[name] = value;
                }
            }
        }

        return Process.Start(startInfo) ?? throw new InvalidOperationException("Failed to start host process.");
    }
}

internal sealed class StubHttpServer : IAsyncDisposable
{
    private readonly TcpListener _listener;
    private readonly CancellationTokenSource _shutdown = new();
    private readonly Task _acceptLoop;
    private int _requestCount;

    private StubHttpServer(TcpListener listener, int statusCode)
    {
        _listener = listener;
        StatusCode = statusCode;
        Port = ((IPEndPoint)listener.LocalEndpoint).Port;
        BaseUri = $"http://127.0.0.1:{Port}";
        _acceptLoop = Task.Run(AcceptLoopAsync);
    }

    public int Port { get; }

    public string BaseUri { get; }

    public int StatusCode { get; }

    public int RequestCount => Volatile.Read(ref _requestCount);

    public static StubHttpServer Start(int statusCode = 404)
    {
        var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        return new StubHttpServer(listener, statusCode);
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

            using (client)
            {
                using var stream = client.GetStream();
                using var reader = new StreamReader(stream, Encoding.ASCII, leaveOpen: true);
                var requestLine = await reader.ReadLineAsync();
                if (requestLine is not null)
                {
                    while (true)
                    {
                        var line = await reader.ReadLineAsync();
                        if (string.IsNullOrEmpty(line))
                        {
                            break;
                        }
                    }
                }

                Interlocked.Increment(ref _requestCount);
                var reason = StatusCode switch
                {
                    200 => "OK",
                    204 => "No Content",
                    404 => "Not Found",
                    _ => "Status"
                };
                var response = $"HTTP/1.1 {StatusCode} {reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
                await stream.WriteAsync(Encoding.ASCII.GetBytes(response));
                await stream.FlushAsync();
            }
        }
    }
}
