using System.Text.RegularExpressions;
using ForkBridge.Core.Git;
using ForkBridge.Merge.Git;
using ForkBridge.Merge.Model;
using ForkBridge.Merge.Resolution;
using ForkBridge.Merge.Storage;

namespace ForkBridge.Merge.Planning;

public sealed record PlanCommit(string Sha, string Author, DateTimeOffset Date, List<string> Parents, string Subject,
    int? Added = null, int? Deleted = null)
{
    public bool IsMerge => Parents.Count > 1;
}

/// <summary>Commits the merge brings in (target..source) and the commits only on the target (source..target).</summary>
public sealed record PlanCommits(List<PlanCommit> Incoming, List<PlanCommit> TargetOnly, bool Truncated);

/// <summary>Read-only view of one plan entry, available before any session exists.</summary>
public sealed record PlanFileView
{
    public required MergeEntry Entry { get; init; }
    public required string SourceLabel { get; init; }
    public required string TargetLabel { get; init; }
    /// <summary>What the merge does to the target's file (target → analysis result). Empty for conflicts.</summary>
    public required DiffView Incoming { get; init; }
    public string? IncomingNote { get; init; }
    public required DiffView SourceChanges { get; init; }
    public required DiffView TargetChanges { get; init; }
    /// <summary>Commits in target..source that touched the path (or its pre-rename path), newest first.</summary>
    public required List<PlanCommit> SourceHistory { get; init; }
    /// <summary>Commits in source..target that touched the path, newest first.</summary>
    public required List<PlanCommit> TargetHistory { get; init; }
    public bool HistoryTruncated { get; init; }
}

/// <summary>Session-free preview of a merge plan. Reads only the harness mirror, through the isolated git environment,
/// at the plan's pinned SHAs. Clients pass plan/entry ids and commit SHAs that must belong to the entry's history -
/// never paths or revisions git would interpret freely.</summary>
public sealed class PlanPreviewService
{
    public const int MaxCommits = 500;
    public const int MaxFileHistory = 100;
    private const string Rs = "\u001e", Us = "\u001f";
    private const string Format = "--format=" + "%x1e%H%x1f%an%x1f%aI%x1f%P%x1f%s";
    private static readonly Regex Hex = new("^[0-9a-f]{7,64}$", RegexOptions.CultureInvariant);

    private readonly MergeGit _git;
    private readonly MergeStore _store;

    public PlanPreviewService(MergeGit git, MergeStore store) { _git = git; _store = store; }

    private string Mirror(MergePlan p) => _store.Core.MirrorDir(p.RepositoryAlias);

    public async Task<PlanCommits> CommitsAsync(MergePlan plan, CancellationToken ct = default)
    {
        if (plan.MergeBases.Count == 0) return new PlanCommits([], [], false);
        var mirror = Mirror(plan);
        var incoming = await LogAsync(mirror, $"{plan.Target.Sha}..{plan.Source.Sha}", MaxCommits + 1, null, ct);
        var targetOnly = await LogAsync(mirror, $"{plan.Source.Sha}..{plan.Target.Sha}", MaxCommits + 1, null, ct);
        var truncated = incoming.Count > MaxCommits || targetOnly.Count > MaxCommits;
        return new PlanCommits(incoming.Take(MaxCommits).ToList(), targetOnly.Take(MaxCommits).ToList(), truncated);
    }

    public async Task<PlanFileView> FileAsync(MergePlan plan, string entryId, CancellationToken ct = default)
    {
        var e = Entry(plan, entryId);
        var mirror = Mirror(plan);
        var conflicted = e.Status == EntryStatus.Conflicted;
        var (src, tgt, truncated) = await HistoryAsync(plan, e, ct);
        return new PlanFileView
        {
            Entry = e, SourceLabel = plan.Source.Name, TargetLabel = plan.Target.Name,
            Incoming = conflicted ? new DiffView("", false, false)
                : await BlobDiff.BlobsAsync(_git, mirror, e.Target?.Sha, e.Result?.Sha, "target", "result", ct),
            IncomingNote = conflicted ? "Git cannot merge this file automatically; start a merge session to resolve it." : null,
            SourceChanges = await BlobDiff.BlobsAsync(_git, mirror, e.Base?.Sha, e.Source?.Sha, "base", "source", ct),
            TargetChanges = await BlobDiff.BlobsAsync(_git, mirror, e.Base?.Sha, e.Target?.Sha, "base", "target", ct),
            SourceHistory = src, TargetHistory = tgt, HistoryTruncated = truncated,
        };
    }

