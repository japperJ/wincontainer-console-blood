using System.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using WincontainerConsole.Core;

namespace WincontainerConsole.Agent;

internal sealed class AgentPortInUseException : Exception
{
    public AgentPortInUseException(int port, Exception innerException)
        : base($"Port {port} is already in use.", innerException)
    {
        Port = port;
    }

    public int Port { get; }
}

internal sealed class AgentHost
{
    private readonly AgentSettings _settings;

    public AgentHost(AgentSettings settings)
    {
        _settings = settings;
    }

    public async Task RunAsync(CancellationToken cancellationToken)
    {
        var store = new AgentIdentityStore(_settings.StateDirectory);
        using var identity = store.LoadOrCreate();

        var builder = WebApplication.CreateSlimBuilder(new WebApplicationOptions
        {
            Args = Array.Empty<string>()
        });
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(kestrel =>
        {
            kestrel.Listen(IPAddress.Any, _settings.ListenPort, listenOptions =>
            {
                listenOptions.UseHttps(identity.Certificate);
            });
        });

        var app = builder.Build();
        app.MapGet(AgentProtocol.HealthPath, () =>
            Results.Json(new AgentHealth(AgentProtocol.ProductName, AgentProtocol.ProtocolVersion)));

        try
        {
            await app.StartAsync(cancellationToken);
        }
        catch (Exception exception) when (IsAddressInUse(exception))
        {
            await app.DisposeAsync();
            throw new AgentPortInUseException(_settings.ListenPort, exception);
        }
        catch
        {
            await app.DisposeAsync();
            throw;
        }

        try
        {
            await app.WaitForShutdownAsync(cancellationToken);
        }
        finally
        {
            await app.DisposeAsync();
        }
    }

    private static bool IsAddressInUse(Exception exception)
    {
        for (var current = exception; current is not null; current = current.InnerException)
        {
            if (current is Microsoft.AspNetCore.Connections.AddressInUseException ||
                current is System.Net.Sockets.SocketException { SocketErrorCode: System.Net.Sockets.SocketError.AddressAlreadyInUse } ||
                current.Message.Contains("address already in use", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }
}
