using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class AgentIdentityLifecycleTests
{
    [Fact]
    public async Task Certificate_renewal_preserves_key_pair_device_identity_and_spki_fingerprint()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Certificate_renewal_preserves_key_pair_device_identity_and_spki_fingerprint));
        try
        {
            var initialPort = TestPaths.GetFreeTcpPort();
            byte[] originalCertificateDer;
            string originalSpki;
            string originalFingerprint;
            await using (var agent = await AgentProcess.StartAsync(initialPort, stateDirectory))
            {
                using var servedCertificate = TestPaths.GetServedCertificate(initialPort);
                originalCertificateDer = servedCertificate.RawData;
                originalSpki = TestPaths.ComputeFullSpkiSha256Hex(servedCertificate);
                originalFingerprint = TestPaths.FormatShortSpkiFingerprint(originalSpki);
            }

            var keyPath = Path.Combine(stateDirectory, "identity.key.dpapi");
            var certificatePath = Path.Combine(stateDirectory, "identity.cert.der");
            var statePath = Path.Combine(stateDirectory, "state.json");
            var keyBefore = await File.ReadAllBytesAsync(keyPath);
            var stateBefore = await File.ReadAllBytesAsync(statePath);

            var renewal = await AgentProcess.RunCliAsync(["agent", "renew-cert", "--state-dir", stateDirectory]);

            Assert.Equal(0, renewal.ExitCode);
            Assert.Equal(string.Empty, renewal.StandardError);
            using (var status = JsonDocument.Parse(renewal.StandardOutput))
            {
                Assert.Equal(originalFingerprint, status.RootElement.GetProperty("fingerprint").GetString());
                Assert.False(status.RootElement.GetProperty("paired").GetBoolean());
                Assert.Equal("1", status.RootElement.GetProperty("protocolVersion").GetString());
            }

            Assert.Equal(keyBefore, await File.ReadAllBytesAsync(keyPath));
            Assert.Equal(stateBefore, await File.ReadAllBytesAsync(statePath));

            var renewedCertificateDer = await File.ReadAllBytesAsync(certificatePath);
            Assert.NotEqual(originalCertificateDer, renewedCertificateDer);
            using (var renewedCertificate = X509CertificateLoader.LoadCertificate(renewedCertificateDer))
            {
                Assert.Equal(originalSpki, TestPaths.ComputeFullSpkiSha256Hex(renewedCertificate));
                Assert.Equal(originalFingerprint, TestPaths.FormatShortSpkiFingerprint(TestPaths.ComputeFullSpkiSha256Hex(renewedCertificate)));
            }

            var restartedPort = TestPaths.GetFreeTcpPort();
            await using (var restarted = await AgentProcess.StartAsync(restartedPort, stateDirectory))
            {
                using var servedAfterRestart = TestPaths.GetServedCertificate(restartedPort);
                Assert.Equal(renewedCertificateDer, servedAfterRestart.RawData);
                Assert.Equal(originalFingerprint, TestPaths.FormatShortSpkiFingerprint(TestPaths.ComputeFullSpkiSha256Hex(servedAfterRestart)));
            }
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    [Fact]
    public async Task Identity_reset_rotates_key_pair_device_id_and_spki_fingerprint_while_preserving_config()
    {
        var stateDirectory = TestPaths.NewTempDirectory(nameof(Identity_reset_rotates_key_pair_device_id_and_spki_fingerprint_while_preserving_config));
        try
        {
            await File.WriteAllTextAsync(
                Path.Combine(stateDirectory, "config.json"),
                """{"listenPort":6201,"upstream":"http://127.0.0.1:6202"}""");

            var initial = await AgentProcess.RunCliAsync(["agent", "status", "--state-dir", stateDirectory]);
            Assert.Equal(0, initial.ExitCode);

            var keyPath = Path.Combine(stateDirectory, "identity.key.dpapi");
            var certificatePath = Path.Combine(stateDirectory, "identity.cert.der");
            var statePath = Path.Combine(stateDirectory, "state.json");
            var originalKey = await File.ReadAllBytesAsync(keyPath);
            var originalCertificate = await File.ReadAllBytesAsync(certificatePath);
            var originalDeviceId = ReadDeviceId(await File.ReadAllTextAsync(statePath));
            using var originalCert = X509CertificateLoader.LoadCertificate(originalCertificate);
            var originalSpki = TestPaths.ComputeFullSpkiSha256Hex(originalCert);

            var reset = await AgentProcess.RunCliAsync(["agent", "reset", "--state-dir", stateDirectory]);

            Assert.Equal(0, reset.ExitCode);
            Assert.Equal(string.Empty, reset.StandardError);
            using (var status = JsonDocument.Parse(reset.StandardOutput))
            {
                Assert.False(status.RootElement.GetProperty("paired").GetBoolean());
                Assert.Equal("https://0.0.0.0:6201", status.RootElement.GetProperty("listener").GetString());
                Assert.Equal("http://127.0.0.1:6202", status.RootElement.GetProperty("upstream").GetString());
                Assert.Equal("1", status.RootElement.GetProperty("protocolVersion").GetString());

                var resetCertificate = await File.ReadAllBytesAsync(certificatePath);
                using var resetCert = X509CertificateLoader.LoadCertificate(resetCertificate);
                var resetSpki = TestPaths.ComputeFullSpkiSha256Hex(resetCert);
                Assert.NotEqual(originalSpki, resetSpki);
                Assert.Equal(
                    TestPaths.FormatShortSpkiFingerprint(resetSpki),
                    status.RootElement.GetProperty("fingerprint").GetString());
                Assert.NotEqual(
                    TestPaths.FormatShortSpkiFingerprint(originalSpki),
                    status.RootElement.GetProperty("fingerprint").GetString());
            }

            var resetKey = await File.ReadAllBytesAsync(keyPath);
            var resetCertificateBytes = await File.ReadAllBytesAsync(certificatePath);
            var resetDeviceId = ReadDeviceId(await File.ReadAllTextAsync(statePath));
            Assert.NotEqual(originalKey, resetKey);
            Assert.NotEqual(originalCertificate, resetCertificateBytes);
            Assert.NotEqual(originalDeviceId, resetDeviceId);
            Assert.NotEqual(Guid.Empty, resetDeviceId);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(stateDirectory);
        }
    }

    private static Guid ReadDeviceId(string stateJson)
    {
        using var document = JsonDocument.Parse(stateJson);
        return document.RootElement.GetProperty("deviceId").GetGuid();
    }
}
