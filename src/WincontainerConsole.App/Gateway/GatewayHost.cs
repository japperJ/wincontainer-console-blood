using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using WincontainerConsole.Core;

namespace WincontainerConsole.Gateway;

internal sealed class GatewayPortInUseException : Exception
{
    public GatewayPortInUseException(int port, Exception innerException)
        : base($"Port {port} is already in use.", innerException)
    {
        Port = port;
    }

    public int Port { get; }
}

internal sealed class GatewayHost
{
    private readonly GatewaySettings _settings;

    public GatewayHost(GatewaySettings settings)
    {
        _settings = settings;
    }

    public async Task RunAsync(CancellationToken cancellationToken)
    {
        var registry = new DeviceRegistryStore(_settings.StateDirectory);
        registry.Initialize();
        var probeService = new GatewayProbeService();
        var deviceService = new GatewayDeviceService(registry, probeService);

        var builder = WebApplication.CreateSlimBuilder(new WebApplicationOptions
        {
            Args = Array.Empty<string>()
        });
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(kestrel =>
        {
            kestrel.Listen(_settings.BindAddress, _settings.ListenPort);
        });

        var app = builder.Build();
        var dataPlane = new GatewayDataPlane(registry);

        app.Use(async (context, next) =>
        {
            if (GatewayDataPlane.IsDataPlaneTarget(context))
            {
                await dataPlane.HandleAsync(context);
                return;
            }

            await next(context);
        });

        app.MapGet(GatewayProtocol.DevicesPath, () =>
            Results.Json(registry.GetDeviceList(), GatewayProtocol.JsonOptions));

        app.MapPut(GatewayProtocol.ActiveDevicePath, async (HttpContext context) =>
        {
            var (request, invalid) = await ReadJsonAsync<SetActiveDeviceRequest>(context);
            if (invalid)
            {
                return ToResult(GatewayApiResult.Error(
                    StatusCodes.Status400BadRequest,
                    "invalid-request",
                    "A valid JSON request body is required."));
            }

            return ToResult(deviceService.SetActiveDevice(request));
        });

        app.MapDelete(GatewayProtocol.DevicesPath + "/{id}", (string id) =>
            ToResult(deviceService.DeleteDevice(id)));

        app.MapPut(GatewayProtocol.DevicesPath + "/{id}", async (string id, HttpContext context) =>
        {
            var (request, invalid) = await ReadJsonAsync<UpdateDeviceRequest>(context);
            if (invalid)
            {
                return ToResult(GatewayApiResult.Error(
                    StatusCodes.Status400BadRequest,
                    "invalid-request",
                    "A valid JSON request body is required."));
            }

            return ToResult(await deviceService.UpdateDeviceAsync(id, request, context.RequestAborted));
        });

        app.MapPost(GatewayProtocol.DevicesPath + "/{id}/test", async (string id, HttpContext context) =>
            ToResult(await deviceService.TestDeviceAsync(id, context.RequestAborted)));

        app.MapPost(GatewayProtocol.DevicesPath, async (HttpContext context) =>
        {
            var (request, invalid) = await ReadJsonAsync<PairDeviceRequest>(context);
            if (invalid)
            {
                return ToResult(GatewayApiResult.Error(
                    StatusCodes.Status400BadRequest,
                    "invalid-request",
                    "A valid JSON request body is required."));
            }

            return ToResult(await deviceService.PairAsync(request, context.RequestAborted));
        });

        try
        {
            await app.StartAsync(cancellationToken);
        }
        catch (Exception exception) when (IsAddressInUse(exception))
        {
            await app.DisposeAsync();
            throw new GatewayPortInUseException(_settings.ListenPort, exception);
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

    private static async Task<(T? Value, bool Invalid)> ReadJsonAsync<T>(HttpContext context)
    {
        try
        {
            var value = await JsonSerializer.DeserializeAsync<T>(
                context.Request.Body,
                GatewayProtocol.JsonOptions,
                context.RequestAborted);
            return (value, value is null);
        }
        catch (JsonException)
        {
            return (default, true);
        }
        catch (NotSupportedException)
        {
            return (default, true);
        }
    }

    private static IResult ToResult(GatewayApiResult result) =>
        Results.Json(result.Payload, GatewayProtocol.JsonOptions, statusCode: result.StatusCode);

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
