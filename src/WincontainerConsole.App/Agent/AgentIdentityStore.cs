using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using WincontainerConsole.Core;

namespace WincontainerConsole.Agent;

internal sealed class AgentIdentityStore
{
    private const string KeyFileName = "identity.key.dpapi";
    private const string CertificateFileName = "identity.cert.der";
    private const string StateFileName = "state.json";
    private static readonly TimeSpan CertificateRenewalWindow = TimeSpan.FromDays(30);

    private readonly string _stateDirectory;

    public AgentIdentityStore(string stateDirectory)
    {
        _stateDirectory = stateDirectory;
    }

    public AgentIdentity LoadOrCreate()
    {
        Directory.CreateDirectory(_stateDirectory);

        var keyPath = Path.Combine(_stateDirectory, KeyFileName);
        var certificatePath = Path.Combine(_stateDirectory, CertificateFileName);
        var statePath = Path.Combine(_stateDirectory, StateFileName);

        var hasKey = File.Exists(keyPath);
        var hasCertificate = File.Exists(certificatePath);
        var hasState = File.Exists(statePath);
        if (!hasKey && !hasCertificate && !hasState)
        {
            return CreateIdentity(keyPath, certificatePath, statePath);
        }

        if (!hasKey || !hasState)
        {
            throw new InvalidDataException(
                $"Agent identity state in '{_stateDirectory}' is incomplete. Run the reset command to create a new identity.");
        }

        return LoadIdentity(keyPath, certificatePath, statePath, forceCertificateReissue: false);
    }

    public AgentIdentity RenewCertificate()
    {
        Directory.CreateDirectory(_stateDirectory);

        var keyPath = Path.Combine(_stateDirectory, KeyFileName);
        var certificatePath = Path.Combine(_stateDirectory, CertificateFileName);
        var statePath = Path.Combine(_stateDirectory, StateFileName);

        var hasKey = File.Exists(keyPath);
        var hasCertificate = File.Exists(certificatePath);
        var hasState = File.Exists(statePath);
        if (!hasKey && !hasCertificate && !hasState)
        {
            return CreateIdentity(keyPath, certificatePath, statePath);
        }

        if (!hasKey || !hasState)
        {
            throw new InvalidDataException(
                $"Agent identity state in '{_stateDirectory}' is incomplete. Run the reset command to create a new identity.");
        }

        return LoadIdentity(keyPath, certificatePath, statePath, forceCertificateReissue: true);
    }

    public AgentIdentity Reset()
    {
        Directory.CreateDirectory(_stateDirectory);

        var keyPath = Path.Combine(_stateDirectory, KeyFileName);
        var certificatePath = Path.Combine(_stateDirectory, CertificateFileName);
        var statePath = Path.Combine(_stateDirectory, StateFileName);
        return CreateIdentity(keyPath, certificatePath, statePath);
    }

    private AgentIdentity CreateIdentity(string keyPath, string certificatePath, string statePath)
    {
        var rsa = RSA.Create(2048);
        try
        {
            var (certificateDer, servingCertificate) = IssueCertificate(rsa);
            try
            {
                var pkcs8 = rsa.ExportPkcs8PrivateKey();
                byte[] protectedKey;
                try
                {
                    protectedKey = DpapiProtector.ProtectForCurrentUser(pkcs8);
                }
                finally
                {
                    CryptographicOperations.ZeroMemory(pkcs8);
                }

                var state = new AgentIdentityState(Guid.NewGuid());

                WriteAtomically(keyPath, protectedKey);
                WriteAtomically(certificatePath, certificateDer);
                WriteAtomically(statePath, JsonSerializer.SerializeToUtf8Bytes(state, JsonOptions));

                return new AgentIdentity(servingCertificate, state);
            }
            catch
            {
                servingCertificate.Dispose();
                throw;
            }
        }
        finally
        {
            rsa.Dispose();
        }
    }

