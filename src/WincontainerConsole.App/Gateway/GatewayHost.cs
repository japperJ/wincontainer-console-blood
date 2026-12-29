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
    private readonly GatewayStartupTaskService _startupTaskService;
    private readonly IGatewayReleaseSource? _releaseSource;
    private readonly IGatewayUpdateTransport? _updateTransport;
    private readonly GatewayUpdateOptions? _updateOptions;

    public GatewayHost(GatewaySettings settings)
        : this(settings, new GatewayStartupTaskService(settings.StateDirectory))
    {
    }

    internal GatewayHost(
        GatewaySettings settings,
        GatewayStartupTaskService startupTaskService,
        IGatewayReleaseSource? releaseSource = null,
        IGatewayUpdateTransport? updateTransport = null,
        GatewayUpdateOptions? updateOptions = null)
    {
        _settings = settings;
        _startupTaskService = startupTaskService;
        _releaseSource = releaseSource;
        _updateTransport = updateTransport;
        _updateOptions = updateOptions;
    }

    public async Task RunAsync(CancellationToken cancellationToken)
    {
        await using var app = await StartApplicationAsync(cancellationToken);
        await app.WaitForShutdownAsync(cancellationToken);
    }

    internal async Task<WebApplication> StartApplicationAsync(CancellationToken cancellationToken)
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
        var ownsReleaseSource = false;
        var releaseSource = _releaseSource;
        if (releaseSource is null)
        {
            releaseSource = new GitHubGatewayReleaseSource();
            ownsReleaseSource = true;
        }

        var updateTransport = _updateTransport ?? new PinnedGatewayUpdateTransport();
        var updateService = new GatewayUpdateService(
            registry,
            _settings.StateDirectory,
            releaseSource,
            updateTransport,
            _updateOptions);
        app.Lifetime.ApplicationStopping.Register(() =>
        {
            updateService.Dispose();
            if (ownsReleaseSource && releaseSource is IDisposable disposable)
            {
                disposable.Dispose();
            }
        });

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

        app.MapGet(GatewayProtocol.GatewayVersionPath, () =>
            Results.Json(
                new GatewayVersionResponse(
                    ConsoleBuildInfo.Product,
                    ConsoleBuildInfo.Version,
                    GatewayProtocol.ProtocolVersion),
                GatewayProtocol.JsonOptions));

        app.MapGet(GatewayProtocol.StartupTaskPath, () =>
            Results.Json(_startupTaskService.GetStatus(), GatewayProtocol.JsonOptions));

        app.MapPost(GatewayProtocol.StartupTaskPath, () =>
        {
            try
            {
                return Results.Json(_startupTaskService.Install(), GatewayProtocol.JsonOptions);
            }
            catch (GatewayStartupTaskException exception)
            {
                return Results.Json(
                    new GatewayError(exception.Message, GatewayProtocol.StartupTaskInstallFailedCode),
                    GatewayProtocol.JsonOptions,
                    statusCode: StatusCodes.Status500InternalServerError);
            }
            catch (Exception)
            {
                return Results.Json(
                    new GatewayError(
                        "The Gateway could not install the startup task.",
                        GatewayProtocol.StartupTaskInstallFailedCode),
                    GatewayProtocol.JsonOptions,
                    statusCode: StatusCodes.Status500InternalServerError);
            }
        });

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

        app.MapPost(GatewayProtocol.DevicesPath + "/{id}/update", async (string id, HttpContext context) =>
        {
            var (request, invalid, _) = await ReadOptionalJsonAsync<DeviceUpdateRequest>(context);
            if (invalid)
            {
                return ToResult(GatewayApiResult.Error(
                    StatusCodes.Status400BadRequest,
                    "invalid-request",
                    "A valid JSON request body is required."));
            }

            return ToResult(updateService.StartUpdate(id, request));
        });

        app.MapGet(GatewayProtocol.DevicesPath + "/{id}/update", (string id) =>
            ToResult(updateService.GetLatestUpdate(id)));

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
            updateService.Dispose();
            if (ownsReleaseSource && releaseSource is IDisposable disposable)
            {
                disposable.Dispose();
            }

            await app.DisposeAsync();
            throw new GatewayPortInUseException(_settings.ListenPort, exception);
        }
        catch
        {
            updateService.Dispose();
            if (ownsReleaseSource && releaseSource is IDisposable disposable)
            {
                disposable.Dispose();
            }

            await app.DisposeAsync();
            throw;
        }

        return app;
    }

    private static async Task<(T? Value, bool Invalid, bool Empty)> ReadOptionalJsonAsync<T>(HttpContext context)
        where T : class
    {
        using var memory = new MemoryStream();
        var buffer = new byte[4096];
        while (true)
        {
            var read = await context.Request.Body.ReadAsync(buffer, context.RequestAborted);
            if (read == 0)
            {
                break;
            }

            if (memory.Length + read > 64 * 1024)
            {
                return (null, true, false);
            }

            memory.Write(buffer, 0, read);
        }

        if (memory.Length == 0)
        {
            return (null, false, true);
        }

        var bytes = memory.GetBuffer().AsSpan(0, (int)memory.Length);
        var whitespaceOnly = true;
        foreach (var value in bytes)
        {
            if (value is not (0x20 or 0x09 or 0x0A or 0x0D))
            {
                whitespaceOnly = false;
                break;
            }
        }

        if (whitespaceOnly)
        {
            return (null, false, true);
        }

        try
        {
            var deserialized = JsonSerializer.Deserialize<T>(bytes, GatewayProtocol.JsonOptions);
            return (deserialized, deserialized is null, false);
        }
        catch (JsonException)
        {
            return (null, true, false);
        }
        catch (NotSupportedException)
        {
            return (null, true, false);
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
