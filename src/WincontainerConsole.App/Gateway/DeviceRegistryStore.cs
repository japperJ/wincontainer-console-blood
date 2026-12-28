using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Serialization;
using WincontainerConsole.Core;

namespace WincontainerConsole.Gateway;

internal sealed class DeviceRegistryStore
{
    private const string RegistryFileName = "registry.json";
    private const string LockFileName = "registry.lock";
    private static readonly TimeSpan LockTimeout = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan LockRetryDelay = TimeSpan.FromMilliseconds(10);

    private readonly string _stateDirectory;
    private readonly string _registryPath;
    private readonly string _lockPath;
    private readonly object _sync = new();
    private DeviceRegistryDocument _document = DeviceRegistryDocument.CreateDefault();

    public DeviceRegistryStore(string stateDirectory)
    {
        _stateDirectory = stateDirectory;
        _registryPath = Path.Combine(stateDirectory, RegistryFileName);
        _lockPath = Path.Combine(stateDirectory, LockFileName);
    }

    public string RegistryPath => _registryPath;

    public void Initialize()
    {
        DirectoryProtection.EnsureProtectedDirectory(_stateDirectory);
        using var registryLock = AcquireLock();
        if (File.Exists(_registryPath))
        {
            var (document, changed) = LoadAndNormalizeCore();
            _document = document;
            if (changed)
            {
                WriteCore(_document);
            }
        }
        else
        {
            _document = DeviceRegistryDocument.CreateDefault();
            WriteCore(_document);
        }
    }

    public DeviceListResponse GetDeviceList()
    {
        lock (_sync)
        {
            return new DeviceListResponse(
                _document.ActiveDeviceId,
                _document.Devices.Select(ToDto).ToArray());
        }
    }

    public DeviceRegistryRecord? GetRemoteDevice(string deviceId)
    {
        lock (_sync)
        {
            var record = _document.Devices.FirstOrDefault(device =>
                device.Kind == GatewayProtocol.RemoteDeviceKind &&
                string.Equals(device.Id, deviceId, StringComparison.Ordinal));
            return record is null ? null : Clone(record);
        }
    }

    public bool TryDeleteRemoteDevice(string deviceId, out string activeDeviceId)
    {
        lock (_sync)
        {
            if (!_document.Devices.Any(device =>
                    device.Kind == GatewayProtocol.RemoteDeviceKind &&
                    string.Equals(device.Id, deviceId, StringComparison.Ordinal)))
            {
                activeDeviceId = _document.ActiveDeviceId;
                return false;
            }

            var remaining = _document.Devices
                .Where(device => !(device.Kind == GatewayProtocol.RemoteDeviceKind &&
                    string.Equals(device.Id, deviceId, StringComparison.Ordinal)))
                .Select(Clone)
                .ToList();
            var active = string.Equals(_document.ActiveDeviceId, deviceId, StringComparison.Ordinal)
                ? GatewayProtocol.LocalDeviceId
                : _document.ActiveDeviceId;
            var document = new DeviceRegistryDocument
            {
                SchemaVersion = 1,
                ActiveDeviceId = active,
                Devices = remaining
            };
            WriteCore(document);
            _document = document;
            activeDeviceId = active;
            return true;
        }
    }

    public DeviceRegistryRecord? UpdateRemoteDevice(
        string deviceId,
        string displayName,
        string host,
        int port,
        DateTimeOffset timestamp)
    {
        lock (_sync)
        {
            var index = _document.Devices.FindIndex(device =>
                device.Kind == GatewayProtocol.RemoteDeviceKind &&
                string.Equals(device.Id, deviceId, StringComparison.Ordinal));
            if (index < 0)
            {
                return null;
            }

            var devices = _document.Devices.Select(Clone).ToList();
            var existing = devices[index];
            var updated = new DeviceRegistryRecord
            {
                Id = existing.Id,
                Kind = existing.Kind,
                DisplayName = displayName,
                Host = host,
                Port = port,
                PinnedSpkiSha256 = existing.PinnedSpkiSha256,
                ProtectedDeviceToken = existing.ProtectedDeviceToken,
                ProtocolVersion = existing.ProtocolVersion,
                AddedAt = existing.AddedAt,
                UpdatedAt = timestamp,
                PairedAt = existing.PairedAt
            };
            devices[index] = updated;
            var document = new DeviceRegistryDocument
            {
                SchemaVersion = 1,
                ActiveDeviceId = _document.ActiveDeviceId,
                Devices = devices
            };
            WriteCore(document);
            _document = document;
            return Clone(updated);
        }
    }