    private AgentIdentity LoadIdentity(string keyPath, string certificatePath, string statePath, bool forceCertificateReissue)
    {
        var state = LoadState(statePath);
        using var rsa = LoadPrivateKey(keyPath);

        X509Certificate2? servingCertificate = null;
        if (!forceCertificateReissue && TryLoadCertificateForServing(certificatePath, rsa, out var existingCertificate))
        {
            servingCertificate = existingCertificate;
        }

        if (servingCertificate is null)
        {
            var (certificateDer, issuedCertificate) = IssueCertificate(rsa);
            WriteAtomically(certificatePath, certificateDer);
            servingCertificate = issuedCertificate;
        }

        return new AgentIdentity(servingCertificate, state);
    }

    private static AgentIdentityState LoadState(string statePath)
    {
        AgentIdentityState? state;
        try
        {
            state = JsonSerializer.Deserialize<AgentIdentityState>(File.ReadAllBytes(statePath), JsonOptions);
        }
        catch (JsonException exception)
        {
            throw new InvalidDataException(
                $"Agent state file '{statePath}' is invalid. Run the reset command to create a new identity.",
                exception);
        }

        if (state is null || state.DeviceId == Guid.Empty)
        {
            throw new InvalidDataException(
                $"Agent state file '{statePath}' has no device id. Run the reset command to create a new identity.");
        }

        return state;
    }

    private static RSA LoadPrivateKey(string keyPath)
    {
        byte[] pkcs8;
        try
        {
            var protectedKey = File.ReadAllBytes(keyPath);
            pkcs8 = DpapiProtector.UnprotectForCurrentUser(protectedKey);
        }
        catch (CryptographicException exception)
        {
            throw new InvalidDataException(
                $"The agent private key in '{keyPath}' could not be unprotected for the current Windows user. Run the reset command to create a new identity.",
                exception);
        }

        var rsa = RSA.Create();
        try
        {
            int bytesRead;
            try
            {
                rsa.ImportPkcs8PrivateKey(pkcs8, out bytesRead);
            }
            catch (CryptographicException exception)
            {
                throw new InvalidDataException(
                    $"The agent private key in '{keyPath}' is invalid. Run the reset command to create a new identity.",
                    exception);
            }

            if (bytesRead != pkcs8.Length)
            {
                throw new InvalidDataException("Unexpected trailing data in the protected private key.");
            }

            return rsa;
        }
        catch
        {
            rsa.Dispose();
            throw;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(pkcs8);
        }
    }

    private bool TryLoadCertificateForServing(string certificatePath, RSA rsa, out X509Certificate2? servingCertificate)
    {
        servingCertificate = null;
        if (!File.Exists(certificatePath))
        {
            return false;
        }

        try
        {
            var certificateDer = File.ReadAllBytes(certificatePath);
            using var publicCertificate = X509CertificateLoader.LoadCertificate(certificateDer);

            var certificateSpki = publicCertificate.PublicKey.ExportSubjectPublicKeyInfo();
            var keySpki = rsa.ExportSubjectPublicKeyInfo();
            if (!CryptographicOperations.FixedTimeEquals(certificateSpki, keySpki))
            {
                return false;
            }

            var renewAfter = DateTime.UtcNow.Add(CertificateRenewalWindow);
            if (publicCertificate.NotAfter.ToUniversalTime() <= renewAfter)
            {
                return false;
            }

            if (!HasRequiredSubjectAlternativeNames(publicCertificate))
            {
                return false;
            }

            using var certificateWithKey = publicCertificate.CopyWithPrivateKey(rsa);
            servingCertificate = ImportServingCertificate(certificateWithKey);
            return true;
        }
        catch (CryptographicException)
        {
            return false;
        }
        catch (IOException)
        {
            return false;
        }
        catch (UnauthorizedAccessException)
        {
            return false;
        }
    }

