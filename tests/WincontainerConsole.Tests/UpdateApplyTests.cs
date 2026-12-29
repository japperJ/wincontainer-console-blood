using System.ComponentModel;
using System.Security.Cryptography;
using System.Text;
using WincontainerConsole.Core;
using WincontainerConsole.Updates;
using Xunit;

namespace WincontainerConsole.Tests;

public sealed class UpdateApplyParserTests
{
    [Fact]
    public void Parser_accepts_minimal_arguments_normalizes_digest_and_paths_and_applies_defaults()
    {
        var root = TestPaths.NewTempDirectory(nameof(Parser_accepts_minimal_arguments_normalizes_digest_and_paths_and_applies_defaults));
        try
        {
            var installDirectory = Path.Combine(root, "install");
            var target = Path.Combine(installDirectory, "sub", "..", ReleaseProtocol.HostExecutableName);
            var source = Path.Combine(root, "state", "updates", "staged-1", ReleaseProtocol.HostExecutableName);
            var sha = Sha(Encoding.ASCII.GetBytes("payload")).ToUpperInvariant();
            var args = new[]
            {
                "--target", target,
                "--source", source,
                "--sha256", sha,
                "--pid", "1234",
                "--version", "2.3.4"
            };

            var parsed = UpdateApplyCli.TryParse(args, out var request, out var error);

            Assert.True(parsed, error);
            Assert.NotNull(request);
            Assert.Equal(Path.GetFullPath(Path.Combine(installDirectory, ReleaseProtocol.HostExecutableName)), request.TargetPath);
            Assert.Equal(Path.GetFullPath(source), request.SourcePath);
            Assert.Equal(sha.ToLowerInvariant(), request.Sha256Hex);
            Assert.Equal(1234, request.OldProcessId);
            Assert.Equal("2.3.4", request.Version);
            Assert.Equal(ReleaseProtocol.DefaultAgentTaskName, request.TaskName);
            Assert.Null(request.StateDirectory);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(root);
        }
    }

    [Fact]
    public void Parser_accepts_custom_task_name_prerelease_version_and_state_directory()
    {
        var root = TestPaths.NewTempDirectory(nameof(Parser_accepts_custom_task_name_prerelease_version_and_state_directory));
        try
        {
            var target = Path.Combine(root, ReleaseProtocol.HostExecutableName);
            var source = Path.Combine(root, "source", ReleaseProtocol.HostExecutableName);
            var state = Path.Combine(root, "agent state");
            var args = new[]
            {
                "--target", target,
                "--source", source,
                "--sha256", Sha(Encoding.ASCII.GetBytes("payload")),
                "--pid", "9",
                "--version", "1.2.3-rc.1",
                "--task-name", "  My Companion Task  ",
                "--state-dir", state
            };

            var parsed = UpdateApplyCli.TryParse(args, out var request, out var error);

            Assert.True(parsed, error);
            Assert.NotNull(request);
            Assert.Equal("My Companion Task", request.TaskName);
            Assert.Equal("1.2.3-rc.1", request.Version);
            Assert.Equal(Path.GetFullPath(state), request.StateDirectory);
        }
        finally
        {
            TestPaths.TryDeleteDirectory(root);
        }
    }