    /// <summary>The change one commit of the entry's history made to the entry's path(s), against its first parent.</summary>
    public async Task<DiffView> CommitFileDiffAsync(MergePlan plan, string entryId, string sha, CancellationToken ct = default)
    {
        if (!Hex.IsMatch(sha ?? "")) throw new MergeException("A commit id must be a hexadecimal SHA.", MergeErrorKind.Usage);
        var e = Entry(plan, entryId);
        var (src, tgt, _) = await HistoryAsync(plan, e, ct);
        var c = src.Concat(tgt).FirstOrDefault(x => x.Sha.StartsWith(sha!, StringComparison.Ordinal))
            ?? throw new MergeException($"Commit {sha} is not part of this file's history in the merge.", MergeErrorKind.NotFound);
        var mirror = Mirror(plan);
        var from = c.Parents.Count > 0 ? c.Parents[0]
            : (await _git.CheckedAsync(mirror, ["hash-object", "-t", "tree", "--stdin"], [], ct: ct)).StdOut.Trim();
        return await BlobDiff.TreesAsync(_git, mirror, from, c.Sha, Paths(e), ct);
    }

    private static MergeEntry Entry(MergePlan plan, string entryId)
        => plan.Entries.FirstOrDefault(x => x.Id == entryId)
           ?? throw new MergeException($"Entry '{entryId}' is not part of this merge.", MergeErrorKind.NotFound);

    private static List<string> Paths(MergeEntry e)
        => e.OldPath is null || e.OldPath == e.Path ? [e.Path] : [e.Path, e.OldPath];

    private async Task<(List<PlanCommit> Source, List<PlanCommit> Target, bool Truncated)> HistoryAsync(MergePlan plan, MergeEntry e, CancellationToken ct)
    {
        if (plan.MergeBases.Count == 0) return ([], [], false);
        var mirror = Mirror(plan);
        var paths = Paths(e);
        var src = await LogAsync(mirror, $"{plan.Target.Sha}..{plan.Source.Sha}", MaxFileHistory + 1, paths, ct);
        var tgt = await LogAsync(mirror, $"{plan.Source.Sha}..{plan.Target.Sha}", MaxFileHistory + 1, paths, ct);
        return (src.Take(MaxFileHistory).ToList(), tgt.Take(MaxFileHistory).ToList(), src.Count > MaxFileHistory || tgt.Count > MaxFileHistory);
    }

    /// <summary>`git log` over a pinned range. With <paramref name="paths"/>, limits to those literal paths and adds
    /// per-commit line counts for them (numstat; merges show none).</summary>
    private async Task<List<PlanCommit>> LogAsync(string mirror, string range, int max, IReadOnlyList<string>? paths, CancellationToken ct)
    {
        List<string> args = ["-c", "diff.renameLimit=0", "log", "--no-color", "--no-ext-diff", "--no-textconv", "--no-show-signature",
            "--no-mailmap", $"--max-count={max}", Format];
        if (paths is not null) args.AddRange(["--numstat", "--no-renames", "--end-of-options", range, "--", .. paths]);
        else args.AddRange(["--end-of-options", range]);
        var r = await _git.CheckedAsync(mirror, args, ct: ct);
        var list = new List<PlanCommit>();
        foreach (var rec in r.StdOut.Split(Rs, StringSplitOptions.RemoveEmptyEntries))
        {
            var lines = GitClient.SplitLines(rec);
            if (lines.Count == 0) continue;
            var f = lines[0].Split(Us);
            if (f.Length < 5) continue;
            int? added = null, deleted = null;
            foreach (var l in lines.Skip(1))
            {
                var n = l.Split('\t');
                if (n.Length < 3 || !int.TryParse(n[0], out var a) || !int.TryParse(n[1], out var d)) continue;
                added = (added ?? 0) + a; deleted = (deleted ?? 0) + d;
            }
            list.Add(new PlanCommit(f[0], f[1], DateTimeOffset.Parse(f[2], System.Globalization.CultureInfo.InvariantCulture),
                f[3].Split(' ', StringSplitOptions.RemoveEmptyEntries).ToList(), string.Join(Us, f.Skip(4)), added, deleted));
        }
        return list;
    }
}
