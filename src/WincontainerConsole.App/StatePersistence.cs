using System.Diagnostics;

namespace WincontainerConsole;

internal static class StatePersistence
{
    public static FileStream AcquireLock(
        string lockPath,
        TimeSpan timeout,
        TimeSpan retryDelay,
        Func<Exception, IOException> createTimeoutException)
    {
        var stopwatch = Stopwatch.StartNew();
        while (true)
        {
            try
            {
                return new FileStream(lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            }
            catch (IOException exception) when (stopwatch.Elapsed < timeout)
            {
                Thread.Sleep(retryDelay);
                _ = exception;
            }
            catch (IOException exception)
            {
                throw createTimeoutException(exception);
            }
        }
    }

    public static void WriteAtomically(string path, byte[] contents, bool flushToDisk)
    {
        var directory = Path.GetDirectoryName(path)!;
        var temporaryPath = Path.Combine(directory, $".{Path.GetFileName(path)}.{Guid.NewGuid():N}.tmp");
        try
        {
            if (flushToDisk)
            {
                using var stream = new FileStream(temporaryPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                stream.Write(contents);
                stream.Flush(flushToDisk: true);
            }
            else
            {
                File.WriteAllBytes(temporaryPath, contents);
            }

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

    public static bool IsHexSha256(string? value)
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
}
