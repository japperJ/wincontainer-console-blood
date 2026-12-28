using System.Text.Json;
using Microsoft.AspNetCore.Http;
using WincontainerConsole.Core;

namespace WincontainerConsole.Agent;

internal static class AgentHttp
{
    public static JsonSerializerOptions JsonOptions { get; } = new(JsonSerializerDefaults.Web);

    public static async Task WriteJsonAsync(
        HttpContext context,
        object payload,
        int statusCode,
        CancellationToken cancellationToken = default)
    {
        context.Response.StatusCode = statusCode;
        context.Response.ContentType = "application/json; charset=utf-8";
        await context.Response.WriteAsync(
            JsonSerializer.Serialize(payload, JsonOptions),
            cancellationToken);
    }

    public static Task WriteErrorAsync(
        HttpContext context,
        int statusCode,
        string error,
        string code,
        string? wwwAuthenticate = null,
        CancellationToken cancellationToken = default)
    {
        if (wwwAuthenticate is not null)
        {
            context.Response.Headers["WWW-Authenticate"] = wwwAuthenticate;
        }

        return WriteJsonAsync(context, new AgentError(error, code), statusCode, cancellationToken);
    }
}
