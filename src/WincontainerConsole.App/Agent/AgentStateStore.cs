using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace WincontainerConsole.Agent;

internal sealed class AgentStateStore
{
    private const string StateFileName = "state.json";
    private const string LockFileName = "state.lock";
    private static readonly TimeSpan LockTimeout = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan LockRetryDelay = TimeSpan.FromMilliseconds(10);

    private readonly string _stateDirectory;
    private readonly string _statePath;
    private readonly string _lockPath;

    public AgentStateStore(string stateDirectory)
    {
        _stateDirectory = stateDirectory;
        _statePath = Path.Combine(stateDirectory, StateFileName);
        _lockPath = Path.Combine(stateDirectory, LockFileName);
    }

    public string StatePath => _statePath;

    public AgentIdentityState Load()
    {
        using var stateLock = AcquireLock();
        return ReadCore();
    }

    public AgentIdentityState Update(Func<AgentIdentityState, AgentIdentityState> mutate)
    {
        using var stateLock = AcquireLock();
        var current = ReadCore();
        var updated = mutate(current);
        WriteCore(updated);
        return updated;
    }

    public AgentIdentityState Replace(AgentIdentityState state)
    {
        using var stateLock = AcquireLock();
        WriteCore(state);
        return state;
    }

    private AgentIdentityState ReadCore()
    {
        AgentIdentityState? state;
        try
        {
            if (!File.Exists(_statePath))
            {
                throw new FileNotFoundException($"Agent state file '{_statePath}' was not found.", _statePath);
            }

            state = JsonSerializer.Deserialize<AgentIdentityState>(File.ReadAllBytes(_statePath), JsonOptions);
        }
        catch (JsonException exception)
        {
            throw new InvalidDataException(
                $"Agent state file '{_statePath}' is invalid. Run the reset command to create a new identity.",
                exception);
        }

        if (state is null || state.DeviceId == Guid.Empty)
        {
            throw new InvalidDataException(
                $"Agent state file '{_statePath}' has no device id. Run the reset command to create a new identity.");
        }

        if (!IsValidHashOrNull(state.DeviceTokenHash) ||
            !IsValidHashOrNull(state.PairingCodeHash) ||
            !IsValidHashOrNull(state.LastConsumedPairingCodeHash))
        {
            throw new InvalidDataException(
                $"Agent state file '{_statePath}' contains an invalid token hash. Run the reset command to create a new identity.");
        }

        return state;
    }

    private void WriteCore(AgentIdentityState state)
    {
        Directory.CreateDirectory(_stateDirectory);
        var contents = JsonSerializer.SerializeToUtf8Bytes(state, JsonOptions);
        var temporaryPath = Path.Combine(_stateDirectory, $".{StateFileName}.{Guid.NewGuid():N}.tmp");
        try
        {
            File.WriteAllBytes(temporaryPath, contents);
            File.Move(temporaryPath, _statePath, overwrite: true);
        }
        finally
        {
            if (File.Exists(temporaryPath))
            {
                File.Delete(temporaryPath);
            }
        }
    }

    private FileStream AcquireLock()
    {
        Directory.CreateDirectory(_stateDirectory);
        var stopwatch = Stopwatch.StartNew();
        while (true)
        {
            try
            {
                return new FileStream(_lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            }
            catch (IOException exception) when (stopwatch.Elapsed < LockTimeout)
            {
                Thread.Sleep(LockRetryDelay);
                _ = exception;
            }
            catch (IOException exception)
            {
                throw new IOException(
                    $"Could not acquire the agent state lock for '{_stateDirectory}'.",
                    exception);
            }
        }
    }

    private static bool IsValidHashOrNull(string? hash)
    {
        if (hash is null)
        {
            return true;
        }

        if (hash.Length != 64)
        {
            return false;
        }

        foreach (var character in hash)
        {
            if (!Uri.IsHexDigit(character))
            {
                return false;
            }
        }

        return true;
    }

    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };
}

internal sealed record AgentIdentityState
{
    public AgentIdentityState()
    {
    }

    public AgentIdentityState(Guid deviceId)
    {
        DeviceId = deviceId;
    }

    public Guid DeviceId { get; init; }

    public string? DeviceTokenHash { get; init; }

    public string? PairingCodeHash { get; init; }

    public DateTimeOffset? PairingCodeExpiresAt { get; init; }

    public string? LastConsumedPairingCodeHash { get; init; }

    [JsonIgnore]
    public bool IsPaired => !string.IsNullOrWhiteSpace(DeviceTokenHash);
}