    public bool TrySetActiveDevice(string deviceId)
    {
        lock (_sync)
        {
            var exists = deviceId == GatewayProtocol.LocalDeviceId ||
                _document.Devices.Any(device =>
                    device.Kind == GatewayProtocol.RemoteDeviceKind &&
                    string.Equals(device.Id, deviceId, StringComparison.Ordinal));
            if (!exists)
            {
                return false;
            }

            if (string.Equals(_document.ActiveDeviceId, deviceId, StringComparison.Ordinal))
            {
                return true;
            }

            var document = new DeviceRegistryDocument
            {
                SchemaVersion = 1,
                ActiveDeviceId = deviceId,
                Devices = _document.Devices.Select(Clone).ToList()
            };
            WriteCore(document);
            _document = document;
            return true;
        }
    }

    public (DeviceRegistryRecord Record, bool Created) UpsertPairedDevice(
        string deviceId,
        string displayName,
        string host,
        int port,
        string fullPinHex,
        string protectedDeviceToken,
        string protocolVersion,
        DateTimeOffset timestamp)
    {
        lock (_sync)
        {
            var devices = _document.Devices.Select(Clone).ToList();
            var existingIndex = devices.FindIndex(device =>
                device.Kind == GatewayProtocol.RemoteDeviceKind &&
                string.Equals(device.Id, deviceId, StringComparison.Ordinal));
            var created = existingIndex < 0;
            var record = new DeviceRegistryRecord
            {
                Id = deviceId,
                Kind = GatewayProtocol.RemoteDeviceKind,
                DisplayName = displayName,
                Host = host,
                Port = port,
                PinnedSpkiSha256 = fullPinHex,
                ProtectedDeviceToken = protectedDeviceToken,
                ProtocolVersion = protocolVersion,
                AddedAt = created ? timestamp : devices[existingIndex].AddedAt ?? timestamp,
                UpdatedAt = timestamp,
                PairedAt = timestamp
            };

            if (created)
            {
                devices.Add(record);
            }
            else
            {
                devices[existingIndex] = record;
            }

            var document = new DeviceRegistryDocument
            {
                SchemaVersion = 1,
                ActiveDeviceId = _document.ActiveDeviceId,
                Devices = devices
            };
            WriteCore(document);
            _document = document;
            return (Clone(record), created);
        }
    }

    internal static DeviceRegistryRecord Clone(DeviceRegistryRecord record) => new()
    {
        Id = record.Id,
        Kind = record.Kind,
        DisplayName = record.DisplayName,
        Host = record.Host,
        Port = record.Port,
        PinnedSpkiSha256 = record.PinnedSpkiSha256,
        ProtectedDeviceToken = record.ProtectedDeviceToken,
        ProtocolVersion = record.ProtocolVersion,
        AddedAt = record.AddedAt,
        UpdatedAt = record.UpdatedAt,
        PairedAt = record.PairedAt
    };

    private (DeviceRegistryDocument Document, bool Changed) LoadAndNormalizeCore()
    {
        DeviceRegistryDocument? document;
        try
        {
            document = JsonSerializer.Deserialize<DeviceRegistryDocument>(
                File.ReadAllBytes(_registryPath),
                StorageJsonOptions);
        }
        catch (JsonException exception)
        {
            throw new InvalidDataException(
                $"Gateway registry file '{_registryPath}' is invalid: {exception.Message}",
                exception);
        }

        if (document is null)
        {
            throw new InvalidDataException($"Gateway registry file '{_registryPath}' is empty or invalid.");
        }

        if (document.SchemaVersion != 1)
        {
            throw new InvalidDataException(
                $"Gateway registry file '{_registryPath}' has unsupported schema version {document.SchemaVersion}.");
        }

        if (document.Devices is null)
        {
            throw new InvalidDataException($"Gateway registry file '{_registryPath}' has no devices collection.");
        }

        var changed = false;
        DeviceRegistryRecord? storedLocal = null;
        var remotes = new List<DeviceRegistryRecord>();
        var seenRemoteIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var record in document.Devices)
        {
            if (record is null)
            {
                throw new InvalidDataException($"Gateway registry file '{_registryPath}' contains a null device record.");
            }

            if (record.Kind == GatewayProtocol.LocalDeviceKind || record.Id == GatewayProtocol.LocalDeviceId)
            {
                if (storedLocal is not null)
                {
                    changed = true;
                    continue;
                }

                storedLocal = record;
                if (!IsCanonicalLocal(record))
                {
                    changed = true;
                }

                continue;
            }

            var normalized = NormalizeRemote(record);
            if (!seenRemoteIds.Add(normalized.Id))
            {
                throw new InvalidDataException(
                    $"Gateway registry file '{_registryPath}' contains duplicate device id '{normalized.Id}'.");
            }

            if (!RecordEquals(record, normalized))
            {
                changed = true;
            }

            remotes.Add(normalized);
        }

