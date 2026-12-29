using System.Security.Cryptography;
using System.Text.Json;
using WincontainerConsole.Agent;
using WincontainerConsole.Core;
using WincontainerConsole.Gateway;
using WincontainerConsole.Updates;

namespace WincontainerConsole;

internal static class CliApplication
{
    private const string Usage =
        "Usage: wincontainer-console-host agent [run] [--state-dir <path>] [--port <port>] [--upstream <url>]\n" +
        "       wincontainer-console-host agent status [--state-dir <path>] [--port <port>] [--upstream <url>]\n" +
        "       wincontainer-console-host agent pair [--state-dir <path>] [--port <port>] [--upstream <url>]\n" +
        "       wincontainer-console-host agent unpair [--state-dir <path>] [--port <port>] [--upstream <url>]\n" +
        "       wincontainer-console-host agent renew-cert [--state-dir <path>] [--port <port>] [--upstream <url>]\n" +
        "       wincontainer-console-host agent reset [--state-dir <path>] [--port <port>] [--upstream <url>]\n" +
        "       wincontainer-console-host update apply --target <installed-exe> --source <downloaded-exe> --sha256 <hex> --pid <old-pid> --version <semver> [--task-name <name>] [--state-dir <path>]\n" +
        "       wincontainer-console-host gateway [run] [--state-dir <path>] [--port <port>] [--bind <address>]";

    public static async Task<int> RunAsync(string[] args)
    {
        if (args.Length == 0)
        {
            Console.Error.WriteLine(Usage);
            return 2;
        }

        if (args[0] == "update")
        {
            return await RunUpdateAsync(args);
        }

        if (args[0] == "gateway")
        {
            return await RunGatewayAsync(args);
        }

        if (args[0] != "agent")
        {
            Console.Error.WriteLine(Usage);
            return 2;
        }

        var (command, index) = ParseCommand(args);
        if (command is not ("run" or "status" or "pair" or "unpair" or "renew-cert" or "reset"))
        {
            Console.Error.WriteLine($"Unknown agent command '{command}'.");
            Console.Error.WriteLine(Usage);
            return 2;
        }

        if (!TryParseOptions(args, index, ["--state-dir", "--port", "--upstream"], out var options, out var optionError))
        {
            Console.Error.WriteLine(optionError);
            return 2;
        }

        AgentSettings settings;
        try
        {
            settings = AgentSettings.Resolve(new AgentCliOverrides(
                options.GetValueOrDefault("--state-dir"),
                options.GetValueOrDefault("--port"),
                options.GetValueOrDefault("--upstream")));
        }
        catch (AgentSettingsException exception)
        {
            Console.Error.WriteLine(exception.Message);
            return 2;
        }

        if (command is "status" or "pair" or "unpair" or "renew-cert" or "reset")
        {
            try
            {
                if (command == "pair")
                {
                    using var identity = new AgentIdentityStore(settings.StateDirectory).LoadOrCreate();
                    var ticket = AgentPairingService.IssuePairingCode(settings.StateDirectory, settings.ListenPort);
                    var pairing = new PairingOutput(
                        ticket.PairingCode,
                        ticket.LanUrl,
                        SpkiFingerprint.ComputeShortGrouped(identity.Certificate));
                    Console.Out.WriteLine(JsonSerializer.Serialize(pairing, StatusJsonOptions));
                    return 0;
                }

                if (command == "unpair")
                {
                    using var identity = new AgentIdentityStore(settings.StateDirectory).LoadOrCreate();
                    AgentPairingService.Unpair(settings.StateDirectory);
                }
                else if (command == "renew-cert")
                {
                    using var renewed = new AgentIdentityStore(settings.StateDirectory).RenewCertificate();
                }
                else if (command == "reset")
                {
                    using var regenerated = new AgentIdentityStore(settings.StateDirectory).Reset();
                }

                var status = await AgentStatusService.GetStatusAsync(settings, CancellationToken.None);
                Console.Out.WriteLine(JsonSerializer.Serialize(status, StatusJsonOptions));
                return 0;
            }
            catch (Exception exception) when (exception is InvalidDataException or IOException or UnauthorizedAccessException or CryptographicException)
            {
                Console.Error.WriteLine(exception.Message);
                return 1;
            }
        }

        return await RunHostAsync(
            token => new AgentHost(settings).RunAsync(token),
            exception =>
            {
                if (exception is not AgentPortInUseException portInUse)
                {
                    return null;
                }

                Console.Error.WriteLine(
                    $"Port {portInUse.Port} is already in use. Stop the process using that port or choose a different port with --port or WINCONTAINER_AGENT_PORT.");
                return 3;
            });
    }

