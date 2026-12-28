using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using WincontainerConsole.Core;

namespace WincontainerConsole.Gateway;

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