    [Fact]
    public void Parser_rejects_invalid_arguments()
    {
        var root = TestPaths.NewTempDirectory(nameof(Parser_rejects_invalid_arguments));
        try
        {
            var target = Path.Combine(root, "install", ReleaseProtocol.HostExecutableName);
            var source = Path.Combine(root, "state", "updates", "staged-1", ReleaseProtocol.HostExecutableName);
            var sha = Sha(Encoding.ASCII.GetBytes("payload"));
            var cases = new (string Name, string[] Args)[]
            {
                ("unknown option", Build(source, target, sha, extra: ["--url", "https://example.invalid"]).ToArray()),
                ("duplicate option", Build(source, target, sha, extra: ["--task-name", "A", "--task-name", "B"]).ToArray()),
                ("missing value", Build(source, target, sha, extra: ["--task-name"]).ToArray()),
                ("missing required", ["--target", target, "--source", source, "--sha256", sha, "--pid", "1"]),
                ("relative target", Build(source, "install\\" + ReleaseProtocol.HostExecutableName, sha).ToArray()),
                ("wrong target file name", Build(source, Path.Combine(root, "install", "agent.exe"), sha).ToArray()),
                ("relative source", Build("state\\updates\\staged-1\\" + ReleaseProtocol.HostExecutableName, target, sha).ToArray()),
                ("same source and target", Build(target, target, sha).ToArray()),
                ("same source and target ignoring case", Build(target.ToUpperInvariant(), target, sha).ToArray()),
                ("short digest", Build(source, target, sha[..63]).ToArray()),
                ("non-hex digest", Build(source, target, new string('g', 64)).ToArray()),
                ("zero pid", Build(source, target, sha, extra: ["--pid", "0"]).ToArray()),
                ("negative pid", Build(source, target, sha, extra: ["--pid", "-5"]).ToArray()),
                ("non-numeric pid", Build(source, target, sha, extra: ["--pid", "abc"]).ToArray()),
                ("tag version", Build(source, target, sha, extra: ["--version", "v1.2.3"]).ToArray()),
                ("two-part version", Build(source, target, sha, extra: ["--version", "1.2"]).ToArray()),
                ("build metadata version", Build(source, target, sha, extra: ["--version", "1.2.3+build"]).ToArray()),
                ("empty task name", Build(source, target, sha, extra: ["--task-name", "   "]).ToArray()),
                ("control character task name", Build(source, target, sha, extra: ["--task-name", "Bad\nTask"]).ToArray()),
                ("too long task name", Build(source, target, sha, extra: ["--task-name", new string('A', 257)]).ToArray()),
                ("relative state directory", Build(source, target, sha, extra: ["--state-dir", "state"]).ToArray()),
                ("empty target path", Build(source, "", sha).ToArray()),
                ("control character path", Build(source, target + "\0bad", sha).ToArray())
            };

            foreach (var (name, args) in cases)
            {
                var parsed = UpdateApplyCli.TryParse(args, out var request, out var error);

                Assert.False(parsed, $"Expected '{name}' to be rejected.");
                Assert.Null(request);
                Assert.False(string.IsNullOrWhiteSpace(error), $"Expected an error for '{name}'.");
            }
        }
        finally
        {
            TestPaths.TryDeleteDirectory(root);
        }
    }

    private static List<string> Build(string source, string target, string sha, string[]? extra = null)
    {
        var args = new List<string>
        {
            "--target", target,
            "--source", source,
            "--sha256", sha
        };
        if (extra is null || !extra.Contains("--pid"))
        {
            args.Add("--pid");
            args.Add("4242");
        }

        if (extra is null || !extra.Contains("--version"))
        {
            args.Add("--version");
            args.Add("1.2.3");
        }

        if (extra is not null)
        {
            args.AddRange(extra);
        }

        return args;
    }

    private static string Sha(byte[] bytes)
    {
        return Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    }
}

