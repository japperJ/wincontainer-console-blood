using WincontainerConsole.Core;

namespace WincontainerConsole.Gateway;

internal sealed record GatewayApiResult(int StatusCode, object Payload)
{
    public static GatewayApiResult Success(object payload, int statusCode = 200) => new(statusCode, payload);

    public static GatewayApiResult Error(int statusCode, string code, string message) =>
        new(statusCode, new GatewayError(message, code));
}
