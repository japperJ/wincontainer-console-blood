using System.Security.Cryptography;

namespace WincontainerConsole.Core;

public static class DpapiProtector
{
    public static byte[] ProtectForCurrentUser(byte[] plaintext) =>
        ProtectedData.Protect(plaintext, optionalEntropy: null, DataProtectionScope.CurrentUser);

    public static byte[] UnprotectForCurrentUser(byte[] protectedData) =>
        ProtectedData.Unprotect(protectedData, optionalEntropy: null, DataProtectionScope.CurrentUser);
}
