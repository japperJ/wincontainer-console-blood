using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Http;

namespace WincontainerConsole.Agent;

internal sealed class AgentTokenAuthenticator
{
    private readonly AgentStateStore _stateStore;

    public AgentTokenAuthenticator(string stateDirectory)
    {
        _stateStore = new AgentStateStore(stateDirectory);
    }

    public bool IsAuthorized(HttpRequest request)
    {
        var authorization = request.Headers.Authorization;
        if (authorization.Count != 1)
        {
            return false;
        }

        var value = authorization.ToString();
        const string prefix = "Bearer ";
        if (!value.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        var token = value[prefix.Length..];
        if (token.Length == 0 || token.Any(char.IsWhiteSpace))
        {
            return false;
        }

        AgentIdentityState state;
        try
        {
            state = _stateStore.Load();
        }
        catch (Exception exception) when (exception is IOException or InvalidDataException or UnauthorizedAccessException)
        {
            return false;
        }

        if (!state.IsPaired)
        {
            return false;
        }

        try
        {
            var expectedHash = Convert.FromHexString(state.DeviceTokenHash!);
            var submittedHash = SHA256.HashData(Encoding.UTF8.GetBytes(token));
            return CryptographicOperations.FixedTimeEquals(expectedHash, submittedHash);
        }
        catch (FormatException)
        {
            return false;
        }
    }
}
