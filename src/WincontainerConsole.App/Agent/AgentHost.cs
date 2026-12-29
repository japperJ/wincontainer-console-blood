using System.Net;
using System.Text.Json;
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
    private readonly IAgentUpdateLauncher? _updateLauncher;
    private readonly Action? _requestShutdown;
    private readonly TimeSpan? _updateShutdownDelay;
    private readonly Func<string?>? _getCurrentExecutablePath;
    private readonly Func<int>? _getCurrentProcessId;
    private readonly long? _maxUpdateBytes;

    public AgentHost(AgentSettings settings)
    {
        _settings = settings;
    }

    internal AgentHost(
        AgentSettings settings,
        IAgentUpdateLauncher? updateLauncher = null,
        Action? requestShutdown = null,
        TimeSpan? updateShutdownDelay = null,
        Func<string?>? getCurrentExecutablePath = null,
        Func<int>? getCurrentProcessId = null,
        long? maxUpdateBytes = null)
    {
        _settings = settings;
        _updateLauncher = updateLauncher;
        _requestShutdown = requestShutdown;
        _updateShutdownDelay = updateShutdownDelay;
        _getCurrentExecutablePath = getCurrentExecutablePath;
        _getCurrentProcessId = getCurrentProcessId;
        _maxUpdateBytes = maxUpdateBytes;
    }

    public async Task RunAsync(CancellationToken cancellationToken)
    {
        await using var app = await StartApplicationAsync(cancellationToken);
        await app.WaitForShutdownAsync(cancellationToken);
    }

    internal async Task<WebApplication> StartApplicationAsync(CancellationToken cancellationToken)
    {
        var store = new AgentIdentityStore(_settings.StateDirectory);
        var identity = store.LoadOrCreate();
        var resourcesDisposed = 0;
        AgentProxy? proxy = null;
        void DisposeResources()
        {
            if (Interlocked.Exchange(ref resourcesDisposed, 1) == 0)
            {
                proxy?.Dispose();
                identity.Dispose();
            }
        }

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
        app.Lifetime.ApplicationStopped.Register(DisposeResources);
        var authenticator = new AgentTokenAuthenticator(_settings.StateDirectory);
        var proxyInstance = new AgentProxy(_settings.Upstream);
        proxy = proxyInstance;
        var selfUpdate = new AgentSelfUpdateService(
            _settings.StateDirectory,
            _updateLauncher,
            _getCurrentExecutablePath,
            _getCurrentProcessId,
            _requestShutdown ?? (() => app.Lifetime.StopApplication()),
            _updateShutdownDelay,
            _maxUpdateBytes);
        app.Run(async context =>
        {
            var path = context.Request.Path.Value ?? string.Empty;
            if (AgentRoutes.IsHealth(context.Request))
            {
                await AgentHttp.WriteJsonAsync(
                    context,
                    new AgentHealth(AgentProtocol.ProductName, AgentProtocol.ProtocolVersion, ConsoleBuildInfo.Version),
                    StatusCodes.Status200OK,
                    context.RequestAborted);
                return;
            }

            if (AgentRoutes.IsPair(context.Request))
            {
                await HandlePairAsync(context);
                return;
            }

            if (AgentRoutes.IsSelfUpdate(context.Request))
            {
                if (!authenticator.IsAuthorized(context.Request))
                {
                    await WriteUnauthorizedAsync(context);
                    return;
                }

                await selfUpdate.HandleAsync(context);
                return;
            }

            if (AgentRoutes.IsProxyPath(path))
            {
                if (!proxyInstance.TryGetTargetUri(context, out var targetUri))
                {
                    await WriteNotFoundAsync(context);
                    return;
                }

                if (!authenticator.IsAuthorized(context.Request))
                {
                    await WriteUnauthorizedAsync(context);
                    return;
                }

                if (await proxyInstance.ForwardAsync(context, targetUri!))
                {
                    return;
                }

                await AgentHttp.WriteErrorAsync(
                    context,
                    StatusCodes.Status502BadGateway,
                    "Wincontainer upstream is unavailable.",
                    AgentProtocol.UpstreamUnavailableCode,
                    cancellationToken: context.RequestAborted);
                return;
            }

            if (AgentRoutes.IsAgentPath(path) && !authenticator.IsAuthorized(context.Request))
            {
                await WriteUnauthorizedAsync(context);
                return;
            }

            await WriteNotFoundAsync(context);
        });

        try
        {
            await app.StartAsync(cancellationToken);
        }
        catch (Exception exception) when (IsAddressInUse(exception))
        {
            DisposeResources();
            await app.DisposeAsync();
            throw new AgentPortInUseException(_settings.ListenPort, exception);
        }
        catch
        {
            DisposeResources();
            await app.DisposeAsync();
            throw;
        }

        return app;
    }

    private static Task WriteNotFoundAsync(HttpContext context)
    {
        return AgentHttp.WriteErrorAsync(
            context,
            StatusCodes.Status404NotFound,
            "Not found.",
            AgentProtocol.NotFoundCode,
            cancellationToken: context.RequestAborted);
    }

    private static Task WriteUnauthorizedAsync(HttpContext context)
    {
        return AgentHttp.WriteErrorAsync(
            context,
            StatusCodes.Status401Unauthorized,
            "Authentication is required.",
            AgentProtocol.UnauthorizedCode,
            wwwAuthenticate: "Bearer",
            context.RequestAborted);
    }

    private async Task HandlePairAsync(HttpContext context)
    {
        AgentPairRequest? request;
        try
        {
            request = await JsonSerializer.DeserializeAsync<AgentPairRequest>(
                context.Request.Body,
                AgentHttp.JsonOptions,
                context.RequestAborted);
        }
        catch (JsonException)
        {
            await AgentHttp.WriteErrorAsync(
                context,
                StatusCodes.Status400BadRequest,
                "Invalid pairing request.",
                AgentProtocol.InvalidRequestCode,
                cancellationToken: context.RequestAborted);
            return;
        }

        var pairingResult = AgentPairingService.TryPair(_settings.StateDirectory, request?.PairingCode);
        if (pairingResult.Response is not null)
        {
            await AgentHttp.WriteJsonAsync(
                context,
                pairingResult.Response,
                pairingResult.StatusCode,
                context.RequestAborted);
            return;
        }

        await AgentHttp.WriteJsonAsync(
            context,
            pairingResult.Error!,
            pairingResult.StatusCode,
            context.RequestAborted);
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