public sealed class UpdateApplyServiceTests
{
    [Fact]
    public async Task Apply_replaces_target_restarts_with_scheduled_task_and_cleans_up_staged_source()
    {
        using var fixture = new ApplyFixture();
        var request = fixture.CreateRequest(taskName: "Wincontainer Companion Agent");

        var result = await fixture.Service.ApplyAsync(request, CancellationToken.None);

        Assert.True(result.Success);
        Assert.Equal("applied", result.Status);
        Assert.True(result.Applied);
        Assert.True(result.Restarted);
        Assert.Null(result.Code);
        Assert.Equal("scheduled-task", result.RestartMethod);
        Assert.Equal("1.2.3", result.Version);
        Assert.Equal(fixture.TargetPath, result.TargetPath);
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.TargetPath));
        Assert.False(File.Exists(fixture.BackupPath));
        Assert.False(File.Exists(fixture.SourcePath));
        Assert.False(Directory.Exists(Path.GetDirectoryName(fixture.SourcePath)));
        Assert.Equal(Path.GetFullPath(fixture.TargetPath), result.TargetPath);

        var wait = Assert.Single(fixture.System.Waits);
        Assert.Equal(4242, wait.ProcessId);
        Assert.Equal(TimeSpan.FromSeconds(30), wait.Timeout);
        var move = Assert.Single(fixture.System.Moves);
        Assert.Equal(fixture.TargetPath, move.Source);
        Assert.Equal(fixture.BackupPath, move.Destination);
        Assert.False(move.Overwrite);
        var copy = Assert.Single(fixture.System.Copies);
        Assert.Equal(fixture.SourcePath, copy.Source);
        Assert.Equal(fixture.TargetPath, copy.Destination);
        Assert.False(copy.Overwrite);
        Assert.Equal("Wincontainer Companion Agent", Assert.Single(fixture.System.ScheduledTasks));
        Assert.Empty(fixture.System.DetachedStarts);
        Assert.Equal([fixture.BackupPath, fixture.SourcePath], fixture.System.DeletedFiles);
        Assert.Equal([Path.GetDirectoryName(fixture.SourcePath)!], fixture.System.DeletedDirectories);
    }

    [Fact]
    public async Task Apply_falls_back_to_detached_process_when_scheduled_task_fails()
    {
        using var fixture = new ApplyFixture();
        fixture.System.ScheduledTaskResult = false;
        var request = fixture.CreateRequest(taskName: "Custom Task");

        var result = await fixture.Service.ApplyAsync(request, CancellationToken.None);

        Assert.True(result.Success);
        Assert.True(result.Applied);
        Assert.True(result.Restarted);
        Assert.Equal("process-fallback", result.RestartMethod);
        Assert.Equal("Custom Task", Assert.Single(fixture.System.ScheduledTasks));
        var detached = Assert.Single(fixture.System.DetachedStarts);
        Assert.Equal(fixture.TargetPath, detached.ExecutablePath);
        Assert.Equal(fixture.StateDirectory, detached.StateDirectory);
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.TargetPath));
        Assert.False(File.Exists(fixture.BackupPath));
        Assert.False(File.Exists(fixture.SourcePath));
    }

    [Fact]
    public async Task Apply_reports_restart_failure_after_committing_update()
    {
        using var fixture = new ApplyFixture();
        fixture.System.ScheduledTaskResult = false;
        fixture.System.DetachedResult = false;
        var request = fixture.CreateRequest();

        var result = await fixture.Service.ApplyAsync(request, CancellationToken.None);

        Assert.False(result.Success);
        Assert.Equal("failed", result.Status);
        Assert.True(result.Applied);
        Assert.False(result.Restarted);
        Assert.Equal(UpdateApplyCodes.RestartFailed, result.Code);
        Assert.Null(result.RestartMethod);
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.TargetPath));
        Assert.False(File.Exists(fixture.BackupPath));
        Assert.False(File.Exists(fixture.SourcePath));
        Assert.Single(fixture.System.ScheduledTasks);
        Assert.Single(fixture.System.DetachedStarts);
    }

    [Fact]
    public async Task Apply_times_out_waiting_for_old_process_and_leaves_target_and_source_intact()
    {
        using var fixture = new ApplyFixture(processExitTimeout: TimeSpan.FromSeconds(12));
        fixture.System.WaitHandler = (_, _, _) => Task.FromResult(false);
        var request = fixture.CreateRequest(pid: 7777);

        var result = await fixture.Service.ApplyAsync(request, CancellationToken.None);

        Assert.False(result.Success);
        Assert.Equal("failed", result.Status);
        Assert.False(result.Applied);
        Assert.False(result.Restarted);
        Assert.Equal(UpdateApplyCodes.OldProcessTimeout, result.Code);
        Assert.Null(result.RestartMethod);
        var wait = Assert.Single(fixture.System.Waits);
        Assert.Equal(7777, wait.ProcessId);
        Assert.Equal(TimeSpan.FromSeconds(12), wait.Timeout);
        Assert.Equal(fixture.OldBytes, await File.ReadAllBytesAsync(fixture.TargetPath));
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.SourcePath));
        Assert.False(File.Exists(fixture.BackupPath));
        Assert.Empty(fixture.System.Moves);
        Assert.Empty(fixture.System.Copies);
        Assert.Empty(fixture.System.ScheduledTasks);
        Assert.Empty(fixture.System.DetachedStarts);
    }

    [Fact]
    public async Task Apply_cancellation_while_waiting_reports_old_process_timeout_without_changes()
    {
        using var fixture = new ApplyFixture();
        fixture.System.WaitFault = new OperationCanceledException();
        var request = fixture.CreateRequest();

        var result = await fixture.Service.ApplyAsync(request, CancellationToken.None);

        Assert.False(result.Success);
        Assert.Equal(UpdateApplyCodes.OldProcessTimeout, result.Code);
        Assert.Equal(fixture.OldBytes, await File.ReadAllBytesAsync(fixture.TargetPath));
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.SourcePath));
        Assert.Empty(fixture.System.Moves);
        Assert.Empty(fixture.System.Copies);
    }

    [Fact]
    public async Task Apply_rejects_helper_hash_mismatch_and_relative_helper_path_before_waiting()
    {
        using var fixture = new ApplyFixture();
        await File.WriteAllBytesAsync(fixture.SourcePath, fixture.OtherBytes);

        var mismatch = await fixture.Service.ApplyAsync(fixture.CreateRequest(), CancellationToken.None);

        Assert.False(mismatch.Success);
        Assert.Equal(UpdateApplyCodes.HelperHashMismatch, mismatch.Code);
        Assert.False(mismatch.Applied);
        Assert.Empty(fixture.System.Waits);
        Assert.Empty(fixture.System.Moves);
        Assert.Equal(fixture.OldBytes, await File.ReadAllBytesAsync(fixture.TargetPath));

        fixture.System.CurrentProcessPath = "relative\\" + ReleaseProtocol.HostExecutableName;
        var relative = await fixture.Service.ApplyAsync(fixture.CreateRequest(), CancellationToken.None);
        Assert.False(relative.Success);
        Assert.Equal(UpdateApplyCodes.HelperHashMismatch, relative.Code);
        Assert.Empty(fixture.System.Waits);
    }

    [Fact]
    public async Task Apply_rejects_missing_source_and_source_hash_mismatch_before_waiting()
    {
        using var fixture = new ApplyFixture(helperIsSource: false);
        File.Delete(fixture.SourcePath);

        var missing = await fixture.Service.ApplyAsync(fixture.CreateRequest(), CancellationToken.None);

        Assert.False(missing.Success);
        Assert.Equal(UpdateApplyCodes.SourceMissing, missing.Code);
        Assert.False(missing.Applied);
        Assert.Empty(fixture.System.Waits);
        Assert.Equal(fixture.OldBytes, await File.ReadAllBytesAsync(fixture.TargetPath));

        Directory.CreateDirectory(Path.GetDirectoryName(fixture.SourcePath)!);
        await File.WriteAllBytesAsync(fixture.SourcePath, fixture.OtherBytes);
        var mismatch = await fixture.Service.ApplyAsync(fixture.CreateRequest(), CancellationToken.None);

        Assert.False(mismatch.Success);
        Assert.Equal(UpdateApplyCodes.SourceHashMismatch, mismatch.Code);
        Assert.Empty(fixture.System.Waits);
        Assert.Equal(fixture.OldBytes, await File.ReadAllBytesAsync(fixture.TargetPath));
        Assert.False(File.Exists(fixture.BackupPath));
    }

    [Fact]
    public async Task Apply_rejects_missing_target_when_no_backup_exists()
    {
        using var fixture = new ApplyFixture();
        File.Delete(fixture.TargetPath);

        var result = await fixture.Service.ApplyAsync(fixture.CreateRequest(), CancellationToken.None);

        Assert.False(result.Success);
        Assert.Equal(UpdateApplyCodes.TargetMissing, result.Code);
        Assert.Empty(fixture.System.Waits);
        Assert.False(File.Exists(fixture.TargetPath));
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.SourcePath));
    }

    [Fact]
    public async Task Apply_restores_missing_target_from_existing_backup_then_updates()
    {
        using var fixture = new ApplyFixture();
        File.Delete(fixture.TargetPath);
        await File.WriteAllBytesAsync(fixture.BackupPath, fixture.OldBytes);

        var result = await fixture.Service.ApplyAsync(fixture.CreateRequest(), CancellationToken.None);

        Assert.True(result.Success, result.Message);
        Assert.True(result.Applied);
        Assert.True(result.Restarted);
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.TargetPath));
        Assert.False(File.Exists(fixture.BackupPath));
        Assert.Single(fixture.System.Waits);
        var moves = fixture.System.Moves;
        Assert.Equal(2, moves.Count);
        Assert.Equal(fixture.BackupPath, moves[0].Source);
        Assert.Equal(fixture.TargetPath, moves[0].Destination);
        Assert.Equal(fixture.TargetPath, moves[1].Source);
        Assert.Equal(fixture.BackupPath, moves[1].Destination);
    }

    [Fact]
    public async Task Apply_fails_when_stale_backup_cannot_be_deleted_without_changing_target()
    {
        using var fixture = new ApplyFixture();
        await File.WriteAllBytesAsync(fixture.BackupPath, fixture.OldBytes);
        fixture.System.DeleteFault = path =>
            string.Equals(path, fixture.BackupPath, StringComparison.OrdinalIgnoreCase)
                ? new IOException("The backup is locked.")
                : null;

        var result = await fixture.Service.ApplyAsync(fixture.CreateRequest(), CancellationToken.None);

        Assert.False(result.Success);
        Assert.Equal(UpdateApplyCodes.BackupFailed, result.Code);
        Assert.False(result.Applied);
        Assert.Equal(fixture.OldBytes, await File.ReadAllBytesAsync(fixture.TargetPath));
        Assert.Equal(fixture.OldBytes, await File.ReadAllBytesAsync(fixture.BackupPath));
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.SourcePath));
        Assert.Empty(fixture.System.Moves);
        Assert.Empty(fixture.System.Copies);
    }

    [Fact]
    public async Task Apply_fails_without_copying_when_target_cannot_be_moved_to_backup()
    {
        using var fixture = new ApplyFixture();
        fixture.System.MoveFault = (source, destination, _) =>
            string.Equals(source, fixture.TargetPath, StringComparison.OrdinalIgnoreCase)
                ? new IOException("The installed executable is locked.")
                : null;

        var result = await fixture.Service.ApplyAsync(fixture.CreateRequest(), CancellationToken.None);

        Assert.False(result.Success);
        Assert.Equal(UpdateApplyCodes.BackupFailed, result.Code);
        Assert.False(result.Applied);
        Assert.Equal(fixture.OldBytes, await File.ReadAllBytesAsync(fixture.TargetPath));
        Assert.False(File.Exists(fixture.BackupPath));
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.SourcePath));
        Assert.Empty(fixture.System.Copies);
        Assert.Empty(fixture.System.ScheduledTasks);
        Assert.Empty(fixture.System.DetachedStarts);
    }

    [Fact]
    public async Task Apply_rolls_back_previous_executable_when_copy_fails()
    {
        using var fixture = new ApplyFixture();
        fixture.System.CopyFault = (_, _, _) => new IOException("Simulated copy failure.");

        var result = await fixture.Service.ApplyAsync(fixture.CreateRequest(), CancellationToken.None);

        Assert.False(result.Success);
        Assert.False(result.Applied);
        Assert.False(result.Restarted);
        Assert.Equal(UpdateApplyCodes.CopyFailed, result.Code);
        Assert.Contains("restored", result.Message, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(fixture.OldBytes, await File.ReadAllBytesAsync(fixture.TargetPath));
        Assert.False(File.Exists(fixture.BackupPath));
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.SourcePath));
        Assert.Equal(2, fixture.System.Moves.Count);
        Assert.Empty(fixture.System.ScheduledTasks);
        Assert.Empty(fixture.System.DetachedStarts);
    }

    [Fact]
    public async Task Apply_rolls_back_when_copied_target_hash_does_not_match()
    {
        using var fixture = new ApplyFixture();
        fixture.System.AfterCopy = (_, destination) => File.WriteAllBytes(destination, Encoding.ASCII.GetBytes("MZcorrupted-copy-bytes"));

        var result = await fixture.Service.ApplyAsync(fixture.CreateRequest(), CancellationToken.None);

        Assert.False(result.Success);
        Assert.False(result.Applied);
        Assert.False(result.Restarted);
        Assert.Equal(UpdateApplyCodes.TargetHashMismatch, result.Code);
        Assert.Contains("restored", result.Message, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(fixture.OldBytes, await File.ReadAllBytesAsync(fixture.TargetPath));
        Assert.False(File.Exists(fixture.BackupPath));
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.SourcePath));
        Assert.Empty(fixture.System.ScheduledTasks);
        Assert.Empty(fixture.System.DetachedStarts);
    }

    [Fact]
    public async Task Apply_rolls_back_when_target_verification_is_cancelled()
    {
        using var fixture = new ApplyFixture();
        fixture.System.ComputeHashFault = path =>
            string.Equals(path, fixture.TargetPath, StringComparison.OrdinalIgnoreCase)
                ? new OperationCanceledException()
                : null;

        var result = await fixture.Service.ApplyAsync(fixture.CreateRequest(), CancellationToken.None);

        Assert.False(result.Success);
        Assert.Equal(UpdateApplyCodes.TargetHashMismatch, result.Code);
        Assert.False(result.Applied);
        Assert.Equal(fixture.OldBytes, await File.ReadAllBytesAsync(fixture.TargetPath));
        Assert.False(File.Exists(fixture.BackupPath));
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.SourcePath));
        Assert.Empty(fixture.System.ScheduledTasks);
    }

    [Fact]
    public async Task Apply_reports_rollback_failed_and_keeps_backup_when_restore_fails()
    {
        using var fixture = new ApplyFixture();
        fixture.System.CopyFault = (_, _, _) => new IOException("Simulated copy failure.");
        fixture.System.MoveFault = (source, destination, _) =>
            string.Equals(source, fixture.BackupPath, StringComparison.OrdinalIgnoreCase) &&
            string.Equals(destination, fixture.TargetPath, StringComparison.OrdinalIgnoreCase)
                ? new IOException("Simulated restore failure.")
                : null;

        var result = await fixture.Service.ApplyAsync(fixture.CreateRequest(), CancellationToken.None);

        Assert.False(result.Success);
        Assert.False(result.Applied);
        Assert.False(result.Restarted);
        Assert.Equal(UpdateApplyCodes.RollbackFailed, result.Code);
        Assert.False(File.Exists(fixture.TargetPath));
        Assert.True(File.Exists(fixture.BackupPath));
        Assert.Equal(fixture.OldBytes, await File.ReadAllBytesAsync(fixture.BackupPath));
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.SourcePath));
        Assert.Empty(fixture.System.ScheduledTasks);
        Assert.Empty(fixture.System.DetachedStarts);
        Assert.Contains(fixture.BackupPath, result.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task Apply_does_not_delete_source_outside_staged_updates_directory()
    {
        using var fixture = new ApplyFixture(stagedSource: false);

        var result = await fixture.Service.ApplyAsync(fixture.CreateRequest(), CancellationToken.None);

        Assert.True(result.Success, result.Message);
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.TargetPath));
        Assert.True(File.Exists(fixture.SourcePath));
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.SourcePath));
    }

    [Fact]
    public async Task Apply_rejects_malformed_request_without_touching_files()
    {
        using var fixture = new ApplyFixture();
        var validSha = Sha(fixture.NewBytes);
        var requests = new[]
        {
            fixture.CreateRequest(sha: validSha.ToUpperInvariant()),
            fixture.CreateRequest(version: "v1.2.3"),
            fixture.CreateRequest(source: fixture.TargetPath)
        };

        foreach (var request in requests)
        {
            var result = await fixture.Service.ApplyAsync(request, CancellationToken.None);
            Assert.False(result.Success);
            Assert.Equal(UpdateApplyCodes.UpdateFailed, result.Code);
            Assert.False(result.Applied);
            Assert.False(result.Restarted);
        }

        Assert.Equal(fixture.OldBytes, await File.ReadAllBytesAsync(fixture.TargetPath));
        Assert.Equal(fixture.NewBytes, await File.ReadAllBytesAsync(fixture.SourcePath));
        Assert.Empty(fixture.System.Waits);
        Assert.Empty(fixture.System.Moves);
        Assert.Empty(fixture.System.Copies);
        Assert.Empty(fixture.System.ScheduledTasks);
        Assert.Empty(fixture.System.DetachedStarts);
        Assert.Empty(fixture.System.DeletedFiles);
        Assert.Empty(fixture.System.DeletedDirectories);
    }

    private static string Sha(byte[] bytes)
    {
        return Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    }

    private sealed class ApplyFixture : IDisposable
    {
        private readonly string _root;

        public ApplyFixture(bool helperIsSource = true, bool stagedSource = true, TimeSpan? processExitTimeout = null)
        {
            _root = TestPaths.NewTempDirectory(nameof(ApplyFixture));
            StateDirectory = Path.Combine(_root, "state");
            var installDirectory = Path.Combine(_root, "install");
            var helperDirectory = Path.Combine(_root, "helper");
            Directory.CreateDirectory(StateDirectory);
            Directory.CreateDirectory(installDirectory);
            Directory.CreateDirectory(helperDirectory);
            TargetPath = Path.Combine(installDirectory, ReleaseProtocol.HostExecutableName);
            BackupPath = TargetPath + ".update-backup";
            SourcePath = stagedSource
                ? Path.Combine(StateDirectory, "updates", "staged-test", ReleaseProtocol.HostExecutableName)
                : Path.Combine(_root, "source", ReleaseProtocol.HostExecutableName);
            Directory.CreateDirectory(Path.GetDirectoryName(SourcePath)!);
            var helperPath = Path.Combine(helperDirectory, ReleaseProtocol.HostExecutableName);

            File.WriteAllBytes(TargetPath, OldBytes);
            File.WriteAllBytes(SourcePath, NewBytes);
            File.WriteAllBytes(helperPath, helperIsSource ? NewBytes : NewBytes);
            System = new FakeUpdateApplySystem
            {
                CurrentProcessPath = helperIsSource ? SourcePath : helperPath
            };
            Service = new UpdateApplyService(System, processExitTimeout);
        }

        public string StateDirectory { get; }

        public string TargetPath { get; }

        public string BackupPath { get; }

        public string SourcePath { get; }

        public byte[] OldBytes { get; } = Encoding.ASCII.GetBytes("MZold-installed-host-binary");

        public byte[] NewBytes { get; } = Encoding.ASCII.GetBytes("MZnew-update-binary-contents");

        public byte[] OtherBytes { get; } = Encoding.ASCII.GetBytes("MZother-tampered-binary-bytes");

        public FakeUpdateApplySystem System { get; }

        public UpdateApplyService Service { get; }

        public UpdateApplyRequest CreateRequest(
            string? sha = null,
            string version = "1.2.3",
            string? source = null,
            string? target = null,
            int pid = 4242,
            string taskName = "Wincontainer Companion Agent",
            string? stateDirectory = "AUTO")
        {
            var state = string.Equals(stateDirectory, "AUTO", StringComparison.Ordinal)
                ? StateDirectory
                : stateDirectory;
            return new UpdateApplyRequest(
                target ?? TargetPath,
                source ?? SourcePath,
                sha ?? Sha(NewBytes),
                pid,
                version,
                taskName,
                state);
        }

        public void Dispose()
        {
            TestPaths.TryDeleteDirectory(_root);
        }
    }
}

