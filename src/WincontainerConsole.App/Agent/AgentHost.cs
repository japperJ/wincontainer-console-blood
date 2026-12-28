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
        var authenticator = new AgentTokenAuthenticator(_settings.StateDirectory);
        app.Use(async (context, next) =>
        {
            if (RequiresAuthentication(context.Request) && !authenticator.IsAuthorized(context.Request))
            {
                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                context.Response.Headers["WWW-Authenticate"] = "Bearer";
                context.Response.ContentType = "application/json";
                await context.Response.WriteAsync(
                    JsonSerializer.Serialize(
                        new AgentError("Authentication is required.", "unauthorized"),
                        PairJsonOptions),
                    context.RequestAborted);
                return;
            }

            await next(context);
        });

        app.MapGet(AgentProtocol.HealthPath, () =>
            Results.Json(new AgentHealth(AgentProtocol.ProductName, AgentProtocol.ProtocolVersion)));

        app.MapPost(AgentProtocol.PairPath, async (HttpContext context) =>
        {
            AgentPairRequest? request;
            try
            {
                request = await JsonSerializer.DeserializeAsync<AgentPairRequest>(
                    context.Request.Body,
                    PairJsonOptions,
                    context.RequestAborted);
            }
            catch (JsonException)
            {
                return Results.Json(
                    new AgentError("Invalid pairing request.", "invalid-request"),
                    statusCode: StatusCodes.Status400BadRequest);
            }

            var pairingResult = AgentPairingService.TryPair(_settings.StateDirectory, request?.PairingCode);
            if (pairingResult.Response is not null)
            {
                return Results.Json(pairingResult.Response, statusCode: pairingResult.StatusCode);
            }

            return Results.Json(pairingResult.Error, statusCode: pairingResult.StatusCode);
        });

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

    private static readonly JsonSerializerOptions PairJsonOptions = new(JsonSerializerDefaults.Web);

    private static bool RequiresAuthentication(HttpRequest request)
    {
        var path = request.Path;
        var isHealth = HttpMethods.IsGet(request.Method) &&
            path.Equals(AgentProtocol.HealthPath, StringComparison.OrdinalIgnoreCase);
        var isPair = HttpMethods.IsPost(request.Method) &&
            path.Equals(AgentProtocol.PairPath, StringComparison.OrdinalIgnoreCase);
        if (isHealth || isPair)
        {
            return false;
        }

        return path.StartsWithSegments("/api", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWithSegments("/mcp", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWithSegments("/agent", StringComparison.OrdinalIgnoreCase);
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
