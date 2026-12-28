using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;

namespace WincontainerConsole;

internal static class LanNetwork
{
    public static SortedSet<IPAddress> CreateIpv4AddressSet() =>
        new(Comparer<IPAddress>.Create(
            (left, right) => string.CompareOrdinal(left.ToString(), right.ToString())));

    public static IEnumerable<IPAddress> GetUpInterfaceIpv4Addresses(
        bool excludeLoopbackInterfaces,
        bool excludeLinkLocal)
    {
        foreach (var networkInterface in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (networkInterface.OperationalStatus != OperationalStatus.Up ||
                (excludeLoopbackInterfaces && networkInterface.NetworkInterfaceType == NetworkInterfaceType.Loopback))
            {
                continue;
            }

            foreach (var unicast in networkInterface.GetIPProperties().UnicastAddresses)
            {
                var address = unicast.Address;
                if (address.AddressFamily != AddressFamily.InterNetwork ||
                    (excludeLoopbackInterfaces && IPAddress.IsLoopback(address)))
                {
                    continue;
                }

                if (excludeLinkLocal)
                {
                    var bytes = address.GetAddressBytes();
                    if (bytes[0] == 169 && bytes[1] == 254)
                    {
                        continue;
                    }
                }

                yield return address;
            }
        }
    }
}