internal sealed class FakeUpdateApplySystem : IUpdateApplySystem
{
    private readonly SystemUpdateApplySystem _real = new();

    public string? CurrentProcessPath { get; set; }

    public Func<int, TimeSpan, CancellationToken, Task<bool>>? WaitHandler { get; set; }

    public Exception? WaitFault { get; set; }

    public Func<string, string, bool, Exception?>? MoveFault { get; set; }

    public Func<string, string, bool, Exception?>? CopyFault { get; set; }

    public Func<string, Exception?>? DeleteFault { get; set; }

    public Func<string, Exception?>? DeleteDirectoryFault { get; set; }

    public Func<string, Exception?>? ComputeHashFault { get; set; }

    public Action<string, string>? AfterMove { get; set; }

    public Action<string, string>? AfterCopy { get; set; }

    public bool ScheduledTaskResult { get; set; } = true;

    public bool DetachedResult { get; set; } = true;

    public Exception? ScheduledTaskFault { get; set; }

    public Exception? DetachedFault { get; set; }

    public List<(int ProcessId, TimeSpan Timeout)> Waits { get; } = [];

    public List<(string Source, string Destination, bool Overwrite)> Moves { get; } = [];

    public List<(string Source, string Destination, bool Overwrite)> Copies { get; } = [];

