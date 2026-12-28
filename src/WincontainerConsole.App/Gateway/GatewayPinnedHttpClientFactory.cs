using System.Net;
using System.Net.Security;

namespace WincontainerConsole.Gateway;

internal static class GatewayPinnedHttpClientFactory
{
    public static HttpClient CreateForFullPin(string fullPinHex, PinnedCertificateState state, TimeSpan connectTimeout) =>
        Create(connectTimeout, (_, certificate, _, _) => state.Validate(certificate));

    public static HttpClient CreateForPairing(PairingPinState state, TimeSpan connectTimeout) =>
        Create(connectTimeout, (_, certificate, _, _) => state.Validate(certificate));

    private static HttpClient Create(
        TimeSpan connectTimeout,
        RemoteCertificateValidationCallback certificateValidation)
    {
        var handler = new SocketsHttpHandler
        {
            UseProxy = false,
            AllowAutoRedirect = false,
            AutomaticDecompression = DecompressionMethods.None,
            UseCookies = false,
            ConnectTimeout = connectTimeout,
            SslOptions = new SslClientAuthenticationOptions
            {
                RemoteCertificateValidationCallback = certificateValidation
            }
        };
        return new HttpClient(handler)
        {
            Timeout = Timeout.InfiniteTimeSpan
        };
    }
}
