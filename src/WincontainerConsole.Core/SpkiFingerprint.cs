using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;

namespace WincontainerConsole.Core;

public static class SpkiFingerprint
{
    private const int ShortFingerprintByteLength = 16;

    public static byte[] ComputeSha256(X509Certificate2 certificate) =>
        SHA256.HashData(certificate.PublicKey.ExportSubjectPublicKeyInfo());

    public static string ComputeFullHex(X509Certificate2 certificate) =>
        Convert.ToHexString(ComputeSha256(certificate));

    public static string ComputeShortGrouped(X509Certificate2 certificate) =>
        FormatShortGrouped(ComputeSha256(certificate));

    public static string FormatShortGrouped(ReadOnlySpan<byte> sha256)
    {
        if (sha256.Length < ShortFingerprintByteLength)
        {
            throw new ArgumentException($"Expected at least {ShortFingerprintByteLength} hash bytes.", nameof(sha256));
        }

        var hex = Convert.ToHexString(sha256[..ShortFingerprintByteLength]);
        var groups = new string[hex.Length / 4];
        for (var i = 0; i < groups.Length; i++)
        {
            groups[i] = hex.Substring(i * 4, 4);
        }

        return string.Join(' ', groups);
    }
}
