using System.Net;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text.Json;
using System.Text.Json.Nodes;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class GatewayRegistryTests
{
    [Fact]
    public async Task Gateway_protects_registry_directory_with_only_current_user_acl()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_protects_registry_directory_with_only_current_user_acl));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);
            Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/devices")).StatusCode);

            var directorySecurity = new DirectoryInfo(stateDirectory).GetAccessControl();
            Assert.True(directorySecurity.AreAccessRulesProtected);
            var rules = directorySecurity.GetAccessRules(
                includeExplicit: true,
                includeInherited: true,
                typeof(SecurityIdentifier));
            var currentUser = WindowsIdentity.GetCurrent().User!;
            var ruleList = rules.Cast<FileSystemAccessRule>().ToArray();
            Assert.NotEmpty(ruleList);
            Assert.All(ruleList, rule =>
            {
                Assert.Equal(currentUser, rule.IdentityReference);
                Assert.Equal(AccessControlType.Allow, rule.AccessControlType);
                Assert.Equal(FileSystemRights.FullControl, rule.FileSystemRights);
                Assert.Equal(InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, rule.InheritanceFlags);
            });

            var registryFileSecurity = new FileInfo(Path.Combine(stateDirectory, "registry.json")).GetAccessControl();
            var fileRules = registryFileSecurity.GetAccessRules(
                includeExplicit: true,
                includeInherited: true,
                typeof(SecurityIdentifier)).Cast<FileSystemAccessRule>().ToArray();
            Assert.NotEmpty(fileRules);
            Assert.All(fileRules, rule => Assert.Equal(currentUser, rule.IdentityReference));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Theory]
    [InlineData("unknown-device")]
    [InlineData("not-a-guid")]
    [InlineData("")]
    public async Task Gateway_falls_back_to_local_when_persisted_active_device_is_missing_or_invalid(string activeDeviceId)
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_falls_back_to_local_when_persisted_active_device_is_missing_or_invalid));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            await using (var gateway = await GatewayProcess.StartAsync(port, stateDirectory))
            {
                using var client = new GatewayClient(port);
                Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/devices")).StatusCode);
            }

            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var document = JsonNode.Parse(await File.ReadAllTextAsync(registryPath))!.AsObject();
            document["activeDeviceId"] = activeDeviceId;
            await File.WriteAllTextAsync(registryPath, document.ToJsonString());

            await using (var restarted = await GatewayProcess.StartAsync(port, stateDirectory))
            {
                using var client = new GatewayClient(port);
                var response = await client.GetAsync("/api/devices");
                Assert.Equal(HttpStatusCode.OK, response.StatusCode);
                var body = response.Json();
                Assert.Equal("local", body.GetProperty("activeDeviceId").GetString());
                Assert.Equal("local", body.GetProperty("devices")[0].GetProperty("id").GetString());
                Assert.Equal("local", body.GetProperty("devices")[0].GetProperty("kind").GetString());
                Assert.Equal("This PC", body.GetProperty("devices")[0].GetProperty("displayName").GetString());
            }

            using var persisted = JsonDocument.Parse(await File.ReadAllTextAsync(registryPath));
            Assert.Equal("local", persisted.RootElement.GetProperty("activeDeviceId").GetString());
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_restores_canonical_local_device_details_from_registry_file()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_restores_canonical_local_device_details_from_registry_file));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            await using (var gateway = await GatewayProcess.StartAsync(port, stateDirectory))
            {
                using var client = new GatewayClient(port);
                Assert.Equal(HttpStatusCode.OK, (await client.GetAsync("/api/devices")).StatusCode);
            }

            var registryPath = Path.Combine(stateDirectory, "registry.json");
            var document = JsonNode.Parse(await File.ReadAllTextAsync(registryPath))!.AsObject();
            var local = document["devices"]![0]!.AsObject();
            local["displayName"] = "Tampered Name";
            local["host"] = "192.168.1.50";
            local["port"] = 5443;
            await File.WriteAllTextAsync(registryPath, document.ToJsonString());

            await using (var restarted = await GatewayProcess.StartAsync(port, stateDirectory))
            {
                using var client = new GatewayClient(port);
                var body = (await client.GetAsync("/api/devices")).Json();
                var restored = body.GetProperty("devices")[0];
                Assert.Equal("This PC", restored.GetProperty("displayName").GetString());
                foreach (var forbidden in new[] { "host", "port", "pinnedSpkiSha256", "protectedDeviceToken", "deviceToken" })
                {
                    Assert.False(restored.TryGetProperty(forbidden, out _));
                }
            }

            using var persisted = JsonDocument.Parse(await File.ReadAllTextAsync(registryPath));
            var persistedLocal = persisted.RootElement.GetProperty("devices")[0];
            Assert.Equal("local", persistedLocal.GetProperty("id").GetString());
            Assert.Equal("local", persistedLocal.GetProperty("kind").GetString());
            Assert.Equal("This PC", persistedLocal.GetProperty("displayName").GetString());
            foreach (var forbidden in new[] { "host", "port", "pinnedSpkiSha256", "protectedDeviceToken" })
            {
                Assert.False(persistedLocal.TryGetProperty(forbidden, out _));
            }
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Theory]
    [InlineData("0.0.0.0")]
    [InlineData("::")]
    [InlineData("192.168.1.20")]
    public async Task Gateway_refuses_non_loopback_bind_addresses(string bind)
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_refuses_non_loopback_bind_addresses));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            var result = await AgentProcess.RunCliAsync(
                ["gateway", "--state-dir", stateDirectory, "--port", port.ToString(System.Globalization.CultureInfo.InvariantCulture), "--bind", bind]);

            Assert.Equal(2, result.ExitCode);
            Assert.Contains("loopback", result.StandardError, StringComparison.OrdinalIgnoreCase);
            Assert.False(IsPortListening(port));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_serves_no_console_ui()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_serves_no_console_ui));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);

            foreach (var path in new[] { "/", "/index.html", "/app.js", "/ui" })
            {
                var response = await client.GetAsync(path);
                Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
            }
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    [Fact]
    public async Task Gateway_defaults_to_loopback_port_5444()
    {
        Assert.False(IsPortListening(5444), "Port 5444 is already in use in the test environment.");

        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_defaults_to_loopback_port_5444));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port: null, stateDirectory);
            Assert.Equal(5444, gateway.Port);
            using var client = new GatewayClient(5444);
            var response = await client.GetAsync("/api/devices");
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }

    private static bool IsPortListening(int port)
    {
        try
        {
            using var listener = new System.Net.Sockets.TcpListener(IPAddress.Loopback, port);
            listener.Start();
            return false;
        }
        catch (System.Net.Sockets.SocketException)
        {
            return true;
        }
    }

    [Fact]
    public async Task Gateway_lists_immutable_local_device_and_creates_registry_on_startup()
    {
        var tempDirectory = TestPaths.NewTempDirectory(nameof(Gateway_lists_immutable_local_device_and_creates_registry_on_startup));
        var stateDirectory = Path.Combine(tempDirectory, "gateway-state");
        var port = TestPaths.GetFreeTcpPort();
        try
        {
            await using var gateway = await GatewayProcess.StartAsync(port, stateDirectory);
            using var client = new GatewayClient(port);

            var response = await client.GetAsync("/api/devices");

            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            var body = response.Json();
            Assert.Equal("local", body.GetProperty("activeDeviceId").GetString());
            var devices = body.GetProperty("devices");
            Assert.Equal(1, devices.GetArrayLength());
            var local = devices[0];
            Assert.Equal("local", local.GetProperty("id").GetString());
            Assert.Equal("local", local.GetProperty("kind").GetString());
            Assert.Equal("This PC", local.GetProperty("displayName").GetString());
            foreach (var forbidden in new[] { "host", "port", "pinnedSpkiSha256", "protectedDeviceToken", "deviceToken" })
            {
                Assert.False(local.TryGetProperty(forbidden, out _), $"Local device must not expose '{forbidden}'.");
            }

            Assert.True(File.Exists(Path.Combine(stateDirectory, "registry.json")));
        }
        finally
        {
            TestPaths.TryDeleteDirectory(tempDirectory);
        }
    }
}
