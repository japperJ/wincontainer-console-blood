using System.Net;
using System.Net.NetworkInformation;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class AgentIdentityTests
{
    [Fact]
    public async Task First_run_generates_DPAPI_protected_identity_and_serves_minimal_health()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(First_run_generates_DPAPI_protected_identity_and_serves_minimal_health));
        try
        {
            var port = TestPaths.GetFreeTcpPort();
            await using var agent = await AgentProcess.StartAsync(port, stateDirectory);

            using var client = TestPaths.CreateAgentHttpClient();
            using var response = await client.GetAsync($"https://127.0.0.1:{port}/agent/health");
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);

            using var health = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
            var properties = health.RootElement.EnumerateObject().ToList();
            Assert.Equal(3, properties.Count);
            Assert.Contains(properties, property => property.Name == "product");
            Assert.Contains(properties, property => property.Name == "protocolVersion");
            Assert.Contains(properties, property => property.Name == "version");
            Assert.Equal("Wincontainer Companion Agent", health.RootElement.GetProperty("product").GetString());
            Assert.Equal("1", health.RootElement.GetProperty("protocolVersion").GetString());
            Assert.Equal(ConsoleBuildInfo.Version, health.RootElement.GetProperty("version").GetString());

            var activeListeners = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners();
            Assert.Contains(new IPEndPoint(IPAddress.Any, port), activeListeners);

            using var certificate = TestPaths.GetServedCertificate(port);
            var keyPath = Path.Combine(stateDirectory, "identity.key.dpapi");
            Assert.True(File.Exists(keyPath), $"Expected DPAPI-protected key file at '{keyPath}'.");

            var protectedBlob = await File.ReadAllBytesAsync(keyPath);
            var privateKeyBytes = ProtectedData.Unprotect(protectedBlob, optionalEntropy: null, DataProtectionScope.CurrentUser);
            Assert.NotEqual(protectedBlob, privateKeyBytes);
            Assert.DoesNotContain("-----BEGIN", Encoding.ASCII.GetString(protectedBlob));

            foreach (var file in Directory.GetFiles(stateDirectory, "*", SearchOption.AllDirectories))
            {
                var contents = await File.ReadAllBytesAsync(file);
                Assert.False(
                    TestPaths.ContainsSubsequence(contents, privateKeyBytes),
                    $"Plaintext private key bytes were found in '{file}'.");
                Assert.DoesNotContain("BEGIN PRIVATE KEY", Encoding.ASCII.GetString(contents));
                Assert.DoesNotContain("BEGIN RSA PRIVATE KEY", Encoding.ASCII.GetString(contents));
            }

            using var rsa = RSA.Create();
            rsa.ImportPkcs8PrivateKey(privateKeyBytes, out var bytesRead);
            Assert.Equal(privateKeyBytes.Length, bytesRead);
            Assert.Equal(
                certificate.PublicKey.ExportSubjectPublicKeyInfo(),
                rsa.ExportSubjectPublicKeyInfo());
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    [Fact]
    public async Task First_run_certificate_is_self_signed_with_hostname_and_current_ipv4_sans()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(First_run_certificate_is_self_signed_with_hostname_and_current_ipv4_sans));
        try
        {
            var port = TestPaths.GetFreeTcpPort();
            await using var agent = await AgentProcess.StartAsync(port, stateDirectory);

            using var certificate = TestPaths.GetServedCertificate(port);
            Assert.Equal(certificate.SubjectName.Name, certificate.IssuerName.Name);
            Assert.True(certificate.NotBefore.ToUniversalTime() <= DateTime.UtcNow);
            Assert.True(certificate.NotAfter.ToUniversalTime() > DateTime.UtcNow.AddMonths(6));

            var subjectAlternativeName = Assert.Single(
                certificate.Extensions.OfType<X509SubjectAlternativeNameExtension>());
            var dnsNames = subjectAlternativeName.EnumerateDnsNames().ToList();
            var ipAddresses = subjectAlternativeName.EnumerateIPAddresses().ToList();

            foreach (var expectedHostName in new[] { Dns.GetHostName(), Environment.MachineName }.Distinct(StringComparer.OrdinalIgnoreCase))
            {
                Assert.Contains(dnsNames, actual => string.Equals(actual, expectedHostName, StringComparison.OrdinalIgnoreCase));
            }

            var expectedAddresses = GetCurrentIpv4Addresses();
            foreach (var expectedAddress in expectedAddresses)
            {
                Assert.Contains(ipAddresses, actual => actual.Equals(expectedAddress));
            }

            if (expectedAddresses.Any(address => !IPAddress.IsLoopback(address)))
            {
                Assert.Contains(ipAddresses, address => !IPAddress.IsLoopback(address));
            }
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    private static HashSet<IPAddress> GetCurrentIpv4Addresses()
    {
        var addresses = new HashSet<IPAddress> { IPAddress.Loopback };
        foreach (var networkInterface in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (networkInterface.OperationalStatus != OperationalStatus.Up)
            {
                continue;
            }

            foreach (var unicast in networkInterface.GetIPProperties().UnicastAddresses)
            {
                if (unicast.Address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
                {
                    addresses.Add(unicast.Address);
                }
            }
        }

        try
        {
            foreach (var address in Dns.GetHostAddresses(Dns.GetHostName()))
            {
                if (address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
                {
                    addresses.Add(address);
                }
            }
        }
        catch (System.Net.Sockets.SocketException)
        {
        }

        return addresses;
    }
}
