using System.Net.Http;

namespace WincontainerConsole.Gateway;

internal static class GatewayHttp
{
    public static async Task<(HttpResponseMessage? Response, bool Failed)> SendAsync(
        HttpClient client,
        HttpRequestMessage request,
        CancellationToken cancellationToken,
        CancellationToken timeoutToken)
    {
        try
        {
            var response = await client.SendAsync(request, HttpCompletionOption.ResponseContentRead, timeoutToken);
            return (response, false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            return (null, true);
        }
        catch (HttpRequestException)
        {
            return (null, true);
        }
        catch (IOException)
        {
            return (null, true);
        }
        catch (System.Net.Sockets.SocketException)
        {
            return (null, true);
        }
    }

    public static async Task<string?> ReadBodyAsync(
        HttpResponseMessage response,
        CancellationToken cancellationToken,
        CancellationToken timeoutToken)
    {
        try
        {
            return await response.Content.ReadAsStringAsync(timeoutToken);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            return null;
        }
        catch (IOException)
        {
            return null;
        }
    }
}
