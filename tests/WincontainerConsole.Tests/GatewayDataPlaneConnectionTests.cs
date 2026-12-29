using WincontainerConsole.Core;
using WincontainerConsole.Gateway;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class GatewayDataPlaneConnectionTests
{
    private const string ValidPin = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF";

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("0123")]
    [InlineData("0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDE")]
    [InlineData("0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEZ")]
    public void Invalid_or_missing_stored_pin_maps_to_identity_changed(string? pin)
    {
        var record = new DeviceRegistryRecord
        {
            Id = Guid.NewGuid().ToString("D"),
            Kind = GatewayProtocol.RemoteDeviceKind,
            DisplayName = "Remote",
            Host = "127.0.0.1",
            Port = 8443,
            PinnedSpkiSha256 = pin,
            ProtocolVersion = AgentProtocol.ProtocolVersion
        };

        var failure = GatewayDataPlane.ClassifyStoredConnection(record);

        Assert.NotNull(failure);
        Assert.Equal(409, failure.Value.StatusCode);
        Assert.Equal(GatewayProtocol.StateIdentityChanged, failure.Value.Error.Code);
        Assert.False(string.IsNullOrWhiteSpace(failure.Value.Error.Error));
    }

    [Fact]
    public void Missing_host_or_port_maps_to_device_offline()
    {
        var record = new DeviceRegistryRecord
        {
            Id = Guid.NewGuid().ToString("D"),
            Kind = GatewayProtocol.RemoteDeviceKind,
            DisplayName = "Remote",
            Host = "127.0.0.1",
            Port = null,
            PinnedSpkiSha256 = null,
            ProtocolVersion = AgentProtocol.ProtocolVersion
        };

        var failure = GatewayDataPlane.ClassifyStoredConnection(record);

        Assert.NotNull(failure);
        Assert.Equal(502, failure.Value.StatusCode);
        Assert.Equal(GatewayProtocol.StateDeviceOffline, failure.Value.Error.Code);
        Assert.False(string.IsNullOrWhiteSpace(failure.Value.Error.Error));
    }

    [Fact]
    public void Valid_stored_connection_needs_no_failure_response()
    {
        var record = new DeviceRegistryRecord
        {
            Id = Guid.NewGuid().ToString("D"),
            Kind = GatewayProtocol.RemoteDeviceKind,
            DisplayName = "Remote",
            Host = "127.0.0.1",
            Port = 8443,
            PinnedSpkiSha256 = ValidPin,
            ProtocolVersion = AgentProtocol.ProtocolVersion
        };

        Assert.Null(GatewayDataPlane.ClassifyStoredConnection(record));
    }
}