    private static async Task<int> RunUpdateAsync(string[] args)
    {
        if (args.Length < 2)
        {
            Console.Error.WriteLine("Missing update command. Expected 'apply'.");
            Console.Error.WriteLine(Usage);
            return 2;
        }

        if (!string.Equals(args[1], "apply", StringComparison.Ordinal))
        {
            Console.Error.WriteLine(
                args[1].StartsWith("--", StringComparison.Ordinal)
                    ? "Missing update command. Expected 'apply'."
                    : $"Unknown update command '{args[1]}'.");
            Console.Error.WriteLine(Usage);
            return 2;
        }

        if (!UpdateApplyCli.TryParse(args.Skip(2).ToArray(), out var request, out var error) || request is null)
        {
            Console.Error.WriteLine(error ?? "Invalid update apply arguments.");
            Console.Error.WriteLine(Usage);
            return 2;
        }

        try
        {
            var service = new UpdateApplyService(new SystemUpdateApplySystem());
            var result = await service.ApplyAsync(request, CancellationToken.None);
            Console.Out.WriteLine(JsonSerializer.Serialize(result, StatusJsonOptions));
            return result.Success ? 0 : 1;
        }
        catch (Exception)
        {
            var result = new UpdateApplyResult(
                false,
                "failed",
                false,
                false,
                UpdateApplyCodes.UpdateFailed,
                "The update could not be applied.",
                request.Version,
                request.TargetPath,
                null);
            Console.Out.WriteLine(JsonSerializer.Serialize(result, StatusJsonOptions));
            return 1;
        }
    }

    private static async Task<int> RunGatewayAsync(string[] args)
    {
        var (command, index) = ParseCommand(args);
        if (command != "run")
        {
            Console.Error.WriteLine($"Unknown gateway command '{command}'.");
            Console.Error.WriteLine(Usage);
            return 2;
        }

        if (!TryParseOptions(args, index, ["--state-dir", "--port", "--bind"], out var options, out var optionError))
        {
            Console.Error.WriteLine(optionError);
            return 2;
        }

        GatewaySettings settings;
        try
        {
            settings = GatewaySettings.Resolve(new GatewayCliOverrides(
                options.GetValueOrDefault("--state-dir"),
                options.GetValueOrDefault("--port"),
                options.GetValueOrDefault("--bind")));
        }
        catch (GatewaySettingsException exception)
        {
            Console.Error.WriteLine(exception.Message);
            return 2;
        }

        return await RunHostAsync(
            token => new GatewayHost(settings).RunAsync(token),
            exception =>
            {
                if (exception is not GatewayPortInUseException portInUse)
                {
                    return null;
                }

                Console.Error.WriteLine(
                    $"Port {portInUse.Port} is already in use. Stop the process using that port or choose a different port with --port or WINCONTAINER_GATEWAY_PORT.");
                return 3;
            });
    }

    private static (string Command, int NextIndex) ParseCommand(string[] args)
    {
        var index = 1;
        var command = "run";
        if (index < args.Length && !args[index].StartsWith("--", StringComparison.Ordinal))
        {
            command = args[index++];
        }

        return (command, index);
    }

    private static bool TryParseOptions(
        string[] args,
        int startIndex,
        string[] allowedOptions,
        out Dictionary<string, string> options,
        out string? error)
    {
        options = new Dictionary<string, string>(StringComparer.Ordinal);
        error = null;
        var index = startIndex;
        while (index < args.Length)
        {
            var option = args[index++];
            if (index >= args.Length)
            {
                error = $"Missing value for option '{option}'.";
                return false;
            }

            if (!allowedOptions.Contains(option, StringComparer.Ordinal))
            {
                error = $"Unknown option '{option}'.";
                return false;
            }

            options[option] = args[index++];
        }

        return true;
    }

    private static async Task<int> RunHostAsync(
        Func<CancellationToken, Task> run,
        Func<Exception, int?> mapExpectedFailure)
    {
        using var shutdown = new CancellationTokenSource();
        ConsoleCancelEventHandler cancelHandler = (_, eventArgs) =>
        {
            eventArgs.Cancel = true;
            shutdown.Cancel();
        };
        Console.CancelKeyPress += cancelHandler;

        try
        {
            await run(shutdown.Token);
            return 0;
        }
        catch (OperationCanceledException) when (shutdown.IsCancellationRequested)
        {
            return 0;
        }
        catch (Exception exception)
        {
            var expectedExitCode = mapExpectedFailure(exception);
            if (expectedExitCode is not null)
            {
                return expectedExitCode.Value;
            }

            Console.Error.WriteLine(exception.Message);
            return 1;
        }
        finally
        {
            Console.CancelKeyPress -= cancelHandler;
        }
    }

    private static readonly JsonSerializerOptions StatusJsonOptions = new(JsonSerializerDefaults.Web);

    private sealed record PairingOutput(string PairingCode, string LanUrl, string Fingerprint);
}
