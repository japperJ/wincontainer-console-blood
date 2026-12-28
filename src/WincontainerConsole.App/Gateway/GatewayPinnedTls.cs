using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using WincontainerConsole.Core;

namespace WincontainerConsole.Gateway;

internal static class GatewayAddress
{
    public static bool TryNormalizeHost(string? value, out string host)
    {
        host = string.Empty;
        if (string.IsNullOrWhiteSpace(value))
        {
            return false;
        }

        var candidate = value.Trim();
        if (candidate.StartsWith('[') && candidate.EndsWith(']'))
        {
            candidate = candidate[1..^1];
        }

        if (candidate.Length == 0 || candidate.Length > 253 || candidate.Any(char.IsWhiteSpace))
        {
            return false;
        }

        if (IPAddress.TryParse(candidate, out var address))
        {
            host = address.ToString();
            return true;
        }

        if (Uri.CheckHostName(candidate) != UriHostNameType.Dns)
        {
            return false;
        }

        host = candidate;
        return true;
    }

    public static Uri BuildUri(string host, int port, string path)
    {
        var hostText = IPAddress.TryParse(host, out var address) && address.AddressFamily == AddressFamily.InterNetworkV6
            ? $"[{address}]"
            : host;
        return new Uri($"https://{hostText}:{port}{path}");
    }
}

internal sealed class PinnedCertificateState
{
    private readonly byte[] _expectedPinBytes;
    private int _mismatch;

    public PinnedCertificateState(string fullPinHex)
    {
        _expectedPinBytes = Convert.FromHexString(fullPinHex);
    }

    public bool Mismatch => Volatile.Read(ref _mismatch) != 0;

    public bool Validate(X509Certificate? certificate)
    {
        var actual = ComputeSpki(certificate);
        if (actual is null || !CryptographicOperations.FixedTimeEquals(actual, _expectedPinBytes))
        {
            Interlocked.Exchange(ref _mismatch, 1);
            return false;
        }

        return true;
    }

    internal static byte[]? ComputeSpki(X509Certificate? certificate)
    {
        if (certificate is null)
        {
            return null;
        }

        if (certificate is X509Certificate2 x509)
        {
            return SpkiFingerprint.ComputeSha256(x509);
        }

        using var converted = new X509Certificate2(certificate);
        return SpkiFingerprint.ComputeSha256(converted);
    }
}

internal sealed class PairingPinState
{
    private readonly byte[] _expectedShortPinBytes;
    private int _mismatch;
    private string? _matchedFullPinHex;

    public PairingPinState(byte[] expectedShortPinBytes)
    {
        _expectedShortPinBytes = expectedShortPinBytes;
    }

    public bool Mismatch => Volatile.Read(ref _mismatch) != 0;

    public string? MatchedFullPinHex => Volatile.Read(ref _matchedFullPinHex);

    public bool Validate(X509Certificate? certificate)
    {
        var full = PinnedCertificateState.ComputeSpki(certificate);
        if (full is null || full.Length < _expectedShortPinBytes.Length ||
            !CryptographicOperations.FixedTimeEquals(full.AsSpan(0, _expectedShortPinBytes.Length), _expectedShortPinBytes))
        {
            Interlocked.Exchange(ref _mismatch, 1);
            return false;
        }

        Volatile.Write(ref _matchedFullPinHex, Convert.ToHexString(full));
        return true;
    }
}

internal static class GatewayPinnedHttpClientFactory
{
    public static HttpClient CreateForFullPin(string fullPinHex, PinnedCertificateState state, TimeSpan connectTimeout)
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
                RemoteCertificateValidationCallback = (_, certificate, _, _) => state.Validate(certificate)
            }
        };
        return new HttpClient(handler)
        {
            Timeout = Timeout.InfiniteTimeSpan
        };
    }

    public static HttpClient CreateForPairing(byte[] expectedShortPinBytes, PairingPinState state, TimeSpan connectTimeout)
    {
        var handler = new SocketsHttpHandler
        {
            UseProxy = false,
            AllowAutoRedirect = false,
            UseCookies = false,
            ConnectTimeout = connectTimeout,
            SslOptions = new SslClientAuthenticationOptions
            {
                RemoteCertificateValidationCallback = (_, certificate, _, _) => state.Validate(certificate)
            }
        };
        return new HttpClient(handler)
        {
            Timeout = Timeout.InfiniteTimeSpan
        };
    }
}