        var local = DeviceRegistryRecord.CreateLocal();
        if (storedLocal is null)
        {
            changed = true;
        }

        var devices = new List<DeviceRegistryRecord>(remotes.Count + 1) { local };
        devices.AddRange(remotes);

        var activeDeviceId = document.ActiveDeviceId;
        string resolvedActive;
        if (activeDeviceId == GatewayProtocol.LocalDeviceId)
        {
            resolvedActive = GatewayProtocol.LocalDeviceId;
        }
        else if (activeDeviceId is not null &&
            Guid.TryParse(activeDeviceId, out var activeGuid) &&
            activeGuid != Guid.Empty &&
            remotes.Any(remote => remote.Id == activeGuid.ToString("D")))
        {
            resolvedActive = activeGuid.ToString("D");
            if (!string.Equals(activeDeviceId, resolvedActive, StringComparison.Ordinal))
            {
                changed = true;
            }
        }
        else
        {
            resolvedActive = GatewayProtocol.LocalDeviceId;
            changed = true;
        }

        var normalizedDocument = new DeviceRegistryDocument
        {
            SchemaVersion = 1,
            ActiveDeviceId = resolvedActive,
            Devices = devices
        };
        return (normalizedDocument, changed);
    }

    private DeviceRegistryRecord NormalizeRemote(DeviceRegistryRecord record)
    {
        if (record.Kind != GatewayProtocol.RemoteDeviceKind)
        {
            throw new InvalidDataException(
                $"Gateway registry file '{_registryPath}' contains device '{record.Id}' with invalid kind '{record.Kind}'.");
        }

        if (!Guid.TryParse(record.Id, out var deviceGuid) || deviceGuid == Guid.Empty)
        {
            throw new InvalidDataException(
                $"Gateway registry file '{_registryPath}' contains invalid device id '{record.Id}'.");
        }

        var id = deviceGuid.ToString("D");
        var displayName = record.DisplayName?.Trim();
        if (string.IsNullOrEmpty(displayName))
        {
            throw new InvalidDataException(
                $"Gateway registry file '{_registryPath}' contains device '{id}' without a display name.");
        }

        var host = record.Host?.Trim();
        if (string.IsNullOrEmpty(host))
        {
            throw new InvalidDataException(
                $"Gateway registry file '{_registryPath}' contains device '{id}' without a host.");
        }

        if (record.Port is not (>= 1 and <= 65535))
        {
            throw new InvalidDataException(
                $"Gateway registry file '{_registryPath}' contains device '{id}' with an invalid port.");
        }

        var pin = record.PinnedSpkiSha256?.Trim().ToUpperInvariant();
        if (!IsHexSha256(pin))
        {
            throw new InvalidDataException(
                $"Gateway registry file '{_registryPath}' contains device '{id}' with an invalid certificate pin.");
        }

        var protectedToken = record.ProtectedDeviceToken?.Trim();
        if (string.IsNullOrEmpty(protectedToken) || !IsValidBase64(protectedToken))
        {
            throw new InvalidDataException(
                $"Gateway registry file '{_registryPath}' contains device '{id}' without a valid encrypted device token.");
        }

        var protocolVersion = record.ProtocolVersion?.Trim();
        if (string.IsNullOrEmpty(protocolVersion))
        {
            throw new InvalidDataException(
                $"Gateway registry file '{_registryPath}' contains device '{id}' without a protocol version.");
        }

        if (record.AddedAt is null || record.UpdatedAt is null)
        {
            throw new InvalidDataException(
                $"Gateway registry file '{_registryPath}' contains device '{id}' without required timestamps.");
        }

        return new DeviceRegistryRecord
        {
            Id = id,
            Kind = GatewayProtocol.RemoteDeviceKind,
            DisplayName = displayName,
            Host = host,
            Port = record.Port,
            PinnedSpkiSha256 = pin,
            ProtectedDeviceToken = protectedToken,
            ProtocolVersion = protocolVersion,
            AddedAt = record.AddedAt,
            UpdatedAt = record.UpdatedAt,
            PairedAt = record.PairedAt
        };
    }

    private static bool IsCanonicalLocal(DeviceRegistryRecord record) =>
        record.Id == GatewayProtocol.LocalDeviceId &&
        record.Kind == GatewayProtocol.LocalDeviceKind &&
        record.DisplayName == GatewayProtocol.LocalDeviceDisplayName &&
        record.Host is null &&
        record.Port is null &&
        record.PinnedSpkiSha256 is null &&
        record.ProtectedDeviceToken is null &&
        record.ProtocolVersion is null &&
        record.AddedAt is null &&
        record.UpdatedAt is null &&
        record.PairedAt is null;

    private static bool RecordEquals(DeviceRegistryRecord left, DeviceRegistryRecord right) =>
        left.Id == right.Id &&
        left.Kind == right.Kind &&
        left.DisplayName == right.DisplayName &&
        left.Host == right.Host &&
        left.Port == right.Port &&
        left.PinnedSpkiSha256 == right.PinnedSpkiSha256 &&
        left.ProtectedDeviceToken == right.ProtectedDeviceToken &&
        left.ProtocolVersion == right.ProtocolVersion &&
        left.AddedAt == right.AddedAt &&
        left.UpdatedAt == right.UpdatedAt &&
        left.PairedAt == right.PairedAt;

    private static bool IsHexSha256(string? value)
    {
        if (value is null || value.Length != 64)
        {
            return false;
        }

        foreach (var character in value)
        {
            if (!Uri.IsHexDigit(character))
            {
                return false;
            }
        }

        return true;
    }

    private static bool IsValidBase64(string value)
    {
        try
        {
            return Convert.FromBase64String(value).Length > 0;
        }
        catch (FormatException)
        {
            return false;
        }
    }

    private void WriteCore(DeviceRegistryDocument document)
    {
        var contents = JsonSerializer.SerializeToUtf8Bytes(document, StorageJsonOptions);
        var temporaryPath = Path.Combine(_stateDirectory, $".{RegistryFileName}.{Guid.NewGuid():N}.tmp");
        try
        {
            using (var stream = new FileStream(temporaryPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                stream.Write(contents);
                stream.Flush(flushToDisk: true);
            }

            File.Move(temporaryPath, _registryPath, overwrite: true);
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
                    $"Could not acquire the gateway registry lock for '{_stateDirectory}'.",
                    exception);
            }
        }
    }

    internal static DeviceDto ToDto(DeviceRegistryRecord record)
    {
        if (record.Kind == GatewayProtocol.LocalDeviceKind)
        {
            return new DeviceDto(record.Id, record.Kind, record.DisplayName);
        }

        return new DeviceDto(
            record.Id,
            record.Kind,
            record.DisplayName,
            record.Host,
            record.Port,
            record.ProtocolVersion,
            record.AddedAt,
            record.UpdatedAt,
            record.PairedAt);
    }

    private static readonly JsonSerializerOptions StorageJsonOptions = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };
}