    private static (byte[] CertificateDer, X509Certificate2 ServingCertificate) IssueCertificate(RSA rsa)
    {
        var request = new CertificateRequest(
            "CN=" + AgentProtocol.ProductName,
            rsa,
            HashAlgorithmName.SHA256,
            RSASignaturePadding.Pkcs1);
        request.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, true));
        request.CertificateExtensions.Add(new X509KeyUsageExtension(
            X509KeyUsageFlags.DigitalSignature | X509KeyUsageFlags.KeyEncipherment,
            critical: true));
        request.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
            new OidCollection { new Oid("1.3.6.1.5.5.7.3.1") },
            critical: false));
        request.CertificateExtensions.Add(CreateSubjectAlternativeName());

        var now = DateTimeOffset.UtcNow;
        using var issuedCertificate = request.CreateSelfSigned(now.AddMinutes(-5), now.AddYears(1));
        var certificateDer = issuedCertificate.Export(X509ContentType.Cert);
        return (certificateDer, ImportServingCertificate(issuedCertificate));
    }

    private static X509Certificate2 ImportServingCertificate(X509Certificate2 certificateWithKey)
    {
        var password = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        var pfx = certificateWithKey.Export(X509ContentType.Pkcs12, password);
        try
        {
            return X509CertificateLoader.LoadPkcs12(
                pfx,
                password,
                X509KeyStorageFlags.UserKeySet | X509KeyStorageFlags.Exportable);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(pfx);
        }
    }

    private static X509Extension CreateSubjectAlternativeName()
    {
        var builder = new SubjectAlternativeNameBuilder();

        foreach (var dnsName in GetRequiredDnsNames())
        {
            builder.AddDnsName(dnsName);
        }

        foreach (var address in GetRequiredIpv4Addresses())
        {
            builder.AddIpAddress(address);
        }

        return builder.Build();
    }

    private static bool HasRequiredSubjectAlternativeNames(X509Certificate2 certificate)
    {
        var subjectAlternativeName = certificate.Extensions
            .OfType<X509SubjectAlternativeNameExtension>()
            .FirstOrDefault();
        if (subjectAlternativeName is null)
        {
            return false;
        }

        var dnsNames = new HashSet<string>(subjectAlternativeName.EnumerateDnsNames(), StringComparer.OrdinalIgnoreCase);
        var ipAddresses = new HashSet<IPAddress>(subjectAlternativeName.EnumerateIPAddresses());
        return GetRequiredDnsNames().All(dnsNames.Contains) &&
            GetRequiredIpv4Addresses().All(ipAddresses.Contains);
    }

    private static SortedSet<string> GetRequiredDnsNames()
    {
        var dnsNames = new SortedSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var name in new[] { Dns.GetHostName(), Environment.MachineName })
        {
            if (!string.IsNullOrWhiteSpace(name))
            {
                dnsNames.Add(name);
            }
        }

        return dnsNames;
    }

    private static SortedSet<IPAddress> GetRequiredIpv4Addresses()
    {
        var ipv4Addresses = new SortedSet<IPAddress>(Comparer<IPAddress>.Create(
            (left, right) => string.CompareOrdinal(left.ToString(), right.ToString())));
        ipv4Addresses.Add(IPAddress.Loopback);

        try
        {
            foreach (var address in Dns.GetHostAddresses(Dns.GetHostName()))
            {
                if (address.AddressFamily == AddressFamily.InterNetwork)
                {
                    ipv4Addresses.Add(address);
                }
            }
        }
        catch (SocketException)
        {
        }

        foreach (var networkInterface in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (networkInterface.OperationalStatus != OperationalStatus.Up)
            {
                continue;
            }

            foreach (var unicast in networkInterface.GetIPProperties().UnicastAddresses)
            {
                if (unicast.Address.AddressFamily == AddressFamily.InterNetwork)
                {
                    ipv4Addresses.Add(unicast.Address);
                }
            }
        }

        return ipv4Addresses;
    }

    private static void WriteAtomically(string path, byte[] contents)
    {
        var directory = Path.GetDirectoryName(path)!;
        var temporaryPath = Path.Combine(directory, $".{Path.GetFileName(path)}.{Guid.NewGuid():N}.tmp");
        try
        {
            File.WriteAllBytes(temporaryPath, contents);
            File.Move(temporaryPath, path, overwrite: true);
        }
        finally
        {
            if (File.Exists(temporaryPath))
            {
                File.Delete(temporaryPath);
            }
        }
    }

    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
}

internal sealed record AgentIdentityState(Guid DeviceId);

internal sealed class AgentIdentity : IDisposable
{
    public AgentIdentity(X509Certificate2 certificate, AgentIdentityState state)
    {
        Certificate = certificate;
        State = state;
    }

    public X509Certificate2 Certificate { get; }

    public AgentIdentityState State { get; }

    public void Dispose()
    {
        Certificate.Dispose();
    }
}
