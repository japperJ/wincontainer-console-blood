using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;

namespace WincontainerConsole.Gateway;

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
