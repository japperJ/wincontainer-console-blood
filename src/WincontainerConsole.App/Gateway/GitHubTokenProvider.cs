using System.Diagnostics;

namespace WincontainerConsole.Gateway;

internal sealed record GitHubCliTokenResult(int ExitCode, string? StandardOutput);

internal interface IGitHubCliTokenRunner
{
    Task<GitHubCliTokenResult?> RunAsync(CancellationToken cancellationToken);
}

internal sealed class SystemGitHubCliTokenRunner : IGitHubCliTokenRunner
{
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(5);

    public async Task<GitHubCliTokenResult?> RunAsync(CancellationToken cancellationToken)
    {
        var startInfo = new ProcessStartInfo
        {
            FileName = "gh",
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        startInfo.ArgumentList.Add("auth");
        startInfo.ArgumentList.Add("token");
        Process? process;
        try
        {
            process = Process.Start(startInfo);
        }
        catch (Exception exception) when (exception is System.ComponentModel.Win32Exception or InvalidOperationException or IOException)
        {
            return null;
        }

        if (process is null)
        {
            return null;
        }

        using (process)
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeout.CancelAfter(Timeout);
            try
            {
                var standardOutput = process.StandardOutput.ReadToEndAsync(timeout.Token);
                var standardError = process.StandardError.ReadToEndAsync(timeout.Token);
                await process.WaitForExitAsync(timeout.Token);
                return new GitHubCliTokenResult(process.ExitCode, await standardOutput);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                TryKill(process);
                throw;
            }
            catch (Exception exception) when (exception is OperationCanceledException or IOException or InvalidOperationException)
            {
                TryKill(process);
                return null;
            }
        }
    }

    private static void TryKill(Process process)
    {
        try
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
            }
        }
        catch (Exception)
        {
            // Best effort cleanup for a timed-out gh invocation.
        }
    }
}

internal interface IGitHubTokenProvider
{
    Task<string?> GetTokenAsync(CancellationToken cancellationToken);
}

internal sealed class GitHubTokenProvider : IGitHubTokenProvider
{
    public const string TokenEnvironmentVariable = "GITHUB_TOKEN";
    public const string GhTokenEnvironmentVariable = "GH_TOKEN";

    private readonly Func<string, string?> _getEnvironmentVariable;
    private readonly IGitHubCliTokenRunner _ghRunner;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private string? _cachedToken;
    private volatile bool _resolved;

    public GitHubTokenProvider(
        Func<string, string?>? getEnvironmentVariable = null,
        IGitHubCliTokenRunner? ghRunner = null)
    {
        _getEnvironmentVariable = getEnvironmentVariable ?? Environment.GetEnvironmentVariable;
        _ghRunner = ghRunner ?? new SystemGitHubCliTokenRunner();
    }

    public async Task<string?> GetTokenAsync(CancellationToken cancellationToken)
    {
        if (_resolved)
        {
            return _cachedToken;
        }

        await _gate.WaitAsync(cancellationToken);
        try
        {
            if (_resolved)
            {
                return _cachedToken;
            }

            var token = NormalizeToken(_getEnvironmentVariable(TokenEnvironmentVariable)) ??
                NormalizeToken(_getEnvironmentVariable(GhTokenEnvironmentVariable));
            if (token is null)
            {
                try
                {
                    var result = await _ghRunner.RunAsync(cancellationToken);
                    if (result is { ExitCode: 0 })
                    {
                        token = NormalizeToken(result.StandardOutput);
                    }
                }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                {
                    throw;
                }
                catch (Exception)
                {
                    token = null;
                }
            }

            _cachedToken = token;
            _resolved = true;
            return token;
        }
        finally
        {
            _gate.Release();
        }
    }

    private static string? NormalizeToken(string? value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return null;
        }

        var trimmed = value.Trim();
        foreach (var character in trimmed)
        {
            if (char.IsControl(character) || char.IsWhiteSpace(character))
            {
                return null;
            }
        }

        return trimmed.Length is > 0 and <= 4096 ? trimmed : null;
    }
}
