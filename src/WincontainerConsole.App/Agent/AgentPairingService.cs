using System.Globalization;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Http;
using WincontainerConsole.Core;

namespace WincontainerConsole.Agent;

internal sealed record AgentPairingTicket(string PairingCode, string LanUrl, DateTimeOffset ExpiresAt);

internal sealed record AgentPairingResult(int StatusCode, AgentPairResponse? Response, AgentError? Error)
{
    public static AgentPairingResult Success(AgentPairResponse response) => new(StatusCodes.Status200OK, response, null);

    public static AgentPairingResult Failure(int statusCode, string error, string code) =>
        new(statusCode, null, new AgentError(error, code));
}

internal static class AgentPairingService
{
    public static readonly TimeSpan PairingCodeLifetime = TimeSpan.FromMinutes(5);
    private const string PairingCodeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

    public static AgentPairingTicket IssuePairingCode(string stateDirectory, int listenPort)
    {
        var code = GeneratePairingCode();
        var expiresAt = DateTimeOffset.UtcNow.Add(PairingCodeLifetime);
        var codeHash = HashSecret(code);
        var store = new AgentStateStore(stateDirectory);
        store.Update(state => state with
        {
            PairingCodeHash = codeHash,
            PairingCodeExpiresAt = expiresAt
        });

        return new AgentPairingTicket(code, BuildLanUrl(listenPort), expiresAt);
    }

    public static AgentPairingResult TryPair(string stateDirectory, string? pairingCode)
    {
        if (string.IsNullOrWhiteSpace(pairingCode))
        {
            return InvalidCode();
        }

        var normalizedCode = pairingCode.Trim().ToUpperInvariant();
        var submittedHash = HashSecret(normalizedCode);
        var store = new AgentStateStore(stateDirectory);
        var result = InvalidCode();
        store.Update(state =>
        {
            if (state.PairingCodeHash is not null && HashesMatch(state.PairingCodeHash, submittedHash))
            {
                if (state.PairingCodeExpiresAt is null || state.PairingCodeExpiresAt <= DateTimeOffset.UtcNow)
                {
                    result = AgentPairingResult.Failure(
                        StatusCodes.Status410Gone,
                        "The pairing code has expired.",
                        "pairing-code-expired");
                    return state with
                    {
                        PairingCodeHash = null,
                        PairingCodeExpiresAt = null
                    };
                }

                var token = Convert.ToBase64String(RandomNumberGenerator.GetBytes(32));
                result = AgentPairingResult.Success(
                    new AgentPairResponse(state.DeviceId, token, AgentProtocol.ProtocolVersion));
                return state with
                {
                    DeviceTokenHash = HashSecret(token),
                    PairingCodeHash = null,
                    PairingCodeExpiresAt = null,
                    LastConsumedPairingCodeHash = submittedHash
                };
            }

            if (state.LastConsumedPairingCodeHash is not null &&
                HashesMatch(state.LastConsumedPairingCodeHash, submittedHash))
            {
                result = AgentPairingResult.Failure(
                    StatusCodes.Status409Conflict,
                    "The pairing code has already been used.",
                    "pairing-code-used");
            }

            return state;
        });

        return result;
    }

    public static void Unpair(string stateDirectory)
    {
        var store = new AgentStateStore(stateDirectory);
        store.Update(state => state with
        {
            DeviceTokenHash = null,
            PairingCodeHash = null,
            PairingCodeExpiresAt = null,
            LastConsumedPairingCodeHash = null
        });
    }

    private static AgentPairingResult InvalidCode() => AgentPairingResult.Failure(
        StatusCodes.Status400BadRequest,
        "The pairing code is invalid.",
        "invalid-pairing-code");

    public static string HashSecret(string value)
    {
        var digest = SHA256.HashData(Encoding.UTF8.GetBytes(value));
        return Convert.ToHexString(digest);
    }

    private static bool HashesMatch(string expectedHex, string actualHex)
    {
        if (expectedHex.Length != actualHex.Length)
        {
            return false;
        }

        try
        {
            return CryptographicOperations.FixedTimeEquals(
                Convert.FromHexString(expectedHex),
                Convert.FromHexString(actualHex));
        }
        catch (FormatException)
        {
            return false;
        }
    }

    private static string GeneratePairingCode()
    {
        var characters = new char[8];
        for (var index = 0; index < characters.Length; index++)
        {
            characters[index] = PairingCodeAlphabet[RandomNumberGenerator.GetInt32(PairingCodeAlphabet.Length)];
        }

        return new string(characters);
    }

    private static string BuildLanUrl(int listenPort)
    {
        var addresses = new SortedSet<IPAddress>(Comparer<IPAddress>.Create(
            (left, right) => string.CompareOrdinal(left.ToString(), right.ToString())));
        try
        {
            foreach (var networkInterface in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (networkInterface.OperationalStatus != OperationalStatus.Up ||
                    networkInterface.NetworkInterfaceType == NetworkInterfaceType.Loopback)
                {
                    continue;
                }

                foreach (var unicast in networkInterface.GetIPProperties().UnicastAddresses)
                {
                    if (unicast.Address.AddressFamily != AddressFamily.InterNetwork ||
                        IPAddress.IsLoopback(unicast.Address))
                    {
                        continue;
                    }

                    var bytes = unicast.Address.GetAddressBytes();
                    if (bytes[0] == 169 && bytes[1] == 254)
                    {
                        continue;
                    }

                    addresses.Add(unicast.Address);
                }
            }
        }
        catch (NetworkInformationException)
        {
        }

        var address = addresses.FirstOrDefault() ?? IPAddress.Loopback;
        return $"https://{address}:{listenPort.ToString(CultureInfo.InvariantCulture)}";
    }
}