    public List<string> DeletedFiles { get; } = [];

    public List<string> DeletedDirectories { get; } = [];

    public List<string> ScheduledTasks { get; } = [];

    public List<(string ExecutablePath, string? StateDirectory)> DetachedStarts { get; } = [];

    public string? GetCurrentProcessPath()
    {
        return CurrentProcessPath;
    }

    public bool FileExists(string path)
    {
        return _real.FileExists(path);
    }

    public async Task<string> ComputeFileSha256Async(string path, CancellationToken cancellationToken)
    {
        var fault = ComputeHashFault?.Invoke(path);
        if (fault is not null)
        {
            throw fault;
        }

        return await _real.ComputeFileSha256Async(path, cancellationToken);
    }

    public async Task<bool> WaitForProcessExitAsync(int processId, TimeSpan timeout, CancellationToken cancellationToken)
    {
        Waits.Add((processId, timeout));
        if (WaitFault is not null)
        {
            throw WaitFault;
        }

        return WaitHandler is null
            ? true
            : await WaitHandler(processId, timeout, cancellationToken);
    }

    public void MoveFile(string sourcePath, string destinationPath, bool overwrite)
    {
        var fault = MoveFault?.Invoke(sourcePath, destinationPath, overwrite);
        if (fault is not null)
        {
            throw fault;
        }

        _real.MoveFile(sourcePath, destinationPath, overwrite);
        Moves.Add((sourcePath, destinationPath, overwrite));
        AfterMove?.Invoke(sourcePath, destinationPath);
    }