internal sealed class DeviceRegistryDocument
{
    public int SchemaVersion { get; set; } = 1;

    public string ActiveDeviceId { get; set; } = GatewayProtocol.LocalDeviceId;

    public List<DeviceRegistryRecord> Devices { get; set; } = [];

    public static DeviceRegistryDocument CreateDefault() => new()
    {
        SchemaVersion = 1,
        ActiveDeviceId = GatewayProtocol.LocalDeviceId,
        Devices = [DeviceRegistryRecord.CreateLocal()]
    };
}

internal sealed class DeviceRegistryRecord
{
    public string Id { get; set; } = string.Empty;

    public string Kind { get; set; } = string.Empty;

    public string DisplayName { get; set; } = string.Empty;

    public string? Host { get; set; }

    public int? Port { get; set; }

    public string? PinnedSpkiSha256 { get; set; }

    public string? ProtectedDeviceToken { get; set; }

    public string? ProtocolVersion { get; set; }

    public DateTimeOffset? AddedAt { get; set; }

    public DateTimeOffset? UpdatedAt { get; set; }

    public DateTimeOffset? PairedAt { get; set; }

    public static DeviceRegistryRecord CreateLocal() => new()
    {
        Id = GatewayProtocol.LocalDeviceId,
        Kind = GatewayProtocol.LocalDeviceKind,
        DisplayName = GatewayProtocol.LocalDeviceDisplayName
    };
}
