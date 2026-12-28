using System.Security.Cryptography;
using System.Text.Json;
using WincontainerConsole.Agent;
using WincontainerConsole.Core;
using WincontainerConsole.Gateway;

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
        "       wincontainer-console-host gateway [run] [--state-dir <path>] [--port <port>] [--bind <address>]";

    public static async Task<int> RunAsync(string[] args)
    {
        if (args.Length == 0)
        {
            Console.Error.WriteLine(Usage);
            return 2;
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

        var index = 1;
        var command = "run";
        if (index < args.Length && !args[index].StartsWith("--", StringComparison.Ordinal))
        {
            command = args[index++];
        }

        if (command is not ("run" or "status" or "pair" or "unpair" or "renew-cert" or "reset"))
        {
            Console.Error.WriteLine($"Unknown agent command '{command}'.");
            Console.Error.WriteLine(Usage);
            return 2;
        }

        string? stateDirectory = null;
        string? port = null;
        string? upstream = null;
        while (index < args.Length)
        {
            var option = args[index++];
            if (index >= args.Length)
            {
                Console.Error.WriteLine($"Missing value for option '{option}'.");
                return 2;
            }

            var value = args[index++];
            switch (option)
            {
                case "--state-dir":
                    stateDirectory = value;
                    break;
                case "--port":
                    port = value;
                    break;
                case "--upstream":
                    upstream = value;
                    break;
                default:
                    Console.Error.WriteLine($"Unknown option '{option}'.");
                    return 2;
            }
        }

        AgentSettings settings;
        try
        {
            settings = AgentSettings.Resolve(new AgentCliOverrides(stateDirectory, port, upstream));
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

        using var shutdown = new CancellationTokenSource();
        Console.CancelKeyPress += (_, eventArgs) =>
        {
            eventArgs.Cancel = true;
            shutdown.Cancel();
        };

        try
        {
            var host = new AgentHost(settings);
            await host.RunAsync(shutdown.Token);
            return 0;
        }
        catch (OperationCanceledException) when (shutdown.IsCancellationRequested)
        {
            return 0;
        }
        catch (AgentPortInUseException exception)
        {
            Console.Error.WriteLine(
                $"Port {exception.Port} is already in use. Stop the process using that port or choose a different port with --port or WINCONTAINER_AGENT_PORT.");
            return 3;
        }
        catch (Exception exception)
        {
            Console.Error.WriteLine(exception.Message);
            return 1;
        }
    }

    private static async Task<int> RunGatewayAsync(string[] args)
    {
        var index = 1;
        var command = "run";
        if (index < args.Length && !args[index].StartsWith("--", StringComparison.Ordinal))
        {
            command = args[index++];
        }

        if (command != "run")
        {
            Console.Error.WriteLine($"Unknown gateway command '{command}'.");
            Console.Error.WriteLine(Usage);
            return 2;
        }

        string? stateDirectory = null;
        string? port = null;
        string? bind = null;
        while (index < args.Length)
        {
            var option = args[index++];
            if (index >= args.Length)
            {
                Console.Error.WriteLine($"Missing value for option '{option}'.");
                return 2;
            }

            var value = args[index++];
            switch (option)
            {
                case "--state-dir":
                    stateDirectory = value;
                    break;
                case "--port":
                    port = value;
                    break;
                case "--bind":
                    bind = value;
                    break;
                default:
                    Console.Error.WriteLine($"Unknown option '{option}'.");
                    return 2;
            }
        }

        GatewaySettings settings;
        try
        {
            settings = GatewaySettings.Resolve(new GatewayCliOverrides(stateDirectory, port, bind));
        }
        catch (GatewaySettingsException exception)
        {
            Console.Error.WriteLine(exception.Message);
            return 2;
        }

        using var shutdown = new CancellationTokenSource();
        ConsoleCancelEventHandler cancelHandler = (_, eventArgs) =>
        {
            eventArgs.Cancel = true;
            shutdown.Cancel();
        };
        Console.CancelKeyPress += cancelHandler;

        try
        {
            var host = new GatewayHost(settings);
            await host.RunAsync(shutdown.Token);
            return 0;
        }
        catch (OperationCanceledException) when (shutdown.IsCancellationRequested)
        {
            return 0;
        }
        catch (GatewayPortInUseException exception)
        {
            Console.Error.WriteLine(
                $"Port {exception.Port} is already in use. Stop the process using that port or choose a different port with --port or WINCONTAINER_GATEWAY_PORT.");
            return 3;
        }
        catch (Exception exception)
        {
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