    public void CopyFile(string sourcePath, string destinationPath, bool overwrite)
    {
        var fault = CopyFault?.Invoke(sourcePath, destinationPath, overwrite);
        if (fault is not null)
        {
            throw fault;
        }

        _real.CopyFile(sourcePath, destinationPath, overwrite);
        Copies.Add((sourcePath, destinationPath, overwrite));
        AfterCopy?.Invoke(sourcePath, destinationPath);
    }

    public void DeleteFile(string path)
    {
        var fault = DeleteFault?.Invoke(path);
        if (fault is not null)
        {
            throw fault;
        }

        if (_real.FileExists(path))
        {
            _real.DeleteFile(path);
            DeletedFiles.Add(path);
        }
    }

    public void DeleteDirectoryIfEmpty(string path)
    {
        var fault = DeleteDirectoryFault?.Invoke(path);
        if (fault is not null)
        {
            throw fault;
        }

        if (Directory.Exists(path))
        {
            _real.DeleteDirectoryIfEmpty(path);
            DeletedDirectories.Add(path);
        }
    }

    public Task<bool> RunScheduledTaskAsync(string taskName, CancellationToken cancellationToken)
    {
        ScheduledTasks.Add(taskName);
        if (ScheduledTaskFault is not null)
        {
            throw ScheduledTaskFault;
        }

        return Task.FromResult(ScheduledTaskResult);
    }

    public Task<bool> StartDetachedAgentAsync(string executablePath, string? stateDirectory, CancellationToken cancellationToken)
    {
        DetachedStarts.Add((executablePath, stateDirectory));
        if (DetachedFault is not null)
        {
            throw DetachedFault;
        }

        return Task.FromResult(DetachedResult);
    }
}
